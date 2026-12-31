/** Refresh the review queue from the run's tracked targets and save its visible decisions. */
import { BRANCH_CHECK_REASONS, BranchCheckError, evidenceChanged } from "./branch_target.ts";
import { issueKey, type IssueRef } from "./discovery.ts";
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import {
  type PullRequestReading,
  type QueueItemDecision,
  type QueueItemEvidence,
  reviewQueue,
  type SavedQueue,
  savedReading,
} from "./review_queue.ts";
import {
  availableQueueItems,
  type DirectorOptions,
  needsWork,
  orderedQueueDigest,
  queueLimitAuthorized,
  queueQuestions,
  reconcileWorkerNotices,
  recordQueueSnapshot,
  recoverTerminalPermissions,
  refreshPullRequestRun,
  unheldQueueItems,
} from "./run.ts";
import {
  bindIssuePr,
  findIssuePrs,
  type IssuePrLink,
  savedLinks,
  stillSelected,
} from "./issue_pr_links.ts";
import type { PrHistoryReader } from "./pr_history.ts";
import { readRun } from "./store.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import { hasBlockingQuestion, isActive, type RunRecord, sameCoordinator } from "./record.ts";
import { workerChecks } from "./worker_notices.ts";

export interface QueueSource {
  /** Use the owning handoff's checks, never the normal queue's competing-claim exemption. */
  stoppedHandoffs?: () => import("./pr_handoff.ts").PrHandoffSource;
  pullRequests?: PullRequestSource;
  issueHistory?: () => PrHistoryReader;
  /** Read current refs, ancestry, repository version rules, checks, signed findings and ownership. */
  inspect(
    repository: string,
    number: number,
    issues?: import("./discovery.ts").IssueRef[],
    finish?: { key: string; handoffId: string },
  ): Promise<QueueItemEvidence>;
  /**
   * Give a check, changing nothing, of whether any worker could start this item's action now. It
   * can run again for the same evidence. The options' estimate counts only for the item that the
   * command names as its own. Without this check an ordered run starts only its oldest item.
   */
  startCheck?(item: QueueItemEvidence, own?: boolean): () => Promise<StartCheck>;
}

export type StartCheck =
  | { status: "startable" }
  /** Nothing the coordinator does by itself would start it now, so the next item may start. */
  | { status: "cannot-start"; reason: string }
  /** The coordinator must finish this step before newer items may start. */
  | { status: "needs-step"; reason: string };

const CHANGED = {
  status: "needs-step",
  reason: "it changed during this start; refresh the queue again",
} satisfies StartCheck;

const itemKey = (repository: string, number: number) => `${repository.toLowerCase()}#${number}`;

/** Run one check, keeping any failure's details out of its reason. */
async function safely(check: () => Promise<StartCheck>): Promise<StartCheck> {
  try {
    return await check();
  } catch (error) {
    if (evidenceChanged(error)) return CHANGED;
    return {
      status: "cannot-start",
      reason: error instanceof DirectorRefusal
        ? error.message
        : "The evidence needed to start it is unreadable",
    };
  }
}

/** Mark, oldest first, each available item that cannot start now, up to the first that can. */
async function markUnstartable(
  record: RunRecord,
  items: QueueItemDecision[],
  evidence: readonly QueueItemEvidence[],
  startCheck: NonNullable<QueueSource["startCheck"]>,
): Promise<void> {
  for (const item of availableQueueItems(record, items)) {
    const key = itemKey(item.repository, item.number);
    const facts = evidence.find(({ pullRequest }) =>
      itemKey(pullRequest.repository, pullRequest.number) === key
    );
    if (!facts) return;
    const result = await safely(startCheck(facts));
    if (result.status === "startable") return;
    item.reason = `${
      result.status === "needs-step" ? "Before this or a newer one starts" : "Cannot start now"
    }: ${result.reason}`;
    if (result.status === "needs-step") return;
    item.cannotStart = true;
  }
}

