/** Refresh the review queue from the run's tracked targets and save its visible decisions. */
import { BRANCH_CHECK_REASONS, BranchCheckError } from "./branch_target.ts";
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { type QueueItemDecision, type QueueItemEvidence, reviewQueue } from "./review_queue.ts";
import {
  availableQueueItems,
  type DirectorOptions,
  holdingQuestions,
  orderedQueueDigest,
  queueLimitAuthorized,
  recordQueueSnapshot,
  recordStartEstimate,
  refreshPullRequestRun,
} from "./run.ts";
import { readRun } from "./store.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import { hasBlockingQuestion, type RunRecord } from "./record.ts";

export interface QueueSource {
  pullRequests?: PullRequestSource;
  /** Read current refs, ancestry, repository version rules, checks, signed findings and ownership. */
  inspect(repository: string, number: number): Promise<QueueItemEvidence>;
  /**
   * Give a check, changing nothing, of whether any worker could start this item's action now. It
   * can run again for the same evidence. Without it an ordered run starts only its oldest item.
   */
  startCheck?(item: QueueItemEvidence): () => Promise<StartCheck>;
}

/** Repeat the check that a refresh made of one item; nothing when it made none. */
export type LiveStarts = (repository: string, number: number) => Promise<StartCheck | undefined>;

export type StartCheck =
  | { status: "startable" }
  /** Nothing the coordinator does by itself would start it now, so the next item may start. */
  | { status: "cannot-start"; reason: string }
  /** The coordinator must finish this step before newer items may start. */
  | { status: "needs-step"; reason: string };

type StartChecks = Map<string, () => Promise<StartCheck>>;
const itemKey = (repository: string, number: number) => `${repository.toLowerCase()}#${number}`;

/** Mark, oldest first, each available item that cannot start now, up to the first that can. */
async function markUnstartable(
  record: RunRecord,
  items: QueueItemDecision[],
  evidence: readonly QueueItemEvidence[],
  source: Required<Pick<QueueSource, "startCheck">>,
  checks: StartChecks,
): Promise<void> {
  for (const item of availableQueueItems(record, items)) {
    const key = itemKey(item.repository, item.number);
    const facts = evidence.find(({ pullRequest }) =>
      itemKey(pullRequest.repository, pullRequest.number) === key
    );
    if (!facts) return;
    const run = source.startCheck(facts);
    const check = async (): Promise<StartCheck> => {
      try {
        return await run();
      } catch (error) {
        return {
          status: "cannot-start",
          reason: error instanceof DirectorRefusal
            ? error.message
            : "The evidence needed to start it is unreadable",
        };
      }
    };
    checks.set(key, check);
    const result = await check();
    if (result.status === "startable") return;
    item.reason = `${
      result.status === "needs-step" ? "Before this or a newer one starts" : "Cannot start now"
    }: ${result.reason}`;
    if (result.status === "needs-step") return;
    item.cannotStart = true;
  }
}

/** Refresh an ordered run for one start, keeping its live checks for the claim to repeat. */
export async function refreshForStart(
  runId: string,
  source: QueueSource,
  target: { repository: string; number: number; skill: "fix-pr" | "pr-review" },
  options: DirectorOptions = {},
): Promise<LiveStarts> {
  if (options.allowanceMinimums) {
    await recordStartEstimate(runId, target, options.allowanceMinimums, options);
  }
  const checks: StartChecks = new Map();
  await refreshReviewQueue(runId, source, undefined, options, checks);
  return async (repository, number) => await checks.get(itemKey(repository, number))?.();
}

function safeFailureReason(reason: unknown): string {
  if (
    reason instanceof BranchCheckError &&
    Object.hasOwn(BRANCH_CHECK_REASONS, reason.code)
  ) {
    return BRANCH_CHECK_REASONS[reason.code];
  }
  return "Current PR evidence is unreadable";
}

export async function refreshReviewQueue(
  runId: string,
  source: QueueSource,
  limit: number | null | undefined = undefined,
  options: DirectorOptions = {},
  checks: StartChecks = new Map(),
): Promise<
  { items: QueueItemDecision[]; ready: number; uncertain: number; mayAssignNewIssues: boolean }
