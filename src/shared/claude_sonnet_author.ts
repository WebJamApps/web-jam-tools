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
  type CommandPart,
  commandPartsInFolders,
  readInterpreterScript,
  resolveCommandPath,
  resolveThroughWrappers,
  resolveWrapperLayer,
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
import { COMMAND_LEAD, reaches, type Scope, scopesAt } from "./shell_scopes.ts";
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
/** Commands that can end the shell, or stop it running, while it still reports success. */
const ENDS_SHELL = /^(?:exec|return|trap|eval|source|\.)$/;
const SHELL = /^(?:ba|da|a|k|z)?sh$/;
/** Commands that start another one given to them in a way the shared parser does not read. */
const RUNS_OTHERS = /^(?:exec|find|parallel|flock|doas|su|script|watch)$/;
/**
 * The wrappers that report their command's own result, each with the options that keep its folder
 * and still run it. `xargs` and `setsid` are missing because they can succeed without it.
 */
const WRAPPER_OPTIONS: Record<string, RegExp> = {
  env: /^(?:-|-i|-[uC].*|--(?:unset|chdir)(?:=.*)?|--ignore-environment)$/,
  timeout: /^(?:-v|-[sk].*|--(?:signal|kill-after|preserve-status|foreground|verbose)(?:=.*)?)$/,
  nice: /^(?:-n.*|-\d+|--adjustment(?:=.*)?)$/,
  nohup: /^$/,
  stdbuf: /^(?:-[ioe].*|--(?:input|output|error)(?:=.*)?)$/,
  command: /^-p$/,
  ionice: /^(?:-[cnt].*|--(?:class|classdata|ignore)(?:=.*)?)$/,
  sudo: /^(?:-[nEHS]+|-u.*|--user(?:=.*)?)$/,
};
/** Options with which `git commit` only shows something. Git accepts any clear abbreviation. */
const SHOWS_ONLY = ["dry-run", "short", "porcelain", "long", "null", "help"];
const TAKES_VALUE = [
  "message",
  "file",
  "author",
  "date",
  "reuse-message",
  "reedit-message",
  "fixup",
  "squash",
  "template",
  "trailer",
  "cleanup",
  "pathspec-from-file",
];
/** Options with which a copy or move succeeds although it may write nothing. */
const MAY_KEEP_FILE =
  /^-\w*[nuC]|^--(?:no-clobber|update|compare|dry-run|ignore-existing|existing)/;

/** How far a call's record shows that it did something: `ran` when its own result is hidden. */
type Proof = "did" | "ran" | "maybe";
const strongest = (proofs: (Proof | false)[]): Proof | false =>
  (["did", "ran", "maybe"] as const).find((proof) => proofs.includes(proof)) ?? false;
/** The proof for a part of a script that is itself only known this far. */
const within = (outer: Proof, inner: Proof): Proof => outer === "maybe" ? "maybe" : inner;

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
  /** What the whole call's success proves about it. */
  proof: Proof;
}

interface Part extends CommandPart {
  words: string[];
  /** The words after any shell keyword, and after a `command` before a builtin. */
  tokens: string[];
  scopes: Scope[];
  /** A background job's folder may have been taken for this part's own, so `cwd` is unknown. */
  strayed: boolean;
  /** What the whole call's success proves about it. */
  proof: Proof;
}

