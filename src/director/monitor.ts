/** Local, model-free observation of the pull requests belonging to a saved Director run. */
import { savedLink } from "./issue_pr_links.ts";
import type { RunRecord } from "./record.ts";
import { workerChecks } from "./worker_notices.ts";
import { isCommitSha } from "./branch_target.ts";
import {
  type PullRequestSource,
  refreshPullRequests,
  type TrackedPullRequest,
  validateTrackedPullRequests,
} from "./pull_request_refresh.ts";

const INTERVAL = 5 * 60_000;
const DURATION = 60 * 60_000;

function signature(items: readonly TrackedPullRequest[]): string {
  return JSON.stringify(
    items.map(({ pullRequest, baseTip, obstacle }) => ({
      repository: pullRequest.repository.toLowerCase(),
      number: pullRequest.number,
      title: pullRequest.title,
      state: pullRequest.state,
      draft: pullRequest.draft,
      owner: pullRequest.owner,
      headRepository: pullRequest.headRepository,
      head: pullRequest.head,
      baseBranch: pullRequest.baseBranch,
      baseTip,
      obstacle,
    })).sort((a, b) => a.repository.localeCompare(b.repository) || a.number - b.number),
  );
}

/** Reads are complete or throw. A disappeared PR is read directly before its outcome is used. */
export async function observeWait(record: RunRecord, source: PullRequestSource): Promise<
  { changed: boolean; snapshot: string }
> {
  const checks = workerChecks(record);
  if (checks.length) return { changed: true, snapshot: JSON.stringify(checks) };
  if (record.scope.kind === "prs") {
    if (!record.pullRequests) throw new Error("A saved PR queue is required");
    const fresh = await refreshPullRequests(
      source,
      record.scope.repository,
      record.pullRequests,
      record.scope.order,
    );
    if (fresh.some((item) => item.obstacle)) throw new Error("A base branch is unreadable");
    const snapshot = signature(fresh);
    return { changed: snapshot !== signature(record.pullRequests), snapshot };
  }
  const targets = new Map<
    string,
    {
      repository: string;
      number: number;
      knownMerged: boolean;
      expectedOpen: boolean;
      savedHead?: string;
      savedBaseBranch?: string;
      savedBaseTip?: string;
    }
  >();
  for (const assignment of record.assignments) {
    if (!assignment.pullRequest) continue;
    const key = `${assignment.repository.toLowerCase()}#${assignment.pullRequest.number}`;
    const existing = targets.get(key);
    const savedBaseBranch = assignment.pullRequest.baseBranch ??
      (assignment.status === "completed" ? assignment.prAction?.baseBranch : undefined);
    const savedBaseTip = assignment.pullRequest.baseTip ??
      (assignment.status === "completed" ? assignment.prAction?.baseTip : undefined);
    targets.set(key, {
      repository: assignment.repository,
      number: assignment.pullRequest.number,
      knownMerged: assignment.pullRequest.merge === "merged" || existing?.knownMerged === true,
      expectedOpen: existing?.expectedOpen === true,
      savedBaseBranch: savedBaseBranch ?? existing?.savedBaseBranch,
      savedBaseTip: savedBaseTip ?? existing?.savedBaseTip,
    });
  }
  if (record.reviewQueue !== undefined) {
    const queue = record.reviewQueue as { items?: unknown } | null;
    if (!queue || !Array.isArray(queue.items)) throw new Error("Saved review queue is unreadable");
    for (const item of queue.items) {
      if (
        !item || typeof item !== "object" || typeof item.repository !== "string" ||
        !Number.isSafeInteger(item.number) || item.number <= 0 || typeof item.action !== "string" ||
        typeof item.reason !== "string"
      ) throw new Error("Saved queue target is unreadable");
      const key = `${item.repository.toLowerCase()}#${item.number}`;
      const existing = targets.get(key);
      const link = savedLink(record, item.repository, item.number);
      const knownMerged = item.action === "closed" && item.reason === "merged";
      targets.set(key, {
        repository: item.repository,
        number: item.number,
        knownMerged: knownMerged || existing?.knownMerged === true,
        expectedOpen: item.action !== "closed" || existing?.expectedOpen === true,
        savedHead: link?.head,
        savedBaseBranch: link?.baseBranch ?? existing?.savedBaseBranch,
        savedBaseTip: link?.baseTip ?? existing?.savedBaseTip,
      });
    }
  }
  const receipts = new Map(
    (record.reviewReceipts ?? []).map((receipt) => [
      `${receipt.repository.toLowerCase()}#${receipt.number}`,
      receipt,
    ]),
  );
  if (!targets.size) throw new Error("No tracked pull requests to wait for");
  const items: TrackedPullRequest[] = [];
  const tips = new Map<string, Promise<string>>();
  let changed = false;
  for (const [key, target] of targets) {
    const pr = await source.read(target.repository, target.number);
    if (
      pr.number !== target.number || pr.repository.toLowerCase() !== target.repository.toLowerCase()
    ) {
      throw new Error("Pull request read returned a different target");
    }
    let baseTip: string | undefined;
    if (pr.state === "open") {
      const tipKey = `${target.repository.toLowerCase()}#${pr.baseBranch}`;
      let read = tips.get(tipKey);
      if (!read) {
        read = Promise.resolve().then(() => source.baseTip(target.repository, pr.baseBranch));
        tips.set(tipKey, read);
      }
      baseTip = await read;
      if (!isCommitSha(baseTip)) throw new Error("Invalid base tip evidence");
    }
    const tracked: TrackedPullRequest = {
      pullRequest: pr,
      ...(baseTip ? { baseTip } : {}),
    };
    validateTrackedPullRequests([tracked], target.repository);
    items.push(tracked);
    const receipt = receipts.get(key);
    if (
      (pr.state === "merged" && !target.knownMerged) ||
      (pr.state === "closed" && target.expectedOpen) ||
      (receipt !== undefined
        ? (pr.state !== "open" || pr.head !== receipt.head ||
          (receipt.baseBranch !== undefined && pr.baseBranch !== receipt.baseBranch) ||
          baseTip !== receipt.baseTip)
        : (pr.state === "open" &&
          ((target.savedHead !== undefined && pr.head !== target.savedHead) ||
            (target.savedBaseBranch !== undefined && pr.baseBranch !== target.savedBaseBranch) ||
            (target.savedBaseTip !== undefined && baseTip !== target.savedBaseTip))))
    ) changed = true;
  }
  return { changed, snapshot: signature(items) };
}

