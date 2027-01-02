/**
 * src/director/draft_publication.ts — which command in an author's own session published a draft
 * ("Handing over a standalone draft" in
 * `skills/director/design.md`).
 *
 * Claude Code and Codex both record what each command ran, where, when and how it ended. Git records
 * when it pushed a commit. A session published the commit when exactly one of its commands could have
 * made that push, and that command shows that it published this branch at this commit.
 */
import { fromFileUrl } from "@std/path";
import {
  commandPartsInFolders,
  resolveCommandPath,
  resolveThroughWrappers,
  splitShellTokens,
} from "../../hooks/lib/normalize_command.ts";
import { CodexTurns } from "./codex_turns.ts";
import { parseDirectorPushArgs } from "./repair_args.ts";

/** One command as the session that ran it recorded it. */
export interface SessionCommand {
  id: string;
  text: string;
  /** Where it began, or null when the record does not show that. */
  folder: string | null;
  /** Milliseconds. `end` is missing while the command runs. */
  start: number;
  end?: number;
  succeeded: boolean;
  /** A recorded nonzero exit with output available for receipt inspection. */
  failed?: boolean;
  model?: string;
  output: string;
}

/** Why a draft stays with its author. The message is shown to Josh, so it holds no session text. */
export class DraftHold extends Error {}

/** The part of a Codex rollout that names a turn, its model or a finished command. */
const CODEX_ROWS = /"(?:CommandExecution|turn_context|task_started|task_complete|turn_aborted)"/;

/** Every finished command that this Codex session ran itself, oldest first. */
export function codexCommands(text: string, session: string): SessionCommand[] {
  const turns = new CodexTurns();
  const found: Array<{ turn: unknown; command: SessionCommand }> = [];
  for (const line of text.split("\n")) {
    if (!CODEX_ROWS.test(line)) continue;
    const row = JSON.parse(line);
    turns.observe(row);
    const { payload } = row, item = payload?.item;
    // A forked session begins with a copy of the other session's rows.
    if (
      row.type !== "event_msg" || payload.type !== "item_completed" ||
      item?.type !== "CommandExecution" || payload.thread_id !== session
    ) continue;
    const argv: unknown = item.command;
    if (
      !Array.isArray(argv) || typeof item.id !== "string" ||
      !Number.isSafeInteger(payload.started_at_ms) || !Number.isSafeInteger(payload.completed_at_ms)
    ) continue;
    const cwd = typeof item.cwd === "string" ? item.cwd : "";
    found.push({
      turn: payload.turn_id,
      command: {
        id: item.id,
        text: /^-l?c$/.test(argv[1]) && argv.length === 3 ? argv[2] : argv.join(" "),
        folder: cwd.startsWith("file://") ? fromFileUrl(cwd) : cwd.startsWith("/") ? cwd : null,
        start: payload.started_at_ms,
        end: payload.completed_at_ms,
        succeeded: item.status === "completed" && item.exit_code === 0,
        ...(Number.isInteger(item.exit_code) && item.exit_code > 0 &&
            typeof item.aggregated_output === "string"
          ? { failed: true }
          : {}),
        output: typeof item.aggregated_output === "string" ? item.aggregated_output : "",
      },
    });
  }
  return found.map(({ turn, command }) => {
    const model = turns.modelOf(turns.named(turn));
    return typeof model === "string" ? { ...command, model } : command;
  });
}

/** What Antigravity writes when a command ends, before the command's own output. */
const AGY_EXIT = /^Command exited with code (\d+)\.$/m;

/** Antigravity saves some arguments as JSON text and others as they are. */
function agyArgument(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const text: unknown = JSON.parse(value);
    return typeof text === "string" ? text : value;
  } catch {
    return value;
  }
}

/**
 * Every command that this Antigravity conversation ran, oldest first. Each reply lists its calls,
 * and their results follow in the same order. A command that outlasts its wait ends in a later
 * message from the system that names its task.
 */
export function agyCommands(text: string, session: string): SessionCommand[] {
  const rows = text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  const at = (row: Record<string, unknown>) => Date.parse(String(row.created_at));
  const finish = (command: SessionCommand, end: number, content: string) => {
    command.end = end;
    command.succeeded = AGY_EXIT.exec(content)?.[1] === "0";
    command.output = /^Command output:\n([^]*)$/m.exec(content)?.[1] ?? "";
  };
  const commands: SessionCommand[] = [], background = new Map<string, SessionCommand>();
  let calls: Array<SessionCommand | undefined> = [];
  for (const row of rows) {
    const content: string = typeof row.content === "string" ? row.content : "";
    if (row.type === "PLANNER_RESPONSE") {
      calls = (Array.isArray(row.tool_calls) ? row.tool_calls : []).map(
        (call: { name?: unknown; args?: Record<string, unknown> }, index: number) => {
          const line = call.name === "run_command" && agyArgument(call.args?.CommandLine);
          if (!line) return undefined;
          return {
            id: `${row.step_index}.${index}`,
            text: line,
            folder: agyArgument(call.args?.Cwd) ?? null,
            start: at(row),
            succeeded: false,
            ...(typeof row.model === "string" ? { model: row.model } : {}),
            output: "",
          };
        },
      );
      commands.push(...calls.filter((command) => command !== undefined));
    } else if (row.type === "GENERIC") {
      const command = calls.shift();
      if (!command) continue;
      const task = `${session}/task-${row.step_index}`;
      if (row.status !== "RUNNING") {
        const ended = Date.parse(/^Completed At: (\S+)$/m.exec(content)?.[1] ?? "");
        finish(command, Number.isFinite(ended) ? ended : at(row), content);
      } else if (content.split("\n").some((line) => line.endsWith(` task id: ${task}`))) {
        background.set(task, command);
      }
    } else if (row.type === "SYSTEM_MESSAGE" && row.source === "SYSTEM") {
      const [, sender, task] =
        /^\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=Task id "([^"]+)" finished with result:/m
          .exec(content) ?? [];
      const command = sender === task ? background.get(task) : undefined;
      if (command && command.end === undefined) finish(command, at(row), content);
    }
  }
  return commands;
}

