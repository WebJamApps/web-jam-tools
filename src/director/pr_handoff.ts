import {
  type CodexExecOutcome,
  type CodexExecSession,
  requireWorkerSettings,
  runCodexExecTurn,
  runConsumedTurn,
  startedExecSession,
} from "./codex_exec.ts";
import {
  type LaunchCodex,
  requireVerifiedTurn,
  resumeCodex,
  type ResumeCodexOptions,
} from "./codex_worker.ts";
/** Prepare a review or repair against fresh PR evidence and reserve its exact target. */
import { UncertainAuthorship } from "../../hooks/lib/agent_messages.ts";
import { type QueueItemEvidence, reviewQueue } from "./review_queue.ts";
import { type LiveStarts, refreshForStart } from "./queue_run.ts";
import { decideReview } from "./review_decision.ts";
import { REPORT_WORK } from "./inventory_record.ts";
import {
  bindAgyPrLaunch,
  claimPullRequestAction,
  consumePrLaunch,
  type DirectorOptions,
  finishPrPreparation,
  finishVerifiedPrAssignment,
  LaunchEvidenceRefusal,
  prCheckouts,
  reconcileWorkerAllowances,
  reconcileWorkerNotices,
  recordAgyPrStart,
  recordClaudePrStart,
  recordCodexWorkerStart,
  recordOutcomeAndQuestion,
  recordPrLaunchRefusal,
  refreshPullRequestRun,
  refuseStaleReview,
  releaseStoppedReviewer,
  settleUnusedLaunch,
} from "./run.ts";
import { requireOwnedRun } from "./authority.ts";
import { type Allowance, recordCapacityQuestion } from "./operator_capacity.ts";
import { requireNativeChild } from "./native_continue.ts";
import { readRun, runPaths, saveRecord, withFileLock } from "./store.ts";
import {
  activeAssignment,
  type Assignment,
  assignmentAllowances,
  blocksRunningWork,
  observedRepairWorkerSession,
  reportedTurn,
  type RunRecord,
  sameCoordinator,
  setVerifiedRepairTarget,
  type VerifiedRepairTarget,
  type WorkerRef,
} from "./record.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import {
  type CoordinatorIdentity,
  DirectorRefusal,
  sameCoordinatorIdentity,
  verifyCoordinator,
} from "./identity.ts";
import { nativeTaskName } from "./native_handoff.ts";
import { invocationDigest, readDirectorInvocation, sameInvocation } from "./invocation.ts";
import { type ClaudeOutcome, runClaudeTurn } from "./claude.ts";
import { type AgyOutcome, PR_CALLER_REFUSED, runAgyPrAction } from "./agy.ts";
import { AGY_MODEL_FAMILIES } from "../../hooks/lib/check_agy_model.ts";
import { claudeLimit, resumeAgy, resumeClaude, verifyReservedRepairCheckout } from "./dispatch.ts";
import { modelIdentity } from "./model_identity.ts";
import { availableReviewer, supportedNewLaunch } from "./launch_models.ts";
import { isBranchName } from "./branch_target.ts";
import { ConfirmedSource } from "./confirmed_source.ts";
import {
  compareReadings,
  hasRemoteActivitySinceAttempt,
  readPullRequest,
  reservedInspection,
  sameInspection,
  spelled,
  spelledReview,
} from "./pr_reading.ts";
import type { QueueSource } from "./queue_run.ts";
import { openPrHistory } from "./pr_history.ts";
import {
  matchesLink,
  savedLink,
  stillSelected,
  verifyIssueLink,
  verifyLinkedAction,
} from "./issue_pr_links.ts";
import { hasPostedReviewForHead } from "./pr_handoff_source.ts";
import { issueKey } from "./discovery.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import { refusedBeforePosting } from "./worker_notices.ts";
import { signature } from "./pr_attribution.ts";
import { verifyBoundRepairTarget } from "./repair_authority.ts";
import {
  type DirectorBoundRepairTarget,
  recheckRepairTarget,
  type ResolveCliDeps,
  resolveTargetCli,
} from "../../scripts/resolve-fix-pr-target.ts";

export interface PrSelection {
  /** Verified against named-model rules, contributors, capacity and the proposed repair. */
  eligible: boolean;
  workerSettingsVerified: boolean;
  model: string;
  skill: "fix-pr" | "pr-review";
  action: "review" | "fix-small" | "fix-implementer" | "repair-base";
  reviewer: string;
  /** The tool that reviewer runs on, which decides the allowance it draws on. */
  reviewerTool?: WorkerRef["tool"];
  contributors: string[];
  /** Named implementing model, required for Must Fix and substantial repairs. */
  implementer?: string;
  reason: string;
  /** What Josh has to be asked about an allowance, when a read-only selection could not save it. */
  question?: { allowance: Allowance; text: string };
}

export interface PrHandoffSource extends QueueSource {
  /** Verify that the earlier target tip is an ancestor of the current target tip. */
  baseAdvanced?: (repository: string, oldTip: string, newTip: string) => Promise<void>;
  select(
    repository: string,
    number: number,
    worker: WorkerRef,
    skill: PrSelection["skill"],
    directReview?: boolean,
    /** Change nothing in the run, because the caller holds its lock. */
    readOnly?: boolean,
  ): Promise<PrSelection>;
  /** Verify repository identity and worktree safety, returning a current SHA-256 fingerprint. */
  checkout(
    repository: string,
    worktree: string,
    expectedHead: string,
    skill?: PrSelection["skill"],
  ): Promise<string>;
  /** Independently verify that the recorded worker has stopped. */
  stopped(assignment: import("./record.ts").Assignment, terminal?: true): Promise<boolean>;
  /** Complete review and ownership evidence for a stopped terminal handoff. */
  terminalReviewUnposted?(
    assignment: import("./record.ts").Assignment,
    refusedAuthor?: string,
  ): Promise<boolean>;
  /** Verify a separate signed post without treating it as this reservation's result. */
  separateReview?(
    assignment: RunRecord["assignments"][number],
    findings: unknown,
  ): Promise<boolean>;
  historicalPost?(assignment: import("./record.ts").Assignment, author: string): Promise<boolean>;
  workerAuthor?: typeof verifiedWorkerAuthor;
  reviewed?: (
    assignment: import("./record.ts").Assignment,
    item: QueueItemEvidence,
    author: string,
  ) => Promise<NonNullable<QueueItemEvidence["review"]>>;
}

export function independentSelection(worker: WorkerRef, selection: PrSelection): boolean {
  const label = modelIdentity(worker.model);
  if (
    !label || !selection.reviewer?.trim() || !Array.isArray(selection.contributors) ||
    !availableReviewer(selection.reviewer) ||
    selection.contributors.some((item) => typeof item !== "string" || !modelIdentity(item)) ||
    selection.contributors.some((item) => modelIdentity(item) === modelIdentity(selection.reviewer))
  ) return false;
  const same = label === modelIdentity(selection.reviewer);
  if (
    selection.action === "fix-implementer" &&
    (!selection.implementer || modelIdentity(selection.implementer) !== label)
  ) return false;
  return selection.skill === "pr-review" ? same : !same;
}

