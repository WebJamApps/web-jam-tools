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

function nextPatch(previous: Manifest) {
  const [major, minor, patch] = previous.version.split(".").map(Number);
  return [major, minor, patch + 1].join(".");
}

/** Change only the package version and the lockfile's copy of that root version. */
function setRootVersion(file: Manifest, path: string, version: string) {
  if (typeof file.version !== "string") throw new Error("Missing manifest version");
  if (path === "package-lock.json" && file.packages?.[""]) {
    if (file.packages[""].version !== file.version) throw new Error("Inconsistent lockfile");
    file.packages[""].version = version;
  }
  file.version = version;
  return file;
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
  const next = nextPatch(previous);
  for (const file of files) {
    const left = await manifest(git, expected, file), right = await manifest(git, actual, file);
    if (left.version !== before.version) throw new Error("Inconsistent version adjustment");
    setRootVersion(left, file, next);
    if (
      JSON.stringify(left) !== JSON.stringify(right) || versionState(previous, right) !== "current"
    ) {
      throw new Error("Unexpected version file edits");
    }
  }
}

export class ReplayConflict extends Error {
  constructor(message = "Conflicting replay", readonly output = "") {
    super(message);
  }
}

const sameLines = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((line, i) => line === b[i]);

/** Identify each original line in the target. Pure insertions accept both
 * sides in either order; modifications require exact boundary survival. */
function preservedEdit(before: string[], after: string[], target: string[], actual: string[]) {
  let start = 0, suffix = 0;
  while (start < before.length && before[start] === after[start]) start++;
  while (
    suffix < Math.min(before.length, after.length) - start &&
    before.at(-1 - suffix) === after.at(-1 - suffix)
  ) suffix++;
  const end = before.length - suffix;
  if (start === end) {
    const inserted = after.slice(start, after.length - suffix);
    if (inserted.length === 0) return false;
    let pEnd = 0;
    for (let i = 0; i < start; i++) {
      const idx = target.indexOf(before[i], pEnd);
      if (idx < 0) return false;
      pEnd = idx + 1;
    }
    let sStart = target.length - 1;
    for (let i = before.length - 1; i >= end; i--) {
      if (sStart < 0) return false;
      const idx = target.lastIndexOf(before[i], sStart);
      if (idx < 0) return false;
      sStart = idx - 1;
    }
    const gapEnd = sStart + 1;
    if (gapEnd < pEnd) return false;
    const prefix = target.slice(0, pEnd);
    const devAdded = target.slice(pEnd, gapEnd);
    const rest = target.slice(gapEnd);
    return sameLines(actual, prefix.concat(devAdded, inserted, rest)) ||
      sameLines(actual, prefix.concat(inserted, devAdded, rest));
  }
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
  return sameLines(expected, actual);
}

interface ConflictHunk {
  ours: string[];
  base: string[];
  theirs: string[];
}

interface ParsedConflictFile {
  segments: string[][];
  hunks: ConflictHunk[];
}

const HUNK_OPEN = /^<{7} /;
const HUNK_BASE = /^\|{7} /;
const HUNK_MID = /^={7}$/;
const HUNK_CLOSE = /^>{7} /;

function parseConflictLines(lines: string[]): ParsedConflictFile | null {
  const segments: string[][] = [];
  const hunks: ConflictHunk[] = [];
  let current: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (HUNK_BASE.test(line) || HUNK_MID.test(line) || HUNK_CLOSE.test(line)) return null;
    if (!HUNK_OPEN.test(line)) {
      current.push(line);
      i++;
      continue;
    }
    segments.push(current);
    current = [];
    i++;
    const ours: string[] = [];
    while (
      i < lines.length && !HUNK_BASE.test(lines[i]) && !HUNK_MID.test(lines[i]) &&
      !HUNK_CLOSE.test(lines[i]) && !HUNK_OPEN.test(lines[i])
    ) ours.push(lines[i++]);
    const base: string[] = [];
    if (i < lines.length && HUNK_BASE.test(lines[i])) {
      i++;
      while (
        i < lines.length && !HUNK_MID.test(lines[i]) && !HUNK_CLOSE.test(lines[i]) &&
        !HUNK_OPEN.test(lines[i]) && !HUNK_BASE.test(lines[i])
      ) base.push(lines[i++]);
    } else {
      return null;
    }
    if (i >= lines.length || !HUNK_MID.test(lines[i])) return null;
    i++;
    const theirs: string[] = [];
    while (
      i < lines.length && !HUNK_CLOSE.test(lines[i]) && !HUNK_OPEN.test(lines[i]) &&
      !HUNK_BASE.test(lines[i]) && !HUNK_MID.test(lines[i])
    ) theirs.push(lines[i++]);
    if (i >= lines.length || !HUNK_CLOSE.test(lines[i])) return null;
    i++;
    hunks.push({ ours, base, theirs });
  }
  segments.push(current);
  return hunks.length > 0 ? { segments, hunks } : null;
}

