/** Guarded pickup for Josh's standing Opus quota fallback. */
import { requireMatchingLabels, verifyAgyWorktree, verifyRunCandidate } from "./dispatch.ts";
import { requireOwnedRun } from "./authority.ts";
import { activeAssignment, reportedTurn, type RunRecord } from "./record.ts";
import { worktreeFingerprint } from "./progress.ts";
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { DirectorRefusal } from "./identity.ts";
import { chooseOpusRoute, type OpusCapacityEvidence } from "./quota.ts";
import { checkReadiness, type ReadinessSource } from "./readiness.ts";
import type { PendingReservationRef } from "./terminal_capacity.ts";
import {
  claimAssignment,
  claimRoutingLaunch,
  type DirectorOptions,
  recordAgyWorkerStart,
  recordAssignmentProgress,
  recordOutcome,
  recordOutcomeAndQuestion,
  recordRoutingIntent,
  recordRoutingReadback,
  requireRecovered,
} from "./run.ts";

export interface IssueMetadata {
  number: number;
  repository: string;
  state: string;
  title: string;
  body: string;
  author: string;
  labels: string[];
  assignees: string[];
}

/** Recheck a verified pickup and consume its owned handoff exactly once. */
export async function launchOpusFallback(
  runId: string,
  routeId: string,
  options: {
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
    launchAgy?: (
      repo: string,
      number: number,
      model: string,
      home: string,
      onStart?: (event: { sessionRef: string; model: string; cwd: string }) => Promise<void>,
    ) => Promise<import("./agy.ts").AgyOutcome>;
    verifyWorktree?: (path: string, repo: string, number: number) => Promise<boolean>;
    fingerprint?: (path: string) => Promise<string>;
  },
): Promise<unknown> {
  const { record } = await requireOwnedRun(runId, options.director);
  const intent = record.routingIntents?.find((item) => item.id === routeId);
  if (!intent) {
    throw new DirectorRefusal("conflict", "The fallback route does not belong to this run");
  }
  requireRecovered(record, intent.assignment);
  if (intent.status === "launching") {
    throw new DirectorRefusal(
      "conflict",
      "The fallback route reservation has already been consumed for launch",
    );
  }
  if (intent.status !== "verified") {
    throw new DirectorRefusal("conflict", "The fallback route has not verified its label readback");
  }
  const assignment = activeAssignment(record, intent.assignment);
  if (!assignment) {
    throw new DirectorRefusal("conflict", "The pending reservation is missing or no longer active");
  }
  if (assignment.status !== "intended") {
    throw new DirectorRefusal(
      "conflict",
      `The reservation is no longer pending launch (assignment status is ${assignment.status})`,
    );
  }
  if (assignment.handoffs.at(-1)?.id !== intent.handoffId) {
    throw new DirectorRefusal(
      "conflict",
      "The pending handoff was replaced and no longer matches the saved reservation",
    );
  }
  const expected = intent.workerLabel === "Neon"
    ? { tool: "agy", model: "gemini-4-neon-high", effort: "high" }
    : { tool: "codex", model: "gpt-6.1-terra", effort: "xhigh" };
  if (
    assignment.worker.tool !== expected.tool || assignment.worker.model !== expected.model ||
    assignment.worker.effort !== expected.effort
  ) {
    throw new DirectorRefusal("conflict", "The reserved worker does not match the route");
  }
  const pending: PendingReservationRef = {
    runId,
    key: intent.assignment,
    handoffId: intent.handoffId,
    routeId,
    worker: assignment.worker,
    reviewer: intent.reviewer,
  };
  const runPass = options.withPass ?? (<T>(fn: () => Promise<T>) => fn());
  const report = await runPass(async () => {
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
          "Opus",
        ])) !== intent.metadataDigest
    ) {
      throw new DirectorRefusal("unreadable", "The verified label or issue metadata changed");
    }
    const { route, report } = await freshRoute(options.pickup, options.director, pending);
    if (
      route.kind !== "worker" || route.model !== intent.workerLabel ||
      route.reviewer !== intent.reviewer
    ) {
      const detail = report.holdReason ?? (route.kind === "hold" ? route.reason : undefined);
      throw new DirectorRefusal(
        "conflict",
        detail
          ? `Capacity or reviewer evidence changed before launch: ${detail}`
          : "Capacity or reviewer evidence changed before launch",
      );
    }
    if (!options.beforeLaunch) {
      throw new DirectorRefusal("unreadable", "Planning and queue checks are required");
    }
    await options.beforeLaunch(
      assignment.repository,
      assignment.number,
      assignment.worker,
      pending,
    );
    return report;
  });
  const recheck = report.endUnknown
    ? async (saved: RunRecord) => {
      const { route: again } = await recheckRoute(options.pickup, report, saved, options.director);
      if (
        again.kind !== "worker" || again.model !== intent.workerLabel ||
        again.reviewer !== intent.reviewer
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The allowances no longer lead to this fallback worker and reviewer",
        );
      }
    }
    : undefined;
  await claimRoutingLaunch(runId, routeId, options.director, report, recheck);
  if (intent.workerLabel === "Terra") {
    return {
      kind: "native-handoff",
      key: intent.assignment,
      handoffId: intent.handoffId,
      model: expected.model,
      effort: expected.effort,
      taskName: await (await import("./native_handoff.ts")).nativeTaskName(
        intent.handoffId,
        assignment.repository,
        assignment.number,
        assignment.skill,
        expected.model,
        expected.effort,
      ),
      prompt: `Director handoff: ${intent.handoffId}\n$work-issue ${
        assignment.repository.split("/")[1]
      }#${assignment.number}\n\nResume the approved assignment, preserving its existing history.`,
    };
  }
  let outcome: import("./agy.ts").AgyOutcome;
  try {
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    if (!home) throw new Error("HOME is unset");
    outcome = await (options.launchAgy ?? (await import("./agy.ts")).runAgyTurn)(
      assignment.repository.split("/")[1],
      assignment.number,
      expected.model,
      home,
      async (started) => {
        if (![expected.model, "Gemini 4 Neon (High)"].includes(started.model)) {
          throw new Error("The agy worker start did not match its fallback model");
        }
        await recordAgyWorkerStart(
          runId,
          intent.assignment,
          intent.handoffId,
          started.sessionRef,
          expected.model,
          started.cwd,
          options.director,
        );
      },
    );
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  const evidence = {
    ...outcome.evidence,
    ...(outcome.evidence.reportedModel === "Gemini 4 Neon (High)"
      ? { reportedModel: expected.model }
      : {}),
    ...reportedTurn(outcome),
  };
  const recorded = await recordOutcomeAndQuestion(
    runId,
    intent.assignment,
    intent.handoffId,
    evidence,
    undefined,
    undefined,
    options.director,
  );
  let worktreeRecorded = false;
  if (
    outcome.worktree && activeAssignment(recorded, intent.assignment)?.status === "dispatched" &&
    await (options.verifyWorktree ?? verifyAgyWorktree)(
      outcome.worktree,
      assignment.repository,
      assignment.number,
    )
  ) {
    const digest = await (options.fingerprint ?? worktreeFingerprint)(outcome.worktree).catch(() =>
      undefined
    );
    await recordAssignmentProgress(runId, intent.assignment, intent.handoffId, {
      worktree: outcome.worktree,
      ...(digest ? { worktreeDigest: digest } : {}),
    }, options.director);
    worktreeRecorded = true;
  }
  return { kind: "agy-turn", outcome, worktreeRecorded };
}
export interface PickupSource {
  readIssue(repo: string, number: number): Promise<IssueMetadata>;
  capacity(pending?: PendingReservationRef): Promise<CapacityReport>;
  /** Judge an earlier report again by the allowances as they are, without saving or taking a lock. */
  recheck?(report: CapacityReport, record: RunRecord): Promise<CapacityReport>;
  /** Must use the guarded issue-edit task. */
  editLabels(repo: string, number: number, remove: string, add: string): Promise<void>;
}

