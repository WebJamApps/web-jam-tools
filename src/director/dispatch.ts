/** Worker handoff: preflight, durable intent, launch, then record observed identity. */
import {
  type ClaudeOutcome,
  type ClaudeTurn,
  runClaudeTurn,
  verifyClaudeSettings,
} from "./claude.ts";
import { DirectorRefusal } from "./identity.ts";
import {
  activeAssignment,
  type Assignment,
  type HandoffRequest,
  type PendingQuestion,
  type UsageLimit,
  type VerifiedRepairTarget,
} from "./record.ts";
import { checkReadiness, type ReadinessSource } from "./readiness.ts";
import { type DiscoveryProducer, refreshDirectorDiscovery } from "./discovery_seam.ts";
import { worktreeFingerprint } from "./progress.ts";
import { githubOriginMatches } from "./origin.ts";
import { nativeTaskName } from "./native_handoff.ts";
import { type Capacity, readAgyClaudeUsage, readAgyGeminiCapacity } from "./quota.ts";
import { inspectOperatorCapacity, operatorCapacity } from "./operator_capacity.ts";
import { codexTurnStatus } from "./codex_turn.ts";
import {
  claimAssignment,
  claimContinuation,
  type DirectorOptions,
  recordAgyWorkerStart,
  recordCodexTerminal,
  recordContinuation,
  recordExternalContinuation,
  recordOutcome,
  recordOutcomeAndQuestion,
  recordTransferOutcome,
  registerAgyRepairRoute,
} from "./run.ts";
import {
  type ExternalReceipt,
  prepareExternalReceipt,
  verifyExternalReceipt,
} from "./external_receipt.ts";
import { invocationDigest } from "./invocation.ts";
import { githubPullRequests } from "./pull_requests.ts";

type RepairResumeDependencies = import("./stopped_repair.ts").StoppedRepairDependencies;
type RepairResume = Awaited<ReturnType<typeof import("./stopped_repair.ts").verifyStoppedRepair>>;

async function initialRepairRefs(
  target: VerifiedRepairTarget,
  deps?: RepairResumeDependencies,
): Promise<string> {
  const source = deps?.source?.pullRequests ?? githubPullRequests();
  const read = async () => {
    const pr = await source.read(target.repository, target.number);
    const tip = await source.baseTip(target.repository, target.baseBranch);
    if (
      pr.state !== "open" || pr.repository.toLowerCase() !== target.repository.toLowerCase() ||
      pr.number !== target.number ||
      pr.headRepository?.toLowerCase() !== target.repository.toLowerCase() ||
      pr.headBranch !== target.branch || pr.head !== target.head ||
      pr.baseBranch !== target.baseBranch ||
      pr.base !== target.reportedBase || tip !== target.baseTip
    ) {
      throw new Error("The verified repair target changed before delivery");
    }
    return { pr, tip };
  };
  const before = await read(), after = await read();
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error("Repair references changed");
  }
  return await invocationDigest(JSON.stringify(before));
}

async function repairResumeEvidence(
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

function repairRecheck(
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

async function recheckContinuedRepair(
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
import { agyWorkerIdle } from "./terminal_capacity.ts";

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
    new TextDecoder().decode(branch.stdout).trim() !== `refs/heads/${target.checkoutBranch}` ||
    !digest || await fingerprint(target.worktree) !== digest
  ) {
    throw new DirectorRefusal("conflict", "The reserved repair checkout changed before delivery");
  }
}

function blockedQuestion(
  key: string,
  session: string | undefined,
  options?: DirectorOptions,
): Omit<PendingQuestion, "answer"> {
  return {
    id: crypto.randomUUID(),
    text:
      `Claude reported a denied or deferred tool for ${key}; inspect its saved session and use the existing permission controls before resuming.`,
    from: `claude-code ${session ?? "unknown session"}`,
    assignment: key,
    askedAt: (options?.now?.() ?? new Date()).toISOString(),
  };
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
    ...(outcome.quota.resetAt ? { resetAt: outcome.quota.resetAt } : {}),
  };
}

