/**
 * src/director/agy_session.ts — typed Antigravity conversation, command and history reader
 * ("Starting Director with Neon" in `skills/director/design.md`).
 *
 * Antigravity records each `run_command` tool call in the main conversation transcript before
 * starting its shell, and lists terminal-typed prompts in `~/.gemini/antigravity-cli/history.jsonl`
 * while omitting script-supplied prompts. This module reads both strictly and fails closed on
 * missing, truncated, ambiguous or foreign evidence.
 */
import { join } from "@std/path";
import {
  isSafeAgyConversationId,
  parseAntigravityBrainRoot,
} from "../../hooks/lib/agy_session_reader.ts";
import { SessionGoneError } from "../../hooks/lib/codex_session_reader.ts";
import type { CallShell } from "./claude_session.ts";

/** A record being appended to can end in part of a line, so it is read again a few times. */
const READS = 5;
const REREAD_MS = 50;

/**
 * Antigravity transcript timestamps use whole-second ISO precision and PreToolUse hooks run before
 * bash starts (measured 11.5–29.5 s on live sessions), so allow small clock skew and bounded hook
 * latency while rejecting stale turns.
 */
export const AGY_LAUNCH_EARLY_MS = 1_000;
export const AGY_LAUNCH_LATE_MS = 60_000;

/**
 * Window for matching an unattributed first-message history entry (no conversationId) and for
 * bounded forward clock-skew/truncation tolerance when pairing same-conversation entries.
 */
export const AGY_HISTORY_WINDOW_MS = 5_000;

/**
 * Normalize a message for Check 3 typed-history comparison:
 * - For Antigravity Director commands (`/director` or `/webjam-tasks:director`), treat both command
 *   names as equal and ignore leading/trailing spacing and spacing right after the command name,
 *   while keeping every other word and character of the arguments exact.
 * - For all other messages, keep exact text equality.
 */
export function normalizeAgyHistoryText(text: string): string {
  const trimmed = text.trim();
  const match = /^\/(?:webjam-tasks:)?director(?=$|\s)([\s\S]*)$/i.exec(trimmed);
  if (!match) return text;
  const rest = match[1].trimStart();
  return rest ? `/director ${rest}` : "/director";
}

export function sameAgyHistoryText(a: string, b: string): boolean {
  return normalizeAgyHistoryText(a) === normalizeAgyHistoryText(b);
}

type Env = (name: string) => string | undefined;

export interface AgyHistoryEntry {
  conversationId: string | null;
  text: string;
  timestampMs: number;
  workspace?: string;
}

export interface AgyToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface AgyTranscriptRow {
  type: string;
  source?: string;
  status?: string;
  step_index?: number;
  created_at?: string;
  timestamp?: string;
  model?: string;
  content?: string;
  conversationId?: string;
  conversation_id?: string;
  parentConversationId?: string;
  tool_calls?: AgyToolCall[];
}

export interface AgyRecord {
  sessionId: string;
  path: string;
  raw: string;
  rows: AgyTranscriptRow[];
}

export interface AgyListedCall {
  id: string;
  stepIndex: number;
  rowIndex: number;
  command: string;
  model?: string;
  listedAt: number;
}

export function agyCliDir(home: string): string {
  if (!home || !home.startsWith("/")) {
    throw new Error("Cannot locate Antigravity state: HOME is unavailable");
  }
  return join(home, ".gemini", "antigravity-cli");
}

export function agyHistoryPath(home: string): string {
  return join(agyCliDir(home), "history.jsonl");
}

