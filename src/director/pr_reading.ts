/**
 * Read what GitHub says about a pull request one field at a time, and compare two such reads.
 * A field is readable or it is not, whatever the other fields hold. Two readable values that differ
 * are a change, and a value that only one read could read shows nothing. A list says the same thing
 * in any order.
 */
import {
  isoTimestampMs,
  isSignedReviewBody,
  selectCurrentReviewFindings,
} from "../fix-pr/review_findings.ts";
import { isBranchName, isCommitSha } from "./branch_target.ts";
import { issueKey } from "./discovery.ts";
import type { PullRequest } from "./pull_requests.ts";
import type { ReviewEvidence } from "./review_decision.ts";
import type { QueueItemEvidence } from "./review_queue.ts";
import { DirectorRefusal } from "./identity.ts";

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
  /** The repository that the pull request belongs to, when the answer names it. */
  repository?: string;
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

/** A GitHub account name. Apps end in `[bot]`, and managed accounts hold an underscore. */
const login = (value: unknown) =>
  typeof value === "string" && /^[a-z\d][a-z\d_-]{0,38}(?:\[bot\])?$/i.test(value)
    ? value
    : undefined;

function repository(name: unknown): string | undefined {
  try {
    return typeof name === "string" ? issueKey({ repo: name, number: 1 }) : undefined;
  } catch {
    return undefined;
  }
}

/** GitHub names no repository when the source of a pull request was deleted. */
const sourceRepository = (source: unknown, name: unknown) =>
  source === null ? "deleted" : repository(name);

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

/** One spelling for the same entries in any order. Repeated entries all count. */
const listed = (values: unknown[] | undefined) =>
  values && JSON.stringify(values.map((value) => JSON.stringify(value)).sort());

/** A check by its name and state, so that two checks which trade states are a change. */
function check(raw: unknown): { name: string; state: string } | undefined {
  const item = record(raw), state = checkState(raw);
  const name = text(item.__typename === "CheckRun" ? item.name : item.context);
  return name && state ? { name, state } : undefined;
}

/** The outcome of all checks together. One unreadable check leaves the outcome unknown. */
export function checksOutcome(value: unknown): "passed" | "failed" | "pending" | "unknown" {
  const states = entries(value, check)?.map((item) => item.state);
  if (!states?.length) return "unknown";
  return states.includes("failed") ? "failed" : states.includes("pending") ? "pending" : "passed";
}

/** A comment, reduced to what Director uses from it. */
function comment(raw: unknown): unknown[] | undefined {
  const { body, createdAt } = record(raw), time = isoTimestampMs(createdAt);
  return typeof body === "string" && time !== undefined ? [body, time] : undefined;
}

/** A review also names its commit. Only one that its author has not submitted has no time. */
function review(raw: unknown): unknown[] | undefined {
  const { body, submittedAt, state, commit: on } = record(raw), oid = commit(record(on).oid);
  const time = submittedAt === null && state === "PENDING" ? null : isoTimestampMs(submittedAt);
  return typeof body === "string" && time !== undefined && oid ? [body, time, oid] : undefined;
}

function findings(value: unknown, kind: "reviews" | "comments"): string | undefined {
  const read = entries(value, kind === "reviews" ? review : comment);
  try {
    // A signed review also needs the exact time that decides which findings are current.
    selectCurrentReviewFindings({ reviews: [], comments: [], [kind]: value });
  } catch {
    return undefined;
  }
  return listed(read);
}

