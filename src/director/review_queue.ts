/** A fresh review queue is advisory; dispatch and guarded push recheck their own evidence. */
import type { PullRequest } from "./pull_requests.ts";
import { decideReview, type ReviewDecision, type ReviewEvidence } from "./review_decision.ts";
import { issueKey } from "./discovery.ts";

export interface QueueItemEvidence {
  /** Bind repeated observations to the same completed turns, even when the PR refs don't move. */
  publicationDigests?: string[];
  ownerRuns?: string[];
  pullRequest: PullRequest;
  draftAuthor?: import("./draft_author.ts").DraftAuthorProof;
  /** Read separately from PR metadata immediately before this decision. */
  currentBaseTip?: string;
  review?: ReviewEvidence;
  activeAuthor: boolean | null;
  repairInProgress: boolean | null;
  /** A saved, verified author has stopped with an unchanged worktree and may be resumed. */
  resumeAuthor?: boolean;
  obstacle?: string;
  /** A dependent claim remains held until its final base and independent review are reconciled. */
  dependentCondition?: "waiting" | "unknown";
  repairAccess: "allowed" | "denied" | "unknown";
  /** Fresh ancestry and repository-specific version checks, each bound to both current refs. */
  branch?: {
    head: string;
    baseBranch?: string;
    baseTip: string;
    reportedBase?: string;
    reportedBaseState?: "current" | "ancestor" | "unrelated" | "unknown";
    state: "current" | "behind" | "unknown";
  };
  version?: {
    head: string;
    baseBranch?: string;
    baseTip: string;
    state: "current" | "needs-bump" | "not-applicable" | "unknown";
  };
}

/**
 * What one read of a pull request showed, and when that read began and ended. An open one without
 * refs disagreed with another read, so no review is known to cover it.
 */
export interface PullRequestReading {
  repository: string;
  number: number;
  state: PullRequest["state"];
  head?: string;
  baseBranch?: string;
  /** The live tip of the target branch, when it could be read. */
  baseTip?: string;
  readAt?: string;
  refreshedAt?: string;
}

/** The part of a saved queue that says what its pull requests looked like. */
export interface SavedQueue {
  items?: Pick<QueueItemDecision, "repository" | "number" | "action" | "reason">[];
  /** The newest verified reading of each item. A refresh that could not read one keeps its last. */
  readings?: PullRequestReading[];
  readAt?: string;
  refreshedAt?: string;
}

/** A pull request's newest verified reading, also from a queue saved before readings were kept. */
export function savedReading(
  queue: SavedQueue | undefined,
  target: { repository: string; number: number },
): PullRequestReading | undefined {
  const same = (entry: { repository: string; number: number }) =>
    entry.number === target.number &&
    entry.repository.toLowerCase() === target.repository.toLowerCase();
  if (queue?.readings) return queue.readings.find(same);
  const item = queue?.items?.find(same);
  if (!item) return;
  const { repository, number } = item, { readAt, refreshedAt } = queue!;
  const dated = Date.parse(readAt ?? "") <= Date.parse(refreshedAt ?? "");
  // Only a queue that names the ending shows one. A closed pull request can reopen, so without the
  // time of its read it stays unresolved.
  const ended = item.action === "closed" &&
    (item.reason === "merged" || (item.reason === "closed" && dated));
  return {
    repository,
    number,
    state: ended ? item.reason as "merged" | "closed" : "open",
    ...(dated ? { readAt } : {}),
    ...(refreshedAt ? { refreshedAt } : {}),
  };
}

export interface QueueItemDecision {
  repository: string;
  number: number;
  url: string;
  action: ReviewDecision["kind"] | "repair-base" | "active" | "resume-author" | "closed";
  reason: string;
  /** In an ordered run: no worker could start this now, so the next item may. */
  cannotStart?: true;
}