export interface DecidedRoute extends PickupSource {
  /** The report that the last route was chosen by, as the allowances are now. */
  again: (record: RunRecord) => Promise<CapacityReport>;
}

/** Choose routes by `source`, and remember the last report so that it can be judged again. */
export function decidedRoute(source: PickupSource): DecidedRoute {
  let last: CapacityReport | undefined;
  return {
    ...source,
    capacity: async (pending) => last = await source.capacity(pending),
    again: async (record) => {
      if (!last) {
        throw new DirectorRefusal("unreadable", "The fallback route cannot be judged again");
      }
      return source.recheck ? await source.recheck(last, record) : await source.capacity();
    },
  };
}

/** The source must verify the provider result or direct operator message before returning it. */
export interface CapacityReport {
  evidence: OpusCapacityEvidence;
  sourceRef: string;
  observedAt: string;
  validUntil: string;
  /** An exhaustion behind it has no known end, so it has to be read again after slow steps. */
  endUnknown?: true;
  holdReason?: string;
  /** What the work and its review were assessed to need, when the assessment gave amounts. */
  minimums?: Partial<Record<"codex" | "agy-gemini", number>>;
  /** The whole saved assessment behind the amounts, and when it expires. */
  assessment?: { saved: string; validUntil: string };
}

function checkReport(report: CapacityReport, options?: DirectorOptions) {
  const now = (options?.now?.() ?? new Date()).getTime();
  const observed = Date.parse(report?.observedAt), expiry = Date.parse(report?.validUntil);
  if (
    !report || typeof report.sourceRef !== "string" || !report.sourceRef.trim() ||
    !Number.isFinite(now) || !Number.isFinite(observed) || !Number.isFinite(expiry) ||
    observed > now || expiry <= now || expiry <= observed
  ) {
    throw new DirectorRefusal("unreadable", "Capacity evidence is missing or stale");
  }
  return { route: chooseOpusRoute(report.evidence), report };
}

