/**
 * Check a typed Claude Code Sonnet version against the versions its session ran.
 *
 * Sonnet's releases rank differently, so its version is evidence, never a claim. Nothing on disk or
 * in the record shows reliably which turn did a piece of work. A session that ran more than one
 * Sonnet version, itself or through a helper, therefore signs as none of them (web-jam-tools#2475).
 */
import { join } from "@std/path";
import { parseTranscriptJsonl } from "../../hooks/lib/select_transcript_entry.ts";
import {
  claudeSessionRecord,
  claudeTurnModel,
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
/** A line that is still being written is read again after this long, a few times at most. */
const RETRY_MS = 250;
const READS = 5;

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Every Sonnet model that one session and its helpers ran. A record with a broken line throws. */
async function sessionSonnets(main: string): Promise<string[]> {
  let helpers: string[] = [];
  try {
    // Workflow helpers are recorded in folders below the directly started ones.
    helpers = await findSessionFiles(join(main.slice(0, -".jsonl".length), "subagents"), ".jsonl");
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const models = new Set<string>();
  for (const path of [main, ...helpers]) {
    for (const entry of parseTranscriptJsonl(await Deno.readTextFile(path), true)) {
      models.add(claudeTurnModel(entry));
    }
  }
  return [...models].filter((model) => /sonnet/i.test(model));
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
  let models: string[] | undefined;
  for (let read = 1; !models; read++) {
    try {
      models = await sessionSonnets(main);
    } catch (error) {
      if (read === READS) {
        throw refuse(`its session record cannot be read: ${(error as Error).message}`);
      }
      await pause(RETRY_MS);
    }
  }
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
