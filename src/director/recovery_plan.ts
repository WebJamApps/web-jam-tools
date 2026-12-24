/** Read-only fresh-plan check before releasing an existing issue worker's recovery hold. */
import { AGY_MODEL_FAMILIES, agyModelLabel } from "../../hooks/lib/check_agy_model.ts";
import { isSignedReviewBody } from "../fix-pr/review_findings.ts";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { type DirectorIssue, issueKey } from "./discovery.ts";
import {
  availableReviewer,
  CLAUDE_LABELS,
  CODEX_LABELS,
  supportedNewLaunch,
} from "./launch_models.ts";
import { checkIssueEligibility } from "./eligibility.ts";
import { pairAvailable, planDiscovery, type PlanEvidence } from "./plan.ts";
import { hasPostMergeManualStep } from "./readiness.ts";
import {
  activeAssignment,
  allowanceForWorker,
  assignmentAllowances,
  hasBlockingQuestion,
  isActive,
  prestartRefusalReason,
  type RunRecord,
} from "./record.ts";
import { modelIdentity } from "./model_identity.ts";
import { independentSelection, type PrHandoffSource, type PrSelection } from "./pr_handoff.ts";
import { type QueueItemDecision, reviewQueue } from "./review_queue.ts";
import type { Allowance } from "./operator_capacity.ts";
import type { Capacity } from "./quota.ts";
import type { DirectorOptions } from "./run.ts";
import { listRuns } from "./store.ts";
import type { PendingReservationRef } from "./terminal_capacity.ts";
import { matchesLink, savedLink } from "./issue_pr_links.ts";
import { discoveryScopeFor, restrictionAllows, splitTrackedWork } from "./urgent_selection.ts";

