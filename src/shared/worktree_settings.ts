/**
 * src/shared/worktree_settings.ts — web-jam-tools#2039
 *
 * Prepares a worktree's local test settings (`.env`, and `.env.test` for named-branch setup) from the
 * repository's main development clone, so a branch's local tests run against the settings Josh's
 * main clone uses. Every workflow that selects a worktree calls this before running local tests.
 *
 * Design: ~/Dropbox/web-jam-llms/AI_Misbehaves/draft-pr-design.md, "Local test settings in agent
 * worktrees" and "When local tests can run".
 *
 * - The main clone and the worktree must be distinct registered checkouts of one repository.
 * - Each file must be untracked (no index entry) and ignored in both checkouts.
 * - The source must be a regular local file; the destination must be absent or a regular file.
 *   Symbolic links and other file types refuse the copy.
 * - The copy is written with mode 600 to a temporary file under a `.git` folder inside a private
 *   folder beside the destination, after Git confirms that path is outside ordinary staging, then
 *   renamed over the destination, so a failure leaves any earlier copy as it was.
 * - Status lines name the file, the outcome and the reason, never a value from the file.
 */
import * as path from "@std/path";

/** What happened to one settings file. */
export type SettingsOutcome = "copied" | "absent" | "stale" | "refused";

export interface SettingsResult {
  file: string;
  outcome: SettingsOutcome;
  /** Why the file was not copied (stale or refused); never holds a value from the file. */
  reason?: string;
}

export interface SettingsReport {
  results: SettingsResult[];
  /** True only when every file was copied or is absent from both checkouts. */
  testsCanRun: boolean;
}

export interface GitResult {
  code: number;
  stdout: string;
}

/** Runs `git` in `cwd` with `args`; replaceable in tests. */
export type GitRunner = (cwd: string, args: string[]) => Promise<GitResult>;

export interface PrepareOptions {
  mainClone: string;
  worktree: string;
  /** Root filenames to prepare; defaults to `.env`. */
  files?: string[];
  git?: GitRunner;
}

export const DEFAULT_SETTINGS_FILES = [".env"];

const decoder = new TextDecoder();