// Walk procfs up to the direct `agy` process and return this command's direct child shell first,
// then sibling shells launched by the same `agy` process within one second of it.
const AGY_SHELLS = `pid=$PPID; shell=; count=0
fields() { IFS= read -r stat < "/proc/$1/stat" && read -r -a f <<< "\${stat##*) }"; }
while (( pid > 1 )); do
  (( count += 1 )); (( count <= 65 )) || exit 1
  fields "$pid" || exit 1
  name=\${stat#*(}; name=\${name%)*}
  [[ $name == agy ]] && break
  shell=$pid; pid=\${f[1]}
done
(( pid > 1 )) && [[ -n $shell ]] && fields "$shell" || exit 1
own=\${f[19]}
for (( tries = 0;; tries += 1 )); do
  (( tries < 50 )) || exit 1
  now=\${EPOCHREALTIME//[!0-9]/}
  begun=$(fields self && echo "\${f[19]}") || exit 1
  (( took = \${EPOCHREALTIME//[!0-9]/} - now, took >= 0 && took <= 5000 )) && break
done
show() {
  fields "$1" || return
  (( f[1] == pid && f[19] - own <= 100 && own - f[19] <= 100 )) || return
  args=; while IFS= read -r -d '' arg; do args+="$arg "; done < "/proc/$1/cmdline" || return
  printf '%s\\0%s\\0' "$(( now / 1000 - (begun - f[19]) * 10 ))" "$args"
}
show "$shell"
for path in /proc/[0-9]*; do
  [[ \${path#/proc/} == "$shell" ]] || show "\${path#/proc/}"
done
exit 0`;

let cachedShells: Promise<CallShell[]> | undefined;

/** This command's direct Antigravity shell, then any sibling shells started around the same time. */
export function agyCallShells(): Promise<CallShell[]> {
  return cachedShells ??= (async () => {
    const result = await new Deno.Command("/bin/bash", {
      args: ["-c", AGY_SHELLS],
      stdout: "piped",
      stderr: "null",
    }).output();
    const parts = new TextDecoder().decode(result.stdout).split("\0").slice(0, -1);
    const found: CallShell[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      found.push({ launchedAt: Number(parts[i]), args: parts[i + 1] });
    }
    if (!result.success || !found.length || !Number.isFinite(found[0].launchedAt)) {
      cachedShells = undefined;
      throw new Error("The Antigravity calling shell cannot be read");
    }
    return found;
  })();
}

/** Format any Check 3 (Antigravity typed history) failure with its cause and recovery step. */
export function agyHistoryCheck3Error(cause: string): Error {
  return new Error(
    `Check 3 (typed history) failed: ${cause}; type the request again as its own message`,
  );
}

/** Name the Neon check whose evidence cannot be read, with its cause and recovery step. */
export function agyUnreadableCheck(check: string, cause: string): string {
  return `Check ${check} failed: ${cause}; once it can be read, type the request again as its own message`;
}

/** Parse Antigravity's typed terminal history (`history.jsonl`). Malformed entries fail closed. */
export function parseAgyHistory(raw: string): AgyHistoryEntry[] {
  if (raw && !raw.endsWith("\n")) {
    throw agyHistoryCheck3Error("The Antigravity typed history is incomplete");
  }
  const entries: AgyHistoryEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw agyHistoryCheck3Error("The Antigravity typed history is unreadable");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw agyHistoryCheck3Error("Invalid Antigravity typed history entry");
    }
    const row = parsed as Record<string, unknown>;
    const hasDisplay = row.display !== undefined;
    const hasText = row.text !== undefined;
    if (!hasDisplay && !hasText) {
      throw agyHistoryCheck3Error("Invalid Antigravity typed history entry");
    }
    if (hasDisplay && typeof row.display !== "string") {
      throw agyHistoryCheck3Error("Invalid Antigravity typed history entry");
    }
    if (hasText && typeof row.text !== "string") {
      throw agyHistoryCheck3Error("Invalid Antigravity typed history entry");
    }
    if (hasDisplay && hasText && row.display !== row.text) {
      throw agyHistoryCheck3Error("Conflicting text fields in Antigravity typed history entry");
    }
    const text = (hasDisplay ? row.display : row.text) as string;
    let timestampMs: number;
    if (typeof row.timestamp === "number") {
      if (!Number.isFinite(row.timestamp) || row.timestamp <= 0) {
        throw agyHistoryCheck3Error("Invalid Antigravity typed history timestamp");
      }
      timestampMs = row.timestamp;
    } else if (typeof row.timestamp === "string") {
      timestampMs = Date.parse(row.timestamp);
      if (!Number.isFinite(timestampMs)) {
        throw agyHistoryCheck3Error("Invalid Antigravity typed history timestamp");
      }
    } else {
      throw agyHistoryCheck3Error("Invalid Antigravity typed history timestamp");
    }
    let conversationId: string | null = null;
    if (row.conversationId !== undefined && row.conversationId !== null) {
      if (typeof row.conversationId !== "string" || !row.conversationId.trim()) {
        throw agyHistoryCheck3Error("Invalid Antigravity typed history conversationId");
      }
      conversationId = row.conversationId;
    }
    if (row.workspace !== undefined && typeof row.workspace !== "string") {
      throw agyHistoryCheck3Error("Invalid Antigravity typed history workspace");
    }
    entries.push({
      conversationId,
      text,
      timestampMs,
      ...(typeof row.workspace === "string" ? { workspace: row.workspace } : {}),
    });
  }
  return entries;
}

