/**
 * Check a typed Claude Code Sonnet version against the turn responsible for the signed work.
 *
 * Sonnet's releases rank differently, so its version is evidence, never a claim. One session can
 * record several releases, through a model switch or through helpers. A version recorded somewhere
 * in the session therefore proves nothing about this work (web-jam-tools#2475).
 */
import { basename, dirname, join, resolve } from "@std/path";
import { readInterpreterScript, resolveCommandPath } from "../../hooks/lib/normalize_command.ts";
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
import { parseArgs as parseCreateIssueArgs } from "../create-issue/lib.ts";
import {
  agySetupAuthor,
  draftPrAuthor,
  filePlanPath,
  findBodyFlags,
  parseCommentArgs,
  parseEditIssueArgs,
  parseFilePlanFlags,
  parsePushFlags,
  parseReviewArgs,
  takeRepoDir,
} from "./signing_args.ts";
import { type PlainStep, plainSteps, unquoted } from "./plain_command.ts";
import { commitTimes, fileChanges, inCheckout, type Moment, physicalPath } from "./work_times.ts";
import denoConfig from "../../deno.json" with { type: "json" };

/** A call's own turn reaches the transcript a few seconds after its command starts. */
const CALL_WAIT_MS = 10_000;
const POLL_MS = 250;

interface Call {
  model: string;
  helper: boolean;
  /** When the call started and ended; it may have acted at any time between. */
  at: number;
  end: number;
  /** Where its two lines are in the one transcript that recorded it. */
  lines: { transcript: string; start: number; end: number };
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

/** The notice of a background command's end, which names the call that started it. */
const ENDED = /<tool-use-id>([^<]+)<\/tool-use-id>[^]*?<\/task-notification>/g;

function readRecord(text: string, transcript: string, helper: boolean): SessionRecord {
  // Background calls are kept under their own id and under the id of the task they started.
  const calls = new Map<string, Call>(), background = new Map<string, Call>();
  const finish = (call: Call, failed: boolean, at: unknown, line: number) => {
    call.state = failed ? "failed" : "done";
    call.end = Date.parse(String(at)) || Infinity;
    call.lines.end = line;
  };
  let newest: string | undefined;
  for (const [line, entry] of parseTranscriptJsonl(text).entries()) {
    const { origin, toolUseResult } = entry as {
      origin?: { kind?: string };
      toolUseResult?: { backgroundTaskId?: string };
    };
    const note = origin?.kind === "task-notification" ? entry.message?.content : undefined;
    for (const [, id] of typeof note === "string" ? note.matchAll(ENDED) : []) {
      const call = calls.get(id);
      if (call && background.has(id)) finish(call, false, entry.timestamp, line);
    }
    for (const block of blocks(entry)) {
      const call = block.type === "tool_result" && calls.get(String(block.tool_use_id));
      if (!call) continue;
      const failed = block.is_error === true;
      const stopped = !failed && /^(?:TaskStop|KillShell|KillBash)$/.test(call.name) &&
        background.get(String(call.input.task_id ?? call.input.shell_id));
      if (stopped) finish(stopped, false, entry.timestamp, line);
      const task = toolUseResult?.backgroundTaskId;
      if (!failed && (task || call.input.run_in_background)) {
        // This result says only that the command was started. It runs on until a notice of its end.
        for (const id of [String(block.tool_use_id), task]) if (id) background.set(id, call);
      } else finish(call, failed, entry.timestamp, line);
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
        end: Infinity,
        lines: { transcript, start: line, end: Infinity },
        cwd: typeof entry.cwd === "string" ? entry.cwd : "/",
        name: String(block.name),
        input: (block.input ?? {}) as Record<string, unknown>,
        state: "running",
      });
    }
  }
  return { calls: [...calls.values()], newest };
}

const EDIT_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
/** What one signing command signs: a file, or for text no file holds, the author it was given. */
interface Signature {
  file?: string;
  /** The folder a relative `file` is read from, when the command does not run there. */
  from?: string;
  author?: string;
}