/** What this Codex session asked for and has no answer to, unless its turn ended without one. */
export function codexPending(text: string): string[] {
  const pending = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (!/"(?:\w+_call(?:_output)?|task_complete|turn_aborted)"/.test(line)) continue;
    const { type, payload } = JSON.parse(line);
    if (type === "event_msg" && ["task_complete", "turn_aborted"].includes(payload?.type)) {
      pending.clear();
    } else if (type === "response_item" && typeof payload?.call_id === "string") {
      if (String(payload.type).endsWith("_output")) pending.delete(payload.call_id);
      else pending.set(payload.call_id, String(payload.input ?? payload.arguments ?? ""));
    }
  }
  return [...pending.values()];
}

interface Program {
  argv: string[];
  folder: string | null;
  text: string;
  pipedIn?: boolean;
}

/** Every program that a shell command names, with the folder it runs in. */
function programs(text: string, folder: string | null, home: string, depth = 0): Program[] {
  return commandPartsInFolders(text, folder, home).flatMap((part) => {
    if (part.script) return [];
    let argv = splitShellTokens(part.text);
    while (/^(?:if|then|else|elif|while|until|do|!|\{|\w+=.*)$/s.test(argv[0] ?? "")) {
      argv = argv.slice(1);
    }
    const resolved = resolveThroughWrappers(argv);
    if (resolved.kind === "nested") {
      return depth < 3 ? programs(resolved.command, part.cwd, home, depth + 1) : [];
    }
    if (resolved.kind !== "argv") return [];
    argv = resolved.argv;
    while (/^\w+=/.test(argv[0] ?? "")) argv = argv.slice(1);
    return argv.length ? [{ argv, folder: part.cwd, text: part.text, pipedIn: part.pipedIn }] : [];
  });
}

const named = (argv: readonly string[], file: string): boolean =>
  [argv[0], ...(/(?:^|\/)(?:ba)?sh$/.test(argv[0]) ? [argv[1]] : [])]
    .some((word) => word === file || word?.endsWith("/" + file));

const DRAFT_HELPER = "create-draft-pr.sh";
/** Options with which the draft helper still pushes. Those in the first group take a value. */
const HELPER_VALUES =
  /^--(?:author|base|issue|title|summary|test-plan|test-evidence|screenshots|no-close-reason|(?:summary|test-plan|test-evidence|no-close-reason)-file)$/;
const HELPER_FLAGS = /^--(?:local-step|part-of|no-close|update)$/;

function helperCloses(argv: readonly string[], i: number): number {
  return argv[i] === "--closes" && argv[i + 1] !== undefined &&
      !argv[i + 1].startsWith("--")
    ? i + 1
    : i;
}

/**
 * The task that `deno task` runs, with the arguments that follow it. `runs` is false when an option
 * is not known to leave the task running, such as one that only prints help.
 */
function denoTask(
  argv: readonly string[],
): { task: string; rest: string[]; cwd?: string; runs: boolean } | null {
  if (!named(argv, "deno") || argv[1] !== "task") return null;
  let cwd: string | undefined, runs = true;
  for (let i = 2; i < argv.length; i++) {
    const word = argv[i];
    if (["--config", "-c", "--cwd"].includes(word)) {
      if (word === "--cwd") cwd = argv[i + 1];
      i++;
    } else if (!word.startsWith("-")) return { task: word, rest: argv.slice(i + 1), cwd, runs };
    else if (word.startsWith("--cwd=")) cwd = word.slice("--cwd=".length);
    else if (!/^(?:-q|--quiet|--no-lock|--config=.+)$/.test(word)) runs = false;
  }
  return null;
}

/** The commit that a draft published, and where. */
export interface Published {
  repository: string;
  branch: string;
  head: string;
  /** The commit that the push replaced or continued, when it is known. */
  before?: string;
}

interface Push {
  /** The folder it runs in, or null when that is unknown. */
  folder: string | null;
  /**
   * Whether its own words send the draft's branch to `origin`, which the checkout proves is the
   * draft's repository. Nothing when they leave the destination to Git's settings or name another.
   */
  aims?: boolean;
  /**
   * Set when an option is not known to publish. Git prints the same lines for a push that it only
   * tries, so nothing that this command printed proves a push.
   */
  unsure?: boolean;
  /** Set when it only tries the push or deletes a branch. It prints lines, and publishes nothing. */
  never?: boolean;
}

/** Options with which `git push` still publishes the branches that it names. */
const PUBLISHES =
  /^(?:-[uvqf46]+|--(?:set-upstream|force|force-with-lease(?:=.*)?|force-if-includes|quiet|verbose|progress|no-progress|no-verify|verify|atomic|follow-tags|all|branches|tags|mirror))$/;
/** Options that only try the push, or delete a branch. */
const NEVER_PUBLISHES = /^(?:-[uvqf46]*[nd][uvqf46nd]*|--dry-run|--delete)$/;
/** Options before Git's own command that leave it running. */
const GIT_OPTIONS = /^(?:-p|-P|--paginate|--no-pager|--no-optional-locks|--literal-pathspecs)$/;

/** Where the words after "git push" send the branch. */
function gitTarget(words: readonly string[], branch: string): boolean | undefined {
  // These choose the branches themselves, whatever else the command names.
  if (words.some((word) => /^--(?:all|branches|tags|mirror)$|[$`*]/.test(word))) return undefined;
  const [remote, ...refs] = words.filter((word) => !word.startsWith("-"));
  const own = (ref: string) => ref === "HEAD" || ref.replace(/^refs\/heads\//, "") === branch;
  const targets = refs.map((ref) => {
    const [from, to = from] = ref.replace(/^\+/, "").split(":");
    return own(to) ? own(from) || undefined : false;
  });
  if (refs.length && !targets.includes(true)) {
    return targets.includes(undefined) ? undefined : false;
  }
  // Git's settings choose the remote for a bare push, and a branch without a name can have another.
  return remote === "origin" && refs.length ? true : undefined;
}

/** The push that this program makes or tries, or nothing when it runs none. */
function pushOf({ argv, folder }: Program, home: string, branch: string): Push | undefined {
  const at = (path: string | undefined, from = folder): string | null =>
    path === undefined
      ? from
      : from !== null && /^\$(?:PWD|\{PWD\})(?=\/|$)/.test(path)
      ? resolveCommandPath(path.replace(/^\$(?:PWD|\{PWD\})/, () => from), from, home)
      : resolveCommandPath(path, from, home);
  if (named(argv, "git")) {
    let from = folder, i = 1, settings = false, unsure = false;
    for (; argv[i]?.startsWith("-"); i++) {
      if (argv[i] === "-C") from = at(argv[++i], from);
      else if (/^(?:-c|--config-env)/.test(argv[i])) {
        settings = true;
        if (/^(?:-c|--config-env)$/.test(argv[i])) i++;
      } else if (/^--(?:git-dir|work-tree)/.test(argv[i])) {
        from = null;
        if (!argv[i].includes("=")) i++;
      } else if (!GIT_OPTIONS.test(argv[i])) unsure = true;
    }
    if (argv[i] !== "push") return undefined;
    const words = argv.slice(i + 1);
    if (words.some((word) => NEVER_PUBLISHES.test(word))) return { folder: from, never: true };
    if (unsure || words.some((word) => word.startsWith("-") && !PUBLISHES.test(word))) {
      return { folder: from, unsure: true };
    }
    return { folder: from, aims: settings ? undefined : gitTarget(words, branch) };
  }
  if (named(argv, DRAFT_HELPER)) {
    for (let i = named([argv[0]], DRAFT_HELPER) ? 1 : 2; i < argv.length; i++) {
      if (HELPER_VALUES.test(argv[i])) i++;
      else if (argv[i] === "--closes") i = helperCloses(argv, i);
      else if (!HELPER_FLAGS.test(argv[i])) return undefined;
    }
    return { folder, aims: true };
  }
  const task = denoTask(argv);
  // An unknown option can take a value, so any later word could be the task.
  if (!task || (task.runs ? task.task !== "push" : !argv.includes("push"))) return undefined;
  // The guarded push publishes the checkout's own branch. Any other option has another purpose.
  const option = task.rest.indexOf("--repo-dir");
  const plain = task.rest.every((word, index) =>
    // The shell keeps this one, which only sends errors to the same place as the output.
    word === "2>&1" || ["--repo-dir", "--fix-comment", "--force-with-lease"].includes(word) ||
    ["--repo-dir", "--fix-comment"].includes(task.rest[index - 1])
  );
  return {
    folder: at(option < 0 ? task.cwd : task.rest[option + 1]),
    ...(plain && task.runs ? { aims: true } : { unsure: true }),
  };
}

/** Git's own line for a branch that it published: "  1234567..89abcde  feature -> feature". */
const RESULT =
  /^\s*[+*]?\s*(?:\[new branch\]|([0-9a-f]{4,40})\.{2,3}([0-9a-f]{4,40}))\s+\S+\s+->\s+(\S+)(?:\s+\(forced update\))?\s*$/;

/** Whether this whole address is the repository on GitHub. A local path can hold the same words. */
export function isGithubRemote(address: string, repository: string): boolean {
  const url = address.replace(/\.git$/i, "").toLowerCase(), repo = repository.toLowerCase();
  return url === "https://github.com/" + repo || url === "git@github.com:" + repo;
}

/** Whether Git printed that it published this commit, or nothing when it printed no result. */
function printedResult(
  output: string,
  { repository, branch, head, before }: Published,
  named: boolean,
): boolean | undefined {
  // A shortened output can lack the repository. Then the push has to name it.
  let here = named, printed: boolean | undefined;
  for (const line of output.split(/[\r\n]+/)) {
    // Git prints a local path as it is, spaces included, so any such line ends the one before.
    const [, way, remote] = /^(To|From) (.+)$/.exec(line.trim()) ?? [];
    // What a fetch brought in is listed like a push, and names no place that was pushed to.
    if (way) here = way === "To" && isGithubRemote(remote, repository);
    if (/^Everything up-to-date$/.test(line.trim())) printed ??= false;
    const result = RESULT.exec(line);
    if (!result) continue;
    const [, from, commit, name] = result;
    const follows = before === undefined || (from !== undefined && before.startsWith(from));
    if (here && name === branch && follows && (!commit || head.startsWith(commit))) return true;
    printed = false;
  }
  return printed;
}

/**
 * Whether a successful command must have run every program in it: a chain of "&&" and nothing else.
 * After ";" or "||", or in front of "|", a push can be skipped or fail while the command succeeds.
 */
function runsEverything(text: string): boolean {
  const bare = text.trim().replace(/\\\n/g, " ").replace(/\$\{\w+\}/g, "V")
    .replace(/'[^']*'|"(?:[^"\\$`]|\\.|\$(?!\())*"/g, "Q")
    .replace(/\d?>&\d/g, " ").replaceAll("&&", " ");
  return !/[;|&\n`(){}]|(?:^|\s)(?:[!#]|(?:exit|exec|return|kill|eval)(?:\s|$))|\b(?:ba|da|z)?sh\s+-\w*c\b/
    .test(bare);
}

/** Settings in a command that can send its push elsewhere, or run it on another checkout. */
const REDIRECTS =
  /\bGIT_(?:CONFIG|DIR|WORK_TREE|COMMON_DIR|NAMESPACE)|\bgit\b[^;&|\n]*\s(?:config|remote)\s/;

/** Whether this command asks Director to take a draft over. */
function releases(command: SessionCommand, home: string): boolean {
  return programs(command.text, command.folder, home).some(({ argv }) => {
    const task = denoTask(argv);
    return (task?.task === "director" && task.runs && task.rest[0] === "release-draft") ||
      (named(argv, DRAFT_HELPER) && argv.includes("--director-handoff"));
  });
}

/** The commands that were running at one of Git's times, which are whole seconds. */
function runningAt(commands: readonly SessionCommand[], time: number): SessionCommand[] {
  const seconds = (ms: number) => Math.floor(ms / 1000);
  return commands.filter(({ start, end }) =>
    seconds(start) <= time && (end === undefined || time <= seconds(end))
  );
}

/**
 * The one command that pushed the commit. `pushedAt` is Git's own time for that push, in whole
 * seconds. Commands that push something else, or push from another checkout, cannot have made it.
 * The time alone proves nothing: the command also has to show that it published this commit.
 *
 * Git's output does not say which checkout it came from. So a command that pushes more than once
 * has to name this branch and `origin` in every push, all from the draft's checkout. It does not
 * say either whether the push was only tried, so a command that also tries one proves nothing.
 */
export function pushedBy(
  commands: readonly SessionCommand[],
  pushedAt: number,
  checkout: string,
  home: string,
  published: Published,
): SessionCommand {
  const during = runningAt(commands, pushedAt).flatMap((command) => {
    const pushes = programs(command.text, command.folder, home)
      .map((program) => pushOf(program, home, published.branch)).filter((push) =>
        push !== undefined
      );
    return pushes.some(({ never }) => !never) ? [{ command, pushes }] : [];
  });
  const inside = (folder: string | null) =>
    folder === checkout || folder?.startsWith(checkout + "/") === true;
  const possible = during.filter(({ pushes }) =>
    pushes.some(({ folder }) => folder === null || inside(folder))
  );
  if (!possible.length) {
    throw new DraftHold(
      during.length
        ? "the session pushed from another folder at that time, not from the draft's checkout"
        : "the session has no finished command that pushed this commit",
    );
  }
  if (possible.length > 1) {
    throw new DraftHold("two commands in the session could both have pushed this commit");
  }
  const [{ command, pushes }] = possible;
  const own = pushes.filter(({ folder }) => inside(folder));
  if (!own.length) {
    throw new DraftHold("the record does not show which folder the push ran from");
  }
  if (command.end === undefined) throw new DraftHold("the command that pushed is still running");
  if (!command.succeeded) {
    throw new DraftHold("the command that pushed this commit did not succeed");
  }
  const names = own.length === pushes.length && own.every(({ aims }) => aims) &&
    !REDIRECTS.test(command.text);
  if (
    pushes.some(({ unsure, never }) => unsure || never) ||
    own.some(({ aims }) => aims === false) ||
    (pushes.length > 1 && !names) ||
    !(printedResult(command.output, published, names) ?? (runsEverything(command.text) && names))
  ) {
    throw new DraftHold(
      "the session does not show that its push published this branch at this commit; run the next push in a command of its own",
    );
  }
  return command;
}

/** The command whose own result shows this release. */
export function releasedBy(
  commands: readonly SessionCommand[],
  marker: string,
  home: string,
): SessionCommand {
  const found = commands.find((command) =>
    command.succeeded && command.output.includes(marker) && !command.text.includes(marker) &&
    releases(command, home)
  );
  if (!found) {
    throw new DraftHold("the author's session does not show this release; release the draft again");
  }
  return found;
}

function gitSubcommandIndex(argv: readonly string[]): number | undefined {
  if (!named(argv, "git")) return undefined;
  let i = 1;
  while (i < argv.length) {
    const word = argv[i];
    if (
      ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"]
        .includes(word)
    ) {
      if (i + 1 >= argv.length) return undefined;
      i += 2;
    } else if (word.startsWith("-C") && word.length > 2) i++;
    else if (word.startsWith("-c") && word.length > 2) i++;
    else if (/^--(?:git-dir|work-tree|namespace|config-env|exec-path)=/.test(word)) i++;
    else if (
      [
        "-p",
        "-P",
        "--paginate",
        "--no-pager",
        "--no-replace-objects",
        "--no-lazy-fetch",
        "--no-optional-locks",
        "--no-advice",
        "--bare",
        "--literal-pathspecs",
        "--no-literal-pathspecs",
        "--glob-pathspecs",
        "--noglob-pathspecs",
      ].includes(word)
    ) i++;
    else if (word.startsWith("-")) return undefined;
    else return i;
  }
  return undefined;
}

function gitSubcommand(argv: readonly string[]): string | undefined {
  const i = gitSubcommandIndex(argv);
  return i === undefined ? undefined : argv[i];
}

/** Ignore only previews whose options can be parsed without guessing values. */
function commitPreview(argv: readonly string[]): boolean {
  const index = gitSubcommandIndex(argv);
  if (index === undefined || argv[index] !== "commit") return false;
  let preview = false;
  for (let i = index + 1; i < argv.length; i++) {
    const word = argv[i];
    if (word === "--") break;
    if (["--dry-run", "--short", "--porcelain"].includes(word)) preview = true;
    else if (
      [
        "-m",
        "-F",
        "-C",
        "-c",
        "--message",
        "--file",
        "--reuse-message",
        "--reedit-message",
        "--author",
        "--date",
        "--template",
        "-t",
        "--cleanup",
        "--trailer",
        "--pathspec-from-file",
      ].includes(word)
    ) {
      if (++i >= argv.length) return false;
    } else if (
      /^(?:-m|-F|-C|-c|-t).+/.test(word) ||
      /^--(?:message|file|reuse-message|reedit-message|author|date|template|cleanup|trailer|pathspec-from-file)=/
        .test(word)
    ) {
      continue;
    } else if (
      [
        "-a",
        "--all",
        "--amend",
        "--allow-empty",
        "--allow-empty-message",
        "-q",
        "--quiet",
        "-v",
        "--verbose",
        "-s",
        "--signoff",
        "--no-verify",
        "--no-edit",
        "--only",
        "-o",
        "--include",
        "-i",
      ].includes(word)
    ) continue;
    else return false;
  }
  return preview;
}

function draftAction(argv: readonly string[]): { kind: "draft"; update: boolean } | undefined {
  if (!named(argv, DRAFT_HELPER)) return undefined;
  let i = named([argv[0]], DRAFT_HELPER) ? 1 : 2, update = false;
  for (; i < argv.length; i++) {
    const word = argv[i];
    if (["--check-author", "--dry-run", "--author-label", "--help", "-h"].includes(word)) {
      return undefined;
    }
    if (HELPER_VALUES.test(word)) {
      if (i + 1 >= argv.length) return undefined;
      i++;
    } else if (word === "--closes") i = helperCloses(argv, i);
    else if (word === "--update") update = true;
    else if (HELPER_FLAGS.test(word)) continue;
    else return undefined;
  }
  return { kind: "draft", update };
}

type PublicationAction = { kind: "commit" } | { kind: "draft"; update: boolean };

// A companion must not supply a receipt of its own. In particular, do not
// accept arbitrary log formats, rev-parse literals, or a filter reading a file.
function publicationCompanion({ argv, text, pipedIn }: Program): boolean {
  const [program, ...args] = argv;
  if (program === "cd") {
    return args.length === 1 && !args[0].startsWith("-") && !/[<>]/.test(args[0]);
  }
  if (named(argv, "tail") || named(argv, "head")) {
    return !!pipedIn && /^(?:(?:-n ?|-|--lines=)\d+)?$/.test(args.join(" "));
  }
  if (program === "cat") {
    // Check the actual shell redirects. Tokenization alone strips quotes
    // and cannot distinguish a literal ">" filename from output redirection.
    const header = text.trim().replace(/<<-?\s*(?:'\w+'|"\w+"|\w+)(?=\s|>|$)/, "");
    return header !== text.trim() && !/(?:^|\/)(?:dev|proc|\.\.)(?:\/|$)/.test(header) &&
      /^cat\s*>\s*(?:[\w./-]+|'[\w./ -]+'|"[\w./ -]+")$/.test(header.trimEnd());
  }
  const index = gitSubcommandIndex(argv);
  if (index === undefined) return false;
  const subcommand = argv[index];
  if (["add", "status", "diff"].includes(subcommand)) return true;
  const options = argv.slice(index + 1);
  if (subcommand === "rev-parse") {
    return options.length > 0 &&
      options.every((word) =>
        /^(?:--verify|--short(?:=\d+)?|--show-toplevel|--abbrev-ref|HEAD(?:[~^]\d*)*|[0-9a-f]{7,40})$/
          .test(word)
      );
  }
  return subcommand === "log" && options.includes("--oneline") &&
    options.every((word) =>
      /^(?:--oneline|--no-decorate|--no-color|-\d+|-n\d*|\d+|--max-count=\d+|HEAD)$/.test(word)
    );
}

function publicationAction(
  text: string,
  folder: string | null,
): PublicationAction | { kind: "ambiguous" } | undefined {
  let parsed: Program[];
  try {
    parsed = programs(text, folder, "");
  } catch {
    return undefined;
  }
  const actions: PublicationAction[] = [];
  let unknownCompanion = false;
  for (const command of parsed) {
    if (gitSubcommand(command.argv) === "commit") {
      if (!commitPreview(command.argv)) actions.push({ kind: "commit" });
    } else {
      const draft = draftAction(command.argv);
      if (draft) actions.push(draft);
      else if (!publicationCompanion(command)) unknownCompanion = true;
    }
  }
  if (!actions.length) return undefined;
  if (actions.length !== 1 || unknownCompanion) return { kind: "ambiguous" };
  return actions[0];
}

/** Match Git's commit receipts and the draft helper's result in the assigned
 * session. A signed description alone cannot account for a commit. */
export function issuePublication(
  text: string,
  sessionId: string,
  model: string,
  branch: string,
  url: string,
): string[] {
  const commits: string[] = [];
  const awaitingRetry = new Set<PublicationAction["kind"]>();
  let published = false;
  let publishedCommitCount = 0;
  const refuse = (reason: string): never => {
    throw new Error(reason);
  };
  for (const command of codexCommands(text, sessionId)) {
    const action = publicationAction(command.text, command.folder);
    if (action === undefined) continue;
    if (action.kind === "ambiguous") {
      return refuse("The worker command contains multiple possible publication actions");
    }
    if (command.model !== model) {
      refuse("The publication command was recorded under a different model");
    }
    const lines = command.output.split(/\r?\n/);
    const commitReceipts = lines.filter((line) => /^\[[^ ]+ [a-f0-9]{7,40}\] /.test(line));
    const draftReceipts = lines.filter((line) => /^Draft PR (opened|updated): /.test(line));
    if (!command.succeeded) {
      if (!command.failed || commitReceipts.length || draftReceipts.length) {
        return refuse("The publication command did not complete successfully");
      }
      awaitingRetry.add(action.kind);
      continue;
    }
    if (action.kind === "commit") {
      if (commitReceipts.length !== 1 || draftReceipts.length) {
        refuse("The commit command did not return exactly one commit receipt");
      }
      const match = /^\[([^ ]+) ([a-f0-9]{7,40})\] /.exec(commitReceipts[0]);
      if (!match) return refuse("The commit receipt is malformed");
      if (match[1] !== branch) return refuse("The commit receipt names a different branch");
      if (commits.includes(match[2])) refuse("The commit receipt duplicates an earlier commit");
      commits.push(match[2]);
      awaitingRetry.delete("commit");
    } else if (action.kind === "draft") {
      const receipt = draftReceipts[0];
      const expected = action.update ? "Draft PR updated: " + url : "Draft PR opened: " + url;
      if (commitReceipts.length) {
        refuse("The draft command also returned a commit receipt");
      }
      if (draftReceipts.length !== 1) {
        refuse("The draft command did not return exactly one publication receipt");
      }
      if (!commits.length) refuse("The draft was published before a worker commit was recorded");
      if (receipt !== expected) {
        refuse("The draft publication receipt does not match the requested URL or action");
      }
      if (published && !action.update) {
        refuse("The draft was opened more than once instead of updated");
      }
      published = true;
      awaitingRetry.delete("draft");
      publishedCommitCount = commits.length;
    } else refuse("The worker publication action could not be identified");
  }
  if (awaitingRetry.size) refuse("The publication command did not complete successfully");
  if (!published) refuse("The worker session did not publish the draft");
  if (publishedCommitCount !== commits.length) {
    refuse("The latest draft update predates one or more worker commits");
  }
  if (!commits.length) refuse("The worker session recorded no commits for the draft");
  return commits;
}

/** One repair that a session may have pushed to a pull request. */
export interface RepairPush extends Published {
  before: string;
  number: number;
}

type RepairTarget = Pick<RepairPush, "repository" | "branch" | "number">;

/** Runs the guarded push in a terminal pane for Josh's answer, and returns the push's own status. */
const PANE_HELPER = "webjam-fix-pr-pane";
/** The guarded push prints this when Git accepted the push and only the comment is missing. */
const COMMENT_FAILED = "Push landed, but the fix comment was not posted.";

const shortName = (repository: string) => repository.split("/")[1].toLowerCase();
/** Whether some text names the folder or branch in which this pull request is repaired. */
const namesFolder = (text: string, number: number): boolean =>
  text.matchAll(/fix-pr[-/](\d+)/gi).some(([, found]) => found === String(number));
/** Whether some text cites this pull request with its repository, or gives a link to it. */
const cites = (text: string, { repository, number }: RepairTarget): boolean =>
  text.matchAll(/(?:#|\/pulls?\/)(\d+)/gi).some(({ 1: found, index }) => {
    if (found !== String(number)) return false;
    const [, name] = /([\w-]+)$/.exec(text.slice(Math.max(0, index - 101), index)) ?? [];
    return name?.toLowerCase() === shortName(repository);
  });
const repairFolder = (number: number) => `/tmp/fix-pr-${number}`;

/** Whether some text names this pull request's repair folder, branch or full citation. */
export const namesRepair = (text: string, repair: RepairTarget): boolean =>
  text.includes(repair.branch) || namesFolder(text, repair.number) || cites(text, repair);

/**
 * Whether a command ties this pull request's number to this repository. A repair folder is named
 * only for the number, and another repository can have a pull request with the same one.
 */
function namesRepository(text: string, repair: RepairPush): boolean {
  const own = (name: string | undefined) => name?.toLowerCase() === shortName(repair.repository);
  return text.split("\n").some((line) => {
    if (cites(line, repair)) return true;
    const [, checkout, rest] = /\/([\w.-]+)["']?\s+worktree\s+add\s(.*)/i.exec(line) ?? [];
    if (own(checkout) && namesFolder(rest, repair.number)) return true;
    return line.split(/[^\w.-]+/).includes(String(repair.number)) &&
      line.matchAll(/--repo[= ]["']?(?:[\w-]+\/)?([\w.-]+)(?![\w/.-])/gi)
        .some(([, name]) => own(name));
  });
}

/** The value of an option, written either after a space or after "=". */
function option(words: readonly string[], name: string): string | undefined {
  const at = words.findIndex((word) => word === name || word.startsWith(name + "="));
  return at < 0 ? undefined : words[at] === name ? words[at + 1] : words[at].slice(name.length + 1);
}

/** Whether this command posted a comment on the pull request through the guarded command. */
function postsComment(command: SessionCommand, home: string, repair: RepairPush): boolean {
  const posting = programs(command.text, command.folder, home).some(({ argv }) => {
    const task = denoTask(argv);
    return task?.task === "post-pr-comment" && task.runs && !task.rest.includes("--dry-run") &&
      option(task.rest, "--repo")?.toLowerCase() === repair.repository.toLowerCase() &&
      option(task.rest, "--pr") === String(repair.number);
  });
  const line = `posted comment to ${repair.repository}#${repair.number}`.toLowerCase();
  return posting && command.succeeded &&
    (command.output.toLowerCase().split(/[\r\n]+/).includes(line) || runsEverything(command.text));
}

/** What a command could have pushed for this repair. Nothing when it was a push of something else. */
function repairPushes(command: SessionCommand, home: string, repair: RepairPush) {
  const own = repairFolder(repair.number);
  const pushes = programs(command.text, command.folder, home).flatMap((program) => {
    const { argv } = program;
    if (named(argv, PANE_HELPER)) {
      // The helper runs only from the repair folder of the number that it is given.
      return argv.at(-1) === String(repair.number)
        ? [{ folder: own, guarded: true, never: false, pane: true, comments: true }]
        : [];
    }
    const push = pushOf(program, home, repair.branch), task = denoTask(argv);
    return push
      ? [{
        folder: push.folder,
        guarded: task?.task === "push" && !push.unsure,
        never: push.never === true,
        pane: false,
        comments: task?.rest.includes("--fix-comment") === true,
      }]
      : [];
  });
  const shown = printedResult(command.output, repair, false);
  const elsewhere = ({ folder }: { folder: string | null }) => {
    const [found] = /^\/tmp\/fix-pr-\d+(?=\/|$)/.exec(folder ?? "") ?? [];
    return found !== undefined && found !== own;
  };
  return pushes.every(({ never }) => never) || shown === false ||
      (!shown && pushes.every(elsewhere))
    ? undefined
    : { command, pushes, shown };
}

/**
 * The guarded push that a session made for one repair, and the commands that posted its comment.
 * Nothing when the session ran no push at that time that could have been this one. A push that
 * could have been, but does not show that it was, is a hold.
 *
 * `pushedAt` is Git's own time for the push. As in `pushedBy`, the time only finds the command. The
 * command has to show the result, either in Git's own lines or in the status that the terminal
 * helper returned for this pull request.
 */
export function repairPushedBy(
  commands: readonly SessionCommand[],
  pushedAt: number,
  home: string,
  repair: RepairPush,
): { command: SessionCommand; posts: SessionCommand[] } | undefined {
  const possible = runningAt(commands, pushedAt)
    .map((command) => repairPushes(command, home, repair)).filter((found) => found !== undefined);
  if (!possible.length) return undefined;
  if (possible.length > 1) {
    throw new DraftHold("two commands in the session could both have pushed this commit");
  }
  const [{ command, pushes, shown }] = possible;
  if (command.end === undefined) throw new DraftHold("the command that pushed is still running");
  if (pushes.some(({ guarded, never }) => !guarded || never)) {
    throw new DraftHold("the session did not use only the guarded push for this commit");
  }
  const unposted = shown === true && command.output.includes(COMMENT_FAILED);
  if (!command.succeeded && !unposted) {
    throw new DraftHold("the command that pushed this commit did not succeed");
  }
  if (!shown) {
    const [push, ...others] = pushes;
    // The helper prints the status of the push. When it did, that status has to agree.
    const status = push.pane
      ? command.output.matchAll(/^PR #(\d+) push task exited (\d+)\./gm)
        .find(([, number]) => number === String(repair.number))?.[2]
      : undefined;
    if (
      others.length || push.folder !== repairFolder(repair.number) ||
      REDIRECTS.test(command.text) ||
      !(status === undefined ? runsEverything(command.text) : status === "0")
    ) throw new DraftHold("the session does not show that its push published this commit");
    const placed = commands.some((item) =>
      item.succeeded && item.start <= command.start && namesRepository(item.text, repair)
    );
    if (!placed) {
      throw new DraftHold("the session does not show which repository its repair folder is for");
    }
  }
  const { end } = command;
  const posts = !unposted && pushes.some(({ comments }) => comments)
    ? [command]
    : commands.filter((item) => item.start >= end && postsComment(item, home, repair));
  if (!posts.length) throw new DraftHold("the session does not show that it posted a fix comment");
  return { command, posts };
}

/** The saved Director result that one guarded push published. */
export interface DirectorPush extends RepairPush {
  runId: string;
  handoffId: string;
  assignment: string;
  base: string;
  worktree: string;
}

/**
 * The commands that could have run Director's guarded push of this exact result at the time of the
 * push. Each one names the run, the handoff and both commits, and shows no other result. `shown`
 * says whether its own result proves that the push ran. Any other command at that time says nothing
 * about who pushed.
 */
export function directorPushes(
  commands: readonly SessionCommand[],
  pushedAt: number,
  home: string,
  repair: DirectorPush,
): Array<{ command: SessionCommand; shown: boolean }> {
  return runningAt(commands, pushedAt).flatMap((command) => {
    const pushes = programs(command.text, command.folder, home).some(({ argv, folder }) => {
      const task = denoTask(argv);
      if (task?.task !== "push" || !task.runs || task.rest[0] !== "--repo-dir") return false;
      try {
        const push = parseDirectorPushArgs(task.rest.slice(2), task.rest[1]);
        const selector = push.selector;
        const checkout = resolveCommandPath(selector.repoDir, folder, home);
        return selector.runId === repair.runId && selector.handoffId === repair.handoffId &&
          selector.assignment.toLowerCase() === repair.assignment.toLowerCase() &&
          selector.target.toLowerCase() === `${repair.repository}#${repair.number}`.toLowerCase() &&
          checkout !== null && checkout === resolveCommandPath(repair.worktree, null, home) &&
          push.localCommit === repair.head && push.remoteCommit === repair.before &&
          push.baseCommit === repair.base;
      } catch {
        return false;
      }
    });
    const printed = printedResult(command.output, repair, false);
    if (!pushes || printed === false) return [];
    return [{ command, shown: printed ?? (command.succeeded && runsEverything(command.text)) }];
  });
}

/** Whether a command works on this repair, in its folder or on its branch. */
function worksOn(text: string, folder: string | null, repair: RepairTarget): boolean {
  const own = repairFolder(repair.number);
  return folder === own || folder?.startsWith(own + "/") === true || text.includes(repair.branch) ||
    namesFolder(text, repair.number);
}

/** Whether a session has unfinished work on this repair. `pending` holds calls without a result. */
export const stillRepairing = (
  commands: readonly SessionCommand[],
  pending: readonly string[],
  repair: RepairTarget,
): boolean =>
  commands.some(({ text, folder, end }) => end === undefined && worksOn(text, folder, repair)) ||
  pending.some((text) => worksOn(text, null, repair));

/** Each Git command that can write commits, with the options that make it write none. */
const WRITES_COMMITS: Readonly<Record<string, readonly string[]>> = {
  commit: ["--dry-run", "--short", "--porcelain", "--long", "--null", "-z"],
  rebase: ["--abort", "--quit", "--edit-todo", "--show-current-patch"],
  "cherry-pick": ["--abort", "--quit", "--no-commit"],
  merge: ["--abort", "--quit", "--no-commit", "--squash", "--ff-only"],
  revert: ["--abort", "--quit", "--no-commit"],
  am: ["--abort", "--quit", "--show-current-patch"],
};

/** What Git prints when one of these commands succeeded and had no commit to write. */
const WROTE_NONE = /^(?:Current branch .+ is up to date\.|Already up to date\.|Fast-forward)$/m;

/** A commit that an update published, and when Git wrote it, in whole seconds. */
export interface WrittenCommit {
  sha: string;
  at: number;
}

/** The Git steps in a command that can write a commit for this repair. */
function writingSteps(
  command: SessionCommand,
  home: string,
  repair: RepairTarget,
): Array<{ name: string; words: readonly string[] }> {
  return programs(command.text, command.folder, home).flatMap(({ argv, folder }) => {
    const index = gitSubcommandIndex(argv), name = index === undefined ? "" : argv[index];
    if (!Object.hasOwn(WRITES_COMMITS, name) || !worksOn(command.text, folder, repair)) return [];
    const rest = argv.slice(index! + 1), end = rest.indexOf("--");
    const words = end < 0 ? rest : rest.slice(0, end);
    const idle = words.some((word) => {
      if (/^(?:-h|--help)$/.test(word) || WRITES_COMMITS[name].includes(word)) return true;
      // Git also takes the start of a long option. In these two, "-n" means "--no-commit".
      if (!word.startsWith("--")) {
        return ["cherry-pick", "revert"].includes(name) && /^-[^XSm]*n/.test(word);
      }
      const [option] = word.split("=");
      return option !== "--ff" && WRITES_COMMITS[name].some((none) => none.startsWith(option));
    });
    if (idle || (["rebase", "merge"].includes(name) && WROTE_NONE.test(command.output))) return [];
    return [{ name, words }];
  });
}

/** Whether a command's own result shows that one of its steps wrote this commit of an update. */
function showsCommit(
  command: SessionCommand,
  steps: ReturnType<typeof writingSteps>,
  sha: string,
  written: readonly WrittenCommit[],
): boolean {
  if (!steps.length) return false;
  const { output } = command;
  // Git names each commit that it makes by hand: "[fix-pr/7 1234567] The message".
  const named = output.split(/[\r\n]+/).flatMap((line) =>
    /^\[[^\]]* ([0-9a-f]{4,40})\] /.exec(line)?.[1] ?? []
  );
  if (named.some((id) => sha.startsWith(id))) return true;
  // A quiet step names nothing. Success alone counts for one only when every commit that Git did
  // name is part of this update, and another step is left that can have written this one.
  const quiet = named.length < steps.length &&
    named.every((id) => written.some((other) => other.sha.startsWith(id)));
  if (quiet && command.succeeded && runsEverything(command.text)) return true;
  // The others count their steps, and stop at the first one that failed.
  const passed = (step: RegExp) =>
    Number([...output.matchAll(step)].at(-1)?.[1] ?? 0) > 1 &&
    !steps.some(({ words }) => words.includes("--skip"));
  return steps.some(({ name }) =>
    name === "rebase"
      ? output.includes("Successfully rebased and updated ") || passed(/Rebasing \((\d+)\/\d+\)/g)
      : name === "merge"
      ? /^Merge made by the /m.test(output)
      : name === "am" && ((command.succeeded && /^Applying: /m.test(output)) ||
        passed(/^Patch failed at (\d+)/gm))
  );
}

const ranDuring = ({ start, end }: SessionCommand, at: number): boolean =>
  end !== undefined && Math.floor(start / 1000) <= at && at <= Math.floor(end / 1000);

/**
 * Whether this session wrote every one of these commits. Git has to have dated each one within a
 * command of the session's own, and that command's result has to show that it wrote a commit. So a
 * command that only reads, stops or fails is no evidence, and neither is work on an earlier update.
 */
export function wroteCommits(
  commands: readonly SessionCommand[],
  written: readonly WrittenCommit[],
  home: string,
  repair: RepairTarget,
): boolean {
  if (!written.length || new Set(written.map(({ sha }) => sha)).size !== written.length) {
    return false;
  }
  const slots: Array<Set<string>> = [];
  for (const command of commands) {
    const steps = writingSteps(command, home, repair);
    const candidates = written.filter(({ at }) => ranDuring(command, at)).map(({ sha }) => sha);
    if (!steps.length || !candidates.length) continue;
    const named = command.output.split(/[\r\n]+/).flatMap((line) =>
      /^\[[^\]]* ([0-9a-f]{4,40})\] /.exec(line)?.[1] ?? []
    );
    const multi = steps.filter(({ name }) => name === "rebase" || name === "am");
    if (multi.length) {
      // Progress and named summaries can describe the same operation. With multiple writing
      // steps their output cannot reliably be assigned to a particular step.
      if (steps.length > 1) {
        const marker = "Successfully rebased and updated ";
        const boundary = command.output.indexOf(marker);
        const summaries = [...command.output.matchAll(/^\[[^\]]* ([0-9a-f]{4,40})\] /gm)];
        const orderedNames = steps.length === 2 && steps[0].name === "rebase" &&
          steps[1].name === "commit" && command.succeeded && runsEverything(command.text) &&
          named.length === 2 && boundary >= 0 && boundary === command.output.lastIndexOf(marker) &&
          summaries.length === 2 && summaries[0].index < boundary && summaries[1].index > boundary;
        if (named.length === 1 || orderedNames) {
          for (const id of named) {
            const matches = written.filter(({ sha }) => sha.startsWith(id));
            if (matches.length === 1 && candidates.includes(matches[0].sha)) {
              slots.push(new Set([matches[0].sha]));
            }
          }
        } else if (!named.length && showsCommit(command, steps, candidates[0], written)) {
          slots.push(new Set(candidates));
        }
        continue;
      }
      const step = multi[0];
      const rebaseProgress = [...command.output.matchAll(/Rebasing \((\d+)\/(\d+)\)/g)];
      const sequential = rebaseProgress.every((match, index) =>
        Number(match[1]) === index + 1 && Number(match[2]) === Number(rebaseProgress[0][2])
      );
      const count = step.name === "rebase"
        ? sequential ? rebaseProgress.length : 0
        : [...command.output.matchAll(/^Applying: /gm)].length;
      const completed = count - (command.succeeded ? 0 : 1);
      const proven = Math.max(
        0,
        completed,
        showsCommit(command, [step], candidates[0], written) ? 1 : 0,
      );
      const identified = named.map((id) => written.filter(({ sha }) => sha.startsWith(id)));
      if (identified.some((matches) => matches.length !== 1) || named.length > proven) continue;
      for (const [match] of identified) {
        if (candidates.includes(match.sha)) slots.push(new Set([match.sha]));
      }
      for (let i = named.length; i < Math.min(proven, candidates.length); i++) {
        slots.push(new Set(candidates));
      }
      continue;
    }
    // One commit/merge step cannot produce several summaries. Cherry-pick and revert can apply
    // several commits in a single invocation and their individual summaries identify each one.
    if (
      named.length > steps.length &&
      !steps.some(({ name }) => ["cherry-pick", "revert"].includes(name))
    ) continue;
    for (const id of named) {
      const matches = written.filter(({ sha }) => sha.startsWith(id));
      if (matches.length === 1 && candidates.includes(matches[0].sha)) {
        slots.push(new Set([matches[0].sha]));
      }
    }
    const quiet = named.every((id) => written.some(({ sha }) => sha.startsWith(id))) &&
        command.succeeded && runsEverything(command.text)
      ? Math.max(0, steps.length - named.length)
      : 0;
    for (let i = 0; i < quiet; i++) slots.push(new Set(candidates));
    if (
      !quiet && !named.length && steps.length === 1 && steps[0].name === "merge" &&
      /^Merge made by the /m.test(command.output)
    ) slots.push(new Set(candidates));
  }
  const owners = new Map<number, string>();
  const assign = (sha: string, seen: Set<number>): boolean => {
    for (let i = 0; i < slots.length; i++) {
      if (seen.has(i) || !slots[i].has(sha)) continue;
      seen.add(i);
      const owner = owners.get(i);
      if (!owner || assign(owner, seen)) {
        owners.set(i, sha);
        return true;
      }
    }
    return false;
  };
  return written.every(({ sha }) => assign(sha, new Set()));
}

/** Whether this session could have written one of these commits, even when nothing shows that. */
export function mayHaveWritten(
  commands: readonly SessionCommand[],
  written: readonly WrittenCommit[],
  home: string,
  repair: RepairTarget,
): boolean {
  return written.some(({ sha, at }) =>
    commands.some((command) => {
      if (!ranDuring(command, at)) return false;
      const steps = writingSteps(command, home, repair);
      return showsCommit(command, steps, sha, written) ||
        steps.some(({ name }) => command.succeeded || name !== "commit");
    })
  );
}