export interface MonitorClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/**
 * Poll after each five-minute interval, including the check at exactly one hour. No model is
 * called. The caller must prove idle eligibility and persist the result under the run lock.
 */
export async function monitorWait(
  record: RunRecord,
  source: PullRequestSource,
  clock: MonitorClock = {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
  options: { startedAt?: number; unchanged?: () => Promise<boolean> } = {},
): Promise<"changed" | "timeout"> {
  const start = options.startedAt ?? clock.now();
  if (!Number.isFinite(start) || start > clock.now()) throw new Error("Clock is unreadable");
  if (options.unchanged && !await options.unchanged()) return "changed";
  const initial = await observeWait(record, source);
  if (initial.changed) return "changed";
  let last = clock.now();
  if (!Number.isFinite(last) || last < start) throw new Error("Clock moved backwards");
  for (let poll = 1; poll <= 12; poll++) {
    const due = start + poll * INTERVAL;
    while (last < due) {
      await clock.sleep(due - last);
      const now = clock.now();
      if (!Number.isFinite(now) || now <= last) throw new Error("Clock did not advance");
      last = now;
    }
    if (options.unchanged && !await options.unchanged()) return "changed";
    const observation = await observeWait(record, source);
    const now = clock.now();
    if (!Number.isFinite(now) || now < last) throw new Error("Clock moved backwards");
    last = now;
    if (observation.changed || observation.snapshot !== initial.snapshot) {
      return "changed";
    }
    if (last >= start + DURATION) return "timeout";
  }
  return "timeout";
}