/** Read and parse Antigravity's typed terminal history from `$HOME/.gemini/antigravity-cli/history.jsonl`. */
export async function readAgyHistory(home: string): Promise<AgyHistoryEntry[]> {
  const path = agyHistoryPath(home);
  for (let attempt = 1;; attempt++) {
    let raw: string;
    try {
      raw = await Deno.readTextFile(path);
    } catch {
      throw agyHistoryCheck3Error(`The Antigravity typed history cannot be read: ${path}`);
    }
    try {
      return parseAgyHistory(raw);
    } catch (error) {
      if (attempt === READS) throw error;
      await new Promise((done) => setTimeout(done, REREAD_MS));
    }
  }
}

/** Parse one complete Antigravity conversation transcript (`transcript_full.jsonl`). */
export function parseAgyTranscript(raw: string, sessionId: string): AgyTranscriptRow[] {
  if (!raw || !raw.endsWith("\n")) {
    throw new Error("The Antigravity conversation record is incomplete");
  }
  const rows: AgyTranscriptRow[] = [];
  for (const line of raw.slice(0, -1).split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error("The Antigravity conversation record is unreadable");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid Antigravity conversation entry");
    }
    const row = parsed as Record<string, unknown>;
    if (typeof row.type !== "string" || !row.type) {
      throw new Error("Invalid Antigravity conversation entry");
    }
    if (
      (row.conversationId !== undefined && row.conversationId !== sessionId) ||
      (row.conversation_id !== undefined && row.conversation_id !== sessionId) ||
      row.parentConversationId !== undefined
    ) {
      throw new Error("Foreign or nested Antigravity conversation");
    }
    rows.push(row as unknown as AgyTranscriptRow);
  }
  return rows;
}

/** Locate one conversation's transcript path, validating it stays under `<brain>/<id>/.system_generated/`. */
export async function locateAgyTranscript(
  sessionId: string,
  env: Env,
  verifiedPath?: string,
): Promise<string> {
  if (!isSafeAgyConversationId(sessionId)) {
    throw new Error("Invalid Antigravity conversation identifier");
  }
  if (verifiedPath !== undefined) {
    parseAntigravityBrainRoot(verifiedPath, sessionId);
    try {
      const stat = await Deno.stat(verifiedPath);
      if (!stat.isFile) throw new Error("not a file");
      return verifiedPath;
    } catch {
      throw new SessionGoneError(`The Antigravity conversation record is missing: ${verifiedPath}`);
    }
  }
  const home = env("HOME");
  const logsDir = join(agyCliDir(home ?? ""), "brain", sessionId, ".system_generated", "logs");
  for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const candidate = join(logsDir, name);
    try {
      if ((await Deno.stat(candidate)).isFile) return candidate;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw new Error(`The Antigravity conversation record cannot be accessed: ${candidate}`);
      }
    }
  }
  throw new SessionGoneError(`No Antigravity conversation record found for ${sessionId}`);
}

/** Read and validate one Antigravity main conversation transcript. */
export async function readAgyRecord(
  sessionId: string,
  env: Env,
  verifiedPath?: string,
): Promise<AgyRecord> {
  const path = await locateAgyTranscript(sessionId, env, verifiedPath);
  for (let attempt = 1;; attempt++) {
    let raw: string;
    try {
      raw = await Deno.readTextFile(path);
    } catch {
      throw new Error(`The Antigravity conversation record cannot be read: ${path}`);
    }
    try {
      return { sessionId, path, raw, rows: parseAgyTranscript(raw, sessionId) };
    } catch (error) {
      if (attempt === READS) throw error;
      await new Promise((done) => setTimeout(done, REREAD_MS));
    }
  }
}

