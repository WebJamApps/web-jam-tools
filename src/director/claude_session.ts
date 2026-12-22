/**
 * src/director/claude_session.ts — what a Claude Code session records about a Director caller
 * ("Starting Director with Astra or Opus" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * A helper runs its commands under the main session's process and session ID, so neither one shows
 * who called. The records do: the main conversation and each helper write to separate files, and
 * each command is listed in the file of the conversation that ran it.
 */
import { join } from "@std/path";
import {
  parseTranscriptJsonl,
  type TranscriptContentBlock,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import { claudeSessionRecord } from "../../scripts/running-model.ts";
import { findSessionFiles } from "../shared/codex_running_model.ts";

/** A record being appended to can end in part of a line, so it is read again a few times. */
const READS = 5;
const REREAD_MS = 50;

/** The commands that reach a coordinator check. */
const DIRECTOR_COMMAND =
  /\bdeno\s+task\b(?:[^\n;&|]|\\\n)*?\s["']?director(?:[:"'\s]|$)|\s--director-run\b|\bscripts\/director\.ts\b/;

type Env = (name: string) => string | undefined;

export interface ClaudeRecord {
  sessionId: string;
  path: string;
  rows: TranscriptEntry[];
}

/** A Director command that has not finished. */
export interface DirectorCall {
  id: string;
  /** It outlives its tool call, as a watcher does. */
  background: boolean;
  /** The reply that made the call. It can reach the record seconds after the command starts. */
  reply?: TranscriptEntry;
}

async function readRows(path: string): Promise<TranscriptEntry[]> {
  for (let read = 1;; read++) {
    const text = await Deno.readTextFile(path);
    try {
      return parseTranscriptJsonl(text, true);
    } catch (error) {
      if (read === READS) throw new Error(`${(error as Error).message}: ${path}`);
      await new Promise((done) => setTimeout(done, REREAD_MS));
    }
  }
}

/** Read one session's main conversation. A missing, duplicated or damaged record throws. */
export async function readClaudeRecord(sessionId: string, env: Env): Promise<ClaudeRecord> {
  const path = await claudeSessionRecord(sessionId, env("HOME"));
  return { sessionId, path, rows: await readRows(path) };
}

/**
 * The main conversation's rows on its current branch, oldest first. Rewinding leaves the withdrawn
 * messages in the file. Compaction starts a new chain, which continues from the row before it.
 */
export function currentBranch(rows: readonly TranscriptEntry[]): TranscriptEntry[] {
  const position = new Map<string, number>();
  rows.forEach((row, index) => {
    if (typeof row.uuid !== "string") return;
    if (position.has(row.uuid)) throw new Error("The session record repeats a row");
    position.set(row.uuid, index);
  });
  const before = (end: number) =>
    rows.findLastIndex((row, index) =>
      index < end && typeof row.uuid === "string" && row.isSidechain !== true
    );
  const branch: TranscriptEntry[] = [];
  let index = before(rows.length);
  while (index >= 0) {
    const row = rows[index];
    branch.push(row);
    if (typeof row.parentUuid === "string") {
      const parent = position.get(row.parentUuid);
      if (parent === undefined || parent >= index) {
        throw new Error("The session record's message order cannot be read");
      }
      index = parent;
    } else index = row.subtype === "compact_boundary" ? before(index) : -1;
  }
  return branch.reverse();
}

/** The newest reply a model really gave on the current branch. */
export function newestReply(record: ClaudeRecord): TranscriptEntry | undefined {
  return currentBranch(record.rows).findLast((row) =>
    row.type === "assistant" && row.isApiErrorMessage !== true &&
    row.message?.model !== "<synthetic>"
  );
}

function blocks(row: TranscriptEntry): TranscriptContentBlock[] {
  const content = row.message?.content;
  return Array.isArray(content) ? content : [];
}

/** The text of a notice Claude Code writes when a background task ends, or "". */
function endNotice(row: TranscriptEntry): string {
  const attachment = row.attachment as Record<string, unknown> | undefined;
  const queued = row.type === "attachment" && attachment?.type === "queued_command";
  const source = queued ? attachment : row.type === "user" ? row : undefined;
  if ((source?.origin as { kind?: unknown } | undefined)?.kind !== "task-notification") return "";
  const text = queued ? attachment.prompt : row.message?.content;
  return typeof text === "string" && text.includes("<status>") ? text : "";
}

/** The Director commands that one conversation started and has not finished, oldest first. */
export function runningDirectorCalls(rows: readonly TranscriptEntry[]): DirectorCall[] {
  const calls = new Map<string, DirectorCall>();
  const add = (id: unknown, input: unknown, reply?: TranscriptEntry) => {
    const command = (input as { command?: unknown } | undefined)?.command;
    if (typeof id !== "string" || typeof command !== "string" || !DIRECTOR_COMMAND.test(command)) {
      return;
    }
    calls.set(id, { id, background: false, reply: reply ?? calls.get(id)?.reply });
  };
  for (const row of rows) {
    // The main conversation also lists a call here, before its command starts.
    if (row.type === "call-started") add(row.toolUseId, row.input);
    if (row.type !== "assistant") continue;
    for (const block of blocks(row)) if (block.type === "tool_use") add(block.id, block.input, row);
  }
  for (const row of rows) {
    for (const block of blocks(row)) {
      const call = block.type === "tool_result" && calls.get(String(block.tool_use_id));
      if (!call) continue;
      const result = row.toolUseResult as Record<string, unknown> | string | undefined;
      if (typeof result === "object" && (result?.backgroundTaskId || result?.taskId)) {
        call.background = true;
      } else calls.delete(call.id);
    }
    const notice = endNotice(row);
    if (!notice) continue;
    for (const id of calls.keys()) {
      if (notice.includes(`<tool-use-id>${id}</tool-use-id>`)) calls.delete(id);
    }
  }
  return [...calls.values()];
}

/** Whether this session has helpers, and whether one is running a Director command. */
export async function helperActivity(
  record: ClaudeRecord,
): Promise<"none" | "present" | "running-director"> {
  const directory = join(record.path.slice(0, -".jsonl".length), "subagents");
  let paths: string[];
  try {
    paths = await findSessionFiles(directory, ".jsonl");
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return "none";
    throw error;
  }
  for (const path of paths) {
    // Most helpers never name Director, and their records can be long.
    if (!(await Deno.readTextFile(path)).includes("director")) continue;
    if (runningDirectorCalls(await readRows(path)).length > 0) return "running-director";
  }
  return paths.length > 0 ? "present" : "none";
}
