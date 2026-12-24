/**
 * src/director/draft_publication.ts — which command in an author's own session published a draft
 * ("Handing over a standalone draft" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * Claude Code and Codex both record what each command ran, where, when and how it ended. Git records
 * when it pushed a commit. A session published the commit when exactly one of its commands could have
 * made that push.
 */
import { fromFileUrl } from "@std/path";
import {
  commandPartsInFolders,
  resolveCommandPath,
  resolveThroughWrappers,
  splitShellTokens,
} from "../../hooks/lib/normalize_command.ts";
import { CodexTurns } from "./codex_turns.ts";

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
        output: typeof item.aggregated_output === "string" ? item.aggregated_output : "",
      },
    });
  }
  return found.map(({ turn, command }) => {
    const model = turns.modelOf(turns.named(turn));
    return typeof model === "string" ? { ...command, model } : command;
  });
}

interface Program {
  argv: string[];
  folder: string | null;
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
    return argv.length ? [{ argv, folder: part.cwd }] : [];
  });
}

const named = (argv: readonly string[], file: string): boolean =>
  [argv[0], ...(/(?:^|\/)(?:ba)?sh$/.test(argv[0]) ? [argv[1]] : [])]
    .some((word) => word === file || word?.endsWith("/" + file));

const DRAFT_HELPER = "create-draft-pr.sh";
/** Modes of the draft helper that push nothing. */
const NO_PUSH = new Set([
  "--check-author",
  "--list-roster",
  "--author-label",
  "--dry-run",
  "--help",
  // This mode needs the commit published already.
  "--director-handoff",
]);

/** The task that `deno task` runs, with the arguments that follow it. */
function denoTask(argv: readonly string[]): { task: string; rest: string[]; cwd?: string } | null {
  if (!named(argv, "deno") || argv[1] !== "task") return null;
  let cwd: string | undefined;
  for (let i = 2; i < argv.length; i++) {
    const word = argv[i];
    if (["--config", "-c", "--cwd"].includes(word)) {
      if (word === "--cwd") cwd = argv[i + 1];
      i++;
    } else if (!word.startsWith("-")) return { task: word, rest: argv.slice(i + 1), cwd };
    else if (word.startsWith("--cwd=")) cwd = word.slice("--cwd=".length);
  }
  return null;
}

/** Where this program pushes from: a folder, null when that is unknown, undefined for no push. */
function pushFolder({ argv, folder }: Program, home: string): string | null | undefined {
  const at = (path: string | undefined, from = folder): string | null =>
    path === undefined
      ? from
      : from !== null && /^\$(?:PWD|\{PWD\})(?=\/|$)/.test(path)
      ? resolveCommandPath(path.replace(/^\$(?:PWD|\{PWD\})/, () => from), from, home)
      : resolveCommandPath(path, from, home);
  if (named(argv, "git")) {
    let from = folder, i = 1;
    for (; argv[i]?.startsWith("-"); i++) {
      if (argv[i] === "-C") from = at(argv[++i], from);
      else if (argv[i] === "-c") i++;
      else if (/^--(?:git-dir|work-tree)/.test(argv[i])) {
        from = null;
        if (!argv[i].includes("=")) i++;
      }
    }
    if (argv[i] !== "push") return undefined;
    return argv.slice(i).some((word) => /^(?:-n|-d|--dry-run|--delete)$/.test(word))
      ? undefined
      : from;
  }
  if (named(argv, DRAFT_HELPER)) {
    return argv.some((word) => NO_PUSH.has(word)) ? undefined : folder;
  }
  const task = denoTask(argv);
  if (task?.task !== "push") return undefined;
  const option = task.rest.indexOf("--repo-dir");
  return at(option < 0 ? task.cwd : task.rest[option + 1]);
}

/** Whether this command asks Director to take a draft over. */
function releases(command: SessionCommand, home: string): boolean {
  return programs(command.text, command.folder, home).some(({ argv }) => {
    const task = denoTask(argv);
    return (task?.task === "director" && task.rest[0] === "release-draft") ||
      (named(argv, DRAFT_HELPER) && argv.includes("--director-handoff"));
  });
}

/**
 * The one command that pushed the commit. `pushedAt` is Git's own time for that push, in whole
 * seconds. Commands that push something else, or push from another checkout, cannot have made it.
 */
export function pushedBy(
  commands: readonly SessionCommand[],
  pushedAt: number,
  checkout: string,
  home: string,
): SessionCommand {
  const seconds = (ms: number) => Math.floor(ms / 1000);
  const during = commands.filter(({ start, end }) =>
    seconds(start) <= pushedAt && (end === undefined || pushedAt <= seconds(end))
  ).flatMap((command) => {
    const folders = programs(command.text, command.folder, home)
      .map((program) => pushFolder(program, home)).filter((folder) => folder !== undefined);
    return folders.length ? [{ command, folders }] : [];
  });
  const inside = (folder: string | null) =>
    folder === checkout || folder?.startsWith(checkout + "/") === true;
  const possible = during.filter(({ folders }) =>
    folders.some((folder) => folder === null || inside(folder))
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
  const [{ command, folders }] = possible;
  if (!folders.some(inside)) {
    throw new DraftHold("the record does not show which folder the push ran from");
  }
  if (command.end === undefined) throw new DraftHold("the command that pushed is still running");
  if (!command.succeeded) {
    throw new DraftHold("the command that pushed this commit did not succeed");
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
