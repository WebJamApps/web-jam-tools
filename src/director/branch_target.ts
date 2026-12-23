/** Verify reported PR base ancestry and live target-branch comparison fail-closed. */
import type { PullRequest } from "./pull_requests.ts";

export const BRANCH_CHECK_REASONS = {
  invalidInputs: "Branch ancestry inputs are invalid",
  baseInputsInvalid: "Reported base comparison inputs are invalid",
  baseCompareUnavailable: "Reported base comparison is unavailable",
  baseCompareUnreadable: "Reported base comparison is unreadable",
  baseCompareInconsistent: "Reported base comparison is inconsistent",
  baseUnrelatedHistory: "Reported base commit has unrelated history",
  tipCompareUnavailable: "Branch ancestry comparison is unavailable",
  tipCompareUnreadable: "Branch ancestry is unreadable",
  tipCompareInconsistent: "Branch ancestry is inconsistent",
  commitMalformed: "PR commit is malformed",
  commitRangeUnreadable: "PR commit range is unreadable",
  commitRangeEmptyOrTruncated: "PR commit range is empty or truncated",
  commitRangeTruncated: "PR commit range is truncated",
  commitRangeChanged: "PR commit range changed",
  prCommitMalformed: "Pull request commit evidence is malformed",
  prMetadataIncomplete: "The pull request changed or its metadata is incomplete",
  prEvidenceChanged: "Pull request evidence changed during inspection",
  prRefsChanged: "Pull request references changed during inspection",
  prReportedBaseChanged: "Pull request reported base changed during inspection",
  githubQueueUnavailable: "GitHub queue evidence is unavailable",
  reviewEvidenceAmbiguous: "Review evidence is ambiguous",
  repairCheckoutBaseChanged: "The repair checkout base changed",
} as const;

export type BranchCheckFailureCode = keyof typeof BRANCH_CHECK_REASONS;

export class BranchCheckError extends Error {
  readonly code: BranchCheckFailureCode;
  constructor(code: BranchCheckFailureCode) {
    super(BRANCH_CHECK_REASONS[code]);
    this.name = "BranchCheckError";
    this.code = code;
  }
}

/** The pull request moved between two reads of it, so the reads must start again. */
export class ChangedEvidenceError extends Error {}

const CHANGES: ReadonlySet<BranchCheckFailureCode> = new Set([
  "commitRangeChanged",
  "prEvidenceChanged",
  "prRefsChanged",
  "prReportedBaseChanged",
]);

/**
 * Whether Git accepts this short name for a branch, by the rules of `git check-ref-format --branch`.
 * Git forbids only ASCII control characters and spaces; other Unicode is part of the name.
 */
export const isBranchName = (value: unknown): value is string =>
  typeof value === "string" && !/[^!-~\u0080-\u{10ffff}]|[~^:?*[\\]|\.\.|@\{|^-|\.$/u.test(value) &&
  value !== "HEAD" &&
  value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));

/**
 * Whether GitHub's details of a pull request validly name another state, commit or branch than the
 * read before them. A value that is missing or malformed is unreadable, not a change.
 */
export function detailsMoved(
  details: Record<string, unknown>,
  before: { number: number; head: string; baseBranch: string; headBranch?: string },
): boolean {
  const named = (value: unknown, other: string | undefined) =>
    isBranchName(value) && isBranchName(other) && value !== other;
  return details.number === before.number &&
    (["CLOSED", "MERGED"].includes(details.state as string) ||
      isCommitSha(details.headRefOid) && details.headRefOid !== before.head ||
      named(details.baseRefName, before.baseBranch) ||
      named(details.headRefName, before.headBranch));
}

/**
 * What a second read of a pull request shows: that it moved, or values so malformed that they show
 * nothing. Otherwise nothing is returned, and any difference that is left is a change.
 */
export function rereadFailure(
  details: Record<string, unknown>,
  before: {
    number: number;
    head: string;
    baseBranch: string;
    headBranch?: string;
    headRepository: string | null;
  },
): "prRefsChanged" | "prMetadataIncomplete" | undefined {
  if (detailsMoved(details, before)) return "prRefsChanged";
  const malformed = (value: unknown, other: string | undefined) =>
    value !== other && !isBranchName(value);
  const { headRepository: repository } = details;
  if (
    details.number !== before.number || details.state !== "OPEN" ||
    !isCommitSha(details.headRefOid) || !isCommitSha(details.baseRefOid) ||
    malformed(details.baseRefName, before.baseBranch) ||
    malformed(details.headRefName, before.headBranch) ||
    repository !== before.headRepository && repository !== null &&
      (typeof repository !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repository))
  ) return "prMetadataIncomplete";
}

/** The same check for a second read through {@link PullRequest}, whose branch names are unchecked. */
export const rereadPullRequestFailure = (
  latest: PullRequest,
  before: PullRequest,
): ReturnType<typeof rereadFailure> =>
  rereadFailure({
    number: latest.number,
    state: latest.state.toUpperCase(),
    headRefOid: latest.head,
    baseRefOid: latest.base,
    baseRefName: latest.baseBranch,
    headRefName: latest.headBranch,
    headRepository: latest.headRepository,
  }, before);

