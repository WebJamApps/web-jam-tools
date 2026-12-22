/** Production evidence for a guarded, independent PR review handoff. */
import { launchReservations } from "./codex_reservation_override.ts";
import { isSignedReviewBody, selectCurrentReviewFindings } from "../fix-pr/review_findings.ts";
import { compareBaseToTip, isCommitSha } from "./branch_target.ts";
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
  nativeWorkersToListing,
  readExternalLocalJobs,
  resolveTerminalOrigin,
} from "./terminal_capacity.ts";
import { readClaudeCapacity } from "./claude_capacity.ts";
import { inspectToolCapacity } from "./tool_capacity.ts";
import { capacityQuestionText } from "./capacity_plan.ts";
import {
  type Allowance,
  readCoordinatorMessages,
  recordCapacityQuestion,
  retireCapacityQuestions,
} from "./operator_capacity.ts";
import {
  assessedPrDetails,
  challengePrAttribution,
  ContributorJudgmentError,
  type PrAttributionSource,
} from "./pr_attribution.ts";
import type { PrHandoffSource, PrSelection } from "./pr_handoff.ts";
import { worktreeFingerprint } from "./progress.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import { githubQueueSource } from "./queue_source.ts";
import { localRecoverySource } from "./recovery_source.ts";
import { readReviewRanks, reviewerEligible } from "./reviewer_eligibility.ts";
import { DirectorRefusal } from "./identity.ts";
import {
  checkPrLaunch,
  type DirectorOptions,
  type EstimateBasis,
  holdsRepair,
  recordStartEstimate,
  startEstimate,
  UnsizedLaunch,
} from "./run.ts";
import { requireOwnedRun } from "./authority.ts";
import { invocationDigest } from "./invocation.ts";
import { listRuns, readRun } from "./store.ts";
import {
  allowanceForWorker,
  type Assignment,
  assignmentAllowances,
  assignmentKey,
  type RunRecord,
  type WorkerRef,
} from "./record.ts";
import { type QueueItemEvidence, reviewQueue } from "./review_queue.ts";
import { verifiedPrCheckout } from "./agy_pr_guard.ts";
import { smallFixWorkers } from "./small_fix_assessment.ts";
import {
  inspectRepairPlace,
  type RepairCheckoutDependencies,
  verifyRepairCheckout,
} from "./repair_checkout.ts";
import { ALLOWED_SESSION_SLUGS } from "../../hooks/lib/check_agy_model.ts";
import { directReviewWorker } from "./direct_review.ts";
import { CODEX_LABELS } from "./dispatch.ts";
import {
  CURRENT_CLAUDE_LABELS,
  HELD_CODEX_MODELS,
  heldAgyClaude,
  supportedNewLaunch,
} from "./launch_models.ts";
import type { QueueSource, StartCheck } from "./queue_run.ts";

type Command = (name: string, args: string[], cwd?: string) => Promise<string>;

