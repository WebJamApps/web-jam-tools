/** Guarded correction of a clearly stale model assignment within an active Director run. */
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { worktreeFingerprint } from "./progress.ts";
import {
  activeAssignment,
  type HandoffRequest,
  sameCoordinator,
  type StaleIntent,
} from "./record.ts";
import { checkReadiness, type ReadinessSource } from "./readiness.ts";
import {
  claudeLimit,
  requireMatchingLabels,
  verifyAgyWorktree,
  verifyRunCandidate,
  verifyUltracode,
} from "./dispatch.ts";
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { digest, normalized, type PickupSource, validateIssue } from "./routing.ts";
import {
  claimAssignment,
  type DirectorOptions,
  recordAssignmentProgress,
  recordOutcome,
  recordOutcomeAndQuestion,
  recordStaleTransition,
  requireRecovered,
} from "./run.ts";
import { readRun } from "./store.ts";
import type { PendingReservationRef } from "./terminal_capacity.ts";
import { agyModelLabel, ALLOWED_AGY_MODELS } from "../../hooks/lib/check_agy_model.ts";
import { CURRENT_CLAUDE_LABELS, supportedNewLaunch } from "./launch_models.ts";

/** A coordinator's current, evidenced triage decision, never a worker-supplied assertion. */
export interface StaleAssessment {
  oldLabel: string;
  workerLabel: string;
  request: HandoffRequest;
  reason: string;
  evidenceRef: string;
  observedAt: string;
  validUntil: string;
  clearMismatch: boolean;
  conflictingHumanChoice: boolean;
  reviewerAvailable: boolean;
  independentReviewer: boolean;
}
export interface StaleSource {
  assess(repository: string, number: number): Promise<StaleAssessment>;
}
export interface StaleOptions {
  triage: StaleSource;
  readiness: ReadinessSource;
  discover?: DiscoveryProducer;
  beforeLaunch?: (
    repository: string,
    number: number,
    worker: import("./record.ts").WorkerRef,
    pending?: PendingReservationRef,
  ) => Promise<void>;
  withPass?: <T>(fn: () => Promise<T>) => Promise<T>;
  pickup: PickupSource;
  director?: DirectorOptions;
  ultracodeEvidence?: import("./dispatch.ts").ClaudeDispatchOptions["ultracodeEvidence"];
}
const codex: Record<string, string> = {
  "gpt-6-luna": "Luna",
  "gpt-6.1-terra": "Terra",
  "gpt-6.2-sol": "Sol",
  "gpt-6.3-astra": "Astra",
};
function workerLabel(request: HandoffRequest): string | undefined {
  const worker = request.worker;
  if (request.skill !== "work-issue" || worker.sessionRef || !worker.effort) return undefined;
  if (
    (worker.tool === "claude-code" || worker.tool === "agy") &&
    !supportedNewLaunch(worker.tool, worker.model)
  ) return undefined;
  if (worker.tool === "codex") {
    return worker.ultracode === undefined ? codex[worker.model] : undefined;
  }
  if (worker.tool === "claude-code") {
    return typeof worker.ultracode === "boolean" && worker.model !== "claude-fable-5-2"
      ? CURRENT_CLAUDE_LABELS[worker.model]
      : undefined;
  }
  if (
    worker.tool === "agy" && worker.effort === "high" && worker.ultracode === undefined &&
    ALLOWED_AGY_MODELS.some((item) => item.slug === worker.model)
  ) return agyModelLabel(worker.model);
  return undefined;
}
async function assess(
  source: StaleSource,
  repo: string,
  number: number,
  options?: DirectorOptions,
  ultracodeEvidence?: StaleOptions["ultracodeEvidence"],
): Promise<StaleAssessment> {
  const value = await source.assess(repo, number);
  const now = (options?.now?.() ?? new Date()).getTime();
  const start = Date.parse(value?.observedAt), end = Date.parse(value?.validUntil);
  if (
    !value || value.clearMismatch !== true || value.conflictingHumanChoice !== false ||
    value.reviewerAvailable !== true ||
    value.independentReviewer !== true ||
    !value.reason?.trim() || !value.evidenceRef?.trim() || !Number.isFinite(start) ||
    !Number.isFinite(end) || start > now || end <= now || end <= start ||
    value.oldLabel === value.workerLabel || value.oldLabel === "Fable" ||
    value.workerLabel === "Fable" ||
    value.request.repository.toLowerCase() !== repo.toLowerCase() ||
    value.request.number !== number || workerLabel(value.request) !== value.workerLabel
  ) {
    throw new DirectorRefusal(
      "unreadable",
      "A fresh, clear and independently reviewable triage decision is required",
    );
  }
  const worker = value.request.worker;
  if (worker.tool === "claude-code" && worker.ultracode) {
    await verifyUltracode(`${repo}#${number}`, ultracodeEvidence);
  }
  if (worker.tool === "codex") {
    const env = options?.env ?? ((name: string) => Deno.env.get(name));
    const home = env("CODEX_HOME") || (env("HOME") ? `${env("HOME")}/.codex` : undefined);
    if (
      !home ||
      !(await (await import("./effort.ts")).codexEfforts(worker.model, home)).includes(
        worker.effort ?? "",
      )
    ) throw new DirectorRefusal("unreadable", "The requested Codex effort is unverified");
  } else if (
    worker.tool === "claude-code" &&
    !["low", "medium", "high", "xhigh", "max"].includes(worker.effort ?? "")
  ) {
    throw new DirectorRefusal("conflict", "The requested Claude effort is unsupported");
  }
  return value;
}

