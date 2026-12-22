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

const EDIT_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
/** Each command that signs, with the flags that name the file it signs. */
const SIGNERS = new Map([
  ["create-draft-pr", []],
  ["create-issue", ["--body-file", "-F"]],
  ["edit-issue", ["--body-file", "-F"]],
  ["file-plan", ["--plan", "-p"]],
  ["handle-agy-tasks", []],
  ["post-pr-comment", ["--body-file"]],
  ["post-pr-review", ["--body-file"]],
  ["push", ["--fix-comment"]],
]);
/** Settings that make git act on another repository than the folder it runs in. */
const GIT_REPOSITORY_SETTING = /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|CONFIG\w*)=/;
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
  /** The call sets a variable that can point git at another repository. */
  otherRepository: boolean;
}

/** Each simple command a Bash call runs on this computer. */
function simpleCommands(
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
    const tokens = first < 0 ? [] : words.slice(first);
    const found = resolveThroughWrappers(tokens);
    if (found.kind === "cap-exceeded") return [];
    const otherRepository = tokens.some((token) => GIT_REPOSITORY_SETTING.test(token));
    // A wrapper such as `env -C` changes the folder in a way the shared parser drops.
    const wrapper = found.kind === "argv"
      ? tokens.slice(0, tokens.length - found.argv.length)
      : tokens;
    const folder = wrapper.some((token) => /^(?:-C|--chdir)/.test(token)) ? null : part.cwd;
    if (found.kind === "nested") {
      if (tokens.some((token) => basename(token) === "ssh")) return [];
      return simpleCommands(found.command, folder, home, depth + 1)
        .map((inner) => ({ ...inner, otherRepository: inner.otherRepository || otherRepository }));
    }
    const name = found.argv.findIndex((token) => !ASSIGN_RE.test(token));
    const argv = found.argv.slice(Math.max(name, 0));
    return argv.length ? [{ argv, cwd: folder, otherRepository }] : [];
  });
}

/** The signing command this really runs, with its own arguments and the folder it reads from. */
function signingCommand(
  { argv, cwd }: SimpleCommand,
  home: string,
): { name: string; args: string[]; cwd: string | null } | undefined {
  const tool = basename(argv[0]);
  let name: string | undefined, args: string[], folder = cwd;
  if (tool === "deno" && argv[1] === "task") {
    let i = 2;
    for (; argv[i]?.startsWith("-"); i++) {
      if (["-q", "--quiet"].includes(argv[i])) continue;
      const config = argv[i].match(/^(?:-c|--config)(?:=(.*))?$/);
      if (!config) return undefined; // Another option can change which task runs, or where.
      // A task runs in the folder of its configuration.
      const path = resolveCommandPath(config[1] ?? argv[++i] ?? "", cwd, home);
      folder = path && dirname(path);
    }
    name = argv[i]?.replace(/^design:/, "");
    args = argv.slice(i + 1);
  } else {
    let script: string | undefined = argv[0];
    args = argv.slice(1);
    if (["bash", "sh"].includes(tool)) script = args.shift();
    else if (tool === "deno") {
      const run = readInterpreterScript(argv);
      script = run?.script?.kind === "file" ? run.script.path : undefined;
      args = run?.args ?? [];
    }
    name = script && basename(script).match(/^([\w-]+)\.(?:ts|sh)$/)?.[1];
  }
  // The design commands share one script and take the command name as their first argument.
  if (name === "cli") name = args.shift();
  return name && SIGNERS.has(name) ? { name, args, cwd: folder } : undefined;
}