export async function freshRoute(
  source: PickupSource,
  options?: DirectorOptions,
  pending?: PendingReservationRef,
) {
  return checkReport(await source.capacity(pending), options);
}

/** Recheck an earlier route against live allowances after the run was saved, without taking locks. */
export async function recheckRoute(
  source: PickupSource,
  report: CapacityReport,
  saved: RunRecord,
  options?: DirectorOptions,
) {
  const latest = source.recheck ? await source.recheck(report, saved) : await source.capacity();
  return checkReport(latest, options);
}

export function normalized(issue: IssueMetadata, labels = issue.labels): string {
  return JSON.stringify({
    number: issue.number,
    repository: issue.repository.toLowerCase(),
    state: issue.state,
    title: issue.title,
    body: issue.body,
    author: issue.author,
    labels: [...labels].sort(),
    assignees: [...issue.assignees].sort(),
  });
}
export async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function validateIssue(issue: IssueMetadata, repo: string, number: number): void {
  if (
    !issue || issue.number !== number || issue.repository?.toLowerCase() !== repo.toLowerCase() ||
    issue.state !== "OPEN" ||
    typeof issue.title !== "string" || typeof issue.body !== "string" ||
    typeof issue.author !== "string" ||
    !Array.isArray(issue.labels) || issue.labels.some((label) => typeof label !== "string") ||
    !Array.isArray(issue.assignees) || issue.assignees.some((name) => typeof name !== "string")
  ) throw new Error("Issue metadata is unreadable");
}

/** Reserve one new issue, change its model through the guarded editor, and verify complete readback. */
export async function prepareOpusFallback(
  runId: string,
  repo: string,
  number: number,
  options: {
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
  },
): Promise<
  { key: string; handoffId: string; routeId: string; model: "Neon" | "Terra"; reviewer: string }
