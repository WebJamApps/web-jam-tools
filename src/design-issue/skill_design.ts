// The private run inventory is the only source of skill aliases. Nothing in a proposed
// checkout can declare its own master or authorize an exception to copy detection.
import * as path from "@std/path";
import { markdownContentLines } from "../shared/markdown_lines.ts";
import { isTableSeparatorRow, splitTableRow, stripCellDecoration } from "./lint_doc.ts";
import { expandHome, isCanonicalDesignPath } from "./gate1.ts";
import {
  computeFingerprint,
  type Gate1Record,
  getGate1RecordPath,
  getGate1StateDir,
  parsePremisesTable,
} from "./gate1_record.ts";

export interface SkillMove {
  root: string;
  source: string;
  destination: string;
  sourceFingerprint: string;
  publicFingerprint: string;
  /** Older moves did not bind the screened bytes to the approved plan. */
  publicCopyBound?: true;
  /** Earlier screened bytes for the same approval may occur in intermediate commits only. */
  priorScreens?: string[];
  planFingerprint: string;
  /** Shared publications identify a location only. They never grant approval. */
  approvedAt?: string;
  runId: string;
  mergeCommit?: string;
}

export function toolsClone(): string {
  return expandHome("~/WebJamApps/web-jam-tools");
}

export function ownerPath(skill: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(skill)) throw new Error("Invalid skill name");
  return path.join(toolsClone(), "skills", skill, "design.md");
}

const sharedName =
  /^publications\/(design-issue|pr-review|model-tier-order)(?:-\d+\.\d+\.\d+)?\.md$/;

export function sharedPublicationOwner(relative: string): string | undefined {
  return sharedName.exec(relative)?.[1];
}

export function publicationOwner(relative: string): string | undefined {
  return /^skills\/([a-z0-9-]+)\/design\.md$/.exec(relative)?.[1] ??
    sharedPublicationOwner(relative);
}

export function sharedOwnerOfPath(file: string): string | undefined {
  const resolved = path.resolve(file);
  for (const repo of new Set([toolsClone(), physicalRoot(toolsClone())])) {
    const relative = path.relative(repo, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
    if (path.join(repo, relative) !== resolved) continue;
    const owner = sharedPublicationOwner(relative);
    if (owner !== undefined) return owner;
  }
  return undefined;
}

export function matchesMoveRelative(move: SkillMove, relative: string): boolean {
  const target = path.relative(toolsClone(), move.destination);
  if (relative === target) return true;
  const owner = sharedPublicationOwner(target);
  return owner !== undefined && sharedPublicationOwner(relative) === owner;
}

function currentSharedPath(repo: string, name: string, dev: string, dir: string): string {
  const raw = skillGit(repo, "ls-tree", "-z", dev, "--", "publications/");
  const matches: string[] = [];
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const meta = entry.slice(0, tab);
    const relative = entry.slice(tab + 1);
    if (sharedPublicationOwner(relative) !== name) continue;
    if (!meta.startsWith("100644 blob ")) {
      throw new Error("Invalid shared publication on dev at " + relative + " in " + dir);
    }
    matches.push(relative);
  }
  if (matches.length !== 1) {
    throw new Error(
      (matches.length === 0
        ? "Missing current shared publication for "
        : "Ambiguous current shared publication for ") +
        name + " on dev in " + dir,
    );
  }
  return path.join(repo, matches[0]);
}

/** A versioned publication is already merged. The run directory alone cannot nominate
 * an arbitrary file, change the approved version, or turn a private draft into a master. */
function verifyShared(move: SkillMove, name: string, dir: string) {
  const repo = toolsClone();
  const relative = path.relative(repo, move.destination);
  const commit = move.mergeCommit;
  if (
    !commit || sharedName.exec(relative)?.[1] !== name ||
    path.join(repo, relative) !== move.destination || move.publicCopyBound !== undefined ||
    move.approvedAt !== undefined || move.priorScreens !== undefined
  ) {
    throw new Error("Invalid shared publication in " + dir);
  }
  const dev = skillGit(repo, "rev-parse", "--verify", "refs/heads/dev^{commit}").trim();
  skillGit(repo, "merge-base", "--is-ancestor", commit, dev);
  if (
    !skillGit(repo, "ls-tree", commit, "--", relative).startsWith("100644 blob ") ||
    computeFingerprint(skillGit(repo, "show", commit + ":" + relative)) !== move.publicFingerprint
  ) {
    throw new Error("Shared publication differs from its recorded merge in " + dir);
  }
  move.destination = currentSharedPath(repo, name, dev, dir);
}

