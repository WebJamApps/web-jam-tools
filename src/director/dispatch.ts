import {
  claudeSessionIdle,
  currentInterruption,
  unchangedInterruption,
} from "./claude_interruption.ts";
/** Worker handoff: preflight, durable intent, launch, then record observed identity. */
import { gitLine, gitText } from "./git_output.ts";
import {
  type ClaudeOutcome,
  type ClaudeTurn,
  runClaudeTurn,
  verifyClaudeSettings,
} from "./claude.ts";
import { DirectorRefusal, readSelfProcessIdentity } from "./identity.ts";
import { REPORT_WORK } from "./inventory_record.ts";
import {
  activeAssignment,
  type Assignment,
  type HandoffRequest,
  reportedTurn,
  type RoutingIntent,
  type RunRecord,
  sameCoordinator,
  type UsageLimit,
  type VerifiedRepairTarget,
  verifiedWorktreeTurn,
} from "./record.ts";
import { checkReadiness, type ReadinessSource } from "./readiness.ts";
import { issueKey, type IssueRef } from "./discovery.ts";
import {
  type DiscoveryProducer,
  readDiscovery,
  refreshDirectorDiscovery,
} from "./discovery_seam.ts";
import { worktreeFingerprint } from "./progress.ts";
import { githubOriginMatches } from "./origin.ts";
import { nativeTaskName } from "./native_handoff.ts";
import type { CapacityReport, PickupSource } from "./routing.ts";
import {
  type Capacity,
  chooseOpusRoute,
  readAgyClaudeUsage,
  readAgyGeminiCapacity,
} from "./quota.ts";
import { savedLinks } from "./issue_pr_links.ts";
import { historyRepositories } from "./pr_history.ts";
import { type Allowance, inspectOperatorCapacity, operatorCapacity } from "./operator_capacity.ts";
import { reviewerAllowanceFor } from "./capacity_plan.ts";
import { codexTurnStatus } from "./codex_turn.ts";
import {
  claimAssignment,
  claimContinuation,
  type DirectorOptions,
  type LaunchEvidence,
  ObservedLaunchRefusal,
  reconcileWorkerAllowances,
  recordAgyWorkerStart,
  recordCodexTerminal,
  recordContinuation,
  recordContinuationLaunch,
  recordExternalContinuation,
  recordOutcome,
  recordOutcomeAndQuestion,
  recordTransferOutcome,
  transitionContinuationLaunch,
} from "./run.ts";
import {
  type ExternalReceipt,
  prepareExternalReceipt,
  verifyExternalReceipt,
} from "./external_receipt.ts";
import { invocationDigest } from "./invocation.ts";
import { launchLabel, supportedNewLaunch } from "./launch_models.ts";
import { codexExecStopped, startedByCodexExec } from "./codex_exec.ts";

export type RepairResumeDependencies = import("./stopped_repair.ts").StoppedRepairDependencies;
type RepairResume = Awaited<ReturnType<typeof import("./stopped_repair.ts").verifyStoppedRepair>>;

export async function repairResumeEvidence(
  runId: string,
  key: string,
  options: DirectorOptions | undefined,
  deps: RepairResumeDependencies | undefined,
): Promise<RepairResume | undefined> {
  const { requireOwnedRun } = await import("./authority.ts");
  const { record } = await requireOwnedRun(runId, options);
  const assignment = activeAssignment(record, key);
  if (assignment?.skill !== "fix-pr" || !assignment.prAction) return undefined;
  return await (await import("./stopped_repair.ts")).verifyStoppedRepair(runId, key, options, deps);
}

export function repairRecheck(
  runId: string,
  key: string,
  initial: RepairResume,
  options: DirectorOptions | undefined,
  deps: RepairResumeDependencies | undefined,
) {
  return async (record: import("./record.ts").RunRecord): Promise<RepairResume> => {
    if (JSON.stringify(activeAssignment(record, key)) !== JSON.stringify(initial.assignment)) {
      throw new Error("The stopped repair assignment changed");
    }
    const current = await (await import("./stopped_repair.ts")).verifyStoppedRepair(
      runId,
      key,
      options,
      deps,
    );
    if (JSON.stringify(current.target) !== JSON.stringify(initial.target)) {
      throw new Error("The stopped repair target changed");
    }
    return current;
  };
}

export async function recheckContinuedRepair(
  runId: string,
  key: string,
  id: string,
  digest: string,
  expected: RepairResume,
  options: DirectorOptions | undefined,
  deps: RepairResumeDependencies | undefined,
): Promise<void> {
  const checked = await (await import("./stopped_repair.ts")).verifyStoppedRepair(
    runId,
    key,
    options,
    {
      ...deps,
      pendingContinuationId: id,
      afterDigest: digest,
    },
  );
  if (
    JSON.stringify({ pr: checked.target.pr, tip: checked.target.tip }) !==
      JSON.stringify({ pr: expected.target.pr, tip: expected.target.tip })
  ) throw new Error("The repair target changed during continuation");
}
import { agyWorkerIdle, type PendingReservationRef } from "./terminal_capacity.ts";

export async function repairTargetPrompt(target: VerifiedRepairTarget): Promise<string> {
  const { formatRepairTargetDelivery } = await import("./pr_handoff.ts");
  return formatRepairTargetDelivery({
    repo: target.repository,
    number: target.number,
    branch: target.branch,
    build: null,
    director: {
      runId: target.runId,
      coordinatorSession: target.coordinatorSessionId,
      coordinatorGeneration: target.coordinatorGeneration,
      assignment: target.assignment,
      handoffId: target.handoffId,
      workerTool: target.workerTool,
      workerModel: target.workerModel,
      workerSession: target.workerSession,
      workerAuthor: target.workerAuthor,
      worktree: target.worktree,
      checkoutBranch: target.checkoutBranch,
      head: target.head,
      baseBranch: target.baseBranch,
      reportedBase: target.reportedBase,
      baseTip: target.baseTip,
      localHead: target.localHead,
    },
  });
}

/** The instruction for one continuation: a verified target, a requested explanation, or more work. */
export async function continuationInstructions(
  assignment: Assignment,
  continuationId: string,
  prompt: string,
  repairTarget: VerifiedRepairTarget | undefined,
  repair: RepairResume | undefined,
): Promise<string> {
  if (repairTarget) return await repairTargetPrompt(repairTarget);
  if (assignment.continuation?.askObstacle) {
    return "The previous continuation produced no observable worktree change. Explain the specific obstacle or progress to the coordinator before making further changes.";
  }
  if (!repair) {
    return assignment.handoffs.at(-1)?.interruptions?.some((f) => f.refusals.length)
      ? "Preserve all earlier refusals. Never repeat a refused action through any tool.\n\n" +
        prompt
      : prompt;
  }
  const { assignment: prior, target } = repair;
  const context = !prior.handoffs.at(-1)?.verifiedTarget && !prior.continuation &&
      prior.worktreeDigest === prior.prAction?.worktreeDigest
    ? await repairTargetPrompt(assignment.handoffs.at(-1)!.verifiedTarget!)
    : `Verified repair checkout ${assignment.worktree}; remote head ${target.pr.head}, local head ${target.checkout.head}, target ${target.pr.baseBranch} at ${target.tip}. Preserve saved work and do not push.`;
  return `Director continuation: ${continuationId}\n\n${context}\n\n${prompt}`;
}

export async function verifyReservedRepairCheckout(
  target: VerifiedRepairTarget,
  digest: string | undefined,
  fingerprint: (path: string) => Promise<string> = worktreeFingerprint,
): Promise<void> {
  const branch = await new Deno.Command("git", {
    args: ["symbolic-ref", "--quiet", "HEAD"],
    cwd: target.worktree,
    stdout: "piped",
    stderr: "null",
  }).output();
  const status = await new Deno.Command("git", {
    args: ["status", "--porcelain=v1", "--untracked-files=all"],
    cwd: target.worktree,
    stdout: "piped",
    stderr: "null",
  }).output();
  if (
    !branch.success || !status.success || status.stdout.length !== 0 ||
    gitLine(gitText(branch.stdout)) !== `refs/heads/${target.checkoutBranch}` ||
    !digest || await fingerprint(target.worktree) !== digest
  ) {
    throw new DirectorRefusal("conflict", "The reserved repair checkout changed before delivery");
  }
}