/** Whether this command can end the shell, or stop it running, and whether that is as a failure. */
function endsShell(tokens: string[]): boolean | "failing" {
  let at = 0;
  while (ASSIGN_RE.test(tokens[at]) || /^(?:command|builtin|-p|--)$/.test(tokens[at])) at++;
  const [name = "", value] = tokens.slice(at);
  if (name === "exit") return /^[1-9]\d?$/.test(value) ? "failing" : true;
  if (name === "set") return tokens.some((token) => /^-\w*n|^noexec$/.test(token));
  // A name that is not known here could be any of them, unless it is a path.
  return ENDS_SHELL.test(name) || /[$`]/.test(name) && !name.includes("/");
}

/**
 * The parts of a command in order, and whether the scopes of all of them are known. Where the
 * command's own result is `seen`, its success also shows which conditions held.
 */
function shellParts(
  command: string,
  cwd: string | null,
  home: string,
  seen = true,
): { parts: Part[]; clear: boolean } {
  const scopes = scopesAt(command);
  let position = 0, compounds = 0, ended = false, stopped = false;
  /** Background jobs that changed folder, which the shared parser takes as the whole shell's. */
  const moved: Scope[] = [];
  const parts = commandPartsInFolders(command, cwd, home).map((part) => {
    const from = Math.max(command.indexOf(part.text, position), position);
    position = from + part.text.length;
    const words = withoutRedirections(splitShellTokens(part.text));
    // The shared parser ends a part at `{`, so a word such as `--{short,long}` is cut there.
    if (/^\{\S/.test(command.slice(position, position + 2))) {
      words.push(/\S$/.test(part.text) ? `${words.pop() ?? ""}{` : "{");
    }
    const first = words.findIndex((word) => !SHELL_KEYWORD.test(word));
    const tokens = first < 0 ? [] : words.slice(first);
    const wrapped = /^(?:command|builtin)$/.test(tokens[0]) &&
      (tokens[1] === "unset" || EXPORT.test(tokens[1]));
    const lead = first < 0 ? words : words.slice(0, first + 1);
    const opens = lead.some((word) => /^(?:if|for|while|until|case|select|function)$/.test(word));
    if (opens) compounds++;
    if (lead.some((word) => /^(?:fi|done|esac)$/.test(word))) {
      compounds = Math.max(compounds - 1, 0);
    }
    const start = from + part.text.match(COMMAND_LEAD)![0].length;
    const own = scopes.at[start] ?? [];
    const reached = scopes.ordered && !compounds && !ended;
    const always = !own.some((scope) => scope.kind === "branch");
    const proof: Proof = !reached
      ? "maybe"
      : seen && scopes.proven[start]
      ? "did"
      : !stopped && (always || seen && scopes.ran[start])
      ? "ran"
      : "maybe";
    const ends = endsShell(tokens);
    ended ||= ends === true;
    // Where a whole `if` or loop may be skipped, so may what is joined to its end. A failing exit
    // shows in the result, unless that is lost with the shell it ends.
    stopped ||= opens && !always ||
      ends === "failing" && (!seen || own.some((scope) => scope.kind === "shell"));
    const strayed = moved.some((job) => !own.includes(job));
    if (tokens.some((token) => /^(?:cd|pushd|popd)$/.test(token))) {
      moved.push(...own.filter((scope) => scope.job));
    }
    return {
      ...part,
      cwd: strayed ? null : part.cwd,
      strayed,
      words,
      tokens: wrapped ? tokens.slice(1) : tokens,
      scopes: own,
      proof,
    };
  });
  return { parts, clear: scopes.clear };
}

/**
 * The folder a command's wrappers, such as `env -C`, leave it in: null when that is not known. A
 * wrapper used in a way that may not run the command, or may hide its result, is not `faithful`.
 * `script` is the text a shell is given to run, and `given` the arguments that text can use.
 */
function throughWrappers(
  tokens: string[],
  cwd: string | null,
  home: string,
): { folder: string | null; faithful: boolean; script?: string; given: string } {
  let folder = cwd, rest = tokens;
  while (true) {
    const layer = resolveWrapperLayer(rest);
    if (!layer) return { folder, faithful: true, given: "" };
    if (layer.kind === "nested") {
      // The shared parser joins a shell's script and the arguments after it.
      const shell = rest.findIndex((token) => !ASSIGN_RE.test(token));
      const own = SHELL.test(basename(rest[shell]));
      const script = own ? rest[shell + 2] : layer.command;
      const given = own ? rest.slice(shell + 3).join(" ") : "";
      return { folder, faithful: true, script, given };
    }
    const own = rest.slice(0, rest.length - layer.argv.length);
    const at = own.findIndex((token) => !ASSIGN_RE.test(token));
    const name = basename(own[at]), options = own.slice(at + 1);
    const allowed = WRAPPER_OPTIONS[name];
    if (!allowed || options.some((token) => token.startsWith("-") && !allowed.test(token))) {
      return { folder: null, faithful: false, given: "" };
    }
    if (name === "env") {
      // One `env` uses its last folder; the next one starts from there.
      const move = options.findLastIndex((token) => /^(?:-C|--chdir)/.test(token));
      if (move >= 0) {
        const attached = options[move].match(/^(?:-C|--chdir=)([^]+)/)?.[1];
        folder = resolveCommandPath(attached ?? options[move + 1] ?? "", folder, home);
      }
    }
    rest = layer.argv;
  }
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
  seen = true,
): SimpleCommand[] {
  if (depth > 6) return [];
  const { parts, clear: followed } = shellParts(command, cwd, home, seen);
  // Where the order or number of runs is not known, neither is the effect of any change.
  const clear = followed &&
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
    const { tokens } = part;
    const name = tokens.findIndex((token) => !ASSIGN_RE.test(token));
    const { folder, faithful, script, given: extra } = throughWrappers(tokens, part.cwd, home);
    const found = resolveThroughWrappers(tokens);
    const runner = found.kind === "argv" ? basename(found.argv[0] ?? "") : "";
    // Text run by a script, a substitution or a program that is not read here says neither where nor
    // whether it commits.
    const unread = part.script || !faithful || SHELL.test(runner) || RUNS_OTHERS.test(runner);
    const hidden: SimpleCommand[] = (unread && HIDDEN_COMMIT.test(part.text)) ||
        HIDDEN_COMMIT.test(extra) ||
        part.words.some((word) => /\$\(|`/.test(word) && HIDDEN_COMMIT.test(word))
      ? [{ argv: ["git", "commit"], cwd: null, git: new Map(), proof: "maybe" }]
      : [];
    if (part.script || name < 0 || tokens[name] === "unset" || EXPORT.test(tokens[name])) {
      return hidden;
    }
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
    const proof = faithful ? part.proof : "maybe";
    if (found.kind === "nested") {
      if (tokens.some((token) => basename(token) === "ssh")) return [];
      const nested = simpleCommands(
        script ?? found.command,
        folder,
        home,
        git,
        depth + 1,
        proof === "did",
      ).map((item) => ({ ...item, proof: within(proof, item.proof) }));
      return [...hidden, ...nested];
    }
    return program.length ? [...hidden, { argv: program, cwd: folder, git, proof }] : hidden;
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

/** Whether `git commit` with these arguments commits, or null when that cannot be known. */
function commits(args: string[]): boolean | null {
  let shows = false, unknown = false;
  for (let i = 0; i < args.length && args[i] !== "--"; i++) {
    const [, name] = args[i].match(/^--([^=]+)/) ?? [];
    if (name) {
      if (/[^a-z-]/.test(name)) unknown = true; // The shell may expand it to another option.
      else if (TAKES_VALUE.some((option) => option.startsWith(name))) {
        i += args[i].includes("=") ? 0 : 1;
      } else if (SHOWS_ONLY.some((option) => option.startsWith(name))) shows = true;
      else if (SHOWS_ONLY.some((option) => `no-${option}`.startsWith(name))) unknown = true;
    } else if (/^-./.test(args[i])) {
      // Letters can share one dash until one takes the rest, or the next word, as its value.
      const [, flags, taker, value] = args[i].match(/^-([^mFCctuS]*)([mFCctuS]?)([^]*)$/)!;
      if (/[^A-Za-z]/.test(flags)) unknown = true;
      else if (/[zh]/.test(flags)) shows = true;
      if (/[mFCct]/.test(taker) && !value) i++;
    } else if (/^[$`{*?[]/.test(args[i])) unknown = true;
  }
  return unknown ? null : !shows;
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
  if (basename(argv[0]) !== "git") return undefined;
  if (plain[1] !== "commit") {
    // An option that is not known here can stand before the subcommand.
    return /^[-$`]/.test(plain[1] ?? "") && plain.includes("commit") ? null : undefined;
  }
  const commit = commits(plain.slice(2));
  if (!commit) return commit === null ? null : undefined;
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

/** Whether this command writes one of the files when all of it runs. */
function writesFile(command: string, cwd: string | null, files: string[], home: string): boolean {
  const { targets, replacedEntries } = analyzeBashWrites(command, { cwd, home });
  return [...targets, ...replacedEntries].some((path) => files.includes(resolve(path)));
}

/** What the success of a command that can write one of the files proves about that write. */
function writeProof(
  command: string,
  cwd: string | null,
  files: string[],
  home: string,
  depth = 0,
  seen = true,
): Proof {
  const { parts } = shellParts(command, cwd, home, seen);
  const writers = parts.filter((part) => writesFile(part.text, part.cwd, files, home));
  // Where no one part is seen to write it, a script did, and its success does not show that.
  if (!writers.length || depth > 6) {
    return parts.every((part) => part.proof !== "maybe" || !part.text.trim()) ? "ran" : "maybe";
  }
  return strongest(writers.map((part) => {
    const { faithful, script } = throughWrappers(part.tokens, part.cwd, home);
    if (part.script || !faithful) return "maybe";
    if (script !== undefined) {
      return within(
        part.proof,
        writeProof(script, part.cwd, files, home, depth + 1, part.proof === "did"),
      );
    }
    const keeps = part.tokens.some((token) => MAY_KEEP_FILE.test(token));
    return keeps && part.proof === "did" ? "ran" : part.proof;
  })) || "maybe";
}

/** Whether this call is one that writes a signed file, and what its success proves about that. */
function wroteFile(call: Call, files: string[], home: string): Proof | false {
  const edited = editedFile(call);
  if (edited) return files.includes(edited) && "did";
  const command = bashCommand(call);
  if (!command || !files.some((file) => command.includes(basename(file)))) return false;
  if (!writesFile(command, call.cwd, files, home)) {
    return shellParts(command, call.cwd, home).parts.some((part) => part.strayed) && "maybe";
  }
  return writeProof(command, call.cwd, files, home);
}

/**
 * Whether this call edited a file or committed in the signed checkout. A failed command may have: its
 * commit can land before a later part fails.
 */
function changedCheckout(call: Call, dir: string, home: string): Proof | false {
  const edited = editedFile(call);
  if (edited) return call.state === "done" && inCheckout(edited, dir) && "did";
  const command = bashCommand(call);
  if (!command || !/\bcommit\b/.test(command)) return false;
  const changed = strongest(
    simpleCommands(command, call.cwd, home).map((item) => {
      const folder = commitFolder(item, home);
      if (typeof folder !== "string") return folder === null && "maybe";
      return inCheckout(folder, dir) && item.proof;
    }),
  );
  return changed && call.state !== "done" ? "maybe" : changed;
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

/** A call that did, ran without a visible result, or only may have done, the work. */
interface Evidence {
  call: Call;
  proof: Proof;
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
    !evidence.some((other) => other.proof === "did" && startedAfter(other.call, call))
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
    const writes = calls.flatMap((call) => {
      const proof = wroteFile(call, files, home);
      return proof ? [{ call, proof: call.state === "done" ? proof : "maybe" as const }] : [];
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
    if (!work.fix && written.some((item) => item.proof !== "did" && !matches(item))) {
      throw refuse(
        "an unfinished, failed or conditional command on another model may have rewritten this file. " +
          "Write it again in a command of its own, then sign",
      );
    }
    // One text has one last writer, whatever model that was. A checkout holds many turns' work, so
    // another model's later change there does not take a Sonnet turn's own work away from it.
    const writers = written.filter((item) => item.proof !== "maybe");
    const workers = dir
      ? possiblyLast(calls.flatMap((call) => {
        if (call.state === "running" || !call.model.startsWith("claude-sonnet-")) return [];
        const proof = changedCheckout(call, dir, home);
        return proof ? [{ call, proof }] : [];
      }))
      : [];
    // A fix comment credits the work in the checkout; any other signature credits its own text.
    const [own, other] = work.fix ? [workers, writers] : [writers, workers];
    const producers = own.length ? own : other;
    const agreed = producers.every(matches);
    // Work whose result is hidden counts only here, where nobody else can have done it.
    if (agreed && producers.some((item) => item.proof !== "maybe")) return;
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