export function livePath(move: SkillMove): string {
  return move.mergeCommit ? move.destination : move.source;
}

export function readRegular(file: string): string {
  const info = Deno.lstatSync(file);
  if (
    !info.isFile || Deno.realPathSync(file) !== file || (info.mode !== null && !(info.mode & 0o444))
  ) {
    throw new Error("Not a readable regular file: " + file);
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Deno.readFileSync(file));
}

function optional<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
}

export function approvalAt(file: string, stateDir?: string): Gate1Record | undefined {
  const raw = optional(() => readRegular(getGate1RecordPath(file, stateDir)));
  if (raw === undefined) return;
  const record = JSON.parse(raw);
  if (record?.docPath !== file) throw new Error("Invalid approval at " + file);
  return record;
}

function directories(dir: string): string[] {
  return optional(() =>
    [...Deno.readDirSync(dir)].filter((e) => e.isDirectory).map((e) => e.name)
  ) ?? [];
}

// Keep the former name usable even after the file or its theme has been retired.
export function physicalRoot(root: string): string {
  return optional(() => Deno.realPathSync(root)) ?? path.resolve(root);
}

export function sourcePath(file: string): string {
  const theme = path.dirname(file);
  return path.join(physicalRoot(path.dirname(theme)), path.basename(theme), path.basename(file));
}

// Inventories are scoped to a root. An explicit file can instead identify a move
// in any root in this state directory, including one selected with --dropbox-dir.
export function skillMoves(
  root: string | undefined,
  stateDir?: string,
  file?: string,
): SkillMove[] {
  const scope = root === undefined ? undefined : physicalRoot(root);
  const requested = file && sourcePath(file);
  const runs = path.join(getGate1StateDir(stateDir), "runs");
  const moves: SkillMove[] = [];
  for (const id of directories(runs)) {
    if (!/^\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(id)) continue;
    const entries = ["skills", "publications"].flatMap((kind) => {
      const base = path.join(runs, id, kind);
      return directories(base).map((name) => ({
        dir: path.join(base, name),
        name,
        shared: kind === "publications",
      }));
    });
    for (const { dir, name, shared } of entries) {
      const raw = optional(() => readRegular(path.join(dir, "publication.json")));
      if (raw === undefined) continue;
      const move: SkillMove = JSON.parse(raw);
      if (
        !path.isAbsolute(move.root) || path.resolve(move.source) !== move.source ||
        !isCanonicalDesignPath(move.root, move.source)
      ) {
        throw new Error("Invalid skill design publication in " + dir);
      }
      move.root = physicalRoot(move.root);
      move.source = sourcePath(move.source);
      if (scope !== undefined && move.root !== scope) continue;
      if (
        file && move.destination !== file && move.source !== requested &&
        !(shared && sharedOwnerOfPath(file) === name)
      ) continue;
      if (
        move.runId !== id || typeof move.destination !== "string" ||
        (!shared && (move.destination !== ownerPath(name) || !move.approvedAt)) ||
        !isCanonicalDesignPath(move.root, move.source) ||
        move.mergeCommit !== undefined ||
        (move.priorScreens !== undefined &&
          (!Array.isArray(move.priorScreens) ||
            move.priorScreens.some((hash) =>
              typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)
            ))) ||
        ![move.sourceFingerprint, move.publicFingerprint, move.planFingerprint].every((h) =>
          /^[a-f0-9]{64}$/.test(h)
        )
      ) {
        throw new Error("Invalid skill design publication in " + dir);
      }
      const commit = optional(() => readRegular(path.join(dir, "merge-commit")));
      if (commit !== undefined) {
        if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Invalid merge commit in " + dir);
        move.mergeCommit = commit;
      }
      if (shared) verifyShared(move, name, dir);
      if (moves.some((m) => m.source === move.source || m.destination === move.destination)) {
        throw new Error("Ambiguous skill design publication at " + move.destination);
      }
      moves.push(move);
    }
  }
  return moves;
}