/** Only the original posting evidence can release the attempt. */
async function settleStoppedReview(
  record: RunRecord,
  assignment: RunRecord["assignments"][number],
  source: PrHandoffSource,
  options: DirectorOptions,
) {
  const { repository, number, prAction: action } = assignment;
  const prs = source.pullRequests;
  const link = savedLink(record, repository, number);
  const posted = record.reviewPosts?.some((post) =>
    post.handoffId === assignment.handoffs.at(-1)?.id && post.status === "posted"
  );
  if (
    !prs || !action || action.directReview || action.sourceUnknown ||
    !(posted ? source.historicalPost : source.terminalReviewUnposted) ||
    !action.worktreeDigest || assignment.pullRequest?.number !== number ||
    (action.linkedIssues && !matchesLink(record, repository, number, action)) ||
    (!posted && !await refusedBeforePosting(assignment, options.env))
  ) throw new DirectorRefusal("conflict", "The original posting refusal cannot be verified");
  const confirmed = new ConfirmedSource(action.headBranch, link?.headBranch);
  const read = async () => {
    const pr = await confirmed.read(prs, repository, number);
    if (
      pr.repository.toLowerCase() !== repository.toLowerCase() || pr.number !== number ||
      pr.headRepository?.toLowerCase() !== repository.toLowerCase() ||
      !confirmed.confirms(pr.headBranch) || pr.baseBranch !== action.baseBranch ||
      !["open", "closed", "merged"].includes(pr.state) || !/^[a-f0-9]{40}$/i.test(pr.head)
    ) return;
    const base = pr.state === "open" ? await prs.baseTip(repository, pr.baseBranch) : pr.base;
    if (!/^[a-f0-9]{40}$/i.test(base)) return;
    return { head: pr.head, state: pr.state, draft: pr.draft, base, reported: pr.base };
  };
  const before = await read();
  if (!before) throw new DirectorRefusal("conflict", "The stopped review target changed");
  if (
    posted && before.state === "open" && before.head === action.head &&
    before.base === action.baseTip
  ) return false;
  await releaseStoppedReviewer(record, assignment, async () => {
    const author = await (source.workerAuthor ?? verifiedWorkerAuthor)(assignment.worker, options);
    if (
      !author || !await source.stopped(assignment) ||
      !(posted
        ? await source.historicalPost!(assignment, author)
        : await source.terminalReviewUnposted!(assignment, author)) ||
      JSON.stringify(await read()) !== JSON.stringify(before) ||
      !await source.stopped(assignment) ||
      (!posted && !await refusedBeforePosting(assignment, options.env))
    ) return;
    const next = before.state !== "open" || (link && !stillSelected(record, link))
      ? "recheck linked issues without dispatch"
      : `reassess ${before.head} against ${before.base}`;
    const outcome = posted
      ? "Verified superseded post for"
      : "Stopped before posting the review of";
    return `${outcome} ${action.head}. Next check: ${next}`;
  }, options);
  return true;
}