> {
  if (repo.split("/")[0].toLowerCase() !== "webjamapps") {
    throw new DirectorRefusal("conflict", "Unsupported repository owner");
  }
  const check = async (pending?: PendingReservationRef) => {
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
      workerLabel: "Opus",
      fableChosen: false,
    });
    if (!readiness.eligible) throw new DirectorRefusal("conflict", readiness.reason);
    requireMatchingLabels(labels, readiness.labels);
    const issue = await options.pickup.readIssue(repo, number);
    validateIssue(issue, repo, number);
    const models = options.readiness.modelLabels();
    if (
      issue.labels.filter((label) => models.has(label)).length !== 1 ||
      !issue.labels.includes("Opus")
    ) {
      throw new DirectorRefusal("conflict", "The current model assignment is not solely Opus");
    }
    const { route, report } = await freshRoute(options.pickup, options.director, pending);
    if (route.kind !== "worker" || route.model === "Opus") {
      throw new DirectorRefusal(
        "conflict",
        route.kind === "hold"
          ? (report.holdReason ?? route.reason)
          : "Opus remains the selected worker",
      );
    }
    if (!options.beforeLaunch) {
      throw new DirectorRefusal("unreadable", "Planning and queue checks are required");
    }
    await options.beforeLaunch(
      repo,
      number,
      route.model === "Neon"
        ? { tool: "agy", model: "gemini-4-neon-high", effort: "high" }
        : { tool: "codex", model: "gpt-6.1-terra", effort: "xhigh" },
      pending,
    );
    return { issue, route: { ...route, model: route.model as "Neon" | "Terra" }, report };
  };
  const runPass = options.withPass ?? (<T>(fn: () => Promise<T>) => fn());
  const initial = await runPass(() => check(undefined));
  const worker = initial.route.model === "Neon"
    ? { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" }
    : { tool: "codex" as const, model: "gpt-6.1-terra", effort: "xhigh" };
  const claim = await claimAssignment(runId, {
    repository: repo,
    number,
    skill: "work-issue",
    worker,
    selectionReason:
      `Opus quota fallback to ${initial.route.model}; independent reviewer ${initial.route.reviewer}`,
  }, { ...options.director, requireCandidate: true });
  const pending: PendingReservationRef = {
    runId,
    key: claim.key,
    handoffId: claim.handoffId,
    worker,
    reviewer: initial.route.reviewer,
  };
  const routeId = crypto.randomUUID();
  let editAttempted = false;
  try {
    const current = await runPass(() => check(pending));
    if (
      normalized(current.issue) !== normalized(initial.issue) ||
      current.route.model !== initial.route.model ||
      current.route.reviewer !== initial.route.reviewer
    ) {
      throw new DirectorRefusal(
        "conflict",
        "Assignment, capacity or reviewer changed before pickup",
      );
    }
    const saved = await recordRoutingIntent(runId, {
      id: routeId,
      assignment: claim.key,
      handoffId: claim.handoffId,
      originalLabel: "Opus",
      workerLabel: initial.route.model,
      reviewer: initial.route.reviewer,
      metadataDigest: await digest(normalized(current.issue)),
      capacitySourceRef: current.report.sourceRef,
      capacityObservedAt: current.report.observedAt,
      capacityValidUntil: current.report.validUntil,
      status: "intended",
      recordedAt: (options.director?.now?.() ?? new Date()).toISOString(),
    }, options.director);
    editAttempted = true;
    const intent = saved.routingIntents!.find((item) => item.id === routeId)!;
    await applyRoute(runId, intent, repo, number, options, true, current.report);
  } catch (error) {
    if (!editAttempted) {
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
  return {
    key: claim.key,
    handoffId: claim.handoffId,
    routeId,
    model: initial.route.model,
    reviewer: initial.route.reviewer,
  };
}

/** Production GitHub reads and guarded label edit. The caller supplies independently verified capacity. */
export function githubPickup(home: string, capacity: PickupSource["capacity"]): PickupSource {
  return {
    capacity,
    async readIssue(repo, number) {
      const result = await new Deno.Command("gh", {
        args: ["api", `repos/${repo}/issues/${number}`],
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!result.success) throw new Error("Issue read failed");
      const value = JSON.parse(new TextDecoder().decode(result.stdout));
      if (
        value.number !== number || typeof value.repository_url !== "string" ||
        value.repository_url.toLowerCase() !==
          `https://api.github.com/repos/${repo}`.toLowerCase() ||
        !Array.isArray(value.labels) || !Array.isArray(value.assignees) ||
        typeof value.user?.login !== "string"
      ) throw new Error("Issue response is invalid");
      const labels = value.labels.map((item: unknown) => {
        if (
          !item || typeof item !== "object" || typeof (item as { name?: unknown }).name !== "string"
        ) throw new Error("Invalid label");
        return (item as { name: string }).name;
      });
      const assignees = value.assignees.map((item: unknown) => {
        if (
          !item || typeof item !== "object" ||
          typeof (item as { login?: unknown }).login !== "string"
        ) throw new Error("Invalid assignee");
        return (item as { login: string }).login;
      });
      return {
        number,
        repository: repo,
        state: String(value.state).toUpperCase(),
        title: value.title,
        body: value.body,
        author: value.user.login,
        labels,
        assignees,
      };
    },
    async editLabels(repo, number, remove, add) {
      const result = await new Deno.Command("deno", {
        args: [
          "task",
          "--config",
          `${home}/WebJamApps/web-jam-tools/deno.json`,
          "edit-issue",
          "--repo",
          repo,
          "--issue",
          String(number),
          "--remove-label",
          remove,
          "--add-label",
          add,
        ],
        stdout: "null",
        stderr: "null",
      }).output();
      if (!result.success) throw new Error("Guarded issue edit failed");
    },
  };
}

/** Serialize the last live read, possible edit and readback with the run transition. */
async function applyRoute(
  runId: string,
  intent: import("./record.ts").RoutingIntent,
  repo: string,
  number: number,
  options: { pickup: PickupSource; director?: DirectorOptions },
  mayEdit: boolean,
  report?: CapacityReport,
) {
  const read = async () => {
    const issue = await options.pickup.readIssue(repo, number);
    validateIssue(issue, repo, number);
    return issue;
  };
  const matches = async (issue: IssueMetadata) =>
    issue.labels.filter((label) => label === intent.workerLabel).length === 1 &&
    await digest(
        normalized(issue, [
          ...issue.labels.filter((label) => label !== intent.workerLabel),
          "Opus",
        ]),
      ) === intent.metadataDigest;
  await recordRoutingReadback(
    runId,
    intent,
    async () => {
      const live = await read();
      if (await matches(live)) return;
      if (!mayEdit || await digest(normalized(live)) !== intent.metadataDigest) {
        throw new DirectorRefusal(
          "unreadable",
          "The label edit outcome or issue metadata is ambiguous",
        );
      }
      const validUntil = Date.parse(report?.validUntil ?? intent.capacityValidUntil);
      const now = Date.parse((options.director?.now?.() ?? new Date()).toISOString());
      if (!(now < validUntil)) {
        throw new DirectorRefusal(
          "conflict",
          "The decision that chose this worker expired before the label edit",
          "launch-stale",
        );
      }
      await options.pickup.editLabels(repo, number, "Opus", intent.workerLabel);
      if (!await matches(await read())) {
        throw new DirectorRefusal(
          "unreadable",
          "The complete label and metadata readback did not match",
        );
      }
    },
    options.director,
    mayEdit ? report : undefined,
  );
}

/** Reconcile an interrupted label write by reading the live issue before considering a retry. */
export async function reconcileOpusFallback(
  runId: string,
  routeId: string,
  options: {
    readiness: ReadinessSource;
    discover?: DiscoveryProducer;
    beforeLaunch?: (
      repository: string,
      number: number,
      worker: import("./record.ts").WorkerRef,
      pending?: PendingReservationRef,
    ) => Promise<void>;
    pickup: PickupSource;
    director?: DirectorOptions;
  },
): Promise<void> {
  const { record } = await requireOwnedRun(runId, options.director);
  const intent = record.routingIntents?.find((item) => item.id === routeId);
  if (!intent) {
    throw new DirectorRefusal("conflict", "The fallback route does not belong to this run");
  }
  requireRecovered(record, intent.assignment);
  if (intent.status === "verified") {
    throw new DirectorRefusal("conflict", "The fallback route is already verified");
  }
  if (intent.status === "launching") {
    throw new DirectorRefusal(
      "conflict",
      "The fallback route reservation has already been consumed for launch",
    );
  }
  const assignment = activeAssignment(record, intent.assignment);
  if (!assignment) {
    throw new DirectorRefusal("conflict", "The pending reservation is missing or no longer active");
  }
  if (assignment.status !== "intended") {
    throw new DirectorRefusal(
      "conflict",
      `The reservation is no longer pending launch (assignment status is ${assignment.status})`,
    );
  }
  if (assignment.handoffs.at(-1)?.id !== intent.handoffId) {
    throw new DirectorRefusal(
      "conflict",
      "The pending handoff was replaced and no longer matches the saved reservation",
    );
  }
  const expected = intent.workerLabel === "Neon"
    ? { tool: "agy", model: "gemini-4-neon-high", effort: "high" }
    : { tool: "codex", model: "gpt-6.1-terra", effort: "xhigh" };
  if (
    assignment.worker.tool !== expected.tool || assignment.worker.model !== expected.model ||
    assignment.worker.effort !== expected.effort
  ) {
    throw new DirectorRefusal("conflict", "The reserved worker does not match the route");
  }
  const issue = await options.pickup.readIssue(assignment.repository, assignment.number);
  validateIssue(issue, assignment.repository, assignment.number);
  const reversed = [...issue.labels.filter((label) => label !== intent.workerLabel), "Opus"];
  if (
    issue.labels.filter((label) => label === intent.workerLabel).length === 1 &&
    await digest(normalized(issue, reversed)) === intent.metadataDigest
  ) {
    await applyRoute(runId, intent, assignment.repository, assignment.number, options, false);
    return;
  }
  if (await digest(normalized(issue)) !== intent.metadataDigest) {
    throw new DirectorRefusal(
      "unreadable",
      "The label edit outcome or issue metadata is ambiguous",
    );
  }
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
    workerLabel: "Opus",
    fableChosen: false,
  });
  if (!readiness.eligible) throw new DirectorRefusal("conflict", readiness.reason);
  requireMatchingLabels(labels, readiness.labels);
  const pending: PendingReservationRef = {
    runId,
    key: intent.assignment,
    handoffId: intent.handoffId,
    routeId,
    worker: assignment.worker,
    reviewer: intent.reviewer,
  };
  const { route, report } = await freshRoute(options.pickup, options.director, pending);
  if (
    route.kind !== "worker" || route.model !== intent.workerLabel ||
    route.reviewer !== intent.reviewer
  ) {
    const detail = report.holdReason ?? (route.kind === "hold" ? route.reason : undefined);
    throw new DirectorRefusal(
      "conflict",
      detail
        ? `Capacity or reviewer evidence changed before retry: ${detail}`
        : "Capacity or reviewer evidence changed before retry",
    );
  }
  if (options.beforeLaunch) {
    await options.beforeLaunch(
      assignment.repository,
      assignment.number,
      assignment.worker,
      pending,
    );
  }
  await applyRoute(runId, intent, assignment.repository, assignment.number, options, true, report);
}
