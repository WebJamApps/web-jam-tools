/**
 * Works out which file a command's relative path names, from the folder that the command runs in.
 *
 * Two folders can each hold a `demo.sh`, so the name alone never says which one ran. A folder is an
 * absolute path when the transcript gives one, or a path relative to where the session started, which
 * is "". It is undefined when the text leaves any doubt, and nothing may then count as an approval.
 *
 * Used by detect_missing_gate1_choices.ts.
 */

import { join, normalize } from "node:path";

export type Folder = string | undefined;

export interface NamedFile {
  /** The shortest path, from the same start as the folder. An uncertain one is a pattern. */
  path: string;
  certain: boolean;
}

/** The parts of a path that the shell, `find` or `xargs` replaces. */
export const REPLACED = /\$\([^)]*\)|\$\{[^}]*\}|\$\w+|\$.|`[^`]*`|\{[^}]*\}|\[[^\]]*\]|[*?]/;

/** Words that can change the folder of the commands after them. A sourced file can do it too. */
const MOVES = /\b(?:cd|pushd|popd|chdir|source)\b|(?:^|[;&|(){\n"'`])\s*\.\s/;
/** A program that is given a folder of its own, wherever the text says so. */
const GIVEN_FOLDER = /\bchdir\b|\bcwd\s*=/;
/** What ends a list of commands joined by `&&`. Past it, an earlier `cd` may have failed. */
const LIST_END = /[;\n(){}"'`]|\|\||(?<![&<>])&(?![&>])/g;
const CHANGES_TO = /^\s*cd\s+(?![-~])([^\s<>|]+)\s*$/;

/** Whether the commands in `text` can leave the shell in another folder. */
export const moves = (text: string): boolean => MOVES.test(text);

/** The file that `path` names from `folder`. */
export function fileIn(folder: Folder, path: string): NamedFile {
  // A variable, `~` or `{}` at the start can hold a whole path.
  if (/^[/~$`{]/.test(path)) return { path: normalize(path), certain: true };
  if (folder !== undefined) return { path: normalize(join(folder, path)), certain: true };
  return { path: `*${normalize(path).split("/").pop()}`, certain: false };
}

/** The folder of the command at `at` in `text`, when the commands before it start from `from`. */
export function folderAt(text: string, at: number, from: Folder): Folder {
  if (GIVEN_FOLDER.test(text)) return undefined;
  // Sourcing a file can only move the commands after it.
  const before = text.slice(0, at).replace(/(?:(?<![^\s;&|(){"'`])(?:source|\.)\s+)?["'`]?$/, "");
  if (!moves(before)) return from;
  const list = before.replace(/\\\n/g, " ").replace(/&&\s+/g, "&& ")
    .replace(/(\bcd\s+)(["'])([^\s"'`$]+)\2/g, "$1$3");
  const end = [...list.matchAll(LIST_END)].at(-1);
  const start = end ? end.index + end[0].length : 0;
  const steps = list.slice(start).split("&&");
  if (moves(list.slice(0, start)) || moves(steps.pop()!)) return undefined;
  let folder = from;
  for (const step of steps) {
    const to = CHANGES_TO.exec(step)?.[1];
    if (to && !REPLACED.test(to)) {
      folder = folder === undefined ? undefined : fileIn(folder, to).path;
    } else if (moves(step)) return undefined;
  }
  return folder;
}

/** Commands that can run out of the order they are written in, more than once or not at all. */
const ANY_ORDER =
  /\b(?:for|while|until|select|if|case|function|trap|coproc|Promise|setTimeout)\b|\w\s*\(\)\s*\{|=>|(?<!\bawait\s+)\btools\.\w+\(/;
/** A quoted argument. What it holds separates no commands. */
const QUOTED = /(?<=[\s=])(["'])(?:(?!\1)[^\n])*\1(?=[\s;|&)]|$)/g;
const BACKGROUND = /(?<![&<>])&(?![&>])/;

/** Commands that can end a script, or a loop, before the commands after them. */
const STOPS =
  /\b(?:exit|return|break|continue|throw|kill)\b|\bexec[ \t]+\S|\bset\s+(?:-\w*e|-o\s+errexit)/;

/**
 * When a file is written: surely `before` a command starts, `perhaps` before it or not at all, only
 * `after` it ended, or at `anytime`, where the text leaves the order open.
 */
export type WriteOrder = "before" | "perhaps" | "after" | "anytime";

/** Whether `text` can run its commands in another order than it gives them. */
export const anyOrder = (text: string): boolean => ANY_ORDER.test(text) || BACKGROUND.test(text);

/**
 * Whether `path` lies inside every folder that `list` enters, so that it is missing when one of them
 * is. `cd a && cd ..` and `../b.sh` both lead to files that are there without the folder.
 */
function insideEach(list: string, path: string): boolean {
  const up = /(?:^|\/)\.\.(?:\/|$)/;
  if (/^[/~$`{]/.test(path) || up.test(path)) return false;
  return [...list.matchAll(/\bcd\s+([^\s;&|]+)/g)].every(([, folder], index) =>
    // The first folder can start from anywhere. Its `..` are there if they come before any name.
    !up.test(index ? folder : folder.replace(/^(?:\.\.?(?:\/|$))+/, "")) &&
    (!index || !/^[/~$`{-]/.test(folder))
  );
}

/** When `text` writes `path` at `write`, next to its command at `run` or to its own end. */
export function writeOrder(text: string, write: number, path: string, run?: number): WriteOrder {
  const plain = (from: number, to?: number) =>
    text.slice(from, to).replace(QUOTED, "").replace(/(&&|\|)\s*\n|\\\n/g, "$1 ");
  // By the end of the text, only what surrounds the write or comes before it can still matter.
  if (
    !(write >= 0) || Number.isNaN(run) ||
    ANY_ORDER.test(run === undefined ? plain(0, write) : text)
  ) return "anytime";
  const between = run === undefined
    ? plain(write)
    : plain(Math.min(write, run), Math.max(write, run));
  if (BACKGROUND.test(between)) return "anytime";
  // The commands of one pipeline run together.
  if (run !== undefined && !/[;\n]|&&|\|\|/.test(between)) return "anytime";
  if (run !== undefined && run < write) return "after";
  const before = plain(0, write);
  let list = before.split(/[;\n]/).pop()!;
  // If a folder is not there to enter, neither is a file inside it.
  if (run === undefined && insideEach(list, path)) {
    list = list.replace(/\bcd\s+[^\s;&|]+\s*&&\s*/g, "");
  }
  let open = before;
  for (let inner = ""; inner !== open;) {
    inner = open;
    open = inner.replace(/[({][^(){}]*[)}]/g, "");
  }
  // `a && write; run` runs even when `a` failed and nothing was written. So does `a && { write; }`.
  const skipped = run === undefined
    ? /&&|\|\|/.test(list)
    : /\|\|/.test(list + between) || (list.includes("&&") && /[;\n]/.test(between));
  return skipped || /(?:&&|\|\|)[^;\n]*[({]/.test(open) || (run === undefined && STOPS.test(before))
    ? "perhaps"
    : "before";
}

/** Options copied into a call, which can name a folder that the call itself does not show. */
const COPIED = /[{,]\s*\.\.\.\s*[\w$({[]|\bObject\.assign\(/;

/**
 * The folder that a tool call names for its commands, or `from` when it names none. A Codex script
 * can also copy it from other options.
 */
export function callFolder(input: string, from: Folder, script = false): Folder {
  // Text typed into a running session reaches a shell that can be anywhere.
  if (/\bwrite_stdin\b/.test(input)) return undefined;
  // Only a string that is the whole value names the folder. `"/a" + "/b"` has another one.
  const named = [
    ...input.matchAll(
      /\b(?:workdir|cwd)\b["'`\]]*\s*(?:(?::|=(?![=>]))\s*(?:(["'`])((?:(?!\1)[^\\\n])+)\1(?=\s*[,}]))?|[,}])/g,
    ),
  ].map((match) => match[2]);
  if (script && COPIED.test(input)) return undefined;
  if (!named.length) return from;
  const commands = input.match(/\bcmd\b["']?\s*[:,}]/g)?.length ?? 0;
  const [folder] = named;
  return !folder || REPLACED.test(folder) || named.some((one) => one !== folder) ||
      commands > named.length
    ? undefined
    : folder.startsWith("/")
    ? normalize(folder)
    : from === undefined
    ? undefined
    : fileIn(from, folder).path;
}

/** Matches every path that `path` could stand for. A relative one can be in any absolute folder. */
function pathPattern(path: string): RegExp {
  const source = (text: string) =>
    text.split(REPLACED).map((part) => part.replace(/[.+^$(){}|[\]\\]/g, "\\$&")).join(".*");
  if (path.startsWith("/")) return new RegExp(`^${source(path)}$`, "s");
  // Above a start that has no name here, only the file's own name is sure.
  if (path.startsWith("../")) {
    return new RegExp(`^(?:.*/)?${source(path.split("/").pop()!)}$`, "s");
  }
  return new RegExp(`^(?:${source(path)}|/(?:.*/)?${source(path.replace(/^~\//, ""))})$`, "s");
}

/** Whether two paths from `fileIn` can name one file. */
export function mayBeSame(one: string, other: string): boolean {
  return one === other || pathPattern(one).test(other) || pathPattern(other).test(one);
}
