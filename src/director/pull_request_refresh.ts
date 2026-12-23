/** Reconcile fresh repository PR evidence without inferring closure from list disappearance. */
import { confirmsSourceBranch, isBranchName, isRecordedBranch } from "./branch_target.ts";
import { issueKey } from "./discovery.ts";
import type { PullRequest } from "./pull_requests.ts";

export interface TrackedPullRequest {
  pullRequest: PullRequest;
  /** The independently read target branch tip, present only for open PRs. */
  baseTip?: string;
  /** An unreadable base blocks decisions for this PR while independent PRs can proceed. */
  obstacle?: "base-unreadable";
  /** Evidence from a previous approval, valid only for the recorded head, target branch and base tip. */
  approval?: { head: string; baseBranch?: string; baseTip: string; reviewer: string };
}

export interface PullRequestSource {
  open(repository: string): Promise<PullRequest[]>;
  read(repository: string, number: number, before?: PullRequest): Promise<PullRequest>;
  baseTip(repository: string, branch: string): Promise<string>;
  compare?(repository: string, base: string, head: string): Promise<unknown>;
}

/** Read a pull request, and once more when the answer leaves out the source branch that is known. */
export async function readConfirming(
  source: PullRequestSource,
  repository: string,
  number: number,
  branch?: string,
): Promise<PullRequest> {
  const pr = await source.read(repository, number);
  return isBranchName(pr.headBranch) || confirmsSourceBranch(branch, pr.headBranch)
    ? pr
    : await source.read(repository, number);
}

/** Only accept canonical GitHub UTC timestamps, including calendar validity. */
export function validCreationTime(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    return false;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace("Z", ".000Z");
}

function validate(pr: PullRequest, repository: string): void {
  if (!pr || pr.repository.toLowerCase() !== repository.toLowerCase()) {
    throw new Error("Pull request outside the selected repository");
  }
  issueKey({ repo: pr.repository, number: pr.number });
  if (
    !["open", "closed", "merged"].includes(pr.state) || typeof pr.draft !== "boolean" ||
    !pr.title?.trim() || !pr.owner?.trim() || !/^[0-9a-f]{40}$/i.test(pr.head) ||
    !/^[0-9a-f]{40}$/i.test(pr.base) ||
    (pr.baseBranch !== "" && !isRecordedBranch(pr.baseBranch)) ||
    (pr.headBranch !== undefined && !isRecordedBranch(pr.headBranch)) ||
    (pr.headRepository !== null && !pr.headRepository?.trim())
  ) throw new Error("Incomplete pull request evidence");
}

export function validateTrackedPullRequests(
  value: unknown,
  repository: string,
): asserts value is TrackedPullRequest[] {
  if (!Array.isArray(value)) throw new Error("Invalid tracked pull requests");
  const seen = new Set<number>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid tracked item");
    }
    const tracked = item as TrackedPullRequest;
    validate(tracked.pullRequest, repository);
    if (seen.has(tracked.pullRequest.number)) throw new Error("Duplicate tracked item");
    seen.add(tracked.pullRequest.number);
    if (tracked.baseTip !== undefined && !isBranchName(tracked.pullRequest.baseBranch)) {
      throw new Error("Invalid tracked target branch");
    }
    if (tracked.pullRequest.state === "open") {
      const blocked = tracked.obstacle === "base-unreadable" && tracked.baseTip === undefined &&
        tracked.approval === undefined;
      if (
        !blocked &&
        (tracked.obstacle !== undefined || typeof tracked.baseTip !== "string" ||
          !/^[0-9a-f]{40}$/i.test(tracked.baseTip))
      ) {
        throw new Error("Missing tracked base tip");
      }
    } else if (
      tracked.baseTip !== undefined || tracked.approval !== undefined ||
      tracked.obstacle !== undefined
    ) {
      throw new Error("A closed pull request cannot retain a ready approval");
    }
    if (tracked.approval !== undefined) {
      const approval = tracked.approval;
      if (
        !approval || typeof approval !== "object" || typeof approval.head !== "string" ||
        typeof approval.baseTip !== "string" || typeof approval.reviewer !== "string" ||
        !approval.reviewer.trim() || approval.head !== tracked.pullRequest.head ||
        approval.baseTip !== tracked.baseTip ||
        (approval.baseBranch !== undefined &&
          (typeof approval.baseBranch !== "string" || !approval.baseBranch ||
            approval.baseBranch !== tracked.pullRequest.baseBranch))
      ) throw new Error("Invalid saved approval");
    }
  }
}

/** Read an open pull request again by its number, or nothing when that answer cannot be used. */
async function readDirectly(
  source: PullRequestSource,
  listed: PullRequest,
): Promise<PullRequest | undefined> {
  try {
    const direct = await source.read(listed.repository, listed.number);
    validate(direct, listed.repository);
    return direct.number === listed.number && direct.state === "open" ? direct : undefined;
  } catch {
    return undefined;
  }
}

