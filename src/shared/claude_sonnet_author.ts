/**
 * Check a typed Claude Code Sonnet version against the versions its session ran.
 *
 * Sonnet's releases rank differently, so its version is evidence, never a claim. Nothing on disk or
 * in the record shows reliably which turn did a piece of work. A session that ran more than one
 * Sonnet version, itself or through a helper, therefore signs as none of them (web-jam-tools#2475).
 */
import { join } from "@std/path";
import {
  parseTranscriptJsonl,
  type TranscriptContentBlock,
} from "../../hooks/lib/select_transcript_entry.ts";
import { claudeSessionRecord, matchesClaudeModel } from "../../scripts/running-model.ts";
import {
  findSessionFiles,
  readAuthorRoster,
  type RunningModelOptions,
} from "./codex_running_model.ts";

/** A turn reaches its transcript a few seconds after the command it runs has started. */
const CALL_WAIT_MS = 10_000;
const POLL_MS = 250;

/** The Sonnet models one session and its helpers ran, and whether a command is still running. */
async function sessionSonnets(main: string): Promise<{ models: string[]; running: boolean }> {
  let helpers: string[] = [];
  try {
    // Workflow helpers are recorded in folders below the directly started ones.
    helpers = await findSessionFiles(join(main.slice(0, -".jsonl".length), "subagents"), ".jsonl");
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const models = new Set<string>(), commands = new Set<unknown>();
  for (const path of [main, ...helpers]) {
    for (const { type, message } of parseTranscriptJsonl(await Deno.readTextFile(path))) {
      if (type === "assistant" && /sonnet/i.test(message?.model ?? "")) models.add(message!.model!);
      const blocks: TranscriptContentBlock[] = Array.isArray(message?.content)
        ? message.content
        : [];
      for (const block of blocks) {
        if (block.type === "tool_use" && block.name === "Bash") commands.add(block.id);
        if (block.type === "tool_result") commands.delete(block.tool_use_id);
      }
    }
  }
  return { models: [...models], running: commands.size > 0 };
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
  const deadline = Date.now() + (options.callWaitMs ?? CALL_WAIT_MS);
  while (true) {
    const expired = Date.now() >= deadline;
    const { models, running } = await sessionSonnets(main);
    const others = models.filter((model) => !matchesClaudeModel(model, entry));
    if (others.length && others.length < models.length) {
      throw refuse(
        `this session also ran ${others.join(", ")}, so it cannot show which version did the ` +
          "work. Do the work and sign it in a session that runs one Sonnet version",
      );
    }
    if (others.length) throw refuse(`the Sonnet version this session ran is ${others.join(", ")}`);
    // Until the signing command itself is on record, the turn that runs it may be missing too.
    if (models.length && (running || expired)) return;
    if (expired) throw refuse("this session recorded no Sonnet turn");
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}