export function liveRecoveryPlan(
  runId: string,
  discover: DiscoveryProducer,
  plan: (pending?: PendingReservationRef) => Promise<PlanEvidence>,
  queue: { items: unknown[]; uncertain: number },
  capacity: (allowance: Allowance) => Promise<Capacity>,
  options: DirectorOptions = {},
  stale?: (assignment: NonNullable<ReturnType<typeof activeAssignment>>) => Promise<boolean>,
  readTracked?: (
    assignment: NonNullable<ReturnType<typeof activeAssignment>>,
  ) => Promise<{ issue: DirectorIssue; clear: boolean }>,
) {
  return async (record: RunRecord, key: string): Promise<boolean> => {
    if (
      record.scope.kind === "prs" || queue.uncertain !== 0 ||
      JSON.stringify((record.reviewQueue as { items?: unknown } | undefined)?.items) !==
        JSON.stringify(queue.items)
    ) return false;
    const assignment = activeAssignment(record, key);
    const latestHandoffId = assignment?.handoffs.at(-1)?.id;
    const routingIntent = assignment?.status === "intended" && latestHandoffId
      ? record.routingIntents?.find((intent) =>
        intent.assignment.toLowerCase() === key.toLowerCase() &&
        intent.handoffId === latestHandoffId &&
        (intent.status === "intended" || intent.status === "verified")
      )
      : undefined;
    const staleIntent = !routingIntent && assignment?.status === "intended" && latestHandoffId
      ? record.staleIntents?.find((intent) =>
        intent.assignment.toLowerCase() === key.toLowerCase() &&
        intent.handoffId === latestHandoffId &&
        (intent.status === "intended" || intent.status === "verified")
      )
      : undefined;
    const pending: PendingReservationRef | undefined = routingIntent && assignment
      ? {
        runId,
        key: assignment.key,
        handoffId: routingIntent.handoffId,
        routeId: routingIntent.id,
        worker: assignment.worker,
        reviewer: routingIntent.reviewer,
      }
      : staleIntent && assignment
      ? {
        runId,
        key: assignment.key,
        handoffId: staleIntent.handoffId,
        worker: assignment.worker,
      }
      : undefined;
    const scope = discoveryScopeFor(record.scope, record.approvals);
    const [snapshot, evidence, runs] = await Promise.all([
      discover(scope),
      plan(pending),
      listRuns(options),
    ]);
    if (
      runs.some((item) => !("record" in item)) ||
      runs.some((item) =>
        "record" in item && item.runId !== runId &&
        item.record.assignments.some((assignment) =>
          assignment.key.toLowerCase() === key.toLowerCase() && isActive(assignment)
        )
      )
    ) return false;
    const active = record.assignments.filter((item) => isActive(item) && item.targetKind !== "pr")
      .map((item) => item.key.toLowerCase());
    const tracked = splitTrackedWork(record.scope, snapshot, active);
    const rows = planDiscovery(snapshot, {
      ...evidence,
      active: [...new Set([...evidence.active, ...tracked.inside])],
    });
    if (!assignment) return true;
    // Keep a running worker observable even when a fresh launch is no longer allowed.
    const reviewer = routingIntent?.reviewer ?? assignment.issueReviewer;
    if (
      assignment.status === "intended" && (
        !supportedNewLaunch(assignment.worker.tool, assignment.worker.model) ||
        (reviewer !== undefined && !availableReviewer(reviewer))
      )
    ) return false;
    const outside = tracked.outside.includes(key.toLowerCase());
    if (
      assignment.targetKind === "pr" || assignment.skill !== "work-issue" ||
      (!outside && rows.find((row) => row.key === key.toLowerCase())?.status !== "active") ||
      (outside && (assignment.status !== "dispatched" || !readTracked))
    ) return false;
    const fresh = outside ? await readTracked!(assignment) : undefined;
    const issue = fresh?.issue ??
      snapshot.issues.find((item) => issueKey(item.ref) === key.toLowerCase());
    if (
      !issue || issueKey(issue.ref) !== key.toLowerCase() || issue.state !== "open" || issue.epic ||
      (outside
        ? !fresh?.clear
        : !snapshot.dependencyClear.some((item) => issueKey(item.ref) === key.toLowerCase())) ||
      issue.labels.includes("Blocked") ||
      (issue.labels.includes("Josh") && !hasPostMergeManualStep(issue.body))
    ) return false;
    const label = assignment.worker.tool === "codex"
      ? CODEX_LABELS[assignment.worker.model]
      : assignment.worker.tool === "claude-code"
      ? CLAUDE_LABELS[assignment.worker.model]
      : agyModelLabel(assignment.worker.model, AGY_MODEL_FAMILIES);
    const allowance = allowanceForWorker(assignment.worker);
    const modelLabels = loadModelLabels();
    const eligible = !!label && restrictionAllows(record.scope, label) &&
      checkIssueEligibility(issue.labels, modelLabels, label, false).eligible;
    const fallback = !eligible && assignment.status === "intended" && !!routingIntent &&
      routingIntent.status === "intended" && !!label && restrictionAllows(record.scope, label) &&
      issue.labels.filter((item) => modelLabels.has(item)).length === 1 &&
      issue.labels.includes("Opus") &&
      (evidence.choices[key.toLowerCase()] ?? []).some((choice) =>
        choice.worker === assignment.worker.model && choice.tool === assignment.worker.tool &&
        choice.effort === assignment.worker.effort && choice.reviewer === routingIntent.reviewer &&
        choice.eligible && choice.reviewerEligible &&
        pairAvailable(choice)
      );
    const triaged = !eligible && !fallback && assignment.status === "intended" && !!stale &&
      (evidence.choices[key.toLowerCase()] ?? []).some((choice) =>
        choice.worker === assignment.worker.model && choice.tool === assignment.worker.tool &&
        choice.effort === assignment.worker.effort && choice.eligible && choice.reviewerEligible &&
        pairAvailable(choice)
      ) && await stale(assignment);
    if (!label || !allowance || !(eligible || fallback || triaged)) return false;
    // A worker that never started can still wait for its review; one underway keeps its place.
    const needed = assignment.status === "intended"
      ? assignmentAllowances(assignment, routingIntent?.reviewer) ?? []
      : [];
    for (const name of new Set([allowance, ...needed])) {
      if (await capacity(name) !== "available") return false;
    }
    return true;
  };
}