export const runGit: GitRunner = async (cwd, args) => {
  try {
    const output = await new Deno.Command("git", {
      args: ["-C", cwd, ...args],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    return { code: output.code, stdout: decoder.decode(output.stdout) };
  } catch {
    return { code: -1, stdout: "" };
  }
};

/** One status line for a result, as printed on standard error. */
export function statusLine(result: SettingsResult): string {
  switch (result.outcome) {
    case "copied":
      return `local settings ${result.file}: copied from the main clone (mode 600)`;
    case "absent":
      return `local settings ${result.file}: absent from both the main clone and the worktree`;
    case "stale":
      return `local settings ${result.file}: stale copy — ${result.reason}; local tests are withheld`;
    case "refused":
      return `local settings ${result.file}: not copied — ${result.reason}; local tests are withheld`;
  }
}

type Kind = "absent" | "file" | "link" | "other" | "unreadable";

async function kindOf(filename: string): Promise<{ kind: Kind; info?: Deno.FileInfo }> {
  try {
    const info = await Deno.lstat(filename);
    if (info.isSymlink) return { kind: "link", info };
    if (info.isFile) return { kind: "file", info };
    return { kind: "other", info };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { kind: "absent" };
    return { kind: "unreadable" };
  }
}

interface Checkout {
  toplevel: string;
  commonDir: string;
}

async function readCheckout(dir: string, git: GitRunner): Promise<Checkout | null> {
  const result = await git(dir, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
  ]);
  if (result.code !== 0) return null;
  const [toplevel, commonDir] = result.stdout.split("\n");
  if (!toplevel || !commonDir) return null;
  let given: string;
  try {
    given = await Deno.realPath(dir);
  } catch {
    return null;
  }
  // The directory named must be the checkout's root, not a folder inside it.
  if (given !== toplevel) return null;
  return { toplevel, commonDir };
}

/**
 * Confirms the main clone and the worktree are distinct registered checkouts of one repository, or
 * returns the reason they are not.
 */
async function checkCheckouts(
  mainClone: string,
  worktree: string,
  git: GitRunner,
): Promise<string | null> {
  const main = await readCheckout(mainClone, git);
  if (!main) return "Git could not confirm the main clone is the root of a checkout";
  const dest = await readCheckout(worktree, git);
  if (!dest) return "Git could not confirm the worktree is the root of a checkout";
  if (main.toplevel === dest.toplevel) return "the main clone and the worktree are the same folder";
  if (main.commonDir !== dest.commonDir) {
    return "the main clone and the worktree are not checkouts of the same repository";
  }
  const listing = await git(mainClone, ["worktree", "list", "--porcelain", "-z"]);
  if (listing.code !== 0) return "Git could not list the repository's registered checkouts";
  const registered = new Set(
    listing.stdout.split("\0").filter((field) => field.startsWith("worktree ")).map((field) =>
      field.slice("worktree ".length)
    ),
  );
  if (!registered.has(main.toplevel) || !registered.has(dest.toplevel)) {
    return "the main clone and the worktree are not both registered checkouts of the repository";
  }
  return null;
}

/** Confirms `file` has no index entry and is ignored in `dir`, or returns the reason it is not. */
async function checkIgnoredAndUntracked(
  dir: string,
  where: string,
  file: string,
  git: GitRunner,
): Promise<string | null> {
  const index = await git(dir, ["ls-files", "-z", "--cached", "--", file]);
  if (index.code !== 0) return `Git could not read the index of the ${where}`;
  if (index.stdout !== "") return `${file} has an index entry in the ${where}`;
  const ignored = await git(dir, ["check-ignore", "-q", "--", file]);
  if (ignored.code === 1) return `${file} is not ignored by Git in the ${where}`;
  if (ignored.code !== 0) return `Git could not confirm ${file} is ignored in the ${where}`;
  return null;
}

/**
 * Writes `bytes` to `<worktree>/<file>` through a mode-600 temporary copy, then renames it over the
 * destination. The temporary copy is `<file>.tmp-<id>/.git/<file>`, inside a fresh mode-700 folder
 * beside the destination. Git never lists, stages or adds a path with a `.git` component, whatever
 * the ignore rules say, so an ignore rule anchored to the root still works. Git must confirm the
 * empty temporary file is outside ordinary staging before any settings bytes are written. The
 * rename stays on one filesystem, so it is atomic. Returns null on success, or the reason the copy
 * was not written.
 */
async function writePrivately(
  worktree: string,
  file: string,
  bytes: Uint8Array,
  git: GitRunner,
): Promise<string | null> {
  const unwritten = "the copy could not be written with mode 600; any earlier copy is unchanged";
  const folderName = `${file}.tmp-${crypto.randomUUID()}`;
  const folder = path.join(worktree, folderName);
  const hidden = path.join(folder, ".git");
  const temporary = path.join(hidden, file);
  try {
    await Deno.mkdir(folder, { mode: 0o700 });
  } catch {
    return unwritten;
  }
  try {
    await Deno.chmod(folder, 0o700);
    await Deno.mkdir(hidden, { mode: 0o700 });
    await Deno.chmod(hidden, 0o700);
    const handle = await Deno.open(temporary, { createNew: true, write: true, mode: 0o600 });
    try {
      await Deno.chmod(temporary, 0o600);
      // No --exclude-standard: the temporary file must be invisible to Git without any ignore rule.
      const listed = await git(worktree, ["ls-files", "-z", "--others", "--", folderName]);
      if (listed.code !== 0 || listed.stdout !== "") {
        return `Git could not confirm the temporary copy of ${file} is outside ordinary staging; any earlier copy is unchanged`;
      }
      let written = 0;
      while (written < bytes.length) written += await handle.write(bytes.subarray(written));
      await handle.sync();
      const info = await handle.stat();
      if (info.mode === null || (info.mode & 0o777) !== 0o600) return unwritten;
    } finally {
      handle.close();
    }
    await Deno.rename(temporary, path.join(worktree, file));
    return null;
  } catch {
    return unwritten;
  } finally {
    await Deno.remove(folder, { recursive: true }).catch(() => {});
  }
}

/** Reads a regular file, confirming it is still the file `expected` describes. */
async function readSameFile(
  filename: string,
  expected: Deno.FileInfo,
): Promise<Uint8Array | null> {
  try {
    const handle = await Deno.open(filename, { read: true });
    try {
      const info = await handle.stat();
      if (!info.isFile || info.ino !== expected.ino || info.dev !== expected.dev) return null;
      const chunks: Uint8Array[] = [];
      const buffer = new Uint8Array(64 * 1024);
      for (;;) {
        const read = await handle.read(buffer);
        if (read === null) break;
        chunks.push(buffer.slice(0, read));
      }
      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return bytes;
    } finally {
      handle.close();
    }
  } catch {
    return null;
  }
}

async function prepareFile(
  mainClone: string,
  worktree: string,
  file: string,
  git: GitRunner,
): Promise<SettingsResult> {
  const refused = (reason: string): SettingsResult => ({ file, outcome: "refused", reason });
  const source = await kindOf(path.join(mainClone, file));
  const destinationPath = path.join(worktree, file);
  const destination = await kindOf(destinationPath);

  if (source.kind === "unreadable") return refused(`the main clone's ${file} could not be read`);
  if (source.kind === "absent") {
    if (destination.kind === "absent") return { file, outcome: "absent" };
    return {
      file,
      outcome: "stale",
      reason: `the main clone has no ${file} but the worktree still has one`,
    };
  }
  if (source.kind === "link") return refused(`the main clone's ${file} is a symbolic link`);
  if (source.kind === "other") return refused(`the main clone's ${file} is not a regular file`);
  if (destination.kind === "unreadable") {
    return refused(`the worktree's ${file} could not be inspected`);
  }
  if (destination.kind === "link") return refused(`the worktree's ${file} is a symbolic link`);
  if (destination.kind === "other") return refused(`the worktree's ${file} is not a regular file`);

  for (const [dir, where] of [[mainClone, "main clone"], [worktree, "worktree"]] as const) {
    const problem = await checkIgnoredAndUntracked(dir, where, file, git);
    if (problem) return refused(problem);
  }

  const bytes = await readSameFile(path.join(mainClone, file), source.info as Deno.FileInfo);
  if (!bytes) return refused(`the main clone's ${file} could not be read`);
  const unwritten = await writePrivately(worktree, file, bytes, git);
  if (unwritten) return refused(unwritten);
  return { file, outcome: "copied" };
}

/**
 * True for a plain root filename such as `.env`: letters, digits, `.`, `_` and `-` only, so it can
 * hold no path part and Git reads it as a literal name, never a pattern or pathspec magic.
 */
function isRootFilename(file: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(file) && file !== "." && file !== "..";
}

/**
 * Prepares each settings file in `worktree` from `mainClone`. Never throws for a settings problem:
 * each file's result says what happened, and `testsCanRun` says whether local tests may run.
 */
export async function prepareWorktreeSettings(options: PrepareOptions): Promise<SettingsReport> {
  const git = options.git ?? runGit;
  const files = options.files?.length ? options.files : DEFAULT_SETTINGS_FILES;
  const bad = files.find((file) => !isRootFilename(file));
  if (bad !== undefined) throw new Error("settings filenames must be plain root filenames");

  const checkoutProblem = await checkCheckouts(options.mainClone, options.worktree, git);
  const results: SettingsResult[] = [];
  for (const file of files) {
    results.push(
      checkoutProblem
        ? { file, outcome: "refused", reason: checkoutProblem }
        : await prepareFile(options.mainClone, options.worktree, file, git),
    );
  }
  return {
    results,
    testsCanRun: results.every((result) =>
      result.outcome === "copied" || result.outcome === "absent"
    ),
  };
}
