import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { transcript } from "../src/agent-message/transcript.ts";
import { runGate1ApproveCli } from "../src/design-issue/cli.ts";
import { loadGate1Record, openGate1Record } from "../src/design-issue/gate1_record.ts";
import { verifyReplyTypedByJosh } from "../src/design-issue/gate1_reply.ts";
import { humanMessages } from "../src/director/human_messages.ts";
import { codexFixture } from "./gate1_reply_fixtures.ts";

const session = "thread-test";
const owner = { tool: "codex", session } as const;
const timestamp = "2027-01-02T10:00:00.000Z";
const metadata = {
  type: "session_meta",
  payload: { id: session, source: "cli", originator: "codex-tui" },
};

function hookPair(thread = session) {
  const hookRunId = "stop:17:/example/config.toml";
  const text = "approve only this hook text";
  const input = {
    type: "response_item",
    timestamp,
    payload: {
      type: "message",
      role: "user",
      id: "hook-item",
      internal_chat_message_metadata_passthrough: {
        turn_id: "tool-turn",
        content_item_kinds: ["unknown"],
        content_item_metadata: [{ provenance: { type: "harness", hook: true } }],
      },
      content: [{
        type: "input_text",
        text: `<hook_prompt hook_run_id="${hookRunId}">${text}</hook_prompt>`,
      }],
    },
  };
  const completion = {
    type: "event_msg",
    timestamp,
    payload: {
      type: "item_completed",
      thread_id: thread,
      turn_id: "tool-turn",
      item: { type: "HookPrompt", id: "hook-item", fragments: [{ hookRunId, text }] },
    },
  };
  return { input, completion };
}

function encode(rows: unknown[]) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

Deno.test("verified hook feedback keeps raw offsets and never supplies a human turn", () => {
  const { input, completion } = hookPair();
  const human = {
    type: "response_item",
    timestamp,
    payload: {
      type: "message",
      role: "user",
      id: "human",
      internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
      content: [{ type: "input_text", text: "real instruction" }],
    },
  };
  const raw = encode([metadata, input, completion, human]);
  const read = transcript(owner, raw);
  assertEquals(read.lines.length, 4);
  assertEquals(read.turns.map((t) => [t.index, t.ref, t.text]), [[3, "human", "real instruction"]]);
  assertEquals(humanMessages(raw).map((t) => t.text), ["real instruction"]);
});

Deno.test("unknown Codex prompts fail closed without exact harness and completion evidence", () => {
  const mutations: Array<(p: ReturnType<typeof hookPair>) => void> = [
    ({ input }) =>
      input.payload.internal_chat_message_metadata_passthrough.content_item_metadata[0].provenance
        .hook = false,
    ({ input }) =>
      input.payload.internal_chat_message_metadata_passthrough.content_item_metadata[0].provenance
        .type = "user",
    ({ input }) =>
      input.payload.internal_chat_message_metadata_passthrough.content_item_kinds.push("user.text"),
    ({ input }) =>
      input.payload.internal_chat_message_metadata_passthrough.content_item_kinds[0] = "user.text",
    ({ input }) => input.payload.content.push({ type: "input_text", text: "approve" }),
    ({ input }) => input.payload.content[0].text += " approve",
    ({ completion }) => completion.payload.thread_id = "another thread",
    ({ completion }) => completion.payload.turn_id = "another turn",
    ({ completion }) => completion.payload.item.id = "other",
    ({ completion }) => completion.payload.item.type = "UserMessage",
    ({ completion }) => completion.payload.item.fragments[0].text = "other",
    ({ completion }) => completion.payload.item.fragments[0].hookRunId = "other",
    ({ completion }) =>
      completion.payload.item.fragments.push({ text: "extra", hookRunId: "extra" }),
    ({ completion }) => completion.payload.type = "item_started",
    ({ completion }) => completion.type = "response_item",
  ];
  for (const mutate of mutations) {
    const pair = hookPair();
    mutate(pair);
    const raw = encode([metadata, pair.input, pair.completion]);
    assertThrows(() => transcript(owner, raw), Error, "provenance", String(mutate));
    assertThrows(() => humanMessages(raw), Error, "provenance", String(mutate));
  }
  const { input, completion } = hookPair();
  assertThrows(() => transcript(owner, encode([metadata, input])), Error, "provenance");
  assertThrows(
    () => transcript(owner, encode([metadata, input, { type: "event_msg" }, completion])),
    Error,
    "provenance",
  );
  assertThrows(
    () => transcript(owner, encode([metadata, input, completion, input, completion])),
    Error,
    "Replayed",
  );
  const blankSession = "   ";
  const blankOwner = { tool: "codex", session: blankSession } as const;
  const blankMeta = {
    type: "session_meta",
    payload: { id: blankSession, source: "cli", originator: "codex-tui" },
  };
  const blankPair = hookPair(blankSession);
  const blankRaw = encode([blankMeta, blankPair.input, blankPair.completion]);
  assertThrows(() => humanMessages(blankRaw), Error, "provenance");
  assertThrows(() => transcript(blankOwner, blankRaw), Error, "provenance");
});

Deno.test("Gate 1 accepts a later human approval but never the preceding hook text", async () => {
  const home = await Deno.makeTempDir({ prefix: "gate1-hook-" });
  try {
    const stateDir = join(home, "state"), doc = join(home, "doc.md");
    const source = "# Example\n";
    await Deno.writeTextFile(doc, source);
    await openGate1Record(doc, source, { stateDir });
    const reply = "approve this proposal";
    const f = await codexFixture(home, [{
      kind: "josh",
      at: new Date(Date.now() + 1000),
      text: reply,
    }]);
    const rows = (await Deno.readTextFile(f.transcriptPath)).trimEnd().split("\n").map((x) =>
      JSON.parse(x)
    );
    const { input, completion } = hookPair(f.sessionId);
    rows.splice(-1, 0, input, completion);
    await Deno.writeTextFile(f.transcriptPath, encode(rows));
    await assertRejects(
      () =>
        verifyReplyTypedByJosh({
          env: f.env,
          sessionId: f.sessionId,
          reply: completion.payload.item.fragments[0].text,
        }),
      Error,
      "does not appear word for word",
    );
    const errors: string[] = [];
    const code = await runGate1ApproveCli([doc, "--reply", reply, "--state-dir", stateDir], {
      env: f.env,
      log: () => {},
      errorLog: (m) => errors.push(m),
    });
    assertEquals(code, 0, errors.join("\n"));
    assertEquals((await loadGate1Record(doc, { stateDir }))?.reply, reply);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
