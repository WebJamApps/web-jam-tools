import {
  type Delivery,
  type Endpoint,
  labelled,
  type Tool,
} from "../../src/agent-message/record.ts";
import { boundary, transcript } from "../../src/agent-message/transcript.ts";
import { readAgentMessages } from "../../hooks/lib/agent_messages.ts";
export const from: Endpoint = {
  tool: "claude",
  session: "source",
  tab: 4,
  pane: 0,
  pid: 123,
  start: "44",
  tty: "/dev/pts/4",
  server: 8,
};
export const to: Endpoint = {
  ...from,
  tool: "codex",
  session: "dest",
  tab: 2,
  pane: 1,
  pid: 234,
  tty: "/dev/pts/5",
};
export const json = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
export const iso = (time: number) => new Date(time).toISOString();

export function setup(tool: Tool) {
  if (tool === "codex") {
    return json({
      type: "session_meta",
      payload: { id: "dest", source: "cli", originator: "codex-tui" },
    });
  }
  return "";
}

export function row(tool: Tool, text: string, time: number, n = 1) {
  const id = "ref" + n;
  const timestamp = iso(time);
  if (tool === "agy") {
    return {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: timestamp,
      status: "DONE",
      step_index: n,
      content: "<USER_REQUEST>\n" + text + "\n</USER_REQUEST>",
    };
  }
  if (tool === "claude") {
    return {
      type: "user",
      message: { role: "user", content: text },
      entrypoint: "cli",
      origin: { kind: "human" },
      sessionId: "dest",
      timestamp,
      uuid: id,
      parentUuid: n > 1 ? "ref" + (n - 1) : null,
    };
  }
  return {
    type: "response_item",
    timestamp,
    payload: {
      type: "message",
      role: "user",
      id,
      internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
      content: [{ type: "input_text", text }],
    },
  };
}

/** Link the last original input in a native test session at its recorded time. */
export function linkDelivery(tool: Tool, session: string, path: string, body: string): Delivery {
  const recipient = { ...to, tool, session };
  const history = transcript(recipient, Deno.readTextFileSync(path));
  const turn = history.turns.at(-1)!;
  return {
    id: crypto.randomUUID(),
    from: sender,
    to: recipient,
    typing: turn.time - 21000,
    enter: turn.time - 20000,
    text: labelled(sender, body),
    outcome: "sent",
    link: { ref: turn.ref, time: turn.time },
    boundary: boundary(history, turn.index),
  };
}

/** For stateless hook suites. The module owns one private, read-only, empty fixture. */
export function hookTestHome() {
  const home = Deno.makeTempDirSync();
  emptyHistory(home);
  globalThis.addEventListener("unload", () => Deno.removeSync(home, { recursive: true }), {
    once: true,
  });
  return home;
}

export function claudeRows(sessionId: string, entries: unknown[]) {
  let parentUuid: string | null = null;
  return entries.map((value, i) => {
    const entry = value as Record<string, unknown>;
    const result = {
      sessionId,
      uuid: "row-" + i,
      parentUuid,
      timestamp: iso(approval + i),
      entrypoint: "cli",
      ...entry,
    };
    if (!entry.isSidechain) parentUuid = result.uuid;
    return result;
  });
}
export function codexFields() {
  return {
    id: crypto.randomUUID(),
    internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
  };
}

/** Install a valid, empty delivery history in a disposable test home. */
export function emptyHistory(home: string) {
  const dir = home + "/.claude/state/agent-messages";
  Deno.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = dir + "/sent.jsonl";
  Deno.writeTextFileSync(path, json({ coverageStart: 0 }), { mode: 0o600 });
  return path;
}

export const approval = Date.parse("2026-12-24T21:38:56-05:00");
export const offer = approval + 206000;
export const checkIn =
  "Astra5 here. Can I help? Reply to agents:5.0 only if you have work and its input is clear.";
export const sender = { ...from, tool: "codex" as const, tab: 5 };

export function historyFixture(tool: Tool) {
  const home = Deno.makeTempDirSync();
  const dir = home + "/.claude/state/agent-messages";
  Deno.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = dir + "/sent.jsonl";
  const owner = { ...to, tool };
  const ref = (n: number) => tool === "agy" ? String(n) : "ref" + n;
  const save = (records: unknown[], coverageStart = 0) =>
    Deno.writeTextFileSync(path, json({ coverageStart }, ...records), { mode: 0o600 });
  const read = (...rows: unknown[]) => readAgentMessages(owner, setup(tool) + json(...rows), home);
  const input = (text: string, time = offer, n = 1) => row(tool, text, time, n);
  async function sent(body: string, n = 1, previous: unknown[] = []): Promise<Delivery> {
    return {
      id: "delivery-" + n,
      from: sender,
      to: owner,
      typing: offer - 21000,
      enter: offer - 20000,
      outcome: "sent",
      text: labelled(sender, body),
      boundary: await boundary(transcript(owner, setup(tool) + json(...previous))),
      link: { ref: ref(n), time: offer },
    };
  }
  return {
    home,
    path,
    owner,
    ref,
    read,
    input,
    save,
    sent,
    [Symbol.dispose]() {
      Deno.removeSync(home, { recursive: true });
    },
  };
}