/** The folder whose repository this `git commit` changes, or null for any other command. */
function commitFolder(argv: string[], cwd: string | null, home: string): string | null {
  const plain = stripGitGlobalOptions(argv).argv;
  if (basename(argv[0]) !== "git" || plain[1] !== "commit") return null;
  let folder = cwd, gitDir: string | undefined;
  const options = argv.slice(1, argv.length - plain.length + 1);
  for (let i = 0; i < options.length; i++) {
    if (options[i] === "-C") folder = resolveCommandPath(options[++i], folder, home);
    else if (options[i] === "--git-dir") gitDir = options[++i];
    else if (options[i].startsWith("--git-dir=")) gitDir = options[i].slice("--git-dir=".length);
    else if (options[i] === "-c") i++;
  }
  if (gitDir === undefined) return folder;
  const path = resolveCommandPath(gitDir, folder, home);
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

/** Whether this call is one that edits a file or commits in the signed checkout. */
function changedCheckout(call: Call, dir: string, home: string): boolean {
  const edited = editedFile(call);
  if (edited) return inCheckout(edited, dir);
  const command = bashCommand(call);
  if (!command || !/\bcommit\b/.test(command)) return false;
  const commands = simpleCommands(command, call.cwd, home);
  if (commands.some((item) => item.otherRepository)) return false;
  return commands.some(({ argv, cwd }) => {
    const folder = commitFolder(argv, cwd, home);
    return folder !== null && inCheckout(folder, dir);
  });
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
    const signer = signingCommand(item, home);
    if (!signer) return false;
    const { name, args, cwd } = signer;
    // The commands keep the last value when a flag is repeated.
    const given = (...flags: string[]) =>
      args.flatMap((arg, i) => {
        const [, flag, value] = arg.match(/^(--[\w-]+)=(.*)$/s) ?? [, arg, args[i + 1]];
        return flags.includes(flag!) && value ? [value] : [];
      }).at(-1);
    if (files.length) {
      // A plan may also be given as the first argument.
      const path = given(...SIGNERS.get(name)!) ?? (name === "file-plan" ? args[0] : undefined);
      const from = given("--repo-dir");
      const base = from === undefined ? cwd : resolveCommandPath(from, cwd, home);
      return files.includes(resolveCommandPath(path ?? "", base, home) ?? "");
    }
    return given("--author") === typed &&
      (!work.dir || item.cwd !== null && inCheckout(item.cwd, resolve(work.dir)));
  });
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
      cache.set(path, { stamp, record: readRecord(await Deno.readTextFile(path), path !== main) });
    }
    return [...cache.values()].map((item) => item.record);
  };
  const check = (models: string[], source: string) => {
    if (models.some((model) => matchesClaudeModel(model, entry))) return;
    throw refuse(`${source} ran ${[...new Set(models)].join(", ")}`);
  };

  let records = await load();
  const deadline = Date.now() + (options.callWaitMs ?? CALL_WAIT_MS);
  const again = async () => {
    await new Promise((done) => setTimeout(done, POLL_MS));
    records = await load();
  };
  const files = (work.files ?? []).map((file) => resolve(file));
  const dir = work.dir && resolve(work.dir);
  const inOrder = () => records.flatMap((record) => record.calls).sort((a, b) => a.at - b.at);
  const writes = (call: Call) => wroteFile(call, files, home);
  const signs = (call: Call) => signing(call, typed, work, home);
  // A write still in progress can finish while this waits; only a finished one is evidence.
  while (
    Date.now() < deadline &&
    inOrder().some((call) => call.state === "running" && writes(call) && !signs(call))
  ) await again();
  const calls = inOrder();
  // One text has one last writer, whatever model that was. A checkout holds many turns' work, so
  // another model's later change there does not take a Sonnet turn's own work away from it.
  const writer = calls.findLast((call) => call.state === "done" && writes(call));
  const worker = dir
    ? calls.findLast((call) =>
      call.state === "done" && call.model.startsWith("claude-sonnet-") &&
      changedCheckout(call, dir, home)
    )
    : undefined;
  // A command that failed, or that also signs, may have rewritten the file before that point.
  const unsure = calls.slice(writer ? calls.indexOf(writer) + 1 : 0).filter((call) =>
    call.name === "Bash" && writes(call) && (call.state === "failed" || signs(call))
  );
  if (!work.fix && unsure.some((call) => !matchesClaudeModel(call.model, entry))) {
    throw refuse(
      "an unfinished or failed command on another model may have rewritten this file. Write it " +
        "again in a command of its own, then sign",
    );
  }
  // A fix comment credits the work in the checkout; any other signature credits its own text.
  const producer = work.fix ? worker ?? writer : writer ?? worker;
  // The session that publishes a fix may sign it, so there the publishing turn counts as well.
  if (producer && (!work.fix || matchesClaudeModel(producer.model, entry))) {
    return check([producer.model], "the turn that did this work");
  }

  // Without helpers only the main session can be signing, so its newest turn is the signer.
  while (true) {
    if (records.length === 1 && !records[0].calls.some((call) => call.helper)) {
      if (!records[0].newest) throw refuse("this Claude Code session records no model");
      return check([records[0].newest], "this Claude Code session");
    }
    const callers = records.flatMap((record) => record.calls)
      .filter(signs);
    const models = new Set(callers.map((call) => call.model));
    if (models.size > 1) throw refuse("two running turns on different models could be signing");
    if (models.size === 1) return check([...models], "the turn signing this work");
    if (Date.now() >= deadline) {
      throw refuse(
        "no recorded turn wrote this work or is running this command. Write the body to a file " +
          "first, then sign from the session or helper that did the work, naming that file directly",
      );
    }
    await again();
  }
}
