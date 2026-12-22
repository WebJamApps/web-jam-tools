/**
 * Check a typed Claude Code Sonnet version against the turn responsible for the signed work.
 *
 * Sonnet's releases rank differently, so its version is evidence, never a claim. One session can
 * record several releases, through a model switch or through helpers. A version recorded somewhere
 * in the session therefore proves nothing about this work (web-jam-tools#2475).
 */
import { basename, dirname, join, resolve } from "@std/path";
import { analyzeBashWrites } from "../../hooks/lib/bash_write_targets.ts";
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
import {
  commitFolder,
  mayCommit,
  physicalPath,
  type PlainStep,
  plainSteps,
  unquoted,
} from "./plain_command.ts";
import denoConfig from "../../deno.json" with { type: "json" };

/** A call's own turn reaches the transcript a few seconds after its command starts. */
const CALL_WAIT_MS = 10_000;
const POLL_MS = 250;

interface Call {
  model: string;
  helper: boolean;
  /** When the call started and when its result was recorded; it may have acted at any time between. */
  at: number;
  end: number;
  /** Where its two lines are in the one transcript that recorded it. */
  lines: { transcript: string; start: number; end: number };
  cwd: string;
  name: string;
  input: Record<string, unknown>;
  /** A background call has only been started; the record of its end says how it finished. */
  state: "running" | "background" | "done" | "failed";
}
interface SessionRecord {
  calls: Call[];
  /** The model of the newest main-session turn; undefined for a helper's record. */
  newest?: string;
}

const blocks = (entry: TranscriptEntry): TranscriptContentBlock[] =>
  Array.isArray(entry.message?.content) ? entry.message.content : [];

/** The record of a background command's end, which names the call that started it. */
const ENDED = /<tool-use-id>([^<]+)<\/tool-use-id>[^]*?<\/task-notification>/g;