/** The live checks of one start: read the evidence just before the claim, repeat under its lock. */
export interface LiveStarts {
  /** Read this item and every older one nobody holds again; return this item's evidence. */
  reread(repository: string, number: number, checkTarget?: boolean): Promise<QueueItemEvidence>;
  /** Check an item against that evidence and the current places, allowances and owners. */
  check(repository: string, number: number): Promise<StartCheck | undefined>;
}

/** Refresh an ordered run for one start and give the live checks that its claim needs. */
export async function refreshForStart(
  runId: string,
  source: QueueSource,
  options: DirectorOptions = {},
): Promise<LiveStarts> {
  const { items } = await refreshReviewQueue(runId, source, undefined, options);
  const checks = new Map<string, () => Promise<StartCheck>>();
  return {
    async reread(repository, number, checkTarget = false) {
      checks.clear();
      const saved = await readRun(runId, options);
      if (!("record" in saved)) {
        throw new DirectorRefusal("unreadable", "The refreshed run cannot be read");
      }
      const last = items.findIndex((item) =>
        itemKey(item.repository, item.number) === itemKey(repository, number)
      );
      const older = unheldQueueItems(saved.record, items.slice(0, Math.max(last, 0)));
      const targets = [...older, { repository, number }];
      const reads = await inspectAll(source, targets);
      for (const [index, target] of targets.entries()) {
        const key = itemKey(target.repository, target.number);
        const check = itemCheck(source, saved.record, key, reads[index], index === older.length);
        checks.set(key, () => safely(check));
        // Read what the check needs from GitHub now, so that the claim holds its lock briefly.
        if (index < older.length || checkTarget) await checks.get(key)!();
      }
      const own = reads[reads.length - 1];
      if (own.status === "rejected") {
        throw evidenceChanged(own.reason)
          ? new DirectorRefusal("conflict", `The pull request cannot start: ${CHANGED.reason}`)
          : own.reason;
      }
      // An estimate was made for the work that the refresh found, so other work needs a new one.
      if (
        options.allowanceMinimums &&
        reviewQueue([own.value]).items[0].action !== items[last]?.action
      ) {
        throw new DirectorRefusal("conflict", `The pull request cannot start: ${CHANGED.reason}`);
      }
      return own.value;
    },
    async check(repository, number) {
      return await checks.get(itemKey(repository, number))?.();
    },
  };
}

/** The check of one item for the evidence just read, whatever the queue decided earlier. */
function itemCheck(
  source: QueueSource,
  record: RunRecord,
  key: string,
  read: PromiseSettledResult<QueueItemEvidence>,
  own: boolean,
): () => Promise<StartCheck> {
  if (read.status === "rejected") return () => Promise.reject(read.reason);
  const tracked = record.pullRequests?.find(({ pullRequest }) =>
    itemKey(pullRequest.repository, pullRequest.number) === key
  );
  if (!tracked || !matchesTracked(tracked, read.value)) {
    return () => Promise.resolve(CHANGED);
  }
  const decision = reviewQueue([read.value]).items[0];
  if (!needsWork(decision)) {
    return () => Promise.resolve({ status: "cannot-start", reason: decision.reason });
  }
  return source.startCheck?.(read.value, own) ??
    (() => Promise.resolve({ status: "needs-step", reason: "no live check can pass over it" }));
}

type Target = { repository: string; number: number };

/** Read the evidence of several pull requests, four at a time. */
async function inspectAll(
  source: QueueSource,
  targets: readonly Target[],
  issuesFor?: (key: string) => import("./discovery.ts").IssueRef[],
): Promise<PromiseSettledResult<QueueItemEvidence>[]> {
  const reads: PromiseSettledResult<QueueItemEvidence>[] = new Array(targets.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, async () => {
    while (cursor < targets.length) {
      const index = cursor++, { repository, number } = targets[index];
      try {
        reads[index] = {
          status: "fulfilled",
          value: await source.inspect(repository, number, issuesFor?.(itemKey(repository, number))),
        };
      } catch (reason) {
        reads[index] = { status: "rejected", reason };
      }
    }
  }));
  return reads;
}