/** Finish a stopped turn only after its actual review or repair outcome can be read. */
export async function finishPrHandoff(
  runId: string,
  key: string,
  handoffId: string,
  source: PrHandoffSource,
  options: DirectorOptions = {},
  automatic = false,
): Promise<{ status: "completed" | "failed" | "released" }> {
  await reconcileWorkerNotices(runId, options);
  const saved = await readRun(runId, options);
  const assignment = "record" in saved ? activeAssignment(saved.record, key) : undefined;
  const action = assignment?.prAction;
  if (
    !assignment || !assignment.pullRequest || !action || assignment.status !== "dispatched" ||
    assignment.handoffs.at(-1)?.id !== handoffId || !assignment.worker.sessionRef
  ) {
    throw new DirectorRefusal("conflict", "The verified PR worker is unavailable");
  }
  const prNumber = assignment.pullRequest.number;
  if (
    "record" in saved &&
    blocksRunningWork(saved.record, key, assignmentAllowances(assignment))
  ) {
    throw new DirectorRefusal(
      "conflict",
      "A pending question needs resolution before finishing this handoff",
    );
  }
  if (
    "record" in saved && assignment.skill === "pr-review" &&
    ((assignment.handoffs.at(-1)?.notices?.length &&
      !saved.record.reviewPosts?.some((post) => post.handoffId === handoffId)) ||
      (automatic && source.historicalPost &&
        saved.record.reviewPosts?.some((post) =>
          post.handoffId === handoffId && post.status === "posted"
        ))) &&
    await settleStoppedReview(saved.record, assignment, source, options)
  ) {
    return { status: "released" };
  }
  // Inspect ownership against the original issues even if discovery has moved on.
  const link = action.linkedIssues && "record" in saved
    ? savedLink(saved.record, assignment.repository, prNumber)
    : undefined;
  if (action.linkedIssues && !link) {
    throw new DirectorRefusal("conflict", "The original issue link is unavailable");
  }
  const repairLink = assignment.skill === "fix-pr" ? link : undefined;
  const unposted = assignment.skill === "pr-review" && link && "record" in saved &&
    !stillSelected(saved.record, link) &&
    !saved.record.reviewPosts?.some((post) => post.handoffId === handoffId);
  let item: QueueItemEvidence;
  let stopped: boolean;
  let author: string;
  try {
    stopped = await source.stopped(
      assignment,
      assignment.skill === "pr-review" && link ? true : undefined,
    );
    if (!stopped) throw new Error("The worker is still running");
    author = await (source.workerAuthor ?? verifiedWorkerAuthor)(assignment.worker, options);
    item = await source.inspect(assignment.repository, prNumber, link?.issues, {
      key: assignment.key,
      handoffId,
    });
    if (
      assignment.skill === "pr-review" && source.reviewed && !unposted &&
      item.pullRequest.state === "open"
    ) {
      item = { ...item, review: await source.reviewed(assignment, item, author) };
    }
  } catch {
    throw new DirectorRefusal("unreadable", "The worker or PR result cannot be verified");
  }
  // Every read has to confirm the source branch that this handoff was prepared or verified on.
  const confirmed = new ConfirmedSource(
    action.headBranch,
    assignment.handoffs.at(-1)?.verifiedTarget?.branch,
  );
  const pr = item.pullRequest;
  if (link && "record" in saved && pr.state !== "open") {
    const prs = source.pullRequests;
    if (
      !prs || !matchesLink(saved.record, assignment.repository, prNumber, action) ||
      pr.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
      pr.number !== prNumber || !["closed", "merged"].includes(pr.state) ||
      pr.head !== action.head || pr.headBranch !== link.headBranch ||
      pr.headRepository !== link.headRepository || pr.baseBranch !== action.baseBranch ||
      !confirmed.confirms(pr.headBranch) ||
      (assignment.skill === "pr-review" &&
        (item.activeAuthor === true || item.repairInProgress === true)) ||
      (assignment.skill === "fix-pr" && (!assignment.worktreeDigest ||
        !assignment.worktree || assignment.worktree !== action.worktree)) ||
      (assignment.skill === "pr-review" && !source.terminalReviewUnposted)
    ) throw new DirectorRefusal("conflict", "The stopped closed handoff cannot be verified");
    const unchanged = async () => {
      const latest = await confirmed.read(prs, assignment.repository, prNumber);
      return compareReadings(readPullRequest(pr), readPullRequest(latest)) === "same" &&
        await source.stopped(assignment, assignment.skill === "pr-review" ? true : undefined) &&
        (assignment.skill !== "pr-review" || !!source.terminalReviewUnposted &&
            await source.terminalReviewUnposted(assignment)) &&
        await source.stopped(assignment, assignment.skill === "pr-review" ? true : undefined) &&
        compareReadings(
            readPullRequest(pr),
            readPullRequest(
              await confirmed.read(prs, assignment.repository, prNumber),
            ),
          ) === "same";
    };
    if (!await unchanged()) throw new DirectorRefusal("conflict", "The closed handoff changed");
    await finishVerifiedPrAssignment(
      runId,
      assignment,
      handoffId,
      "failed",
      `${
        assignment.skill === "fix-pr" ? "Repair" : "Review"
      } stopped after the linked pull request closed`,
      options,
      undefined,
      undefined,
      unchanged,
    );
    return { status: "failed" };
  }
  const unpushed = repairLink && "record" in saved && !stillSelected(saved.record, repairLink) &&
    pr.head === action.head;
  if (
    !stopped ||
    pr.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
    pr.number !== prNumber || pr.state !== "open" ||
    !confirmed.confirms(pr.headBranch) || pr.baseBranch !== action.baseBranch ||
    !item.currentBaseTip || !/^[0-9a-f]{40}$/i.test(item.currentBaseTip)
  ) {
    throw new DirectorRefusal("conflict", "The worker or current PR checks are incomplete");
  }

  // Releasing a stopped handoff confers no approval. Verify the original issue set
  // against stable *current* refs, even when a review can no longer be submitted.
  // A different repair head may be a published result and must go through normal verification.
  if (link && "record" in saved && (unposted || unpushed)) {
    const prs = source.pullRequests;
    if (
      !prs || !matchesLink(saved.record, assignment.repository, prNumber, action) ||
      pr.headBranch !== link.headBranch || pr.headRepository !== link.headRepository ||
      !/^[0-9a-f]{40}$/i.test(pr.head) ||
      (unposted && (!item.review || item.review.head !== pr.head ||
        item.review.baseTip !== item.currentBaseTip || item.activeAuthor !== false ||
        item.repairInProgress !== false || await hasPostedReviewForHead(
          item.review.findings,
          action.head,
          assignment.repository,
          prNumber,
          action.baseTip,
          [saved.record],
        ))) ||
      // stopped() checks the recorded post-turn fingerprint. Local repairs can be
      // ahead of the remote. Never replace their checkout or credit an unpushed head.
      (unpushed && (!assignment.worktreeDigest || !assignment.worktree ||
        assignment.worktree !== action.worktree))
    ) throw new DirectorRefusal("conflict", "The stopped handoff cannot be verified");
    await verifyIssueLink(
      saved.record,
      { ...link, head: pr.head },
      source.issueHistory?.() ?? openPrHistory(),
    );
    const latest = await confirmed.read(prs, assignment.repository, prNumber);
    if (
      latest.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
      latest.number !== prNumber ||
      compareReadings(readPullRequest(pr), readPullRequest(latest)) !== "same" ||
      await prs.baseTip(assignment.repository, action.baseBranch) !== item.currentBaseTip ||
      !await source.stopped(assignment)
    ) throw new DirectorRefusal("conflict", "The worker or pull request changed before release");
    await finishVerifiedPrAssignment(
      runId,
      assignment,
      handoffId,
      "failed",
      repairLink
        ? "Repair stopped before pushing after all linked issues left the selection"
        : "Review stopped before posting after all linked issues left the selection",
      options,
    );
    return { status: "failed" };
  }
  if (
    item.activeAuthor !== false || item.repairInProgress !== false ||
    item.currentBaseTip !== action.baseTip || !item.review ||
    item.review.head !== pr.head || item.review.baseTip !== item.currentBaseTip ||
    !["passed", "failed"].includes(item.review.checks) ||
    !["clean", "conflicting"].includes(item.review.mergeable)
  ) {
    throw new DirectorRefusal("conflict", "The worker or current PR checks are incomplete");
  }
  const decision =
    reviewQueue([{ ...item, activeAuthor: false, repairInProgress: false }]).items[0];
  let repaired: { head: string; readAt: string } | undefined;
  let receipt: {
    repository: string;
    number: number;
    head: string;
    baseBranch: string;
    baseTip: string;
    reviewer: string;
    approved: boolean;
  } | undefined;
  if (assignment.skill === "pr-review") {
    if (link && "record" in saved) {
      if (
        !matchesLink(saved.record, assignment.repository, prNumber, action) ||
        pr.head !== link.head || pr.headBranch !== link.headBranch ||
        pr.headRepository !== link.headRepository
      ) {
        throw new DirectorRefusal("conflict", "The linked review target changed");
      }
      await verifyIssueLink(saved.record, link, source.issueHistory?.() ?? openPrHistory());
    }
    const posted = decideReview({ ...item.review, checks: "passed", mergeable: "clean" });
    if (
      item.pullRequest.head !== action.head || item.currentBaseTip !== action.baseTip ||
      item.review.reviewer !== author ||
      !["ready", "fix-small", "fix-implementer"].includes(posted.kind)
    ) {
      throw new DirectorRefusal(
        "conflict",
        "A current signed review by the assigned worker is required",
      );
    }
    {
      if (!source.pullRequests) {
        throw new DirectorRefusal("unreadable", "Fresh PR references are required");
      }
      let latest: Awaited<ReturnType<PullRequestSource["read"]>>;
      let base: string;
      try {
        latest = await confirmed.read(source.pullRequests, assignment.repository, prNumber);
        base = await source.pullRequests.baseTip(assignment.repository, action.baseBranch);
      } catch {
        throw new DirectorRefusal("unreadable", "The reviewed references cannot be reread");
      }
      if (
        latest.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
        latest.number !== prNumber || latest.state !== "open" ||
        latest.head !== action.head || latest.baseBranch !== action.baseBranch ||
        latest.draft !== pr.draft ||
        !confirmed.confirms(latest.headBranch) ||
        base !== action.baseTip
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The reviewed references changed before recording the review",
        );
      }
      receipt = {
        repository: assignment.repository,
        number: prNumber,
        head: action.head,
        baseBranch: action.baseBranch,
        baseTip: action.baseTip,
        reviewer: author,
        approved: posted.kind === "ready" && item.review.checks === "passed" &&
          item.review.mergeable === "clean",
      };
    }
  } else if (assignment.skill === "fix-pr") {
    if (automatic) {
      const comments = (item.review.findings as { comments?: { body: string }[] }).comments;
      if (
        !Array.isArray(comments) ||
        comments.filter(({ body }) =>
            signature(body, "Fixed") === author &&
            [...body.matchAll(/(?<![\w-])[0-9a-f]{7,40}(?![\w-])/gi)].some(([oid]) =>
              pr.head.startsWith(oid.toLowerCase())
            )
          ).length !== 1
      ) {
        throw new DirectorRefusal("conflict", "The signed repair comment has not been verified");
      }
    }
    if (!source.pullRequests || !assignment.worktree || !assignment.worktreeDigest) {
      throw new DirectorRefusal("unreadable", "A verified repair checkout is required");
    }
    const prs = source.pullRequests, readAt = (options.now?.() ?? new Date()).toISOString();
    repaired = { head: item.pullRequest.head, readAt };
    const reread = () => confirmed.read(prs, assignment.repository, prNumber);
    const latest = await reread();
    const latestBase = await source.pullRequests.baseTip(assignment.repository, action.baseBranch);
    const checkout = await source.checkout(
      assignment.repository,
      assignment.worktree,
      item.pullRequest.head,
      "fix-pr",
    );
    const after = await reread();
    const afterBase = await source.pullRequests.baseTip(assignment.repository, action.baseBranch);
    const afterCheckout = await source.checkout(
      assignment.repository,
      assignment.worktree,
      item.pullRequest.head,
      "fix-pr",
    );
    if (
      latest.state !== "open" || latest.head !== item.pullRequest.head ||
      !confirmed.confirms(latest.headBranch) ||
      latest.baseBranch !== action.baseBranch || latestBase !== action.baseTip ||
      compareReadings(readPullRequest(latest), readPullRequest(after)) !== "same" ||
      afterBase !== latestBase ||
      checkout !== assignment.worktreeDigest || afterCheckout !== checkout ||
      !await source.stopped(assignment)
    ) {
      throw new DirectorRefusal("conflict", "The repaired head or checkout changed");
    }
    if (repairLink && "record" in saved) {
      if (
        (repairLink.head !== action.head && repairLink.head !== latest.head) ||
        !matchesLink(saved.record, assignment.repository, prNumber, {
          ...action,
          head: repairLink.head,
        }) ||
        latest.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
        latest.number !== prNumber || latest.headBranch !== repairLink.headBranch ||
        latest.headRepository !== repairLink.headRepository ||
        latest.headBranch !== item.pullRequest.headBranch ||
        latest.base !== item.pullRequest.base ||
        latest.headRepository !== item.pullRequest.headRepository ||
        latest.draft !== item.pullRequest.draft
      ) throw new DirectorRefusal("conflict", "The linked repair target changed");
      await verifyIssueLink(
        saved.record,
        { ...repairLink, head: latest.head },
        source.issueHistory?.() ?? openPrHistory(),
      );
    }
    if (item.pullRequest.head !== action.head && item.review.checks === "failed") {
      const branch = item.branch, version = item.version;
      if (
        !branch || !version || branch.head !== item.pullRequest.head ||
        version.head !== item.pullRequest.head ||
        branch.baseTip !== action.baseTip || version.baseTip !== action.baseTip ||
        (branch.baseBranch !== undefined && branch.baseBranch !== action.baseBranch) ||
        (version.baseBranch !== undefined && version.baseBranch !== action.baseBranch) ||
        (item.pullRequest.base !== action.baseTip &&
          (branch.reportedBase !== item.pullRequest.base ||
            branch.reportedBaseState !== "ancestor")) ||
        !["current", "behind"].includes(branch.state) ||
        !["current", "needs-bump", "not-applicable"].includes(version.state) ||
        item.activeAuthor !== false || item.repairInProgress !== false
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The stopped repair or its current evidence is uncertain",
        );
      }
      await finishVerifiedPrAssignment(
        runId,
        assignment,
        handoffId,
        "failed",
        "Verified repair checks failed",
        options,
        undefined,
        repaired,
      );
      return { status: "failed" };
    }
    if (
      item.review.checks !== "passed" || item.review.mergeable !== "clean" ||
      item.pullRequest.head === action.head || decision.action !== "review"
    ) {
      throw new DirectorRefusal(
        "conflict",
        "A changed, checked PR awaiting independent review is required",
      );
    }
  } else throw new DirectorRefusal("conflict", "The assignment is not a PR action");
  await finishVerifiedPrAssignment(
    runId,
    assignment,
    handoffId,
    "completed",
    "Verified PR action result",
    options,
    receipt,
    repaired,
  );
  return { status: "completed" };
}

