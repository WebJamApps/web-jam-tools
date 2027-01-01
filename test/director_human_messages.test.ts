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
          created_at: new Date(t2).toISOString(),
          content: `<USER_REQUEST>\n${agentPrompt}\n</USER_REQUEST>`,
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );

    // Record a verified agent delivery for `agentPrompt` so Check 4 sets it aside cleanly.
    const sentLedger = emptyHistory(home);
    const delivery = linkDelivery("agy", convA, transcriptA, agentPrompt);
    await Deno.writeTextFile(sentLedger, json(delivery), { append: true });

    const conv = await readConversation(
      { tool: "agy", sessionId: convA, transcriptPath: transcriptA },
      { env: (name) => name === "HOME" ? home : undefined },
    );
    // Only the typed human first message survives: agentPrompt (recorded agent delivery) is excluded.
    const joshTexts = conv.flatMap((m) => "josh" in m ? [m.josh.text] : []);
    assertEquals(joshTexts, [firstCmd]);

    // An unmatched non-agent message after the Director request refuses with Check 3 instead of
    // dropping silently. Keep `agentPrompt` at step 1 so its recorded delivery link stays valid.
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
          created_at: new Date(t2).toISOString(),
          content: `<USER_REQUEST>\n${agentPrompt}\n</USER_REQUEST>`,
        },
        {
          step_index: 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(t2 + 10_000).toISOString(),
          content: `<USER_REQUEST>\n${scriptPrompt}\n</USER_REQUEST>`,
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: convA, transcriptPath: transcriptA },
          { env: (name) => name === "HOME" ? home : undefined },
        ),
      Error,
      "Check 3 (typed history) failed",
    );

    // Restore clean transcriptA before sibling collision check.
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
          created_at: new Date(t2).toISOString(),
          content: `<USER_REQUEST>\n${agentPrompt}\n</USER_REQUEST>`,
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );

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