/** Whether evidence describes the state and commits that the run tracks for its pull request. */
const matchesTracked = (
  { pullRequest, baseTip }: NonNullable<RunRecord["pullRequests"]>[number],
  item: QueueItemEvidence,
) =>
  pullRequest.state === item.pullRequest.state && pullRequest.head === item.pullRequest.head &&
  pullRequest.baseBranch === item.pullRequest.baseBranch && baseTip === item.currentBaseTip;

function safeFailureReason(reason: unknown): string {
  if (
    reason instanceof BranchCheckError &&
    Object.hasOwn(BRANCH_CHECK_REASONS, reason.code)
  ) {
    return BRANCH_CHECK_REASONS[reason.code];
  }
  return "Current PR evidence is unreadable";
}

/** The limit that the saved queue has. */
function savedQueueLimit(record: RunRecord): number | null {
  const priorQueue = record.reviewQueue;
  let storedLimit: number | null = 4;
  if (priorQueue !== undefined) {
    if (
      !priorQueue || typeof priorQueue !== "object" || Array.isArray(priorQueue) ||
      !("limit" in priorQueue)
    ) throw new DirectorRefusal("unreadable", "Saved queue limit is unreadable");
    const stored = (priorQueue as { limit: unknown }).limit;
    if (stored !== null && (!Number.isSafeInteger(stored) || (stored as number) < 0)) {
      throw new DirectorRefusal("unreadable", "Saved queue limit is unreadable");
    }
    storedLimit = stored as number | null;
  }
  return storedLimit;
}

/**
 * Read the live pull requests of a run and judge its queue. Nothing is saved and no lock is taken, so
 * that a start can ask the same while it holds the locks.
 */
