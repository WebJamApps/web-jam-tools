/** Local, model-free observation of the pull requests belonging to a saved Director run. */
import type { RunRecord } from "./record.ts";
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
      base: pullRequest.base,
      baseTip,
      obstacle,
    })).sort((a, b) => a.repository.localeCompare(b.repository) || a.number - b.number),
  );
}

/** Reads are complete or throw. A disappeared PR is read directly before its outcome is used. */
export async function observeWait(record: RunRecord, source: PullRequestSource): Promise<
  { changed: boolean; snapshot: string }
> {
  if (record.scope.kind === "prs") {
    if (!record.pullRequests) throw new Error("A saved PR queue is required");
    const fresh = await refreshPullRequests(source, record.scope.repository, record.pullRequests);
    if (fresh.some((item) => item.obstacle)) throw new Error("A base branch is unreadable");
    const snapshot = signature(fresh);
    return { changed: snapshot !== signature(record.pullRequests), snapshot };
  }
  const targets = new Map<string, { repository: string; number: number; knownMerged: boolean }>();
  for (const assignment of record.assignments) {
    if (!assignment.pullRequest) continue;
    const target = {
      repository: assignment.repository,
      number: assignment.pullRequest.number,
      knownMerged: assignment.pullRequest.merge === "merged",
    };
    const key = `${target.repository.toLowerCase()}#${target.number}`;
    target.knownMerged ||= targets.get(key)?.knownMerged === true;
    targets.set(key, target);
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
      const knownMerged = item.action === "closed" && item.reason === "merged";
      targets.set(key, {
        repository: item.repository,
        number: item.number,
        knownMerged: knownMerged || targets.get(key)?.knownMerged === true,
      });
    }
  }
  if (!targets.size) throw new Error("No tracked pull requests to wait for");
  const items: TrackedPullRequest[] = [];
  let changed = false;
  for (const target of targets.values()) {
    const pr = await source.read(target.repository, target.number);
    if (
      pr.number !== target.number || pr.repository.toLowerCase() !== target.repository.toLowerCase()
    ) {
      throw new Error("Pull request read returned a different target");
    }
    const tracked = { pullRequest: pr, ...(pr.state === "open" ? { baseTip: pr.base } : {}) };
    validateTrackedPullRequests([tracked], target.repository);
    items.push(tracked);
    if (pr.state === "merged" && !target.knownMerged) changed = true;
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
    if (
      observation.changed ||
      (record.scope.kind === "prs" && observation.snapshot !== initial.snapshot)
    ) {
      return "changed";
    }
    if (last >= start + DURATION) return "timeout";
  }
  return "timeout";
}