/** Fail closed when remote reviews/comments match the target head or arrived during the attempt. */
export function hasRemoteActivitySinceAttempt(
  findings: unknown,
  intendedAt: string,
  head: string,
): boolean {
  if (!findings || typeof findings !== "object" || Array.isArray(findings)) return true;
  const raw = findings as Record<string, unknown>;
  if (!Array.isArray(raw.reviews) || !Array.isArray(raw.comments)) return true;
  const since = Date.parse(intendedAt);
  if (!Number.isFinite(since)) return true;
  for (const entry of raw.reviews) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
    const row = entry as Record<string, unknown>;
    const commit = row.commit && typeof row.commit === "object" && !Array.isArray(row.commit)
      ? (row.commit as Record<string, unknown>).oid
      : undefined;
    if (typeof commit !== "string" || typeof row.body !== "string") return true;
    if (commit === head && isSignedReviewBody(row.body)) return true;
    const submitted = typeof row.submittedAt === "string" ? Date.parse(row.submittedAt) : NaN;
    if (!Number.isFinite(submitted) || submitted >= since) return true;
  }
  for (const entry of raw.comments) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
    const row = entry as Record<string, unknown>;
    const stamp = typeof row.createdAt === "string"
      ? row.createdAt
      : typeof row.submittedAt === "string"
      ? row.submittedAt
      : "";
    const created = Date.parse(stamp);
    if (!Number.isFinite(created) || created >= since) return true;
  }
  return false;
}

/** Retire a proven failed review when a verified target advance now requires repair. */
export function liveObsoletePrRecoveryPlan(
  source: PrHandoffSource,
  queue: { items: readonly QueueItemDecision[]; uncertain: number },
): (record: RunRecord, key: string) => Promise<boolean> {
  return async (record, key) => {
    if (
      JSON.stringify((record.reviewQueue as { items?: unknown } | undefined)?.items) !==
        JSON.stringify(queue.items) ||
      !source.pullRequests || !source.baseAdvanced ||
      activeAssignment(record, key)
    ) return false;
    const latest = record.assignments.findLast((item) =>
      item.key.toLowerCase() === key.toLowerCase()
    );
    const action = latest?.prAction, handoff = latest?.handoffs.at(-1);
    if (
      !latest || latest.status !== "failed" || latest.targetKind !== "pr" ||
      latest.skill !== "pr-review" || !action || action.action !== "review" || !handoff ||
      !latest.pullRequest || !prestartRefusalReason(latest) ||
      hasBlockingQuestion(record, key, assignmentAllowances(latest))
    ) return false;
    const { repository, number } = latest;
    if (
      record.repairCheckouts?.some((claim) =>
        !["consumed", "cancelled"].includes(claim.status) &&
        claim.repository.toLowerCase() === repository.toLowerCase() && claim.number === number
      ) || record.reviewPosts?.some((post) =>
        post.handoffId === handoff.id ||
        (post.key.toLowerCase() === key.toLowerCase() && post.head === action.head)
      ) ||
      record.reviewReceipts?.some((receipt) =>
        receipt.repository.toLowerCase() === repository.toLowerCase() &&
        receipt.number === number &&
        receipt.head === action.head
      )
    ) return false;
    if (record.scope.kind === "prs") {
      if (record.scope.repository.toLowerCase() !== repository.toLowerCase()) return false;
    } else {
      const owners = record.assignments.filter((item) =>
        item.targetKind !== "pr" && item.repository.toLowerCase() === repository.toLowerCase() &&
        item.pullRequest?.number === number
      );
      if ((!owners.length && !savedLink(record, repository, number)) || owners.some(isActive)) {
        return false;
      }
    }
    const queued = queue.items.find((item) =>
      item.repository.toLowerCase() === repository.toLowerCase() && item.number === number
    );
    if (queued?.action !== "repair-base") return false;
    try {
      const prs = source.pullRequests;
      const before = await prs.read(repository, number);
      const tip = await prs.baseTip(repository, action.baseBranch);
      if (
        before.repository.toLowerCase() !== repository.toLowerCase() || before.number !== number ||
        before.state !== "open" || before.head !== action.head ||
        before.baseBranch !== action.baseBranch ||
        !before.headBranch ||
        before.headRepository?.toLowerCase() !== repository.toLowerCase() || tip === action.baseTip
      ) return false;
      if (record.scope.kind === "prs") {
        const tracked = record.pullRequests?.find((item) =>
          item.pullRequest.repository.toLowerCase() === repository.toLowerCase() &&
          item.pullRequest.number === number
        );
        if (
          !tracked || tracked.obstacle || tracked.pullRequest.state !== "open" ||
          tracked.pullRequest.head !== action.head ||
          tracked.pullRequest.baseBranch !== action.baseBranch ||
          (tracked.pullRequest.headBranch !== undefined &&
            tracked.pullRequest.headBranch !== before.headBranch) ||
          tracked.pullRequest.headRepository?.toLowerCase() !==
            before.headRepository.toLowerCase() ||
          tracked.baseTip !== tip
        ) return false;
      }
      await source.baseAdvanced(repository, action.baseTip, tip);
      const item = await source.inspect(repository, number);
      if (
        item.pullRequest.repository.toLowerCase() !== repository.toLowerCase() ||
        item.pullRequest.number !== number || item.pullRequest.state !== "open" ||
        item.pullRequest.head !== action.head ||
        item.pullRequest.baseBranch !== action.baseBranch ||
        item.pullRequest.base !== before.base ||
        item.pullRequest.headBranch !== before.headBranch ||
        item.pullRequest.headRepository !== before.headRepository ||
        item.pullRequest.draft !== before.draft ||
        item.currentBaseTip !== tip || item.activeAuthor !== false ||
        item.repairInProgress !== false ||
        item.branch?.head !== action.head || item.branch.baseTip !== tip ||
        item.branch.state !== "behind" ||
        reviewQueue([item]).items[0]?.action !== "repair-base" || !item.review ||
        item.review.head !== action.head || item.review.baseBranch !== action.baseBranch ||
        item.review.baseTip !== tip ||
        hasRemoteActivitySinceAttempt(item.review.findings, handoff.intendedAt, action.head)
      ) return false;
      if (
        await source.checkout(repository, action.worktree, action.head, "pr-review") !==
          action.worktreeDigest
      ) return false;
      const after = await prs.read(repository, number);
      const afterTip = await prs.baseTip(repository, action.baseBranch);
      return after.repository.toLowerCase() === repository.toLowerCase() &&
        after.number === number &&
        after.state === "open" && after.head === action.head &&
        after.baseBranch === action.baseBranch &&
        after.base === before.base && after.headBranch === before.headBranch &&
        after.headRepository === before.headRepository && after.draft === before.draft &&
        afterTip === tip;
    } catch {
      return false;
    }
  };
}