/** Reserve the worker before changing labels; an ambiguous write retains its intent for reconciliation. */
export async function prepareStaleCorrection(
  runId: string,
  repo: string,
  number: number,
  options: StaleOptions,
): Promise<{ id: string; key: string; handoffId: string }> {
  if (repo.split("/")[0].toLowerCase() !== "webjamapps") {
    throw new DirectorRefusal("conflict", "Unsupported repository owner");
  }
  const check = async (pending?: PendingReservationRef) => {
    const decision = await assess(
      options.triage,
      repo,
      number,
      options.director,
      options.ultracodeEvidence,
    );
    const labels = await verifyRunCandidate(
      runId,
      repo,
      number,
      options.discover,
      options.director,
    );
    const readiness = await checkReadiness(options.readiness, {
      repo,
      number,
      workerLabel: decision.oldLabel,
      fableChosen: false,
    });
    if (!readiness.eligible) throw new DirectorRefusal("conflict", readiness.reason);
    requireMatchingLabels(labels, readiness.labels);
    const issue = await options.pickup.readIssue(repo, number);
    validateIssue(issue, repo, number);
    requireMatchingLabels(readiness.labels, issue.labels);
    const models = issue.labels.filter((label) => options.readiness.modelLabels().has(label));
    if (
      models.length !== 1 || models[0] !== decision.oldLabel ||
      !options.readiness.modelLabels().has(decision.workerLabel)
    ) throw new DirectorRefusal("conflict", "The planned model assignment is no longer current");
    if (!options.beforeLaunch) {
      throw new DirectorRefusal("unreadable", "Planning and queue checks are required");
    }
    await options.beforeLaunch(repo, number, decision.request.worker, pending);
    return { decision, issue };
  };
  const runPass = options.withPass ?? (<T>(fn: () => Promise<T>) => fn());
  const first = await runPass(() => check(undefined));
  const claim = await claimAssignment(runId, {
    ...first.decision.request,
    selectionReason: first.decision.reason,
  }, { ...options.director, requireCandidate: true });
  let attempted = false;
  try {
    const current = await runPass(() =>
      check({
        runId,
        key: claim.key,
        handoffId: claim.handoffId,
        worker: first.decision.request.worker,
      })
    );
    if (
      JSON.stringify(current.decision) !== JSON.stringify(first.decision) ||
      normalized(current.issue) !== normalized(first.issue)
    ) throw new DirectorRefusal("conflict", "Triage or issue changed before pickup");
    const intent: StaleIntent = {
      id: crypto.randomUUID(),
      assignment: claim.key,
      handoffId: claim.handoffId,
      oldLabel: current.decision.oldLabel,
      workerLabel: current.decision.workerLabel,
      reason: current.decision.reason,
      evidenceRef: current.decision.evidenceRef,
      metadataDigest: await digest(normalized(current.issue)),
      status: "intended",
    };
    await recordStaleTransition(runId, intent, undefined, options.director);
    attempted = true;
    await options.pickup.editLabels(repo, number, intent.oldLabel, intent.workerLabel);
    const after = await options.pickup.readIssue(repo, number);
    validateIssue(after, repo, number);
    if (
      normalized(after) !== normalized(current.issue, [
        ...current.issue.labels.filter((label) => label !== intent.oldLabel),
        intent.workerLabel,
      ])
    ) {
      throw new DirectorRefusal(
        "unreadable",
        "The complete corrected label readback did not match",
      );
    }
    await recordStaleTransition(
      runId,
      { ...intent, status: "verified" },
      "intended",
      options.director,
    );
    return { id: intent.id, key: claim.key, handoffId: claim.handoffId };
  } catch (error) {
    if (!attempted) {
      await recordOutcome(
        runId,
        claim.key,
        claim.handoffId,
        { notStarted: true },
        options.director,
      );
    }
    throw error;
  }
}