Deno.test("Antigravity Check 3 matches /director and /webjam-tasks:director across spacing, delayed replies, stops, and sibling mtime/reread", async () => {
  const root = await Deno.makeTempDir({ prefix: "agy-check3-real-" });
  try {
    const home = join(root, "home");
    const agyDir = join(home, ".gemini", "antigravity-cli");
    const brainRoot = join(agyDir, "brain");
    const historyFile = join(agyDir, "history.jsonl");
    const env = (name: string) => name === "HOME" ? home : undefined;
    const baseMs = Date.parse("2026-12-31T11:00:00.000Z");
    emptyHistory(home);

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

    // 1. Name and spacing normalization: `/director` in history matches `/webjam-tasks:director`
    // in transcript (and vice versa), ignoring leading/trailing spacing and spacing right after the
    // command name while keeping every other word and internal argument spacing exact.
    for (
      const [convId, historyText, transcriptText, offsetMs] of [
        [
          "conv-name-short-to-plugin",
          "/director prs web-jam-tools",
          "/webjam-tasks:director prs web-jam-tools",
          0,
        ],
        [
          "conv-name-plugin-to-short",
          "/webjam-tasks:director prs web-jam-tools",
          "/director prs web-jam-tools",
          30_000,
        ],
        [
          "conv-name-spacing",
          "  /director   prs web-jam-tools  ",
          "/webjam-tasks:director prs web-jam-tools",
          60_000,
        ],
      ] as const
    ) {
      const t = baseMs + offsetMs;
      const transcriptPath = await writeConv(
        convId,
        [{ step: 0, text: transcriptText, ms: t }],
        [{ display: historyText, timestamp: t + 300 }],
      );
      const conv = await readConversation(
        { tool: "agy", sessionId: convId, transcriptPath },
        { env },
      );
      assertEquals(conv.flatMap((m) => "josh" in m ? [m.josh.text] : []), [transcriptText]);
    }

    // Internal argument spacing differences stay unmatched (exact arguments).
    const convArgSpace = "conv-arg-spacing-mismatch";
    const argSpacePath = await writeConv(
      convArgSpace,
      [{ step: 0, text: "/webjam-tasks:director prs  web-jam-tools", ms: baseMs + 90_000 }],
      [{
        display: "/director prs web-jam-tools",
        timestamp: baseMs + 90_300,
        conversationId: convArgSpace,
      }],
    );
    const argSpaceConv = await readConversation(
      { tool: "agy", sessionId: convArgSpace, transcriptPath: argSpacePath },
      { env },
    );
    assertEquals(argSpaceConv.flatMap((m) => "josh" in m ? [m.josh.text] : []), []);

    // Reverse uniqueness treats `/director` and `/webjam-tasks:director` as the same command.
    const convRevNorm = "conv-rev-norm";
    const revNormPath = await writeConv(
      convRevNorm,
      [
        { step: 0, text: "/director prs web-jam-tools", ms: baseMs + 120_000 },
        { step: 1, text: "/webjam-tasks:director prs web-jam-tools", ms: baseMs + 122_000 },
      ],
      [{
        display: "/director prs web-jam-tools",
        timestamp: baseMs + 120_200,
        conversationId: convRevNorm,
      }],
    );
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: convRevNorm, transcriptPath: revNormPath },
          { env },
        ),
      Error,
      "Check 3 (typed history) failed",
    );

    // Sibling first-message check treats `/director` and `/webjam-tasks:director` as equal.
    const peerTime = baseMs + 150_000;
    const convPeerA = "conv-peer-short";
    const convPeerB = "conv-peer-plugin";
    const peerLogsA = join(brainRoot, convPeerA, ".system_generated", "logs");
    await Deno.mkdir(peerLogsA, { recursive: true });
    await Deno.writeTextFile(
      join(peerLogsA, "transcript_full.jsonl"),
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(peerTime).toISOString(),
        content: "<USER_REQUEST>\n/director prs web-jam-tools\n</USER_REQUEST>",
      }) + "\n",
    );
    const peerPathB = await writeConv(
      convPeerB,
      [{ step: 0, text: "/webjam-tasks:director prs web-jam-tools", ms: peerTime + 1_000 }],
      [{ display: "/director prs web-jam-tools", timestamp: peerTime + 500 }],
    );
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: convPeerB, transcriptPath: peerPathB },
          { env },
        ),
      Error,
      "Check 3 (typed history) failed",
    );

    // 2. Delayed typed messages with matching conversationId: a `stop` typed 20s before delivery
    // cancels the request, and delayed `1` replies typed 30s before delivery match in order.
    const delayedTime = baseMs + 200_000;
    const convDelayed = "conv-delayed-stop";
    const delayedPath = await writeConv(
      convDelayed,
      [
        { step: 0, text: "/webjam-tasks:director prs web-jam-tools", ms: delayedTime },
        { step: 1, text: "1", ms: delayedTime + 40_000 },
        { step: 2, text: "1", ms: delayedTime + 90_000 },
        { step: 3, text: "stop", ms: delayedTime + 130_000 },
      ],
      [
        {
          display: "/director prs web-jam-tools",
          timestamp: delayedTime + 200,
          conversationId: convDelayed,
        },
        { display: "1", timestamp: delayedTime + 10_000, conversationId: convDelayed },
        { display: "1", timestamp: delayedTime + 60_000, conversationId: convDelayed },
        { display: "stop", timestamp: delayedTime + 110_000, conversationId: convDelayed },
      ],
    );
    const delayedConv = await readConversation(
      { tool: "agy", sessionId: convDelayed, transcriptPath: delayedPath },
      { env },
    );
    const delayedJosh = delayedConv.flatMap((m) => "josh" in m ? [m.josh] : []);
    assertEquals(delayedJosh.map((m) => [m.messageId, m.text]), [
      ["0", "/webjam-tasks:director prs web-jam-tools"],
      ["1", "1"],
      ["2", "1"],
      ["3", "stop"],
    ]);
    assertEquals(latestHumanSkillCall(delayedJosh)?.cancelled, true);

    // An unmatched non-agent message arriving after a verified Director request refuses with Check 3.
    const convUnmatchedPost = "conv-unmatched-post-request";
    const unmatchedPostPath = await writeConv(
      convUnmatchedPost,
      [
        { step: 0, text: "/director prs web-jam-tools", ms: baseMs + 350_000 },
        { step: 1, text: "stop", ms: baseMs + 360_000 },
      ],
      [{
        display: "/director prs web-jam-tools",
        timestamp: baseMs + 350_200,
        conversationId: convUnmatchedPost,
      }],
    );
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: convUnmatchedPost, transcriptPath: unmatchedPostPath },
          { env },
        ),
      Error,
      "Check 3 (typed history) failed",
    );

    // A recorded agent message with the same text as an earlier human message never causes false
    // ambiguity for the human message.
    const convAgentSame = "conv-agent-same-text";
    const repeatedText = "yes proceed with the pull request queue";
    const agentSamePath = await writeConv(
      convAgentSame,
      [
        { step: 0, text: "/director prs web-jam-tools", ms: baseMs + 400_000 },
        { step: 1, text: repeatedText, ms: baseMs + 405_000 },
        { step: 2, text: repeatedText, ms: baseMs + 435_000 },
      ],
      [
        {
          display: "/director prs web-jam-tools",
          timestamp: baseMs + 400_200,
          conversationId: convAgentSame,
        },
        { display: repeatedText, timestamp: baseMs + 405_200, conversationId: convAgentSame },
      ],
    );
    const sentLedger = emptyHistory(home);
    await Deno.writeTextFile(
      sentLedger,
      json(linkDelivery("agy", convAgentSame, agentSamePath, repeatedText)),
      { append: true },
    );
    const agentSameConv = await readConversation(
      { tool: "agy", sessionId: convAgentSame, transcriptPath: agentSamePath },
      { env },
    );
    assertEquals(
      agentSameConv.flatMap((m) => "josh" in m ? [[m.josh.messageId, m.josh.text]] : []),
      [["0", "/director prs web-jam-tools"], ["1", repeatedText]],
    );

    // 3. Sibling mtime skip and mid-write reread resilience in hasPeerFirstMessageMatch.
    const siblingRoot = join(root, "sibling-home", ".gemini", "antigravity-cli");
    const siblingBrain = join(siblingRoot, "brain");
    const siblingHist = join(siblingRoot, "history.jsonl");
    const siblingEnv = (name: string) => name === "HOME" ? join(root, "sibling-home") : undefined;
    emptyHistory(join(root, "sibling-home"));

    const oldLogs = join(siblingBrain, "conv-old-truncated", ".system_generated", "logs");
    await Deno.mkdir(oldLogs, { recursive: true });
    const oldTranscript = join(oldLogs, "transcript_full.jsonl");
    // Incomplete JSONL with mtime well before the request window: must be skipped, not fail.
    await Deno.writeTextFile(oldTranscript, '{"type":"USER_INPUT"');
    const oldDate = new Date(baseMs - 60_000);
    await Deno.utime(oldTranscript, oldDate, oldDate);

    const freshLogs = join(siblingBrain, "conv-fresh-main", ".system_generated", "logs");
    await Deno.mkdir(freshLogs, { recursive: true });
    const freshTranscript = join(freshLogs, "transcript_full.jsonl");
    await Deno.writeTextFile(
      freshTranscript,
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(baseMs).toISOString(),
        content: "<USER_REQUEST>\n/director prs web-jam-tools\n</USER_REQUEST>",
      }) + "\n",
    );
    await Deno.writeTextFile(
      siblingHist,
      JSON.stringify({
        display: "/director prs web-jam-tools",
        timestamp: baseMs + 300,
        workspace: join(root, "sibling-home"),
      }) + "\n",
    );
    const skippedOld = await readConversation(
      { tool: "agy", sessionId: "conv-fresh-main", transcriptPath: freshTranscript },
      { env: siblingEnv },
    );
    assertEquals(
      skippedOld.flatMap((m) => "josh" in m ? [m.josh.text] : []),
      ["/director prs web-jam-tools"],
    );

    // Recent sibling transcript that stays truncated after retries fails with Check 3 wording.
    const brokenLogs = join(siblingBrain, "conv-recent-broken", ".system_generated", "logs");
    await Deno.mkdir(brokenLogs, { recursive: true });
    const brokenTranscript = join(brokenLogs, "transcript_full.jsonl");
    await Deno.writeTextFile(brokenTranscript, '{"type":"USER_INPUT"');
    const recentDate = new Date(baseMs + 1_000);
    await Deno.utime(brokenTranscript, recentDate, recentDate);
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: "conv-fresh-main", transcriptPath: freshTranscript },
          { env: siblingEnv },
        ),
      Error,
      "Check 3 (typed history) failed",
    );

    // The same first message in a recent sibling still counts when its source is missing.
    const sibling = JSON.parse(await Deno.readTextFile(freshTranscript));
    await Deno.writeTextFile(
      brokenTranscript,
      JSON.stringify({ ...sibling, source: undefined }) + "\n",
    );
    await assertRejects(
      () =>
        readConversation(
          { tool: "agy", sessionId: "conv-fresh-main", transcriptPath: freshTranscript },
          { env: siblingEnv },
        ),
      Error,
      "Cannot read sibling Antigravity conversation conv-recent-broken",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