function inspectionDigest(
  { review, pullRequest, ...rest }: QueueItemEvidence,
  selection: PrSelection,
  worker: WorkerRef,
  run: RunRecord,
  consumingCheckout = false,
) {
  const { repository, number } = pullRequest, link = savedLink(run, repository, number);
  // A repair handoff consumes the created checkout. Its identity and contents stay fixed.
  const checkouts = prCheckouts(run, repository, number).map((claim) =>
    consumingCheckout && claim.status === "created" ? { ...claim, status: "consumed" } : claim
  );
  return invocationDigest(spelled([
    link && run.coordinator.generation,
    link?.issues.map(issueKey).sort(),
    checkouts,
    readPullRequest(pullRequest),
    rest,
    review && spelledReview(review),
    selection,
    worker,
  ]));
}

export async function preparePrHandoff(
  runId: string,
  target: {
    repository: string;
    number: number;
    skill: PrSelection["skill"];
    worker: WorkerRef;
    worktree: string;
    instructions: string;
    directReview?: true;
  },
  source: PrHandoffSource,
  options: DirectorOptions = {},
): Promise<{ key: string; handoffId: string; taskName: string; prompt: string }> {
  await reconcileWorkerAllowances(runId, options);
  const run = await readRun(runId, options);
  if (!("record" in run)) throw new DirectorRefusal("unreadable", "The run cannot be read");
  if (!target.worktree.startsWith("/") || !target.instructions.trim() || target.worker.sessionRef) {
    throw new DirectorRefusal(
      "conflict",
      "An unstarted worker, checkout and instructions are required",
    );
  }
  issueKey({ repo: target.repository, number: target.number });
  if (/[\r\n\0]/.test(target.worktree)) {
    throw new DirectorRefusal("conflict", "Invalid worktree path");
  }
  const worker = target.worker;
  if (
    !supportedNewLaunch(worker.tool, worker.model) ||
    (worker.tool === "agy" && worker.effort !== "high")
  ) {
    throw new DirectorRefusal("conflict", "The worker model or effort is unsupported");
  }
  let live: LiveStarts | undefined;
  if (run.record.scope.kind === "prs") {
    if (!source.pullRequests) {
      throw new DirectorRefusal("unreadable", "A fresh repository PR list is required");
    }
    if (run.record.scope.order === "oldest-first") {
      live = await refreshForStart(runId, source, options);
    } else await refreshPullRequestRun(runId, source.pullRequests, options);
  }
  const prefix = target.worker.tool === "codex" ? "$" : "/";
  const handoffId = crypto.randomUUID();
  const key = `pr:${target.repository}#${target.number}`;
  const inspect = async () => {
    const item = await source.inspect(target.repository, target.number);
    if (
      item.pullRequest.repository.toLowerCase() !== target.repository.toLowerCase() ||
      item.pullRequest.number !== target.number || item.pullRequest.state !== "open"
    ) {
      throw new DirectorRefusal("conflict", "The pull request target changed");
    }
    const decision = reviewQueue([item]).items[0];
    const selection = await source.select(
      target.repository,
      target.number,
      target.worker,
      target.skill,
      target.directReview,
    );
    if (selection?.eligible === false) {
      throw new DirectorRefusal(
        "conflict",
        `The ${worker.model} worker or independent reviewer is ineligible: ${
          selection.reason?.trim() || "no reason was given"
        }`,
      );
    }
    if (
      !selection || selection.eligible !== true || selection.workerSettingsVerified !== true ||
      selection.model !== target.worker.model ||
      selection.skill !== target.skill || selection.action !== decision.action ||
      !independentSelection(target.worker, selection) ||
      !selection.reviewer?.trim() || !selection.reason?.trim() ||
      (target.skill === "pr-review" && decision.action !== "review") ||
      (target.skill === "fix-pr" &&
        !["fix-small", "fix-implementer", "repair-base"].includes(decision.action))
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The current finding, worker or independent reviewer is ineligible",
      );
    }
    const digest = await source.checkout(
      target.repository,
      target.worktree,
      item.pullRequest.head,
      target.skill,
    );
    if (!/^[0-9a-f]{64}$/i.test(digest) || !item.currentBaseTip) {
      throw new DirectorRefusal("unreadable", "Checkout or base evidence is unreadable");
    }
    if (!isBranchName(item.pullRequest.headBranch)) {
      throw new DirectorRefusal(
        "unreadable",
        "The source branch of the pull request is unreadable",
      );
    }
    return { item, selection, digest };
  };
  let initial: Awaited<ReturnType<typeof inspect>>;
  try {
    initial = await inspect();
  } catch (error) {
    if (error instanceof DirectorRefusal || error instanceof UncertainAuthorship) throw error;
    throw new DirectorRefusal("unreadable", "PR handoff evidence is unreadable");
  }
  const handoff = target.skill === "fix-pr"
    ? `Director run ${runId}, assignment ${key}, handoff ${handoffId}, PR ${target.repository}#${target.number}, reserved checkout ${target.worktree}. Wait for the coordinator to observe your actual session and model, verify this assignment with director:resolve-repair, and return the verified target before making any edits. Do not edit files, start another worker, ask Josh for a standalone command, or fall back to a standalone target call while waiting. The assigned worktree is already claimed and verified for this repair. Reuse it; do not remove, reset, recreate, or clean up the worktree or branch. After the coordinator returns the verified target for this handoff, prepare and check the repair and its signed fix comment there. Do not push. Return the exact local, remote and base commits, checks report and fix comment to the coordinator for the guarded Director push. Josh alone answers any force-push confirmation.`
    : `Director run ${runId}, assignment ${key}, handoff ${handoffId}. Perform the independent review. When posting through the guarded post-pr-review command, include --director-run ${runId} --director-handoff ${handoffId} --head-sha ${initial.item.pullRequest.head}. For a native worker, wait for the coordinator to observe your session before posting. Do not mark ready or merge.`;
  const prompt =
    `${prefix}${target.skill} ${target.repository}#${target.number}\n\n${handoff}\n\n${target.instructions}` +
    (target.skill === "fix-pr" ? "\n\n" + REPORT_WORK : "");
  const link = savedLink(run.record, target.repository, target.number);
  const consuming = target.skill === "fix-pr" &&
    prCheckouts(run.record, target.repository, target.number).some((claim) =>
      claim.status === "created"
    );
  const expected = reservedInspection(initial.item, link ? runId : undefined, consuming);
  const action = {
    ...(target.skill === "fix-pr" ? { title: initial.item.pullRequest.title } : {}),
    ...(link ? { linkedIssues: link.issues.map(issueKey).sort() } : {}),
    inspectionDigest: await inspectionDigest(
      expected,
      initial.selection,
      worker,
      run.record,
      consuming,
    ),
    head: initial.item.pullRequest.head,
    headBranch: initial.item.pullRequest.headBranch,
    baseBranch: initial.item.pullRequest.baseBranch,
    baseTip: initial.item.currentBaseTip!,
    worktree: target.worktree,
    worktreeDigest: initial.digest,
    action: initial.selection.action,
    reviewer: initial.selection.reviewer,
    ...(initial.selection.reviewerTool ? { reviewerTool: initial.selection.reviewerTool } : {}),
    promptDigest: await invocationDigest(prompt),
    ...(target.directReview ? { directReview: true as const } : {}),
  };
  // Selecting took time: what holds an older pull request back must still be true now.
  const latest = live
    ? await live.reread(target.repository, target.number)
    : initial.item.publicationDigests
    ? await source.inspect(target.repository, target.number)
    : undefined;
  if (latest && !sameInspection(initial.item, latest)) {
    throw new DirectorRefusal(
      "conflict",
      "The pull request changed during this start; refresh the queue again",
    );
  }
  const claim = await claimPullRequestAction(
    runId,
    {
      repository: target.repository,
      number: target.number,
      targetKind: "pr",
      skill: target.skill,
      worker: target.worker,
      pullRequest: { number: target.number },
      prAction: action,
      selectionReason: initial.selection.reason,
    },
    handoffId,
    options,
    live,
    link ? run.record : undefined,
  );
  try {
    const current = await inspect();
    if (
      !sameInspection(expected, current.item) || current.digest !== initial.digest ||
      JSON.stringify(current.selection) !== JSON.stringify(initial.selection)
    ) throw new Error("PR evidence changed");
    const taskName = await nativeTaskName(
      claim.handoffId,
      target.repository,
      target.number,
      target.skill,
      target.worker.model,
      target.worker.effort,
      action.promptDigest,
    );
    await finishPrPreparation(claim, false, options);
    return { key: claim.key, handoffId: claim.handoffId, taskName, prompt };
  } catch (error) {
    await finishPrPreparation(claim, true, options);
    if (error instanceof DirectorRefusal || error instanceof UncertainAuthorship) throw error;
    throw new DirectorRefusal("conflict", "PR evidence changed before the handoff");
  }
}