/** Every script that signs, by its path in this checkout, with its own argument parser. */
const SIGNERS: Record<string, (args: string[]) => Signature | undefined> = {
  "scripts/create-draft-pr.sh": (args) => ({ author: draftPrAuthor(args) }),
  "scripts/create-issue.ts": (args) => ({ file: parseCreateIssueArgs(args).bodyFile }),
  "scripts/edit-issue.ts": (args) => {
    const { author, rest } = parseEditIssueArgs(args);
    const [body, second] = findBodyFlags(rest);
    if (!body?.value || second) return undefined;
    return { author, file: body.kind === "file" ? body.value : undefined };
  },
  "scripts/handle-agy-tasks.sh": (args) => ({ author: agySetupAuthor(args) }),
  "scripts/post-pr-comment.ts": (args) => ({ file: parseCommentArgs(args).bodyFile }),
  "scripts/post-pr-review.ts": (args) => ({ file: parseReviewArgs(args).bodyFile }),
  "scripts/push.ts": (given) => {
    const { repoDir, args } = takeRepoDir(given);
    const { fixComment, refusal } = parsePushFlags(args);
    return repoDir === null || refusal ? undefined : { file: fixComment, from: repoDir };
  },
  "src/design-issue/cli.ts": ([command, ...args]) =>
    /^file[-_]plan$/.test(command ?? "")
      ? { file: filePlanPath(parseFilePlanFlags(args)) }
      : undefined,
};
const realPath = (path: string | null): string | undefined => {
  try {
    return path === null ? undefined : Deno.realPathSync(path);
  } catch {
    return undefined; // Nothing is there, so it is none of this checkout's own files.
  }
};

const isFolder = (path: string): boolean => {
  try {
    return Deno.statSync(path).isDirectory;
  } catch {
    return false;
  }
};

/** The `deno.json` that `deno task` finds from `cwd`: the nearest one above it. */
function nearestConfig(cwd: string | null): string | undefined {
  for (let dir = cwd; dir !== null; dir = dir === dirname(dir) ? null : dirname(dir)) {
    for (const name of ["deno.json", "deno.jsonc"]) {
      const path = realPath(join(dir, name));
      if (path) return path;
    }
  }
}

/**
 * What this command signs, read as the command itself reads it. Only this checkout's own scripts
 * and tasks count: the signature being checked was asked for by one of them.
 */
function signature(
  { argv, cwd }: { argv: string[]; cwd: string | null },
  home: string,
): Signature & { cwd: string | null } | undefined {
  const root = realPath(new URL("../../", import.meta.url).pathname)!;
  const tool = basename(argv[0]);
  if (tool === "deno" && argv[1] === "task") {
    let i = 2, config: string | undefined;
    for (; argv[i]?.startsWith("-"); i++) {
      if (["-q", "--quiet"].includes(argv[i])) continue;
      const option = argv[i].match(/^(?:-c|--config)(?:=(.*))?$/);
      if (!option) return undefined; // Another option can change which task runs, or where.
      config = option[1] ?? argv[++i] ?? "";
    }
    const path = config === undefined
      ? nearestConfig(cwd)
      : realPath(resolveCommandPath(config, cwd, home));
    const task = (denoConfig.tasks as Record<string, string>)[argv[i]];
    if (path !== join(root, "deno.json") || !task) return undefined;
    // A task runs in the folder of its configuration, with the given arguments added at its end.
    const [, runner, file, fixed] =
      task.match(/^(deno run|bash) (?:.*? )??((?:src|scripts)\/\S+)((?: [\w-]+)*)$/) ?? [];
    if (!file) return undefined;
    const given = [...fixed.split(" ").filter(Boolean), ...argv.slice(i + 1)];
    return signature({ argv: [...runner.split(" "), file, ...given], cwd: root }, home);
  }
  let script: string | undefined, args = argv.slice(1), extension: string | undefined;
  if (["bash", "sh"].includes(tool)) [script, extension] = [args.shift(), ".sh"];
  else if (tool === "deno") {
    const run = readInterpreterScript(argv);
    if (run?.script?.kind !== "file") return undefined;
    [script, args, extension] = [run.script.path, run.args ?? [], ".ts"];
  } else if (argv[0].includes("/")) script = argv[0];
  const path = script && realPath(resolveCommandPath(script, cwd, home));
  if (!path || !path.startsWith(`${root}/`) || !path.endsWith(extension ?? "")) return undefined;
  const signed = SIGNERS[path.slice(root.length + 1)]?.(args);
  return signed && { ...signed, cwd };
}

/** The file an edit tool wrote. */
function editedFile(call: Call): string | undefined {
  const target = call.input.file_path ?? call.input.notebook_path;
  return EDIT_TOOLS.includes(call.name) && typeof target === "string"
    ? physicalPath(call.cwd, target)
    : undefined;
}

/** Shortens what a command prints, and leaves everything else about it alone. */
const SHOWN_IN_PART = /\s*\|\s*(?:tail|head)(?:\s+-\w+)*(?:\s+\d+)?\s*$/;
/** The scripts that sign, and the tasks that run them. */
const SIGNER_FILES = Object.keys(SIGNERS).map((path) => basename(path));
const SIGNER_TASKS = Object.entries(denoConfig.tasks as Record<string, string>)
  .filter(([, task]) => Object.keys(SIGNERS).some((path) => task.includes(path)))
  .map(([name]) => name);

