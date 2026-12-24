/** Production evidence for a guarded, independent PR review handoff. */
import { launchReservations } from "./codex_reservation_override.ts";
import { isSignedReviewBody, selectCurrentReviewFindings } from "../fix-pr/review_findings.ts";
import { compareBaseToTip, isCommitSha } from "./branch_target.ts";
import { codexEfforts } from "./effort.ts";
import { modelIdentity } from "./model_identity.ts";
import { supportedNewLaunch } from "./launch_models.ts";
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
  resolveTerminalOrigin,
} from "./terminal_capacity.ts";
import { readClaudeCapacity } from "./claude_capacity.ts";
import { inspectToolCapacity } from "./tool_capacity.ts";
import { capacityQuestionText } from "./capacity_plan.ts";
import {
  type Allowance,
  recordCapacityQuestion,
  retireCapacityQuestions,
} from "./operator_capacity.ts";
import { assessedPrDetails, type PrAttributionSource } from "./pr_attribution.ts";
import type { PrHandoffSource, PrSelection } from "./pr_handoff.ts";
import { worktreeFingerprint } from "./progress.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import { githubQueueSource } from "./queue_source.ts";
import { localRecoverySource } from "./recovery_source.ts";
import { modelRanks, readReviewRanks, reviewerEligible } from "./reviewer_eligibility.ts";
import { type DirectorOptions, savedPlanMinimums } from "./run.ts";
import { requireOwnedRun } from "./authority.ts";
import { invocationDigest } from "./invocation.ts";
import { listRuns, readRun } from "./store.ts";
import {
  allowanceForWorker,
  type Assignment,
  assignmentKey,
  type RunRecord,
  type WorkerRef,
} from "./record.ts";
import { type QueueItemEvidence, reviewQueue } from "./review_queue.ts";
import { verifiedPrCheckout } from "./agy_pr_guard.ts";
import { smallFixWorkers } from "./small_fix_assessment.ts";
import { verifyRepairCheckout } from "./repair_checkout.ts";

type Command = (name: string, args: string[], cwd?: string) => Promise<string>;