/** The sources that Antigravity gives to rows that nobody typed. */
const AUTOMATED_SOURCES: readonly unknown[] = ["MODEL", "SYSTEM", "SYSTEM_SDK"];

/**
 * Whether a row is, or could be, a typed message. A damaged type or source still counts, so that a
 * stop never disappears before its row is checked.
 */
export const isAgyUserRow = ({ type, source }: AgyTranscriptRow): boolean =>
  source === "USER_EXPLICIT" || type === "USER_INPUT" && !AUTOMATED_SOURCES.includes(source);

/** Extract the first explicit `USER_INPUT` prompt text and timestamp from a transcript. */
export function firstAgyUserMessage(
  raw: string,
  sessionId: string,
): { text: string; sentAtMs: number } | null {
  const rows = parseAgyTranscript(raw, sessionId);
  for (const row of rows) {
    if (!isAgyUserRow(row)) continue;
    const match = typeof row.content === "string" &&
      /^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/.exec(row.content);
    const sentAtMs = Date.parse(String(row.created_at ?? ""));
    const typed = row.type === "USER_INPUT" && row.source === "USER_EXPLICIT";
    if (!typed || !match || !Number.isFinite(sentAtMs)) {
      throw new Error("Invalid Antigravity user input step");
    }
    return { text: match[1], sentAtMs };
  }
  return null;
}

/**
 * Return true when any sibling conversation under `brainRoot` has a first user message with the
 * same words within five seconds of `targetMs`. Skips transcripts last modified before the
 * request window, retries mid-write sibling reads a few times, and fails closed with Check 3.
 */
export async function hasPeerFirstMessageMatch(
  brainRoot: string,
  sessionId: string,
  text: string,
  targetMs: number,
): Promise<boolean> {
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(brainRoot)) entries.push(entry);
  } catch {
    throw agyHistoryCheck3Error(
      `Cannot inspect sibling Antigravity conversations under ${brainRoot}`,
    );
  }
  const mtimeCutoffMs = targetMs - AGY_HISTORY_WINDOW_MS - 1_000;
  for (const entry of entries) {
    if (!entry.isDirectory || entry.name === sessionId || !isSafeAgyConversationId(entry.name)) {
      continue;
    }
    const logsDir = join(brainRoot, entry.name, ".system_generated", "logs");
    let transcriptPath: string | undefined;
    let transcriptStat: Deno.FileInfo | undefined;
    for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
      const candidate = join(logsDir, name);
      try {
        const stat = await Deno.stat(candidate);
        if (stat.isFile) {
          transcriptPath = candidate;
          transcriptStat = stat;
          break;
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) {
          throw agyHistoryCheck3Error(
            `Cannot inspect sibling Antigravity conversation ${entry.name}`,
          );
        }
      }
    }
    if (!transcriptPath || !transcriptStat) continue;
    if (transcriptStat.mtime !== null && transcriptStat.mtime.getTime() < mtimeCutoffMs) {
      continue;
    }
    let first: { text: string; sentAtMs: number } | null;
    for (let attempt = 1;; attempt++) {
      let raw: string;
      try {
        raw = await Deno.readTextFile(transcriptPath);
      } catch {
        throw agyHistoryCheck3Error(
          `Cannot read sibling Antigravity conversation ${entry.name}`,
        );
      }
      try {
        first = firstAgyUserMessage(raw, entry.name);
        break;
      } catch (error) {
        if (attempt === READS) {
          const detail = error instanceof Error ? error.message : String(error);
          throw agyHistoryCheck3Error(
            `Cannot read sibling Antigravity conversation ${entry.name}: ${detail}`,
          );
        }
        await new Promise((done) => setTimeout(done, REREAD_MS));
      }
    }
    if (
      first && sameAgyHistoryText(first.text, text) &&
      Math.abs(first.sentAtMs - targetMs) <= AGY_HISTORY_WINDOW_MS
    ) {
      return true;
    }
  }
  return false;
}

export type HistoryMatchOutcome =
  | { kind: "matched"; entry: AgyHistoryEntry; entryIndex: number; unattributed: boolean }
  | { kind: "unmatched" }
  | { kind: "ambiguous"; reason: string };

export interface AgyUserTurnInput {
  text: string;
  sentAtMs: number;
  isFirstMessage: boolean;
}