function matchesAt(haystack: string[], pos: number, needle: string[]): boolean {
  if (pos + needle.length > haystack.length) return false;
  for (let i = 0; i < needle.length; i++) {
    if (haystack[pos + i] !== needle[i]) return false;
  }
  return true;
}

function splitBlobLines(text: string): { lines: string[]; trailingNewline: boolean } {
  if (/[\0\uFFFD]/u.test(text)) throw new Error("Unverified conflict text");
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline ? text.slice(0, -1) : text;
  return { lines: body.length === 0 ? [] : body.split("\n"), trailingNewline };
}

function matchResolvedHunks(
  parsed: ParsedConflictFile,
  actual: string[],
  checkHunk: (hunk: ConflictHunk, resolution: string[]) => boolean,
): boolean {
  const { segments, hunks } = parsed;
  function step(segIdx: number, pos: number): boolean {
    const seg = segments[segIdx];
    if (!matchesAt(actual, pos, seg)) return false;
    const afterSeg = pos + seg.length;
    if (segIdx === hunks.length) return afterSeg === actual.length;
    const nextSeg = segments[segIdx + 1];
    const hunk = hunks[segIdx];
    if (segIdx === hunks.length - 1 && nextSeg.length === 0) {
      return checkHunk(hunk, actual.slice(afterSeg));
    }
    let search = afterSeg;
    while (search <= actual.length - nextSeg.length) {
      if (
        (nextSeg.length === 0 || matchesAt(actual, search, nextSeg)) &&
        checkHunk(hunk, actual.slice(afterSeg, search)) &&
        step(segIdx + 1, search)
      ) {
        return true;
      }
      search++;
    }
    return false;
  }
  return step(0, 0);
}

/** After root versions agree, keep every independent edit. A shared key whose
 * value both sides replaced differently has no provable resolution. */
function preservedValues(base: unknown, ours: unknown, theirs: unknown, actual: unknown): boolean {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (same(ours, theirs) || same(base, theirs)) return same(ours, actual);
  if (same(base, ours)) return same(theirs, actual);
  const object = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!object(base) || !object(ours) || !object(theirs) || !object(actual)) return false;
  const keys = new Set([base, ours, theirs, actual].flatMap(Object.keys));
  for (const key of keys) {
    const field = (obj: Record<string, unknown>) => Object.hasOwn(obj, key) ? obj[key] : undefined;
    if (!preservedValues(field(base), field(ours), field(theirs), field(actual))) return false;
  }
  return true;
}

async function verifyManifestConflict(
  git: ReadGit,
  old: Change,
  next: Change,
  path: string,
  version: string,
) {
  const normalized = async (id: string) =>
    setRootVersion(await manifest(git, id, path), path, version);
  if (
    !preservedValues(
      await normalized(old.parent),
      await normalized(next.parent),
      await normalized(old.id),
      await manifest(git, next.id, path),
    )
  ) throw new Error("Unexpected version file edits");
}

/** The parsed comparison above verifies every value, including dependency versions.
 * Here we also require the original line layout and edits around the version fields. */
function validManifestHunk(hunk: ConflictHunk, resolution: string[]): boolean {
  const layout = (lines: string[]) =>
    lines.map((line) => line.replace(/("version"\s*:\s*)"\d+\.\d+\.\d+"/g, '$1""'));
  const base = layout(hunk.base), ours = layout(hunk.ours), theirs = layout(hunk.theirs);
  const actual = layout(resolution);
  if (sameLines(base, theirs) || sameLines(ours, theirs)) return sameLines(actual, ours);
  if (sameLines(base, ours)) return sameLines(actual, theirs);
  return preservedEdit(base, theirs, ours, actual);
}

function parseConflictOutput(output: string): { tree: string; files: string[] } {
  const lines = output.split(/\r?\n/);
  const tree = oid((lines[0] ?? "").trim());
  const files: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) break;
    files.push(line);
  }
  if (files.length === 0) throw new Error("Unverified rebase conflict");
  return { tree, files: [...new Set(files)] };
}

