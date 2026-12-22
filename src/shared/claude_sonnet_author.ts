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
  resolveThroughWrappers,
  splitShellTokens,
  stripGitGlobalOptions,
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
import { reaches, type Scope, scopesAt } from "./shell_scopes.ts";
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
/** A variable that can make git act on another repository than the folder it runs in. */
const GIT_REPOSITORY = /\bGIT_(?:DIR|COMMON_DIR|CONFIG\w*)\b/g;
const GIT_REPOSITORY_SETTING = /^(GIT_(?:DIR|COMMON_DIR|CONFIG\w*))(\+?=([^]*))?$/;
const EXPORT = /^(?:export|declare|typeset|readonly)$/;
/** Other commands that can change a variable of the shell they run in. */
const SETS_VARIABLES =
  /^(?:eval|source|\.|trap|alias|read|printf|mapfile|readarray|local|let|getopts)$/;
/** Commands whose parts may run several times, later or never. */
const COMPOUND =
  /^(?:for|case|select|function|if|then|elif|else|fi|while|until|do|done|esac|\{|\})$/;
/** A commit in text that is only read as a shell command later. */
const HIDDEN_COMMIT = /\bgit\b[^\n;|&]*\bcommit\b/;
const SHELL_KEYWORD = /^(?:if|then|elif|else|while|until|do|time|!|\{)$/;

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
  /** The settings in effect that choose git's repository; null where the value is not known. */
  git: Map<string, string | null>;
  /** It stands after `||` or inside an `if`, loop or `case`, so it may not have run. */
  optional: boolean;
}

/** A shell variable: its value, or null when that is not known, and whether git is given it. */
type Variable = { value?: string; exported: boolean } | null;
interface Change {
  name: string;
  scopes: Scope[];
  apply: (before: Variable) => Variable;
}
const UNSET: Variable = { exported: false };

/** What a command that sets or clears variables does to those choosing git's repository. */
function changesBy(tokens: string[], scopes: Scope[]): Change[] {
  const at = tokens.findIndex((token) => !ASSIGN_RE.test(token));
  const [builtin, ...args] = at < 0 ? [""] : tokens.slice(at);
  const flags = args.filter((token) => /^[-+]/.test(token)).join(" ");
  const known = builtin === "unset" ? /^(?:-v)?$/ : builtin === "export" ? /^$/ : /^(?:-x)?$/;
  const exports = builtin === "export" || flags === "-x";
  return (builtin ? args : tokens).flatMap((token) => {
    const [, name, assigned, value] = token.match(GIT_REPOSITORY_SETTING) ?? [];
    if (!name) return [];
    const apply = (before: Variable): Variable => {
      if (!known.test(flags) || assigned?.startsWith("+")) return null;
      if (builtin === "unset") return UNSET;
      if (exports) {
        return assigned ? { value, exported: true } : before && { ...before, exported: true };
      }
      return assigned ? before && { ...before, value } : before;
    };
    return [{ name, scopes, apply }];
  });
}

/**
 * Each simple command a Bash call runs on this computer, in order. `given` holds the settings it
 * starts with. A setting whose effect here is uncertain is null, never guessed.
 */