/** Only a candidate already recorded for this run may be assigned. */
export async function verifyRunCandidate(
  runId: string,
  repo: string,
  number: number,
  discover: DiscoveryProducer | undefined,
  options: DirectorOptions = {},
): Promise<string[]> {
  const snapshot = await refreshDirectorDiscovery(runId, discover, options);
  const { verifyCoordinator } = await import("./identity.ts");
  const { readRun } = await import("./store.ts");
  const coordinator = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.coordinator.sessionId !== coordinator.sessionId ||
    saved.record.status !== "active"
  ) {
    throw new DirectorRefusal("unreadable", "The active owned run cannot be read");
  }
  const target = `${repo}#${number}`.toLowerCase();
  const matches = saved.record.issues.filter((issue) => issue.key.toLowerCase() === target);
  const ready = saved.record.readyCandidates;
  if (
    matches.length !== 1 || matches[0].status !== "outstanding" || !Array.isArray(ready) ||
    ready.some((item) => typeof item !== "string") ||
    ready.filter((item) => item === target).length !== 1
  ) {
    throw new DirectorRefusal("conflict", "The issue is not an outstanding candidate in this run");
  }
  const candidate = snapshot.dependencyClear.filter((issue) =>
    `${issue.ref.repo}#${issue.ref.number}`.toLowerCase() === target
  );
  if (candidate.length !== 1) {
    throw new DirectorRefusal("unreadable", "Discovery candidate evidence is ambiguous");
  }
  return [...candidate[0].labels];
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

// Exact model identifiers; an unknown version never silently inherits a known model's authority.
export const CLAUDE_LABELS: Readonly<Record<string, string>> = {
  "claude-haiku-5-5": "Haiku",
  "claude-sonnet-5-5": "Sonnet",
  "claude-opus-5-5": "Opus",
  "claude-fable-5-2": "Fable",
};

export interface ClaudeDispatchOptions {
  readiness: ReadinessSource;
  discover?: DiscoveryProducer;
  beforeLaunch: () => Promise<void>;
  withPass?: <T>(fn: () => Promise<T>) => Promise<T>;
  director?: DirectorOptions;
  /** The recorded human choice is supplied by the coordinator, not by a worker. */
  fableChosen: boolean;
  capacity?: () => Promise<Capacity>;
  reviewerCapacity?: () => Promise<Capacity>;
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
  const label = CLAUDE_LABELS[request.worker.model];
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
    if (options.reviewerCapacity) {
      if (await options.reviewerCapacity() !== "available") {
        throw new DirectorRefusal("conflict", "Codex review capacity is unavailable or unknown");
      }
    } else {
      const codexReport = await inspectOperatorCapacity(runId, "codex", options.director);
      if (codexReport.status === "exhausted" || codexReport.invalid) {
        throw new DirectorRefusal("conflict", "Codex review capacity is unavailable or unknown");
      }
    }
    if (!options.beforeLaunch) {
      throw new DirectorRefusal("unreadable", "Planning and queue checks are required");
    }
    await options.beforeLaunch();
  };
  const runPass = options.withPass ?? (<T>(fn: () => Promise<T>) => fn());
  await runPass(preflight);
  const claim = await claimAssignment(runId, request, {
    ...options.director,
    requireCandidate: true,
  });
  try {
    await runPass(preflight);
  } catch (error) {
    await recordOutcome(runId, claim.key, claim.handoffId, { notStarted: true }, options.director);
    throw error;
  }
  let outcome: ClaudeOutcome;
  try {
    const repoName = request.repository.split("/")[1];
    outcome = await (options.launch ?? runClaudeTurn)({
      ...turn,
      prompt: `/work-issue ${repoName}#${request.number}\n\n${turn.prompt}`,
    });
  } catch {
    // It may have started before the failure: retain ownership until checked.
    outcome = { evidence: {}, turn: "unknown" };
  }
  const evidence = {
    ...outcome.evidence,
    ...(outcome.turn === "unknown" ? {} : { turnStatus: outcome.turn }),
  };
  await recordOutcomeAndQuestion(
    runId,
    claim.key,
    claim.handoffId,
    evidence,
    outcome.turn === "blocked" && (!outcome.quota || outcome.permissionBlocked)
      ? blockedQuestion(claim.key, outcome.evidence.sessionRef, options.director)
      : undefined,
    claudeLimit(claim.key, request.worker.model, outcome, options.director),
    options.director,
  );
  return { key: claim.key, handoffId: claim.handoffId, outcome };
}

export const CODEX_LABELS: Readonly<Record<string, string>> = {
  "gpt-6-luna": "Luna",
  "gpt-6.1-terra": "Terra",
  "gpt-6.2-sol": "Sol",
  "gpt-6.3-astra": "Astra",
};

/**
 * Codex native agents can only be started by the coordinator's agent tool, not a detached CLI.
 * Return a handoff for that tool while keeping its outcome intended until independently observed.
 */