export function findMove(moves: SkillMove[], file: string): SkillMove | undefined {
  if (!moves.length) return;
  const source = sourcePath(file);
  const owner = sharedOwnerOfPath(file);
  return moves.find((m) =>
    m.source === source || m.destination === file ||
    (owner !== undefined && sharedOwnerOfPath(m.destination) === owner)
  );
}

// Path consumers need the installed file. Read-only inventories can instead use the
// verified dev blob while another branch is checked out, without ever reading its draft.
export function masterPath(
  moves: SkillMove[],
  file: string,
  inventory?: Map<string, string>,
): string {
  const move = findMove(moves, file);
  if (!move) return file;
  if (!move.mergeCommit) {
    readSource(move);
    return move.source;
  }
  const repo = toolsClone();
  const relative = path.relative(repo, move.destination);
  try {
    const dev = skillGit(repo, "rev-parse", "--verify", "refs/heads/dev^{commit}").trim();
    skillGit(repo, "merge-base", "--is-ancestor", move.mergeCommit, dev);
    if (skillGit(repo, "rev-parse", "--abbrev-ref", "HEAD").trim() === "dev") {
      readRegular(move.destination);
    } else {
      if (
        !inventory || !skillGit(repo, "ls-tree", dev, "--", relative).startsWith("100644 blob ")
      ) {
        throw new Error("The installed dev checkout is required");
      }
      inventory.set(move.destination, skillGit(repo, "show", dev + ":" + relative));
    }
  } catch (error) {
    throw new Error(
      "Cannot read published design " + move.destination +
        ". Restore the canonical clone on dev with the verified merge " + move.mergeCommit +
        " and retry.",
      { cause: error },
    );
  }
  return move.destination;
}

function readSource(move: SkillMove): string {
  try {
    return readRegular(move.source);
  } catch (error) {
    throw new Error(
      "Pending publication of " + move.destination +
        " needs the approved source at " + move.source + ". Restore it there and retry run " +
        move.runId + ".",
      { cause: error },
    );
  }
}

// Git variables inherited by pre-push must not redirect checks of the canonical clone.
export function skillGit(repo: string, ...args: string[]): string {
  const result = new Deno.Command("git", {
    args: ["-C", repo, ...args],
    clearEnv: true,
    env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
    stdin: "null",
    stderr: "piped",
    stdout: "piped",
  }).outputSync();
  if (!result.success) throw new Error("Cannot verify skill design in " + repo);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
}

function revisionRows(text: string): string[][] {
  const rows: string[][] = [];
  let inside = false;
  for (const { content, quoteDepth, fenced } of markdownContentLines(text.split(/\r?\n/))) {
    if (fenced || quoteDepth) continue;
    const line = content.trim();
    if (/^#{1,2}\s/.test(line)) {
      if (inside) break;
      inside = /^##\s+Revision\s+History$/i.test(line);
    } else if (inside && line.startsWith("|")) {
      const cells = splitTableRow(line);
      if (!isTableSeparatorRow(cells)) rows.push(cells);
    } else if (rows.length) break;
  }
  const version = rows[0]?.findIndex((c) => /^version$/i.test(stripCellDecoration(c))) ?? -1;
  if (
    version < 0 ||
    !rows.slice(1).some((row) => /^\d+\.\d+\.\d+/.test(stripCellDecoration(row[version] ?? "")))
  ) return [];
  return rows;
}

