/** Verified references to pre-existing work, separate from implementation assignments. */
import { issueKey, type IssueRef } from "./discovery.ts";
import {
  historyRepositories,
  matchingPullRequests,
  openPrHistory,
  type PrHistoryEntry,
  type PrHistoryReader,
  referencesIssue,
  safeHistoryError,
} from "./pr_history.ts";
import { activeAssignment, type Assignment, assignmentKey, type RunRecord } from "./record.ts";
import type { QueueItemEvidence } from "./review_queue.ts";
import type { PullRequest } from "./pull_requests.ts";

export interface IssuePrLink {
  issues: IssueRef[];
  repository: string;
  number: number;
  head: string;
  headBranch: string;
  headRepository: string | null;
  baseBranch: string;
  reportedBase: string;
  baseTip: string;
  draft: boolean;
  owners: string[];
  /** Preserve the last verified evidence during a read failure without authorizing a new claim. */
  unverified?: true;
}

export function savedLinks(record: RunRecord): IssuePrLink[] {
  const queue = record.reviewQueue as { issueLinks?: IssuePrLink[] } | undefined;
  return queue?.issueLinks ?? [];
}

export function savedLinksFor(
  record: RunRecord,
  repository: string,
  number: number,
): IssuePrLink[] {
  return savedLinks(record).filter((item) =>
    item.number === number &&
    item.repository.toLowerCase() === repository.toLowerCase()
  );
}

export function savedLink(record: RunRecord, repository: string, number: number) {
  return savedLinks(record).find((item) =>
    item.number === number &&
    item.repository.toLowerCase() === repository.toLowerCase()
  );
}

/** A standalone draft needs a selected, verified link. An old assignment alone cannot admit it. */
export function linkedDraft(record: RunRecord, pr: PullRequest, issues?: IssueRef[]) {
  const links = savedLinks(record).filter((item) =>
    item.number === pr.number && item.repository.toLowerCase() === pr.repository.toLowerCase()
  );
  const [link] = links;
  if (
    links.length !== 1 || link.unverified || !link.draft || !pr.draft ||
    link.headRepository?.toLowerCase() !== pr.repository.toLowerCase() ||
    !pr.headBranch || !matchesLink(record, pr.repository, pr.number, {
      // The reported base can advance during refresh. The queue checks the
      // updated base separately before dispatch.
      head: pr.head,
      headBranch: pr.headBranch,
      baseBranch: pr.baseBranch,
      baseTip: link.baseTip,
      linkedIssues: issues?.map(issueKey).sort(),
    })
  ) return;
  return link;
}

/** Review and repair assessments must never derive scope from their own PR handoff. */
export function tracksPullRequest(record: RunRecord, ref: IssueRef): boolean {
  if (record.scope.kind === "prs") {
    return record.scope.repository.toLowerCase() === ref.repo.toLowerCase() &&
      !!record.pullRequests?.some((item) =>
        item.pullRequest.number === ref.number && item.pullRequest.state === "open"
      );
  }
  return !!savedLink(record, ref.repo, ref.number) ||
    record.assignments.some((item) =>
      item.targetKind !== "pr" && item.repository.toLowerCase() === ref.repo.toLowerCase() &&
      item.pullRequest?.number === ref.number
    );
}

/** Only a live handoff can keep its original issue set after discovery changes. */
function pinned(record: RunRecord, link: IssuePrLink): boolean {
  const active = activeAssignment(record, assignmentKey(link.repository, link.number, "pr"));
  return !!active?.prAction?.linkedIssues &&
    JSON.stringify(active.prAction.linkedIssues) ===
      JSON.stringify(link.issues.map(issueKey).sort());
}

export function stillSelected(record: RunRecord, link: IssuePrLink): boolean {
  const selected = new Set(record.selectedIssueRefs?.map(issueKey));
  return link.issues.some((issue) => selected.has(issueKey(issue)));
}

export function matchesLink(
  record: RunRecord,
  repository: string,
  number: number,
  evidence: {
    head: string;
    baseBranch?: string;
    baseTip: string;
    headBranch?: string;
    base?: string;
    linkedIssues?: string[];
  },
) {
  const link = savedLink(record, repository, number);
  return !!link && link.head === evidence.head && link.baseBranch === evidence.baseBranch &&
    link.baseTip === evidence.baseTip &&
    (evidence.base === undefined || link.reportedBase === evidence.base) &&
    (evidence.linkedIssues === undefined ||
      JSON.stringify(evidence.linkedIssues) === JSON.stringify(link.issues.map(issueKey).sort())) &&
    (evidence.headBranch === undefined || link.headBranch === evidence.headBranch) &&
    link.issues.length > 0 &&
    (pinned(record, link) ||
      link.issues.every((issue) =>
        record.selectedIssueRefs?.some((ref) => issueKey(ref) === issueKey(issue))
      ));
}

interface Candidate {
  entry: PrHistoryEntry;
  issues: IssueRef[];
}

/** Read each repository participating in this selection once. A dispatch branch
 * alone, or more than one plausible open PR, cannot authorize an action. */
