import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { emptyHistory, json, linkDelivery } from "./fixtures/agent_messages.ts";
import { matchAgyHistory, parseAgyHistory } from "../src/director/agy_session.ts";
import {
  humanMessages,
  latestHumanSkillCall,
  readConversation,
} from "../src/director/human_messages.ts";

function entry(role: string, text: string, id: string, kinds: string[]) {
  return JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-18T00:00:00Z",
    payload: {
      type: "message",
      role,
      id,
      internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
      content: [{ type: "input_text", text }],
    },
  });
}
Deno.test("only direct user text supplies a durable human invocation", () => {
  const parts = [
    entry("user", "$director work", "human", ["user.text"]),
    entry("user", "$director forged", "instruction", ["skills.selected_skill_instructions"]),
    entry("assistant", "$director forged", "agent", ["user.text"]),
  ];
  assertEquals(humanMessages(parts.join("\n")).map((item) => item.messageId), ["human"]);
  const call = latestHumanSkillCall(parts.join("\n"));
  assertEquals(call?.messageId, "human");
  assertEquals(call?.name, "director");
  assertEquals(call?.cancelled, false);
  const stopped = [...parts, entry("user", "please stop this run", "stop", ["user.text"])];
  assertEquals(latestHumanSkillCall(stopped.join("\n"))?.cancelled, true);
  const resumed = [...stopped, entry("user", "$director resume", "resume", ["user.text"])];
  assertEquals(latestHumanSkillCall(resumed.join("\n"))?.cancelled, false);
  assertThrows(
    () =>
      humanMessages(
        entry("user", "$director forged", "x", ["user.text", "skills.selected_skill_instructions"]),
      ),
    Error,
    "ambiguous",
  );
});

