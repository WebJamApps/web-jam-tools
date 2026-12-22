/**
 * Check a typed Claude Code Sonnet version against the versions its session ran.
 *
 * Sonnet's releases rank differently, so its version is evidence, never a claim. Nothing on disk or
 * in the record shows reliably which turn did a piece of work. A session that ran more than one
 * Sonnet version, itself or through a helper, therefore signs as none of them (web-jam-tools#2475).
 */
import { basename, dirname, join } from "@std/path";
import {
  parseTranscriptJsonl,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import {
  claudeSessionRecord,
  isClaudeReply,
  matchesClaudeModel,
} from "../../scripts/running-model.ts";
import {
  findSessionFiles,
  readAuthorRoster,
  type RunningModelOptions,
} from "./codex_running_model.ts";

/**
 * How long after this process starts its session is read. The turn that runs the signing command can
 * reach the record later than the command starts, and no command can tell which call is its own.
 */
const RECORD_WAIT_MS = 5_000;
/** A record that is still being written is read again after this long, a few times at most. */
const RETRY_MS = 250;
const READS = 5;
/** A workflow's own log. It sits beside its helpers' records and never holds a reply. */
const WORKFLOW_LOG = "journal.jsonl";

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/**
 * What the reads of one session have found so far. Both sets only grow, so neither a record nor a
 * version is forgotten when a file is shortened or removed between two reads.
 */
interface Found {
  records: Set<string>;
  models: Set<string>;
}

/** Add the record of every helper that a workflow's own log says was started, written yet or not. */
function addStartedHelpers(log: string, entries: TranscriptEntry[], { records }: Found): void {
  let unreadable = false;
  for (const { type, agentId } of entries) {
    if (type !== "started") continue;
    if (typeof agentId === "string" && /^[\w-]+$/.test(agentId)) {
      records.add(join(dirname(log), `agent-${agentId}.jsonl`));
    } else unreadable = true;
  }
  // Every readable row counts first, so a damaged one never hides a helper named after it.
  if (unreadable) throw new Error("A workflow started a helper without a readable id");
}

/**
 * Add the models that one record's turns ran. A record that cannot show them all throws: one with a
 * broken line, a turn without a readable model, or no reply yet, as when a helper has just started.
 */
async function readRecord(path: string, found: Found): Promise<void> {
  const text = await Deno.readTextFile(path);
  const entries = parseTranscriptJsonl(text);
  const isLog = basename(path) === WORKFLOW_LOG;
  const replies = entries.filter((entry) =>
    // Claude Code also logs its requests, under this type and with no model.
    isClaudeReply(entry) &&
    !(entry.type === "api-request-blob" && entry.message?.model === undefined)
  );
  let unreadable = false;
  for (const entry of replies) {
    if (entry.isApiErrorMessage === true) continue;
    const model: unknown = entry.message?.model;
    if (typeof model === "string" && model.trim()) found.models.add(model);
    else unreadable = true;
  }
  if (isLog) addStartedHelpers(path, entries, found);
  // The complete lines count even when another one is broken, so this check comes last.
  parseTranscriptJsonl(text, true);
  if (unreadable) throw new Error("A turn has no readable model");
  if (!replies.length && !isLog) {
    throw new Error("A helper or the session itself has no recorded reply yet");
  }
}

/**
 * Read one session and its helpers once. Every record is read before the first failure is thrown,
 * so an unfinished one never hides what another shows.
 */
async function readSession(main: string, found: Found): Promise<void> {
  const failures: unknown[] = [];
  const helpers = join(main.slice(0, -".jsonl".length), "subagents");
  try {
    // Workflow helpers are recorded in folders below the directly started ones.
    if (await exists(helpers)) {
      for (const path of await findSessionFiles(helpers, ".jsonl")) found.records.add(path);
    }
  } catch (error) {
    failures.push(error);
  }
  // A workflow's log can add records while this loop runs, and they are read too.
  for (const path of found.records) {
    await readRecord(path, found).catch((error) => failures.push(error));
  }
  if (failures.length) throw failures[0];
}

export async function verifyClaudeSonnetAuthor(
  typed: string,
  sessionId: string | undefined,
  options: RunningModelOptions = {},
): Promise<void> {
  if (!/\bSonnet\b/iu.test(typed)) return;
  const refuse = (reason: string) => new Error(`Refusing to sign as '${typed}': ${reason}`);
  const version = typed.match(/^Claude Code — (?:Claude )?(Sonnet \d+(?:\.\d+)*)(?: \(High\))?$/u)
    ?.[1];
  const entry = `Claude ${version}`;
  if (!version || !(await (options.readRoster ?? readAuthorRoster)()).includes(entry)) {
    throw refuse("it does not name a model on the roster for Claude Code");
  }
  if (!sessionId) throw refuse("CLAUDE_CODE_SESSION_ID names no Claude Code session to check");

  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const main = await claudeSessionRecord(sessionId, env("HOME"));
  await pause(Math.max(0, (options.recordWaitMs ?? RECORD_WAIT_MS) - performance.now()));
  const found: Found = { records: new Set([main]), models: new Set() };
  for (let read = 1;; read++) {
    try {
      await readSession(main, found);
      break;
    } catch (error) {
      if (read === READS) {
        throw refuse(`its session record cannot be read: ${(error as Error).message}`);
      }
      await pause(RETRY_MS);
    }
  }
  const models = [...found.models].filter((model) => /sonnet/i.test(model));
  if (!models.length) throw refuse("this session recorded no Sonnet turn");
  const others = models.filter((model) => !matchesClaudeModel(model, entry)).join(", ");
  if (!others) return;
  throw refuse(
    models.some((model) => matchesClaudeModel(model, entry))
      ? `this session also ran ${others}, so it cannot show which version did the work. Do the ` +
        "work and sign it in a session that runs one Sonnet version"
      : `the Sonnet version this session ran is ${others}`,
  );
}
