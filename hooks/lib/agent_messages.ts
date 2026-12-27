/** Attribute original input turns. A delivery is evidence about one turn, never a new clock. */
import { currentBranch } from "../../src/agent-message/prompts.ts";
import {
  isUserTurnBoundary,
  queuedClaudePrompt,
  type TranscriptEntry,
} from "./select_transcript_entry.ts";
import {
  type Delivery,
  labels,
  type Ledger,
  type Recipient,
  Records,
  sameSession,
} from "../../src/agent-message/record.ts";
import {
  boundary,
  comparable,
  type Transcript,
  transcript,
  type Turn,
} from "../../src/agent-message/transcript.ts";

interface Evidence {
  path: string;
  reason: string;
  deliveryIds: string[];
}

export type Uncertain = Evidence & { kind: "uncertain" };
export type AttributedMessage = Turn & Evidence & { kind: "human" | "agent" | "uncertain" };
export type MessageHistory = Uncertain | { kind: "read"; turns: AttributedMessage[] };

const word = /[\p{L}\p{M}\p{N}_]/u;
const minimumCut = 20;

function wholePhrase(text: string, phrase: string) {
  if (!phrase) return false;
  for (let i = text.indexOf(phrase); i >= 0; i = text.indexOf(phrase, i + 1)) {
    const end = i + phrase.length;
    if (
      (!word.test(phrase[0]) || !word.test(text[i - 1] ?? "")) &&
      (!word.test(phrase.at(-1)!) || !word.test(text[end] ?? ""))
    ) return true;
  }
  return false;
}

/** Look for a cut anywhere in a longer turn. A label and its space alone prove nothing. */
function containsCut(value: string, typed: string, first: string, last: string) {
  if (value.length < minimumCut) return false;
  // Labels are ASCII. Count the body in code points, just as for a standalone cut.
  const chars = [...typed];
  const start = first.length - minimumCut + 1;
  const end = chars.length - last.length;
  for (let i = start; i < end; i++) {
    if (value.includes(chars.slice(i, i + minimumCut).join(""))) return true;
  }
  return false;
}

type Match = "agent" | "mixed" | "possible" | "none";
function compare(d: Delivery, value: string): Match {
  const typed = comparable(d.text);
  if (typed.includes(value)) {
    // Either complete label is longer than the minimum for an unlabelled cut.
    if ([...value].length >= minimumCut) return "agent";
    return wholePhrase(typed, value) ? "possible" : "none";
  }
  const [first, last] = labels(d.from);
  const body = typed.slice(first.length, -last.length);
  if (wholePhrase(value, body) || containsCut(value, typed, first, last)) return "mixed";
  return "none";
}

interface Attempt {
  delivery: Delivery;
  original?: Turn;
  releasedAt?: number;
}

/** Only a verified original consumes a delivery. An absent or damaged link proves nothing. */
function inspect(d: Delivery, t: Transcript, refs: Map<string, Turn>): Attempt {
  if (
    d.outcome === "typed, not entered" && d.released === "cleared" &&
    d.boundary.count <= t.lines.length &&
    boundary(t, d.boundary.count).digest === d.boundary.digest
  ) {
    // Recovery verified an empty input box with no new turn since this boundary.
    return { delivery: d, releasedAt: d.boundary.count - 1 };
  }
  if (typeof d.released === "object") {
    const fresh = refs.get(d.released.ref);
    if (fresh && fresh.time === d.released.time) return { delivery: d, releasedAt: fresh.index };
  }
  const turn = d.link && refs.get(d.link.ref);
  if (
    turn && turn.time === d.link?.time && turn.index >= d.boundary.count &&
    d.enter !== undefined && turn.time <= d.enter + 60000 &&
    compare(d, comparable(turn.text)) === "agent" &&
    boundary(t, d.boundary.count).digest === d.boundary.digest
  ) return { delivery: d, original: turn };
  return { delivery: d };
}

function candidate(
  { delivery: d, original, releasedAt }: Attempt,
  turn: Turn,
  text: string,
): Match {
  if (original) return original === turn ? "agent" : "none";
  if (d.link?.ref === turn.ref) return compare(d, text) === "mixed" ? "mixed" : "possible";
  if (turn.time < d.typing) return "none";
  if (releasedAt !== undefined && turn.index > releasedAt) return "none";
  // A pending Enter or text left in the box cannot time out into a human instruction.
  if (d.outcome === "sent" && d.enter !== undefined && turn.time > d.enter + 60000) return "none";
  const match = compare(d, text);
  return match === "agent" ? "possible" : match;
}