/** A base advance invalidates the pinned link. Read the live issue set without granting a launch. */
async function refuseAdvancedReview(
  record: RunRecord,
  assignment: RunRecord["assignments"][number],
  source: PrHandoffSource,
  options: DirectorOptions,
): Promise<AgyOutcome | undefined> {
  const { repository, number, prAction: action, key } = assignment;
  const link = savedLink(record, repository, number);
  const handoff = assignment.handoffs.at(-1)!;
  const { baseAdvanced, terminalReviewUnposted, issueHistory } = source;
  if (
    assignment.worker.tool !== "agy" || assignment.skill !== "pr-review" ||
    assignment.pullRequest?.number !== number || !action?.linkedIssues?.length ||
    !action.inspectionDigest || !action.headBranch || action.sourceUnknown || action.directReview ||
    !link || !baseAdvanced || !terminalReviewUnposted || !issueHistory ||
    !link.issues.every((issue) =>
      record.selectedIssueRefs?.some((ref) => issueKey(ref) === issueKey(issue))
    )
  ) return;
  const read = async () => {
    await verifyLinkedAction(record, assignment, issueHistory());
    const item = await source.inspect(repository, number, link.issues);
    const { pullRequest: pr, currentBaseTip: tip, review } = item;
    if (
      !tip || tip === action.baseTip || pr.head !== action.head ||
      pr.repository.toLowerCase() !== repository.toLowerCase() || pr.number !== number ||
      pr.headRepository?.toLowerCase() !== repository.toLowerCase() ||
      pr.headBranch !== action.headBranch || pr.baseBranch !== action.baseBranch ||
      pr.draft !== link.draft || item.branch?.state !== "behind" ||
      reviewQueue([item]).items[0].action !== "repair-base" ||
      !review || review.head !== pr.head || review.baseTip !== tip ||
      (review.baseBranch !== undefined && review.baseBranch !== action.baseBranch) ||
      await source.checkout(repository, action.worktree, action.head, "pr-review") !==
        action.worktreeDigest
    ) return;
    await baseAdvanced(repository, action.baseTip, tip);
    return item;
  };
  const first = await read();
  if (!first) return;
  const findings = first.review!.findings;
  const activity = hasRemoteActivitySinceAttempt(findings, handoff.intendedAt, action.head);
  const note = activity ? " A separate signed review remains on the original head." : "";
  const reason =
    `Review refused before launch. ${action.baseBranch} advanced from ${action.baseTip} to ${first.currentBaseTip}.${note} Refresh the queue for branch repair.`;
  await refuseStaleReview(record, key, handoff.id, reason, async (refused) => {
    if (!await source.stopped(refused)) return false;
    const latest = await read();
    if (!latest || !sameInspection(first, latest)) return false;
    const settled = activity
      ? !!findings && await source.separateReview?.(assignment, findings) === true
      : await terminalReviewUnposted(assignment);
    return settled && await source.stopped(refused);
  }, options);
  return { evidence: { notStarted: true }, turn: "failed", launchRefusal: reason };
}

