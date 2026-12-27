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

export async function independentFindings(
  record: RunRecord,
  pr: PullRequest,
  review: ReviewEvidence,
  options: DirectorOptions,
  source: PrAttributionSource = githubPrAttributionSource(),
  contributors = assessedPrDetails,
  ranks = readReviewRanks,
): Promise<ReviewEvidence> {
  const attempt = record.assignments.findLast((a) =>
    a.skill === "pr-review" && a.number === pr.number &&
    a.repository.toLowerCase() === pr.repository.toLowerCase()
  );
  if (
    review.independent === true || attempt?.status !== "released" ||
    !attempt.prAction || attempt.prAction.baseBranch !== pr.baseBranch ||
    review.head !== pr.head || review.baseBranch !== pr.baseBranch ||
    !attempt.prAction.headBranch || attempt.prAction.headBranch !== pr.headBranch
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
    // The released attempt may predate the current base. Bind findings to the
    // freshly assessed range, never to the old attempt or GitHub's cached base.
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
