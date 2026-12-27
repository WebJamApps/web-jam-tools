/** Read-only accounting of a stopped checkout against the independently observed live PR head. */
import { isCommitSha } from "./branch_target.ts";
import { dirname } from "@std/path";
import type { QueueRead } from "./queue_github.ts";

/** Inspect only local path references. Never emit process arguments or open file names. */
export async function checkoutIdle(path: string): Promise<boolean> {
  // lsof returns 1 for an empty selection and also on error. Require no diagnostics,
  // no matching process and an existing directory. Unsupported hosts stay on hold.
  try {
    if (!(await Deno.stat(path)).isDirectory) return false;
    // Use one process. The helper lsof normally forks can spend minutes closing
    // descriptors in containers with very high limits. Bound the scan ourselves.
    const signal = AbortSignal.timeout(10_000);
    const result = await new Deno.Command("lsof", {
      args: ["-nPO", "-F", "p", "+D", path],
      signal,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    return !signal.aborted && result.code === 1 && !result.stdout.length && !result.stderr.length;
  } catch {
    return false;
  }
}

export interface CheckoutPublicationProof {
  path: string;
  localHead: string;
  liveHead: string;
  number: number;
  /** The guarded release established that the worker never used this exact checkout. */
  unused?: true;
  /** The caller verified the stopped owner, all competing claims, and possible writes. */
  ownerAndWritesSettled: true;
  /** The caller checked the complete registered separate-patch inventory. */
  separatePatchesSettled: true;
}

/**
 * Every local-only commit must occur in the entire live history by identity or patch equivalence.
 * This is publication evidence only; it cannot transfer review approval to another commit.
 * Merge commits and unreadable or incomplete evidence are held for manual reconciliation.
 */
export async function checkoutPublicationHold(
  run: QueueRead,
  proof: CheckoutPublicationProof,
  repairDirectory = "/tmp",
): Promise<string | undefined> {
  if (
    proof.ownerAndWritesSettled !== true || proof.separatePatchesSettled !== true ||
    !proof.path || !isCommitSha(proof.localHead) || !isCommitSha(proof.liveHead)
  ) return "Checkout ownership or separate patch evidence is incomplete";
  const git = async (args: string[]) => await run("git", args, proof.path);
  try {
    const state = async (): Promise<string | undefined> => {
      const head = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
      if (head.code !== 0 || head.stdout.trim() !== proof.localHead) {
        return "Checkout head changed or is unreadable";
      }
      const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
      if (status.code !== 0) return "Checkout status is unreadable";
      if (status.stdout) return "Checkout contains local changes or untracked files";
      const stash = await git(["stash", "list", "--format=%H"]);
      if (stash.code !== 0) return "Checkout stash is unreadable";
      if (stash.stdout.trim()) return "Repository contains a stash requiring reconciliation";
      return undefined;
    };
    const before = await state();
    if (before) return before;
    // Issue worktrees can be nested, while fix-pr writes directly into /tmp.
    const prefix = `fix-pr-${proof.number}`;
    for (const directory of new Set([dirname(proof.path), repairDirectory])) {
      for await (const entry of Deno.readDir(directory)) {
        if (
          entry.name === `${prefix}.patch` ||
          (entry.name.startsWith(`${prefix}-`) && entry.name.endsWith(".patch"))
        ) return "A separate repair patch requires reconciliation";
        if (entry.name === `${prefix}-comment.md` || entry.name === `${prefix}-checks.json`) {
          return "A pending repair artifact requires reconciliation";
        }
      }
    }
    // An unused reservation preserves a previously published SHA. A later edit by
    // the PR author need not reproduce that earlier commit's patch.
    if (proof.unused) return await state();
    const replacements = await git(["replace", "-l"]);
    if (replacements.code !== 0 || replacements.stdout.trim()) {
      return "Repository replacement history requires reconciliation";
    }
    const graft = await git(["rev-parse", "--git-path", "info/grafts"]);
    if (graft.code !== 0 || !graft.stdout.trim()) return "Repository history is unreadable";
    try {
      const path = graft.stdout.trim();
      await Deno.lstat(path.startsWith("/") ? path : `${proof.path}/${path}`);
      return "Repository graft history requires reconciliation";
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) return "Repository history is unreadable";
    }
    const live = await git(["rev-parse", "--verify", `${proof.liveHead}^{commit}`]);
    if (live.code !== 0 || live.stdout.trim() !== proof.liveHead) {
      return "Live PR commit is unavailable locally";
    }
    const shallow = await git(["rev-parse", "--is-shallow-repository"]);
    if (shallow.code !== 0 || shallow.stdout.trim() !== "false") {
      return "Complete repository history is unavailable";
    }
    const base = await git(["merge-base", "--all", proof.liveHead, proof.localHead]);
    const bases = base.stdout.trim().split("\n");
    if (base.code !== 0 || bases.length !== 1 || !isCommitSha(bases[0])) {
      return "A unique common history could not be established";
    }
    const commits = async (range: string): Promise<string[][] | undefined> => {
      const result = await git(["rev-list", "--parents", range]);
      if (result.code !== 0) return undefined;
      const rows = result.stdout.trim() ? result.stdout.trim().split("\n") : [];
      const parsed = rows.map((row) => row.split(" "));
      return parsed.every((row) => row.every(isCommitSha)) ? parsed : undefined;
    };
    const local = await commits(`${proof.liveHead}..${proof.localHead}`);
    const published = await commits(`${bases[0]}..${proof.liveHead}`);
    if (!local || !published) return "Local publication history is unreadable";
    if (local.some((row) => row.length !== 2)) {
      return "Local merge commits require reconciliation";
    }
    // Git's patch-id and cherry ignore whitespace, which can change program behavior. Compare
    // full diffs instead, normalizing only blob IDs and line offsets changed by the rebase.
    const diff = async (row: string[]): Promise<string | undefined> => {
      if (row.length !== 2) return undefined;
      const result = await git([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--binary",
        "--full-index",
        "--no-renames",
        row[1],
        row[0],
        "--",
      ]);
      if (result.code !== 0 || !result.stdout) return undefined;
      return result.stdout.replace(/^index [^\n]*\n/gm, "")
        .replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm, "@@ @@");
    };
    if (!local.length) return await state();
    const candidates: string[] = [];
    for (const row of published) {
      if (row.length !== 2) continue;
      const value = await diff(row);
      if (value === undefined) return "Live publication history is unreadable";
      candidates.push(value);
    }
    for (const row of local) {
      const value = await diff(row);
      if (value === undefined) return "Local commit patch is unreadable or empty";
      const match = candidates.indexOf(value);
      if (match < 0) return "Checkout has unpublished commits";
      candidates.splice(match, 1);
    }
    return await state();
  } catch {
    return "Checkout publication evidence is unreadable";
  }
}
