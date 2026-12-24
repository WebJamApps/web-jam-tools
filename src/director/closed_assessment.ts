/** Verify merged evidence before accepting a coordinator's closed-issue assessment. */
import { runGh } from "../backlog-groom/github.ts";
import { stripFencedCodeBlocks } from "../fix-pr/review_findings.ts";
import type { CommandRunner } from "../shared/repos.ts";
import {
  type AssessmentProvenance,
  assessmentProvenance,
  knownAssessment,
  requireOwnedRun,
} from "./authority.ts";
import { type DirectorIssue, issueKey, type IssueRef } from "./discovery.ts";
import { githubDiscovery } from "./discovery_github.ts";
import { DirectorRefusal } from "./identity.ts";
import { invocationDigest } from "./invocation.ts";
import { githubPullRequests } from "./pull_requests.ts";
import { type DirectorOptions, updateRun } from "./run.ts";

interface MergedEvidence {
  ref: IssueRef;
  baseBranch: string;
  mergeCommit: string;
  body: string;
}
interface HumanEvidence {
  id: number;
  author: string;
  body: string;
  updatedAt: string;
}
export interface ClosedSource {
  issue(ref: IssueRef): Promise<DirectorIssue>;
  merged(ref: IssueRef): Promise<MergedEvidence>;
  human?(ref: IssueRef, id: number): Promise<HumanEvidence>;
}
interface Assessment {
  provenance: AssessmentProvenance;
  key: string;
  pulls: IssueRef[];
  comments?: number[];
  digest: string;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Malformed merged PR evidence");
  }
  return value as Record<string, unknown>;
}

/** The merge commit must still be an ancestor of its independently read target tip. */
export function githubClosedSource(run: CommandRunner = runGh): ClosedSource {
  const discovery = githubDiscovery(run);
  const pulls = githubPullRequests(run);
  return {
    issue: discovery.issue,
    async human(ref, id) {
      issueKey(ref);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid comment ID");
      const result = await run([
        "api",
        `repos/${ref.repo}/issues/comments/${id}`,
        "--method",
        "GET",
      ]);
      if (result.code !== 0) throw new Error("Human evidence is unavailable");
      const data = object(JSON.parse(result.stdout));
      const user = object(data.user);
      if (
        data.id !== id ||
        typeof data.issue_url !== "string" ||
        data.issue_url.toLowerCase() !==
          `https://api.github.com/repos/${ref.repo}/issues/${ref.number}`.toLowerCase() ||
        user.type !== "User" || data.author_association !== "OWNER" ||
        typeof user.login !== "string" || !user.login ||
        typeof data.body !== "string" || !data.body.trim() || typeof data.updated_at !== "string" ||
        !Number.isFinite(Date.parse(data.updated_at))
      ) throw new Error("Human evidence is incomplete");
      return { id, author: user.login, body: data.body, updatedAt: data.updated_at };
    },
    async merged(ref) {
      issueKey(ref);
      const result = await run(["api", `repos/${ref.repo}/pulls/${ref.number}`, "--method", "GET"]);
      if (result.code !== 0) throw new Error("Merged PR is unavailable");
      const data = object(JSON.parse(result.stdout));
      const base = object(data.base), repo = object(base.repo);
      if (
        data.number !== ref.number || data.state !== "closed" || data.merged !== true ||
        typeof data.merged_at !== "string" || !Number.isFinite(Date.parse(data.merged_at)) ||
        typeof data.merge_commit_sha !== "string" ||
        !/^[0-9a-f]{40}$/i.test(data.merge_commit_sha) ||
        typeof data.body !== "string" || typeof base.ref !== "string" || !base.ref ||
        typeof repo.full_name !== "string" ||
        repo.full_name.toLowerCase() !== ref.repo.toLowerCase()
      ) {
        throw new Error("Merged PR evidence is incomplete");
      }
      const tip = await pulls.baseTip(ref.repo, base.ref);
      const compared = await run([
        "api",
        `repos/${ref.repo}/compare/${data.merge_commit_sha}...${tip}`,
        "--method",
        "GET",
      ]);
      if (compared.code !== 0) throw new Error("Merge ancestry is unavailable");
      const comparison = object(JSON.parse(compared.stdout));
      if (
        object(comparison.base_commit).sha !== data.merge_commit_sha ||
        object(comparison.merge_base_commit).sha !== data.merge_commit_sha ||
        !["ahead", "identical"].includes(String(comparison.status))
      ) {
        throw new Error("The merge is not present on its target branch");
      }
      return { ref, baseBranch: base.ref, mergeCommit: data.merge_commit_sha, body: data.body };
    },
  };
}

