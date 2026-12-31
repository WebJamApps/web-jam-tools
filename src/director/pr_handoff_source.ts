/** Production evidence for a guarded, independent PR review handoff. */
import { UncertainAuthorship } from "../../hooks/lib/agent_messages.ts";
import { readLaunchReservations } from "./codex_reservation_override.ts";
import {
  isoTimestampMs,
  isSignedReviewBody,
  selectCurrentReviewFindings,
} from "../fix-pr/review_findings.ts";
import { ChangedEvidenceError, compareBaseToTip, isCommitSha } from "./branch_target.ts";
import { codexEfforts } from "./effort.ts";
import { modelIdentity } from "./model_identity.ts";
import {
  type NativeListing,
  readNativeListing,
  type readNativeWorkers,
} from "./native_capacity.ts";
import {
  allowanceFitsWithReservations,
  countTerminalLiveJobs,
  DIRECTOR_TERMINAL_LIMIT,
  evaluateAllowanceFit,
  nativeWorkersToListing,
  readExternalLocalJobs,
  readLaunchBalances,
  resolveTerminalOriginDetail,
  siblingNativeJobs,
} from "./terminal_capacity.ts";
import { readClaudeCapacity } from "./claude_capacity.ts";
import { inspectToolCapacity } from "./tool_capacity.ts";
import { capacityQuestionText } from "./capacity_plan.ts";
import {
  type Allowance,
  recordCapacityQuestion,
  retireCapacityQuestions,
} from "./operator_capacity.ts";
import {
  assessedPrDetails,
  challengePrAttribution,
  ContributorJudgmentError,
  type PrAttributionSource,
} from "./pr_attribution.ts";
import { ConfirmedSource } from "./confirmed_source.ts";
import { issueKey } from "./discovery.ts";
import type { PrHandoffSource, PrSelection } from "./pr_handoff.ts";
import { worktreeFingerprint } from "./progress.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import { githubQueueSource } from "./queue_source.ts";
import { localRecoverySource } from "./recovery_source.ts";
import { readReviewRanks, reviewerEligible, reviewRank } from "./reviewer_eligibility.ts";
import { type CoordinatorIdentity, DirectorRefusal } from "./identity.ts";
import {
  checkPrLaunch,
  type DirectorOptions,
  holdsRepair,
  savedPlanMinimums,
  UnsizedLaunch,
} from "./run.ts";
import { requireOwnedRun } from "./authority.ts";
import { invocationDigest } from "./invocation.ts";
import { listRuns, readRun } from "./store.ts";
import {
  ACTIVE_STATUSES,
  allowanceForWorker,
  type Assignment,
  assignmentAllowances,
  assignmentKey,
  hasPendingWriteForPr,
  type RunRecord,
  type WorkerRef,
} from "./record.ts";
import { type QueueItemEvidence, reviewQueue } from "./review_queue.ts";
import { signedReviewer } from "./review_decision.ts";
import { verifiedPrCheckout } from "./agy_pr_guard.ts";
import { smallFixWorkers } from "./small_fix_assessment.ts";
import {
  inspectRepairPlace,
  type RepairCheckoutDependencies,
  verifyRepairCheckout,
} from "./repair_checkout.ts";
import { directReviewWorker } from "./direct_review.ts";
import { directorModels, supportedNewLaunch } from "./launch_models.ts";
import type { QueueSource, StartCheck } from "./queue_run.ts";
import { savedLink, stillSelected } from "./issue_pr_links.ts";

type Command = (name: string, args: string[], cwd?: string) => Promise<string>;

/** Named in the answer when no reviewer is independent, so that the refusal stays readable. */
const NO_REVIEWER: WorkerRef = { tool: "codex", model: "gpt-6.3-astra", effort: "high" };

/**
 * Each author's default reviewer, then its second choice, from the tier design's "How the order is
 * used". One that cannot run here, as Helium until it replaces Hydrogen, gives way to the next.
 * Every other independent reviewer comes after these, the highest rank first.
 */
const REVIEWER_ORDER: Readonly<Record<string, readonly string[]>> = {
  luna: ["terra", "sonnet"],
  haiku: ["terra", "sonnet"],
  terra: ["helium", "sonnet"],
  sonnet: ["helium"],
  helium: ["opus", "sonnet"],
  hydrogen: ["astra", "opus"],
  sol: ["astra", "opus"],
  opus: ["neon"],
  astra: ["neon"],
  neon: ["astra"],
  carbon: ["astra", "neon"],
};

/** One way to start an action: the worker, and who reviews its result. */
interface StartPlan {
  worker: WorkerRef;
  directReview: boolean;
  /** For a review, the worker itself. */
  reviewer: WorkerRef;
}
type Minimums = NonNullable<DirectorOptions["allowanceMinimums"]>;

/** What a repair's worker and its reviewer draw on, or a review's worker. */
const planAllowances = (
  { worker, reviewer }: StartPlan,
  skill: PrSelection["skill"],
): readonly Allowance[] =>
  assignmentAllowances(
    { skill, worker },
    ...(skill === "fix-pr" ? [modelIdentity(reviewer.model), reviewer.tool] as const : []),
  ) ?? [];