/**
 * Whether this call is running the command that asked for the signature: a signing command given a
 * signed file or, when no file holds the text, given this author in the signed checkout. That is
 * certain only for a plain command that does nothing before it but change folder. For any other
 * command that names a signer, and so may be running it, this is null.
 */
function signing(call: Call, typed: string, work: SignedWork, home: string): boolean | null {
  const { command } = call.input;
  if (call.state !== "running" || call.name !== "Bash" || typeof command !== "string") return false;
  const files = (work.files ?? []).map((file) => physicalPath(Deno.cwd(), file));
  const names = (text: string) =>
    (SIGNER_FILES.some((name) => text.includes(name)) ||
      /\bdeno\b/.test(text) && SIGNER_TASKS.some((name) => text.includes(name))) &&
    (!files.length || files.some((file) => text.includes(basename(file))));
  const steps = plainSteps(command.replace(SHOWN_IN_PART, ""), call.cwd, home);
  if (!steps) return names(unquoted(command)) ? null : false;
  const asks = ({ argv, cwd }: PlainStep): boolean => {
    const limited = argv[0] === "timeout" && /^\d+[smh]?$/.test(argv[1]) && argv[2];
    const signed = signature({ argv: limited ? argv.slice(2) : argv, cwd }, home);
    if (!signed) return false;
    if (files.length) {
      const from = signed.from === undefined
        ? signed.cwd
        : resolveCommandPath(signed.from, signed.cwd, home, true);
      const file = resolveCommandPath(signed.file ?? "", from, home, true);
      return file !== null && files.includes(physicalPath("/", file));
    }
    return !signed.file && signed.author === typed &&
      (!work.dir || inCheckout(cwd, resolve(work.dir)));
  };
  const first = steps.findIndex(({ argv }) => argv[0] !== "cd");
  // The shell stops at the first folder it cannot enter, so then nothing after it is running.
  if (first < 0 || !steps.slice(1, first + 1).every(({ cwd }) => isFolder(cwd))) return false;
  if (asks(steps[first])) return true;
  const readsOnly = /^(?:echo|printf|cat|grep|rg|ls|head|tail|wc|test)$/;
  return steps.some((step) =>
      asks(step) || !readsOnly.test(basename(step.argv[0])) && names(step.argv.join(" "))
    )
    ? null
    : false;
}

const REDO =
  "Write the text again with an edit tool, or commit or amend the work again while no other " +
  "model is running a command";

/** A call that may have done the work, and when. */
interface Evidence extends Moment {
  call: Call;
  /** Whether nothing on another model was running then that could have done it instead. */
  certain: boolean;
}

/** The commands that were running at this moment; any of them may have done what happened then. */
const commandsAt = (calls: Call[], { from, to }: Moment): Call[] =>
  calls.filter((call) => call.name === "Bash" && call.at <= to && call.end >= from);

/** Whoever may have last changed this file. An edit tool names its file, so it needs no guess. */
function fileWriters(calls: Call[], file: string): { found: Evidence[]; guessed?: Moment } {
  const { written, touched } = fileChanges(file);
  if (!written) return { found: [] };
  const edits = calls.filter((call) => call.state !== "failed" && editedFile(call) === file);
  const at = (moment: Moment) => {
    const editors = edits.filter((call) => call.at <= moment.to && call.end >= moment.from);
    return editors.length ? editors : commandsAt(calls, moment);
  };
  const writers = at(written), touchers = touched ? at(touched) : [];
  const found = [...writers, ...touchers];
  const certain = writers.length > 0 && found.every((call) => call.model === found[0].model);
  return {
    found: found.map((call) => ({ call, certain, ...written })),
    ...(found.some((call) => call.name === "Bash") || !found.length
      ? { guessed: touched ?? written }
      : {}),
  };
}

/** The Sonnet turns that edited or committed in this checkout. */
function checkoutWorkers(calls: Call[], dir: string): { found: Evidence[]; guessed?: Moment } {
  const sonnet = (call: Call) => call.model.startsWith("claude-sonnet-");
  const edits = calls.flatMap((call) => {
    const file = call.state === "done" && sonnet(call) ? editedFile(call) : undefined;
    return file && inCheckout(file, dir)
      ? [{ call, certain: true, from: call.at, to: call.end }]
      : [];
  });
  const commits = commitTimes(dir);
  const found = commits.flatMap((moment) => {
    const running = commandsAt(calls, moment);
    const certain = running.every((call) => call.model === running[0].model);
    return running.filter(sonnet).map((call) => ({
      call,
      certain,
      from: Math.max(moment.from, call.at),
      to: Math.min(moment.to, call.end),
    }));
  });
  return { found: [...edits, ...found], guessed: commits.at(-1) };
}