/** The repair worker joins the contributors before the next independent review. */
function repairReviewer(contributors: string[], worker: WorkerRef): WorkerRef {
  return [...contributors, worker.model].some((model) => modelIdentity(model) === "astra")
    ? { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false }
    : { tool: "codex", model: "gpt-6.3-astra", effort: "high" };
}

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
} = {}): PrHandoffSource {
  const prs = dependencies.pullRequests ?? githubPullRequests();
  const recovery = dependencies.recoveryInspect ?? localRecoverySource(options);
  const queue = dependencies.queue ?? githubQueueSource(runId, options, prs, recovery, true);
  const command = dependencies.command ?? runCommand;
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
    async select(repository, number, worker, skill, directReview): Promise<PrSelection> {
      const { identity, record } = await requireOwnedRun(runId, options);
      const runs = await listRuns(options);
      if (runs.some((entry) => "unreadable" in entry)) {
        throw new Error("Workstream ownership is unreadable");
      }
      const runRecords = runs.flatMap((entry) => "record" in entry ? [entry.record] : []);
      const exclude = {
        runId,
        key: assignmentKey(repository, number, "pr"),
        onlyIntended: true,
      };
      if (!directReview) {
        let nativeListing: NativeListing;
        if (dependencies.nativeListing) {
          nativeListing = await dependencies.nativeListing(identity.sessionId, options);
        } else if (dependencies.native) {
          nativeListing = nativeWorkersToListing(
            await dependencies.native(identity.sessionId, options),
          );
        } else if (options.readNativeListing) {
          nativeListing = await options.readNativeListing(identity.sessionId, options);
        } else {
          nativeListing = await readNativeListing(identity.sessionId, options);
        }
        const currentTerminal = await resolveTerminalOrigin(options);
        const externalJobs = await readExternalLocalJobs(currentTerminal, options);
        const terminalReport = await countTerminalLiveJobs({
          currentTerminal,
          coordinatorSessionId: identity.sessionId,
          runs: runRecords,
          nativeListing,
          externalJobs,
          budget: DIRECTOR_TERMINAL_LIMIT,
          exclude,
        });
        if (terminalReport.remaining < 1) {
          throw new Error(
            terminalReport.waitReason
              ? `No workstream place is available: ${terminalReport.waitReason}`
              : "No workstream place is available",
          );
        }
      }
      const { contributors, implementer, head, baseBranch, baseTip } = await assessedPrDetails(
        runId,
        { repo: repository, number },
        options,
        dependencies.attribution,
      );
      const item = await queue.inspect(repository, number);
      if (
        head !== item.pullRequest.head || baseTip !== item.currentBaseTip ||
        (baseBranch !== undefined && baseBranch !== item.pullRequest.baseBranch)
      ) throw new Error("Contributor assessment does not match current PR refs");
      const action = reviewQueue([item]).items[0].action;
      if (
        skill === "pr-review" && action !== "review" ||
        skill === "fix-pr" && !["fix-small", "fix-implementer", "repair-base"].includes(action)
      ) throw new Error("The current PR does not need this action");
      if (
        skill === "pr-review" && item.review &&
        await hasPostedReviewForHead(
          item.review.findings,
          head,
          repository,
          number,
          baseTip,
          runs.flatMap((entry) => "record" in entry ? [entry.record] : []),
        )
      ) throw new Error("A review for the current head already reached GitHub");
      const reviewWorker = skill === "pr-review" ? worker : repairReviewer(contributors, worker);
      const reviewer = modelIdentity(reviewWorker.model);
      if (!supportedNewLaunch(worker.tool, worker.model)) {
        return {
          eligible: false,
          workerSettingsVerified: false,
          model: worker.model,
          skill,
          action: action as PrSelection["action"],
          reviewer: reviewer ?? "",
          contributors,
          reason: "This model is unavailable for a new PR action",
        };
      }
      const ranks = await (dependencies.ranks ?? readReviewRanks)(options.env);
      const smallWorkers = action === "fix-small" && item.review
        ? await smallFixWorkers(runId, { repo: repository, number }, item.review, options)
        : [];
      const workerIdentity = modelIdentity(worker.model),
        workerRanks = modelRanks(worker.model, ranks),
        originalRanks = implementer ? modelRanks(implementer, ranks) : [];
      const eligible = !!reviewer && contributors.length > 0 &&
        reviewerEligible(
          contributors[0],
          reviewWorker.model,
          skill === "fix-pr" ? [...contributors.slice(1), worker.model] : contributors.slice(1),
          ranks,
        ) &&
        (action !== "fix-implementer" ||
          (!!implementer && modelIdentity(implementer) === modelIdentity(worker.model))) &&
        (action !== "fix-small" ||
          (!!workerIdentity && workerRanks.length > 0 && originalRanks.length > 0 &&
            Math.max(...workerRanks) < Math.min(...originalRanks) &&
            smallWorkers.some((candidate) => modelIdentity(candidate) === workerIdentity))) &&
        (action !== "repair-base" ||
          ["luna", "haiku", "hydrogen", "helium"].includes(modelIdentity(worker.model) ?? ""));
      let supported = false;
      if (worker.tool === "codex") {
        const env = options.env ?? ((name: string) => Deno.env.get(name));
        const home = env("CODEX_HOME") ?? (env("HOME") ? `${env("HOME")}/.codex` : "");
        supported = !!home && !!worker.effort &&
          (await (dependencies.effort ?? codexEfforts)(worker.model, home)).includes(worker.effort);
      } else if (worker.tool === "agy") supported = worker.effort === "high";
      else if (worker.tool === "claude-code") {
        supported = worker.ultracode === false && !!worker.effort &&
          ["low", "medium", "high", "xhigh", "max"].includes(worker.effort);
      }
      let available: boolean;
      let reviewerAvailable: boolean;
      if (dependencies.capacity) {
        available = await dependencies.capacity(worker);
        reviewerAvailable = skill === "pr-review" ||
          await dependencies.capacity(reviewWorker);
      } else {
        const workerAllowance = allowanceForWorker(worker);
        const workerCheck = workerAllowance
          ? await inspectToolCapacity(runId, workerAllowance, options)
          : { status: "unknown" as const };
        const reviewAllowance = allowanceForWorker(reviewWorker);
        const separateReview = reviewAllowance !== workerAllowance ? reviewAllowance : undefined;
        // Use the same Claude reading for provider status and both review windows.
        const claude = separateReview === "claude-code"
          ? await readClaudeCapacity(options)
          : undefined;
        const reviewCheck = separateReview
          ? await inspectToolCapacity(
            runId,
            separateReview,
            options,
            claude ? { provider: () => Promise.resolve(claude) } : {},
          )
          : workerCheck;
        available = workerCheck.status === "available";
        reviewerAvailable = skill === "pr-review" ||
          (!!reviewAllowance && reviewCheck.status === "available");
        if ((options.readAllowanceBalances || claude) && (available || reviewerAvailable)) {
          const balances = await options.readAllowanceBalances?.();
          const reserved = await launchReservations(record, options, runRecords, exclude);
          const minimums = options.allowanceMinimums ?? savedPlanMinimums(record);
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
          if (
            available && workerAllowance && balances &&
            (balances[workerAllowance] || workerAllowance === "agy-claude-gpt")
          ) {
            available = fits(workerAllowance, balances[workerAllowance] ?? []);
          }
          if (reviewerAvailable && separateReview) {
            reviewerAvailable = fits(
              separateReview,
              balances?.[separateReview] ?? claude?.remaining ?? [],
            );
          }
        }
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
        action: action as PrSelection["action"],
        reviewer: reviewer ?? "",
        contributors,
        ...(implementer ? { implementer } : {}),
        reason: "Current signed contributor assessment and independent reviewer",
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