/** Match a single user turn against typed history synchronously (peer check runs when async). */
export function matchAgyHistorySync(
  history: readonly AgyHistoryEntry[],
  sessionId: string,
  text: string,
  sentAtMs: number,
  isFirstMessage: boolean,
): HistoryMatchOutcome {
  return matchAgyTurnsSync(history, sessionId, [{ text, sentAtMs, isFirstMessage }])[0];
}

/**
 * Match all user turns in a conversation against typed history synchronously:
 * - Same-conversation entries (`conversationId === sessionId`) are paired chronologically with
 *   turns of the same normalized text, allowing arbitrary delivery wait while requiring each
 *   entry to be typed before (or within small forward skew of) the turn and rejecting ambiguous
 *   or overlapping pairs in either direction.
 * - Only the first message of a session may fall back to an unattributed entry
 *   (`conversationId === null`), strictly within the five-second window and unique in both
 *   directions.
 */
export function matchAgyTurnsSync(
  history: readonly AgyHistoryEntry[],
  sessionId: string,
  turns: readonly AgyUserTurnInput[],
): HistoryMatchOutcome[] {
  const outcomes: HistoryMatchOutcome[] = turns.map(() => ({ kind: "unmatched" }));
  const groups = new Map<string, Array<{ turn: AgyUserTurnInput; turnIndex: number }>>();
  for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
    const turn = turns[turnIndex];
    const key = normalizeAgyHistoryText(turn.text);
    const list = groups.get(key);
    if (list) list.push({ turn, turnIndex });
    else groups.set(key, [{ turn, turnIndex }]);
  }

  for (const [key, groupTurns] of groups) {
    const sessionEntries: Array<{ entry: AgyHistoryEntry; entryIndex: number }> = [];
    const unattributedEntries: Array<{ entry: AgyHistoryEntry; entryIndex: number }> = [];
    for (let entryIndex = 0; entryIndex < history.length; entryIndex++) {
      const entry = history[entryIndex];
      if (normalizeAgyHistoryText(entry.text) !== key) continue;
      if (entry.conversationId === sessionId) {
        sessionEntries.push({ entry, entryIndex });
      } else if (entry.conversationId === null) {
        unattributedEntries.push({ entry, entryIndex });
      }
    }
    sessionEntries.sort((a, b) =>
      a.entry.timestampMs - b.entry.timestampMs || a.entryIndex - b.entryIndex
    );

    let remainingTurns = groupTurns;
    const firstItem = groupTurns[0];
    const hasEarlierSessionEntryForFirst = sessionEntries.some((item) =>
      item.entry.timestampMs <= firstItem.turn.sentAtMs + AGY_HISTORY_WINDOW_MS
    );
    if (firstItem.turn.isFirstMessage && !hasEarlierSessionEntryForFirst) {
      const candidates = unattributedEntries.filter((item) =>
        Math.abs(item.entry.timestampMs - firstItem.turn.sentAtMs) <= AGY_HISTORY_WINDOW_MS
      );
      if (candidates.length === 1) {
        const chosen = candidates[0];
        const competingTurns = groupTurns.filter((item) =>
          Math.abs(chosen.entry.timestampMs - item.turn.sentAtMs) <= AGY_HISTORY_WINDOW_MS
        );
        if (competingTurns.length > 1) {
          for (const item of competingTurns) {
            outcomes[item.turnIndex] = {
              kind: "ambiguous",
              reason:
                "More than one transcript turn matches the same typed history entry within five seconds",
            };
          }
          const ambiguousSet = new Set(competingTurns.map((item) => item.turnIndex));
          remainingTurns = groupTurns.filter((item) => !ambiguousSet.has(item.turnIndex));
        } else {
          outcomes[firstItem.turnIndex] = {
            kind: "matched",
            entry: chosen.entry,
            entryIndex: chosen.entryIndex,
            unattributed: true,
          };
          remainingTurns = groupTurns.slice(1);
        }
      } else if (candidates.length > 1) {
        outcomes[firstItem.turnIndex] = {
          kind: "ambiguous",
          reason:
            "More than one unattributed first-message history entry matches within five seconds",
        };
        remainingTurns = groupTurns.slice(1);
      }
    }

    if (remainingTurns.length === 0) continue;
    const lastTurnMs = remainingTurns.reduce(
      (max, item) => Math.max(max, item.turn.sentAtMs),
      -Infinity,
    );
    const eligibleEntries = sessionEntries.filter((item) =>
      item.entry.timestampMs <= lastTurnMs + AGY_HISTORY_WINDOW_MS
    );

    let tStart = 0;
    let hStart = 0;
    while (tStart < remainingTurns.length) {
      let tEnd = tStart + 1;
      let hEnd = hStart;
      let maxSentAt = remainingTurns[tStart].turn.sentAtMs;
      while (true) {
        while (
          hEnd < eligibleEntries.length &&
          eligibleEntries[hEnd].entry.timestampMs <= maxSentAt + AGY_HISTORY_WINDOW_MS
        ) {
          hEnd++;
        }
        if (hEnd === hStart) {
          // No earlier session entry is available for this turn; leave it unmatched.
          break;
        }
        if (tEnd >= remainingTurns.length) break;
        const nextTurn = remainingTurns[tEnd].turn;
        const hasFreshEntry = hEnd < eligibleEntries.length &&
          eligibleEntries[hEnd].entry.timestampMs <= nextTurn.sentAtMs + AGY_HISTORY_WINDOW_MS;
        if (hasFreshEntry) break;
        // Next turn has no fresh entry of its own; it competes with the entries already in range.
        maxSentAt = Math.max(maxSentAt, nextTurn.sentAtMs);
        tEnd++;
      }

      const turnCount = tEnd - tStart;
      const entryCount = hEnd - hStart;
      if (turnCount === 1 && entryCount === 0) {
        outcomes[remainingTurns[tStart].turnIndex] = { kind: "unmatched" };
      } else if (turnCount === 1 && entryCount === 1) {
        outcomes[remainingTurns[tStart].turnIndex] = {
          kind: "matched",
          entry: eligibleEntries[hStart].entry,
          entryIndex: eligibleEntries[hStart].entryIndex,
          unattributed: false,
        };
      } else {
        const reason = turnCount > 1 && entryCount === 1
          ? "More than one transcript turn matches the same typed history entry"
          : "More than one typed history entry matches this conversation, time and text";
        for (let i = tStart; i < tEnd; i++) {
          outcomes[remainingTurns[i].turnIndex] = { kind: "ambiguous", reason };
        }
      }
      tStart = tEnd;
      hStart = hEnd;
    }
  }

  return outcomes;
}