export function claudeLimit(
  key: string,
  model: string,
  outcome: ClaudeOutcome,
  options?: DirectorOptions,
): UsageLimit | undefined {
  if (!outcome.quota || outcome.evidence.reportedModel !== model || !outcome.evidence.sessionRef) {
    return undefined;
  }
  return {
    id: crypto.randomUUID(),
    assignment: key,
    tool: "claude-code",
    model,
    sessionRef: outcome.evidence.sessionRef,
    recordedAt: (options?.now?.() ?? new Date()).toISOString(),
    ...(outcome.quota.window ? { window: outcome.quota.window } : {}),
    ...(outcome.quota.resetAt ? { resetAt: outcome.quota.resetAt } : {}),
  };
}

const notCandidate = () =>
  new DirectorRefusal("conflict", "The issue is not an outstanding candidate in this run");

/** Require that a run's record holds an issue once, outstanding, selected and ready to start. */
function requireCandidate(
  { issues, readyCandidates, selectedIssueRefs }: RunRecord,
  target: string,
): void {
  const matches = issues.filter((issue) => issue.key.toLowerCase() === target);
  if (
    matches.length !== 1 || matches[0].status !== "outstanding" ||
    !Array.isArray(readyCandidates) ||
    readyCandidates.some((item) => typeof item !== "string") ||
    readyCandidates.filter((item) => item === target).length !== 1 ||
    !selectedIssueRefs?.some((ref) => issueKey(ref) === target)
  ) throw notCandidate();
}

/** Only a candidate already recorded for this run may be assigned. */
export async function verifyRunCandidate(
  runId: string,
  repo: string,
  number: number,
  discover: DiscoveryProducer | undefined,
  options: DirectorOptions = {},
): Promise<string[]> {
  await reconcileWorkerAllowances(runId, options);
  const snapshot = await refreshDirectorDiscovery(runId, discover, options);
  const { verifyCoordinator } = await import("./identity.ts");
  const { readRun } = await import("./store.ts");
  const coordinator = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || !sameCoordinator(saved.record.coordinator, coordinator) ||
    saved.record.status !== "active"
  ) {
    throw new DirectorRefusal("unreadable", "The active owned run cannot be read");
  }
  const target = `${repo}#${number}`.toLowerCase();
  requireCandidate(saved.record, target);
  const candidate = snapshot.dependencyClear.filter((issue) =>
    `${issue.ref.repo}#${issue.ref.number}`.toLowerCase() === target
  );
  if (candidate.length !== 1) {
    throw new DirectorRefusal("unreadable", "Discovery candidate evidence is ambiguous");
  }
  return [...candidate[0].labels];
}

/** Read issues as `source` does, and remember how each one looked when it was selected. */
export function selectedReadiness(
  source: ReadinessSource,
): ReadinessSource & { selected: (repo: string, number: number) => string | undefined } {
  const last = new Map<string, string>();
  const key = (repo: string, number: number) => `${repo}#${number}`.toLowerCase();
  return {
    ...source,
    issue: async (repo, number) => {
      const issue = await source.issue(repo, number);
      last.set(key(repo, number), JSON.stringify({ ...issue, labels: issue?.labels?.toSorted() }));
      return issue;
    },
    selected: (repo, number) => last.get(key(repo, number)),
  };
}

/** The repositories that planning searched for work on this run's issues. */
function plannedRepositories(record: RunRecord): string[] {
  return historyRepositories(record.scope.repository, [
    ...record.issues.filter(({ status }) => status === "outstanding").map(({ key }) => ({
      repo: key.slice(0, key.lastIndexOf("#")),
    })),
    ...savedLinks(record).map((link) => ({ repo: link.repository })),
  ]);
}

/**
 * Judge an assigned issue again just before its worker starts, by the whole decision that chose it.
 * It is still a candidate of the run, open, unblocked, exactly as it was selected, and without other
 * work in any repository of the plan. The plan that approved it is unchanged, and the queue still lets
 * new work start. A corrected or rerouted issue also has its new label once and otherwise the metadata
 * that its intent saved, and the allowances still lead to the same route. The run's lock is held, so
 * nothing here saves or takes a lock. What it read decides the rest of the start too.
 */
export const issueTarget = (
  { selected, ...readiness }: ReturnType<typeof selectedReadiness>,
  { pickup, queue, discover, plan }: {
    pickup?: PickupSource & Partial<Pick<import("./routing.ts").DecidedRoute, "again">>;
    /** What the live review queue says about new work on the issue. */
    queue?: (
      record: RunRecord,
      issue: IssueRef,
    ) => ReturnType<typeof import("./queue_run.ts").judgeIssueStart>;
    /** What the scope of the run holds now, as far as it decides about the issue. */
    discover?: (
      scope: Parameters<DiscoveryProducer>[0],
      issue: IssueRef,
    ) => ReturnType<DiscoveryProducer>;
    /** The judgments of the plan that approved this start, as they were saved then. */
    plan?: () => string | undefined;
  } = {},
) =>
async (record: RunRecord, key: string): Promise<LaunchEvidence> => {
  const item = activeAssignment(record, key), handoffId = item?.handoffs.at(-1)?.id;
  const workerLabel = item && launchLabel(item.worker.tool, item.worker.model);
  if (!item || !workerLabel) {
    throw new DirectorRefusal("conflict", "The assigned issue cannot be checked again");
  }
  const { repository, number } = item, repositories = plannedRepositories(record);
  requireCandidate(record, key.toLowerCase());
  const approved = plan?.();
  if (approved !== undefined && approved !== JSON.stringify(record.planJudgments)) {
    throw new DirectorRefusal(
      "conflict",
      "The plan that approved this start changed; select it again",
    );
  }
  // Read first: the wrapped source remembers the issue again on its next read.
  const before = selected(repository, number);
  const again = selectedReadiness({
    ...readiness,
    existingWork: (repo, issue) => readiness.existingWork(repo, issue, repositories),
  });
  const stale = record.staleIntents?.find((intent) => intent.handoffId === handoffId);
  const routed = record.routingIntents?.find((intent) => intent.handoffId === handoffId);
  const intent = stale ?? routed;
  const [decisionResult, queueResult, issueResult, reportResult, liveResult] = await Promise
    .allSettled([
      checkReadiness(again, { repo: repository, number, workerLabel, fableChosen: false }),
      queue?.(record, { repo: repository, number }),
      intent && pickup?.readIssue(repository, number),
      routed && pickup?.again?.(record),
      discover && readDiscovery(record, (scope) => discover(scope, { repo: repository, number })),
    ]);
  const readings = queueResult.status === "fulfilled" ? queueResult.value?.readings : undefined;
  try {
    const decision = settled(decisionResult), queued = settled(queueResult);
    const issue = settled(issueResult), report = settled(reportResult), live = settled(liveResult);
    if (!decision.eligible) throw new DirectorRefusal("conflict", decision.reason);
    if (queued?.refusal) throw new DirectorRefusal("conflict", queued.refusal);
    if (live && !live.ready.has(key.toLowerCase())) throw notCandidate();
    const afterRaw = again.selected(repository, number);
    let same = before !== undefined && before === afterRaw;
    const discovered = live?.issues.get(key.toLowerCase());
    if (same && live) {
      const after = JSON.parse(afterRaw!) as { body?: string };
      same = !!discovered && discovered.state === "open" && !discovered.epic &&
        discovered.labels.toSorted().join("\n") === decision.labels.toSorted().join("\n") &&
        discovered.body === after.body;
    }
    if (same && intent) {
      const { digest, normalized, validateIssue } = await import("./routing.ts");
      if (issue) validateIssue(issue, repository, number);
      same = !!issue && issue.labels.filter((label) => label === intent.workerLabel).length === 1 &&
        issue.labels.toSorted().join("\n") === decision.labels.toSorted().join("\n") &&
        (!discovered || (
          discovered.title === issue.title &&
          discovered.body === issue.body &&
          discovered.state.toUpperCase() === issue.state.toUpperCase() &&
          discovered.labels.toSorted().join("\n") === issue.labels.toSorted().join("\n")
        )) &&
        await digest(normalized(issue, [
            ...issue.labels.filter((label) => label !== intent.workerLabel),
            stale?.oldLabel ?? "Opus",
          ])) === intent.metadataDigest;
    }
    if (!same) {
      throw new DirectorRefusal("conflict", "The issue changed after it was selected");
    }
    const receipt = record.staleAssessment as { key?: string; evidenceRef?: string } | undefined;
    if (stale && receipt?.key === key.toLowerCase() && receipt.evidenceRef !== stale.evidenceRef) {
      throw new DirectorRefusal("conflict", "The issue was triaged again after its correction");
    }
    return { ...(readings ? { readings } : {}), ...(routed ? sameRoute(routed, report) : {}) };
  } catch (error) {
    if (readings) throw new ObservedLaunchRefusal(error, readings);
    throw error;
  }

  /** Require that the allowances still lead to the saved route, and tell how long they do. */
  function sameRoute(saved: RoutingIntent, found: CapacityReport | undefined): LaunchEvidence {
    const route = found && chooseOpusRoute(found.evidence);
    if (
      route?.kind !== "worker" || route.model !== saved.workerLabel ||
      route.reviewer !== saved.reviewer
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The allowances no longer lead to this fallback worker and reviewer",
      );
    }
    return {
      validUntil: found!.validUntil,
      ...(found!.endUnknown
        ? { again: async () => sameRoute(saved, await pickup?.again?.(record)) }
        : {}),
    };
  }
};