/** Recheck the prepared action and use the existing provider adapter exactly once. */
export async function launchPrHandoff(
  runId: string,
  key: string,
  handoffId: string,
  prompt: string,
  source: PrHandoffSource,
  options: {
    director?: DirectorOptions;
    launchClaude?: typeof runClaudeTurn;
    launchAgy?: typeof runAgyPrAction;
    launchCodex?: LaunchCodex;
    recheckOnly?: boolean;
    claudeBusy?: () => Promise<boolean>;
  } = {},
): Promise<ClaudeOutcome | AgyOutcome | CodexExecOutcome> {
  const saved = await readRun(runId, options.director);
  const assignment = "record" in saved ? activeAssignment(saved.record, key) : undefined;
  const action = assignment?.prAction;
  if (
    !("record" in saved) || !assignment || !action || action.launchConsumed ||
    assignment.status !== "intended" ||
    assignment.handoffs.at(-1)?.id !== handoffId || assignment.handoffs.at(-1)?.launchRefusal ||
    assignment.handoffs.at(-1)?.agyPrRoute ||
    !assignment.pullRequest ||
    !["fix-pr", "pr-review"].includes(assignment.skill) ||
    await invocationDigest(prompt) !== action.promptDigest ||
    !prompt.startsWith(
      `${
        assignment.worker.tool === "codex" ? "$" : "/"
      }${assignment.skill} ${assignment.repository}#${assignment.number}\n\n`,
    )
  ) {
    throw new DirectorRefusal("conflict", "The prepared PR handoff is unavailable");
  }
  const skill = assignment.skill as PrSelection["skill"], { worker } = assignment;
  // Nothing may free a claim whose coordinator starts native workers: one may already run.
  if (
    worker.tool === "codex" && (await verifyCoordinator(options.director)).tool !== "claude-code"
  ) {
    throw new DirectorRefusal("conflict", "Codex handoffs use the native agent tool");
  }
  // Record only verified pre-start failures; do not settle an uncertain Codex launch here.
  const rememberRefusal = async (error: unknown): Promise<never> => {
    if (
      (error instanceof UncertainAuthorship || error instanceof LaunchEvidenceRefusal) &&
      worker.tool !== "codex"
    ) {
      await recordPrLaunchRefusal(
        runId,
        key,
        handoffId,
        worker.tool,
        error.message,
        options.director,
      )
        .catch(() => {});
    }
    throw error;
  };
  const refused = async () => {
    try {
      return await refuseAdvancedReview(saved.record, assignment, source, options.director ?? {});
    } catch (error) {
      if (error instanceof DirectorRefusal) throw error;
      throw new DirectorRefusal("unreadable", "The unused review evidence is unreadable");
    }
  };
  if (options.recheckOnly) {
    const result = await refused();
    if (result) return result;
    throw new DirectorRefusal("conflict", "No unused linked review with a verified base advance");
  }
  let question: PrSelection["question"];
  /** A refused Codex launch is saved as unused, so that the repair or review can be prepared again. */
  const unused = async (error: unknown): Promise<never> => {
    if (worker.tool === "codex") {
      const { generation } = saved.record.coordinator;
      await settleUnusedLaunch(runId, key, handoffId, { ...worker, generation }, options.director);
      if (question) {
        // Saving takes the run's lock, so the question of that selection waited until here.
        const read = { readUnder: saved.record.coordinator, ...options.director };
        await recordCapacityQuestion(runId, question.allowance, question.text, read).catch(
          (failed) => {
            const [reason, cause] = [error, failed].map((item) => (item as Error).message);
            throw new DirectorRefusal(
              error instanceof DirectorRefusal ? error.kind : "unreadable",
              `${reason}. Its question about the ${
                question!.allowance
              } allowance could not be saved: ${cause}`,
              error instanceof DirectorRefusal ? error.reason : undefined,
            );
          },
        );
      }
    }
    throw error;
  };
  /** Require the live pull request, its findings, the checkout and the selection as prepared. */
  const requireTarget = async (locked = false) => {
    let item: QueueItemEvidence;
    let selection: PrSelection;
    let fingerprint: string;
    try {
      item = await source.inspect(assignment.repository, assignment.number);
    } catch {
      if (!locked) {
        const result = await refused();
        if (result) return result;
      }
      throw new DirectorRefusal("unreadable", "Current PR inspection evidence is unreadable");
    }
    if (item.currentBaseTip !== action.baseTip && !locked) {
      const result = await refused();
      if (result) return result;
      throw new DirectorRefusal("conflict", "The PR target changed");
    }
    try {
      selection = await source.select(
        assignment.repository,
        assignment.number,
        assignment.worker,
        skill,
        undefined,
        locked,
      );
      question = selection?.question;
      fingerprint = await source.checkout(
        assignment.repository,
        action.worktree,
        action.head,
        skill,
      );
    } catch (error) {
      if (error instanceof UncertainAuthorship || error instanceof LaunchEvidenceRefusal) {
        if (locked) throw error;
        return await rememberRefusal(error);
      }
      throw new DirectorRefusal("unreadable", "Current PR handoff evidence is unreadable");
    }
    const decision = reviewQueue([item]).items[0];
    if (
      item.pullRequest.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
      item.pullRequest.number !== assignment.number || item.pullRequest.state !== "open" ||
      item.pullRequest.head !== action.head || item.pullRequest.baseBranch !== action.baseBranch ||
      !new ConfirmedSource(action.headBranch).confirms(item.pullRequest.headBranch) ||
      item.currentBaseTip !== action.baseTip || fingerprint !== action.worktreeDigest ||
      decision.action !== action.action || !selection || selection.eligible !== true ||
      selection.workerSettingsVerified !== true ||
      !independentSelection(assignment.worker, selection) ||
      action.inspectionDigest !==
        await inspectionDigest(item, selection, assignment.worker, saved.record) ||
      selection.model !== assignment.worker.model || selection.skill !== skill ||
      selection.action !== action.action || selection.reviewer !== action.reviewer ||
      action.reviewerTool !== undefined && selection.reviewerTool !== action.reviewerTool
    ) {
      throw new DirectorRefusal(
        "conflict",
        `The PR, findings, checkout or worker selection changed${
          selection && selection.eligible !== true ? `: ${selection.reason}` : ""
        }`,
        "pull-request-changed",
      );
    }
  };
  if (worker.tool === "codex") await requireOwnedRun(runId, options.director);
  const refusal = await requireTarget().catch(unused);
  if (refusal) return refusal;
  if (
    !supportedNewLaunch(worker.tool, worker.model) ||
    (worker.tool === "agy" && worker.effort !== "high")
  ) {
    throw new DirectorRefusal("conflict", "The prepared worker selection is unavailable");
  }
  let outcome: ClaudeOutcome | AgyOutcome | CodexExecOutcome;
  if (worker.tool === "codex") {
    outcome = await runConsumedTurn(
      {
        cwd: action.worktree,
        prompt,
        model: worker.model,
        effort: worker.effort ?? "",
        onStart: async ({ sessionRef }) => {
          await recordCodexWorkerStart(
            runId,
            key,
            handoffId,
            sessionRef,
            worker.model,
            true,
            options.director,
          );
        },
      },
      options.launchCodex ?? ((turn) => runCodexExecTurn(turn, options.director?.env)),
      (start) =>
        consumePrLaunch(
          runId,
          key,
          handoffId,
          "codex",
          worker.model,
          action,
          options.director,
          saved.record,
          {
            target: async () => {
              await requireTarget(true);
            },
            checkout: async () => {
              const digest = await source.checkout(
                assignment.repository,
                action.worktree,
                action.head,
                skill,
              ).catch(() => undefined);
              if (digest !== action.worktreeDigest) {
                throw new DirectorRefusal(
                  "conflict",
                  "The PR checkout changed before the launch",
                  "checkout-changed",
                );
              }
            },
            start,
          },
        ),
    ).catch(unused);
  } else if (worker.tool === "claude-code") {
    if (options.claudeBusy) {
      let busy = true;
      let refusalReason = "The Claude Code reviewer tool is busy before launch";
      try {
        busy = await options.claudeBusy();
      } catch {
        busy = true;
        refusalReason = "Claude Code process state could not be checked before launch";
      }
      if (busy) {
        await recordPrLaunchRefusal(
          runId,
          key,
          handoffId,
          "claude-code",
          refusalReason,
          options.director,
        );
        return { evidence: {}, turn: "unknown" };
      }
    }
    await consumePrLaunch(
      runId,
      key,
      handoffId,
      "claude-code",
      worker.model,
      action,
      options.director,
      saved.record,
    ).catch(rememberRefusal);
    try {
      outcome = await (options.launchClaude ?? runClaudeTurn)({
        cwd: action.worktree,
        prompt,
        model: worker.model,
        effort: worker.effort!,
        ultracode: worker.ultracode!,
        onStart: async (started) => {
          if (started.model !== worker.model) {
            throw new Error("The Claude worker start did not match its handoff");
          }
          await recordClaudePrStart(
            runId,
            key,
            handoffId,
            started.sessionRef,
            worker.model,
            options.director,
          );
        },
      });
    } catch {
      outcome = { evidence: {}, turn: "unknown" };
    }
  } else {
    const home = (options.director?.env ?? ((name) => Deno.env.get(name)))("HOME");
    if (!home) throw new DirectorRefusal("unreadable", "HOME is unavailable");
    // Never pair a new launcher with another checkout's older guard.
    if (
      !options.launchAgy && await Deno.realPath(new URL("./agy_pr_guard.ts", import.meta.url)) !==
        await Deno.realPath(`${home}/WebJamApps/web-jam-tools/src/director/agy_pr_guard.ts`)
    ) {
      throw new DirectorRefusal("conflict", "Run launch-pr from the installed Director checkout");
    }
    const challenge = crypto.randomUUID();
    const bound = await bindAgyPrLaunch(
      saved.record,
      key,
      handoffId,
      await invocationDigest(challenge),
      options.director ?? {},
    ).catch(rememberRefusal);
    try {
      outcome = await (options.launchAgy ?? runAgyPrAction)({
        home,
        challenge,
        runId,
        key,
        handoffId,
        model: worker.model,
        cwd: action.worktree,
        prompt,
        onStart: async (started) => {
          const family = AGY_MODEL_FAMILIES.find((entry) =>
            worker.model === `${entry.slugStem}-high`
          );
          if (
            !family || ![worker.model, `${family.displayStem} (High)`].includes(started.model) ||
            await Deno.realPath(started.cwd) !== await Deno.realPath(action.worktree)
          ) throw new Error("The agy worker start did not match its handoff");
          await recordAgyPrStart(
            runId,
            key,
            handoffId,
            started.sessionRef,
            worker.model,
            options.director,
            started.cwd,
          );
        },
      });
    } catch {
      outcome = { evidence: {}, turn: "unknown" };
    }
    const family = AGY_MODEL_FAMILIES.find((entry) => worker.model === `${entry.slugStem}-high`);
    if (family && outcome.evidence.reportedModel === `${family.displayStem} (High)`) {
      outcome.evidence.reportedModel = worker.model;
    }
    const afterAgy = await readRun(runId, options.director);
    const current = "record" in afterAgy ? activeAssignment(afterAgy.record, key) : undefined;
    const latest = current?.handoffs.at(-1);
    if (
      current && latest?.id === handoffId && !current.prAction?.launchConsumed && !latest.started &&
      !outcome.evidence.sessionRef && !outcome.evidence.reportedModel
    ) {
      if (latest.launchRefusal) return { ...outcome, launchRefusal: latest.launchRefusal.reason };
      // Only the installed adapter guarantees that every provider entry consumes this binding.
      // Wait for the wrapper's exit, then compare the entire unspent reservation under lock.
      if (
        !options.launchAgy &&
        (outcome.evidence.exitCode !== undefined || outcome.evidence.notStarted)
      ) {
        const reason = outcome.evidence.notStarted
          ? "The Antigravity PR wrapper could not start"
          : outcome.evidence.exitCode === PR_CALLER_REFUSED
          ? "The Antigravity PR guard could not verify the Director caller for this handoff"
          : "The Antigravity PR wrapper stopped before the launch guard authorized provider entry";
        await recordPrLaunchRefusal(runId, key, handoffId, "agy", reason, options.director, bound);
        return { ...outcome, launchRefusal: reason };
      }
    }
  }
  const evidence = {
    ...outcome.evidence,
    ...reportedTurn(outcome),
  };
  await recordOutcomeAndQuestion(
    runId,
    key,
    handoffId,
    evidence,
    undefined,
    worker.tool === "claude-code"
      ? claudeLimit(key, worker.model, outcome as ClaudeOutcome, options.director)
      : undefined,
    options.director,
    true,
  );
  return outcome;
}

