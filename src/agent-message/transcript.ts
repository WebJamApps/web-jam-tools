import { createHash } from "node:crypto";
import { claudeHumanText, codexInput, currentBranch, hasValidHumanSessionMeta } from "./prompts.ts";
import {
  isHumanPrompt,
  queuedClaudePrompt,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import type { Delivery, Link, Recipient } from "./record.ts";

export interface Turn extends Link {
  text: string;
  index: number;
}
export interface Transcript {
  lines: string[];
  turns: Turn[];
  // Only an explicit completion after the most recent user turn can clear an uncertain Enter.
  completed?: number;
  active: boolean;
}

function agyInput(row: TranscriptEntry) {
  const match = typeof row.content === "string" &&
    /^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/.exec(row.content);
  if (!match || !Number.isSafeInteger(row.step_index) || Number(row.step_index) < 0) {
    throw new Error("Invalid conversation step");
  }
  return { text: match[1], messageId: String(row.step_index), timestamp: String(row.created_at) };
}

/** Retain raw offsets for *all* rows, including tool output. Never use a turn count as a cursor. */
export function transcript(owner: Recipient, raw: string): Transcript {
  if (raw && !raw.endsWith("\n")) throw new Error("Incomplete transcript");
  const lines = raw ? raw.slice(0, -1).split("\n") : [];
  const rows = lines.map((line) => JSON.parse(line) as TranscriptEntry);
  const sessionId = owner.session;
  if (
    rows.some((r) =>
      !r || typeof r.type !== "string" ||
      (r.sessionId !== undefined && r.sessionId !== sessionId) ||
      (r.conversationId !== undefined && r.conversationId !== sessionId) ||
      r.forkedFrom !== undefined ||
      (r.isSidechain === true && owner.tool !== "claude")
    )
  ) throw new Error("Foreign transcript");
  // Keep every raw row in the boundary but only follow the main Claude conversation.
  const main = owner.tool === "claude" ? rows.filter((r) => r.isSidechain !== true) : rows;
  if (
    main.length !== rows.length &&
    !main.some((r) => r.type === "user" || r.type === "assistant" || queuedClaudePrompt(r))
  ) throw new Error("Foreign transcript");
  if (owner.tool === "codex" && !hasValidHumanSessionMeta(raw, sessionId)) {
    throw new Error("Unverified Codex session");
  }
  // Branch selection follows UUIDs. A damaged prompt must not disappear before selection.
  if (
    owner.tool === "claude" && main.some((row) => {
      const origin = queuedClaudePrompt(row)?.origin as { kind?: unknown } | undefined;
      return (isHumanPrompt(row) || (row.isMeta !== true && origin?.kind === "human")) &&
        (row.sessionId !== sessionId || typeof row.uuid !== "string" || !row.uuid.trim());
    })
  ) throw new Error("Missing Claude prompt identity");
  const messages = owner.tool === "codex"
    ? rows.flatMap((row, index) =>
      codexInput(row, { images: true, next: rows[index + 1], session: sessionId }) ?? []
    )
    : owner.tool === "claude"
    ? currentBranch(main).flatMap((row) => {
      const sent = claudeHumanText(row, sessionId);
      return sent
        ? [{ text: sent.text, messageId: row.uuid as string, timestamp: row.timestamp as string }]
        : [];
    })
    : rows.filter((row) => row.type === "USER_INPUT" && row.source === "USER_EXPLICIT").map(
      agyInput,
    );
  const positions = new Map<string, number>();
  let completed: number | undefined;
  let active = false;
  rows.forEach((row, index) => {
    if (row.isSidechain === true) return;
    const p = row.payload as Record<string, unknown> | undefined;
    const ref = owner.tool === "codex"
      ? (p?.role === "user" ? p.id : undefined)
      : owner.tool === "agy"
      ? (row.step_index === undefined ? undefined : String(row.step_index))
      : row.uuid;
    if (typeof ref === "string") {
      if (positions.has(ref)) throw new Error("Replayed transcript entry");
      positions.set(ref, index);
    }
    if (owner.tool === "codex" && row.type === "event_msg") {
      if (p?.type === "task_started" || p?.type === "turn_aborted") {
        active = true;
        completed = undefined;
      }
      if (p?.type === "task_complete") {
        active = false;
        completed = Date.parse(String(row.timestamp));
      }
    }
    if (
      owner.tool === "claude" && row.type === "assistant" && row.sessionId === sessionId &&
      !row.isApiErrorMessage &&
      (row.message as { stop_reason?: unknown })?.stop_reason === "end_turn"
    ) completed = Date.parse(String(row.timestamp));
    if (owner.tool === "agy") {
      active = row.status !== "DONE";
      if (!active && row.type === "PLANNER_RESPONSE" && row.source === "MODEL" && !row.tool_calls) {
        completed = Date.parse(String(row.created_at));
      }
    }
  });
  const turns = messages.map(({ messageId: ref, text, timestamp }) => {
    const index = positions.get(ref);
    const time = Date.parse(timestamp);
    if (index === undefined || !ref || !Number.isSafeInteger(time)) {
      throw new Error("Missing original reference");
    }
    return { ref, text, time, index };
  });
  const last = turns.at(-1);
  if (!completed || active || !last || completed <= last.time) completed = undefined;
  return { lines, turns, completed, active };
}

export function boundary(t: Transcript, count = t.lines.length) {
  if (count > t.lines.length) throw new Error("Missing transcript boundary");
  const bytes = new TextEncoder().encode(t.lines.slice(0, count).join("\n"));
  return { count, digest: createHash("sha256").update(bytes).digest("hex") };
}

export const comparable = (s: string) => s.replace(/[ \r\n\u0085\u2028\u2029]+/gu, " ");
export const matches = (d: Delivery, t: Turn) =>
  d.enter !== undefined && t.time >= d.typing && t.time <= d.enter + 60000 &&
  comparable(t.text) === comparable(d.text);

export async function reconcile(d: Delivery, t: Transcript) {
  const saved = d.boundary;
  if ((await boundary(t, saved.count)).digest !== saved.digest) {
    throw new Error("Changed transcript boundary");
  }
  const later = t.turns.filter((turn) => turn.index >= saved.count);
  const exact = later.filter((turn) => matches(d, turn));
  const competing = later.some((turn) => {
    if (
      matches(d, turn) || turn.time < d.typing ||
      // A later quotation cannot reuse a complete, uniquely identified input.
      (exact.length === 1 && turn.index > exact[0].index) ||
      (d.enter !== undefined && turn.time > d.enter + 60000)
    ) return false;
    const value = comparable(turn.text);
    return value.includes(comparable(d.text)) || comparable(d.text).includes(value) ||
      /\[(?:Message|End of message) from /.test(value);
  });
  const match = exact.length === 1 && !competing ? exact[0] : undefined;
  if (match && (d.outcome === "pending" || d.outcome === "sent")) {
    return { link: { ref: match.ref, time: match.time } };
  }
  const fresh = later.at(-1);
  if (
    !exact.length && !competing && fresh && fresh.time > (d.enter ?? d.typing) && t.completed &&
    !later.some((turn) => comparable(turn.text) === comparable(d.text)) &&
    t.completed > fresh.time
  ) {
    return { released: { ref: fresh.ref, time: fresh.time } };
  }
  return {};
}