/** Recheck the corrected issue and consume its existing reservation once. */
export async function consumeStaleCorrection(
  runId: string,
  id: string,
  options: StaleOptions,
): Promise<{ intent: StaleIntent; request: HandoffRequest }> {
  const coordinator = await verifyCoordinator(options.director);
  const saved = await readRun(runId, options.director);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    !sameCoordinator(saved.record.coordinator, coordinator)
  ) throw new DirectorRefusal("unreadable", "The owned run cannot be read");
  const intent = saved.record.staleIntents?.find((item) => item.id === id);
  const assignment = intent && activeAssignment(saved.record, intent.assignment);
  if (
    !intent || intent.status !== "verified" || !assignment || assignment.status !== "intended" ||
    assignment.handoffs.at(-1)?.id !== intent.handoffId
  ) throw new DirectorRefusal("conflict", "The correction is no longer reserved");
  const decision = await assess(
    options.triage,
    assignment.repository,
    assignment.number,
    options.director,
    options.ultracodeEvidence,
  );
  if (
    decision.oldLabel !== intent.oldLabel || decision.workerLabel !== intent.workerLabel ||
    decision.reason !== intent.reason || decision.evidenceRef !== intent.evidenceRef ||
    JSON.stringify(decision.request.worker) !== JSON.stringify(assignment.worker)
  ) throw new DirectorRefusal("conflict", "Triage changed after correction");
  const labels = await verifyRunCandidate(
    runId,
    assignment.repository,
    assignment.number,
    options.discover,
    options.director,
  );
  const readiness = await checkReadiness(options.readiness, {
    repo: assignment.repository,
    number: assignment.number,
    workerLabel: intent.workerLabel,
    fableChosen: false,
  });
  if (!readiness.eligible) throw new DirectorRefusal("conflict", readiness.reason);
  requireMatchingLabels(labels, readiness.labels);
  const issue = await options.pickup.readIssue(assignment.repository, assignment.number);
  validateIssue(issue, assignment.repository, assignment.number);
  if (
    issue.labels.filter((label) => label === intent.workerLabel).length !== 1 ||
    await digest(normalized(issue, [
        ...issue.labels.filter((label) => label !== intent.workerLabel),
        intent.oldLabel,
      ])) !== intent.metadataDigest
  ) throw new DirectorRefusal("conflict", "Corrected issue changed before dispatch");
  await recordStaleTransition(
    runId,
    { ...intent, status: "launching" },
    "verified",
    options.director,
  );
  return { intent, request: decision.request };
}