export interface VerifyRepairTargetOptions {
  director?: DirectorOptions;
  resolveTarget?: typeof resolveTargetCli;
  resolveDeps?: ResolveCliDeps;
}

export interface VerifiedRepairDelivery {
  target: DirectorBoundRepairTarget;
  verifiedTarget: VerifiedRepairTarget;
  workerTool: WorkerRef["tool"];
  workerSession: string;
  worktree: string;
  deliveryPrompt: string;
}

/** Format the handoff-bound verified repair target returned to the observed worker before edits. */
export function formatRepairTargetDelivery(target: DirectorBoundRepairTarget): string {
  const { director } = target;
  return [
    `Verified Director repair target for run ${director.runId} (coordinator generation ${director.coordinatorGeneration}), assignment ${director.assignment}, handoff ${director.handoffId}, worker ${director.workerTool} session ${director.workerSession}:`,
    `- Repository: ${target.repo}`,
    `- Pull request: #${target.number}`,
    `- PR head branch: ${target.branch} (commit ${director.head})`,
    `- Base branch: ${director.baseBranch} (reported base ${director.reportedBase}, live tip ${director.baseTip})`,
    `- Reserved checkout: ${director.worktree} (branch ${director.checkoutBranch}, HEAD ${director.localHead})`,
    "",
    "Target JSON:",
    JSON.stringify(target),
    "",
    `Proceed with the fix-pr procedure on ${director.worktree} using this verified target. Do not run a standalone target check, do not switch checkouts or recreate the branch, and do not push. Return the exact local, remote and base commits, checks report and signed fix comment to the coordinator.`,
  ].join("\n");
}

function isDirectorBoundTarget(
  target:
    | DirectorBoundRepairTarget
    | import("../../scripts/resolve-fix-pr-target.ts").ResolvedFixPrTarget,
): target is DirectorBoundRepairTarget {
  return "director" in target && !!target.director && typeof target.director === "object";
}

/**
 * Verify an observed `fix-pr` worker's assigned pull request through `director:resolve-repair`
 * in the verified Codex coordinator, bind the result to the handoff, and prepare the target
 * message for that worker before any edits begin.
 */
export async function verifyPrRepairTarget(
  runId: string,
  key: string,
  handoffId: string,
  options: VerifyRepairTargetOptions = {},
): Promise<VerifiedRepairDelivery> {
  const { prior: _, ...verified } = await verifyRepairWorker(runId, key, handoffId, options);
  return verified;
}

/**
 * Require that a Codex repair worker was started by this coordinator, or by its Codex CLI. One reading
 * tells who started the session and which turn it ended with. Resuming a CLI session, which is
 * returned, also requires that its last turn was verified.
 */
async function requireRepairOrigin(
  assignment: Assignment,
  session: string,
  coordinator: CoordinatorIdentity,
  director: DirectorOptions,
): Promise<CodexExecSession | undefined> {
  const { tool, model, effort = "" } = assignment.worker;
  if (tool !== "codex") return undefined;
  const prior = await startedExecSession(session, director.env).catch(() => {
    throw new DirectorRefusal("unreadable", "The Codex worker's session cannot be verified");
  });
  if (prior) {
    try {
      requireWorkerSettings(prior, model, effort);
    } catch (error) {
      throw new DirectorRefusal("conflict", (error as Error).message);
    }
    await requireVerifiedTurn(prior, assignment);
    return prior;
  }
  try {
    if (coordinator.tool !== "codex") throw new Error();
    await requireNativeChild(assignment, coordinator.sessionId, director);
  } catch {
    throw new DirectorRefusal(
      "conflict",
      "Only the Codex session that started this native worker can send it a target",
    );
  }
  return undefined;
}

