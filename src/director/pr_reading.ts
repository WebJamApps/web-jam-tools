/**
 * Read what GitHub says about a pull request one field at a time, and compare two such reads.
 * A field is readable or it is not, whatever the other fields hold. Two readable values that differ
 * are a change, and a value that only one read could read shows nothing.
 */
import { ISO_8601_RE, selectCurrentReviewFindings } from "../fix-pr/review_findings.ts";
import { isBranchName, isCommitSha } from "./branch_target.ts";
import { issueKey } from "./discovery.ts";
import type { PullRequest } from "./pull_requests.ts";

type Field =
  | "title"
  | "owner"
  | "draft"
  | "state"
  | "head"
  | "headBranch"
  | "headRepository"
  | "baseBranch"
  | "base"
  | "mergeable"
  | "checks"
  | "reviews"
  | "comments";

/**
 * Each field that a read asked for, in one spelling per value. An unreadable one is undefined, and
 * one that an accepted pull request never named is null.
 */
export interface PullRequestReading {
  number: unknown;
  fields: Partial<Record<Field, string | null | undefined>>;
}

export type Comparison = "same" | "base-changed" | "changed" | "unreadable";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
const branch = (value: unknown) => isBranchName(value) ? value : undefined;
const commit = (value: unknown) => isCommitSha(value) ? value : undefined;
const oneOf = (value: unknown, known: readonly string[]) =>
  typeof value === "string" && known.includes(value) ? value : undefined;

/** GitHub names no repository when the source of a pull request was deleted. */
function repository(source: unknown, name: unknown): string | undefined {
  if (source === null) return "deleted";
  try {
    return typeof name === "string" ? issueKey({ repo: name, number: 1 }) : undefined;
  } catch {
    return undefined;
  }
}

const PENDING = ["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"];
const FAILED = [
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STALE",
  "STARTUP_FAILURE",
];

function checkState(raw: unknown): "passed" | "failed" | "pending" | undefined {
  const item = record(raw);
  if (item.__typename === "CheckRun") {
    if (oneOf(item.status, PENDING)) return "pending";
    if (item.status !== "COMPLETED") return undefined;
    if (oneOf(item.conclusion, FAILED)) return "failed";
    return oneOf(item.conclusion, ["SUCCESS", "NEUTRAL", "SKIPPED"]) ? "passed" : undefined;
  }
  if (item.__typename !== "StatusContext") return undefined;
  if (oneOf(item.state, ["PENDING", "EXPECTED"])) return "pending";
  if (oneOf(item.state, ["FAILURE", "ERROR"])) return "failed";
  return item.state === "SUCCESS" ? "passed" : undefined;
}

/** Read every entry of a complete list, or nothing. GitHub gives at most 100 entries. */
function entries<T>(value: unknown, read: (raw: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value) || value.length >= 100) return undefined;
  const result = value.map(read);
  return result.some((entry) => entry === undefined) ? undefined : result as T[];
}

/** The outcome of all checks together. One unreadable check leaves the outcome unknown. */
export function checksOutcome(value: unknown): "passed" | "failed" | "pending" | "unknown" {
  const states = entries(value, checkState);
  if (!states?.length) return "unknown";
  return states.includes("failed") ? "failed" : states.includes("pending") ? "pending" : "passed";
}

/** A review or comment, reduced to what Director uses from it. */
function finding(raw: unknown): (string | null)[] | undefined {
  const item = record(raw);
  const time = item.submittedAt ?? item.createdAt ?? null, on = item.commit ?? null;
  if (
    typeof item.body !== "string" ||
    time !== null &&
      (typeof time !== "string" || !ISO_8601_RE.test(time) || !Number.isFinite(Date.parse(time))) ||
    on !== null && !isCommitSha(record(on).oid)
  ) return undefined;
  return [item.body, time, on && record(on).oid as string];
}

function findings(value: unknown, kind: "reviews" | "comments"): string | undefined {
  const read = entries(value, finding);
  try {
    // A signed review also needs the exact time that decides which findings are current.
    selectCurrentReviewFindings({ reviews: [], comments: [], [kind]: value });
  } catch {
    return undefined;
  }
  return read && JSON.stringify(read);
}

/** Read the answer of `gh pr view`. */
export function readDetails(details: Record<string, unknown>): PullRequestReading {
  const states = entries(details.statusCheckRollup, checkState);
  return {
    number: details.number,
    fields: {
      state: oneOf(details.state, ["OPEN", "CLOSED", "MERGED"]),
      head: commit(details.headRefOid),
      headBranch: branch(details.headRefName),
      headRepository: repository(
        details.headRepository,
        record(details.headRepository).nameWithOwner,
      ),
      baseBranch: branch(details.baseRefName),
      base: commit(details.baseRefOid),
      mergeable: oneOf(details.mergeable, ["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
      checks: states && JSON.stringify(states),
      reviews: findings(details.reviews, "reviews"),
      comments: findings(details.comments, "comments"),
    },
  };
}

/** Read an answer of GitHub's REST API, even one that is too malformed to use. */
export function readRest(value: unknown): PullRequestReading {
  const row = record(value), head = record(row.head), base = record(row.base);
  const state = oneOf(row.state, ["open", "closed"]);
  return {
    number: row.number,
    fields: {
      title: text(row.title),
      owner: text(record(row.user).login),
      draft: typeof row.draft === "boolean" ? String(row.draft) : undefined,
      state: state === "closed" && row.merged_at !== null ? "MERGED" : state?.toUpperCase(),
      head: commit(head.sha),
      headBranch: branch(head.ref),
      headRepository: repository(head.repo, record(head.repo).full_name),
      baseBranch: branch(base.ref),
      base: commit(base.sha),
    },
  };
}

/** The same reading of a pull request that was already accepted. */
export function readPullRequest(pr: PullRequest): PullRequestReading {
  return {
    number: pr.number,
    fields: {
      title: text(pr.title),
      owner: text(pr.owner),
      draft: String(pr.draft),
      state: pr.state.toUpperCase(),
      head: commit(pr.head),
      headBranch: pr.headBranch === undefined ? null : branch(pr.headBranch),
      headRepository: repository(pr.headRepository, pr.headRepository),
      baseBranch: branch(pr.baseBranch),
      base: commit(pr.base),
    },
  };
}

/**
 * Compare the fields that both reads ask for. A proven change counts before anything unreadable, and
 * a field that only one of them could read leaves the comparison unreadable.
 */
export function compareReadings(
  before: PullRequestReading,
  latest: PullRequestReading,
): Comparison {
  if (latest.number !== before.number) return "unreadable";
  const pairs = (Object.keys(before.fields) as Field[])
    .filter((field) => field in latest.fields && before.fields[field] !== null)
    .map((field) => [field, before.fields[field] ?? undefined, latest.fields[field] ?? undefined]);
  const changed = pairs.filter(([, old, now]) => old && now && old !== now);
  if (changed.length) {
    return changed.every(([field]) => field === "base") ? "base-changed" : "changed";
  }
  return pairs.some(([, old, now]) => !old !== !now) ? "unreadable" : "same";
}
