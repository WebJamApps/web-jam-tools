/**
 * Check a typed Claude Code Sonnet version against the turn responsible for the signed work.
 *
 * Sonnet's releases rank differently, so its version is evidence, never a claim. One session can
 * record several releases, through a model switch or through helpers. A version recorded somewhere
 * in the session therefore proves nothing about this work (web-jam-tools#2475).
 */
import { basename, dirname, join, resolve } from "@std/path";
import { analyzeBashWrites, withoutRedirections } from "../../hooks/lib/bash_write_targets.ts";
import {
  ASSIGN_RE,
  commandPartsInFolders,
  readInterpreterScript,
  resolveCommandPath,
  resolveWrapperLayer,
  splitShellTokens,
} from "../../hooks/lib/normalize_command.ts";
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
import { commitFolder, MAY_COMMIT, plainSteps } from "./plain_command.ts";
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
  state: "running" | "done" | "failed";
}
interface SessionRecord {
  calls: Call[];
  /** The model of the newest main-session turn; undefined for a helper's record. */
  newest?: string;
}

const blocks = (entry: TranscriptEntry): TranscriptContentBlock[] =>
  Array.isArray(entry.message?.content) ? entry.message.content : [];

function readRecord(text: string, transcript: string, helper: boolean): SessionRecord {
  const calls = new Map<string, Call>();
  let newest: string | undefined;
  for (const [line, entry] of parseTranscriptJsonl(text).entries()) {
    for (const block of blocks(entry)) {
      const call = block.type === "tool_result" && calls.get(String(block.tool_use_id));
      if (!call) continue;
      call.state = block.is_error === true ? "failed" : "done";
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
const SHELL_KEYWORD = /^(?:if|then|elif|else|while|until|do|time|!|\{)$/;
/** The same words in front of a command, wherever one can start. */
const LEADING_KEYWORDS =
  /(^|[;&|(\n'"])((?:\s*(?:if|then|elif|else|while|until|do|time|!|\{)(?=\s))+)/g;
const SHELL = /^(?:ba|da|a|k|z)?sh$/;

/** The checkout holding `path`, or undefined when none is on disk. */
function checkoutOf(path: string): string | undefined {
  for (let dir = path;; dir = dirname(dir)) {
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
  return own && signed ? own === signed : path === dir || path.startsWith(`${dir}/`);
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

interface SimpleCommand {
  argv: string[];
  /** The folder it runs in, or null when that is not known. */
  cwd: string | null;
}

/**
 * Each command a Bash call names on this computer, whether or not it runs. This finds the running
 * call that asked for a signature; it is never evidence of finished work.
 */
function commandsIn(
  command: string,
  cwd: string | null,
  home: string,
  depth = 0,
): SimpleCommand[] {
  if (depth > 6) return [];
  return commandPartsInFolders(command, cwd, home).flatMap((part) => {
    if (part.script) return [];
    const words = withoutRedirections(splitShellTokens(part.text));
    const first = words.findIndex((word) => !SHELL_KEYWORD.test(word));
    let rest = first < 0 ? [] : words.slice(first), folder = part.cwd;
    while (true) {
      const at = rest.findIndex((token) => !ASSIGN_RE.test(token));
      if (at < 0) return [];
      const layer = resolveWrapperLayer(rest), name = basename(rest[at]);
      if (!layer) return [{ argv: rest.slice(at), cwd: folder }];
      if (layer.kind === "nested") {
        if (name === "ssh") return [];
        // The shared parser joins a shell's script and the arguments after it.
        const script = SHELL.test(name) ? rest[at + 2] : layer.command;
        return commandsIn(script, folder, home, depth + 1);
      }
      if (name === "env") {
        // One `env` uses its last folder; the next one starts from there.
        const options = rest.slice(at + 1, rest.length - layer.argv.length);
        const move = options.findLastIndex((token) => /^(?:-C|--chdir)/.test(token));
        if (move >= 0) {
          const attached = options[move].match(/^(?:-C|--chdir=)([^]+)/)?.[1];
          folder = resolveCommandPath(attached ?? options[move + 1] ?? "", folder, home);
        }
      }
      rest = layer.argv;
    }
  });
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
  { argv, cwd }: SimpleCommand,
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
    const [command, ...others] = commandsIn(task, root, home);
    if (!command || others.length || command.argv[1] === "task") return undefined;
    return signature({ argv: [...command.argv, ...argv.slice(i + 1)], cwd: root }, home);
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
    ? resolve(call.cwd, target)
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
  const names = files.map((file) => basename(file));
  if (!command || !names.some((name) => command.includes(name))) return false;
  const steps = plainSteps(String(call.input.command), call.cwd, home);
  if (steps?.some((step) => step.output !== undefined && files.includes(step.output))) {
    return call.state === "done" || null;
  }
  // What a command redirects to is read from its text alone, where a name still in a variable, or
  // the same name in another folder, may be this file.
  const redirected = [...command.matchAll(/>[|&]?\s*((?:"[^"]*"|'[^']*'|[^\s"';|&()<>])+)/g)];
  if (!steps && redirected.some(([, to]) => /[$`]/.test(to) || names.some((n) => to.includes(n)))) {
    return null;
  }
  // The shared reader looks for a write only at the start of a command.
  const writes = [command, command.replace(LEADING_KEYWORDS, "$1")]
    .map((text) => analyzeBashWrites(text, { cwd: call.cwd, home }));
  // The folder a command changes to may be misread, so there only the file's name tells it apart.
  const moves = !steps && /\b(?:cd|pushd|popd)\b|\s(?:-C|--chdir)/.test(command);
  const wrote = writes.some(({ targets, replacedEntries, unknownDirectory }) =>
    !steps && unknownDirectory ||
    [...targets, ...replacedEntries].some((path) =>
      files.includes(resolve(path)) || moves && names.includes(basename(path))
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
  if (!steps) return MAY_COMMIT.test(command.replace(/[\\'"]/g, "")) ? null : false;
  const changed = steps.map((step) => {
    const folder = commitFolder(step);
    return typeof folder === "string" ? inCheckout(folder, dir) : folder;
  });
  if (changed.includes(true)) return call.state === "done" || null;
  return changed.includes(null) ? null : false;
}

/**
 * Whether this call is still running the command that asked for the signature: a signing command
 * given a signed file or, when no file holds the text, given this author in the signed checkout.
 */
function signing(call: Call, typed: string, work: SignedWork, home: string): boolean {
  const command = call.state === "running" ? bashCommand(call) : undefined;
  if (!command) return false;
  const files = (work.files ?? []).map((file) => resolve(file));
  return commandsIn(command, call.cwd, home).some((item) => {
    const signed = signature(item, home);
    if (!signed) return false;
    if (files.length) {
      const { file, from, cwd } = signed;
      const folder = from === undefined ? cwd : resolveCommandPath(from, cwd, home);
      return files.includes(resolveCommandPath(file ?? "", folder, home) ?? "");
    }
    return !signed.file && signed.author === typed &&
      (!work.dir || item.cwd !== null && inCheckout(item.cwd, resolve(work.dir)));
  });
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
  const files = (work.files ?? []).map((file) => resolve(file));
  const dir = work.dir && resolve(work.dir);
  const matches = ({ call }: Evidence) => matchesClaudeModel(call.model, entry);
  // Every pass decides from one reading of the records, so new evidence is never half used.
  while (true) {
    const expired = Date.now() >= deadline;
    const records = await load();
    const calls = records.flatMap((record) => record.calls);
    const signers = new Set(calls.filter((call) => signing(call, typed, work, home)));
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
        call.name === "Bash" && (call.state === "failed" || signers.has(call))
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
    if (models.size === 1) return check([...models], "the turn signing this work", hint);
    if (expired) {
      throw refuse(
        "no recorded turn wrote this work or is running this command. Write the body to a file " +
          "first, then sign from the session or helper that did the work, naming that file directly",
      );
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}
