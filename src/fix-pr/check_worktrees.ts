/** Read-only preflight for an isolated fix. The subsequent unpushed-commit check is separate. */
import { isAbsolute, join, normalize } from "@std/path";

interface Checkout {
  path: string;
  ref: string | undefined;
  locked: boolean;
  prunable: boolean;
}

const quote = (path: string) => JSON.stringify(path);

function records(list: string): Checkout[] {
  if (!list.endsWith("\0\0")) throw new Error("Incomplete git worktree list");
  const seen = new Set<string>();
  return list.slice(0, -2).split("\0\0").map((block) => {
    const [location, head, identity, ...flags] = block.split("\0");
    const path = location.slice("worktree ".length);
    const ref = identity?.startsWith("branch refs/heads/") ? identity.slice(7) : undefined;
    if (
      !location.startsWith("worktree ") || !isAbsolute(path) || normalize(path) !== path ||
      seen.has(path) || !/^HEAD (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
      (identity !== "detached" && (!ref || ref === "refs/heads/"))
    ) {
      throw new Error("Invalid or ambiguous git worktree list record at " + quote(path));
    }
    seen.add(path);
    const names = flags.map((flag) => flag.split(" ", 1)[0]);
    if (
      names.some((key) => key !== "locked" && key !== "prunable") ||
      new Set(names).size !== names.length
    ) throw new Error("Invalid git worktree list attributes at " + quote(path));
    return { path, ref, locked: names.includes("locked"), prunable: names.includes("prunable") };
  });
}

function runGit(args: string[]): string {
  const result = new Deno.Command("git", {
    args: ["--no-optional-locks", ...args],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).outputSync();
  if (!result.success) throw new Error("Git exited " + result.code);
  return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
}

function inspect(path: string, lstat: typeof Deno.lstatSync): Deno.FileInfo | null {
  try {
    return lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw new Error("Cannot inspect " + quote(path), { cause: error });
  }
}

const identityArgs = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"];

export function checkWorktrees(
  target: { repoDir: string; branch: string; pr: number },
  report: (message: string) => void,
  options: { git?: typeof runGit; lstat?: typeof Deno.lstatSync; tempDir?: string } = {},
): void {
  const { repoDir, branch, pr } = target;
  const git = options.git ?? runGit;
  const lstat = options.lstat ?? Deno.lstatSync;
  const fixPath = join(options.tempDir ?? "/tmp", "fix-pr-" + pr);
  const fixRef = "refs/heads/fix-pr/" + pr;
  const headRef = "refs/heads/" + branch;
  if (headRef === fixRef) throw new Error("PR branch is the fix branch for " + quote(fixPath));
  try {
    git(["check-ref-format", headRef]);
  } catch (cause) {
    throw new Error("Invalid PR branch or git check-ref-format failed", { cause });
  }

  function read(path: string, ...args: string[]): string {
    try {
      return git(["-C", path, ...args]);
    } catch (cause) {
      throw new Error("git " + args[0] + " failed at " + quote(path), { cause });
    }
  }

  const trees = records(read(repoDir, "worktree", "list", "--porcelain", "-z"));
  const main = trees[0].path;
  if (main !== repoDir || !inspect(main, lstat)?.isDirectory) {
    throw new Error("Expected the main checkout at " + quote(repoDir));
  }
  // Compare whole outputs. Even the root itself can contain literal line breaks.
  const root = read(main, ...identityArgs);
  const common = root.slice(main.length + 1, -1);
  if (!root.startsWith(main + "\n") || !root.endsWith("\n") || !isAbsolute(common)) {
    throw new Error("Cannot verify repository identity at " + quote(main));
  }

  for (const tree of trees) {
    const { path, ref } = tree;
    const fix = path === fixPath || ref === fixRef;
    if (!fix && ref !== headRef) continue;
    if (tree.locked) throw new Error("Locked worktree " + quote(path));
    if (fix && (path !== fixPath || ref !== fixRef || path === main)) {
      throw new Error("Conflicting fix registration at " + quote(path));
    }

    const info = inspect(path, lstat);
    if (!info && tree.prunable && !fix && path !== main) {
      report(
        "Skipped " + quote(path) + " because Git marks it prunable and the folder is missing.",
      );
      continue;
    }
    if (!info?.isDirectory || tree.prunable) {
      throw new Error("Missing or invalid registered checkout at " + quote(path));
    }
    if (read(path, ...identityArgs) !== path + "\n" + common + "\n") {
      throw new Error("Wrong checkout root or common Git directory at " + quote(path));
    }
    if (
      read(
        path,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ) !== ""
    ) {
      throw new Error("Uncommitted changes in " + quote(path));
    }
  }
  if (!trees.some((tree) => tree.path === fixPath) && inspect(fixPath, lstat)) {
    throw new Error("Unregistered fix path " + quote(fixPath));
  }
}