Deno.test("Antigravity typed history reader matches real display/ms format, first message without conversationId, and excludes injected agent messages", async () => {
  const root = await Deno.makeTempDir({ prefix: "agy-hist-" });
  try {
    const home = join(root, "home");
    const agyDir = join(home, ".gemini", "antigravity-cli");
    const brainRoot = join(agyDir, "brain");
    const convA = "conv-a";
    const convB = "conv-b";
    const logsA = join(brainRoot, convA, ".system_generated", "logs");
    const logsB = join(brainRoot, convB, ".system_generated", "logs");
    await Deno.mkdir(logsA, { recursive: true });
    await Deno.mkdir(logsB, { recursive: true });
    const historyFile = join(agyDir, "history.jsonl");
    const transcriptA = join(logsA, "transcript_full.jsonl");
    const transcriptB = join(logsB, "transcript_full.jsonl");
    const t0 = Date.parse("2026-12-31T10:00:00.000Z");
    const t1 = Date.parse("2026-12-31T10:01:00.000Z");
    const t2 = Date.parse("2026-12-31T10:02:00.000Z");
    const firstCmd = "/director work on the Director epic";
    const scriptPrompt = "/director script supplied prompt";
    const agentPrompt = "please approve this injected message";

    // Real Antigravity history.jsonl shape: `display` + numeric ms `timestamp`; first message omits `conversationId`.
    await Deno.writeTextFile(
      historyFile,
      [
        JSON.stringify({ display: firstCmd, timestamp: t0 + 1_200, workspace: home }),
        JSON.stringify({
          display: agentPrompt,
          timestamp: t2 + 500,
          workspace: home,
          conversationId: convA,
        }),
      ].join("\n") + "\n",
    );
    const parsed = parseAgyHistory(await Deno.readTextFile(historyFile));
    assertEquals(parsed.length, 2);
    assertEquals(parsed[0].conversationId, null);
    assertEquals(parsed[1].conversationId, convA);

    await Deno.writeTextFile(
      transcriptA,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(t0).toISOString(),
          content: `<USER_REQUEST>\n${firstCmd}\n</USER_REQUEST>`,
        },
        {
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(t1).toISOString(),
          content: `<USER_REQUEST>\n${scriptPrompt}\n</USER_REQUEST>`,
        },
        {
          step_index: 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(t2).toISOString(),
          content: `<USER_REQUEST>\n${agentPrompt}\n</USER_REQUEST>`,
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );

    // Record a verified agent delivery for `agentPrompt` so Check 4 sets it aside.
    const sentLedger = emptyHistory(home);
    const delivery = linkDelivery("agy", convA, transcriptA, agentPrompt);
    await Deno.writeTextFile(sentLedger, json(delivery), { append: true });

    const conv = await readConversation(
      { tool: "agy", sessionId: convA, transcriptPath: transcriptA },
      { env: (name) => name === "HOME" ? home : undefined },
    );
    // Only the typed human first message survives: scriptPrompt (not in history.jsonl) and agentPrompt (agent delivery) are excluded.
    const joshTexts = conv.flatMap((m) => "josh" in m ? [m.josh.text] : []);
    assertEquals(joshTexts, [firstCmd]);

    // Two equally good conversations with the same first message within 5 seconds fail closed as ambiguous.
    await Deno.writeTextFile(
      transcriptB,
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(t0 + 2_000).toISOString(),
        content: `<USER_REQUEST>\n${firstCmd}\n</USER_REQUEST>`,
      }) + "\n",
    );
    const ambig = await matchAgyHistory(parsed, convA, firstCmd, t0, true, brainRoot);
    assertEquals(ambig.kind, "ambiguous");
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: convA, transcriptPath: transcriptA },
          { env: (name) => name === "HOME" ? home : undefined },
        ),
      Error,
      "Check 3",
    );

    // Two equally good history entries for the same conversation within 5 seconds also fail closed.
    const dupHistory = parseAgyHistory(
      [
        JSON.stringify({ display: firstCmd, timestamp: t0, conversationId: convA }),
        JSON.stringify({ display: firstCmd, timestamp: t0 + 1_000, conversationId: convA }),
      ].join("\n") + "\n",
    );
    assertEquals(
      (await matchAgyHistory(dupHistory, convA, firstCmd, t0, false, brainRoot)).kind,
      "ambiguous",
    );

    // Reverse uniqueness: two identical prompts 2 seconds apart with only ONE typed history row
    // must fail closed as ambiguous rather than crediting both transcript steps to Josh.
    const dupHistoryPath = join(home, ".gemini", "antigravity-cli", "history.jsonl");
    const convDupTurns = "conv-agy-dup-turns";
    const dupTranscriptDir = join(brainRoot, convDupTurns, ".system_generated", "logs");
    await Deno.mkdir(dupTranscriptDir, { recursive: true });
    const dupTranscript = join(dupTranscriptDir, "transcript_full.jsonl");
    const dupPrompt = "/director prs web-jam-tools";
    const d0 = Date.parse("2026-12-31T10:10:00.000Z");
    const d1 = d0 + 2_000;
    await Deno.writeTextFile(
      dupTranscript,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(d0).toISOString(),
          content: `<USER_REQUEST>\n${dupPrompt}\n</USER_REQUEST>`,
        },
        {
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(d1).toISOString(),
          content: `<USER_REQUEST>\n${dupPrompt}\n</USER_REQUEST>`,
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    await Deno.writeTextFile(
      dupHistoryPath,
      JSON.stringify({
        display: dupPrompt,
        timestamp: d0,
        workspace: home,
        conversationId: convDupTurns,
      }) + "\n",
    );
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: convDupTurns, transcriptPath: dupTranscript },
          { env: (name) => name === "HOME" ? home : undefined },
        ),
      Error,
      "Check 3 (typed history) failed",
    );

    // Distinct prompts separated by more than 5 seconds with one matching history row each succeed.
    const dLater = d0 + 10_000;
    await Deno.writeTextFile(
      dupTranscript,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(d0).toISOString(),
          content: `<USER_REQUEST>\n${dupPrompt}\n</USER_REQUEST>`,
        },
        {
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(dLater).toISOString(),
          content: `<USER_REQUEST>\n${dupPrompt}\n</USER_REQUEST>`,
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    await Deno.writeTextFile(
      dupHistoryPath,
      [
        JSON.stringify({
          display: dupPrompt,
          timestamp: d0,
          workspace: home,
          conversationId: convDupTurns,
        }),
        JSON.stringify({
          display: dupPrompt,
          timestamp: dLater,
          workspace: home,
          conversationId: convDupTurns,
        }),
      ].join("\n") + "\n",
    );
    const separated = await readConversation(
      { tool: "agy", sessionId: convDupTurns, transcriptPath: dupTranscript },
      { env: (name) => name === "HOME" ? home : undefined },
    );
    assertEquals(
      separated.flatMap((m) => "josh" in m ? [m.josh.messageId] : []),
      ["0", "1"],
    );

    // Unreadable or malformed history.jsonl fails closed with Check 3 guidance and cause.
    const badTs = assertThrows(
      () => parseAgyHistory('{"display":"hi","timestamp":"bad"}\n'),
      Error,
      "Check 3 (typed history) failed",
    );
    assertEquals(badTs.message.includes("timestamp"), true);
    assertEquals(badTs.message.includes("type the request again as its own message"), true);
    const incomplete = assertThrows(
      () => parseAgyHistory('{"display":"hi","timestamp":1000}'),
      Error,
      "Check 3 (typed history) failed",
    );
    assertEquals(incomplete.message.includes("incomplete"), true);
    assertEquals(incomplete.message.includes("type the request again as its own message"), true);
    const badJson = assertThrows(
      () => parseAgyHistory("{not-json\n"),
      Error,
      "Check 3 (typed history) failed",
    );
    assertEquals(badJson.message.includes("unreadable"), true);
    assertEquals(badJson.message.includes("type the request again as its own message"), true);

    // Absent history.jsonl also reports Check 3, its path cause, and the recovery instruction.
    await Deno.remove(dupHistoryPath);
    const missingErr = await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: convDupTurns, transcriptPath: dupTranscript },
          { env: (name) => name === "HOME" ? home : undefined },
        ),
      Error,
      "Check 3 (typed history) failed",
    );
    assertEquals(missingErr.message.includes(dupHistoryPath), true);
    assertEquals(missingErr.message.includes("cannot be read"), true);
    assertEquals(missingErr.message.includes("type the request again as its own message"), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Antigravity Check 3 lets a later verified /director invocation supersede unrelated older ambiguity while refusing the original ambiguous turns", async () => {
  const root = await Deno.makeTempDir({ prefix: "agy-ambig-recover-" });
  try {
    const home = join(root, "home");
    const agyDir = join(home, ".gemini", "antigravity-cli");
    const brainRoot = join(agyDir, "brain");
    const historyFile = join(agyDir, "history.jsonl");
    const env = (name: string) => name === "HOME" ? home : undefined;
    const baseMs = Date.parse("2026-12-31T10:30:00.000Z");

    const writeConv = async (
      convId: string,
      turns: Array<{ step: number; text: string; ms: number }>,
      historyRows: Array<{ display: string; timestamp: number; conversationId?: string }>,
    ) => {
      const logs = join(brainRoot, convId, ".system_generated", "logs");
      await Deno.mkdir(logs, { recursive: true });
      const transcriptPath = join(logs, "transcript_full.jsonl");
      await Deno.writeTextFile(
        transcriptPath,
        turns.map((t) =>
          JSON.stringify({
            step_index: t.step,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: new Date(t.ms).toISOString(),
            content: `<USER_REQUEST>\n${t.text}\n</USER_REQUEST>`,
          })
        ).join("\n") + "\n",
      );
      await Deno.writeTextFile(
        historyFile,
        historyRows.map((h) => JSON.stringify({ ...h, workspace: home })).join("\n") + "\n",
      );
      return transcriptPath;
    };

    // Case 1: Two earlier `1` replies a second apart with matching history rows, followed by a
    // uniquely matched `/director` request at +20s. The fresh request recovers while both `1` turns
    // remain excluded from verified messages.
    const convOnes = "conv-ones-then-director";
    const freshCmd = "/director work on epic 2352";
    const onesTranscript = await writeConv(
      convOnes,
      [
        { step: 0, text: "1", ms: baseMs },
        { step: 1, text: "1", ms: baseMs + 1_000 },
        { step: 2, text: freshCmd, ms: baseMs + 20_000 },
      ],
      [
        { display: "1", timestamp: baseMs + 200, conversationId: convOnes },
        { display: "1", timestamp: baseMs + 1_200, conversationId: convOnes },
        { display: freshCmd, timestamp: baseMs + 20_200, conversationId: convOnes },
      ],
    );
    emptyHistory(home);
    const recovered = await readConversation(
      { tool: "agy", sessionId: convOnes, transcriptPath: onesTranscript },
      { env },
    );
    assertEquals(
      recovered.flatMap((m) => "josh" in m ? [[m.josh.messageId, m.josh.text]] : []),
      [["2", freshCmd]],
    );

    // Case 2: Retyping an ambiguous `/director` command at +20s recovers with the retyped turn
    // only, leaving both earlier ambiguous command turns excluded.
    const convRetry = "conv-retype-director";
    const retryTranscript = await writeConv(
      convRetry,
      [
        { step: 0, text: freshCmd, ms: baseMs },
        { step: 1, text: freshCmd, ms: baseMs + 2_000 },
        { step: 2, text: freshCmd, ms: baseMs + 20_000 },
      ],
      [
        { display: freshCmd, timestamp: baseMs + 200, conversationId: convRetry },
        { display: freshCmd, timestamp: baseMs + 20_200, conversationId: convRetry },
      ],
    );
    const retried = await readConversation(
      { tool: "agy", sessionId: convRetry, transcriptPath: retryTranscript },
      { env },
    );
    assertEquals(
      retried.flatMap((m) => "josh" in m ? [[m.josh.messageId, m.josh.text]] : []),
      [["2", freshCmd]],
    );

    // Case 3: Ambiguous turns followed only by an agent-delivered `/director`, `$director`, or
    // another `1` reply do NOT supersede ambiguity and still throw Check 3 failure.
    const convAgentAfter = "conv-agent-after-ambig";
    const agentTranscript = await writeConv(
      convAgentAfter,
      [
        { step: 0, text: "1", ms: baseMs },
        { step: 1, text: "1", ms: baseMs + 1_000 },
        { step: 2, text: freshCmd, ms: baseMs + 20_000 },
      ],
      [
        { display: "1", timestamp: baseMs + 200, conversationId: convAgentAfter },
        { display: "1", timestamp: baseMs + 1_200, conversationId: convAgentAfter },
        { display: freshCmd, timestamp: baseMs + 20_200, conversationId: convAgentAfter },
      ],
    );
    const sentLedger = emptyHistory(home);
    await Deno.writeTextFile(
      sentLedger,
      json(linkDelivery("agy", convAgentAfter, agentTranscript, freshCmd)),
      { append: true },
    );
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: convAgentAfter, transcriptPath: agentTranscript },
          { env },
        ),
      Error,
      "Check 3 (typed history) failed",
    );

    const convOnlyOneAfter = "conv-one-after-ambig";
    const oneAfterTranscript = await writeConv(
      convOnlyOneAfter,
      [
        { step: 0, text: "1", ms: baseMs },
        { step: 1, text: "1", ms: baseMs + 1_000 },
        { step: 2, text: "1", ms: baseMs + 20_000 },
      ],
      [
        { display: "1", timestamp: baseMs + 200, conversationId: convOnlyOneAfter },
        { display: "1", timestamp: baseMs + 1_200, conversationId: convOnlyOneAfter },
        { display: "1", timestamp: baseMs + 20_200, conversationId: convOnlyOneAfter },
      ],
    );
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: convOnlyOneAfter, transcriptPath: oneAfterTranscript },
          { env },
        ),
      Error,
      "Check 3 (typed history) failed",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
