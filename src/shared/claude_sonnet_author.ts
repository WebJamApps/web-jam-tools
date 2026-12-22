/**
 * Check a typed Claude Code Sonnet version against the turn responsible for the signed work.
 *
 * Sonnet's releases rank differently, so its version is evidence, never a claim. One session can
 * record several releases, through a model switch or through helpers. A version recorded somewhere
 * in the session therefore proves nothing about this work (web-jam-tools#2475).
 */
import { basename, join, resolve } from "@std/path";
import {
  parseTranscriptJsonl,
  type TranscriptContentBlock,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import { claudeSessionRecord, matchesClaudeModel } from "../../scripts/running-model.ts";
import {
  findSessionFiles,
  readAuthorRoster,
  type RunningModelOptions,
  type SignedWork,
} from "./codex_running_model.ts";

/** A call's own turn reaches the transcript a few seconds after its command starts. */
const CALL_WAIT_MS = 10_000;
const POLL_MS = 250;

interface Call {
  model: string;
  helper: boolean;
  at: number;
  cwd: string;
  name: string;
  input: Record<string, unknown>;
  state: "running" | "done" | "failed";
}
interface SessionRecord {
  calls: Call[];
  /** The model of the newest main-session turn; undefined for a helper's record. */
  newest?: string;
}

const blocks = (entry: TranscriptEntry): TranscriptContentBlock[] =>
  Array.isArray(entry.message?.content) ? entry.message.content : [];

function readRecord(text: string, helper: boolean): SessionRecord {
  const calls = new Map<string, Call>();
  let newest: string | undefined;
  for (const entry of parseTranscriptJsonl(text)) {
    for (const block of blocks(entry)) {
      const call = block.type === "tool_result" && calls.get(String(block.tool_use_id));
      if (call) call.state = block.is_error === true ? "failed" : "done";
    }
    const model = entry.message?.model;
    if (entry.type !== "assistant" || entry.isApiErrorMessage === true || !model) continue;
    const sidechain = helper || entry.isSidechain === true;
    if (!sidechain) newest = model;
    for (const block of blocks(entry)) {
      if (block.type !== "tool_use") continue;
      calls.set(String(block.id), {
        model,
        helper: sidechain,
        at: Date.parse(String(entry.timestamp)) || 0,
        cwd: typeof entry.cwd === "string" ? entry.cwd : "/",
        name: String(block.name),
        input: (block.input ?? {}) as Record<string, unknown>,
        state: "running",
      });
    }
  }
  return { calls: [...calls.values()], newest };
}

const within = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

/** Whether this call wrote a signed file, or edited or committed in the signed checkout. */
function produced(call: Call, work: SignedWork): boolean {
  if (call.state === "failed") return false;
  const files = (work.files ?? []).map((file) => resolve(file));
  const dir = work.dir && resolve(work.dir);
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(call.name)) {
    const target = call.input.file_path ?? call.input.notebook_path;
    if (typeof target !== "string") return false;
    const path = resolve(call.cwd, target);
    return files.includes(path) || (!!dir && within(path, dir));
  }
  const command = call.input.command;
  if (call.name !== "Bash" || typeof command !== "string") return false;
  for (const [, target] of command.matchAll(/(?:>|\btee\s+(?:-a\s+)?)\s*["']?([^\s"'<>|;&()]+)/g)) {
    if (files.includes(resolve(call.cwd, target))) return true;
  }
  return !!dir && /\bgit\b[^|;&\n]*\scommit\b/.test(command) &&
    (within(resolve(call.cwd), dir) || command.includes(dir));
}

/** Whether this is the still-running command that asked for the signature. */
function signing(call: Call, typed: string, work: SignedWork): boolean {
  const command = call.input.command;
  return call.name === "Bash" && call.state === "running" && typeof command === "string" &&
    [typed, ...(work.files ?? []).map((file) => basename(file))].some((text) =>
      command.includes(text)
    );
}

/** Refuse a Sonnet signature whose tool, spelling, version or responsible turn does not match. */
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
  const work = options.work ?? {};
  const main = await claudeSessionRecord(sessionId, env("HOME"));
  const cache = new Map<string, { stamp: string; record: SessionRecord }>();
  const load = async (): Promise<SessionRecord[]> => {
    let helpers: string[] = [];
    try {
      // Workflow helpers are recorded in folders below the directly started ones.
      helpers = await findSessionFiles(
        join(main.slice(0, -".jsonl".length), "subagents"),
        ".jsonl",
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    for (const path of [main, ...helpers]) {
      const { size, mtime } = await Deno.stat(path);
      const stamp = `${size}:${mtime?.getTime()}`;
      if (cache.get(path)?.stamp === stamp) continue;
      cache.set(path, { stamp, record: readRecord(await Deno.readTextFile(path), path !== main) });
    }
    return [...cache.values()].map((item) => item.record);
  };
  const check = (models: string[], source: string) => {
    if (models.some((model) => matchesClaudeModel(model, entry))) return;
    throw refuse(`${source} ran ${[...new Set(models)].join(", ")}`);
  };

  let records = await load();
  const producer = records.flatMap((record) => record.calls)
    .filter((call) => call.model.startsWith("claude-sonnet-") && produced(call, work))
    .sort((a, b) => a.at - b.at).at(-1);
  // The session that publishes a fix may sign it, so there the publishing turn counts as well.
  if (producer && (!work.fix || matchesClaudeModel(producer.model, entry))) {
    return check([producer.model], "the turn that did this work");
  }

  // Without helpers only the main session can be signing, so its newest turn is the signer.
  const deadline = Date.now() + (options.callWaitMs ?? CALL_WAIT_MS);
  while (true) {
    if (records.length === 1 && !records[0].calls.some((call) => call.helper)) {
      if (!records[0].newest) throw refuse("this Claude Code session records no model");
      return check([records[0].newest], "this Claude Code session");
    }
    const callers = records.flatMap((record) => record.calls)
      .filter((call) => signing(call, typed, work));
    const models = new Set(callers.map((call) => call.model));
    if (models.size > 1) throw refuse("two running turns on different models could be signing");
    if (models.size === 1) return check([...models], "the turn signing this work");
    if (Date.now() >= deadline) {
      throw refuse(
        "no recorded turn wrote this work or is running this command. Write the body to a file " +
          "first, then sign from the session or helper that did the work",
      );
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
    records = await load();
  }
}