function simpleCommands(
  command: string,
  cwd: string | null,
  home: string,
  given: ReadonlyMap<string, string | null> = new Map(),
  depth = 0,
): SimpleCommand[] {
  if (depth > 6) return [];
  const scopes = scopesAt(command);
  let position = 0, compounds = 0;
  const parts = commandPartsInFolders(command, cwd, home).map((part) => {
    const from = Math.max(command.indexOf(part.text, position), position);
    position = from + part.text.length;
    const words = withoutRedirections(splitShellTokens(part.text));
    const first = words.findIndex((word) => !SHELL_KEYWORD.test(word));
    const tokens = first < 0 ? [] : words.slice(first);
    const wrapped = /^(?:command|builtin)$/.test(tokens[0]) &&
      (tokens[1] === "unset" || EXPORT.test(tokens[1]));
    if (/^(?:if|for|while|until|case|select)$/.test(words[0])) compounds++;
    if (/^(?:fi|done|esac)$/.test(words[0])) compounds = Math.max(compounds - 1, 0);
    const own = scopes.at[from + part.text.search(/\S|$/)] ?? [];
    return {
      ...part,
      optional: compounds > 0 || own.some((scope) => scope.fallback),
      words,
      tokens: wrapped ? tokens.slice(1) : tokens,
      scopes: own,
    };
  });
  // Where the order or number of runs is not known, neither is the effect of any change.
  const clear = scopes.clear &&
    !parts.some(({ words, tokens }) =>
      COMPOUND.test(words[0]) || COMPOUND.test(tokens[0]) || tokens[0] === "shopt" ||
      tokens[0] === "set" && tokens.some((token) => /^-\w*a|^allexport$/.test(token))
    );
  const changes = parts.map(({ script, text, tokens, scopes }): Change[] => {
    if (script) return [];
    const name = tokens.find((token) => !ASSIGN_RE.test(token));
    if (name === undefined || name === "unset" || EXPORT.test(name)) {
      return changesBy(tokens, scopes);
    }
    if (!SETS_VARIABLES.test(name)) return [];
    return [...text.matchAll(GIT_REPOSITORY)].map(([name]) => ({
      name,
      scopes,
      apply: () => null,
    }));
  });
  /** The settings git is given by the shell that runs part `index`. */
  const settingsAt = (index: number): Map<string, string | null> => {
    const shell = new Map<string, Variable>(
      [...given].map(([name, value]) => [name, value === null ? null : { value, exported: true }]),
    );
    for (const { name, scopes, apply } of (clear ? changes.slice(0, index) : changes).flat()) {
      const reached = clear ? reaches(scopes, parts[index].scopes) : null;
      if (reached === false) continue;
      const before = shell.has(name) ? shell.get(name)! : UNSET;
      shell.set(name, reached ? apply(before) : null);
    }
    const exported = new Map<string, string | null>();
    for (const [name, item] of shell) {
      if (item === null) exported.set(name, null);
      else if (item.exported && item.value !== undefined) exported.set(name, item.value);
    }
    return exported;
  };
  return parts.flatMap((part, index) => {
    // A script's own text, or one held in quotes, says neither where nor whether it commits.
    const hidden: SimpleCommand[] = part.script && HIDDEN_COMMIT.test(part.text) ||
        part.words.some((word) => /\$\(|`/.test(word) && HIDDEN_COMMIT.test(word))
      ? [{ argv: ["git", "commit"], cwd: null, git: new Map(), optional: true }]
      : [];
    const { tokens } = part;
    const name = tokens.findIndex((token) => !ASSIGN_RE.test(token));
    if (part.script || name < 0 || tokens[name] === "unset" || EXPORT.test(tokens[name])) {
      return hidden;
    }
    const found = resolveThroughWrappers(tokens);
    if (found.kind === "cap-exceeded") return hidden;
    // Before a command, or given to `env`, a setting holds for that command and what it starts.
    const program = found.kind === "argv"
      ? found.argv.slice(Math.max(found.argv.findIndex((token) => !ASSIGN_RE.test(token)), 0))
      : [];
    const prefix = found.kind === "argv"
      ? tokens.slice(0, tokens.length - program.length)
      : tokens.filter((token) => token !== found.command);
    const git = settingsAt(index);
    for (const token of prefix) {
      const [, setting, assigned, value] = token.match(GIT_REPOSITORY_SETTING) ?? [];
      if (assigned) git.set(setting, assigned.startsWith("+") ? null : value);
    }
    // `env -u`, `env -i` and `sudo` can each drop what the shell exported.
    if (prefix.some((token) => /^(?:-|-i|-u.*|--unset.*|--ignore-env.*|sudo|doas)$/.test(token))) {
      for (const setting of git.keys()) git.set(setting, null);
    }
    // The shared parser drops the folder that a wrapper such as `env -C` changes to.
    const env = prefix.findIndex((token) => basename(token) === "env");
    const moved = prefix.findIndex((token, i) =>
      env >= 0 && i > env && /^(?:-C|--chdir)/.test(token)
    );
    const folder = moved < 0 ? part.cwd : resolveCommandPath(
      prefix[moved].match(/^(?:-C|--chdir=)([^]+)/)?.[1] ?? prefix[moved + 1] ?? "",
      part.cwd,
      home,
    );
    if (found.kind === "nested") {
      if (tokens.some((token) => basename(token) === "ssh")) return [];
      const nested = simpleCommands(found.command, folder, home, git, depth + 1)
        .map((item) => ({ ...item, optional: item.optional || part.optional }));
      return [...hidden, ...nested];
    }
    return program.length
      ? [...hidden, { argv: program, cwd: folder, git, optional: part.optional }]
      : hidden;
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
  { argv, cwd }: Pick<SimpleCommand, "argv" | "cwd">,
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
    const [command, ...others] = simpleCommands(task, root, home);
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

/**
 * The folder whose repository this `git commit` changes: null when that is not known, undefined for
 * any other command.
 */
function commitFolder(
  { argv, cwd, git }: SimpleCommand,
  home: string,
): string | null | undefined {
  const plain = stripGitGlobalOptions(argv).argv;
  if (basename(argv[0]) !== "git" || plain[1] !== "commit") return undefined;
  let folder = cwd, gitDir = git.get("GIT_DIR");
  const options = argv.slice(1, argv.length - plain.length + 1);
  for (let i = 0; i < options.length; i++) {
    if (options[i] === "-C") folder = resolveCommandPath(options[++i], folder, home);
    else if (options[i] === "--git-dir") gitDir = options[++i];
    else if (options[i].startsWith("--git-dir=")) gitDir = options[i].slice("--git-dir=".length);
    else if (options[i] === "-c") i++;
  }
  if ([...git.keys()].some((name) => name !== "GIT_DIR")) return null;
  if (gitDir === undefined) return folder;
  const path = gitDir === null ? null : resolveCommandPath(gitDir, folder, home);
  return path && basename(path) === ".git" ? dirname(path) : null;
}

/** The file an edit tool wrote. */
function editedFile(call: Call): string | undefined {
  const target = call.input.file_path ?? call.input.notebook_path;
  return EDIT_TOOLS.includes(call.name) && typeof target === "string"
    ? resolve(call.cwd, target)
    : undefined;
}

/** Whether this call is one that writes a signed file. */
function wroteFile(call: Call, files: string[], home: string): boolean {
  const edited = editedFile(call);
  if (edited) return files.includes(edited);
  const command = bashCommand(call);
  if (!command || !files.some((file) => command.includes(basename(file)))) return false;
  const { targets, replacedEntries } = analyzeBashWrites(command, { cwd: call.cwd, home });
  return [...targets, ...replacedEntries].some((path) => files.includes(resolve(path)));
}

/**
 * Whether this call edited a file or committed in the signed checkout, or null when it may have. A
 * failed command counts as one that may have: its commit can land before a later part fails.
 */
function changedCheckout(call: Call, dir: string, home: string): boolean | null {
  const edited = editedFile(call);
  if (edited) return call.state === "done" && inCheckout(edited, dir);
  const command = bashCommand(call);
  if (!command || !/\bcommit\b/.test(command)) return false;
  const changed = simpleCommands(command, call.cwd, home).map((item) => {
    const folder = commitFolder(item, home);
    if (typeof folder !== "string") return folder;
    return inCheckout(folder, dir) && (item.optional ? null : true);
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
  return simpleCommands(command, call.cwd, home).some((item) => {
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

/** A call and whether it is known, rather than only possible, that it did the work. */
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
  const check = (models: string[], source: string) => {
    if (models.some((model) => matchesClaudeModel(model, entry))) return;
    throw refuse(`${source} ran ${[...new Set(models)].join(", ")}`);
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
    const writes = calls.filter((call) => wroteFile(call, files, home));
    // A write still in progress can finish while this waits; only a finished one is evidence.
    if (!expired && writes.some((call) => call.state === "running" && !signers.has(call))) {
      await new Promise((done) => setTimeout(done, POLL_MS));
      continue;
    }
    // A command that failed, or that also signs, may have rewritten the file before that point.
    const written = possiblyLast(
      writes.filter((call) =>
        call.state === "done" ||
        call.name === "Bash" && (call.state === "failed" || signers.has(call))
      ).map((call) => ({ call, certain: call.state === "done" })),
    );
    if (!work.fix && written.some((item) => !item.certain && !matches(item))) {
      throw refuse(
        "an unfinished or failed command on another model may have rewritten this file. Write it " +
          "again in a command of its own, then sign",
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
          "turns on different models may each have done this work last. Write or commit it again in " +
            "a command of its own that names its folder directly, then sign",
        );
      }
      return check(producers.map(({ call }) => call.model), "the turn that did this work");
    }

    // Without helpers only the main session can be signing, so its newest turn is the signer.
    if (records.length === 1 && !records[0].calls.some((call) => call.helper)) {
      if (!records[0].newest) throw refuse("this Claude Code session records no model");
      return check([records[0].newest], "this Claude Code session");
    }
    const models = new Set([...signers].map((call) => call.model));
    if (models.size > 1) throw refuse("two running turns on different models could be signing");
    if (models.size === 1) return check([...models], "the turn signing this work");
    if (expired) {
      throw refuse(
        "no recorded turn wrote this work or is running this command. Write the body to a file " +
          "first, then sign from the session or helper that did the work, naming that file directly",
      );
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}