export async function findIssuePrs(
  record: RunRecord,
  history: PrHistoryReader,
  original: IssueRef[] = [],
) {
  const candidates = new Map<string, Candidate>();
  const holds: { issue: string; reason: string }[] = [];
  const disputed = new Set<string>();
  const refs = [
    ...new Map(
      [...(record.selectedIssueRefs ?? []), ...original].map((ref) => [issueKey(ref), ref]),
    ).values(),
  ];
  if (record.scope.kind === "prs" || !refs.length) return { candidates, holds };
  const repositories = historyRepositories(record.scope.repository, [
    ...refs,
    ...savedLinks(record).map((link) => ({ repo: link.repository })),
  ]);
  const entries: PrHistoryEntry[] = [];
  const unavailable = new Map<string, string>();
  for (const repo of repositories) {
    try {
      entries.push(...(await history.read(repo)).filter((item) => item.state === "open"));
    } catch (error) {
      if (original.length) throw new Error(safeHistoryError(repo, error));
      unavailable.set(repo.toLowerCase(), safeHistoryError(repo, error));
    }
  }
  // A failed read also holds issues with known cross-repository work in that repository.
  const affected = new Map<string, string>();
  for (const link of savedLinks(record)) {
    const reason = unavailable.get(link.repository.toLowerCase());
    if (reason) { for (const issue of link.issues) affected.set(issueKey(issue), reason); }
  }
  for (const ref of refs) {
    const matches = matchingPullRequests(entries, ref.repo, ref.number);
    const failure = unavailable.get(ref.repo.toLowerCase()) ?? affected.get(issueKey(ref));
    if (failure) {
      holds.push({ issue: issueKey(ref), reason: failure });
      for (const item of matches) {
        disputed.add(issueKey({ repo: item.repository, number: item.number }));
      }
      continue;
    }
    if (!matches.length) continue;
    const entry = matches[0];
    if (matches.length !== 1 || !referencesIssue(entry.body, entry.repository, ref)) {
      for (const item of matches) {
        disputed.add(issueKey({ repo: item.repository, number: item.number }));
      }
      holds.push({
        issue: issueKey(ref),
        reason: matches.length !== 1
          ? "Multiple open pull requests may own this issue"
          : "A branch or hint without a Closes or Part of reference cannot establish an issue link",
      });
      continue;
    }
    const key = issueKey({ repo: entry.repository, number: entry.number });
    const candidate = candidates.get(key) ?? { entry, issues: [] };
    candidate.issues.push(ref);
    candidates.set(key, candidate);
  }
  for (const key of disputed) candidates.delete(key);
  return { candidates, holds };
}

export function bindIssuePr(
  candidate: Candidate,
  evidence: QueueItemEvidence,
): IssuePrLink | undefined {
  const { entry, issues } = candidate;
  const { pullRequest: pr, currentBaseTip: baseTip } = evidence;
  if (
    pr.state !== "open" || !baseTip ||
    ![baseTip, pr.base, pr.head].every((sha) => /^[0-9a-f]{40}$/i.test(sha)) ||
    pr.head !== entry.headSha || pr.headBranch !== entry.headRefName ||
    pr.headRepository?.toLowerCase() !== entry.headRepository?.toLowerCase() ||
    pr.baseBranch !== entry.baseRefName || pr.number !== entry.number ||
    pr.repository.toLowerCase() !== entry.repository.toLowerCase()
  ) return;
  return {
    issues,
    repository: pr.repository,
    number: pr.number,
    head: pr.head,
    headBranch: pr.headBranch,
    headRepository: pr.headRepository,
    baseBranch: pr.baseBranch,
    reportedBase: pr.base,
    baseTip,
    draft: pr.draft,
    owners: evidence.ownerRuns ?? [],
  };
}

/** Recheck uniqueness and original issue identity, even if the PR body was edited
 * without a new commit. Never carry a planning-pass reader across a handoff. */
export async function verifyIssueLink(
  record: RunRecord,
  link: IssuePrLink,
  history: PrHistoryReader,
  freshSelection?: IssueRef[],
) {
  const key = issueKey({ repo: link.repository, number: link.number });
  const inFlight = pinned(record, link);
  const { candidates } = await findIssuePrs(
    freshSelection ? { ...record, selectedIssueRefs: freshSelection } : record,
    history,
    freshSelection ?? (inFlight ? link.issues : []),
  );
  const current = candidates.get(key);
  if (
    !current || current.entry.headSha !== link.head ||
    current.entry.headRefName !== link.headBranch ||
    current.entry.baseRefName !== link.baseBranch ||
    current.entry.headRepository?.toLowerCase() !== link.headRepository?.toLowerCase() ||
    ((freshSelection || !inFlight) && current.issues.length !== link.issues.length) ||
    !link.issues.every((issue) => current.issues.some((ref) => issueKey(ref) === issueKey(issue)))
  ) {
    throw new Error("The issue link changed or is ambiguous. Refresh the review queue");
  }
  return current.issues.map(issueKey).sort();
}

/** Bind the final review/repair gate to the issue set captured before dispatch. */
export async function verifyLinkedAction(
  record: RunRecord,
  assignment: Assignment,
  history?: PrHistoryReader,
) {
  const action = assignment.prAction;
  if (!action?.linkedIssues) return;
  const link = savedLink(record, assignment.repository, assignment.number);
  if (
    !link || !matchesLink(record, assignment.repository, assignment.number, action) ||
    !stillSelected(record, link)
  ) {
    throw new Error("The original issue link is no longer current");
  }
  await verifyIssueLink(record, link, history ?? openPrHistory());
}
