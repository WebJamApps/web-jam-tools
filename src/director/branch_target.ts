/** Verify reported PR base ancestry and live target-branch comparison fail-closed. */

export class ReportedBaseRefreshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportedBaseRefreshError";
  }
}

export function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}

function recordObject(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(message);
  }
  return value as Record<string, unknown>;
}

/**
 * Prove that a stale PR-reported base commit is a strict ancestor of the live target tip.
 * Rejects force-rewritten targets, unrelated history, malformed SHAs and inconsistent statuses.
 */
export function compareBaseToTip(compare: unknown, reportedBase: string, baseTip: string): void {
  if (!isCommitSha(reportedBase) || !isCommitSha(baseTip) || reportedBase === baseTip) {
    throw new Error("Reported base comparison inputs are invalid");
  }
  const data = recordObject(compare, "Reported base comparison is unreadable");
  const base = recordObject(data.base_commit, "Reported base comparison is unreadable").sha;
  const mergeBase = recordObject(data.merge_base_commit, "Reported base comparison is unreadable")
    .sha;
  const status = String(data.status);
  if (
    base !== reportedBase || !isCommitSha(mergeBase) ||
    !["ahead", "identical", "behind", "diverged"].includes(status)
  ) {
    throw new Error("Reported base comparison is unreadable");
  }
  if (status === "identical" || (status === "ahead" && mergeBase !== reportedBase)) {
    throw new Error("Reported base comparison is inconsistent");
  }
  if (status !== "ahead" || mergeBase !== reportedBase) {
    throw new Error("Reported base commit has unrelated history");
  }
}

/**
 * Compare the live target tip to the PR head using full commit IDs.
 * The head is current only when the common ancestor is the live tip.
 */
export function compareTipToHead(
  compare: unknown,
  baseTip: string,
  head: string,
): { state: "current" | "behind"; mergeBase: string } {
  if (!isCommitSha(baseTip) || !isCommitSha(head)) {
    throw new Error("Branch ancestry inputs are invalid");
  }
  const data = recordObject(compare, "Branch ancestry is unreadable");
  const base = recordObject(data.base_commit, "Branch ancestry is unreadable").sha;
  const mergeBase = recordObject(data.merge_base_commit, "Branch ancestry is unreadable").sha;
  const status = String(data.status);
  if (
    base !== baseTip || !isCommitSha(mergeBase) ||
    !["ahead", "identical", "behind", "diverged"].includes(status)
  ) {
    throw new Error("Branch ancestry is unreadable");
  }
  if (
    (status === "ahead" && (mergeBase !== baseTip || head === baseTip)) ||
    (status === "identical" && (head !== baseTip || mergeBase !== baseTip)) ||
    ((status === "behind" || status === "diverged") && mergeBase === baseTip)
  ) {
    throw new Error("Branch ancestry is inconsistent");
  }
  return { state: mergeBase === baseTip ? "current" : "behind", mergeBase };
}

/** Extract and validate the actual commit range returned by GitHub compare(baseTip...head). */
export function extractCompareCommits(compare: unknown, head: string): string[] {
  if (!isCommitSha(head)) throw new Error("PR head commit is malformed");
  const data = recordObject(compare, "PR commit range is unreadable");
  if (!Array.isArray(data.commits) || !data.commits.length || data.commits.length >= 250) {
    throw new Error("PR commit range is empty or truncated");
  }
  if (
    data.total_commits !== undefined &&
    (!Number.isSafeInteger(data.total_commits) || data.total_commits !== data.commits.length)
  ) {
    throw new Error("PR commit range is truncated");
  }
  const commits = data.commits.map((raw) => {
    const sha = recordObject(raw, "PR commit is malformed").sha;
    if (!isCommitSha(sha)) throw new Error("PR commit is malformed");
    return sha;
  });
  if (new Set(commits).size !== commits.length || commits.at(-1) !== head) {
    throw new Error("PR commit range changed");
  }
  return commits;
}