/** Whether an error reports a change during the reads, which a new read resolves. */
export const evidenceChanged = (error: unknown): boolean =>
  error instanceof ChangedEvidenceError || error instanceof ReportedBaseRefreshError ||
  error instanceof BranchCheckError && CHANGES.has(error.code);

export class ReportedBaseRefreshError extends BranchCheckError {
  constructor(code: "prMetadataIncomplete" | "prEvidenceChanged" = "prMetadataIncomplete") {
    super(code);
    this.name = "ReportedBaseRefreshError";
  }
}

/** A full commit ID as Git writes it. Another spelling of one is malformed, never a new commit. */
export function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

function recordObject(value: unknown, code: BranchCheckFailureCode): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BranchCheckError(code);
  }
  return value as Record<string, unknown>;
}

/**
 * Prove that a stale PR-reported base commit is a strict ancestor of the live target tip.
 * Rejects force-rewritten targets, unrelated history, malformed SHAs and inconsistent statuses.
 */
export function compareBaseToTip(compare: unknown, reportedBase: string, baseTip: string): void {
  if (!isCommitSha(reportedBase) || !isCommitSha(baseTip) || reportedBase === baseTip) {
    throw new BranchCheckError("baseInputsInvalid");
  }
  const data = recordObject(compare, "baseCompareUnreadable");
  const base = recordObject(data.base_commit, "baseCompareUnreadable").sha;
  const mergeBase = recordObject(data.merge_base_commit, "baseCompareUnreadable").sha;
  const status = data.status;
  if (
    base !== reportedBase || !isCommitSha(mergeBase) ||
    typeof status !== "string" ||
    !["ahead", "identical", "behind", "diverged"].includes(status)
  ) {
    throw new BranchCheckError("baseCompareUnreadable");
  }
  if (
    status === "identical" ||
    (status === "ahead" && mergeBase !== reportedBase) ||
    (status === "behind" && mergeBase !== baseTip) ||
    (status === "diverged" && (mergeBase === reportedBase || mergeBase === baseTip))
  ) {
    throw new BranchCheckError("baseCompareInconsistent");
  }
  if (status !== "ahead") {
    throw new BranchCheckError("baseUnrelatedHistory");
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
    throw new BranchCheckError("invalidInputs");
  }
  const data = recordObject(compare, "tipCompareUnreadable");
  const base = recordObject(data.base_commit, "tipCompareUnreadable").sha;
  const mergeBase = recordObject(data.merge_base_commit, "tipCompareUnreadable").sha;
  const status = data.status;
  if (
    base !== baseTip || !isCommitSha(mergeBase) ||
    typeof status !== "string" ||
    !["ahead", "identical", "behind", "diverged"].includes(status)
  ) {
    throw new BranchCheckError("tipCompareUnreadable");
  }
  if (head === baseTip) {
    if (status !== "identical" || mergeBase !== baseTip) {
      throw new BranchCheckError("tipCompareInconsistent");
    }
    return { state: "current", mergeBase };
  }
  if (status === "ahead") {
    if (mergeBase !== baseTip) throw new BranchCheckError("tipCompareInconsistent");
    return { state: "current", mergeBase };
  }
  if (status === "behind") {
    if (mergeBase !== head) throw new BranchCheckError("tipCompareInconsistent");
    return { state: "behind", mergeBase };
  }
  if (status === "diverged") {
    if (mergeBase === baseTip || mergeBase === head) {
      throw new BranchCheckError("tipCompareInconsistent");
    }
    return { state: "behind", mergeBase };
  }
  throw new BranchCheckError("tipCompareInconsistent");
}

/** Extract and validate the actual commit range returned by GitHub compare(baseTip...head). */
export function extractCompareCommits(compare: unknown, head: string): string[] {
  if (!isCommitSha(head)) throw new BranchCheckError("commitMalformed");
  const data = recordObject(compare, "commitRangeUnreadable");
  if (!Array.isArray(data.commits) || !data.commits.length || data.commits.length >= 250) {
    throw new BranchCheckError("commitRangeEmptyOrTruncated");
  }
  if (
    data.total_commits !== undefined &&
    (!Number.isSafeInteger(data.total_commits) || data.total_commits !== data.commits.length)
  ) {
    throw new BranchCheckError("commitRangeTruncated");
  }
  const commits = data.commits.map((raw) => {
    const sha = recordObject(raw, "commitMalformed").sha;
    if (!isCommitSha(sha)) throw new BranchCheckError("commitMalformed");
    return sha;
  });
  if (new Set(commits).size !== commits.length) throw new BranchCheckError("commitMalformed");
  if (commits.at(-1) !== head) throw new BranchCheckError("commitRangeChanged");
  return commits;
}