/** Wait for every concurrent check before acting on any failure. */
function settled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

export function requireMatchingLabels(discovered: string[], live: string[]): void {
  const left = [...discovered].sort();
  const right = [...live].sort();
  if (left.length !== right.length || left.some((label, index) => label !== right[index])) {
    throw new DirectorRefusal(
      "conflict",
      "Issue labels changed after discovery; refresh before dispatch",
    );
  }
}

interface IssueLaunchChecks {
  beforeLaunch: (pending?: PendingReservationRef) => Promise<string | void>;
  withPass?: <T>(fn: () => Promise<T>) => Promise<T>;
  director?: DirectorOptions;
  reviewerCapacity?: (allowance: Allowance) => Promise<Capacity>;
}

/** Bind the same independent reviewer to planning, reservation and the final check. */
async function claimIssue(
  runId: string,
  request: HandoffRequest,
  options: IssueLaunchChecks,
  verifyWorker: () => Promise<void>,
) {
  const preflight = async (pending?: PendingReservationRef, reserved?: string) => {
    await verifyWorker();
    if (!options.beforeLaunch) {
      throw new DirectorRefusal("unreadable", "Planning and queue checks are required");
    }
    const reviewer = await options.beforeLaunch(pending) || request.issueReviewer;
    if (pending && reviewer !== reserved) {
      throw new DirectorRefusal("conflict", "The independent reviewer changed before launch");
    }
    const allowance = reviewer ? reviewerAllowanceFor(reviewer) : "codex";
    if (!allowance) throw new DirectorRefusal("conflict", "Unknown review allowance");
    // A Codex worker's own check already covers a Codex review.
    if (request.worker.tool !== "codex" || allowance !== "codex") {
      const report = options.reviewerCapacity
        ? { status: await options.reviewerCapacity(allowance), invalid: false }
        : await inspectOperatorCapacity(runId, allowance, options.director);
      if (
        report.invalid || report.status === "exhausted" ||
        (options.reviewerCapacity && report.status !== "available")
      ) {
        throw new DirectorRefusal("conflict", "Review capacity is unavailable or unknown");
      }
    }
    return reviewer;
  };
  const runPass = options.withPass ?? (<T>(fn: () => Promise<T>) => fn());
  const reviewer = await runPass(preflight);
  const claim = await claimAssignment(runId, {
    ...request,
    ...(reviewer ? { issueReviewer: reviewer } : {}),
  }, {
    ...options.director,
    requireCandidate: true,
  });
  try {
    await runPass(() =>
      preflight(
        { runId, key: claim.key, handoffId: claim.handoffId, worker: request.worker },
        reviewer,
      )
    );
  } catch (error) {
    await recordOutcome(runId, claim.key, claim.handoffId, { notStarted: true }, options.director);
    throw error;
  }
  return claim;
}

export interface ClaudeDispatchOptions extends IssueLaunchChecks {
  readiness: ReadinessSource;
  discover?: DiscoveryProducer;
  /** The recorded human choice is supplied by the coordinator, not by a worker. */
  fableChosen: boolean;
  capacity?: () => Promise<Capacity>;
  launch?: (turn: ClaudeTurn) => Promise<ClaudeOutcome>;
  ultracodeEvidence?: (
    key: string,
  ) => Promise<
    {
      selectedBy: "operator" | "automatic";
      independentChecks: boolean;
      helperPlacesAvailable: boolean;
    }
  >;
}

export async function verifyUltracode(
  key: string,
  source: ClaudeDispatchOptions["ultracodeEvidence"],
): Promise<void> {
  const evidence = await source?.(key);
  if (
    !evidence || !evidence.helperPlacesAvailable ||
    (evidence.selectedBy !== "operator" &&
      (evidence.selectedBy !== "automatic" || !evidence.independentChecks))
  ) {
    throw new DirectorRefusal(
      "unreadable",
      "Ultracode selection and available helper places need current evidence",
    );
  }
}

/** This entry point handles new work-issue assignments; fixes and reviews require their own checks. */
export async function dispatchClaude(
  runId: string,
  request: HandoffRequest,
  turn: ClaudeTurn,
  options: ClaudeDispatchOptions,
): Promise<{ key: string; handoffId: string; outcome: ClaudeOutcome }> {
  const label = launchLabel(request.worker.tool, request.worker.model);
  if (
    request.repository.split("/")[0].toLowerCase() !== "webjamapps" ||
    request.skill !== "work-issue" || request.worker.tool !== "claude-code" || !label ||
    request.worker.model !== turn.model || request.worker.effort !== turn.effort ||
    request.worker.ultracode !== turn.ultracode || turn.sessionRef !== undefined
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The requested worker, skill or settings do not match this new Claude assignment",
    );
  }
  const target = {
    repo: request.repository,
    number: request.number,
    workerLabel: label,
    fableChosen: options.fableChosen,
  };
  const preflight = async () => {
    if (turn.ultracode) {
      await verifyUltracode(`${request.repository}#${request.number}`, options.ultracodeEvidence);
    }
    const labels = await verifyRunCandidate(
      runId,
      request.repository,
      request.number,
      options.discover,
      options.director,
    );
    const decision = await checkReadiness(options.readiness, target);
    if (!decision.eligible) throw new DirectorRefusal("conflict", decision.reason);
    requireMatchingLabels(labels, decision.labels);
    const capacity = options.capacity
      ? await options.capacity()
      : await operatorCapacity(runId, "claude-code", options.director);
    if (options.capacity ? capacity !== "available" : !["none", "available"].includes(capacity)) {
      throw new DirectorRefusal("conflict", "The Claude Code limit report needs reconciliation");
    }
  };
  const claim = await claimIssue(runId, request, options, preflight);
  let outcome: ClaudeOutcome;
  try {
    const repoName = request.repository.split("/")[1];
    outcome = await (options.launch ?? runClaudeTurn)({
      ...turn,
      // The identifier lets the process listing match this worker before its session is known.
      prompt:
        `/work-issue ${repoName}#${request.number}\n\nDirector handoff: ${claim.handoffId}\n\n${turn.prompt}\n\n${REPORT_WORK}`,
    });
  } catch {
    // It may have started before the failure: retain ownership until checked.
    outcome = { evidence: {}, turn: "unknown" };
  }
  const evidence = {
    ...outcome.evidence,
    ...reportedTurn(outcome),
  };
  await recordOutcomeAndQuestion(
    runId,
    claim.key,
    claim.handoffId,
    evidence,
    undefined,
    claudeLimit(claim.key, request.worker.model, outcome, options.director),
    options.director,
  );
  return { key: claim.key, handoffId: claim.handoffId, outcome };
}

/**
 * Reserve a Codex worker and return its handoff, whose outcome stays intended until it is observed.
 * A Codex coordinator starts it with its own agent tool. For a Claude Code coordinator
 * `startCodexHandoff` runs the same handoff through the Codex CLI.
 */
export async function prepareCodexHandoff(
  runId: string,
  request: HandoffRequest,
  prompt: string,
  options: IssueLaunchChecks & {
    readiness: ReadinessSource;
    discover?: DiscoveryProducer;
    capacity?: () => Promise<Capacity>;
  },
): Promise<
  {
    key: string;
    handoffId: string;
    model: string;
    effort?: string;
    taskName: string;
    prompt: string;
  }