export async function prepareCodexHandoff(
  runId: string,
  request: HandoffRequest,
  prompt: string,
  options: {
    readiness: ReadinessSource;
    discover?: DiscoveryProducer;
    director?: DirectorOptions;
    capacity?: () => Promise<Capacity>;
    beforeLaunch: () => Promise<void>;
    withPass?: <T>(fn: () => Promise<T>) => Promise<T>;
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
  const label = CODEX_LABELS[request.worker.model];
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
    if (!options.beforeLaunch) {
      throw new DirectorRefusal("unreadable", "Planning and queue checks are required");
    }
    await options.beforeLaunch();
  };
  const runPass = options.withPass ?? (<T>(fn: () => Promise<T>) => fn());
  await runPass(preflight);
  const claim = await claimAssignment(runId, request, {
    ...options.director,
    requireCandidate: true,
  });
  try {
    await runPass(preflight);
  } catch (error) {
    await recordOutcome(runId, claim.key, claim.handoffId, { notStarted: true }, options.director);
    throw error;
  }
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
    }#${request.number}\n\n${prompt}`,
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

async function claudeSessionIdle(session: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) throw new Error("Unrecognized Claude session id");
  const result = await new Deno.Command("pgrep", {
    args: ["-f", `claude.*${session}`],
    stdout: "null",
    stderr: "null",
  }).output();
  if (result.code === 0) return false;
  if (result.code === 1) return true;
  throw new Error("Cannot check the worker process");
}

