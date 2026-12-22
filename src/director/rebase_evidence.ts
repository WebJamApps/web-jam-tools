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
  if (from === to) return [];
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
async function verifyBump(
  git: ReadGit,
  expected: string,
  actual: string,
  base: string,
  manifestsOnly = false,
) {
  const files = (await git(
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--name-only",
    "--no-renames",
    expected,
    actual,
    ...(manifestsOnly ? ["--", "package.json", "package-lock.json"] : []),
  )).split("\n");
  if (
    !files.includes("package.json") ||
    files.some((f) => f !== "package.json" && f !== "package-lock.json")
  ) {
    throw new Error("Unrelated changes in version adjustment");
  }
  if (
    !files.includes("package-lock.json") && await git("ls-tree", actual, "--", "package-lock.json")
  ) {
    throw new Error("Missing matching lockfile version adjustment");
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

export class ReplayConflict extends Error {}

/** Identify each original line in the target. Repeated lines are safe only
 * when the edited region has the same boundaries in both alignments. */
function preservedEdit(before: string[], after: string[], target: string[], actual: string[]) {
  let start = 0, suffix = 0;
  while (start < before.length && before[start] === after[start]) start++;
  while (
    suffix < Math.min(before.length, after.length) - start &&
    before.at(-1 - suffix) === after.at(-1 - suffix)
  ) suffix++;
  const end = before.length - suffix;
  if (start === end) return false;
  let left = 0, right = target.length - 1;
  for (let i = 0; i < start; i++) {
    left = target.indexOf(before[i], left);
    if (left < 0) return false;
    left++;
  }
  for (let i = before.length - 1; i >= end; i--) {
    if (right < 0) return false;
    right = target.lastIndexOf(before[i], right);
    if (right < 0) return false;
    right--;
  }
  const first = target.indexOf(before[start], left);
  if (
    first < 0 || right < first ||
    target.lastIndexOf(before[end - 1], right) !== first + end - start - 1 ||
    !before.slice(start, end).every((line, i) => target[first + i] === line)
  ) return false;
  const expected = target.slice(0, first).concat(
    after.slice(start, after.length - suffix),
    target.slice(first + end - start),
  );
  return expected.length === actual.length && expected.every((line, i) => line === actual[i]);
}

async function verifyConflict(
  git: ReadGit,
  old: Change,
  next: Change,
  base: string,
  canAdjust: boolean,
) {
  const changes = async (change: Change) =>
    (await git(
      "diff-tree",
      "--no-commit-id",
      "--no-renames",
      "--no-abbrev",
      "-r",
      "--raw",
      change.parent,
      change.id,
    )).split("\n");
  const source = await changes(old), replay = await changes(next);
  if (source.length !== replay.length) throw new Error("Unverified rebase conflict");
  let adjust = false;
  const lines = async (id: string) => {
    const text = await git("cat-file", "blob", id);
    if (!text.endsWith("\n") || /[\0\uFFFD]/u.test(text)) {
      throw new Error("Unverified conflict text");
    }
    return text.slice(0, -1).split("\n");
  };
  const edit = /^:100644 100644 ([a-f0-9]{40}) ([a-f0-9]{40}) M\t([\w./-]+)$/;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === replay[i]) continue;
    const a = edit.exec(source[i]), b = edit.exec(replay[i]);
    if (!a || !b || a[3] !== b[3]) throw new Error("Unverified rebase conflict");
    if (canAdjust && (a[3] === "package.json" || a[3] === "package-lock.json")) {
      adjust = true;
      continue;
    }
    if (
      !preservedEdit(await lines(a[1]), await lines(a[2]), await lines(b[1]), await lines(b[2]))
    ) {
      throw new Error("Unverified rebase conflict");
    }
  }
  if (adjust) {
    // Both manifest changes must be version-only. Other paths were checked above.
    await verifyBump(git, old.parent, old.id, old.parent, true);
    await verifyBump(git, next.parent, next.id, base, true);
  }
  return adjust;
}

type Change = { parent: string; id: string };
async function replayTree(git: ReadGit, old: Change, parent: string) {
  return oid(
    await git(
      "merge-tree",
      "--write-tree",
      "--no-messages",
      "--merge-base=" + old.parent,
      parent,
      old.id,
    ),
  );
}

async function attribution(git: ReadGit, id: string) {
  return await git("show", "-s", "--format=%an%x00%ae%x00%B%x00", id);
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
  let index = 0, adjusted = false;
  for (const old of original) {
    const next = replayed[index];
    const parent = next?.parent ?? local;
    let tree: string;
    try {
      tree = await replayTree(git, old, parent);
    } catch (e) {
      if (!(e instanceof ReplayConflict) || !next) throw e;
      const bumped = await verifyConflict(git, old, next, base, node && !adjusted);
      adjusted ||= bumped;
      tree = oid(await git("rev-parse", next.id + "^{tree}"));
    }
    const unchanged = tree === oid(await git("rev-parse", parent + "^{tree}"));
    const matches = next && await attribution(git, old.id) === await attribution(git, next.id);
    if (unchanged && (!matches || tree !== oid(await git("rev-parse", next.id + "^{tree}")))) {
      continue;
    }
    if (!next) throw new Error("Missing or extra commits in rebase");
    if (!matches) throw new Error("Replayed commit attribution or message changed");
    index++;
    const actual = oid(await git("rev-parse", next.id + "^{tree}"));
    if (actual === tree) continue;
    if (!node || adjusted) throw new Error("Replayed commit differs from the original changes");
    await verifyBump(git, tree, actual, base);
    adjusted = true;
  }
  if (index !== replayed.length) {
    if (!node || adjusted || index + 1 !== replayed.length) {
      throw new Error("Missing or extra commits in rebase");
    }
    await verifyBump(git, replayed[index].parent, local, base);
  }
  if (node && versionState(await manifest(git, base), await manifest(git, local)) !== "current") {
    throw new Error("Rebased package version is not current");
  }
}