> {
  const label = launchLabel(request.worker.tool, request.worker.model);
  if (
    request.repository.split("/")[0].toLowerCase() !== "webjamapps" ||
    request.skill !== "work-issue" || request.worker.tool !== "codex" || !label ||
    request.worker.sessionRef !== undefined || request.worker.ultracode !== undefined ||
    !prompt.trim()
  ) {
    throw new DirectorRefusal("conflict", "The request is not a new Codex work-issue assignment");
  }
  const target = {
    repo: request.repository,
    number: request.number,
    workerLabel: label,
    fableChosen: false,
  };
  const preflight = async () => {
    const labels = await verifyRunCandidate(
      runId,
      request.repository,
      request.number,
      options.discover,
      options.director,
    );
    const decision = await checkReadiness(options.readiness, target);
    if (!decision.eligible) throw new DirectorRefusal("conflict", decision.reason);
    requireMatchingLabels(labels, decision.labels);
    if (options.capacity) {
      if (await options.capacity() !== "available") {
        throw new DirectorRefusal("conflict", "Codex capacity is unavailable or unknown");
      }
    } else {
      const codexReport = await inspectOperatorCapacity(runId, "codex", options.director);
      if (codexReport.status === "exhausted" || codexReport.invalid) {
        throw new DirectorRefusal("conflict", "Codex capacity is unavailable or unknown");
      }
    }
  };
  const claim = await claimIssue(runId, request, options, preflight);
  return {
    key: claim.key,
    handoffId: claim.handoffId,
    model: request.worker.model,
    effort: request.worker.effort,
    taskName: await nativeTaskName(
      claim.handoffId,
      request.repository,
      request.number,
      request.skill,
      request.worker.model,
      request.worker.effort,
    ),
    prompt: `Director handoff: ${claim.handoffId}\n$work-issue ${
      request.repository.split("/")[1]
    }#${request.number}\n\n${prompt}\n\n${REPORT_WORK}`,
  };
}

/** Match the native child path to the coordinator's own spawn call and its unique handoff. */
export function matchesNativeSpawn(
  parentRollout: string,
  childPath: string,
  taskName: string,
): boolean {
  if (!/^director_[0-9a-f]{32}$/.test(taskName) || !childPath.endsWith(`/${taskName}`)) {
    return false;
  }
  const events = parentRollout.split("\n").filter((line) => line.trim()).map((line) =>
    JSON.parse(line)
  );
  const calls = events.filter((entry) =>
    entry.type === "response_item" && entry.payload?.type === "function_call" &&
    entry.payload?.namespace === "collaboration" && entry.payload?.name === "spawn_agent"
  );
  const matching = calls.filter((entry) =>
    JSON.parse(entry.payload.arguments).task_name === taskName
  );
  if (matching.length !== 1) return false;
  const outputs = events.filter((event) =>
    event.type === "response_item" && event.payload?.type === "function_call_output" &&
    event.payload.call_id === matching[0].payload.call_id
  );
  if (outputs.length !== 1 || typeof outputs[0].payload.output !== "string") return false;
  return JSON.parse(outputs[0].payload.output).task_name === childPath;
}

function randomHexToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface ResumeClaudeOptions {
  director?: DirectorOptions;
  launch?: (turn: ClaudeTurn) => Promise<ClaudeOutcome>;
  isIdle?: (session: string) => Promise<boolean>;
  verifySession?: (session: string, model: string, effort: string) => Promise<boolean>;
  fingerprint?: (path: string) => Promise<string>;
  verifyWorktree?: typeof verifyAgyWorktree;
  ultracodeEvidence?: ClaudeDispatchOptions["ultracodeEvidence"];
  capacity?: () => Promise<Capacity>;
  repairTarget?: VerifiedRepairTarget;
  repair?: RepairResumeDependencies;
  receipt?: { prepare: typeof prepareExternalReceipt; verify: typeof verifyExternalReceipt };
  requireReceipt?: boolean;
  worktreeExists?: (path: string) => Promise<boolean>;
}

/** Resume the saved Claude session only after recording intent and checking for a live process. */
export async function resumeClaude(
  runId: string,
  key: string,
  prompt: string,
  options: ResumeClaudeOptions = {},
): Promise<ClaudeOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
  const { readRun } = await import("./store.ts");
  const heldRun = await readRun(runId, options.director);
  const heldWorker = "record" in heldRun
    ? activeAssignment(heldRun.record, key)?.worker
    : undefined;
  if (
    heldWorker?.tool === "claude-code" &&
    !supportedNewLaunch(heldWorker.tool, heldWorker.model)
  ) {
    throw new DirectorRefusal("conflict", "The saved Claude model is unavailable for continuation");
  }
  const repair = options.repairTarget
    ? undefined
    : await repairResumeEvidence(runId, key, options.director, options.repair);
  const claimed = await claimContinuation(
    runId,
    key,
    options.director,
    options.repairTarget,
    repair ? repairRecheck(runId, key, repair, options.director, options.repair) : undefined,
  );
  return await deliverClaudeContinuation(
    runId,
    key,
    claimed.continuationId,
    claimed.record,
    prompt,
    repair,
    options,
  );
}

/** Deliver an already-reserved Claude issue continuation (used by atomic guarded recovery retry). */
export async function deliverReservedClaudeContinuation(
  runId: string,
  key: string,
  continuationId: string,
  record: import("./record.ts").RunRecord,
  prompt: string,
  options: ResumeClaudeOptions = {},
): Promise<ClaudeOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
  return await deliverClaudeContinuation(
    runId,
    key,
    continuationId,
    record,
    prompt,
    undefined,
    options,
  );
}