async function verifyConflict(
  git: ReadGit,
  old: Change,
  next: Change,
  base: string,
  canAdjust: boolean,
  conflictOutput: string,
) {
  const { tree: conflictTree, files: conflictedFiles } = parseConflictOutput(conflictOutput);
  const conflicted = new Set(conflictedFiles);
  const actualTree = oid(await git("rev-parse", next.id + "^{tree}"));
  const differing = (await git(
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--name-only",
    "--no-renames",
    conflictTree,
    actualTree,
  )).split("\n").filter(Boolean);
  const isManifest = (path: string) => path === "package.json" || path === "package-lock.json";
  const cleanEdits = differing.filter((path) => !conflicted.has(path));
  if (cleanEdits.length && (!canAdjust || !cleanEdits.every(isManifest))) {
    throw new Error("Unverified rebase conflict");
  }
  let versions: { base: Manifest; next: string } | undefined;
  for (const path of conflicted) {
    const mergedEntry = await git("ls-tree", conflictTree, "--", path);
    const actualEntry = await git("ls-tree", actualTree, "--", path);
    const mode = /^(100644|100755) blob /.exec(mergedEntry)?.[0];
    if (!mode || !actualEntry.startsWith(mode)) throw new Error("Unverified rebase conflict");
    const merged = splitBlobLines(await git("cat-file", "blob", `${conflictTree}:${path}`));
    const actual = splitBlobLines(await git("cat-file", "blob", `${actualTree}:${path}`));
    if (
      actual.lines.some((line) =>
        HUNK_OPEN.test(line) || HUNK_BASE.test(line) || HUNK_MID.test(line) ||
        HUNK_CLOSE.test(line)
      )
    ) {
      throw new Error("Unverified rebase conflict");
    }
    const parsed = parseConflictLines(merged.lines);
    if (!parsed) throw new Error("Unverified rebase conflict");
    if (
      parsed.segments.at(-1)!.length > 0 && merged.trailingNewline !== actual.trailingNewline
    ) {
      throw new Error("Unverified rebase conflict");
    }
    if (canAdjust && isManifest(path)) {
      if (!versions) {
        const previous = await manifest(git, base);
        const original = await manifest(git, old.id);
        const state = versionState(previous, original);
        if (state === "unknown") throw new Error("Unverified manifest version");
        versions = {
          base: previous,
          next: state === "current" ? original.version : nextPatch(previous),
        };
      }
      await verifyManifestConflict(git, old, next, path, versions.next);
      const ok = matchResolvedHunks(parsed, actual.lines, validManifestHunk);
      if (!ok) throw new Error("Unexpected version file edits");
      continue;
    }
    const ok = matchResolvedHunks(
      parsed,
      actual.lines,
      (hunk, resolution) => preservedEdit(hunk.base, hunk.theirs, hunk.ours, resolution),
    );
    if (!ok) throw new Error("Unverified rebase conflict");
  }
  if (versions) {
    const { base: baseManifest, next: nextVersion } = versions;
    // One manifest can merge cleanly while the other conflicts. The clean
    // partner must still match Git's tree apart from the required patch.
    for (const path of cleanEdits) {
      const before = await manifest(git, conflictTree, path);
      const after = await manifest(git, actualTree, path);
      if (
        versionState(baseManifest, before) !== "needs-bump" ||
        nextVersion !== nextPatch(baseManifest) ||
        JSON.stringify(setRootVersion(before, path, nextVersion)) !== JSON.stringify(after)
      ) throw new Error("Unexpected version file edits");
    }
    const pkg = await manifest(git, actualTree, "package.json");
    if (versionState(baseManifest, pkg) !== "current" || pkg.version !== nextVersion) {
      throw new Error("Unexpected version file edits");
    }
    if (await git("ls-tree", actualTree, "--", "package-lock.json")) {
      const lock = await manifest(git, actualTree, "package-lock.json");
      if (
        lock.version !== nextVersion ||
        (lock.packages?.[""] && lock.packages[""].version !== nextVersion)
      ) {
        throw new Error("Missing matching lockfile version adjustment");
      }
    }
  } else if (cleanEdits.length) {
    await verifyBump(git, conflictTree, actualTree, base, true);
  }
  return !!versions || cleanEdits.length > 0;
}

type Change = { parent: string; id: string };
async function replayTree(git: ReadGit, old: Change, parent: string) {
  return oid(
    await git(
      "-c",
      "merge.conflictStyle=diff3",
      "merge-tree",
      "--write-tree",
      "--name-only",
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
      const bumped = await verifyConflict(git, old, next, base, node && !adjusted, e.output);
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