/** Verify the target together with the observed worker that will receive it, then save it. */
async function verifyRepairWorker(
  runId: string,
  key: string,
  handoffId: string,
  options: VerifyRepairTargetOptions,
): Promise<VerifiedRepairDelivery & { prior?: CodexExecSession }> {
  const director = options.director ?? {};
  const identity = await verifyCoordinator(director);
  const call = await (director.readInvocation ?? readDirectorInvocation)(identity, director);
  const initialRead = await readRun(runId, director);
  if (!("record" in initialRead)) {
    throw new DirectorRefusal("unreadable", "The Director run cannot be read");
  }
  const initialRecord = initialRead.record;
  if (
    initialRecord.status !== "active" || initialRecord.recoveryPending !== undefined ||
    !sameCoordinator(initialRecord.coordinator, identity) ||
    initialRecord.coordinator.invocation?.messageId !== call.messageId ||
    initialRecord.coordinator.invocation.timestamp !== call.timestamp ||
    initialRecord.coordinator.invocation.digest !== call.digest
  ) {
    throw new DirectorRefusal("conflict", "The verified coordinator does not own this active run");
  }
  const initialAssignment = activeAssignment(initialRecord, key);
  const observedSession = observedRepairWorkerSession(
    initialAssignment,
    initialRecord.coordinator,
  );
  if (
    !initialAssignment || initialAssignment.skill !== "fix-pr" ||
    initialAssignment.handoffs.at(-1)?.id !== handoffId ||
    !initialAssignment.pullRequest || !initialAssignment.worktree || !observedSession ||
    (initialAssignment.continuation &&
      initialAssignment.continuation.outcome?.status !== "observed")
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The repair worker session must be observed before verifying its pull request target",
    );
  }
  let prior = await requireRepairOrigin(initialAssignment, observedSession, identity, director);
  const resolveArgs = [
    "--director-run",
    runId,
    "--assignment",
    initialAssignment.key,
    "--handoff",
    handoffId,
    "--target",
    `${initialAssignment.repository}#${initialAssignment.pullRequest.number}`,
    "--repo-dir",
    initialAssignment.worktree,
  ];
  const resolved = await (options.resolveTarget ?? resolveTargetCli)(resolveArgs, {
    ...options.resolveDeps,
    directorOptions: { ...director, ...options.resolveDeps?.directorOptions },
  });
  if (!resolved.ok) {
    throw new DirectorRefusal("conflict", resolved.reason);
  }
  if (!isDirectorBoundTarget(resolved.target)) {
    throw new DirectorRefusal("unreadable", "The repair target is missing its Director binding");
  }
  const boundTarget = resolved.target;
  const binding = boundTarget.director;
  if (
    binding.runId !== runId ||
    binding.coordinatorSession !== identity.sessionId ||
    binding.coordinatorGeneration !== initialRecord.coordinator.generation ||
    binding.assignment.toLowerCase() !== initialAssignment.key.toLowerCase() ||
    binding.handoffId !== handoffId ||
    binding.workerSession !== observedSession
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The resolved repair target does not match this coordinator generation or observed worker",
    );
  }
  const verifiedAt = (director.now?.() ?? new Date()).toISOString();
  const verifiedTarget: VerifiedRepairTarget = {
    runId: binding.runId,
    coordinatorSessionId: binding.coordinatorSession,
    coordinatorGeneration: binding.coordinatorGeneration,
    assignment: binding.assignment,
    handoffId: binding.handoffId,
    workerTool: binding.workerTool,
    workerModel: binding.workerModel,
    workerSession: binding.workerSession,
    workerAuthor: binding.workerAuthor,
    repository: boundTarget.repo,
    number: boundTarget.number,
    branch: boundTarget.branch,
    head: binding.head,
    baseBranch: binding.baseBranch,
    reportedBase: binding.reportedBase,
    baseTip: binding.baseTip,
    worktree: binding.worktree,
    checkoutBranch: binding.checkoutBranch,
    localHead: binding.localHead,
    verifiedAt,
  };
  await withFileLock(runPaths(runId, director).lock, async () => {
    const currentIdentity = await verifyCoordinator(director);
    if (!sameCoordinatorIdentity(identity, currentIdentity)) {
      throw new DirectorRefusal("conflict", "The coordinator identity changed during verification");
    }
    const currentCall = await (director.readInvocation ?? readDirectorInvocation)(
      currentIdentity,
      director,
    );
    if (!sameInvocation(call, currentCall)) {
      throw new DirectorRefusal(
        "conflict",
        "The Director invocation changed during repair target verification",
      );
    }
    const currentRead = await readRun(runId, director);
    if (!("record" in currentRead)) {
      throw new DirectorRefusal("unreadable", "The Director run cannot be read");
    }
    const currentRecord = currentRead.record;
    if (
      !sameCoordinator(currentRecord.coordinator, identity) ||
      currentRecord.coordinator.generation !== initialRecord.coordinator.generation ||
      currentRecord.coordinator.invocation?.messageId !== call.messageId ||
      currentRecord.coordinator.invocation.timestamp !== call.timestamp ||
      currentRecord.coordinator.invocation.digest !== call.digest
    ) {
      throw new DirectorRefusal(
        "conflict",
        "Run ownership changed during repair target verification",
      );
    }
    const currentAssignment = activeAssignment(currentRecord, key);
    const currentSession = observedRepairWorkerSession(
      currentAssignment,
      currentRecord.coordinator,
    );
    if (
      !currentAssignment || !currentSession || currentSession !== observedSession ||
      JSON.stringify(currentAssignment.worker) !== JSON.stringify(initialAssignment.worker) ||
      currentAssignment.handoffs.at(-1)?.id !== handoffId || !currentAssignment.pullRequest ||
      (currentAssignment.continuation &&
        currentAssignment.continuation.outcome?.status !== "observed")
    ) {
      throw new DirectorRefusal("conflict", "The repair assignment changed during verification");
    }
    try {
      verifyBoundRepairTarget(
        currentRecord,
        {
          repository: currentAssignment.repository,
          assignmentNumber: currentAssignment.number,
          ...(currentAssignment.targetKind === "pr" ? { assignmentKind: "pr" as const } : {}),
          pullRequest: currentAssignment.pullRequest.number,
          handoffId,
        },
        {
          coordinatorSession: identity.sessionId,
          coordinatorSkill: "director",
          coordinatorGeneration: currentRecord.coordinator.generation,
          workerTool: currentAssignment.worker.tool,
          workerSession: currentSession,
          allowStartedPrWorker: true,
        },
        verifiedTarget,
        {
          worktree: binding.worktree,
          originRepository: boundTarget.repo,
          branch: boundTarget.branch,
          checkoutBranch: binding.checkoutBranch,
          pullRequest: boundTarget.number,
          head: binding.head,
          baseBranch: binding.baseBranch,
          reportedBase: binding.reportedBase,
          baseTip: binding.baseTip,
          localHead: binding.localHead,
        },
      );
    } catch (error) {
      throw new DirectorRefusal(
        "conflict",
        error instanceof Error ? error.message : "The verified repair target failed binding checks",
      );
    }
    await verifyReservedRepairCheckout(verifiedTarget, currentAssignment.prAction?.worktreeDigest);
    const rechecked = await requireRepairOrigin(
      currentAssignment,
      currentSession,
      identity,
      director,
    );
    if (
      !!rechecked !== !!prior ||
      (prior && rechecked && JSON.stringify(rechecked) !== JSON.stringify(prior))
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The Codex worker's session changed during repair target verification",
      );
    }
    prior = rechecked;
    const updated = setVerifiedRepairTarget(currentRecord, key, handoffId, verifiedTarget);
    const next: RunRecord = { ...updated, updatedAt: verifiedAt };
    delete next.monitorWait;
    await saveRecord(next, director);
  }, director);
  const saved = await readRun(runId, director);
  const assignment = "record" in saved ? activeAssignment(saved.record, key) : undefined;
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    saved.record.coordinator.sessionId !== verifiedTarget.coordinatorSessionId ||
    saved.record.coordinator.generation !== verifiedTarget.coordinatorGeneration ||
    !assignment || observedRepairWorkerSession(assignment, saved.record.coordinator) !==
      verifiedTarget.workerSession ||
    JSON.stringify(assignment.handoffs.at(-1)?.verifiedTarget) !== JSON.stringify(verifiedTarget)
  ) {
    throw new DirectorRefusal("conflict", "The verified repair target changed before delivery");
  }
  await verifyReservedRepairCheckout(verifiedTarget, assignment.prAction?.worktreeDigest);
  return {
    target: boundTarget,
    verifiedTarget,
    workerTool: verifiedTarget.workerTool,
    workerSession: verifiedTarget.workerSession,
    worktree: verifiedTarget.worktree,
    deliveryPrompt: formatRepairTargetDelivery(boundTarget),
    prior,
  };
}

export interface DeliverRepairTargetOptions extends VerifyRepairTargetOptions {
  claude?: Omit<Parameters<typeof resumeClaude>[3], "director">;
  agy?: Omit<Parameters<typeof resumeAgy>[3], "director">;
  codex?: Omit<
    ResumeCodexOptions,
    "director" | "repairTarget" | "recheckTarget" | "repair" | "prior"
  >;
}

/**
 * Verify the assigned repair target through `director:resolve-repair` and return it to the
 * observed worker before edits: a native prompt for a Codex coordinator's own child, or a resumed
 * turn for every worker that Director launched itself.
 * Any refusal or indeterminate evidence stops before any worker turn or edit starts.
 */
export async function deliverPrRepairTarget(
  runId: string,
  key: string,
  handoffId: string,
  options: DeliverRepairTargetOptions = {},
): Promise<
  | ({ delivered: false; mode: "native" } & VerifiedRepairDelivery)
  | ({ delivered: true; mode: "claude-code"; outcome: ClaudeOutcome } & VerifiedRepairDelivery)
  | ({ delivered: true; mode: "agy"; outcome: AgyOutcome } & VerifiedRepairDelivery)
  | ({ delivered: boolean; mode: "codex-exec"; outcome: CodexExecOutcome } & VerifiedRepairDelivery)
> {
  const { director } = options;
  const { prior, ...verified } = await verifyRepairWorker(runId, key, handoffId, options);
  if (prior) {
    const outcome = await resumeCodex(runId, key, verified.deliveryPrompt, {
      ...options.codex,
      director,
      prior,
      repairTarget: verified.verifiedTarget,
      recheckTarget: (target) => recheckRepairTarget(target, options.resolveDeps),
    });
    const delivered = !outcome.evidence.notStarted && outcome.turn !== "unknown" &&
      !!outcome.evidence.verifiedTurn;
    return { delivered, mode: "codex-exec", ...verified, outcome };
  }
  if (verified.workerTool === "codex") {
    return { delivered: false, mode: "native", ...verified };
  }
  if (verified.workerTool === "claude-code") {
    const outcome = await resumeClaude(runId, key, verified.deliveryPrompt, {
      ...options.claude,
      director: options.director,
      repairTarget: verified.verifiedTarget,
    });
    return { delivered: true, mode: "claude-code", ...verified, outcome };
  }
  const outcome = await resumeAgy(runId, key, verified.deliveryPrompt, {
    ...options.agy,
    director: options.director,
    repairTarget: verified.verifiedTarget,
  });
  return { delivered: true, mode: "agy", ...verified, outcome };
}