async function deliverClaudeContinuation(
  runId: string,
  key: string,
  continuationId: string,
  record: import("./record.ts").RunRecord,
  prompt: string,
  repair: RepairResume | undefined,
  options: ResumeClaudeOptions,
): Promise<ClaudeOutcome> {
  const assignment = activeAssignment(record, key);
  const worker = assignment?.worker;
  let turn: ClaudeTurn;
  let before: string;
  let receipt: ExternalReceipt | undefined;
  const askObstacle = assignment?.continuation?.askObstacle === true;
  try {
    if (
      !assignment || worker?.tool !== "claude-code" || !worker.sessionRef || !worker.effort ||
      !supportedNewLaunch(worker.tool, worker.model) ||
      typeof worker.ultracode !== "boolean" || !assignment.worktree ||
      assignment.continuation?.id !== continuationId
    ) {
      throw new DirectorRefusal(
        "unreadable",
        "A verified Claude session and saved worktree are required",
      );
    }
    const capacity = options.capacity
      ? await options.capacity()
      : await operatorCapacity(runId, "claude-code", options.director);
    if (options.capacity ? capacity !== "available" : !["none", "available"].includes(capacity)) {
      throw new DirectorRefusal("conflict", "The Claude Code limit report needs reconciliation");
    }
    if (
      !(await (options.worktreeExists ??
        (async (path: string) => (await Deno.stat(path)).isDirectory))(assignment.worktree))
    ) {
      throw new Error("Saved worktree is unavailable");
    }
    if (
      assignment.skill === "work-issue" &&
      !await (options.verifyWorktree ?? verifyAgyWorktree)(
        assignment.worktree,
        assignment.repository,
        assignment.number,
      )
    ) {
      throw new DirectorRefusal("unreadable", "The saved issue worktree cannot be verified");
    }
    if (
      assignment.skill === "fix-pr" &&
      !await (options.verifyWorktree
        ? options.verifyWorktree(assignment.worktree, assignment.repository, assignment.number)
        : verifyRepairWorktree(
          assignment.worktree,
          assignment.repository,
          assignment.prAction?.worktree,
        ))
    ) {
      throw new DirectorRefusal("unreadable", "The saved repair worktree cannot be verified");
    }
    if (worker.ultracode) await verifyUltracode(key, options.ultracodeEvidence);
    const verify = options.verifySession ??
      ((session: string, model: string, effort: string) =>
        verifyClaudeSettings(
          session,
          model,
          effort,
          options.director?.env?.("HOME") ?? Deno.env.get("HOME"),
        ));
    if (!await verify(worker.sessionRef, worker.model, worker.effort)) {
      throw new DirectorRefusal(
        "unreadable",
        "The saved Claude session record does not verify its model",
      );
    }
    if (!await (options.isIdle ?? claudeSessionIdle)(worker.sessionRef)) {
      throw new DirectorRefusal("conflict", "The saved Claude session is still running");
    }
    before = await (options.fingerprint ?? worktreeFingerprint)(assignment.worktree);
    const expectedDigest =
      (options.repairTarget ? assignment.prAction?.worktreeDigest : undefined) ??
        assignment.worktreeDigest ??
        (assignment.skill === "fix-pr" ? assignment.prAction?.worktreeDigest : undefined);
    if (!expectedDigest || before !== expectedDigest) {
      throw new DirectorRefusal("conflict", "The saved worktree changed before continuation");
    }
    if (options.repairTarget) {
      await verifyReservedRepairCheckout(options.repairTarget, expectedDigest, options.fingerprint);
    }
    turn = {
      cwd: assignment.worktree,
      prompt: await continuationInstructions(
        assignment,
        continuationId,
        prompt,
        options.repairTarget,
        repair,
      ),
      model: worker.model,
      effort: worker.effort,
      ultracode: worker.ultracode,
      sessionRef: worker.sessionRef,
    };
    const env = options.director?.env ?? ((name: string) => Deno.env.get(name));
    const needIssueReceipt = !repair && assignment.skill === "work-issue" &&
      (!options.launch || options.receipt !== undefined || options.requireReceipt === true);
    if (repair) {
      await recheckContinuedRepair(
        runId,
        key,
        continuationId,
        before,
        repair,
        options.director,
        options.repair,
      );
      receipt = await (options.receipt?.prepare ?? prepareExternalReceipt)(
        "claude-code",
        worker.sessionRef,
        turn.prompt,
        env,
        currentInterruption(assignment),
      );
      const refsDigest = await invocationDigest(
        JSON.stringify({ pr: repair.target.pr, tip: repair.target.tip }),
      );
      await recordExternalContinuation(
        runId,
        key,
        continuationId,
        receipt,
        before,
        refsDigest,
        options.director,
      );
    } else if (needIssueReceipt) {
      receipt = await (options.receipt?.prepare ?? prepareExternalReceipt)(
        "claude-code",
        worker.sessionRef,
        turn.prompt,
        env,
        currentInterruption(assignment),
      );
      await recordExternalContinuation(
        runId,
        key,
        continuationId,
        receipt,
        before,
        undefined,
        options.director,
      );
    }
    if (assignment.skill === "work-issue" || repair) {
      await recordContinuationLaunch(
        runId,
        key,
        continuationId,
        {
          tool: "claude-code",
          state: "delivering",
          promptDigest: await invocationDigest(turn.prompt),
          worktree: assignment.worktree,
          worktreeDigest: before,
        },
        options.director,
      );
    }
  } catch (error) {
    await recordContinuation(
      runId,
      key,
      continuationId,
      { notStarted: true },
      true,
      undefined,
      undefined,
      undefined,
      options.director,
    );
    throw error;
  }
  let outcome: ClaudeOutcome;
  try {
    outcome = await (options.launch ?? runClaudeTurn)(turn);
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  let evidence = {
    ...outcome.evidence,
    ...reportedTurn(outcome),
  };
  let observableChange: boolean | undefined;
  let after: string | undefined;
  try {
    after = await (options.fingerprint ?? worktreeFingerprint)(turn.cwd);
    observableChange = before !== after;
  } catch { /* progress remains unknown */ }
  if (receipt && outcome.quota) {
    // Verify the saved terminal event and checkout together before accepting this delivery.
    outcome = { ...outcome, turn: "unknown" };
  } else if (repair || (receipt && outcome.turn === "finished")) {
    try {
      const env = options.director?.env ?? ((name: string) => Deno.env.get(name));
      if (
        !receipt || !after || !/^[0-9a-f]{64}$/i.test(after) ||
        !await (options.receipt?.verify ?? verifyExternalReceipt)(
          "claude-code",
          receipt,
          turn.prompt,
        ) ||
        (await (options.receipt?.prepare ?? prepareExternalReceipt)(
            "claude-code",
            turn.sessionRef!,
            turn.prompt,
            env,
          )).transcriptPath !== receipt.transcriptPath ||
        !await (options.verifySession ?? ((session, model, effort) =>
          verifyClaudeSettings(
            session,
            model,
            effort,
            options.director?.env?.("HOME") ?? Deno.env.get("HOME"),
          )))(turn.sessionRef!, turn.model, turn.effort) ||
        !await (options.isIdle ?? claudeSessionIdle)(turn.sessionRef!)
      ) throw new Error("The continued Claude session is unverified");
      if (repair) {
        await recheckContinuedRepair(
          runId,
          key,
          continuationId,
          after,
          repair,
          options.director,
          options.repair,
        );
      }
    } catch {
      // The stream already named the mode. Only the delivery is unverified.
      const { observedPermissionMode } = outcome.evidence;
      evidence = observedPermissionMode ? { observedPermissionMode } : {};
      outcome = { evidence, turn: "unknown" };
      observableChange = undefined;
      after = undefined;
    }
  }
  await recordContinuation(
    runId,
    key,
    continuationId,
    evidence,
    outcome.turn !== "unknown",
    observableChange,
    undefined,
    claudeLimit(key, turn.model, outcome, options.director),
    options.director,
    after ? { path: turn.cwd, digest: after } : undefined,
  );
  return {
    ...outcome,
    ...(askObstacle ? { followUp: "ask-obstacle" as const } : {}),
    ...(observableChange === undefined ? { progressUnavailable: true } : {}),
  };
}

/** Verify a native Codex agent's own rollout before recording the launch as dispatched. */
export async function observeCodexHandoff(
  runId: string,
  key: string,
  handoffId: string,
  sessionId: string,
  options: DirectorOptions = {},
): Promise<void> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)) {
    throw new DirectorRefusal("unreadable", "The native worker session id is invalid");
  }
  const { verifyCoordinator } = await import("./identity.ts");
  const { readRun } = await import("./store.ts");
  const { readCodexIdentity, readCodexSession } = await import("../shared/codex_running_model.ts");
  const { observeCodexExecHandoff } = await import("./codex_worker.ts");
  const coordinator = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (!("record" in saved) || !sameCoordinator(saved.record.coordinator, coordinator)) {
    throw new DirectorRefusal("unreadable", "The owned run cannot be read");
  }
  if (
    coordinator.tool === "claude-code" ||
    await startedByCodexExec(sessionId, options.env).catch(() => false)
  ) return await observeCodexExecHandoff(runId, key, handoffId, sessionId, options);
  const assignment = activeAssignment(saved.record, key);
  if (
    !assignment || assignment.worker.tool !== "codex" ||
    assignment.handoffs.at(-1)?.id !== handoffId ||
    !["intended", "uncertain", "dispatched"].includes(assignment.status) ||
    (assignment.status === "dispatched" && assignment.worker.sessionRef !== sessionId)
  ) {
    throw new DirectorRefusal("conflict", "The intended Codex handoff is not active");
  }
  const parentEnv = options.env ?? ((name: string) => Deno.env.get(name));
  const workerOptions = {
    ...options,
    env: (name: string) => name === "CODEX_THREAD_ID" ? sessionId : parentEnv(name),
  };
  let reportedModel: string;
  let observedEffort = "unknown";
  let turnStatus: "finished" | "failed" | "unknown" = "unknown";
  let boundToHandoff = false;
  try {
    const identity = await readCodexIdentity(workerOptions);
    const source = identity.sessionMeta.source as {
      subagent?: { thread_spawn?: { parent_thread_id?: unknown; agent_path?: unknown } };
    } | undefined;
    if (source?.subagent?.thread_spawn?.parent_thread_id !== coordinator.sessionId) {
      throw new Error("worker parent does not match");
    }
    const agentPath = source.subagent.thread_spawn.agent_path;
    const parentSession = await readCodexSession(options);
    const targetNumber = assignment.skill === "fix-pr"
      ? assignment.pullRequest?.number
      : assignment.number;
    if (!targetNumber) throw new Error("The repair target is missing");
    const taskName = await nativeTaskName(
      handoffId,
      assignment.repository,
      targetNumber,
      assignment.skill,
      assignment.worker.model,
      assignment.worker.effort,
      assignment.prAction?.promptDigest,
    );
    if (
      typeof agentPath !== "string" ||
      !matchesNativeSpawn(parentSession.text, agentPath, taskName)
    ) {
      throw new Error("native spawn does not match the handoff and target");
    }
    boundToHandoff = true;
    const session = await readCodexSession(workerOptions);
    turnStatus = codexTurnStatus(session.text);
    const turns = session.text.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((
      line,
    ) => line.type === "turn_context");
    const effort = turns.at(-1)?.payload?.effort;
    if (typeof effort === "string") observedEffort = effort;
    if (assignment.worker.effort && effort !== assignment.worker.effort) {
      throw new Error("worker effort cannot be verified");
    }
    reportedModel = identity.model;
  } catch (error) {
    if (error instanceof DirectorRefusal) throw error;
    if (assignment.status === "dispatched") {
      throw new DirectorRefusal(
        "unreadable",
        "The native worker identity or effort could not be verified",
      );
    }
    const transfer = saved.record.transferIntents?.find((item) =>
      item.nextHandoffId === handoffId && item.status === "launching"
    );
    if (transfer) {
      await recordTransferOutcome(
        runId,
        transfer.id,
        key,
        handoffId,
        boundToHandoff
          ? { sessionRef: sessionId, observedEffort, observedUltracode: "unknown" }
          : {},
        undefined,
        options,
      );
    } else {await recordOutcome(
        runId,
        key,
        handoffId,
        boundToHandoff
          ? { sessionRef: sessionId, observedEffort, observedUltracode: "unknown" }
          : {},
        options,
      );}
    throw new DirectorRefusal(
      "unreadable",
      "The native worker identity or effort could not be verified",
    );
  }
  if (assignment.status === "dispatched") {
    if (turnStatus === "unknown") {
      throw new DirectorRefusal("unreadable", "The native worker turn is not terminal");
    }
    await recordCodexTerminal(runId, key, handoffId, sessionId, turnStatus, options);
    return;
  }
  const terminal = turnStatus === "unknown" ? {} : { turnStatus };
  const transfer = saved.record.transferIntents?.find((item) =>
    item.nextHandoffId === handoffId && item.status === "launching"
  );
  if (transfer) {
    await recordTransferOutcome(
      runId,
      transfer.id,
      key,
      handoffId,
      {
        reportedModel,
        sessionRef: sessionId,
        observedEffort,
        observedUltracode: "unknown",
        ...terminal,
      },
      undefined,
      options,
    );
  } else {await recordOutcome(
      runId,
      key,
      handoffId,
      {
        reportedModel,
        sessionRef: sessionId,
        observedEffort,
        observedUltracode: "unknown",
        ...terminal,
      },
      options,
    );}
}