/** Read the answer of `gh pr view`. */
export function readDetails(details: Record<string, unknown>): PullRequestReading {
  return {
    number: details.number,
    fields: {
      state: oneOf(details.state, ["OPEN", "CLOSED", "MERGED"]),
      head: commit(details.headRefOid),
      headBranch: branch(details.headRefName),
      headRepository: sourceRepository(
        details.headRepository,
        record(details.headRepository).nameWithOwner,
      ),
      baseBranch: branch(details.baseRefName),
      base: commit(details.baseRefOid),
      mergeable: oneOf(details.mergeable, ["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
      checks: listed(entries(details.statusCheckRollup, check)),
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
    repository: repository(record(base.repo).full_name),
    fields: {
      title: text(row.title),
      owner: login(record(row.user).login),
      draft: typeof row.draft === "boolean" ? String(row.draft) : undefined,
      state: state === "closed" && row.merged_at !== null ? "MERGED" : state?.toUpperCase(),
      head: commit(head.sha),
      headBranch: branch(head.ref),
      headRepository: sourceRepository(head.repo, record(head.repo).full_name),
      baseBranch: branch(base.ref),
      base: commit(base.sha),
    },
  };
}

/** The same reading of a pull request that was already accepted. */
export function readPullRequest(pr: PullRequest): PullRequestReading {
  return {
    number: pr.number,
    repository: repository(pr.repository),
    fields: {
      title: text(pr.title),
      owner: login(pr.owner),
      draft: String(pr.draft),
      state: pr.state.toUpperCase(),
      head: commit(pr.head),
      headBranch: pr.headBranch === undefined ? null : branch(pr.headBranch),
      headRepository: sourceRepository(pr.headRepository, pr.headRepository),
      baseBranch: branch(pr.baseBranch),
      base: commit(pr.base),
    },
  };
}

/** The same pull request with the source branch that a detail read named, for the next comparison. */
export function withSourceBranch(pr: PullRequest, details: PullRequestReading): PullRequest {
  const { headBranch } = details.fields;
  if (!headBranch) return pr;
  // Some checks hash a pull request, so the name takes the place that it has in a complete answer.
  const { head, baseBranch, base, ...rest } = pr;
  return { ...rest, headBranch, head, baseBranch, base };
}

/** Fields whose unreadable value the queue judges by itself, because a repair may not need them. */
const OPTIONAL: readonly Field[] = ["mergeable", "checks"];

/**
 * Compare the fields that both reads ask for. A proven change counts before anything unreadable, and
 * a field that either could not read leaves the comparison unreadable. An answer about another pull
 * request says nothing about this one.
 */
export function compareReadings(
  before: PullRequestReading,
  latest: PullRequestReading,
): Comparison {
  if (
    latest.number !== before.number ||
    before.repository && latest.repository && before.repository !== latest.repository
  ) return "unreadable";
  const pairs = (Object.keys(before.fields) as Field[])
    .filter((field) => field in latest.fields && before.fields[field] !== null)
    .map((field) => [field, before.fields[field] ?? undefined, latest.fields[field] ?? undefined]);
  const changed = pairs.filter(([, old, now]) => old && now && old !== now);
  if (changed.length) {
    return changed.every(([field]) => field === "base") ? "base-changed" : "changed";
  }
  return pairs.some(([field, old, now]) =>
      !old !== !now || !old && !OPTIONAL.includes(field as Field)
    )
    ? "unreadable"
    : "same";
}

/** One spelling for the same data, whatever the order of its keys. */
export const spelled = (value: unknown) =>
  JSON.stringify(
    value,
    (_, inner) =>
      inner && typeof inner === "object" && !Array.isArray(inner)
        ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a < b ? -1 : 1))
        : inner,
  );

/** One spelling for the same review evidence, whatever the order of its reviews and comments. */
export function spelledReview(evidence: Partial<ReviewEvidence>): string {
  const { reviews, comments } = record(evidence.findings);
  const read = [entries(reviews, review), entries(comments, comment)].map(listed);
  return spelled(read.every(Boolean) ? { ...evidence, findings: read } : evidence);
}

/** Whether two whole inspections of a pull request found the same, by the rules for two reads. */
export function sameInspection(before: QueueItemEvidence, latest: QueueItemEvidence): boolean {
  const others = ({ pullRequest: _, review, ...rest }: QueueItemEvidence) =>
    spelled([rest, review && spelledReview(review)]);
  return compareReadings(
        readPullRequest(before.pullRequest),
        readPullRequest(latest.pullRequest),
      ) === "same" && others(before) === others(latest);
}

/** Only a verified link reports owners. Predict the reservation without hiding it from readers. */
export function reservedInspection(
  before: QueueItemEvidence,
  linkedRun?: string,
  consumingCheckout = false,
): QueueItemEvidence {
  if (!linkedRun) return before;
  const owners = before.ownerRuns;
  if (
    !Array.isArray(owners) ||
    (consumingCheckout ? owners.length !== 1 || owners[0] !== linkedRun : owners.length !== 0)
  ) throw new DirectorRefusal("conflict", "The linked PR owners do not match the reservation");
  return { ...before, ownerRuns: [linkedRun] };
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
