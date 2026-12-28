/** An outside review can require a repair. Only a guarded receipt can grant approval. */
import { selectCurrentReviewFindings } from "../fix-pr/review_findings.ts";
import {
  assessedPrDetails,
  githubPrAttributionSource,
  type PrAttributionSource,
  signedClaudeModel,
} from "./pr_attribution.ts";
import { readReviewRanks, reviewerEligible } from "./reviewer_eligibility.ts";
import { decideReview, type ReviewEvidence, signedReviewer } from "./review_decision.ts";
import type { PullRequest } from "./pull_requests.ts";
import type { RunRecord } from "./record.ts";
import type { DirectorOptions } from "./run.ts";
import type { DraftAuthorProof } from "./draft_author.ts";

export async function independentFindings(
  record: RunRecord,
  pr: PullRequest,
  review: ReviewEvidence,
  options: DirectorOptions,
  source: PrAttributionSource = githubPrAttributionSource(),
  contributors = assessedPrDetails,
  ranks = readReviewRanks,
  standalone?: DraftAuthorProof,
): Promise<ReviewEvidence> {
  const attempt = record.assignments.findLast((a) =>
    a.skill === "pr-review" && a.number === pr.number &&
    a.repository.toLowerCase() === pr.repository.toLowerCase()
  );
  // An independently reviewed draft can enter a run after the post. It has no
  // Director review attempt. Only verified findings can return it to its author.
  const fromDraft = !attempt && pr.draft && standalone?.head === pr.head;
  const released = attempt?.status === "released" &&
    attempt.prAction?.baseBranch === pr.baseBranch &&
    attempt.prAction.headBranch && attempt.prAction.headBranch === pr.headBranch;
  if (
    review.independent === true || (!released && !fromDraft) ||
    review.head !== pr.head || review.baseBranch !== pr.baseBranch
  ) return review;

  const selected = selectCurrentReviewFindings(review.findings).find((entry) =>
    entry.source === "review"
  );
  if (!selected) return review;
  const rows = (review.findings as {
    reviews: { body: string; submittedAt: string; commit?: { oid: string } }[];
  }).reviews;
  const matching = rows.filter((item) =>
    item.body === selected.body && item.submittedAt === selected.timestamp
  );
  if (matching.length !== 1 || matching[0].commit?.oid !== pr.head) return review;
  const reviewer = signedReviewer(selected.body);
  const pending = {
    ...review,
    reviewedHead: pr.head,
    reviewedBaseBranch: pr.baseBranch,
    reviewedBaseTip: review.baseTip,
    reviewer: reviewer ?? "",
    independent: null,
  };
  if (!reviewer) return pending;
  try {
    // Bind findings to the freshly assessed range, never to an old attempt or GitHub's cached base.
    const current = await contributors(
      record.runId,
      { repo: pr.repository, number: pr.number },
      options,
      source,
    );
    const model = signedClaudeModel(reviewer) ?? await source.label(reviewer);
    if (
      current.head !== pr.head || current.baseBranch !== pr.baseBranch ||
      current.baseTip !== review.baseTip ||
      !current.contributors.length ||
      !reviewerEligible(
        current.contributors[0],
        model,
        current.contributors.slice(1),
        await ranks(options.env),
      )
    ) return pending;
    const independent = { ...pending, independent: true };
    const decision = decideReview({ ...independent, checks: "passed", mergeable: "clean" });
    return decision.kind === "fix-implementer" ? independent : pending;
  } catch {
    // An unverifiable current post cannot authorize a duplicate review.
    return pending;
  }
}