/** Start an Antigravity work-issue turn through the existing scrubbed wrapper. */
export async function dispatchAgy(
  runId: string,
  request: HandoffRequest,
  options: IssueLaunchChecks & {
    readiness: ReadinessSource;
    discover?: DiscoveryProducer;
    agyClaudeUsage?: () => Promise<{ status: Capacity; resetAt?: string }>;
    capacity?: (allowance: "agy-gemini" | "agy-claude-gpt") => Promise<Capacity>;
    fingerprint?: (path: string) => Promise<string>;
    launch?: (
      repo: string,
      number: number,
      model: string,
      home: string,
      onStart?: (event: { sessionRef: string; model: string; cwd: string }) => Promise<void>,
    ) => Promise<import("./agy.ts").AgyOutcome>;
    verifyWorktree?: (path: string, repo: string, number: number) => Promise<boolean>;
  },
): Promise<{ key: string; handoffId: string; outcome: import("./agy.ts").AgyOutcome }> {
  const { AGY_MODEL_FAMILIES, ALLOWED_SESSION_SLUGS } = await import(
    "../../hooks/lib/check_agy_model.ts"
  );
  const family = AGY_MODEL_FAMILIES.find((item) =>
    request.worker.model === `${item.slugStem}-high`
  );
  if (
    request.repository.split("/")[0].toLowerCase() !== "webjamapps" ||
    request.skill !== "work-issue" ||
    request.worker.tool !== "agy" || !family ||
    !supportedNewLaunch(request.worker.tool, request.worker.model) ||
    request.worker.effort !== "high" ||
    !ALLOWED_SESSION_SLUGS.includes(request.worker.model) || request.worker.sessionRef !== undefined
  ) {
    throw new DirectorRefusal(
      "conflict",
      "Antigravity assignment uses an unsupported model, effort or skill",
    );
  }
  const target = {
    repo: request.repository,
    number: request.number,
    workerLabel: family.label,
    fableChosen: false,
  };
  const preflight = async () => {
    const labels = await verifyRunCandidate(
      runId,
      request.repository,
      request.number,
      options.discover,
      options.director,
    );
    const decision = await checkReadiness(options.readiness, target);
    if (!decision.eligible) throw new DirectorRefusal("conflict", decision.reason);
    requireMatchingLabels(labels, decision.labels);
    const allowance = family.label === "Sonnet" ? "agy-claude-gpt" : "agy-gemini";
    if (options.capacity) {
      if (await options.capacity(allowance) !== "available") {
        throw new DirectorRefusal("conflict", "The agy limit report needs reconciliation");
      }
    } else {
      const report = await inspectOperatorCapacity(runId, allowance, options.director);
      if (report.status === "exhausted" || report.invalid) {
        throw new DirectorRefusal("conflict", "The agy limit report needs reconciliation");
      }
      if (family.label === "Sonnet") {
        const usage = await (options.agyClaudeUsage ?? (() =>
          readAgyClaudeUsage(options.director?.now?.(), options.director?.env)))();
        if (usage.status !== "available") {
          throw new DirectorRefusal(
            "unreadable",
            "The agy Claude allowance is unavailable or unknown",
          );
        }
      } else if (report.expired) {
        const usage = await readAgyGeminiCapacity(
          options.director?.now?.(),
          options.director?.env,
        );
        if (usage.status !== "available") {
          throw new DirectorRefusal(
            "unreadable",
            "The agy Gemini allowance is unavailable or unknown",
          );
        }
      }
    }
  };
  const claim = await claimIssue(runId, request, options, preflight);
  let outcome: import("./agy.ts").AgyOutcome;
  try {
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    if (!home) throw new Error("HOME is unset");
    const launch = options.launch ?? (await import("./agy.ts")).runAgyTurn;
    const onStart = async (started: { sessionRef: string; model: string; cwd: string }) => {
      const display = `${family.displayStem} (High)`;
      if (![request.worker.model, display].includes(started.model)) {
        throw new Error("The agy worker start did not match its handoff model");
      }
      await recordAgyWorkerStart(
        runId,
        claim.key,
        claim.handoffId,
        started.sessionRef,
        request.worker.model,
        started.cwd,
        options.director,
      );
    };
    outcome = await launch(
      request.repository.split("/")[1],
      request.number,
      request.worker.model,
      home,
      onStart,
    );
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  const model = outcome.evidence.reportedModel;
  const display = `${family.displayStem} (High)`;
  const evidence = {
    ...outcome.evidence,
    ...(model === display ? { reportedModel: request.worker.model } : {}),
    ...reportedTurn(outcome),
  };
  const recorded = await recordOutcomeAndQuestion(
    runId,
    claim.key,
    claim.handoffId,
    evidence,
    undefined,
    undefined,
    options.director,
  );
  if (
    outcome.worktree && activeAssignment(recorded, claim.key)?.status === "dispatched" &&
    await (options.verifyWorktree ?? verifyAgyWorktree)(
      outcome.worktree,
      request.repository,
      request.number,
    )
  ) {
    const { recordAssignmentProgress } = await import("./run.ts");
    const digest = await (options.fingerprint ?? worktreeFingerprint)(outcome.worktree)
      .catch(() => undefined);
    await recordAssignmentProgress(runId, claim.key, claim.handoffId, {
      worktree: outcome.worktree,
      ...(digest ? { worktreeDigest: digest } : {}),
    }, options.director);
  }
  return { key: claim.key, handoffId: claim.handoffId, outcome };
}

/** The folder, branch and origin of a checkout as one value, which changes with any of them. */
export async function checkoutIdentity(path: string): Promise<string> {
  const git = async (...args: string[]) => {
    const { success, stdout } = await new Deno.Command("git", {
      args,
      cwd: path,
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!success) throw new DirectorRefusal("unreadable", "The saved worktree cannot be read");
    return new TextDecoder().decode(stdout);
  };
  return JSON.stringify([
    await Deno.realPath(path),
    await git("rev-parse", "--show-toplevel"),
    await git("symbolic-ref", "HEAD"),
    await git("remote", "get-url", "--all", "origin"),
    await git("remote", "get-url", "--push", "--all", "origin"),
  ]);
}

export async function verifyRepairWorktree(
  path: string,
  repo: string,
  expectedWorktree?: string,
): Promise<boolean> {
  try {
    const actual = await Deno.realPath(path);
    if (expectedWorktree && actual !== await Deno.realPath(expectedWorktree)) return false;
    const git = async (args: string[]) => {
      const result = await new Deno.Command("git", {
        args,
        cwd: actual,
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!result.success) throw new Error("git read failed");
      return new TextDecoder().decode(result.stdout).trim();
    };
    const root = await git(["rev-parse", "--show-toplevel"]);
    if (await Deno.realPath(root) !== actual) return false;
    const branch = await git(["symbolic-ref", "--quiet", "HEAD"]);
    if (
      !branch.startsWith("refs/heads/") || branch === "refs/heads/dev" ||
      branch === "refs/heads/main"
    ) return false;
    const url = await git(["remote", "get-url", "--push", "--all", "origin"]);
    return githubOriginMatches(url, repo);
  } catch {
    return false;
  }
}

export async function verifyAgyWorktree(
  path: string,
  repo: string,
  number: number,
): Promise<boolean> {
  try {
    const actual = await Deno.realPath(path);
    if (!actual.startsWith("/tmp/agy-worktrees/")) return false;
    const git = async (args: string[]) => {
      const result = await new Deno.Command("git", {
        args,
        cwd: actual,
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!result.success) throw new Error("git read failed");
      return new TextDecoder().decode(result.stdout).trim();
    };
    const root = await git(["rev-parse", "--show-toplevel"]);
    if (await Deno.realPath(root) !== actual) return false;
    if (!(await git(["branch", "--show-current"])).startsWith(`agy/${number}-`)) return false;
    const url = (await git(["remote", "get-url", "origin"])).toLowerCase();
    return [
      `https://github.com/${repo}`,
      `https://github.com/${repo}.git`,
      `git@github.com:${repo}`,
      `git@github.com:${repo}.git`,
    ].some((value) => value.toLowerCase() === url);
  } catch {
    return false;
  }
}

/** Process absence is only a veto check; the saved finished turn and provider record are also required. */
export async function verifyStoppedWorker(
  assignment: Assignment,
  options: DirectorOptions = {},
  allowReleased = false,
): Promise<boolean> {
  if (
    (assignment.status !== "dispatched" && !(allowReleased && assignment.status === "released")) ||
    !assignment.worker.sessionRef || !assignment.worker.effort ||
    (assignment.continuation && assignment.continuation.outcome?.status !== "observed")
  ) return false;
  const turn = assignment.continuation
    ? assignment.continuation.outcome?.turnStatus
    : assignment.handoffs.at(-1)?.outcome?.turnStatus;
  if (turn !== "finished" && turn !== "blocked" && turn !== "failed") return false;
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  try {
    if (assignment.worker.tool === "claude-code") {
      return await unchangedInterruption(assignment, env) && await verifyClaudeSettings(
        assignment.worker.sessionRef,
        assignment.worker.model,
        assignment.worker.effort,
        env("HOME"),
      ) &&
        await claudeSessionIdle(assignment.worker.sessionRef);
    }
    if (assignment.worker.tool === "agy") {
      const worktree = assignment.worktree ?? assignment.prAction?.worktree;
      return await (await import("./agy.ts")).verifyAgySession(
        assignment.worker.sessionRef,
        assignment.worker.model,
        env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
        worktree,
      ) && await agyWorkerIdle(assignment.worker.sessionRef, worktree, options);
    }
    if (assignment.worker.tool === "codex" && allowReleased && assignment.status === "released") {
      const handoff = assignment.handoffs.at(-1), outcome = handoff?.outcome;
      if (
        assignment.skill !== "fix-pr" || assignment.continuation || !assignment.worktree ||
        !assignment.worktreeDigest || outcome?.status !== "dispatched" ||
        outcome.sessionRef !== assignment.worker.sessionRef ||
        outcome.reportedModel !== assignment.worker.model ||
        !assignment.worktreeObservedTurn ||
        assignment.worktreeObservedTurn !== verifiedWorktreeTurn(assignment)
      ) return false;
      const { localRecoverySource } = await import("./recovery_source.ts");
      const observed = await localRecoverySource(options)(assignment);
      if (observed.worker !== "stopped" || observed.worktree !== "unchanged") return false;
      const { readCodexSession } = await import("../shared/codex_running_model.ts");
      const session = await readCodexSession({
        ...options,
        env: (name) => name === "CODEX_THREAD_ID" ? assignment.worker.sessionRef : env(name),
      });
      const events = session.text.split("\n").filter((line) => line.trim()).map((line) =>
        JSON.parse(line)
      );
      const starts = events.filter((entry) =>
        entry.type === "event_msg" && entry.payload?.type === "task_started"
      );
      return session.threadId === assignment.worker.sessionRef && starts.length === 1 &&
        codexTurnStatus(session.text) === outcome.turnStatus;
    }
    // A native Codex child is reconciled through its own parent.
    return await codexExecStopped(assignment, env);
  } catch {
    return false;
  }
}

export interface ResumeAgyOptions {
  director?: DirectorOptions;
  agyClaudeUsage?: () => Promise<{ status: Capacity; resetAt?: string }>;
  capacity?: (allowance: "agy-gemini" | "agy-claude-gpt") => Promise<Capacity>;
  isIdle?: () => Promise<boolean>;
  verifySession?: (session: string, model: string) => Promise<boolean>;
  verifyWorktree?: (path: string, repo: string, number: number) => Promise<boolean>;
  fingerprint?: (path: string) => Promise<string>;
  repairTarget?: VerifiedRepairTarget;
  repair?: RepairResumeDependencies;
  receipt?: { prepare: typeof prepareExternalReceipt; verify: typeof verifyExternalReceipt };
  requireReceipt?: boolean;
  readSelfProcess?: () => Promise<{ pid: number; startTime: string }>;
  realPath?: typeof Deno.realPath;
  launch?: (
    input: Parameters<typeof import("./agy.ts").runAgyContinuation>[0],
  ) => Promise<import("./agy.ts").AgyOutcome>;
}

/** Resume one verified Antigravity conversation without changing its saved worktree. */
export async function resumeAgy(
  runId: string,
  key: string,
  prompt: string,
  options: ResumeAgyOptions = {},
): Promise<import("./agy.ts").AgyOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
  const { readRun } = await import("./store.ts");
  const heldRun = await readRun(runId, options.director);
  const heldWorker = "record" in heldRun
    ? activeAssignment(heldRun.record, key)?.worker
    : undefined;
  if (heldWorker?.tool === "agy" && !supportedNewLaunch("agy", heldWorker.model)) {
    throw new DirectorRefusal("conflict", "The saved agy model is unavailable for continuation");
  }
  const repair = options.repairTarget
    ? undefined
    : await repairResumeEvidence(runId, key, options.director, options.repair);
  const claim = await claimContinuation(
    runId,
    key,
    options.director,
    options.repairTarget,
    repair ? repairRecheck(runId, key, repair, options.director, options.repair) : undefined,
  );
  return await deliverAgyContinuation(
    runId,
    key,
    claim.continuationId,
    claim.record,
    prompt,
    repair,
    options,
  );
}

/** Deliver an already-reserved Antigravity issue continuation (used by atomic guarded recovery retry). */
export async function deliverReservedAgyContinuation(
  runId: string,
  key: string,
  continuationId: string,
  record: import("./record.ts").RunRecord,
  prompt: string,
  options: ResumeAgyOptions = {},
): Promise<import("./agy.ts").AgyOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
  return await deliverAgyContinuation(
    runId,
    key,
    continuationId,
    record,
    prompt,
    undefined,
    options,
  );
}

async function deliverAgyContinuation(
  runId: string,
  key: string,
  continuationId: string,
  record: import("./record.ts").RunRecord,
  prompt: string,
  repair: RepairResume | undefined,
  options: ResumeAgyOptions,
): Promise<import("./agy.ts").AgyOutcome> {
  const assignment = activeAssignment(record, key);
  const worker = assignment?.worker;
  let input: Parameters<typeof import("./agy.ts").runAgyContinuation>[0];
  let before: string;
  let receipt: ExternalReceipt | undefined;
  const askObstacle = assignment?.continuation?.askObstacle === true;
  try {
    if (
      !assignment || worker?.tool !== "agy" || !worker.sessionRef || worker.effort !== "high" ||
      !assignment.worktree || assignment.continuation?.id !== continuationId
    ) {
      throw new DirectorRefusal(
        "unreadable",
        "A verified Antigravity conversation and saved worktree are required",
      );
    }
    const allowance = launchLabel("agy", worker.model) === "Sonnet"
      ? "agy-claude-gpt"
      : "agy-gemini";
    if (options.capacity) {
      if (await options.capacity(allowance) !== "available") {
        throw new DirectorRefusal("conflict", "The agy limit report needs reconciliation");
      }
    } else {
      const report = await inspectOperatorCapacity(runId, allowance, options.director);
      if (report.status === "exhausted" || report.invalid) {
        throw new DirectorRefusal("conflict", "The agy limit report needs reconciliation");
      }
      if (allowance === "agy-claude-gpt") {
        const usage = await (options.agyClaudeUsage ?? (() =>
          readAgyClaudeUsage(options.director?.now?.(), options.director?.env)))();
        if (usage.status !== "available") {
          throw new DirectorRefusal(
            "unreadable",
            "The agy Claude allowance is unavailable or unknown",
          );
        }
      } else if (report.expired) {
        const usage = await readAgyGeminiCapacity(
          options.director?.now?.(),
          options.director?.env,
        );
        if (usage.status !== "available") {
          throw new DirectorRefusal(
            "unreadable",
            "The agy Gemini allowance is unavailable or unknown",
          );
        }
      }
    }
    if (
      assignment.skill === "fix-pr"
        ? !await (options.verifyWorktree
          ? options.verifyWorktree(assignment.worktree, assignment.repository, assignment.number)
          : verifyRepairWorktree(
            assignment.worktree,
            assignment.repository,
            assignment.prAction?.worktree,
          ))
        : !await (options.verifyWorktree ?? verifyAgyWorktree)(
          assignment.worktree,
          assignment.repository,
          assignment.number,
        )
    ) {
      throw new DirectorRefusal("unreadable", "The saved Antigravity worktree cannot be verified");
    }
    const env = options.director?.env ?? ((name: string) => Deno.env.get(name));
    const verify = options.verifySession ??
      (async (session: string, model: string) =>
        await (await import("./agy.ts")).verifyAgySession(
          session,
          model,
          env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
          assignment.worktree,
        ));
    if (!await verify(worker.sessionRef, worker.model)) {
      throw new DirectorRefusal(
        "unreadable",
        "Antigravity conversation evidence cannot be verified",
      );
    }
    if (
      !await (options.isIdle ??
        (() => agyWorkerIdle(worker.sessionRef!, assignment.worktree, options.director)))()
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The saved Antigravity conversation is still running",
      );
    }
    before = await (options.fingerprint ?? worktreeFingerprint)(assignment.worktree);
    const expectedDigest =
      (options.repairTarget ? assignment.prAction?.worktreeDigest : undefined) ??
        assignment.worktreeDigest ??
        (assignment.skill === "fix-pr" ? assignment.prAction?.worktreeDigest : undefined);
    if (!expectedDigest || before !== expectedDigest) {
      throw new DirectorRefusal("conflict", "The saved worktree changed before continuation");
    }
    if (options.repairTarget) {
      await verifyReservedRepairCheckout(options.repairTarget, expectedDigest, options.fingerprint);
    }
    const home = env("HOME");
    if (!home) throw new Error("HOME is unset");
    const composedPrompt = await continuationInstructions(
      assignment,
      continuationId,
      prompt,
      options.repairTarget,
      repair,
    );
    const needIssueReceipt = !repair && assignment.skill === "work-issue" &&
      (!options.launch || options.receipt !== undefined || options.requireReceipt === true);
    if (repair) {
      await recheckContinuedRepair(
        runId,
        key,
        continuationId,
        before,
        repair,
        options.director,
        options.repair,
      );
      receipt = await (options.receipt?.prepare ?? prepareExternalReceipt)(
        "agy",
        worker.sessionRef,
        composedPrompt,
        env,
      );
      const refsDigest = await invocationDigest(
        JSON.stringify({ pr: repair.target.pr, tip: repair.target.tip }),
      );
      await recordExternalContinuation(
        runId,
        key,
        continuationId,
        receipt,
        before,
        refsDigest,
        options.director,
      );
    } else if (needIssueReceipt) {
      receipt = await (options.receipt?.prepare ?? prepareExternalReceipt)(
        "agy",
        worker.sessionRef,
        composedPrompt,
        env,
      );
      await recordExternalContinuation(
        runId,
        key,
        continuationId,
        receipt,
        before,
        undefined,
        options.director,
      );
    }
    const launchToken = randomHexToken();
    const selfProc = await (options.readSelfProcess ?? readSelfProcessIdentity)();
    await recordContinuationLaunch(
      runId,
      key,
      continuationId,
      {
        tool: "agy",
        state: "reserved",
        launcherPid: selfProc.pid,
        launcherStartTime: selfProc.startTime,
        tokenDigest: await invocationDigest(launchToken),
        promptDigest: await invocationDigest(composedPrompt),
        worktree: assignment.worktree,
        worktreeDigest: before,
      },
      options.director,
    );
    input = {
      home,
      runId,
      key,
      continuationId,
      session: worker.sessionRef,
      model: worker.model,
      cwd: assignment.worktree,
      prompt: composedPrompt,
      launchToken,
    };
  } catch (error) {
    await recordContinuation(
      runId,
      key,
      continuationId,
      { notStarted: true },
      true,
      undefined,
      undefined,
      undefined,
      options.director,
    );
    throw error;
  }
  let outcome: import("./agy.ts").AgyOutcome;
  try {
    outcome = await (options.launch ?? (await import("./agy.ts")).runAgyContinuation)(input);
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  // The wrapper persists "delivering" before entering agy. Its verified parent
  // can close a still-reserved attempt after the child exits unsuccessfully.
  if (
    !options.launch && input.launchToken && outcome.evidence.exitCode !== undefined &&
    outcome.evidence.exitCode !== 0
  ) {
    const { readRun } = await import("./store.ts");
    const saved = await readRun(runId, options.director);
    if (!("record" in saved)) throw new DirectorRefusal("unreadable", "Cannot verify wrapper exit");
    const current = activeAssignment(saved.record, key)?.continuation;
    if (current?.id === continuationId && current.launch?.state === "reserved") {
      await transitionContinuationLaunch(runId, key, continuationId, {
        state: "refused",
        refusalCode: "wrapper-refused",
        refusalReason: "The continuation wrapper exited before authorizing delivery",
        expectedTokenDigest: await invocationDigest(input.launchToken),
      }, options.director);
    }
  }
  const { ALLOWED_AGY_MODELS } = await import("../../hooks/lib/check_agy_model.ts");
  const spec = ALLOWED_AGY_MODELS.find((item) => item.slug === input.model);
  let evidence = {
    ...outcome.evidence,
    ...(outcome.evidence.reportedModel === spec?.displayName ? { reportedModel: input.model } : {}),
    ...reportedTurn(outcome),
  };
  try {
    if (
      !outcome.worktree ||
      await (options.realPath ?? Deno.realPath)(outcome.worktree) !==
        await (options.realPath ?? Deno.realPath)(input.cwd)
    ) {
      evidence = {
        sessionRef: evidence.sessionRef,
        exitCode: evidence.exitCode,
        noticeReason: evidence.noticeReason,
      };
    }
  } catch {
    evidence = {
      sessionRef: evidence.sessionRef,
      exitCode: evidence.exitCode,
      noticeReason: evidence.noticeReason,
    };
  }
  let observableChange: boolean | undefined;
  let after: string | undefined;
  try {
    after = await (options.fingerprint ?? worktreeFingerprint)(input.cwd);
    observableChange = before !== after;
  } catch { /* progress remains unknown */ }
  if (repair || (receipt && outcome.turn === "finished")) {
    try {
      const verify = options.verifySession ??
        ((session: string, model: string) =>
          import("./agy.ts").then((agy) =>
            agy.verifyAgySession(
              session,
              model,
              options.director?.env?.("AGY_HOOK_RECORD_PATH") ||
                Deno.env.get("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
              input.cwd,
            )
          ));
      if (
        !receipt || !after || !/^[0-9a-f]{64}$/i.test(after) ||
        !await (options.receipt?.verify ?? verifyExternalReceipt)("agy", receipt, input.prompt) ||
        (await (options.receipt?.prepare ?? prepareExternalReceipt)(
            "agy",
            input.session,
            input.prompt,
            options.director?.env ?? ((name: string) => Deno.env.get(name)),
          )).transcriptPath !== receipt.transcriptPath ||
        !await verify(input.session, input.model) || !await (options.isIdle ?? (() =>
          agyWorkerIdle(input.session, input.cwd, options.director)))()
      ) {
        throw new Error("The continued agy session is unverified");
      }
      if (repair) {
        await recheckContinuedRepair(
          runId,
          key,
          continuationId,
          after,
          repair,
          options.director,
          options.repair,
        );
      }
    } catch {
      outcome = { evidence: {}, turn: "unknown" };
      evidence = {};
      observableChange = undefined;
      after = undefined;
    }
  }
  await recordContinuation(
    runId,
    key,
    continuationId,
    evidence,
    outcome.turn !== "unknown",
    observableChange,
    undefined,
    undefined,
    options.director,
    after ? { path: input.cwd, digest: after } : undefined,
  );
  return {
    ...outcome,
    ...(askObstacle ? { followUp: "ask-obstacle" as const } : {}),
    ...(observableChange === undefined ? { progressUnavailable: true } : {}),
  };
}