/** Match a user turn against typed history, enforcing unique conversation for unattributed first messages. */
export async function matchAgyHistory(
  history: readonly AgyHistoryEntry[],
  sessionId: string,
  text: string,
  sentAtMs: number,
  isFirstMessage: boolean,
  brainRoot?: string,
): Promise<HistoryMatchOutcome> {
  const outcome = matchAgyHistorySync(history, sessionId, text, sentAtMs, isFirstMessage);
  if (outcome.kind !== "matched" || !outcome.unattributed) return outcome;
  if (!brainRoot) {
    throw new Error(
      "Cannot verify unique first-message conversation without Antigravity brain root",
    );
  }
  if (await hasPeerFirstMessageMatch(brainRoot, sessionId, text, outcome.entry.timestampMs)) {
    return {
      kind: "ambiguous",
      reason: "Another Antigravity conversation has the same first message within five seconds",
    };
  }
  return outcome;
}

/** Match all user turns in a conversation against typed history with peer-conversation uniqueness. */
export async function matchAgyTurns(
  history: readonly AgyHistoryEntry[],
  sessionId: string,
  turns: readonly AgyUserTurnInput[],
  brainRoot?: string,
): Promise<HistoryMatchOutcome[]> {
  const outcomes = matchAgyTurnsSync(history, sessionId, turns);
  const resolved: HistoryMatchOutcome[] = [];
  for (let i = 0; i < outcomes.length; i++) {
    const outcome = outcomes[i];
    if (outcome.kind !== "matched" || !outcome.unattributed) {
      resolved.push(outcome);
      continue;
    }
    if (!brainRoot) {
      throw new Error(
        "Cannot verify unique first-message conversation without Antigravity brain root",
      );
    }
    if (
      await hasPeerFirstMessageMatch(brainRoot, sessionId, turns[i].text, outcome.entry.timestampMs)
    ) {
      resolved.push({
        kind: "ambiguous",
        reason: "Another Antigravity conversation has the same first message within five seconds",
      });
      continue;
    }
    resolved.push(outcome);
  }
  return resolved;
}

