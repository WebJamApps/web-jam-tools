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

/** The checkout holding `path`, or undefined when none is on disk. */
function checkoutOf(path: string): string | undefined {
  for (let dir = physicalPath("/", path);; dir = dirname(dir)) {
    try {
      Deno.statSync(join(dir, ".git"));
      return dir;
    } catch { /* Not a checkout's top folder; try the folder above it. */ }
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

/**
 * When a file's text last changed and, if the file itself was touched after that, when. A copy or a
 * command can give a file an older time than its own, and only the second time shows that.
 */
export function fileChanges(path: string): { written?: Moment; touched?: Moment } {
  let info: Deno.FileInfo;
  try {
    info = Deno.statSync(path);
  } catch {
    return {}; // There is no such file, so nothing is known about its text.
  }
  const written = info.mtime?.getTime(), touched = info.ctime?.getTime();
  return {
    ...(written === undefined ? {} : { written: { from: written, to: written + TICK_MS } }),
    // Deno gives this time in whole seconds, so within the same second it says nothing new.
    ...(written === undefined || touched === undefined || touched <= written
      ? {}
      : { touched: { from: touched, to: touched + 999 } }),
  };
}

/**
 * When each commit in the checkout holding `dir` was made there, from Git's log of its HEAD. Git
 * takes that time from the clock unless a command sets `GIT_COMMITTER_DATE`.
 */
export function commitTimes(dir: string): Moment[] {
  const top = checkoutOf(dir);
  if (!top) return [];
  let log: string;
  try {
    let git = join(top, ".git");
    if (!Deno.statSync(git).isDirectory) {
      // A worktree's `.git` is a file that names its folder in the main clone.
      git = resolve(top, Deno.readTextFileSync(git).replace(/^gitdir:\s*/, "").trim());
    }
    log = Deno.readTextFileSync(join(git, "logs", "HEAD"));
  } catch {
    return []; // A checkout without a log has recorded no commit.
  }
  return [...log.matchAll(/^[^\t\n]*> (\d+) [+-]\d{4}\tcommit\b/gm)].map(([, seconds]) => {
    const from = Number(seconds) * 1000;
    return { from, to: from + 999 };
  });
}