/** Resume the saved Claude session only after recording intent and checking for a live process. */
export async function resumeClaude(
  runId: string,
  key: string,
  prompt: string,
  options: {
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
    worktreeExists?: (path: string) => Promise<boolean>;
  } = {},
): Promise<ClaudeOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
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
  const assignment = activeAssignment(claimed.record, key);
  const worker = assignment?.worker;
  let turn: ClaudeTurn;
  let before: string;
  let receipt: ExternalReceipt | undefined;
  let repairRefsDigest: string | undefined;
  const askObstacle = assignment?.continuation?.askObstacle === true;
  try {
    if (
      !assignment || worker?.tool !== "claude-code" || !worker.sessionRef || !worker.effort ||
      typeof worker.ultracode !== "boolean" || !assignment.worktree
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
    const prior = repair?.assignment;
    const repairContext = repair && prior && !prior.handoffs.at(-1)?.verifiedTarget &&
        !prior.continuation && prior.worktreeDigest === prior.prAction?.worktreeDigest
      ? `${await repairTargetPrompt(assignment.handoffs.at(-1)!.verifiedTarget!)}\n\n`
      : repair
      ? `Verified repair checkout ${assignment.worktree}; remote head ${repair.target.pr.head}, local head ${repair.target.checkout.head}, target ${repair.target.pr.baseBranch} at ${repair.target.tip}. Preserve saved work and do not push.\n\n`
      : "";
    turn = {
      cwd: assignment.worktree,
      prompt: options.repairTarget
        ? await repairTargetPrompt(options.repairTarget)
        : askObstacle
        ? "The previous continuation produced no observable worktree change. Explain the specific obstacle or progress to the coordinator before making further changes."
        : repair
        ? `Director continuation: ${claimed.continuationId}\n\n${repairContext}${prompt}`
        : prompt,
      model: worker.model,
      effort: worker.effort,
      ultracode: worker.ultracode,
      sessionRef: worker.sessionRef,
    };
    if (repair || options.repairTarget) {
      if (repair) {
        await recheckContinuedRepair(
          runId,
          key,
          claimed.continuationId,
          before,
          repair,
          options.director,
          options.repair,
        );
      }
      const env = options.director?.env ?? ((name: string) => Deno.env.get(name));
      receipt = await (options.receipt?.prepare ?? prepareExternalReceipt)(
        "claude-code",
        worker.sessionRef,
        turn.prompt,
        env,
      );
      repairRefsDigest = repair
        ? await invocationDigest(JSON.stringify({ pr: repair.target.pr, tip: repair.target.tip }))
        : await initialRepairRefs(options.repairTarget!, options.repair);
      await recordExternalContinuation(
        runId,
        key,
        claimed.continuationId,
        receipt,
        before,
        repairRefsDigest,
        options.director,
      );
    }
  } catch (error) {
    await recordContinuation(
      runId,
      key,
      claimed.continuationId,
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
    ...(outcome.turn === "unknown" ? {} : { turnStatus: outcome.turn }),
  };
  let observableChange: boolean | undefined;
  let after: string | undefined;
  try {
    after = await (options.fingerprint ?? worktreeFingerprint)(turn.cwd);
    observableChange = before !== after;
  } catch { /* progress remains unknown */ }
  if (repair || options.repairTarget) {
    try {
      const env = options.director?.env ?? ((name: string) => Deno.env.get(name));
      if (
        !receipt || !after ||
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
          claimed.continuationId,
          after,
          repair,
          options.director,
          options.repair,
        );
      } else if (
        !options.repairTarget ||
        await initialRepairRefs(options.repairTarget, options.repair) !== repairRefsDigest
      ) {
        throw new Error("The repair target changed during delivery");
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
    claimed.continuationId,
    evidence,
    outcome.turn !== "unknown",
    observableChange,
    outcome.turn === "blocked" && (!outcome.quota || outcome.permissionBlocked)
      ? blockedQuestion(key, turn.sessionRef, options.director)
      : undefined,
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
  const coordinator = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (!("record" in saved) || saved.record.coordinator.sessionId !== coordinator.sessionId) {
    throw new DirectorRefusal("unreadable", "The owned run cannot be read");
  }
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
  options: {
    readiness: ReadinessSource;
    discover?: DiscoveryProducer;
    beforeLaunch: () => Promise<void>;
    withPass?: <T>(fn: () => Promise<T>) => Promise<T>;
    agyClaudeUsage?: () => Promise<{ status: Capacity; resetAt?: string }>;
    capacity?: (allowance: "agy-gemini" | "agy-claude-gpt") => Promise<Capacity>;
    reviewerCapacity?: () => Promise<Capacity>;
    fingerprint?: (path: string) => Promise<string>;
    director?: DirectorOptions;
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
    request.worker.tool !== "agy" || !family || family.label === "Opus" ||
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
    if (options.reviewerCapacity) {
      if (await options.reviewerCapacity() !== "available") {
        throw new DirectorRefusal("conflict", "Codex review capacity is unavailable or unknown");
      }
    } else {
      const codexReport = await inspectOperatorCapacity(runId, "codex", options.director);
      if (codexReport.status === "exhausted" || codexReport.invalid) {
        throw new DirectorRefusal("conflict", "Codex review capacity is unavailable or unknown");
      }
    }
    if (!options.beforeLaunch) {
      throw new DirectorRefusal("unreadable", "Planning and queue checks are required");
    }
    await options.beforeLaunch();
  };
  const runPass = options.withPass ?? (<T>(fn: () => Promise<T>) => fn());
  await runPass(preflight);
  const claim = await claimAssignment(runId, request, {
    ...options.director,
    requireCandidate: true,
  });
  try {
    await runPass(preflight);
  } catch (error) {
    await recordOutcome(runId, claim.key, claim.handoffId, { notStarted: true }, options.director);
    throw error;
  }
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
    ...(outcome.turn === "unknown" ? {} : { turnStatus: outcome.turn }),
  };
  const question = outcome.turn === "blocked"
    ? {
      id: crypto.randomUUID(),
      text:
        `Antigravity reported a denied tool for ${claim.key}; inspect the saved conversation and use the existing permission controls before resuming.`,
      from: `agy ${evidence.sessionRef ?? "unknown session"}`,
      assignment: claim.key,
      askedAt: (options.director?.now?.() ?? new Date()).toISOString(),
    }
    : undefined;
  const recorded = await recordOutcomeAndQuestion(
    runId,
    claim.key,
    claim.handoffId,
    evidence,
    question,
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
      return await verifyClaudeSettings(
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
    return false;
  } catch {
    return false;
  }
}

/** Resume one verified Antigravity conversation without changing its saved worktree. */
export async function resumeAgy(
  runId: string,
  key: string,
  prompt: string,
  options: {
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
    realPath?: typeof Deno.realPath;
    launch?: (
      input: Parameters<typeof import("./agy.ts").runAgyContinuation>[0],
    ) => Promise<import("./agy.ts").AgyOutcome>;
  } = {},
): Promise<import("./agy.ts").AgyOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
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
  const assignment = activeAssignment(claim.record, key);
  const worker = assignment?.worker;
  let input: Parameters<typeof import("./agy.ts").runAgyContinuation>[0];
  let before: string;
  let receipt: ExternalReceipt | undefined;
  let repairRefsDigest: string | undefined;
  const askObstacle = assignment?.continuation?.askObstacle === true;
  try {
    if (
      !assignment || worker?.tool !== "agy" || !worker.sessionRef || worker.effort !== "high" ||
      !assignment.worktree
    ) {
      throw new DirectorRefusal(
        "unreadable",
        "A verified Antigravity conversation and saved worktree are required",
      );
    }
    const allowance = worker.model === "claude-sonnet-5-5-high" ? "agy-claude-gpt" : "agy-gemini";
    if (options.capacity) {
      if (await options.capacity(allowance) !== "available") {
        throw new DirectorRefusal("conflict", "The agy limit report needs reconciliation");
      }
    } else {
      const report = await inspectOperatorCapacity(runId, allowance, options.director);
      if (report.status === "exhausted" || report.invalid) {
        throw new DirectorRefusal("conflict", "The agy limit report needs reconciliation");
      }
      if (worker.model === "claude-sonnet-5-5-high") {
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
    const prior = repair?.assignment;
    const repairContext = repair && prior && !prior.handoffs.at(-1)?.verifiedTarget &&
        !prior.continuation && prior.worktreeDigest === prior.prAction?.worktreeDigest
      ? `${await repairTargetPrompt(assignment.handoffs.at(-1)!.verifiedTarget!)}\n\n`
      : repair
      ? `Verified repair checkout ${assignment.worktree}; remote head ${repair.target.pr.head}, local head ${repair.target.checkout.head}, target ${repair.target.pr.baseBranch} at ${repair.target.tip}. Preserve saved work and do not push.\n\n`
      : "";
    input = {
      home,
      runId,
      key,
      continuationId: claim.continuationId,
      session: worker.sessionRef,
      model: worker.model,
      cwd: assignment.worktree,
      prompt: options.repairTarget
        ? await repairTargetPrompt(options.repairTarget)
        : askObstacle
        ? "The previous continuation produced no observable worktree change. Explain the specific obstacle or progress to the coordinator before making further changes."
        : repair
        ? `Director continuation: ${claim.continuationId}\n\n${repairContext}${prompt}`
        : prompt,
    };
    if (repair || options.repairTarget) {
      if (repair) {
        await recheckContinuedRepair(
          runId,
          key,
          claim.continuationId,
          before,
          repair,
          options.director,
          options.repair,
        );
      }
      receipt = await (options.receipt?.prepare ?? prepareExternalReceipt)(
        "agy",
        worker.sessionRef,
        input.prompt,
        env,
      );
      repairRefsDigest = repair
        ? await invocationDigest(JSON.stringify({ pr: repair.target.pr, tip: repair.target.tip }))
        : await initialRepairRefs(options.repairTarget!, options.repair);
      await recordExternalContinuation(
        runId,
        key,
        claim.continuationId,
        receipt,
        before,
        repairRefsDigest,
        options.director,
      );
      const routeNonce = crypto.randomUUID() + crypto.randomUUID();
      await registerAgyRepairRoute(
        runId,
        key,
        claim.continuationId,
        await invocationDigest(routeNonce),
        await invocationDigest(input.prompt),
        await invocationDigest(JSON.stringify(Deno.args)),
        options.director,
      );
      input.routeNonce = routeNonce;
    }
  } catch (error) {
    await recordContinuation(
      runId,
      key,
      claim.continuationId,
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
  const { ALLOWED_AGY_MODELS } = await import("../../hooks/lib/check_agy_model.ts");
  const spec = ALLOWED_AGY_MODELS.find((item) => item.slug === input.model);
  let evidence = {
    ...outcome.evidence,
    ...(outcome.evidence.reportedModel === spec?.displayName ? { reportedModel: input.model } : {}),
    ...(outcome.turn === "unknown" ? {} : { turnStatus: outcome.turn }),
  };
  try {
    if (
      !outcome.worktree ||
      await (options.realPath ?? Deno.realPath)(outcome.worktree) !==
        await (options.realPath ?? Deno.realPath)(input.cwd)
    ) {
      evidence = { sessionRef: evidence.sessionRef, exitCode: evidence.exitCode };
    }
  } catch {
    evidence = { sessionRef: evidence.sessionRef, exitCode: evidence.exitCode };
  }
  const question = outcome.turn === "blocked"
    ? {
      id: crypto.randomUUID(),
      text:
        `Antigravity reported a denied tool for ${key}; inspect the saved conversation and use existing permission controls before resuming.`,
      from: `agy ${input.session}`,
      assignment: key,
      askedAt: (options.director?.now?.() ?? new Date()).toISOString(),
    }
    : undefined;
  let observableChange: boolean | undefined;
  let after: string | undefined;
  try {
    after = await (options.fingerprint ?? worktreeFingerprint)(input.cwd);
    observableChange = before !== after;
  } catch { /* progress remains unknown */ }
  if (repair || options.repairTarget) {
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
        !receipt || !after ||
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
          claim.continuationId,
          after,
          repair,
          options.director,
          options.repair,
        );
      } else if (
        !options.repairTarget ||
        await initialRepairRefs(options.repairTarget, options.repair) !== repairRefsDigest
      ) {
        throw new Error("The repair target changed during delivery");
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
    claim.continuationId,
    evidence,
    outcome.turn !== "unknown",
    observableChange,
    question,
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