/** Launch the already-reserved worker through the ordinary provider controls. */
export async function launchStaleCorrection(
  runId: string,
  id: string,
  options: StaleOptions & {
    cwd: string;
    prompt: string;
    launchAgy?: typeof import("./agy.ts").runAgyTurn;
    launchClaude?: typeof import("./claude.ts").runClaudeTurn;
    verifyWorktree?: typeof verifyAgyWorktree;
    fingerprint?: (path: string) => Promise<string>;
  },
): Promise<unknown> {
  if (!options.cwd.startsWith("/") || !options.prompt.trim()) {
    throw new DirectorRefusal("conflict", "A checkout and task instructions are required");
  }
  const saved = await readRun(runId, options.director);
  const pending = "record" in saved
    ? saved.record.staleIntents?.find((item) => item.id === id)
    : undefined;
  const assignment = pending && "record" in saved
    ? activeAssignment(saved.record, pending.assignment)
    : undefined;
  if (!assignment) throw new DirectorRefusal("unreadable", "The correction is unavailable");
  const worker = assignment.worker;
  if (worker.tool === "codex") {
    const env = options.director?.env ?? ((name: string) => Deno.env.get(name));
    const home = env("CODEX_HOME") || (env("HOME") ? `${env("HOME")}/.codex` : undefined);
    if (
      !home ||
      !(await (await import("./effort.ts")).codexEfforts(worker.model, home)).includes(
        worker.effort ?? "",
      )
    ) {
      throw new DirectorRefusal("unreadable", "The requested Codex effort is unverified");
    }
  } else if (
    worker.tool === "claude-code" &&
    !["low", "medium", "high", "xhigh", "max"].includes(worker.effort ?? "")
  ) {
    throw new DirectorRefusal("conflict", "The requested Claude effort is unsupported");
  }
  if (!options.beforeLaunch) {
    throw new DirectorRefusal("unreadable", "Planning and queue checks are required");
  }
  const runPass = options.withPass ?? (<T>(fn: () => Promise<T>) => fn());
  const { intent, request } = await runPass(async () => {
    await options.beforeLaunch!(
      assignment.repository,
      assignment.number,
      worker,
      pending
        ? { runId, key: pending.assignment, handoffId: pending.handoffId, worker }
        : undefined,
    );
    return await consumeStaleCorrection(runId, id, options);
  });
  const target = `${request.repository.split("/")[1]}#${request.number}`;
  const prompt =
    `Director handoff: ${intent.handoffId}\n$work-issue ${target}\n\n${options.prompt}`;
  if (worker.tool === "codex") {
    return {
      kind: "native-handoff",
      key: intent.assignment,
      handoffId: intent.handoffId,
      model: worker.model,
      effort: worker.effort,
      taskName: await (await import("./native_handoff.ts")).nativeTaskName(
        intent.handoffId,
        request.repository,
        request.number,
        request.skill,
        worker.model,
        worker.effort,
      ),
      prompt,
    };
  }
  let outcome: import("./agy.ts").AgyOutcome | import("./claude.ts").ClaudeOutcome;
  try {
    if (worker.tool === "agy") {
      const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
      if (!home) throw new Error("HOME is unavailable");
      outcome = await (options.launchAgy ?? (await import("./agy.ts")).runAgyTurn)(
        request.repository.split("/")[1],
        request.number,
        worker.model,
        home,
      );
    } else {
      outcome = await (options.launchClaude ?? (await import("./claude.ts")).runClaudeTurn)({
        cwd: options.cwd,
        prompt,
        model: worker.model,
        effort: worker.effort!,
        ultracode: worker.ultracode!,
      });
    }
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  const agy = ALLOWED_AGY_MODELS.find((item) => item.slug === worker.model);
  const evidence = {
    ...outcome.evidence,
    ...(worker.tool === "agy" && outcome.evidence.reportedModel === agy?.displayName
      ? { reportedModel: worker.model }
      : {}),
    ...(outcome.turn === "unknown" ? {} : { turnStatus: outcome.turn }),
  };
  const question = outcome.turn === "blocked"
    ? {
      id: crypto.randomUUID(),
      text:
        `The worker reported a blocked action for ${intent.assignment}; inspect its session and use the existing permission controls.`,
      from: `${worker.tool} ${outcome.evidence.sessionRef ?? "unknown session"}`,
      assignment: intent.assignment,
      askedAt: (options.director?.now?.() ?? new Date()).toISOString(),
    }
    : undefined;
  const limit = worker.tool === "claude-code"
    ? claudeLimit(
      intent.assignment,
      worker.model,
      outcome as import("./claude.ts").ClaudeOutcome,
      options.director,
    )
    : undefined;
  const recorded = await recordOutcomeAndQuestion(
    runId,
    intent.assignment,
    intent.handoffId,
    evidence,
    limit && !(outcome as import("./claude.ts").ClaudeOutcome).permissionBlocked
      ? undefined
      : question,
    limit,
    options.director,
  );
  if (
    worker.tool === "agy" && "worktree" in outcome && outcome.worktree &&
    activeAssignment(recorded, intent.assignment)?.status === "dispatched" &&
    await (options.verifyWorktree ?? verifyAgyWorktree)(
      outcome.worktree,
      request.repository,
      request.number,
    )
  ) {
    const digest = await (options.fingerprint ?? worktreeFingerprint)(outcome.worktree).catch(() =>
      undefined
    );
    await recordAssignmentProgress(runId, intent.assignment, intent.handoffId, {
      worktree: outcome.worktree,
      ...(digest ? { worktreeDigest: digest } : {}),
    }, options.director);
  }
  return { kind: `${worker.tool}-turn`, outcome };
}

/** Observe the entire issue before retrying an interrupted guarded label update. */
export async function reconcileStaleCorrection(
  runId: string,
  id: string,
  options: StaleOptions,
): Promise<void> {
  const coordinator = await verifyCoordinator(options.director);
  const saved = await readRun(runId, options.director);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    !sameCoordinator(saved.record.coordinator, coordinator)
  ) throw new DirectorRefusal("unreadable", "The owned run cannot be read");
  const intent = saved.record.staleIntents?.find((item) => item.id === id);
  if (intent) requireRecovered(saved.record, intent.assignment);
  const assignment = intent && activeAssignment(saved.record, intent.assignment);
  if (
    !intent || intent.status !== "intended" || !assignment || assignment.status !== "intended" ||
    assignment.handoffs.at(-1)?.id !== intent.handoffId
  ) throw new DirectorRefusal("conflict", "The interrupted correction is unavailable");
  const decision = await assess(
    options.triage,
    assignment.repository,
    assignment.number,
    options.director,
    options.ultracodeEvidence,
  );
  if (
    decision.oldLabel !== intent.oldLabel || decision.workerLabel !== intent.workerLabel ||
    decision.reason !== intent.reason || decision.evidenceRef !== intent.evidenceRef ||
    JSON.stringify(decision.request.worker) !== JSON.stringify(assignment.worker)
  ) throw new DirectorRefusal("conflict", "Triage changed while interrupted");
  const discovered = await verifyRunCandidate(
    runId,
    assignment.repository,
    assignment.number,
    options.discover,
    options.director,
  );
  let issue = await options.pickup.readIssue(assignment.repository, assignment.number);
  validateIssue(issue, assignment.repository, assignment.number);
  requireMatchingLabels(discovered, issue.labels);
  const models = issue.labels.filter((label) => options.readiness.modelLabels().has(label));
  if (models.length !== 1 || ![intent.oldLabel, intent.workerLabel].includes(models[0])) {
    throw new DirectorRefusal("conflict", "The model assignment changed while interrupted");
  }
  const readiness = await checkReadiness(options.readiness, {
    repo: assignment.repository,
    number: assignment.number,
    workerLabel: models[0],
    fableChosen: false,
  });
  if (!readiness.eligible) throw new DirectorRefusal("conflict", readiness.reason);
  const original = models[0] === intent.oldLabel
    ? issue.labels
    : [...issue.labels.filter((label) => label !== intent.workerLabel), intent.oldLabel];
  if (await digest(normalized(issue, original)) !== intent.metadataDigest) {
    throw new DirectorRefusal("conflict", "Issue metadata changed while interrupted");
  }
  if (models[0] === intent.oldLabel) {
    await options.pickup.editLabels(
      assignment.repository,
      assignment.number,
      intent.oldLabel,
      intent.workerLabel,
    );
    issue = await options.pickup.readIssue(assignment.repository, assignment.number);
    validateIssue(issue, assignment.repository, assignment.number);
    if (
      issue.labels.filter((label) => label === intent.workerLabel).length !== 1 ||
      await digest(normalized(issue, [
          ...issue.labels.filter((label) => label !== intent.workerLabel),
          intent.oldLabel,
        ])) !== intent.metadataDigest
    ) throw new DirectorRefusal("unreadable", "The corrected label readback did not match");
  }
  await recordStaleTransition(
    runId,
    { ...intent, status: "verified" },
    "intended",
    options.director,
  );
}