function readRecord(text: string, transcript: string, helper: boolean): SessionRecord {
  const calls = new Map<string, Call>();
  let newest: string | undefined;
  for (const [line, entry] of parseTranscriptJsonl(text).entries()) {
    const { origin, toolUseResult } = entry as {
      origin?: { kind?: string };
      toolUseResult?: {
        backgroundTaskId?: string;
        interrupted?: boolean;
        returnCodeInterpretation?: string;
        hiddenRunFailure?: unknown;
      };
    };
    const note = origin?.kind === "task-notification" ? entry.message?.content : undefined;
    for (const [ended, id] of typeof note === "string" ? note.matchAll(ENDED) : []) {
      const call = calls.get(id);
      if (call?.state !== "background") continue;
      call.state = / completed \(exit code 0\)<\/summary>/.test(ended) ? "done" : "failed";
      call.end = Date.parse(String(entry.timestamp)) || Infinity;
      call.lines.end = line;
    }
    for (const block of blocks(entry)) {
      const call = block.type === "tool_result" && calls.get(String(block.tool_use_id));
      if (!call) continue;
      // A command that ends in `grep` or `test` is not marked as an error when it exits with 1, even
      // when an earlier step is what failed; only this note says that it did not exit with 0.
      const { interrupted, returnCodeInterpretation, hiddenRunFailure } = toolUseResult ?? {};
      call.state = block.is_error === true || interrupted || returnCodeInterpretation ||
          hiddenRunFailure
        ? "failed"
        : "done";
      // Its result says only that it started, whether it was asked for or happened after a while.
      if (
        call.state === "done" && (call.input.run_in_background || toolUseResult?.backgroundTaskId)
      ) {
        call.state = "background";
        continue;
      }
      call.end = Date.parse(String(entry.timestamp)) || Infinity;
      call.lines.end = line;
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
/** Shell keywords in front of a command, wherever one can start. */
const LEADING_KEYWORDS =
  /(^|[;&|(\n'"])(\s*)(?:(?:if|then|elif|else|while|until|do|time|!|\{)\s+)+/g;

/** The checkout holding `path`, or undefined when none is on disk. */
function checkoutOf(path: string): string | undefined {
  for (let dir = physicalPath("/", path);; dir = dirname(dir)) {
    try {
      Deno.statSync(join(dir, ".git"));
      return Deno.realPathSync(dir);
    } catch { /* Not a checkout's top folder; try the folder above it. */ }
    if (dir === dirname(dir)) return undefined;
  }
}

/** Compare whole checkouts, so neither a sibling nor a worktree nested inside one counts. */
function inCheckout(path: string, dir: string): boolean {
  const [own, signed] = [checkoutOf(path), checkoutOf(dir)];
  return own && signed
    ? own === signed
    : `${physicalPath("/", path)}/`.startsWith(`${physicalPath("/", dir)}/`);
}

/** The Bash command with its variables that hold one literal value written out. */
function bashCommand(call: Call): string | undefined {
  const command = call.input.command;
  if (call.name !== "Bash" || typeof command !== "string") return undefined;
  const values = new Map<string, string | undefined>();
  for (
    const [, name, double, single, bare] of command.matchAll(
      /(?:^|[;&|\n(]|\bexport\s)\s*([A-Za-z_]\w*)=(?:"([^"$`\\]*)"|'([^']*)'|([^\s"'$`;&|()]+))(?=[\s;&|)]|$)/g,
    )
  ) {
    const value = double ?? single ?? bare;
    values.set(name, values.has(name) && values.get(name) !== value ? undefined : value);
  }
  return command.replace(
    /\$(?:\{(\w+)\}|(\w+))/g,
    (whole, braced, plain) => values.get(braced ?? plain) ?? whole,
  );
}

const realPath = (path: string | null): string | undefined => {
  try {
    return path === null ? undefined : Deno.realPathSync(path);
  } catch {
    return undefined; // Nothing is there, so it is none of this checkout's own files.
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

/**
 * Whether this call wrote a signed file: true or false when that is certain, otherwise null. Only an
 * edit tool or a plain command that sends its output to the file is certain to have written it.
 */
function wroteFile(call: Call, files: string[], home: string): boolean | null {
  const edited = editedFile(call);
  if (edited) return files.includes(edited);
  const command = bashCommand(call);
  if (!command) return false;
  const steps = plainSteps(String(call.input.command), call.cwd, home);
  if (steps?.some(({ output }) => output !== undefined && files.includes(output))) {
    return call.state === "done" || null;
  }
  if (steps?.some(({ opened }) => opened !== undefined && files.includes(opened))) return null;
  // Any other command can only be known to write this file when it names it.
  const names = files.map((file) => basename(file)), text = unquoted(command);
  if (!names.some((name) => text.includes(name))) return false;
  // What a command redirects to is read from its text alone, where a name the shell still has to
  // fill in, or the same name in another folder, may be this file.
  const redirected = [
    ...command.matchAll(/>[|&]?\s*((?:"[^"]*"|'[^']*'|\\[^]|[^\s"'\\;|&()<>])+)/g),
  ].map(([, target]) => unquoted(target));
  if (!steps && redirected.some((to) => /[$`*?[{]/.test(to) || names.some((n) => to.includes(n)))) {
    return null;
  }
  // The shared reader looks for a write only at the start of a command, and not after an `exit`. In
  // a command that is not plain, that may have ended only a part of it, so each piece is read alone.
  const started = command.replace(LEADING_KEYWORDS, "$1$2");
  const writes = [command, started, ...(steps ? [] : started.split(/[;&|\n(){}]+/))]
    .map((text) => analyzeBashWrites(text, { cwd: call.cwd, home }));
  // The folder a command changes to may be misread, so there only the file's name tells it apart.
  const moves = !steps && /\b(?:cd|pushd|popd)\b|\s(?:-C|--chdir)/.test(command);
  const wrote = writes.some(({ targets, replacedEntries, unknownDirectory }) =>
    !steps && unknownDirectory ||
    [...targets, ...replacedEntries].some((path) =>
      files.includes(physicalPath(call.cwd, path)) || moves && names.includes(basename(path))
    )
  );
  return wrote ? null : false;
}

/**
 * Whether this call edited a file or committed in the signed checkout: true or false when that is
 * certain, otherwise null. Only an edit tool or a plain command is certain to have done so.
 */
function changedCheckout(call: Call, dir: string, home: string): boolean | null {
  const edited = editedFile(call);
  if (edited) return call.state === "done" && inCheckout(edited, dir);
  const { command } = call.input;
  if (call.name !== "Bash" || typeof command !== "string") return false;
  const steps = plainSteps(command, call.cwd, home);
  if (!steps) return mayCommit(command) ? null : false;
  const changed = steps.map((step) => {
    const folder = commitFolder(step);
    return typeof folder === "string" ? inCheckout(folder, dir) : folder;
  });
  if (changed.includes(true)) return call.state === "done" || null;
  return changed.includes(null) ? null : false;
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
  if (first < 0 || first > 0 && !realPath(steps[first].cwd)) return false;
  if (asks(steps[first])) return true;
  const passesOn = ({ argv }: PlainStep) =>
    /^(?:env|nohup|nice|timeout|xargs|(?:ba|da)?sh)$/.test(argv[0]) && names(argv.join(" "));
  return steps.some((step) => asks(step) || passesOn(step)) ? null : false;
}

const REDO =
  "Write it again with an edit tool, or commit or amend it again in a plain command such as " +
  "`git -C <folder> commit -m <message>`";

/** A call and whether it is certain, rather than only possible, that it did the work. */
interface Evidence {
  call: Call;
  certain: boolean;
}

/** Whether `call` is known to have started only after `earlier` had ended. */
function startedAfter(call: Call, earlier: Call): boolean {
  if (call.at !== earlier.end) return call.at > earlier.end;
  // Within one millisecond only a transcript's own order tells; two transcripts share none.
  return call.lines.transcript === earlier.lines.transcript &&
    call.lines.start > earlier.lines.end;
}

/**
 * The evidence that may be the last. A call acts at some time between its start and its result, so
 * only certain work by a call that started after another one ended is known to have come later.
 */
function possiblyLast(evidence: Evidence[]): Evidence[] {
  return evidence.filter(({ call }) =>
    !evidence.some((other) => other.certain && startedAfter(other.call, call))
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

  const deadline = Date.now() + (options.callWaitMs ?? CALL_WAIT_MS);
  const files = (work.files ?? []).map((file) => physicalPath(Deno.cwd(), file));
  const dir = work.dir && resolve(work.dir);
  const matches = ({ call }: Evidence) => matchesClaudeModel(call.model, entry);
  // Every pass decides from one reading of the records, so new evidence is never half used.
  while (true) {
    const expired = Date.now() >= deadline;
    const records = await load();
    const calls = records.flatMap((record) => record.calls);
    const signs = new Map(calls.map((call) => [call, signing(call, typed, work, home)]));
    const signers = new Set(calls.filter((call) => signs.get(call) !== false));
    const writes = calls.flatMap((call) => {
      const wrote = wroteFile(call, files, home);
      return wrote === false ? [] : [{ call, certain: wrote === true && call.state === "done" }];
    });
    // A write still in progress can finish while this waits; only a finished one is evidence.
    if (!expired && writes.some(({ call }) => call.state === "running" && !signers.has(call))) {
      await new Promise((done) => setTimeout(done, POLL_MS));
      continue;
    }
    // A command that failed, or that also signs, may have rewritten the file before that point.
    const written = possiblyLast(
      writes.filter(({ call }) =>
        call.state === "done" ||
        call.name === "Bash" && (call.state !== "running" || signers.has(call))
      ),
    );
    if (!work.fix && written.some((item) => !item.certain && !matches(item))) {
      throw refuse(
        "a command on another model may have rewritten this file. Write it again with an edit tool " +
          "or a plain command such as `cat > <file> <<'EOF'`, then sign",
      );
    }
    // One text has one last writer, whatever model that was. A checkout holds many turns' work, so
    // another model's later change there does not take a Sonnet turn's own work away from it.
    const writers = written.filter((item) => item.certain);
    const workers = dir
      ? possiblyLast(calls.flatMap((call) => {
        if (call.state === "running" || !call.model.startsWith("claude-sonnet-")) return [];
        const changed = changedCheckout(call, dir, home);
        return changed === false ? [] : [{ call, certain: changed === true }];
      }))
      : [];
    // A fix comment credits the work in the checkout; any other signature credits its own text.
    const [own, other] = work.fix ? [workers, writers] : [writers, workers];
    const producers = own.length ? own : other;
    const agreed = producers.every(matches);
    if (agreed && producers.some((item) => item.certain)) return;
    // The session that publishes a fix may sign it, so there the publishing turn counts as well.
    if (!agreed && !work.fix) {
      if (producers.some(matches)) {
        throw refuse(
          `turns on different models may each have done this work last. ${REDO}, then sign`,
        );
      }
      return check(producers.map(({ call }) => call.model), "the turn that did this work");
    }

    // Nothing shows who did the work, so what remains is who is signing it.
    const hint = producers.length
      ? `, and a ${version} turn may have done the work but not in a way that shows it. ${REDO}`
      : "";
    // Without helpers only the main session can be signing, so its newest turn is the signer.
    if (records.length === 1 && !records[0].calls.some((call) => call.helper)) {
      if (!records[0].newest) throw refuse("this Claude Code session records no model");
      return check([records[0].newest], "this Claude Code session", hint);
    }
    const models = new Set([...signers].map((call) => call.model));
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