> {
  const identity = await verifyCoordinator(options);
  let saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    saved.record.coordinator.sessionId !== identity.sessionId
  ) {
    throw new DirectorRefusal("unreadable", "The active owned run cannot be read");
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
  const targets = new Map<string, { repository: string; number: number }>();
  const knownClosed = new Map<string, "closed" | "merged">();
  const expected = new Map((saved.record.pullRequests ?? []).map((item) => [
    `${item.pullRequest.repository.toLowerCase()}#${item.pullRequest.number}`,
    item,
  ]));
  for (const assignment of saved.record.assignments) {
    if (!assignment.pullRequest) continue;
    const target = { repository: assignment.repository, number: assignment.pullRequest.number };
    targets.set(`${target.repository.toLowerCase()}#${target.number}`, target);
  }
  for (const item of saved.record.pullRequests ?? []) {
    const pr = item.pullRequest;
    const key = `${pr.repository.toLowerCase()}#${pr.number}`;
    targets.set(key, { repository: pr.repository, number: pr.number });
    if (pr.state !== "open") knownClosed.set(key, pr.state);
  }
  const references = [...targets.values()];
  const reads: PromiseSettledResult<QueueItemEvidence | undefined>[] = new Array(references.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, references.length) }, async () => {
    while (cursor < references.length) {
      const index = cursor++;
      const target = references[index];
      const closed = knownClosed.get(`${target.repository.toLowerCase()}#${target.number}`);
      try {
        reads[index] = {
          status: "fulfilled",
          value: closed ? undefined : await source.inspect(target.repository, target.number),
        };
      } catch (reason) {
        reads[index] = { status: "rejected", reason };
      }
    }
  }));
  const evidence: QueueItemEvidence[] = [];
  const unreadable: QueueItemDecision[] = [];
  reads.forEach((read, index) => {
    const target = references[index];
    const url = `https://github.com/${target.repository}/pull/${target.number}`;
    const key = `${target.repository.toLowerCase()}#${target.number}`;
    const closed = knownClosed.get(key);
    const prior = expected.get(key);
    if (closed) {
      unreadable.push({ ...target, url, action: "closed", reason: closed });
    } else if (
      read.status === "fulfilled" && read.value?.pullRequest?.number === target.number &&
      read.value.pullRequest.repository?.toLowerCase() === target.repository.toLowerCase() &&
      (!prior ||
        (prior.pullRequest.state === read.value.pullRequest.state &&
          prior.pullRequest.head === read.value.pullRequest.head &&
          prior.pullRequest.baseBranch === read.value.pullRequest.baseBranch &&
          prior.baseTip === read.value.currentBaseTip))
    ) {
      evidence.push(read.value);
    } else {
      unreadable.push({
        ...target,
        url,
        action: "blocked",
        reason: read.status === "rejected"
          ? safeFailureReason(read.reason)
          : "Pull request references changed during queue refresh",
      });
    }
  });
  const evaluated = reviewQueue(evidence, effectiveLimit);
  if (saved.record.scope.kind === "prs" && saved.record.scope.order === "oldest-first") {
    for (const item of evaluated.items) {
      const key = `pr:${item.repository}#${item.number}`;
      const hold = saved.record.recoveryHolds?.some((entry) =>
        entry.toLowerCase() === key.toLowerCase()
      );
      const question = hasBlockingQuestion(saved.record, key, []);
      if (item.action !== "closed" && item.action !== "active" && (hold || question)) {
        if (item.action === "ready") evaluated.ready--;
        if (item.action !== "blocked") evaluated.uncertain++;
        item.action = "blocked";
        item.reason = hold
          ? "Restart reconciliation holds this pull request"
          : "A pending decision blocks this pull request";
      }
    }
  }
  const uncertain = evaluated.uncertain +
    unreadable.filter((item) => item.action === "blocked").length;
  const result = {
    items: [...evaluated.items, ...unreadable],
    ready: evaluated.ready,
    uncertain,
    mayAssignNewIssues: effectiveLimit === null || evaluated.ready + uncertain < effectiveLimit,
  };
  if (saved.record.scope.kind === "prs" && saved.record.scope.order === "oldest-first") {
    const rank = new Map((saved.record.pullRequests ?? []).map((item, index) => [
      `${item.pullRequest.repository.toLowerCase()}#${item.pullRequest.number}`,
      index,
    ]));
    result.items.sort((a, b) =>
      (rank.get(`${a.repository.toLowerCase()}#${a.number}`) ?? Infinity) -
      (rank.get(`${b.repository.toLowerCase()}#${b.number}`) ?? Infinity)
    );
    if (source.startCheck) {
      await markUnstartable(
        saved.record,
        result.items,
        evidence,
        { startCheck: (item) => source.startCheck!(item) },
        checks,
      );
    }
  }
  const invalidReceipts = (saved.record.reviewReceipts ?? []).filter((receipt) => {
    const index = references.findIndex((target) =>
      target.repository.toLowerCase() === receipt.repository.toLowerCase() &&
      target.number === receipt.number
    );
    if (index < 0) return false;
    const read = reads[index];
    if (read.status !== "fulfilled" || !read.value) return false;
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
  const fingerprint = JSON.stringify({
    pullRequests: saved.record.pullRequests,
    reviewReceipts: saved.record.reviewReceipts,
    repairCheckouts: saved.record.repairCheckouts,
    ...(saved.record.scope.kind === "prs" && saved.record.scope.order === "oldest-first"
      ? {
        pendingQuestions: holdingQuestions(saved.record),
        recoveryHolds: saved.record.recoveryHolds,
      }
      : {}),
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
  }, {
    ...result,
    ...(saved.record.scope.kind === "prs" && saved.record.scope.order === "oldest-first"
      ? { orderedPullRequests: await orderedQueueDigest(saved.record) }
      : {}),
    invalidReceipts,
    limit: effectiveLimit,
    refreshedAt: (options.now?.() ?? new Date()).toISOString(),
  }, options);
  return result;
}