/**
 * Unwrap the exact command handed to `bash -c` by Antigravity, handling both direct `bash -c <cmd>`
 * and the `agy-skill-run.sh` PreToolUse rewrite (`<path>/agy-skill-run.sh [--flags ...] '<cmd>'`).
 */
export function agyRunsExactly(shell: CallShell, command: string): boolean {
  const trimmed = shell.args.endsWith(" ") ? shell.args.slice(0, -1) : shell.args;
  const marker = " -c ";
  const at = trimmed.indexOf(marker);
  if (at < 0) return false;
  const payload = trimmed.slice(at + marker.length);
  if (payload === command) return true;
  // Match rewritten form: `<path>/.claude/hooks/agy-skill-run.sh [--flag '...']* '<escaped>'`
  const escaped = `'${command.replaceAll("'", "'\\''")}'`;
  if (!payload.endsWith(escaped)) return false;
  const prefix = payload.slice(0, payload.length - escaped.length);
  return /^\/[^\s']+\/\.claude\/hooks\/agy-skill-run\.sh (?:\s*--(?:conversation-id|model-name|transcript-path) '(?:[^']|'\\'')*' )*$/
    .test(prefix);
}

/**
 * Find the single running `run_command` call in the latest planner turn of the main conversation
 * matching the calling shell by command text and start time.
 */
export function agyCallByShell(
  record: AgyRecord,
  shells: readonly CallShell[],
): AgyListedCall | "ambiguous" | undefined {
  const [own, ...others] = shells;
  if (!own || !Number.isFinite(own.launchedAt)) return undefined;
  let lastPlannerIdx = -1;
  for (let i = record.rows.length - 1; i >= 0; i--) {
    const row = record.rows[i];
    if (row.type === "USER_INPUT") {
      // A newer user message arrived after the last planner turn; no earlier command is current.
      return undefined;
    }
    if (row.type === "PLANNER_RESPONSE" && row.source === "MODEL") {
      lastPlannerIdx = i;
      break;
    }
  }
  if (lastPlannerIdx < 0) return undefined;
  const planner = record.rows[lastPlannerIdx];
  const listedAt = Date.parse(String(planner.created_at ?? planner.timestamp ?? ""));
  if (!Number.isFinite(listedAt)) return undefined;
  const stepIndex = Number.isSafeInteger(planner.step_index) ? Number(planner.step_index) : -1;
  if (stepIndex < 0) return undefined;
  const toolCalls = Array.isArray(planner.tool_calls) ? planner.tool_calls : [];
  const calls: AgyListedCall[] = [];
  toolCalls.forEach((tc, idx) => {
    const cmd = tc && typeof tc === "object" && tc.name === "run_command" &&
        tc.args && typeof tc.args === "object"
      ? (tc.args as { CommandLine?: unknown }).CommandLine
      : undefined;
    if (typeof cmd !== "string" || !cmd) return;
    calls.push({
      id: `${stepIndex}:${idx}`,
      stepIndex,
      rowIndex: lastPlannerIdx,
      command: cmd,
      ...(typeof planner.model === "string" ? { model: planner.model } : {}),
      listedAt,
    });
  });
  const runs = (shell: CallShell, call: AgyListedCall) => {
    const delay = shell.launchedAt - call.listedAt;
    return delay >= -AGY_LAUNCH_EARLY_MS && delay <= AGY_LAUNCH_LATE_MS &&
      agyRunsExactly(shell, call.command);
  };
  const matches = calls.filter((call) => runs(own, call));
  if (matches.length === 0) return undefined;
  if (matches.length > 1 || others.some((shell) => runs(shell, matches[0]))) return "ambiguous";
  return matches[0];
}

/** Newest recorded model in an Antigravity main conversation transcript. */
export function newestAgyModel(record: AgyRecord): string | undefined {
  for (let i = record.rows.length - 1; i >= 0; i--) {
    const row = record.rows[i];
    if (
      row.type === "PLANNER_RESPONSE" && row.source === "MODEL" && typeof row.model === "string"
    ) {
      return row.model;
    }
  }
  return undefined;
}
