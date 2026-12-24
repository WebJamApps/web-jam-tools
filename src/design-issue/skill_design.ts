// The private run inventory is the only source of skill aliases. Nothing in a proposed
// checkout can declare its own master or authorize an exception to copy detection.
import * as path from "@std/path";
import { expandHome, isCanonicalDesignPath } from "./gate1.ts";
import {
  computeFingerprint,
  type Gate1Record,
  getGate1RecordPath,
  getGate1StateDir,
} from "./gate1_record.ts";

export interface SkillMove {
  root: string;
  source: string;
  destination: string;
  sourceFingerprint: string;
  publicFingerprint: string;
  planFingerprint: string;
  approvedAt: string;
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

export function skillMoves(root: string, stateDir?: string): SkillMove[] {
  const runs = path.join(getGate1StateDir(stateDir), "runs");
  const moves: SkillMove[] = [];
  for (const id of directories(runs)) {
    if (!/^\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(id)) continue;
    const skills = path.join(runs, id, "skills");
    for (const name of directories(skills)) {
      const dir = path.join(skills, name);
      const raw = optional(() => readRegular(path.join(dir, "publication.json")));
      if (raw === undefined) continue;
      const move: SkillMove = JSON.parse(raw);
      if (move.root !== root) continue;
      if (
        move.runId !== id || move.destination !== ownerPath(name) ||
        path.resolve(move.source) !== move.source || !isCanonicalDesignPath(root, move.source) ||
        !move.approvedAt || move.mergeCommit !== undefined ||
        ![move.sourceFingerprint, move.publicFingerprint, move.planFingerprint].every((h) =>
          /^[a-f0-9]{64}$/.test(h)
        )
      ) {
        throw new Error("Invalid skill design publication in " + dir);
      }
      if (moves.some((m) => m.source === move.source || m.destination === move.destination)) {
        throw new Error("Ambiguous skill design publication at " + move.destination);
      }
      const commit = optional(() => readRegular(path.join(dir, "merge-commit")));
      if (commit !== undefined) {
        if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Invalid merge commit in " + dir);
        move.mergeCommit = commit;
      }
      moves.push(move);
    }
  }
  return moves;
}

export function findMove(moves: SkillMove[], file: string): SkillMove | undefined {
  return moves.find((m) => m.source === file || m.destination === file);
}

export function masterPath(moves: SkillMove[], file: string): string {
  const move = findMove(moves, file);
  if (!move) return file;
  const live = livePath(move);
  if (move.mergeCommit) {
    if (skillGit(toolsClone(), "symbolic-ref", "HEAD").trim() !== "refs/heads/dev") {
      throw new Error("Canonical clone must be on dev: " + live);
    }
    skillGit(toolsClone(), "merge-base", "--is-ancestor", move.mergeCommit, "HEAD");
  }
  readRegular(live);
  return live;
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

export function assertApprovedMove(move: SkillMove, stateDir?: string): void {
  const record = approvalAt(move.source, stateDir);
  if (
    !record || record.approvedAt !== move.approvedAt ||
    record.approvedFingerprint !== move.sourceFingerprint ||
    record.presentedFingerprint !== move.sourceFingerprint ||
    computeFingerprint(readRegular(move.source)) !== move.sourceFingerprint ||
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
    skillGit(repo, "rev-parse", "--show-toplevel").trim() === repo;
}

// An unscreened intermediate version stays in Git even if the final tree looks clean.
// Only first moves need this stronger rule. Ordinary instructions retain tip-only checks.
export function checkMoveHistory(repo: string, moves: SkillMove[], commits: string[]) {
  const pending = moves.filter((move) => !move.mergeCommit);
  if (!pending.length || !linkedCheckout(repo)) return;
  for (const move of pending) {
    const relative = path.relative(toolsClone(), move.destination);
    const raw = skillGit(
      repo,
      "log",
      "--no-walk",
      "--format=",
      "--raw",
      "--no-renames",
      "--no-abbrev",
      "-m",
      ...commits,
      "--",
      relative,
    );
    const seen = new Set<string>();
    for (const line of raw.split("\n")) {
      if (!line) continue;
      const [, mode, , oid, status] = line.split(/\s+/);
      if (status === "D" || seen.has(oid)) continue;
      if (
        mode !== "100644" || !/^[0-9a-f]{40}$/.test(oid) ||
        computeFingerprint(skillGit(repo, "cat-file", "blob", oid)) !== move.publicFingerprint
      ) {
        throw new Error("Outgoing history differs from the screened publication at " + relative);
      }
      seen.add(oid);
    }
    if (seen.size) assertApprovedMove(move);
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
  if (!/^skills\/[a-z0-9-]+\/design\.md$/.test(relative)) return;
  const move = moves.find((m) => m.destination === path.join(toolsClone(), relative));
  if (!move) return;
  if (!linkedCheckout(repo)) return;
  if (move.mergeCommit) {
    if (computeFingerprint(content) !== move.publicFingerprint) return;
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
  }
  return move;
}
