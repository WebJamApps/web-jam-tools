/**
 * When signed work was done, as the file system and Git recorded it (web-jam-tools#2475).
 *
 * A command's text cannot show everything it did. A file keeps the time it last changed, and a
 * checkout keeps the time of each commit, so the turn that was running then is the one that did it.
 */
import { basename, dirname, join, resolve } from "@std/path";

/** The first and last millisecond at which something can have happened. */
export interface Moment {
  from: number;
  to: number;
}

/** A file's time comes from the kernel's last clock tick, so the change can be this much later. */
const TICK_MS = 11;

const isMissing = (error: unknown): boolean =>
  error instanceof Deno.errors.NotFound || error instanceof Deno.errors.NotADirectory;

/** Where a program that opens `path` really gets to: every link is followed, before any `..`. */
export function physicalPath(from: string, path: string): string {
  const real = (at: string): string => {
    try {
      return Deno.realPathSync(at);
    } catch { // Nothing is there now, so only its name is left to go by.
      return at === dirname(at) ? at : join(real(dirname(at)), basename(at));
    }
  };
  return real(
    path.split("/").reduce(
      (at, name) => name === ".." ? dirname(real(at)) : join(at, name),
      path.startsWith("/") ? "/" : from,
    ),
  );
}

/**
 * The checkout holding `path`, or undefined when none is on disk. For the signed work itself,
 * `strict` refuses to guess about a folder that cannot be looked into.
 */
function checkoutOf(path: string, strict = false): string | undefined {
  for (let dir = physicalPath("/", path);; dir = dirname(dir)) {
    try {
      Deno.statSync(join(dir, ".git"));
      return dir;
    } catch (error) {
      if (strict && !isMissing(error)) throw error;
    }
    if (dir === dirname(dir)) return undefined;
  }
}

/** Compare whole checkouts, so neither a sibling nor a worktree nested inside one counts. */
export function inCheckout(path: string, dir: string): boolean {
  const [own, signed] = [checkoutOf(path), checkoutOf(dir)];
  return own && signed
    ? own === signed
    : `${physicalPath("/", path)}/`.startsWith(`${physicalPath("/", dir)}/`);
}

/** What a signed file holds now, and when it changed. */
export interface FileState {
  text: string;
  /** When the file last changed, by its own account. */
  written: Moment;
  /**
   * When the file itself was touched after that. A copy or a command can give a file an older time
   * than its own, and only this second time shows that.
   */
  touched?: Moment;
}

/** The state of a file, or undefined when there is no such file. One that cannot be read throws. */
export function fileState(path: string): FileState | undefined {
  let info: Deno.FileInfo, text: string;
  try {
    info = Deno.statSync(path);
    text = Deno.readTextFileSync(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  const written = info.mtime?.getTime() ?? 0, touched = info.ctime?.getTime() ?? 0;
  return {
    text,
    written: { from: written, to: written + TICK_MS },
    // Deno gives this time in whole seconds, so within the same second it says nothing new.
    ...(touched <= written ? {} : { touched: { from: touched, to: touched + 999 } }),
  };
}

/** Whether a repository without a log of its HEAD holds a branch, and so commits nobody logged. */
function hasBranch(git: string): boolean {
  let shared = git;
  try {
    shared = resolve(git, Deno.readTextFileSync(join(git, "commondir")).trim());
  } catch (error) {
    if (!isMissing(error)) throw error; // Only a worktree shares another repository's branches.
  }
  try {
    if (![...Deno.readDirSync(join(shared, "refs", "heads"))].length) {
      Deno.statSync(join(shared, "packed-refs"));
    }
    return true;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return false;
  }
}

/**
 * When each commit in the checkout holding `dir` was made there, from Git's log of its HEAD. Git
 * takes that time from the clock unless a command sets `GIT_COMMITTER_DATE`.
 */
export function commitTimes(dir: string): Moment[] {
  const top = checkoutOf(dir, true);
  if (!top) return [];
  let git = join(top, ".git"), log: string;
  if (!Deno.statSync(git).isDirectory) {
    // A worktree's `.git` is a file that names its folder in the main clone.
    git = resolve(top, Deno.readTextFileSync(git).replace(/^gitdir:\s*/, "").trim());
  }
  try {
    log = Deno.readTextFileSync(join(git, "logs", "HEAD"));
  } catch (error) {
    if (!isMissing(error)) throw error;
    if (!hasBranch(git)) return [];
    throw new Error(`${top} keeps no log of when its commits were made`);
  }
  return [...log.matchAll(/^[^\t\n]*> (\d+) [+-]\d{4}\tcommit\b/gm)].map(([, seconds]) => {
    const from = Number(seconds) * 1000;
    return { from, to: from + 999 };
  });
}
