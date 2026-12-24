/** Bind a small-Suggestions judgment to the current verified review and coordinator. */
import { assessmentProvenance, requireOwnedRun } from "./authority.ts";
import { issueKey, type IssueRef } from "./discovery.ts";
import { invocationDigest } from "./invocation.ts";
import { matchesLink, savedLink, tracksPullRequest } from "./issue_pr_links.ts";
import { modelIdentity } from "./model_identity.ts";
import { spelledReview } from "./pr_reading.ts";
import { decideReview, type ReviewEvidence } from "./review_decision.ts";
import type { QueueSource } from "./queue_run.ts";
import { type DirectorOptions, updateRun } from "./run.ts";

interface Assessment {
  key: string;
  digest: string;
  sessionId: string;
  workers: string[];
}

async function digestReview(
  runId: string,
  provenance: ReturnType<typeof assessmentProvenance>,
  ref: IssueRef,
  review: ReviewEvidence,
  linkedIssues?: IssueRef[],
): Promise<string> {
  const { onlySmallSuggestions: _semantic, ...facts } = review;
  return await invocationDigest(
    JSON.stringify({
      runId,
      provenance,
      key: issueKey(ref),
      review: spelledReview(facts),
      linkedIssues,
    }),
  );
}

export async function challengeSmallFix(
  runId: string,
  ref: IssueRef,
  source: QueueSource,
  options: DirectorOptions = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  if (!tracksPullRequest(record, ref)) throw new Error("The pull request is outside this run");
  const link = savedLink(record, ref.repo, ref.number);
  const item = await source.inspect(ref.repo, ref.number);
  if (
    item.pullRequest.repository.toLowerCase() !== ref.repo.toLowerCase() ||
    item.pullRequest.number !== ref.number ||
    (link && !matchesLink(record, ref.repo, ref.number, {
      ...item.pullRequest,
      baseTip: item.currentBaseTip ?? "",
    })) ||
    item.pullRequest.state !== "open" || item.activeAuthor !== false ||
    item.repairInProgress !== false ||
    !item.review || item.review.head !== item.pullRequest.head ||
    item.review.baseTip !== item.currentBaseTip ||
    (item.review.baseBranch !== undefined && item.review.baseBranch !== item.pullRequest.baseBranch)
  ) throw new Error("The current review or ownership is unavailable");
  const decision = decideReview({ ...item.review, onlySmallSuggestions: false });
  if (
    decision.kind !== "fix-implementer" ||
    decision.reason !== "Suggestions need implementer assessment"
  ) throw new Error("The current review is not Suggestions-only");
  const provenance = assessmentProvenance(record);
  return {
    runId,
    ref,
    provenance,
    review: item.review,
    digest: await digestReview(runId, provenance, ref, item.review, link?.issues),
  };
}

export async function attestSmallFix(
  runId: string,
  ref: IssueRef,
  input: unknown,
  source: QueueSource,
  options: DirectorOptions = {},
): Promise<void> {
  if (
    !input || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).sort().join(",") !== "digest,small,workers"
  ) throw new Error("A structured small-fix judgment is required");
  const value = input as { digest?: unknown; small?: unknown; workers?: unknown };
  if (
    typeof value.digest !== "string" || value.small !== true || !Array.isArray(value.workers) ||
    !value.workers.length || value.workers.length > 10 ||
    value.workers.some((worker) => typeof worker !== "string" || !modelIdentity(worker))
  ) throw new Error("A small fix and qualified workers are required");
  const current = await challengeSmallFix(runId, ref, source, options);
  if (current.digest !== value.digest) throw new Error("Review evidence changed");
  const assessment: Assessment = {
    key: issueKey(ref),
    digest: current.digest,
    sessionId: current.provenance.sessionId,
    workers: value.workers as string[],
  };
  await updateRun(
    runId,
    (record) => ({
      ...record,
      smallFixAssessments: [
        ...(Array.isArray(record.smallFixAssessments) ? record.smallFixAssessments : []).filter((
          item: Assessment,
        ) => item.key !== assessment.key),
        assessment,
      ],
    }),
    options,
    current.provenance,
  );
}

export async function smallFixWorkers(
  runId: string,
  ref: IssueRef,
  review: ReviewEvidence,
  options: DirectorOptions = {},
): Promise<string[]> {
  const { record } = await requireOwnedRun(runId, options);
  const entries = Array.isArray(record.smallFixAssessments)
    ? record.smallFixAssessments.filter((item: Assessment) =>
      item?.key === issueKey(ref)
    ) as Assessment[]
    : [];
  if (
    entries.length !== 1 || entries[0].sessionId !== record.coordinator.sessionId ||
    !Array.isArray(entries[0].workers) ||
    entries[0].workers.some((worker) => typeof worker !== "string" || !modelIdentity(worker))
  ) return [];
  const provenance = assessmentProvenance(record);
  return await digestReview(
      runId,
      provenance,
      ref,
      review,
      savedLink(record, ref.repo, ref.number)?.issues,
    ) === entries[0].digest
    ? entries[0].workers
    : [];
}