/** Reviewers Director may pick by itself; held models and Carbon are never among them. */
const REVIEWERS: readonly WorkerRef[] = [
  { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
  { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
  { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
  { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
  { tool: "claude-code", model: "claude-sonnet-5-6", effort: "high", ultracode: false },
  { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
];
const CARBON: WorkerRef = { tool: "agy", model: "gemini-4-carbon-high", effort: "high" };

/**
 * Each author's default reviewer, then its second choice, from the tier design's "How the order is
 * used". Hydrogen stands in for Helium until agy can launch Helium. Every other independent
 * reviewer comes after these.
 */
const REVIEWER_ORDER: Readonly<Record<string, readonly string[]>> = {
  luna: ["terra", "sonnet"],
  haiku: ["terra", "sonnet"],
  terra: ["hydrogen", "sonnet"],
  sonnet: ["hydrogen"],
  helium: ["opus", "sonnet"],
  hydrogen: ["astra", "opus"],
  sol: ["astra", "opus"],
  opus: ["neon"],
  astra: ["neon"],
  neon: ["astra"],
  carbon: ["astra", "neon"],
};

/** The one message that chooses Carbon as a reviewer: its pull request, with nothing else in it. */
const CARBON_CHOICE =
  /^(?:please\s+)?use\s+(?:gemini\s+(?:4\s+)?)?carbon\s+to\s+review\s+(?:webjamapps\/)?([\w.-]+)#([1-9]\d*)(?:,?\s+please)?[.!]?$/i;

/** The queue evidence and the contributor evidence were read at different commits. */
class ChangedRefsError extends Error {}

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
  const ownClaim = (repository: string, number: number) => ({
    runId,
    key: assignmentKey(repository, number, "pr"),
    onlyIntended: true,
  });
  const requirePlace = async (
    sessionId: string,
    runs: RunRecord[],
    exclude: ReturnType<typeof ownClaim>,
  ) => {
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
    const currentTerminal = await resolveTerminalOrigin(options);
    const externalJobs = await readExternalLocalJobs(currentTerminal, options);
    const terminalReport = await countTerminalLiveJobs({
      currentTerminal,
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
  /**
   * Whether Josh chose Carbon to review this pull request since this request began. Only a message
   * that says exactly that counts, and any other later mention of Carbon withdraws every choice.
   */
  const choosesCarbon = async (repository: string, number: number): Promise<boolean> => {
    try {
      const { identity, record } = await requireOwnedRun(runId, options);
      const since = Date.parse(record.coordinator.invocation?.timestamp ?? "");
      let chosen: string[] = [];
      for (const message of await readCoordinatorMessages(identity.sessionId, options)) {
        if (!(Date.parse(message.timestamp) >= since) || !/carbon/i.test(message.text)) continue;
        const choice = CARBON_CHOICE.exec(message.text.trim());
        chosen = choice ? [...chosen, `webjamapps/${choice[1]}#${choice[2]}`.toLowerCase()] : [];
      }
      return chosen.includes(`${repository}#${number}`.toLowerCase());
    } catch {
      return false;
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
      throw new ChangedRefsError("Contributor assessment does not match current PR refs");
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
    const carbonReviews = await choosesCarbon(repository, number);
    const work = `${action} ${head} onto ${item.pullRequest.baseBranch} ${baseTip}`;
    return { contributors, implementer, action, ranks, smallWorkers, carbonReviews, work };
  };
  type Facts = Awaited<ReturnType<typeof readAction>>;
  const heldWorker = (worker: WorkerRef) =>
    worker.tool === "codex"
      ? HELD_CODEX_MODELS.has(worker.model)
      : worker.tool === "agy" && heldAgyClaude(worker.model);
  /** Carbon repairs only its own pull requests, and reviews only where Josh chose it. */
  const unchosenCarbon = ({ action, carbonReviews }: Facts, worker: WorkerRef) =>
    modelIdentity(worker.model) === "carbon" && action !== "fix-implementer" &&
    !(action === "review" && carbonReviews);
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
    const { contributors, implementer, action, ranks, smallWorkers, carbonReviews } = facts;
    const identity = modelIdentity(worker.model);
    const original = implementer && modelIdentity(implementer);
    if (
      !identity || !contributors.length || heldWorker(worker) ||
      unchosenCarbon(facts, worker)
    ) return [];
    if (action === "fix-implementer" && original !== identity) return [];
    if (
      action === "fix-small" &&
      !(!!original && Number.isSafeInteger(ranks[identity]) &&
        Number.isSafeInteger(ranks[original]) && ranks[identity] < ranks[original] &&
        smallWorkers.some((candidate) => modelIdentity(candidate) === identity))
    ) return [];
    if (action === "repair-base" && !["luna", "haiku", "hydrogen"].includes(identity)) return [];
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
    const candidates = [
      ...(carbonReviews ? [CARBON] : []),
      ...REVIEWERS.toSorted((a, b) => place(a) - place(b)),
    ];
    const reviewers: WorkerRef[] = [];
    for (const candidate of candidates.filter(independent)) {
      try {
        if (await supportsSettings(candidate)) reviewers.push(candidate);
      } catch { /* This machine cannot show that the reviewer would run. */ }
    }
    return reviewers;
  };
  /** What an estimate for this worker and its possible reviewers belongs to. */
  const estimateBasis = (
    repository: string,
    number: number,
    { work }: Facts,
    worker: WorkerRef,
    reviewers: WorkerRef[],
  ): EstimateBasis => ({
    repository,
    number,
    work,
    pair: `${worker.model} at ${worker.effort}${worker.ultracode ? " with ultracode" : ""}, ` +
      `reviewed by ${reviewers.map((item) => item.model).join(" or ")}`,
  });
  /** The estimate for this pair, after an ordered run saves what these options add to it. */
  const currentEstimate = async (
    record: RunRecord,
    basis: EstimateBasis,
  ): Promise<NonNullable<DirectorOptions["allowanceMinimums"]>> => {
    const saved = startEstimate(record, basis);
    const estimate = { ...saved, ...options.allowanceMinimums };
    if (
      options.allowanceMinimums && record.scope.kind === "prs" &&
      record.scope.order === "oldest-first" && JSON.stringify(saved) !== JSON.stringify(estimate)
    ) await recordStartEstimate(runId, basis, options.allowanceMinimums, options);
    return estimate;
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
    if ((options.readAllowanceBalances || claude) && (available || reviewerAvailable)) {
      const balances = await options.readAllowanceBalances?.();
      const reserved = await launchReservations(record, options, runs, exclude);
      const fits = (allowance: Allowance, remaining: number[]) => {
        const required = minimums?.[allowance];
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
      if (available && workerAllowance && balances?.[workerAllowance]) {
        available = fits(workerAllowance, balances[workerAllowance]!);
      }
      if (reviewerAvailable && separateReview) {
        reviewerAvailable = fits(
          separateReview,
          balances?.[separateReview] ?? claude?.remaining ?? [],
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
  /** The allowances that this worker and its later reviewer draw on. */
  const pairAllowances = (
    worker: WorkerRef,
    reviewWorker: WorkerRef,
    skill: PrSelection["skill"],
  ): readonly Allowance[] =>
    assignmentAllowances(
      { skill, worker },
      skill === "fix-pr" ? modelIdentity(reviewWorker.model) : undefined,
    ) ?? [];
  /** Every worker this coordinator could launch, or itself as a direct reviewer. */
  const launchableWorkers = async (
    skill: PrSelection["skill"],
    sessionId: string,
  ): Promise<Array<{ worker: WorkerRef; directReview: boolean }>> => {
    const env = options.env ?? ((name: string) => Deno.env.get(name));
    const codexHome = env("CODEX_HOME") ?? (env("HOME") ? `${env("HOME")}/.codex` : "");
    const workers: WorkerRef[] = [];
    for (const model of Object.keys(CODEX_LABELS)) {
      if (HELD_CODEX_MODELS.has(model)) continue;
      try {
        const efforts = await (dependencies.effort ?? codexEfforts)(model, codexHome);
        workers.push({
          tool: "codex",
          model,
          effort: efforts.includes("high") ? "high" : efforts[0],
        });
      } catch { /* This Codex installation does not offer the model. */ }
    }
    for (const model of Object.keys(CURRENT_CLAUDE_LABELS)) {
      workers.push({ tool: "claude-code", model, effort: "high", ultracode: false });
    }
    for (const model of ALLOWED_SESSION_SLUGS) {
      if (supportedNewLaunch("agy", model)) workers.push({ tool: "agy", model, effort: "high" });
    }
    const launches = workers.map((worker) => ({ worker, directReview: false }));
    if (skill === "pr-review") {
      try {
        const worker = await directReviewWorker(sessionId, options);
        if (await supportsSettings(worker)) launches.push({ worker, directReview: true });
      } catch { /* This coordinator cannot review directly. */ }
    }
    return launches;
  };
  /** Why this pair could not be reserved now, by the claim's own rules, or nothing if it could. */
  const pairObstacle = async (
    launch: { worker: WorkerRef; directReview: boolean },
    reviewWorker: WorkerRef,
    skill: PrSelection["skill"],
    record: RunRecord,
    runs: RunRecord[],
    given: DirectorOptions,
    exclude?: ReturnType<typeof ownClaim>,
  ): Promise<DirectorRefusal | undefined> => {
    const { worker, directReview } = launch;
    try {
      for (const role of [worker, reviewWorker]) {
        const allowance = allowanceForWorker(role);
        const available = dependencies.capacity ? await dependencies.capacity(role) : !!allowance &&
          (await inspectToolCapacity(runId, allowance, given)).status === "available";
        if (!available) {
          return new DirectorRefusal("conflict", `No verified ${allowance} allowance is available`);
        }
      }
      const reviewer = modelIdentity(reviewWorker.model)!;
      await checkPrLaunch(
        record,
        runs,
        { skill, worker, reviewer, directReview, exclude },
        given,
      );
    } catch (error) {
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
    inspect: queue.inspect,
    startCheck(item) {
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
          if (error instanceof ChangedRefsError) {
            return { status: "needs-step", reason: "it changed during this check; refresh again" };
          }
          if (!(error instanceof ContributorJudgmentError)) throw error;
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
        const reasons = new Set<string>(), unsized = new Set<string>();
        const tried = new Map<string, DirectorRefusal>();
        for (const launch of await launchableWorkers(skill, identity.sessionId)) {
          const { worker } = launch;
          const reviewers = await eligibleReviewers(facts, worker, skill);
          const allowanceMinimums = startEstimate(
            record,
            estimateBasis(repository, number, facts, worker, reviewers),
          );
          const given = { ...options, allowanceMinimums };
          for (const reviewWorker of reviewers) {
            const allowances = pairAllowances(worker, reviewWorker, skill);
            // Pairs that need the same amounts of the same allowances find the same capacity.
            const draws = JSON.stringify([
              launch.directReview,
              allowances.map((name) => [name, allowanceMinimums[name]]),
              ...(dependencies.capacity ? [worker.model, reviewWorker.model] : []),
            ]);
            const obstacle = tried.get(draws) ??
              await pairObstacle(launch, reviewWorker, skill, record, runs, given);
            if (!obstacle) return { status: "startable" };
            tried.set(draws, obstacle);
            if (obstacle instanceof UnsizedLaunch) {
              unsized.add(
                `${obstacle.allowances.join(" and ")} use by ${worker.model} at ${worker.effort}`,
              );
            } else reasons.add(obstacle.message);
          }
        }
        if (unsized.size) {
          return {
            status: "needs-step",
            reason: `start it with --minimums that estimate ${[...unsized].join(", or ")}`,
          };
        }
        return {
          status: "cannot-start",
          reason: [...reasons].join("; ") ||
            "No worker that may be launched is independent of its contributors",
        };
      };
    },
    async saveEstimate(item, worker) {
      const { repository, number } = item.pullRequest;
      const { record } = await requireOwnedRun(runId, options);
      const facts = await readAction(repository, number, "fix-pr", await readRuns(), item);
      const reviewers = await eligibleReviewers(facts, worker, "fix-pr");
      if (!reviewers.length || !await supportsSettings(worker)) {
        throw new DirectorRefusal("conflict", `${worker.model} cannot take this repair`);
      }
      await currentEstimate(record, estimateBasis(repository, number, facts, worker, reviewers));
    },
    async select(repository, number, worker, skill, directReview): Promise<PrSelection> {
      const { identity, record } = await requireOwnedRun(runId, options);
      const runs = await readRuns();
      const exclude = ownClaim(repository, number);
      if (!directReview) await requirePlace(identity.sessionId, runs, exclude);
      const facts = await readAction(repository, number, skill, runs);
      const reviewers = await eligibleReviewers(facts, worker, skill);
      const eligible = reviewers.length > 0;
      const supported = await supportsSettings(worker);
      // A prepared action keeps the reviewer and the amounts that it reserved.
      const prepared = record.assignments.find((item) =>
        item.status === "intended" && item.skill === skill &&
        assignmentKey(item.repository, item.number, "pr").toLowerCase() ===
          exclude.key.toLowerCase()
      );
      const reserved = prepared?.prAction?.reviewer;
      const basis = estimateBasis(repository, number, facts, worker, reviewers);
      const given = {
        ...options,
        allowanceMinimums: {
          ...(eligible && supported
            ? await currentEstimate(record, basis)
            : options.allowanceMinimums),
          ...prepared?.handoffs.at(-1)?.allowanceReservation?.minimums,
        },
      };
      let reviewWorker = reviewers.find((item) => modelIdentity(item.model) === reserved) ??
        reviewers[0] ?? (skill === "pr-review" ? worker : REVIEWERS[0]);
      if (skill === "fix-pr" && supported && !reserved && reviewers.length > 1) {
        const launch = { worker, directReview: false };
        for (const candidate of reviewers) {
          if (await pairObstacle(launch, candidate, skill, record, runs, given, exclude)) continue;
          reviewWorker = candidate;
          break;
        }
      }
      const reviewer = modelIdentity(reviewWorker.model);
      let available: boolean;
      let reviewerAvailable: boolean;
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
          given.allowanceMinimums,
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
        if (resolvedAllowances.length) {
          await retireCapacityQuestions(
            runId,
            resolvedAllowances,
            (name) => {
              const st = name === workerAllowance ? workerCheck.status : reviewCheck.status;
              return st === "exhausted"
                ? `Resolved by verified ${name} exhaustion/denial reading.`
                : `Resolved by verified ${name} capacity reading.`;
            },
            options,
          );
        }
        if (eligible && supported) {
          if (
            workerAllowance && workerCheck.status === "unknown" &&
            reviewCheck.status !== "exhausted"
          ) {
            await recordCapacityQuestion(
              runId,
              workerAllowance,
              capacityQuestionText(workerAllowance),
              options,
            );
          } else if (
            separateReview && reviewCheck.status === "unknown" &&
            workerCheck.status === "available"
          ) {
            await recordCapacityQuestion(
              runId,
              separateReview,
              capacityQuestionText(separateReview),
              options,
            );
          }
        }
      }
      return {
        eligible: eligible && available && reviewerAvailable,
        workerSettingsVerified: supported,
        model: worker.model,
        skill,
        action: facts.action as PrSelection["action"],
        reviewer: reviewer ?? "",
        contributors: facts.contributors,
        ...(facts.implementer ? { implementer: facts.implementer } : {}),
        minimums: Object.fromEntries(
          pairAllowances(worker, reviewWorker, skill).flatMap((name) => {
            const share = given.allowanceMinimums[name];
            return share === undefined ? [] : [[name, share]];
          }),
        ),
        reason: heldWorker(worker)
          ? "This model is on hold for new work"
          : unchosenCarbon(facts, worker) && skill === "pr-review"
          ? `Carbon needs Josh's own message: use Carbon to review ${
            repository.split("/")[1]
          }#${number}`
          : !eligible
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
    async stopped(assignment) {
      if (dependencies.stopped) return await dependencies.stopped(assignment);
      const { identity, record } = await requireOwnedRun(runId, options);
      if (
        assignment.worker.tool === "codex" && assignment.worker.sessionRef === identity.sessionId
      ) {
        return (record.reviewPosts ?? []).some((post) =>
          post.handoffId === assignment.handoffs.at(-1)?.id && post.status === "posted" &&
          post.sessionId === identity.sessionId
        );
      }
      const observed = await recovery(assignment);
      return observed.worker === "stopped" && observed.worktree === "unchanged";
    },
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
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = await prs.read(assignment.repository, assignment.number);
        const beforeBase = await prs.baseTip(assignment.repository, action.baseBranch);
        if (
          before.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
          before.number !== assignment.number || before.head !== action.head ||
          before.state !== "open" || before.baseBranch !== action.baseBranch ||
          before.headRepository?.toLowerCase() !== assignment.repository.toLowerCase() ||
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
          typeof result.headRefName !== "string" || !result.headRefName ||
          (before.headBranch !== undefined && result.headRefName !== before.headBranch) ||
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
          !review || matches.length !== 1 || !Number.isFinite(reviewedAt) ||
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
        const latest = await prs.read(assignment.repository, assignment.number);
        const base = await prs.baseTip(assignment.repository, action.baseBranch);
        if (
          latest.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
          latest.number !== assignment.number || latest.head !== action.head ||
          latest.state !== "open" || latest.baseBranch !== action.baseBranch ||
          latest.headRepository?.toLowerCase() !== assignment.repository.toLowerCase() ||
          latest.headBranch !== before.headBranch || base !== action.baseTip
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

/** Give a queue source the live start check and estimates that an ordered run needs. */
export function withStartCheck(
  runId: string,
  queue: QueueSource,
  options: DirectorOptions = {},
  dependencies: Omit<Parameters<typeof githubPrHandoffSource>[2] & object, "queue"> = {},
): QueueSource {
  const { startCheck, saveEstimate } = githubPrHandoffSource(runId, options, {
    ...dependencies,
    queue,
  });
  return { ...queue, startCheck, saveEstimate };
}