export function verifyPublicContent(content: string) {
  for (
    const { content: line, quoteDepth, fenced } of markdownContentLines(content.split(/\r?\n/))
  ) {
    if (
      !fenced &&
      (quoteDepth ||
        /^#{1,6}\s+.*\b(?:verbatim|decisions? (?:record|log|history))\b/i.test(line.trimStart()))
    ) {
      throw new Error("Private material remains in the skill design");
    }
  }
}

// Recheck pending publications too. An older inventory may have compared only dates.
export function verifyPublicationRows(source: string, content: string) {
  const history = revisionRows(source);
  const evidence = parsePremisesTable(source).rows;
  if (
    !history.length || !evidence.length ||
    JSON.stringify(history) !== JSON.stringify(revisionRows(content)) ||
    JSON.stringify(evidence) !== JSON.stringify(parsePremisesTable(content).rows)
  ) {
    throw new Error("Changed revision or evidence in publication");
  }
}

export function assertApprovedMove(move: SkillMove, stateDir?: string): void {
  const record = approvalAt(move.source, stateDir);
  if (
    move.publicCopyBound !== true || !record || record.approvedAt !== move.approvedAt ||
    record.approvedFingerprint !== move.sourceFingerprint ||
    record.presentedFingerprint !== move.sourceFingerprint ||
    computeFingerprint(readSource(move)) !== move.sourceFingerprint ||
    approvalAt(move.destination, stateDir)?.presentedFingerprint
  ) {
    throw new Error("Missing, changed or conflicting skill design approval for " + move.source);
  }
}

function linkedCheckout(repo: string) {
  const common = (dir: string) =>
    Deno.realPathSync(
      skillGit(dir, "rev-parse", "--path-format=absolute", "--git-common-dir").trim(),
    );
  return common(repo) === common(toolsClone()) &&
    Deno.realPathSync(skillGit(repo, "rev-parse", "--show-toplevel").trim()) ===
      Deno.realPathSync(repo);
}

// An unscreened intermediate version stays in Git even if the final tree looks clean.
// First moves must match a screening. Later revisions can change, but must stay public.
export function checkMoveHistory(repo: string, moves: SkillMove[], commits: string[]) {
  if (!moves.length || !commits.length || !linkedCheckout(repo)) return;
  for (const move of moves) {
    const relative = path.relative(toolsClone(), move.destination);
    const owner = sharedOwnerOfPath(move.destination);
    const raw = skillGit(
      repo,
      "-c",
      "core.quotePath=false",
      "log",
      "--no-walk",
      "--format=",
      "--raw",
      "--no-renames",
      "--no-abbrev",
      "-m",
      ...commits,
      "--",
      owner ? "publications/" : relative,
    );
    const seen = new Set<string>();
    for (const line of raw.split("\n")) {
      if (!line) continue;
      const tab = line.indexOf("\t");
      const meta = tab >= 0 ? line.slice(0, tab) : line;
      const entryPath = tab >= 0 ? line.slice(tab + 1) : relative;
      if (owner && sharedPublicationOwner(entryPath) !== owner) continue;
      const [, mode, , oid, status] = meta.split(/\s+/);
      const key = `${mode}:${oid}`;
      if (status === "D" || seen.has(key)) continue;
      const content = mode === "100644" && /^[0-9a-f]{40}$/.test(oid)
        ? skillGit(repo, "cat-file", "blob", oid)
        : undefined;
      if (move.mergeCommit) {
        if (content === undefined) throw new Error("Invalid outgoing skill design at " + entryPath);
        verifyPublicContent(content);
        seen.add(key);
        continue;
      }
      const fingerprint = content === undefined ? undefined : computeFingerprint(content);
      if (
        content === undefined || !fingerprint ||
        (fingerprint !== move.publicFingerprint && !move.priorScreens?.includes(fingerprint))
      ) {
        throw new Error("Outgoing history differs from the screened publication at " + entryPath);
      }
      assertApprovedMove(move);
      verifyPublicationRows(readSource(move), content);
      seen.add(key);
    }
  }
}

export function checkedSkillDraft(
  moves: SkillMove[],
  repo: string,
  file: string,
  content: string,
  stateDir?: string,
): SkillMove | undefined {
  const relative = path.relative(repo, file);
  if (!publicationOwner(relative)) return;
  const move = moves.find((m) => matchesMoveRelative(m, relative));
  if (!move) return;
  if (!linkedCheckout(repo)) return;
  if (move.mergeCommit) {
    // The first fingerprint controls approval carryover, not the identity of future revisions.
    masterPath([move], move.destination, new Map());
    verifyPublicContent(content);
  } else {
    assertApprovedMove(move, stateDir);
    const dir = path.join(getGate1StateDir(stateDir), "runs", move.runId);
    if (
      computeFingerprint(content) !== move.publicFingerprint ||
      computeFingerprint(readRegular(path.join(dir, relative))) !== move.publicFingerprint ||
      computeFingerprint(readRegular(path.join(dir, "plan.md"))) !== move.planFingerprint
    ) {
      throw new Error("Skill design differs from the screened publication at " + file);
    }
    verifyPublicationRows(readSource(move), content);
  }
  return move;
}