async function inspectReviewQueue(
  record: RunRecord,
  source: QueueSource,
  effectiveLimit: number | null,
  readAt: string,
  options: DirectorOptions,
  /** An issue whose pull requests are searched for even when the run did not select it itself. */
  issue?: IssueRef,
  obstacles?: ReadonlyMap<string, string>,
) {
  const targets = new Map<string, { repository: string; number: number }>();
  const knownClosed = new Map<string, "closed" | "merged">();
  const expected = new Map((record.pullRequests ?? []).map((item) => [
    `${item.pullRequest.repository.toLowerCase()}#${item.pullRequest.number}`,
    item,
  ]));
  const inFlight = new Set<string>();
  for (const assignment of record.assignments) {
    if (!assignment.pullRequest) continue;
    const target = { repository: assignment.repository, number: assignment.pullRequest.number };
    const key = `${target.repository.toLowerCase()}#${target.number}`;
    if (assignment.prAction?.linkedIssues) {
      if (!isActive(assignment)) continue;
      inFlight.add(key);
    }
    targets.set(key, target);
  }
  for (const item of record.pullRequests ?? []) {
    const pr = item.pullRequest;
    const key = `${pr.repository.toLowerCase()}#${pr.number}`;
    targets.set(key, { repository: pr.repository, number: pr.number });
    if (pr.state !== "open") knownClosed.set(key, pr.state);
  }
  // Preserve the last associations of legacy reservations until reconciliation verifies them.
  const older = new Set(
    record.scope.kind === "prs"
      ? []
      : record.repairCheckouts?.filter((claim) =>
        claim.status === "created" && claim.linkedIssues === undefined
      ).map((claim) => itemKey(claim.repository, claim.number)),
  );
  const previous = new Map<string, IssuePrLink>();
  for (const link of savedLinks(record)) {
    const key = itemKey(link.repository, link.number);
    // A known change of selection ends the link once its handoff stops.
    // A missing history result alone must still be checked against the PR.
    if (
      older.has(key) || inFlight.has(key) || !record.selectedIssueRefs ||
      stillSelected(record, link)
    ) {
      previous.set(key, link);
    }
  }
  const { candidates, holds } = source.issueHistory && record.scope.kind !== "prs"
    ? await findIssuePrs(record, source.issueHistory(), issue ? [issue] : [])
    : { candidates: new Map<string, { issues: IssueRef[]; entry: never }>(), holds: [] };
  const issueLinks: IssuePrLink[] = [];
  for (const [key, { entry }] of candidates) {
    targets.set(key, { repository: entry.repository, number: entry.number });
  }
  // Missing history is not closure. Verify the old PR directly before dropping a link.
  for (const [key, link] of previous) {
    targets.set(key, { repository: link.repository, number: link.number });
  }
  const references = [...targets.values()];
  const open = references.filter((target) => {
    const key = itemKey(target.repository, target.number);
    return candidates.has(key) || !knownClosed.has(key);
  });
  const openReads = await inspectAll(source, open, (key) => candidates.get(key)?.issues ?? []);
  const reads = references.map((target) =>
    openReads[open.indexOf(target)] as typeof openReads[number] | undefined
  );
  const evidence: QueueItemEvidence[] = [];
  const unreadable: QueueItemDecision[] = [];
  const verifiedReads = new Map<string, QueueItemEvidence>(), conflicting = new Set<string>();
  reads.forEach((read, index) => {
    const target = references[index];
    const url = `https://github.com/${target.repository}/pull/${target.number}`;
    const key = `${target.repository.toLowerCase()}#${target.number}`;
    const closed = knownClosed.get(key);
    const prior = expected.get(key);
    const last = previous.get(key);
    const retain = () => {
      if (last) issueLinks.push({ ...last, unverified: true });
    };
    if (closed && !candidates.has(key)) {
      if (inFlight.has(key) || older.has(key)) retain();
      unreadable.push({ ...target, url, action: "closed", reason: closed });
    } else if (
      read?.status === "fulfilled" && read.value?.pullRequest?.number === target.number &&
      read.value.pullRequest.repository?.toLowerCase() === target.repository.toLowerCase() &&
      (!prior ||
        matchesTracked(prior, read.value))
    ) {
      verifiedReads.set(key, read.value);
      const candidate = candidates.get(key);
      const link = candidate && bindIssuePr(candidate, read.value);
      if (
        older.has(key) && last && (!link ||
          !last.issues.every((issue) =>
            link.issues.some((ref) => issueKey(issue) === issueKey(ref))
          ))
      ) {
        retain();
        unreadable.push({
          ...target,
          url,
          action: "blocked",
          reason: "The reserved repair's previous issue links need verification",
        });
        return;
      }
      if (inFlight.has(key) && read.value.pullRequest.state !== "open") retain();
      // Keep the original target for the guarded post and finish checks. Discovery
      // takes over again on the first refresh after the handoff ends.
      if (inFlight.has(key) && read.value.pullRequest.state === "open") {
        if (
          last && link && last.head === link.head && last.baseTip === link.baseTip &&
          last.headBranch === link.headBranch && last.baseBranch === link.baseBranch &&
          last.headRepository === link.headRepository && last.draft === link.draft &&
          last.issues.every((issue) => link.issues.some((ref) => issueKey(ref) === issueKey(issue)))
        ) issueLinks.push(last);
        else retain();
        unreadable.push({ ...target, url, action: "active", reason: "Existing linked handoff" });
        return;
      }
      if (link) issueLinks.push(link);
      else if (read.value.pullRequest.state === "open" && (candidate || last)) retain();
      if (
        (candidate && !link) ||
        (previous.has(key) && !link && read.value.pullRequest.state === "open")
      ) {
        unreadable.push({
          ...target,
          url,
          action: "blocked",
          reason: "The issue link or pull request changed during queue refresh",
        });
      } else evidence.push(read.value);
    } else {
      retain();
      // Reads that contradict each other, open history, or the checkout of a repair say that the
      // refs moved or the PR reopened. A plain failed read with no contrary evidence says nothing.
      if (
        candidates.has(key) ||
        (read && (read.status === "fulfilled" || evidenceChanged(read.reason) ||
          (read.reason instanceof BranchCheckError &&
            read.reason.code === "repairCheckoutBaseChanged")))
      ) {
        conflicting.add(key);
      }
      unreadable.push({
        ...target,
        url,
        action: "blocked",
        reason: read?.status === "rejected"
          ? safeFailureReason(read.reason)
          : "Pull request references changed during queue refresh",
      });
    }
  });
  const evaluated = reviewQueue(evidence, effectiveLimit);
  const ordered = record.scope.kind === "prs" && record.scope.order === "oldest-first";
  for (const item of evaluated.items) {
    const key = `pr:${item.repository}#${item.number}`;
    const hold = ordered &&
      record.recoveryHolds?.some((entry) => entry.toLowerCase() === key.toLowerCase());
    // Outside an ordered queue a finished pull request still waits only for Josh's merge.
    const question = (ordered || needsWork(item) || item.action === "resume-author") &&
      hasBlockingQuestion(record, key, []);
    if (item.action !== "closed" && item.action !== "active" && (hold || question)) {
      if (item.action === "ready") evaluated.ready--;
      if (hold && item.action !== "blocked") evaluated.uncertain++;
      item.action = "blocked";
      item.reason = hold
        ? "Restart reconciliation holds this pull request"
        : "A pending decision blocks this pull request";
    }
  }
  const refreshedAt = (options.now?.() ?? new Date()).toISOString();
  const readings = references.flatMap((target): PullRequestReading[] => {
    const key = itemKey(target.repository, target.number), read = verifiedReads.get(key);
    const state = read?.pullRequest.state ??
      (conflicting.has(key) ? "open" : knownClosed.get(key));
    if (!state) {
      return [savedReading(record.reviewQueue as SavedQueue | undefined, target) ?? []].flat();
    }
    const { head, baseBranch } = read?.pullRequest ?? {}, baseTip = read?.currentBaseTip;
    return [{
      ...target,
      state,
      ...(head ? { head } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(baseTip ? { baseTip } : {}),
      readAt,
      refreshedAt,
    }];
  });
  const checks = workerChecks(record);
  for (const item of [...evaluated.items, ...unreadable]) {
    const key = `pr:${item.repository}#${item.number}`.toLowerCase();
    const check = checks.find((entry) => entry.key.toLowerCase() === key) ??
      checks.find((entry) => entry.pullRequest?.toLowerCase() === key);
    if (check && item.action === "active") {
      const obstacle = obstacles?.get(check.key.toLowerCase());
      item.reason = obstacle
        ? obstacle + ". Recheck on new evidence or the next observation."
        : check.nextCheck;
    }
  }
  const uncertain = evaluated.uncertain +
    unreadable.filter((item) => item.action === "blocked").length;
  const result = {
    items: [...evaluated.items, ...unreadable],
    ...(issueLinks.length ? { issueLinks } : {}),
    ...(holds.length ? { issueLinkHolds: holds } : {}),
    ready: evaluated.ready,
    uncertain,
    mayAssignNewIssues: effectiveLimit === null || evaluated.ready + uncertain < effectiveLimit,
  };
  if (record.scope.kind === "prs" && record.scope.order === "oldest-first") {
    const rank = new Map((record.pullRequests ?? []).map((item, index) => [
      `${item.pullRequest.repository.toLowerCase()}#${item.pullRequest.number}`,
      index,
    ]));
    result.items.sort((a, b) =>
      (rank.get(`${a.repository.toLowerCase()}#${a.number}`) ?? Infinity) -
      (rank.get(`${b.repository.toLowerCase()}#${b.number}`) ?? Infinity)
    );
    if (source.startCheck) {
      await markUnstartable(
        record,
        result.items,
        evidence,
        (item) => source.startCheck!(item),
      );
    }
  }
  const linked = [...candidates.values()].flatMap(({ issues }) => issues);
  return { result, references, reads, readings, refreshedAt, checks, linked };
}

/**
 * What the live review queue says about new work on an issue, without saving it: why the work may not
 * start, and the readings that say which other reviews still hold an allowance. A pull request that
 * may already do this work stops it, however short the queue is.
 */
export async function judgeIssueStart(
  record: RunRecord,
  issue: IssueRef,
  source: QueueSource,
  options: DirectorOptions = {},
): Promise<{ refusal?: string; readings?: PullRequestReading[] }> {
  const limit = savedQueueLimit(record);
  const refusal = "The review queue is at its limit or unreadable";
  if (!record.reviewQueue || (limit !== 4 && !queueLimitAuthorized(record, limit))) {
    return { refusal };
  }
  const readAt = (options.now?.() ?? new Date()).toISOString();
  const { result, readings, linked } = await inspectReviewQueue(
    record,
    source,
    limit,
    readAt,
    options,
    issue,
  );
  const key = issueKey(issue);
  if (
    [...linked, ...(result.issueLinks ?? []).flatMap(({ issues }) => issues)]
      .some((ref) => issueKey(ref) === key) ||
    result.issueLinkHolds?.some((hold) => hold.issue === key)
  ) {
    return {
      refusal: "An open pull request may already do this work; reconcile it first",
      readings,
    };
  }
  return result.mayAssignNewIssues ? { readings } : { refusal, readings };
}

export async function refreshReviewQueue(
  runId: string,
  source: QueueSource,
  limit: number | null | undefined = undefined,
  options: DirectorOptions = {},
): Promise<
  {
    items: QueueItemDecision[];
    issueLinks?: IssuePrLink[];
    issueLinkHolds?: { issue: string; reason: string }[];
    ready: number;
    uncertain: number;
    mayAssignNewIssues: boolean;
  }
> {
  const readAt = (options.now?.() ?? new Date()).toISOString();
  const identity = await verifyCoordinator(options);
  await reconcileWorkerNotices(runId, options);
  await recoverTerminalPermissions(runId, options);
  let saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    !sameCoordinator(saved.record.coordinator, identity)
  ) {
    throw new DirectorRefusal("unreadable", "The active owned run cannot be read");
  }
  const readUnder = saved.record.coordinator;
  const obstacles = new Map<string, string>();
  if (source.stoppedHandoffs) {
    for (const assignment of saved.record.assignments) {
      const handoff = assignment.handoffs.at(-1);
      if (
        !assignment.prAction || !handoff || assignment.status !== "dispatched" ||
        !handoff.outcome?.turnStatus || assignment.prAction.directReview ||
        assignment.continuation && assignment.continuation.outcome?.status !== "observed"
      ) continue;
      const { key } = assignment;
      const post = saved.record.reviewPosts?.find((post) => post.handoffId === handoff.id);
      if (
        assignment.skill === "pr-review" && post?.status !== "posted" &&
        (!handoff.notices?.length || post)
      ) {
        obstacles.set(
          key.toLowerCase(),
          "Verify the original review posting result or a refusal before posting",
        );
        continue;
      }
      try {
        const { finishPrHandoff } = await import("./pr_handoff.ts");
        await finishPrHandoff(runId, key, handoff.id, source.stoppedHandoffs(), {
          ...options,
          readUnder,
        }, true);
      } catch {
        obstacles.set(
          key.toLowerCase(),
          assignment.skill === "pr-review"
            ? "Verify the stopped reviewer, posting result, outstanding decisions and live references"
            : "Preserve the repair checkout and verify the worker, push, comment and any pending approval",
        );
      }
    }
    saved = await readRun(runId, options);
    if (
      !("record" in saved) || saved.record.status !== "active" ||
      JSON.stringify(saved.record.coordinator) !== JSON.stringify(readUnder)
    ) {
      throw new DirectorRefusal("conflict", "The coordinator changed during worker inspection");
    }
  }
  if (saved.record.scope.kind === "prs") {
    if (!source.pullRequests) {
      throw new DirectorRefusal("unreadable", "A fresh PR list is required");
    }
    await refreshPullRequestRun(runId, source.pullRequests, options);
    saved = await readRun(runId, options);
    if (!("record" in saved)) {
      throw new DirectorRefusal("unreadable", "The refreshed run cannot be read");
    }
  }
  const priorQueue = saved.record.reviewQueue;
  const storedLimit = savedQueueLimit(saved.record);
  const effectiveLimit = limit === undefined ? storedLimit : limit;
  if (
    (storedLimit !== 4 && !queueLimitAuthorized(saved.record, storedLimit)) ||
    (effectiveLimit !== storedLimit && !queueLimitAuthorized(saved.record, effectiveLimit))
  ) {
    throw new DirectorRefusal(
      "conflict",
      "Changing the queue limit requires Josh's recorded decision",
    );
  }
  const { result, references, reads, readings, refreshedAt, checks } = await inspectReviewQueue(
    saved.record,
    source,
    effectiveLimit,
    readAt,
    options,
    undefined,
    obstacles,
  );
  const invalidReceipts = (saved.record.reviewReceipts ?? []).filter((receipt) => {
    const index = references.findIndex((target) =>
      target.repository.toLowerCase() === receipt.repository.toLowerCase() &&
      target.number === receipt.number
    );
    if (index < 0) return false;
    const read = reads[index];
    if (read?.status !== "fulfilled" || !read.value) return false;
    const pr = read.value.pullRequest;
    if (
      !pr || typeof pr.repository !== "string" ||
      pr.repository.toLowerCase() !== receipt.repository.toLowerCase() ||
      pr.number !== receipt.number
    ) return false;
    if (pr.state === "closed" || pr.state === "merged") return true;
    return pr.state === "open" &&
      (typeof pr.head === "string" && /^[0-9a-f]{40}$/i.test(pr.head) && pr.head !== receipt.head ||
        typeof pr.baseBranch === "string" && pr.baseBranch !== receipt.baseBranch ||
        typeof read.value.currentBaseTip === "string" &&
          /^[0-9a-f]{40}$/i.test(read.value.currentBaseTip) &&
          read.value.currentBaseTip !== receipt.baseTip);
  }).map((receipt) => `${receipt.repository.toLowerCase()}#${receipt.number}`);
  const ordered = saved.record.scope.kind === "prs" && saved.record.scope.order === "oldest-first";
  const fingerprint = JSON.stringify({
    selectedIssueRefs: saved.record.selectedIssueRefs,
    pullRequests: saved.record.pullRequests,
    reviewReceipts: saved.record.reviewReceipts,
    repairCheckouts: saved.record.repairCheckouts,
    ...queueQuestions(saved.record),
    ...(ordered ? { recoveryHolds: saved.record.recoveryHolds } : {}),
    ...(checks.length ? { checks } : {}),
    assignments: saved.record.assignments.map((item) => ({
      key: item.key,
      status: item.status,
      pullRequest: item.pullRequest,
    })),
  });
  await recordQueueSnapshot(runId, {
    fingerprint,
    previousQueue: priorQueue,
    previousLimit: storedLimit,
    readUnder,
  }, {
    ...result,
    ...(saved.record.scope.kind === "prs" && saved.record.scope.order === "oldest-first"
      ? { orderedPullRequests: await orderedQueueDigest(saved.record) }
      : {}),
    invalidReceipts,
    readings,
    limit: effectiveLimit,
    readAt,
    refreshedAt,
  }, options);
  return result;
}
