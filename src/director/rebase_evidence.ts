/** Prove a linear replay using Git trees, without checking out or moving any branch. */
import { isCommitSha } from "./branch_target.ts";
import { nodeVersionRequired, versionState } from "./queue_github.ts";

type ReadGit = (...args: string[]) => Promise<string>;
export interface RebaseRange {
  repository: string;
  remoteCommit: string;
  baseCommit: string;
  localCommit: string;
  reportedBase: string;
}

function oid(text: string): string {
  if (!isCommitSha(text)) throw new Error("Missing or ambiguous Git object");
  return text;
}

/** Reject merges, shallow boundaries and disconnected histories instead of flattening them. */
async function linear(git: ReadGit, from: string, to: string) {
  const lines = await git("rev-list", "--reverse", "--parents", from + ".." + to);
  let parent = from;
  const commits = [];
  for (const line of lines.split("\n")) {
    const parts = line.split(" ");
    if (parts.length !== 2 || parts[1] !== parent) throw new Error("Ambiguous rebase range");
    commits.push({ parent, id: oid(parts[0]) });
    parent = parts[0];
  }
  if (parent !== to) throw new Error("Incomplete commit range");
  return commits;
}

type Manifest = { version: string; packages?: Record<string, { version: string }> };

async function manifest(git: ReadGit, tree: string, file = "package.json"): Promise<Manifest> {
  const entry = await git("ls-tree", tree, "--", file);
  if (!entry.startsWith("100644 blob ")) throw new Error("Invalid version file mode");
  return JSON.parse(await git("show", tree + ":" + file));
}

/** Permit only a needed patch bump, including the matching root lockfile fields. */
async function verifyBump(git: ReadGit, expected: string, actual: string, base: string) {
  const files = (await git(
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--name-only",
    "--no-renames",
    expected,
    actual,
  )).split("\n");
  if (
    !files.includes("package.json") ||
    files.some((f) => f !== "package.json" && f !== "package-lock.json")
  ) {
    throw new Error("Unrelated changes in version adjustment");
  }
  const previous = await manifest(git, base);
  const before = await manifest(git, expected);
  if (versionState(previous, before) !== "needs-bump") {
    throw new Error("Unnecessary version adjustment");
  }
  const [major, minor, patch] = previous.version.split(".").map(Number);
  const next = [major, minor, patch + 1].join(".");
  for (const file of files) {
    const left = await manifest(git, expected, file), right = await manifest(git, actual, file);
    if (left.version !== before.version) throw new Error("Inconsistent version adjustment");
    left.version = next;
    if (file === "package-lock.json" && left.packages?.[""]) {
      if (left.packages[""].version !== before.version) throw new Error("Inconsistent lockfile");
      left.packages[""].version = next;
    }
    if (
      JSON.stringify(left) !== JSON.stringify(right) || versionState(previous, right) !== "current"
    ) {
      throw new Error("Unexpected version file edits");
    }
  }
}

/** Every original commit must survive as a separate, ordered replay on the captured tip. */
export async function verifyRebaseRange(range: RebaseRange, read: ReadGit) {
  const git: ReadGit = (...args) => read("--no-replace-objects", ...args);
  const base = oid(range.baseCommit),
    remote = oid(range.remoteCommit),
    local = oid(range.localCommit);
  await git("merge-base", "--is-ancestor", oid(range.reportedBase), base);
  const fork = oid(await git("merge-base", "--all", base, remote));
  if (fork === base || fork === remote) throw new Error("No divergent PR history to rebase");
  const original = await linear(git, fork, remote), replayed = await linear(git, base, local);
  const node = nodeVersionRequired(range.repository);
  if (replayed.length < original.length || replayed.length > original.length + Number(node)) {
    throw new Error("Missing or extra commits in rebase");
  }
  let adjusted = false;
  for (const [index, commit] of replayed.entries()) {
    const old = original[index];
    // Use the PR side for overlapping hunks only. Never accept an arbitrary replacement
    // of a conflicted file. Unresolved structural conflicts and novel edits stay held.
    const tree = old
      ? oid(
        await git(
          "merge-tree",
          "--write-tree",
          "--no-messages",
          "-Xtheirs",
          "--merge-base=" + old.parent,
          commit.parent,
          old.id,
        ),
      )
      : oid(await git("rev-parse", commit.parent + "^{tree}"));
    const actual = oid(await git("rev-parse", commit.id + "^{tree}"));
    if (actual === tree && old) continue;
    if (!node || adjusted) throw new Error("Replayed commit differs from the original changes");
    await verifyBump(git, tree, actual, base);
    adjusted = true;
  }
  if (node && versionState(await manifest(git, base), await manifest(git, local)) !== "current") {
    throw new Error("Rebased package version is not current");
  }
}