/** Read-only live-queue check before clearing a proven failed PR launch hold. */
export function livePrRecoveryPlan(
  runId: string,
  source: PrHandoffSource,
  queue: { items: readonly QueueItemDecision[]; uncertain: number },
  options: DirectorOptions = {},
): (record: RunRecord, key: string) => Promise<boolean> {
  return async (record: RunRecord, key: string): Promise<boolean> => {
    if (
      JSON.stringify((record.reviewQueue as { items?: unknown } | undefined)?.items) !==
        JSON.stringify(queue.items)
    ) return false;
    const current = activeAssignment(record, key);
    const latest = current ??
      record.assignments.findLast((item) => item.key.toLowerCase() === key.toLowerCase());
    const action = latest?.prAction;
    const handoff = latest?.handoffs.at(-1);
    if (
      !latest || latest.targetKind !== "pr" || !action || !latest.pullRequest ||
      action.launchConsumed === true || latest.continuation || latest.worker.sessionRef ||
      !handoff || !prestartRefusalReason(latest) ||
      !["pr-review", "fix-pr"].includes(latest.skill)
    ) return false;
    const { repository, number } = latest;
    const runs = await listRuns(options);
    if (runs.some((item) => !("record" in item))) return false;
    if (
      runs.some((item) =>
        "record" in item && item.runId !== runId &&
        (item.record.assignments.some((assignment) =>
          isActive(assignment) &&
          assignment.repository.toLowerCase() === repository.toLowerCase() &&
          assignment.pullRequest?.number === number
        ) ||
          item.record.repairCheckouts?.some((claim) =>
            !["consumed", "cancelled"].includes(claim.status) &&
            claim.repository.toLowerCase() === repository.toLowerCase() &&
            claim.number === number
          ))
      )
    ) return false;
    if (
      record.repairCheckouts?.some((claim) =>
        !["consumed", "cancelled"].includes(claim.status) &&
        claim.repository.toLowerCase() === repository.toLowerCase() &&
        claim.number === number
      )
    ) return false;
    if (record.scope.kind === "prs") {
      if (record.scope.repository.toLowerCase() !== repository.toLowerCase()) return false;
      const tracked = record.pullRequests?.find((item) =>
        item.pullRequest.repository.toLowerCase() === repository.toLowerCase() &&
        item.pullRequest.number === number
      );
      if (
        !tracked || tracked.obstacle || tracked.pullRequest.state !== "open" ||
        tracked.pullRequest.head !== action.head ||
        tracked.pullRequest.baseBranch !== action.baseBranch || tracked.baseTip !== action.baseTip
      ) return false;
    } else {
      const linked = matchesLink(record, repository, number, action) ||
        record.assignments.some((item) =>
          item.targetKind !== "pr" &&
          item.repository.toLowerCase() === repository.toLowerCase() &&
          item.pullRequest?.number === number
        );
      const activeIssueOwner = record.assignments.some((item) =>
        item.targetKind !== "pr" && isActive(item) &&
        item.repository.toLowerCase() === repository.toLowerCase() &&
        item.pullRequest?.number === number
      );
      if (!linked || activeIssueOwner) return false;
    }
    if (hasBlockingQuestion(record, key, assignmentAllowances(latest))) return false;
    if (
      record.reviewPosts?.some((post) =>
        post.handoffId === handoff.id ||
        (post.key.toLowerCase() === key.toLowerCase() && post.head === action.head &&
          post.baseTip === action.baseTip &&
          (post.baseBranch === undefined || post.baseBranch === action.baseBranch))
      )
    ) return false;
    if (
      latest.skill === "pr-review" &&
      record.reviewReceipts?.some((receipt) =>
        receipt.repository.toLowerCase() === repository.toLowerCase() &&
        receipt.number === number && receipt.head === action.head &&
        receipt.baseTip === action.baseTip &&
        (receipt.baseBranch === undefined || receipt.baseBranch === action.baseBranch)
      )
    ) return false;
    const queueItem = queue.items.find((item) =>
      item.repository.toLowerCase() === repository.toLowerCase() && item.number === number
    );
    if (
      !queueItem ||
      (current
        ? !["active", action.action].includes(queueItem.action)
        : queueItem.action !== action.action)
    ) return false;
    const skill = latest.skill as PrSelection["skill"];
    try {
      if (source.pullRequests) {
        const beforePr = await source.pullRequests.read(repository, number);
        const beforeTip = await source.pullRequests.baseTip(repository, action.baseBranch);
        if (
          beforePr.repository.toLowerCase() !== repository.toLowerCase() ||
          beforePr.number !== number || beforePr.state !== "open" ||
          beforePr.head !== action.head || beforePr.baseBranch !== action.baseBranch ||
          beforeTip !== action.baseTip
        ) return false;
      }
      const item = await source.inspect(repository, number);
      if (
        item.pullRequest.repository.toLowerCase() !== repository.toLowerCase() ||
        item.pullRequest.number !== number || item.pullRequest.state !== "open" ||
        item.pullRequest.head !== action.head ||
        item.pullRequest.baseBranch !== action.baseBranch ||
        item.currentBaseTip !== action.baseTip ||
        item.activeAuthor !== false || item.repairInProgress !== false
      ) return false;
      const decision = reviewQueue([item]).items[0];
      if (decision.action !== action.action) return false;
      if (skill === "pr-review" && !item.review) return false;
      if (
        item.review &&
        hasRemoteActivitySinceAttempt(item.review.findings, handoff.intendedAt, action.head)
      ) return false;
      const digest = await source.checkout(repository, action.worktree, action.head, skill);
      if (digest !== action.worktreeDigest) return false;
      const selection = await source.select(repository, number, latest.worker, skill);
      if (
        !selection || selection.eligible !== true || selection.workerSettingsVerified !== true ||
        selection.model !== latest.worker.model || selection.skill !== skill ||
        selection.action !== action.action || !independentSelection(latest.worker, selection) ||
        modelIdentity(selection.reviewer) !== modelIdentity(action.reviewer)
      ) return false;
      if (source.pullRequests) {
        const afterPr = await source.pullRequests.read(repository, number);
        const afterTip = await source.pullRequests.baseTip(repository, action.baseBranch);
        if (
          afterPr.repository.toLowerCase() !== repository.toLowerCase() ||
          afterPr.number !== number || afterPr.state !== "open" ||
          afterPr.head !== action.head || afterPr.baseBranch !== action.baseBranch ||
          afterTip !== action.baseTip
        ) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
}