/** The direct answer, with the names and the creation time that only the list could read. */
function completed(listed: PullRequest, direct: PullRequest): PullRequest {
  const pick = <T>(valid: (value: unknown) => boolean, first: T, second: T) =>
    valid(first) || !valid(second) ? first : second;
  const createdAt = pick(validCreationTime, listed.createdAt, direct.createdAt);
  const headBranch = pick(isBranchName, direct.headBranch, listed.headBranch);
  return {
    ...direct,
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(headBranch === undefined ? {} : { headBranch }),
    baseBranch: pick(isBranchName, direct.baseBranch, listed.baseBranch),
  };
}

/**
 * The time a pull request was created. It never changes, so all readable answers must agree. When
 * they do not, or none is readable, a new direct read must agree with the list, or with the saved
 * time when the list has none. Until then nothing shows which pull request is older.
 */
async function creationTime(
  source: PullRequestSource,
  listed: PullRequest,
  others: (string | undefined)[],
): Promise<string> {
  const known = [listed.createdAt, ...others].filter(validCreationTime);
  if (known.length && known.every((time) => time === known[0])) return known[0];
  const time = (await readDirectly(source, listed))?.createdAt;
  const expected = validCreationTime(listed.createdAt) ? listed.createdAt : known[0];
  if (!validCreationTime(time) || expected !== undefined && time !== expected) {
    throw new Error(`Cannot establish creation time for ${listed.repository}#${listed.number}`);
  }
  return time;
}

/** A failed list or direct read rejects the refresh, preserving the previous record. */
export async function refreshPullRequests(
  source: PullRequestSource,
  repository: string,
  previous: readonly TrackedPullRequest[],
  order?: "oldest-first",
): Promise<TrackedPullRequest[]> {
  issueKey({ repo: repository, number: 1 });
  validateTrackedPullRequests(previous, repository);
  const old = new Map<number, TrackedPullRequest>();
  for (const item of previous) {
    validate(item.pullRequest, repository);
    if (old.has(item.pullRequest.number)) throw new Error("Duplicate tracked pull request");
    old.set(item.pullRequest.number, item);
  }
  const open = await source.open(repository);
  if (!Array.isArray(open)) throw new Error("Incomplete pull request list");
  const current = new Map<number, PullRequest>();
  for (const pr of open) {
    validate(pr, repository);
    if (pr.state !== "open" || current.has(pr.number)) throw new Error("Invalid open list");
    current.set(pr.number, pr);
  }
  for (const [number, item] of old) {
    if (current.has(number) || item.pullRequest.state !== "open") continue;
    const pr = await source.read(repository, number);
    validate(pr, repository);
    if (pr.number !== number || pr.state === "open") throw new Error("List changed during refresh");
    current.set(number, pr);
  }
  const result: TrackedPullRequest[] = [];
  const directTimes = new Map<number, string | undefined>();
  const tips = new Map<string, Promise<string>>();
  for (const [number, listed] of current) {
    if (listed.state !== "open") {
      result.push({ pullRequest: listed });
      continue;
    }
    const direct = isBranchName(listed.baseBranch) && isBranchName(listed.headBranch)
      ? undefined
      : await readDirectly(source, listed);
    directTimes.set(number, direct?.createdAt);
    const pr = direct ? completed(listed, direct) : listed;
    let baseTip: string;
    try {
      if (!isBranchName(pr.baseBranch)) throw new Error("Invalid target branch");
      let read = tips.get(pr.baseBranch);
      if (!read) {
        read = Promise.resolve().then(() => source.baseTip(repository, pr.baseBranch));
        tips.set(pr.baseBranch, read);
      }
      baseTip = await read;
      if (!/^[0-9a-f]{40}$/i.test(baseTip)) throw new Error("Invalid base tip evidence");
    } catch {
      result.push({ pullRequest: pr, obstacle: "base-unreadable" });
      continue;
    }
    const approval = old.get(number)?.approval;
    const stable = approval && approval.head === pr.head && approval.baseTip === baseTip &&
      (approval.baseBranch === undefined || approval.baseBranch === pr.baseBranch) &&
      old.get(number)?.pullRequest.state === "open" &&
      old.get(number)?.pullRequest.baseBranch === pr.baseBranch && !!approval.reviewer?.trim();
    result.push({
      pullRequest: pr,
      baseTip,
      ...(stable ? { approval: { ...approval, baseBranch: pr.baseBranch } } : {}),
    });
  }
  for (const [number, item] of old) {
    if (!current.has(number)) result.push(item);
  }
  if (order === "oldest-first") {
    for (const item of result) {
      const { number, state } = item.pullRequest;
      if (state !== "open") continue;
      item.pullRequest.createdAt = await creationTime(source, current.get(number)!, [
        directTimes.get(number),
        old.get(number)?.pullRequest.createdAt,
      ]);
    }
    result.sort((a, b) => {
      if (a.pullRequest.state !== "open") return b.pullRequest.state === "open" ? 1 : 0;
      if (b.pullRequest.state !== "open") return -1;
      return Date.parse(a.pullRequest.createdAt!) - Date.parse(b.pullRequest.createdAt!) ||
        a.pullRequest.number - b.pullRequest.number;
    });
  }
  return result;
}