function references(body: string, prRepo: string, issue: IssueRef): boolean {
  const pattern =
    /\b(?:closes|fixes|resolves|part of)\s+((?:[a-z0-9_.-]+\/)?[a-z0-9_.-]+)?#([1-9][0-9]*)(?![0-9])/gi;
  for (const match of stripFencedCodeBlocks(body).matchAll(pattern)) {
    const named = match[1]?.toLowerCase();
    const target = named
      ? (named.includes("/") ? named : `${prRepo.split("/")[0]}/${named}`.toLowerCase())
      : prRepo.toLowerCase();
    if (target === issue.repo.toLowerCase() && Number(match[2]) === issue.number) return true;
  }
  return false;
}

async function evidence(
  issue: DirectorIssue,
  refs: IssueRef[],
  comments: number[],
  source: ClosedSource,
) {
  if (
    issue.state !== "closed" || (!refs.length && !comments.length) || refs.length > 16 ||
    comments.length > 16 ||
    new Set(refs.map(issueKey)).size !== refs.length ||
    new Set(comments).size !== comments.length ||
    (comments.length > 0 &&
      (!issue.labels.some((label) => label.toLowerCase() === "josh") || !source.human))
  ) {
    throw new Error("Closed issue evidence is incomplete");
  }
  const pulls = await Promise.all(refs.map((ref) => source.merged(ref)));
  if (
    pulls.some((pull, index) =>
      issueKey(pull.ref) !== issueKey(refs[index]) ||
      !references(pull.body, pull.ref.repo, issue.ref)
    )
  ) {
    throw new Error("A merged pull request does not reference the issue");
  }
  const human = comments.length
    ? await Promise.all(comments.map((id) => source.human!(issue.ref, id)))
    : [];
  if (human.some((item, index) => item.id !== comments[index] || !item.body.trim())) {
    throw new Error("Invalid human evidence");
  }
  return { pulls, human };
}

export async function challengeClosed(
  runId: string,
  ref: IssueRef,
  pulls: IssueRef[],
  options: DirectorOptions = {},
  source: ClosedSource = githubClosedSource(),
  comments: number[] = [],
) {
  const { identity, record } = await requireOwnedRun(runId, options);
  const provenance = assessmentProvenance(record);
  const issue = await source.issue(ref);
  if (issueKey(issue.ref) !== issueKey(ref)) throw new Error("The issue target changed");
  const supporting = await evidence(issue, pulls, comments, source);
  const digest = await invocationDigest(JSON.stringify({ runId, provenance, issue, supporting }));
  return { runId, sessionId: identity.sessionId, provenance, issue, supporting, digest };
}

export async function attestClosed(
  runId: string,
  ref: IssueRef,
  pulls: IssueRef[],
  digest: string,
  complete: boolean,
  options: DirectorOptions = {},
  source: ClosedSource = githubClosedSource(),
  comments: number[] = [],
): Promise<void> {
  if (complete !== true || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new DirectorRefusal("conflict", "A positive completion judgment is required");
  }
  const current = await challengeClosed(runId, ref, pulls, options, source, comments);
  if (current.digest !== digest) {
    throw new DirectorRefusal("conflict", "Closed issue evidence changed");
  }
  const assessment: Assessment = {
    provenance: current.provenance,
    key: issueKey(ref),
    pulls,
    comments,
    digest,
  };
  await updateRun(
    runId,
    (record) => {
      const assessments = Array.isArray(record.closedAssessments) ? record.closedAssessments : [];
      return {
        ...record,
        closedAssessments: [
          ...assessments.filter((item: Assessment) => item.key !== assessment.key),
          assessment,
        ],
      };
    },
    options,
    current.provenance,
  );
}

export async function closedVerified(
  runId: string,
  issue: DirectorIssue,
  options: DirectorOptions = {},
  source: ClosedSource = githubClosedSource(),
): Promise<boolean> {
  const { record } = await requireOwnedRun(runId, options);
  if (!Array.isArray(record.closedAssessments)) return false;
  const matches = record.closedAssessments.filter((item: Assessment) =>
    item && knownAssessment(record, item.provenance) && item.key === issueKey(issue.ref)
  ) as Assessment[];
  if (matches.length !== 1 || !Array.isArray(matches[0].pulls)) return false;
  try {
    const supporting = await evidence(issue, matches[0].pulls, matches[0].comments ?? [], source);
    return matches[0].digest ===
      await invocationDigest(
        JSON.stringify({ runId, provenance: matches[0].provenance, issue, supporting }),
      );
  } catch {
    return false;
  }
}