/** Find signed reviews or guarded posts for the same PR and refs. */
export async function hasPostedReviewForHead(
  findings: unknown,
  head: string,
  repository: string,
  number: number,
  baseTip: string,
  runs: RunRecord[],
): Promise<boolean> {
  if (!findings || typeof findings !== "object" || Array.isArray(findings)) {
    throw new Error("Review evidence is malformed");
  }
  const reviews = (findings as Record<string, unknown>).reviews;
  if (!Array.isArray(reviews)) throw new Error("Review evidence is malformed");
  for (const raw of reviews) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Review evidence is malformed");
    }
    const row = raw as Record<string, unknown>, commit = row.commit;
    if (
      !commit || typeof commit !== "object" || Array.isArray(commit) ||
      typeof (commit as Record<string, unknown>).oid !== "string" || typeof row.body !== "string"
    ) throw new Error("Review evidence is malformed");
    if ((commit as Record<string, unknown>).oid !== head) continue;
    if (isSignedReviewBody(row.body)) return true;
    const digest = await invocationDigest(row.body);
    if (
      runs.some((run) =>
        (run.reviewPosts ?? []).some((post) =>
          post.head === head && post.baseTip === baseTip && post.bodyDigest === digest &&
          row.body!.toString().trimEnd().endsWith(`🤖 Reviewed by ${post.reviewer}`) &&
          run.assignments.some((a) =>
            a.repository.toLowerCase() === repository.toLowerCase() &&
            a.number === number && a.key === post.key &&
            a.handoffs.some((handoff) => handoff.id === post.handoffId)
          )
        )
      )
    ) return true;
  }
  return false;
}
const runCommand: Command = async (name, args, cwd) => {
  const result = await new Deno.Command(name, {
    args,
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success || result.stdout.length > 8 * 1024 * 1024) {
    throw new Error("Review evidence is unavailable");
  }
  return new TextDecoder().decode(result.stdout).trim();
};

/** Read all review pages; malformed, incomplete or in-progress evidence cannot prove absence. */
export async function terminalReviewFindings(
  repository: string,
  number: number,
  command: Command,
): Promise<
  { reviews: Array<{ body: string; commit: { oid: string }; submittedAt: string; state: string }> }
> {
  issueKey({ repo: repository, number });
  const pages: unknown = JSON.parse(
    await command("gh", [
      "api",
      `repos/${repository}/pulls/${number}/reviews?per_page=100`,
      "--method",
      "GET",
      "--paginate",
      "--slurp",
    ]),
  );
  if (
    !Array.isArray(pages) || !pages.length ||
    pages.some((page, index) =>
      !Array.isArray(page) || page.length > 100 ||
      (index < pages.length - 1 && page.length !== 100)
    )
  ) throw new Error("Review history is incomplete");
  if (pages.at(-1).length === 100) {
    const next: unknown = JSON.parse(
      await command("gh", [
        "api",
        `repos/${repository}/pulls/${number}/reviews?per_page=100&page=${pages.length + 1}`,
        "--method",
        "GET",
      ]),
    );
    if (!Array.isArray(next) || next.length !== 0) throw new Error("Review history is incomplete");
  }
  const ids = new Set<number>();
  const reviews = pages.flat().map((raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid review");
    const row = raw as Record<string, unknown>;
    if (
      !Number.isSafeInteger(row.id) || (row.id as number) < 1 || ids.has(row.id as number) ||
      !isCommitSha(row.commit_id) || typeof row.body !== "string" ||
      typeof row.state !== "string" ||
      !["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"].includes(row.state) ||
      typeof row.submitted_at !== "string" || isoTimestampMs(row.submitted_at) === undefined
    ) {
      throw new Error("Review history is ambiguous");
    }
    ids.add(row.id as number);
    return {
      body: row.body,
      commit: { oid: row.commit_id },
      submittedAt: row.submitted_at,
      state: row.state,
    };
  });
  return { reviews };
}

export function githubPrHandoffSource(runId: string, options: DirectorOptions = {}, dependencies: {
  attribution?: PrAttributionSource;
  command?: Command;
  fingerprint?: typeof worktreeFingerprint;
  queue?: ReturnType<typeof githubQueueSource>;
  pullRequests?: PullRequestSource;
  native?: typeof readNativeWorkers;
  nativeListing?: typeof readNativeListing;
  capacity?: (worker: WorkerRef) => Promise<boolean>;
  ranks?: typeof readReviewRanks;
  effort?: typeof codexEfforts;
  /** The active agy models; the generated model list when unset. */
  agyModels?: readonly string[];
  stopped?: (assignment: Assignment) => Promise<boolean>;
  workerAuthor?: PrHandoffSource["workerAuthor"];
  verifyClaimCheckout?: typeof verifyRepairCheckout;
  recoveryInspect?: import("./recovery.ts").RecoverySources["inspect"];
  repairPlace?: RepairCheckoutDependencies;
} = {}): PrHandoffSource {
  const prs = dependencies.pullRequests ?? githubPullRequests();
  const recovery = dependencies.recoveryInspect ?? localRecoverySource(options);
  const queue = dependencies.queue ?? githubQueueSource(runId, options, prs, recovery, true);
  const command = dependencies.command ?? runCommand;

  const readRuns = async (): Promise<RunRecord[]> => {
    const runs = await listRuns(options);
    if (runs.some((entry) => "unreadable" in entry)) {
      throw new Error("Workstream ownership is unreadable");
    }
    return runs.flatMap((entry) => "record" in entry ? [entry.record] : []);
  };
  const terminalReview = async (
    assignment: Assignment,
    evidence: { author?: string; posted?: true } | { separate: unknown },
  ) => {
    const refusedAuthor = "author" in evidence ? evidence.author : undefined;
    const posted = "posted" in evidence && evidence.posted;
    const action = assignment.prAction;
    if (!action || assignment.skill !== "pr-review") return false;
    const handoff = assignment.handoffs.at(-1)!;
    const linkedIssues = new Set(action.linkedIssues?.map((issue) => issue.toLowerCase()) ?? []);
    const clear = (runs: RunRecord[]) => {
      const owners = runs.flatMap((run) =>
        run.assignments.filter((item) =>
          ACTIVE_STATUSES.includes(item.status) &&
          item.repository.toLowerCase() === assignment.repository.toLowerCase() &&
          (item.pullRequest?.number === assignment.number ||
            item.targetKind === "pr" && item.number === assignment.number)
        ).map((item) => ({ run, item }))
      );
      return owners.length === 1 && owners[0].run.runId === runId &&
        JSON.stringify(owners[0].item) === JSON.stringify(assignment) &&
        !runs.some((run) =>
          run.assignments.some((item) =>
            ACTIVE_STATUSES.includes(item.status) &&
            item.targetKind !== "pr" && linkedIssues.has(item.key.toLowerCase())
          ) ||
          hasPendingWriteForPr(run, assignment.repository, assignment.number, action.head) ||
          run.repairCheckouts?.some((claim) =>
            claim.repository.toLowerCase() === assignment.repository.toLowerCase() &&
            claim.number === assignment.number &&
            !["consumed", "cancelled"].includes(claim.status)
          ) ||
          run.reviewPosts?.some((post) =>
            post.key.toLowerCase() === assignment.key.toLowerCase() &&
            post.head === action.head &&
            !(posted && run.runId === runId && post.handoffId === handoff.id) &&
            (!refusedAuthor || post.status !== "posted" || post.reviewer === refusedAuthor ||
              post.sessionId === assignment.worker.sessionRef ||
              post.handoffId === assignment.handoffs.at(-1)?.id)
          )
        );
    };
    if (!clear(await readRuns())) return false;
    const findings = await terminalReviewFindings(
      assignment.repository,
      assignment.number,
      command,
    );
    if ("separate" in evidence) {
      const { separate } = evidence;
      // No route ever bound this reservation. Verify a separate, already published review
      // against both GitHub reads. It is never a receipt for this handoff or the new base.
      if (
        assignment.status !== "intended" || assignment.worker.tool !== "agy" ||
        handoff.agyPrRoute || handoff.started || handoff.outcome || action.launchConsumed ||
        assignment.worker.sessionRef || !separate || typeof separate !== "object" ||
        !("reviews" in separate) || !Array.isArray(separate.reviews) ||
        separate.reviews.length !== 1 ||
        !("comments" in separate) || !Array.isArray(separate.comments) ||
        separate.comments.length ||
        findings.reviews.length !== 1
      ) return false;
      const [row] = findings.reviews;
      const [seen] = separate.reviews;
      return row.state !== "DISMISSED" && row.commit.oid === action.head &&
        row.body === seen?.body && seen?.commit?.oid === action.head &&
        row.submittedAt === seen.submittedAt &&
        Date.parse(row.submittedAt) >= Date.parse(handoff.intendedAt) &&
        isSignedReviewBody(row.body) && !!signedReviewer(row.body) && clear(await readRuns());
    }
    if (posted) {
      const runs = await readRuns();
      const posts = runs.find((r) => r.runId === runId)?.reviewPosts?.filter((entry) =>
        entry.handoffId === handoff.id
      );
      const post = posts?.[0];
      if (
        !post || posts?.length !== 1 || post.key !== assignment.key ||
        post.sessionId !== assignment.worker.sessionRef || post.head !== action.head ||
        post.baseTip !== action.baseTip || post.baseBranch !== action.baseBranch ||
        post.reviewer !== refusedAuthor || post.status !== "posted" || !clear(runs)
      ) return false;
      const matches = findings.reviews.filter((row) =>
        row.commit.oid === action.head && signedReviewer(row.body) === refusedAuthor &&
        isSignedReviewBody(row.body)
      );
      return matches.length === 1 && await invocationDigest(matches[0].body) === post.bodyDigest;
    }
    // An unsigned or human review at this head is ambiguous about this worker's publication.
    return findings.reviews.every((review) => {
      if (review.commit.oid.toLowerCase() !== action.head.toLowerCase()) return true;
      const author = signedReviewer(review.body);
      return !!refusedAuthor && !!author && author !== refusedAuthor &&
        isSignedReviewBody(review.body);
    }) && clear(await readRuns());
  };
  const ownClaim = (repository: string, number: number) => ({
    runId,
    key: assignmentKey(repository, number, "pr"),
    onlyIntended: true,
  });
  const readActivity = async (sessionId: string, runs: RunRecord[]) => {
    let nativeListing: NativeListing;
    if (dependencies.nativeListing) {
      nativeListing = await dependencies.nativeListing(sessionId, options);
    } else if (dependencies.native) {
      nativeListing = nativeWorkersToListing(
        await dependencies.native(sessionId, options),
      );
    } else if (options.readNativeListing) {
      nativeListing = await options.readNativeListing(sessionId, options);
    } else {
      nativeListing = await readNativeListing(sessionId, options);
    }
    const terminalResolution = await resolveTerminalOriginDetail(options, "capacity");
    const currentTerminal = terminalResolution.origin;
    const externalJobs = [
      ...await readExternalLocalJobs(currentTerminal, options),
      ...await siblingNativeJobs(terminalResolution, runs),
    ];
    return { nativeListing, terminalResolution, currentTerminal, externalJobs };
  };
  const requirePlace = async (
    sessionId: string,
    runs: RunRecord[],
    exclude: ReturnType<typeof ownClaim>,
  ) => {
    const { nativeListing, terminalResolution, currentTerminal, externalJobs } = await readActivity(
      sessionId,
      runs,
    );
    const terminalReport = await countTerminalLiveJobs({
      options,
      currentTerminal,
      terminalOriginFailure: terminalResolution.failureReason,
      capacityBlocked: terminalResolution.capacityBlocked,
      coordinatorSessionId: sessionId,
      runs,
      nativeListing,
      externalJobs,
      budget: DIRECTOR_TERMINAL_LIMIT,
      exclude,
    });
    if (terminalReport.remaining < 1) {
      throw new DirectorRefusal(
        "conflict",
        terminalReport.waitReason
          ? `No workstream place is available: ${terminalReport.waitReason}`
          : "No workstream place is available",
      );
    }
  };
  /** What decides who may take the pull request's current action, whichever worker is asked. */
  const readAction = async (
    repository: string,
    number: number,
    skill: PrSelection["skill"],
    runs: RunRecord[],
    seen?: QueueItemEvidence,
  ) => {
    const item = seen ?? await queue.inspect(repository, number);
    if (
      skill === "pr-review" && item.review && item.currentBaseTip &&
      await hasPostedReviewForHead(
        item.review.findings,
        item.pullRequest.head,
        repository,
        number,
        item.currentBaseTip,
        runs,
      )
    ) throw new DirectorRefusal("conflict", "A review for the current head already reached GitHub");
    const { contributors, implementer, head, baseBranch, baseTip } = await assessedPrDetails(
      runId,
      { repo: repository, number },
      options,
      dependencies.attribution,
    );
    if (
      head !== item.pullRequest.head || baseTip !== item.currentBaseTip ||
      (baseBranch !== undefined && baseBranch !== item.pullRequest.baseBranch)
    ) {
      throw new ChangedEvidenceError("Contributor assessment does not match current PR refs");
    }
    const action = reviewQueue([item]).items[0].action;
    if (
      skill === "pr-review" && action !== "review" ||
      skill === "fix-pr" && !["fix-small", "fix-implementer", "repair-base"].includes(action)
    ) throw new Error("The current PR does not need this action");
    const ranks = await (dependencies.ranks ?? readReviewRanks)(options.env);
    const smallWorkers = action === "fix-small" && item.review
      ? await smallFixWorkers(runId, { repo: repository, number }, item.review, options)
      : [];
    return { contributors, implementer, action, ranks, smallWorkers };
  };
  type Facts = Awaited<ReturnType<typeof readAction>>;
  const heldWorker = (worker: WorkerRef) => !supportedNewLaunch(worker.tool, worker.model);
  /** Hydrogen's past work stays recognized, but it takes no new review or repair. */
  const retiredWorker = (worker: WorkerRef) => modelIdentity(worker.model) === "hydrogen";
  const supportsSettings = async (worker: WorkerRef): Promise<boolean> => {
    if (worker.tool === "codex") {
      const env = options.env ?? ((name: string) => Deno.env.get(name));
      const home = env("CODEX_HOME") ?? (env("HOME") ? `${env("HOME")}/.codex` : "");
      return !!home && !!worker.effort &&
        (await (dependencies.effort ?? codexEfforts)(worker.model, home)).includes(worker.effort);
    }
    if (worker.tool === "agy") return worker.effort === "high";
    return worker.ultracode === false && !!worker.effort &&
      ["low", "medium", "high", "xhigh", "max"].includes(worker.effort);
  };
  /**
   * The independent reviewers for this worker's action whose settings this machine supports, in
   * the author's order; none when the worker itself is ineligible.
   */
  const eligibleReviewers = async (
    facts: Facts,
    worker: WorkerRef,
    skill: PrSelection["skill"],
  ): Promise<WorkerRef[]> => {
    const { contributors, implementer, action, ranks, smallWorkers } = facts;
    const identity = modelIdentity(worker.model);
    const original = implementer && modelIdentity(implementer);
    if (
      !identity || !contributors.length || heldWorker(worker) ||
      retiredWorker(worker)
    ) return [];
    if (action === "fix-implementer" && original !== identity) return [];
    if (action === "fix-small") {
      const own = reviewRank(worker.model, ranks, "highest");
      const authors = implementer && reviewRank(implementer, ranks, "lowest");
      if (
        !Number.isSafeInteger(own) || !Number.isSafeInteger(authors) ||
        own! >= (authors as number) ||
        !smallWorkers.some((candidate) => modelIdentity(candidate) === identity)
      ) return [];
    }
    if (action === "repair-base" && !["luna", "haiku", "helium"].includes(identity)) return [];
    const independent = (reviewer: WorkerRef) =>
      reviewerEligible(
        contributors[0],
        reviewer.model,
        skill === "fix-pr" ? [...contributors.slice(1), worker.model] : contributors.slice(1),
        ranks,
      );
    if (skill === "pr-review") return independent(worker) ? [worker] : [];
    const order = REVIEWER_ORDER[original ?? modelIdentity(contributors[0]) ?? ""] ?? [];
    const place = (reviewer: WorkerRef) => {
      const index = order.indexOf(modelIdentity(reviewer.model)!);
      return index < 0 ? order.length : index;
    };
    const rank = (reviewer: WorkerRef) => reviewRank(reviewer.model, ranks, "lowest")!;
    const candidates = directorModels(dependencies.agyModels)
      // Carbon reviews only when Josh asks for it.
      .filter(({ model }) => modelIdentity(model) !== "carbon")
      .map(({ tool, model }): WorkerRef => ({
        tool,
        model,
        effort: "high",
        ...(tool === "claude-code" ? { ultracode: false } : {}),
      }))
      .filter(independent)
      .toSorted((a, b) => place(a) - place(b) || rank(b) - rank(a));
    const reviewers: WorkerRef[] = [];
    for (const candidate of candidates) {
      try {
        if (await supportsSettings(candidate)) reviewers.push(candidate);
      } catch { /* This machine cannot show that the reviewer would run. */ }
    }
    return reviewers;
  };
  /** This worker's possible starts, one for each reviewer that could follow it, in order. */
  const startPlans = async (
    facts: Facts,
    worker: WorkerRef,
    skill: PrSelection["skill"],
    directReview = false,
  ): Promise<StartPlan[]> =>
    (await eligibleReviewers(facts, worker, skill)).map((reviewer) => ({
      worker,
      directReview,
      reviewer,
    }));
  /**
   * The plans that the command's estimate was made for: a repair's figures must name exactly the
   * allowances of its worker and reviewer, so they never pay for a pair that needs others.
   */
  const estimatedPlans = (plans: StartPlan[], skill: PrSelection["skill"]): StartPlan[] => {
    const given = Object.keys(options.allowanceMinimums ?? {}).sort().join();
    if (!given || skill === "pr-review") return plans;
    return plans.filter((plan) => planAllowances(plan, skill).toSorted().join() === given);
  };
  /** Whether the worker's or reviewer's own allowance is known to be available. */
  const roleAvailable = async (role: WorkerRef): Promise<boolean> => {
    if (dependencies.capacity) return await dependencies.capacity(role);
    const allowance = allowanceForWorker(role);
    return !!allowance &&
      (await inspectToolCapacity(runId, allowance, options)).status === "available";
  };
  /** Read whether the worker and its later reviewer have allowance now, recording nothing. */
  const readAllowances = async (
    worker: WorkerRef,
    reviewWorker: WorkerRef,
    skill: PrSelection["skill"],
    record: RunRecord,
    runs: RunRecord[],
    exclude: ReturnType<typeof ownClaim>,
    minimums: DirectorOptions["allowanceMinimums"],
  ) => {
    const workerAllowance = allowanceForWorker(worker);
    const workerCheck = workerAllowance
      ? await inspectToolCapacity(runId, workerAllowance, options)
      : { status: "unknown" as const };
    const reviewAllowance = allowanceForWorker(reviewWorker);
    const separateReview = reviewAllowance !== workerAllowance ? reviewAllowance : undefined;
    // Use the same Claude reading for provider status and both review windows.
    const claude = separateReview === "claude-code" ? await readClaudeCapacity(options) : undefined;
    const reviewCheck = separateReview
      ? await inspectToolCapacity(
        runId,
        separateReview,
        options,
        claude ? { provider: () => Promise.resolve(claude) } : {},
      )
      : workerCheck;
    let available = workerCheck.status === "available";
    let reviewerAvailable = skill === "pr-review" ||
      (!!reviewAllowance && reviewCheck.status === "available");
    const needed: Allowance[] = [
      ...(available && workerAllowance ? [workerAllowance] : []),
      ...(reviewerAvailable && separateReview ? [separateReview] : []),
    ];
    if (needed.length) {
      const toRead = claude ? needed.filter((name) => name !== "claude-code") : needed;
      const balances = toRead.length
        ? await readLaunchBalances(toRead, options)
        : options.readAllowanceBalances
        ? await options.readAllowanceBalances()
        : {};
      const { nativeListing, externalJobs } = await readActivity(
        record.coordinator.sessionId,
        runs,
      );
      const reserved = await readLaunchReservations(record, options, {
        coordinatorSessionId: record.coordinator.sessionId,
        runs,
        nativeListing,
        externalJobs,
        exclude,
      });
      const fits = (allowance: Allowance, remaining: number[]) => {
        const required = minimums?.[allowance];
        if (allowance === "agy-claude-gpt") {
          return evaluateAllowanceFit({
            allowance,
            remaining,
            activeReserved: reserved.minimums[allowance],
            activeCount: reserved.counts[allowance],
            unsized: reserved.unsized[allowance],
            required: required ?? (reserved.counts[allowance] ? undefined : 0),
          }).fits;
        }
        if (
          reserved.counts[allowance] &&
          (!required || reserved.unsized[allowance] || !remaining.length)
        ) return false;
        if (allowance === "claude-code" && required && !remaining.length) return false;
        return allowanceFitsWithReservations({
          remaining,
          activeReserved: reserved.minimums[allowance],
          required,
        });
      };
      if (available && workerAllowance) {
        available = fits(
          workerAllowance,
          balances[workerAllowance] ??
            (workerAllowance === "claude-code" ? claude?.remaining : undefined) ?? [],
        );
      }
      if (reviewerAvailable && separateReview) {
        reviewerAvailable = fits(
          separateReview,
          balances[separateReview] ??
            (separateReview === "claude-code" ? claude?.remaining : undefined) ?? [],
        );
      }
    }
    return {
      available,
      reviewerAvailable,
      workerAllowance,
      workerCheck,
      separateReview,
      reviewCheck,
    };
  };
  /** Every worker Director could launch by itself, or the coordinator as a direct reviewer. */
  const launchableWorkers = async (
    { action }: Facts,
    skill: PrSelection["skill"],
    coordinator: CoordinatorIdentity,
  ): Promise<Array<{ worker: WorkerRef; directReview: boolean }>> => {
    const env = options.env ?? ((name: string) => Deno.env.get(name));
    const codexHome = env("CODEX_HOME") ?? (env("HOME") ? `${env("HOME")}/.codex` : "");
    const workers: WorkerRef[] = [];
    for (const { tool, model } of directorModels(dependencies.agyModels)) {
      if (tool === "claude-code") {
        workers.push({ tool, model, effort: "high", ultracode: false });
        continue;
      }
      if (tool === "agy") {
        // Carbon takes only the repairs of its own pull requests unless Josh asks for it.
        if (modelIdentity(model) !== "carbon" || action === "fix-implementer") {
          workers.push({ tool, model, effort: "high" });
        }
        continue;
      }
      try {
        const efforts = await (dependencies.effort ?? codexEfforts)(model, codexHome);
        workers.push({
          tool,
          model,
          effort: efforts.includes("high") ? "high" : efforts[0],
        });
      } catch { /* This Codex installation does not offer the model. */ }
    }
    const launches = workers.map((worker) => ({ worker, directReview: false }));
    if (skill === "pr-review") {
      try {
        const worker = await directReviewWorker(coordinator, options);
        if (await supportsSettings(worker)) launches.push({ worker, directReview: true });
      } catch { /* This coordinator cannot review directly. */ }
    }
    return launches;
  };
  /** Why this plan could not be reserved now, by the claim's own rules, or nothing if it could. */
  const planObstacle = async (
    { worker, directReview, reviewer }: StartPlan,
    minimums: Minimums | undefined,
    skill: PrSelection["skill"],
    record: RunRecord,
    runs: RunRecord[],
    exclude?: ReturnType<typeof ownClaim>,
  ): Promise<DirectorRefusal | undefined> => {
    const given = { ...options, allowanceMinimums: minimums };
    try {
      for (const role of [worker, reviewer]) {
        if (await roleAvailable(role)) continue;
        return new DirectorRefusal(
          "conflict",
          `No verified ${allowanceForWorker(role)} allowance is available`,
        );
      }
      await checkPrLaunch(
        record,
        runs,
        {
          skill,
          worker,
          reviewer: modelIdentity(reviewer.model)!,
          reviewerTool: reviewer.tool,
          directReview,
          exclude,
        },
        given,
      );
    } catch (error) {
      if (error instanceof UncertainAuthorship) throw error;
      return error instanceof DirectorRefusal
        ? error
        : new DirectorRefusal("unreadable", "The capacity to start it is unreadable");
    }
  };
  return {
    pullRequests: prs,
    async baseAdvanced(repository, oldTip, newTip) {
      const comparison: unknown = JSON.parse(
        await command("gh", [
          "api",
          `repos/${repository}/compare/${oldTip}...${newTip}`,
          "--method",
          "GET",
        ]),
      );
      compareBaseToTip(comparison, oldTip, newTip);
    },
    issueHistory: queue.issueHistory,
    inspect: queue.inspect,
    startCheck(item, own = false) {
      const { repository, number, head } = item.pullRequest;
      const skill = reviewQueue([item]).items[0].action === "review" ? "pr-review" : "fix-pr";
      // The evidence belongs to these commits, so only what can change without them is read again.
      let facts: Facts | undefined;
      return async (): Promise<StartCheck> => {
        const { identity, record } = await requireOwnedRun(runId, options);
        const runs = await readRuns();
        if (skill === "fix-pr") {
          const path = `/tmp/fix-pr-${number}`;
          if (runs.some((run) => holdsRepair(run, { repository, number, path }))) {
            return { status: "cannot-start", reason: `Other work holds ${path}` };
          }
          await inspectRepairPlace(
            runId,
            repository,
            number,
            head,
            options,
            dependencies.repairPlace,
          );
        }
        try {
          facts ??= await readAction(repository, number, skill, runs, item);
        } catch (error) {
          if (!(error instanceof ContributorJudgmentError)) throw error;
          // A change during this read is reported by its own error, which asks for a refresh.
          const { signed } = await challengePrAttribution(
            runId,
            { repo: repository, number },
            options,
            dependencies.attribution,
          );
          return signed.length
            ? { status: "needs-step", reason: "confirm who contributed to its current commits" }
            : { status: "cannot-start", reason: "No signature shows which model wrote it" };
        }
        const given = own ? options.allowanceMinimums : undefined;
        const minimums = given ?? savedPlanMinimums(record);
        const reasons = new Set<string>(), unsized = new Map<string, string>();
        const tried = new Map<string, DirectorRefusal>();
        for (
          const { worker, directReview } of await launchableWorkers(
            facts,
            skill,
            identity,
          )
        ) {
          for (const plan of await startPlans(facts, worker, skill, directReview)) {
            const allowances = planAllowances(plan, skill);
            const needsEstimate = () =>
              unsized.set(
                allowances.toSorted().join(),
                unsized.get(allowances.toSorted().join()) ??
                  `${allowances.join(" and ")}, for example for ${worker.model}` +
                    (skill === "fix-pr" ? ` with a review by ${plan.reviewer.model}` : ""),
              );
            if (given && !estimatedPlans([plan], skill).length) {
              needsEstimate();
              continue;
            }
            // Plans that draw on the same allowances find the same capacity.
            const draws = JSON.stringify([
              directReview,
              allowances,
              ...(dependencies.capacity ? [worker.model, plan.reviewer.model] : []),
            ]);
            const obstacle = tried.get(draws) ??
              await planObstacle(
                plan,
                minimums,
                skill,
                record,
                runs,
                ownClaim(repository, number),
              );
            if (!obstacle) return { status: "startable" };
            tried.set(draws, obstacle);
            if (obstacle instanceof UnsizedLaunch) needsEstimate();
            else reasons.add(obstacle.message);
          }
        }
        // Figures that match a pair but do not fit it are the answer, whatever others would need.
        if (unsized.size && !(given && reasons.size)) {
          return {
            status: "needs-step",
            reason: `start it with --minimums that estimate ${[...unsized.values()].join("; or ")}`,
          };
        }
        return {
          status: "cannot-start",
          reason: [...reasons].join("; ") ||
            "No worker that may be launched is independent of its contributors",
        };
      };
    },
    async select(
      repository,
      number,
      worker,
      skill,
      directReview,
      readOnly = false,
    ): Promise<PrSelection> {
      const { identity, record } = await requireOwnedRun(runId, options);
      const runs = await readRuns();
      const exclude = ownClaim(repository, number);
      if (!directReview) await requirePlace(identity.sessionId, runs, exclude);
      const facts = await readAction(repository, number, skill, runs);
      // An unavailable model never reserves or asks about capacity.
      if (retiredWorker(worker) || heldWorker(worker)) {
        return {
          eligible: false,
          workerSettingsVerified: false,
          model: worker.model,
          skill,
          action: facts.action as PrSelection["action"],
          reviewer: "",
          contributors: facts.contributors,
          reason: retiredWorker(worker)
            ? "Hydrogen is retired from new work"
            : "This model is unavailable for new work",
        };
      }
      const plans = await startPlans(facts, worker, skill, directReview);
      const eligible = plans.length > 0;
      const supported = await supportsSettings(worker);
      const prepared = record.assignments.find((item) =>
        item.status === "intended" && item.skill === skill &&
        assignmentKey(item.repository, item.number, "pr").toLowerCase() ===
          exclude.key.toLowerCase()
      );
      const reserved = prepared?.prAction;
      // A prepared action keeps the reviewer and the amounts that it reserved.
      const minimums = reserved
        ? prepared.handoffs.at(-1)?.allowanceReservation?.minimums
        : options.allowanceMinimums ?? savedPlanMinimums(record);
      let plan = plans[0] as StartPlan | undefined;
      if (reserved) {
        plan = plans.find(({ reviewer }) =>
          modelIdentity(reviewer.model) === modelIdentity(reserved.reviewer) &&
          (!reserved.reviewerTool || reserved.reviewerTool === reviewer.tool)
        ) ?? plan;
      } else if (supported && skill === "fix-pr") {
        const estimated = estimatedPlans(plans, skill);
        if (plan && !estimated.length) {
          throw new DirectorRefusal(
            "conflict",
            `${plan.reviewer.model} would review this repair, so --minimums must estimate ${
              planAllowances(plan, skill).toSorted().join(" and ")
            } for ${worker.model} and that review together`,
          );
        }
        plan = estimated[0];
        for (const candidate of estimated) {
          if (await planObstacle(candidate, minimums, skill, record, runs, exclude)) continue;
          plan = candidate;
          break;
        }
      }
      const reviewWorker = plan?.reviewer ?? (skill === "pr-review" ? worker : NO_REVIEWER);
      const reviewer = modelIdentity(reviewWorker.model);
      let available: boolean;
      let reviewerAvailable: boolean;
      let question: PrSelection["question"];
      if (dependencies.capacity) {
        available = await dependencies.capacity(worker);
        reviewerAvailable = skill === "pr-review" ||
          await dependencies.capacity(reviewWorker);
      } else {
        const allowances = await readAllowances(
          worker,
          reviewWorker,
          skill,
          record,
          runs,
          exclude,
          minimums,
        );
        ({ available, reviewerAvailable } = allowances);
        const { workerAllowance, workerCheck, separateReview, reviewCheck } = allowances;
        const resolvedAllowances: Allowance[] = [];
        if (workerAllowance && workerCheck.status !== "unknown") {
          resolvedAllowances.push(workerAllowance);
        }
        if (separateReview && reviewCheck.status !== "unknown") {
          resolvedAllowances.push(separateReview);
        }
        const read = { readUnder: record.coordinator, ...options };
        if (resolvedAllowances.length && !readOnly) {
          await retireCapacityQuestions(
            runId,
            resolvedAllowances,
            (name) => {
              const st = name === workerAllowance ? workerCheck.status : reviewCheck.status;
              return st === "exhausted"
                ? `Resolved by verified ${name} exhaustion/denial reading.`
                : `Resolved by verified ${name} capacity reading.`;
            },
            read,
          );
        }
        const unknown = !eligible || !supported
          ? undefined
          : workerAllowance && workerCheck.status === "unknown" &&
              reviewCheck.status !== "exhausted"
          ? workerAllowance
          : separateReview && reviewCheck.status === "unknown" && workerCheck.status === "available"
          ? separateReview
          : undefined;
        if (unknown) {
          const text = capacityQuestionText(unknown);
          if (readOnly) question = { allowance: unknown, text };
          else await recordCapacityQuestion(runId, unknown, text, read);
        }
      }
      return {
        eligible: eligible && available && reviewerAvailable,
        workerSettingsVerified: supported,
        model: worker.model,
        skill,
        action: facts.action as PrSelection["action"],
        reviewer: reviewer ?? "",
        reviewerTool: reviewWorker.tool,
        contributors: facts.contributors,
        ...(facts.implementer ? { implementer: facts.implementer } : {}),
        ...(question ? { question } : {}),
        reason: !eligible
          ? "This worker cannot take the action independently of the contributors"
          : !available
          ? "The worker's allowance is unavailable"
          : !reviewerAvailable
          ? "The later reviewer's allowance is unavailable"
          : "Current signed contributor assessment and independent reviewer",
      };
    },
    async checkout(repository, worktree, expectedHead, skill) {
      const origin = await command("git", ["remote", "get-url", "origin"], worktree);
      const expected = [
        `https://github.com/${repository}`,
        `https://github.com/${repository}.git`,
        `git@github.com:${repository}`,
        `git@github.com:${repository}.git`,
      ];
      if (!expected.some((url) => url.toLowerCase() === origin.toLowerCase())) {
        throw new Error("Review checkout has a different origin");
      }
      if (skill === "fix-pr") {
        const saved = await readRun(runId, options);
        if (!("record" in saved)) throw new Error("The run cannot be read");
        const claims = (saved.record.repairCheckouts ?? []).filter((claim) =>
          claim.repository.toLowerCase() === repository.toLowerCase() && claim.path === worktree &&
          claim.head === expectedHead && ["created", "consumed"].includes(claim.status)
        );
        if (claims.length > 1) throw new Error("The repair checkout claim is ambiguous");
        if (claims.length === 1) {
          const claim = claims[0];
          if (claim.head !== expectedHead || !claim.digest) {
            throw new Error("The repair checkout claim changed");
          }
          const digest = await (dependencies.verifyClaimCheckout ?? verifyRepairCheckout)(
            repository,
            claim.number,
            worktree,
            expectedHead,
            options,
          );
          if (digest !== claim.digest) throw new Error("The repair checkout changed");
          return digest;
        }
      }
      if (skill !== "pr-review" && !dependencies.fingerprint) {
        return await verifiedPrCheckout(repository, worktree, expectedHead);
      }
      if (
        skill !== "pr-review" &&
        await command("git", ["rev-parse", "--verify", "HEAD^{commit}"], worktree) !== expectedHead
      ) throw new Error("Repair checkout does not match the PR");
      return await (dependencies.fingerprint ?? worktreeFingerprint)(worktree);
    },
    async stopped(assignment, terminal) {
      if (dependencies.stopped) return await dependencies.stopped(assignment);
      const { identity, record } = await requireOwnedRun(runId, options);
      if (
        assignment.worker.tool === identity.tool &&
        assignment.worker.sessionRef === identity.sessionId
      ) {
        // A direct reviewer has no separate worker to stop. The coordinator can
        // finish an abandoned review only before any guarded post has begun.
        if (assignment.prAction?.directReview && assignment.prAction.linkedIssues) {
          const link = savedLink(record, assignment.repository, assignment.number);
          if (
            link &&
            !record.reviewPosts?.some((post) => post.handoffId === assignment.handoffs.at(-1)?.id)
          ) {
            if (terminal) {
              const action = assignment.prAction;
              const pr = await prs.read(assignment.repository, assignment.number);
              if (["closed", "merged"].includes(pr.state)) {
                const fingerprint = dependencies.fingerprint ?? worktreeFingerprint;
                return pr.repository.toLowerCase() === assignment.repository.toLowerCase() &&
                  pr.number === assignment.number && pr.head === action.head &&
                  pr.headBranch === link.headBranch && pr.headRepository === link.headRepository &&
                  pr.baseBranch === action.baseBranch && !!action.worktreeDigest &&
                  await fingerprint(action.worktree) === action.worktreeDigest;
              }
            }
            if (!stillSelected(record, link)) return true;
          }
        }
        return (record.reviewPosts ?? []).some((post) =>
          post.handoffId === assignment.handoffs.at(-1)?.id && post.status === "posted" &&
          post.sessionId === identity.sessionId
        );
      }
      const observed = await recovery(assignment);
      return observed.worker === "stopped" && observed.worktree === "unchanged";
    },
    terminalReviewUnposted: (assignment, author) => terminalReview(assignment, { author }),
    separateReview: (assignment, findings) => terminalReview(assignment, { separate: findings }),
    historicalPost: (assignment, author) => terminalReview(assignment, { author, posted: true }),
    ...(dependencies.workerAuthor ? { workerAuthor: dependencies.workerAuthor } : {}),
    async reviewed(assignment: Assignment, item: QueueItemEvidence, author: string) {
      const action = assignment.prAction, handoff = assignment.handoffs.at(-1);
      if (
        !action || !handoff || !item.review || item.pullRequest.head !== action.head ||
        item.pullRequest.baseBranch !== action.baseBranch ||
        item.currentBaseTip !== action.baseTip ||
        modelIdentity(assignment.worker.model) !== modelIdentity(action.reviewer)
      ) throw new Error("The reviewed refs or reviewer changed");
      const assessed = await assessedPrDetails(
        runId,
        { repo: assignment.repository, number: assignment.number },
        options,
        dependencies.attribution,
      );
      if (
        assessed.head !== action.head || assessed.baseTip !== action.baseTip ||
        (assessed.baseBranch !== undefined && assessed.baseBranch !== action.baseBranch)
      ) throw new Error("Contributor assessment does not match reviewed PR refs");
      const contributors = assessed.contributors;
      const ranks = await (dependencies.ranks ?? readReviewRanks)(options.env);
      if (
        !contributors.length ||
        !reviewerEligible(contributors[0], assignment.worker.model, contributors.slice(1), ranks)
      ) throw new Error("The reviewer is not independent");
      const confirmed = new ConfirmedSource(action.headBranch, item.pullRequest.headBranch);
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = await confirmed.read(prs, assignment.repository, assignment.number);
        const beforeBase = await prs.baseTip(assignment.repository, action.baseBranch);
        if (
          before.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
          before.number !== assignment.number || before.head !== action.head ||
          before.state !== "open" || before.baseBranch !== action.baseBranch ||
          before.headRepository?.toLowerCase() !== assignment.repository.toLowerCase() ||
          !confirmed.confirms(before.headBranch) ||
          !isCommitSha(before.base) || beforeBase !== action.baseTip
        ) throw new Error("The reviewed refs changed");
        const details: unknown = JSON.parse(
          await command("gh", [
            "pr",
            "view",
            String(assignment.number),
            "--repo",
            assignment.repository,
            "--json",
            "number,state,headRefName,headRefOid,headRepository,baseRefName,baseRefOid,reviews,comments",
          ]),
        );
        if (!details || typeof details !== "object" || Array.isArray(details)) {
          throw new Error("Review result is malformed");
        }
        const result = details as Record<string, unknown>;
        const headRepo = result.headRepository && typeof result.headRepository === "object" &&
            !Array.isArray(result.headRepository)
          ? (result.headRepository as Record<string, unknown>).nameWithOwner
          : null;
        if (
          result.number !== assignment.number || result.state !== "OPEN" ||
          result.headRefOid !== action.head || result.baseRefName !== action.baseBranch ||
          !confirmed.confirms(result.headRefName) ||
          typeof headRepo !== "string" ||
          headRepo.toLowerCase() !== assignment.repository.toLowerCase() ||
          !isCommitSha(result.baseRefOid) ||
          !Array.isArray(result.reviews) || result.reviews.length >= 100 ||
          !Array.isArray(result.comments) || result.comments.length >= 100
        ) throw new Error("Review result changed");
        if (result.baseRefOid !== before.base) {
          if (attempt === 0) continue;
          throw new Error("Review result changed");
        }
        if (before.base !== action.baseTip) {
          const baseCompare: unknown = JSON.parse(
            await command("gh", [
              "api",
              `repos/${assignment.repository}/compare/${before.base}...${action.baseTip}`,
              "--method",
              "GET",
            ]),
          );
          compareBaseToTip(baseCompare, before.base, action.baseTip);
        }
        const findings = { reviews: result.reviews, comments: result.comments };
        const selected = selectCurrentReviewFindings(findings),
          review = selected.find((entry) => entry.source === "review");
        const matches = result.reviews.filter((raw: unknown) => {
          if (!raw || typeof raw !== "object") return false;
          const row = raw as Record<string, unknown>,
            commit = row.commit as Record<string, unknown> | undefined;
          return row.body === review?.body && row.submittedAt === review?.timestamp &&
            commit?.oid === action.head;
        });
        const reviewedAt = review ? Date.parse(review.timestamp) : NaN;
        if (
          !review || matches.length !== 1 ||
          !Number.isFinite(reviewedAt) ||
          reviewedAt < Date.parse(handoff.intendedAt) ||
          reviewedAt > (options.now?.() ?? new Date()).getTime() + 30_000 ||
          !review.body.trimEnd().endsWith(`🤖 Reviewed by ${author}`)
        ) throw new Error("The assigned worker's review is unverified");
        const saved = await readRun(runId, options);
        const posts = "record" in saved
          ? (saved.record.reviewPosts ?? []).filter((post) =>
            post.handoffId === handoff.id &&
            post.key.toLowerCase() === assignment.key.toLowerCase() &&
            post.status === "posted" && post.sessionId === assignment.worker.sessionRef &&
            post.reviewer === author &&
            post.head === action.head && post.baseTip === action.baseTip &&
            (post.baseBranch === undefined || post.baseBranch === action.baseBranch)
          )
          : [];
        if (posts.length !== 1 || posts[0].bodyDigest !== await invocationDigest(review.body)) {
          throw new Error("The guarded worker post is not verified");
        }
        const latest = await confirmed.read(prs, assignment.repository, assignment.number);
        const base = await prs.baseTip(assignment.repository, action.baseBranch);
        if (
          latest.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
          latest.number !== assignment.number || latest.head !== action.head ||
          latest.state !== "open" || latest.baseBranch !== action.baseBranch ||
          latest.headRepository?.toLowerCase() !== assignment.repository.toLowerCase() ||
          !confirmed.confirms(latest.headBranch) || base !== action.baseTip
        ) throw new Error("The reviewed refs changed");
        if (latest.base !== before.base) {
          if (attempt === 0) continue;
          throw new Error("The reviewed refs changed");
        }
        return {
          ...item.review,
          findings,
          head: action.head,
          baseBranch: action.baseBranch,
          baseTip: action.baseTip,
          reviewedHead: action.head,
          reviewedBaseBranch: action.baseBranch,
          reviewedBaseTip: action.baseTip,
          reviewer: author,
          independent: true,
        };
      }
      throw new Error("The reviewed refs changed");
    },
  };
}

/** Give a queue source the live start check that an ordered run needs. */
export function withStartCheck(
  runId: string,
  queue: QueueSource,
  options: DirectorOptions = {},
  dependencies: Omit<Parameters<typeof githubPrHandoffSource>[2] & object, "queue"> = {},
): QueueSource {
  const { startCheck } = githubPrHandoffSource(runId, options, {
    ...dependencies,
    queue,
  });
  return {
    ...queue,
    startCheck,
    stoppedHandoffs: () => githubPrHandoffSource(runId, options, dependencies),
  };
}