/** Whether `item` is known to have happened only after `earlier`. */
function after(item: Evidence, earlier: Evidence): boolean {
  if (item.from !== earlier.to) return item.from > earlier.to;
  // Within one millisecond only a transcript's own order tells; two transcripts share none.
  return item.call.lines.transcript === earlier.call.lines.transcript &&
    item.call.lines.start > earlier.call.lines.end;
}

/** The evidence that may be the last: only certain work is known to have replaced earlier work. */
const possiblyLast = (evidence: Evidence[]): Evidence[] =>
  evidence.filter((item) => !evidence.some((other) => other.certain && after(other, item)));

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
  const home = env("HOME") ?? "";
  const main = await claudeSessionRecord(sessionId, home);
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
      cache.set(path, {
        stamp,
        record: readRecord(await Deno.readTextFile(path), path, path !== main),
      });
    }
    return [...cache.values()].map((item) => item.record);
  };
  const check = (models: string[], source: string, hint = "") => {
    if (models.some((model) => matchesClaudeModel(model, entry))) return;
    throw refuse(`${source} ran ${[...new Set(models)].join(", ")}${hint}`);
  };

  const wait = options.callWaitMs ?? CALL_WAIT_MS, deadline = Date.now() + wait;
  const files = (work.files ?? []).map((file) => physicalPath(Deno.cwd(), file));
  const dir = work.dir && resolve(work.dir);
  const matches = ({ call }: Evidence) => matchesClaudeModel(call.model, entry);
  // Every pass decides from one reading of the records, so new evidence is never half used.
  while (true) {
    const expired = Date.now() >= deadline;
    const records = await load();
    const calls = records.flatMap((record) => record.calls);
    // One text has one last writer, whatever model that was. A checkout holds many turns' work, so
    // another model's later change there does not take a Sonnet turn's own work away from it.
    const texts = files.map((file) => fileWriters(calls, file));
    const checkout = dir ? checkoutWorkers(calls, dir) : { found: [] };
    // With one model in the whole session, nothing recorded later can change the answer.
    const single = records.length === 1 &&
      [records[0].newest, ...calls.map((call) => call.model)].every((model) =>
        model === records[0].newest
      );
    // The call that did fresh work may not have reached the transcript yet, or may be an edit that
    // is still in progress.
    const fresh = [...texts, checkout].some(({ guessed }) =>
      guessed && guessed.to + wait > Date.now()
    );
    const editing = calls.some((call) =>
      call.state === "running" && files.includes(editedFile(call) ?? "")
    );
    if (!expired && !single && (fresh || editing)) {
      await new Promise((done) => setTimeout(done, POLL_MS));
      continue;
    }
    const writers = texts.flatMap(({ found }) => found), workers = possiblyLast(checkout.found);
    // A fix comment credits the work in the checkout; any other signature credits its own text.
    const [own, other] = work.fix ? [workers, writers] : [writers, workers];
    const producers = own.length ? own : other;
    const agreed = producers.every(matches);
    if (agreed && producers.some((item) => item.certain)) return;
    // The session that publishes a fix may sign it, so there the publishing turn counts as well.
    if (!agreed && !work.fix) {
      if (producers.some(matches)) {
        throw refuse(
          `turns on different models were running when this work was last done. ${REDO}, then sign`,
        );
      }
      return check(producers.map(({ call }) => call.model), "the turn that did this work");
    }

    // Nothing shows who did the work, so what remains is who is signing it.
    const hint = producers.length
      ? `, and another command was running when a ${version} turn may have done this work. ${REDO}`
      : "";
    // Without helpers only the main session can be signing, so its newest turn is the signer.
    if (records.length === 1 && !records[0].calls.some((call) => call.helper)) {
      if (!records[0].newest) throw refuse("this Claude Code session records no model");
      return check([records[0].newest], "this Claude Code session", hint);
    }
    const signs = new Map(calls.map((call) => [call, signing(call, typed, work, home)]));
    const models = new Set(
      calls.filter((call) => signs.get(call) !== false).map((call) => call.model),
    );
    if (models.size > 1) throw refuse("two running turns on different models could be signing");
    if ([...signs.values()].includes(true)) {
      return check([...models], "the turn signing this work", hint);
    }
    if (expired) {
      throw refuse(
        "no recorded turn wrote this work or is running this command. Write the body to a file " +
          "first, then sign from the session or helper that did the work, in a plain command that " +
          "names that file directly",
      );
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}