function classify(
  turn: Turn,
  attempts: Attempt[],
  coverage: number,
  path: string,
): AttributedMessage {
  const text = comparable(turn.text);
  const deliveryIds: string[] = [];
  const result = (kind: AttributedMessage["kind"], reason: string) => ({
    ...turn,
    path,
    kind,
    reason,
    deliveryIds,
  });
  if (turn.time < coverage) return result("uncertain", "Original entry predates delivery coverage");
  if (!text.trim()) return result("uncertain", "No original text");
  const matches: Match[] = [];
  for (const attempt of attempts) {
    const match = candidate(attempt, turn, text);
    if (match === "none") continue;
    matches.push(match);
    deliveryIds.push(attempt.delivery.id);
  }
  if (matches.length > 1) return result("uncertain", "Competing deliveries for this entry");
  if (matches[0] === "agent") return result("agent", "Verified delivery and original entry");
  if (matches[0] === "mixed") return result("uncertain", "Restate the instruction separately");
  if (matches[0]) return result("uncertain", "Cannot verify a unique delivery and original entry");
  // Quoting a label in a question does not make the question an agent message.
  if (
    text.trimStart().startsWith("[Message from ") ||
    (text.includes("[End of message from ") && (text.includes("[Message from ") ||
      text.trimEnd().endsWith(", not Josh]")))
  ) {
    return result("uncertain", "Labelled message without a verified delivery");
  }
  return result("human", "Genuine input with no matching delivery");
}

/**
 * Supply the tool-verified owner and its entire original transcript (including setup rows).
 * Re-read the private history on every decision. A broken transcript cannot yield a partial list.
 */
export function readAgentMessages(
  owner: Recipient,
  raw: string,
  home = Deno.env.get("HOME"),
): MessageHistory {
  const dir = (home || "~") + "/.claude/state/agent-messages";
  const path = dir + "/sent.jsonl";
  const uncertain = (reason: string): Uncertain => ({
    kind: "uncertain",
    path,
    reason,
    deliveryIds: [],
  });
  if (!home?.startsWith("/")) return uncertain("Cannot locate the delivery list");
  let list: Ledger;
  try {
    list = new Records(dir).snapshot();
  } catch {
    return uncertain("Cannot read or verify " + path);
  }
  if (!owner.session?.trim()) return uncertain("Missing receiving conversation");
  let t: Transcript;
  try {
    t = transcript(owner, raw);
  } catch {
    return uncertain("Cannot verify the receiving session, original message reference or time");
  }
  const refs = new Map(t.turns.map((turn) => [turn.ref, turn]));
  const attempts: Attempt[] = [];
  for (const d of list.deliveries) {
    if (d.outcome !== "not typed" && sameSession(owner, d.to)) {
      attempts.push(inspect(d, t, refs));
    }
  }
  return {
    kind: "read",
    turns: t.turns.map((turn) => classify(turn, attempts, list.coverageStart, path)),
  };
}

/** Preserve the reason all the way to a refusal. Never turn a failed read into an empty list. */
export class UncertainAuthorship extends Error {
  constructor(evidence: Evidence) {
    const path = evidence.reason.includes(evidence.path) ? "" : ` (${evidence.path})`;
    super(`Cannot tell who sent the instruction. ${evidence.reason}${path}`);
    this.name = "UncertainAuthorship";
  }
}

/** Keep only the independently verified instructions. A consumer can identify a fresh request
 * that supersedes a particular earlier uncertainty, but cannot turn it into an instruction. */
export function humanTurns(
  history: MessageHistory,
  superseded?: (turn: AttributedMessage, later: AttributedMessage[]) => boolean,
): AttributedMessage[] {
  if (history.kind === "uncertain") throw new UncertainAuthorship(history);
  const human: AttributedMessage[] = [];
  for (const turn of history.turns.toReversed()) {
    if (turn.kind === "human") human.push(turn);
    if (turn.kind === "uncertain" && !superseded?.(turn, human)) {
      throw new UncertainAuthorship(turn);
    }
  }
  return human.reverse();
}

/** Keep assistant evidence and original command wrappers. Only verified prompts can supply
 * a grant or revoke one. Always match by row, never by similar text in another turn. */
export function authorizationEntries(
  owner: Recipient,
  raw: string,
  entries: readonly TranscriptEntry[],
  home?: string,
) {
  const turns = humanTurns(readAgentMessages(owner, raw, home));
  const byIndex = new Map(turns.map((turn) => [turn.index, turn]));
  const branch = owner.tool === "claude"
    ? new Set(currentBranch(entries.filter((r) => r.isSidechain !== true)))
    : undefined;
  return entries.flatMap((entry, i): TranscriptEntry[] => {
    if (branch && entry.type === "assistant" && !branch.has(entry)) return [];
    const turn = byIndex.get(i);
    if (!turn) {
      return isUserTurnBoundary(entry) || entry.type === "USER_INPUT" || queuedClaudePrompt(entry)
        ? []
        : [entry];
    }
    if (queuedClaudePrompt(entry)) {
      return [{
        ...entry,
        type: "user",
        origin: { kind: "human" },
        message: { role: "user", content: turn.text },
      }];
    }
    return [entry];
  });
}