export function reviewQueue(items: readonly QueueItemEvidence[], limit: number | null = 4): {
  items: QueueItemDecision[];
  ready: number;
  uncertain: number;
  mayAssignNewIssues: boolean;
} {
  if (!Array.isArray(items) || (limit !== null && (!Number.isSafeInteger(limit) || limit < 0))) {
    throw new Error("Invalid queue evidence or limit");
  }
  const seen = new Set<string>();
  const decisions: QueueItemDecision[] = [];
  let ready = 0;
  let unknown = 0;
  for (const item of items) {
    const pr = item?.pullRequest;
    if (!pr || !pr.repository || !Number.isSafeInteger(pr.number) || pr.number < 1) {
      throw new Error("Invalid queue target");
    }
    issueKey({ repo: pr.repository, number: pr.number });
    const key = `${pr.repository.toLowerCase()}#${pr.number}`;
    if (seen.has(key)) throw new Error("Duplicate queue target");
    seen.add(key);
    const target = {
      repository: pr.repository,
      number: pr.number,
      url: `https://github.com/${pr.repository}/pull/${pr.number}`,
    };
    if (pr.state === "closed" || pr.state === "merged") {
      decisions.push({ ...target, action: "closed", reason: pr.state });
      continue;
    }
    if (
      pr.state !== "open" || typeof item.activeAuthor !== "boolean" ||
      typeof item.repairInProgress !== "boolean"
    ) {
      unknown++;
      decisions.push({
        ...target,
        action: "blocked",
        reason: item.obstacle || "Ownership or state is unreadable",
      });
      continue;
    }
    if (item.resumeAuthor === true) {
      decisions.push({
        ...target,
        action: "resume-author",
        reason: "The verified author stopped; resume the same worker",
      });
      continue;
    }
    if (item.repairInProgress || item.activeAuthor) {
      decisions.push({
        ...target,
        action: "active",
        reason: item.obstacle ?? "Existing work remains underway",
      });
      continue;
    }
    if (!item.currentBaseTip || !/^[0-9a-f]{40}$/i.test(item.currentBaseTip)) {
      unknown++;
      decisions.push({ ...target, action: "blocked", reason: "The live base tip is unreadable" });
      continue;
    }
    if (
      !/^[0-9a-f]{40}$/i.test(pr.head) || !/^[0-9a-f]{40}$/i.test(pr.base) || !pr.baseBranch
    ) {
      unknown++;
      decisions.push({
        ...target,
        action: "blocked",
        reason: "Pull request commit evidence is unreadable",
      });
      continue;
    }
    const branch = item.branch, version = item.version;
    if (
      !branch || branch.head !== pr.head || branch.baseTip !== item.currentBaseTip ||
      (branch.baseBranch !== undefined && branch.baseBranch !== pr.baseBranch)
    ) {
      unknown++;
      decisions.push({
        ...target,
        action: "blocked",
        reason: "Branch ancestry evidence is unreadable",
      });
      continue;
    }
    if (pr.base !== item.currentBaseTip) {
      if (branch.reportedBaseState === "unrelated") {
        unknown++;
        decisions.push({
          ...target,
          action: "blocked",
          reason: "Reported base commit has unrelated history",
        });
        continue;
      }
      if (branch.reportedBase !== pr.base || branch.reportedBaseState !== "ancestor") {
        unknown++;
        decisions.push({
          ...target,
          action: "blocked",
          reason: "Reported base ancestry is unverified",
        });
        continue;
      }
    } else if (
      branch.reportedBase !== undefined &&
      (branch.reportedBase !== pr.base ||
        (branch.reportedBaseState !== undefined && branch.reportedBaseState !== "current"))
    ) {
      unknown++;
      decisions.push({
        ...target,
        action: "blocked",
        reason: "Reported base evidence disagrees with the live tip",
      });
      continue;
    }
    if (!["current", "behind"].includes(branch.state)) {
      unknown++;
      decisions.push({
        ...target,
        action: "blocked",
        reason: "Branch ancestry evidence is unreadable",
      });
      continue;
    }
    if (
      !version || version.head !== pr.head || version.baseTip !== item.currentBaseTip ||
      (version.baseBranch !== undefined && version.baseBranch !== pr.baseBranch) ||
      !["current", "needs-bump", "not-applicable"].includes(version.state)
    ) {
      unknown++;
      decisions.push({
        ...target,
        action: "blocked",
        reason: "Version evidence is unreadable",
      });
      continue;
    }
    if (branch.state === "behind" || version.state === "needs-bump") {
      decisions.push(
        typeof pr.headRepository !== "string" || !pr.headRepository.trim() ||
          item.repairAccess !== "allowed"
          ? { ...target, action: "blocked", reason: "Repair access is unavailable or unknown" }
          : {
            ...target,
            action: "repair-base",
            reason: branch.state === "behind"
              ? "The branch is behind its target"
              : "The repository requires a version bump",
          },
      );
      continue;
    }
    if (
      !item.review || item.review.head !== pr.head || item.review.baseTip !== item.currentBaseTip ||
      (item.review.baseBranch !== undefined && item.review.baseBranch !== pr.baseBranch)
    ) {
      unknown++;
      decisions.push({
        ...target,
        action: "blocked",
        reason: "Review evidence does not match current refs",
      });
      continue;
    }
    if (item.review.mergeable === "conflicting") {
      decisions.push(
        typeof pr.headRepository !== "string" || !pr.headRepository.trim() ||
          item.repairAccess !== "allowed"
          ? { ...target, action: "blocked", reason: "Repair access is unavailable or unknown" }
          : { ...target, action: "repair-base", reason: "The branch conflicts with its target" },
      );
      continue;
    }
    const decision = decideReview(item.review);
    if (
      (decision.kind === "fix-small" || decision.kind === "fix-implementer") &&
      (typeof pr.headRepository !== "string" || !pr.headRepository.trim() ||
        item.repairAccess !== "allowed")
    ) {
      decisions.push({
        ...target,
        action: "blocked",
        reason: "Repair access is unavailable or unknown",
      });
      continue;
    }
    if (decision.kind === "ready") {
      if (item.dependentCondition) {
        if (item.dependentCondition === "unknown") unknown++;
        decisions.push({
          ...target,
          action: "blocked",
          reason: item.dependentCondition === "waiting"
            ? "Dependent delivery conditions and the final comparison need reconciliation"
            : "Dependent delivery conditions are unreadable",
        });
        continue;
      }
      if (pr.baseBranch !== "dev" && pr.baseBranch !== "main") {
        decisions.push({
          ...target,
          action: "blocked",
          reason: `The target ${pr.baseBranch} must land and the final comparison needs review`,
        });
        continue;
      }
      ready++;
      decisions.push({
        ...target,
        action: "ready",
        reason: `Approved by ${decision.reviewer}${
          pr.draft ? "; draft awaits Josh's ready decision" : ""
        }`,
      });
    } else {
      if (decision.kind === "blocked") unknown++;
      decisions.push({ ...target, action: decision.kind, reason: decision.reason });
    }
  }
  return {
    items: decisions,
    ready,
    uncertain: unknown,
    mayAssignNewIssues: limit === null || ready + unknown < limit,
  };
}
