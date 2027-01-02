/** Bind planning judgments to freshly inspected issue and existing-work evidence. */
import { codexOverride, readLaunchReservations } from "./codex_reservation_override.ts";
import { reviewerAllowanceFor } from "./capacity_plan.ts";
import { join } from "@std/path";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { assessmentProvenance, requireOwnedRun } from "./authority.ts";
import { savedLinks } from "./issue_pr_links.ts";
import {
  type DirectorIssue,
  issueKey,
  validateOperationalSnapshot,
  withOperationalBlockers,
} from "./discovery.ts";
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { availableReviewer, launchLabel } from "./launch_models.ts";
import { checkIssueEligibility } from "./eligibility.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import { CLAUDE_WINDOWS_REQUIRED, readClaudeCapacity } from "./claude_capacity.ts";
import { readCodexBalances, readCodexSnapshot } from "./codex_capacity.ts";
import { DirectorRefusal } from "./identity.ts";
import {
  type Allowance,
  type CapacityReading,
  exhaustionEnd,
  inspectOperatorCapacity,
  type OperatorCapacityState,
  type ProviderReading,
} from "./operator_capacity.ts";
import { readAgyBalances } from "./quota.ts";
import { type NativeListing, readNativeListing } from "./native_capacity.ts";
import { pairAvailable, type PlanChoice, type PlanEvidence } from "./plan.ts";
import {
  type AllowanceFitEvaluation,
  codexWindowLabel,
  countTerminalLiveJobs,
  DIRECTOR_TERMINAL_LIMIT,
  evaluateAllowanceFit,
  nativeWorkersToListing,
  type PendingReservationRef,
  readExternalLocalJobs,
  readReservedAllowances,
  resolveTerminalOriginDetail,
  siblingNativeJobs,
  verifyPendingClaimNotRunning,
  verifyPendingReservation,
} from "./terminal_capacity.ts";
import {
  classifyIssuePullRequests,
  createPrHistoryReader,
  historyRepositories,
  type PrHistoryReader,
  type PrHistorySummary,
  safeHistoryError,
} from "./pr_history.ts";
import { githubExistingBranches, hasPostMergeManualStep } from "./readiness.ts";
import { type NeonExclusion, neonExclusion } from "./neon_exclusion.ts";
import { modelIdentity } from "./model_identity.ts";
import { allowanceForWorker, isActive, type WorkerTool } from "./record.ts";
import { type DirectorOptions, updateRun } from "./run.ts";
import { listRuns } from "./store.ts";
import { discoveryScopeFor, restrictionAllows, workerRestriction } from "./urgent_selection.ts";
import { digest as issueDigest, normalized, type PickupSource, validateIssue } from "./routing.ts";

export interface Judgment {
  key: string;
  worker: string;
  tool: WorkerTool;
  effort: string;
  reviewer: string;
  minutes: number;
  uncertain: boolean;
  fitsCapacity: boolean;
}
interface PlanJudgments {
  digest: string;
  places: number;
  choices: Judgment[];
  minimums: Partial<Record<Allowance, number>>;
}
interface SavedJudgments extends PlanJudgments {
  sessionId: string;
}
export interface IssueWorkEvidence {
  state: "clean" | "active" | "history" | "unreadable";
  pulls?: PrHistorySummary[];
  failure?: string;
}
export interface PlanSource {
  /** A positive clean result means no existing branch, open work or historical related PR. */
  inspect(issue: DirectorIssue): Promise<"clean" | "active" | "history">;
  /** Rich inspection preserving PR repository, number, state, branch and head commit, and isolating read failures. */
  inspectWork?(
    issue: DirectorIssue,
    repositories?: string[],
    required?: string[],
  ): Promise<IssueWorkEvidence>;
  nativeWorkers?(sessionId: string, options: DirectorOptions): Promise<string[]>;
  nativeListing?(sessionId: string, options: DirectorOptions): Promise<NativeListing>;
  capacities?(runId: string, options: DirectorOptions): Promise<PlanningCapacities>;
}

export type PlanningCapacities = Record<
  Allowance,
  CapacityReading & { remaining: number[]; windowLabels?: string[] }
>;

function canonicalSnapshot(snapshot: import("./discovery.ts").DiscoverySnapshot) {
  const issues = (items: DirectorIssue[]) =>
    items.map((item) => ({ ...item, labels: [...item.labels].sort() }));
  return {
    ...snapshot,
    selected: issues(snapshot.selected),
    issues: issues(snapshot.issues),
    dependencyClear: issues(snapshot.dependencyClear),
    unverified: issues(snapshot.unverified),
  };
}

async function planDigest(value: {
  runId: string;
  provenance: unknown;
  scope: unknown;
  snapshot: import("./discovery.ts").DiscoverySnapshot;
  work: unknown;
  nativeDigest: string;
  capacities: PlanningCapacities;
  neonExclusion?: NeonExclusion;
  invocation: string;
}) {
  const names: Allowance[] = ["codex", "claude-code", "agy-gemini", "agy-claude-gpt"];
  return await invocationDigest(JSON.stringify({
    runId: value.runId,
    provenance: value.provenance,
    scope: value.scope,
    snapshot: canonicalSnapshot(value.snapshot),
    work: value.work,
    nativeDigest: value.nativeDigest,
    capacityStates: Object.fromEntries(names.map((name) => [name, value.capacities[name].status])),
    neonExclusion: value.neonExclusion,
    arguments: value.invocation,
  }));
}

/** Treat an excluded provider as unmeasured in this decision. Never change its stored reading. */
export function withoutGemini(capacities: PlanningCapacities): PlanningCapacities {
  return {
    codex: capacities.codex,
    "claude-code": capacities["claude-code"],
    "agy-claude-gpt": capacities["agy-claude-gpt"],
    "agy-gemini": { status: "unknown", remaining: [] },
  };
}

export async function planningCapacities(
  runId: string,
  options: DirectorOptions,
  skipGemini = false,
): Promise<PlanningCapacities> {
  const [claude, codex, agy, reports] = await Promise.all([
    readClaudeCapacity(options),
    readCodexBalances(options),
    // The agy command queries both groups at once. Do not invoke it for an excluded provider.
    skipGemini ? undefined : readAgyBalances(options.now?.(), options.env),
    Promise.all(
      (["codex", "claude-code", "agy-gemini", "agy-claude-gpt"] as const).map((name) =>
        skipGemini && name === "agy-gemini"
          ? { status: "none" as const }
          : inspectOperatorCapacity(runId, name, options)
      ),
    ),
  ]);
  const merge = (
    reading: ProviderReading,
    report: OperatorCapacityState,
    remaining: number[],
    provider = reading.status,
  ) => ({
    status: provider === "exhausted" || report.status === "exhausted"
      ? "exhausted" as const
      : report.invalid
      ? "unknown" as const
      : report.expired
      ? (provider === "available" ? "available" as const : "unknown" as const)
      : provider === "available" || report.status === "available"
      ? "available" as const
      : "unknown" as const,
    remaining,
    ...exhaustionEnd(reading, report),
  });
  const windows = (value: { weekly?: number; fiveHour?: number }) =>
    value.weekly === undefined || value.fiveHour === undefined
      ? []
      : [value.weekly, value.fiveHour];
  return {
    codex: merge(codex, reports[0], codex.remaining),
    "claude-code": merge(claude, reports[1], claude.remaining),
    "agy-gemini": agy
      ? merge(agy.gemini, reports[2], windows(agy.gemini))
      : { status: "unknown", remaining: [] },
    "agy-claude-gpt": agy
      ? merge(agy.claude, reports[3], windows(agy.claude))
      : merge({ status: "unknown" }, reports[3], []),
  };
}

/** Check historical PRs as well as existing branches: unknown prior contributors must hold. */
export function githubPlanSource(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
  history?: ((repo: string) => Promise<unknown>) | PrHistoryReader,
  existing: (directory: string, repo: string, number: number) => Promise<boolean> = (
    directory,
    repo,
    number,
  ) => githubExistingBranches(directory)(repo, number),
): PlanSource {
  // This source is scoped to one pass, so all issues in a repository share one fresh read.
  const reader = history && typeof history === "object" ? history : createPrHistoryReader(history);
  const branchChecks = new Map<string, Promise<boolean>>();
  function checkBranch(repoDir: string, repo: string, number: number): Promise<boolean> {
    const key = issueKey({ repo, number });
    let pending = branchChecks.get(key);
    if (!pending) {
      pending = existing(repoDir, repo, number);
      branchChecks.set(key, pending);
    }
    return pending;
  }
  async function inspectRaw(
    issue: DirectorIssue,
    repositories = [issue.ref.repo],
    required: string[] = [],
  ): Promise<{ state: "clean" | "active" | "history"; pulls: PrHistorySummary[] }> {
    const home = env("HOME");
    if (!home || issue.ref.repo.split("/")[0].toLowerCase() !== "webjamapps") {
      throw new Error("Repository is unavailable");
    }
    const repoDir = join(home, "WebJamApps", issue.ref.repo.split("/")[1]);
    const [entries, hasBranch] = await Promise.all([
      Promise.all(repositories.map(async (repo) => {
        try {
          return await reader.read(repo);
        } catch (error) {
          // A failed repository holds its own issues without blocking independent work.
          if (
            repo.toLowerCase() === issue.ref.repo.toLowerCase() ||
            required.some((name) => name.toLowerCase() === repo.toLowerCase())
          ) throw error;
          return [];
        }
      })),
      checkBranch(repoDir, issue.ref.repo, issue.ref.number),
    ]);
    const classified = classifyIssuePullRequests(entries.flat(), issue.ref.repo, issue.ref.number);
    return hasBranch ? { state: "active", pulls: classified.pulls } : classified;
  }
  return {
    async inspect(issue) {
      return (await inspectRaw(issue)).state;
    },
    async inspectWork(issue, repositories, required) {
      try {
        const result = await inspectRaw(issue, repositories, required);
        return result.pulls.length ? result : { state: result.state };
      } catch (error) {
        return { state: "unreadable", failure: safeHistoryError(issue.ref.repo, error) };
      }
    },
  };
}

export function modelLabel(choice: Judgment): string | undefined {
  if (choice.tool === "agy" && choice.effort !== "high") return undefined;
  return launchLabel(choice.tool, choice.worker);
}

function eligibleChoice(
  issue: DirectorIssue,
  choice: Judgment,
  capacities: PlanningCapacities,
  stale?: {
    key: string;
    oldLabel: string;
    workerLabel: string;
    worker: string;
    tool: string;
    effort: string;
    reviewer: string;
    planDigest: string;
    sessionId: string;
    validUntil: string;
  },
  planDigest?: string,
  sessionId?: string,
  now = new Date(),
  exclusion?: NeonExclusion,
): boolean {
  const label = modelLabel(choice);
  if (
    exclusion?.provider && (label === "Neon" || label === "Helium" ||
      reviewerAllowanceFor(choice.reviewer) === "agy-gemini")
  ) return false;
  if (!label) return false;
  if (checkIssueEligibility(issue.labels, loadModelLabels(), label, false).eligible) return true;
  const labels = issue.labels.filter((item) => loadModelLabels().has(item));
  if (
    stale && stale.key === issueKey(issue.ref) && stale.planDigest === planDigest &&
    stale.sessionId === sessionId && Date.parse(stale.validUntil) > now.getTime() &&
    labels.length === 1 && labels[0] === stale.oldLabel && label === stale.workerLabel &&
    choice.worker === stale.worker && choice.tool === stale.tool &&
    choice.effort === stale.effort &&
    choice.reviewer === stale.reviewer
  ) return true;
  return labels.length === 1 && labels[0] === "Opus" && ["Neon", "Terra"].includes(label) &&
    capacities["claude-code"].status === "exhausted" &&
    (label !== "Terra" || ((!!exclusion || capacities["agy-gemini"].status === "exhausted") &&
      choice.effort === "xhigh" && modelIdentity(choice.reviewer) === "astra"));
}

async function readPlanNativeListing(
  sessionId: string,
  source: PlanSource,
  options: DirectorOptions,
): Promise<NativeListing> {
  if (source.nativeListing) return await source.nativeListing(sessionId, options);
  if (source.nativeWorkers) {
    return nativeWorkersToListing(await source.nativeWorkers(sessionId, options));
  }
  if (options.readNativeListing) return await options.readNativeListing(sessionId, options);
  return await readNativeListing(sessionId, options);
}

async function nativeListingDigest(listing: NativeListing): Promise<string> {
  const entries = Object.entries(listing)
    .filter(([name, status]) => name !== "/root" && (status === "running" || status === "idle"))
    .sort(([a], [b]) => a.localeCompare(b));
  return await invocationDigest(JSON.stringify(entries));
}

/** How many more assignments this allowance covers. Undefined when no window was measured. */
function allowanceRoom(
  allowance: Allowance,
  capacities: PlanningCapacities,
  minimums: Partial<Record<Allowance, number>>,
  reserved: {
    counts: Record<Allowance, number>;
    minimums: Record<Allowance, number>;
    unsized: Record<Allowance, number>;
  },
  windowLabels?: string[],
): number | undefined {
  const cap = capacities[allowance];
  if (cap.status === "exhausted") return 0;
  if (cap.status === "available") {
    const fit = evaluateAllowanceFit({
      allowance,
      status: cap.status,
      remaining: cap.remaining,
      windowLabels: windowLabels ?? cap.windowLabels,
      activeReserved: reserved.minimums[allowance],
      activeCount: reserved.counts[allowance],
      unsized: reserved.unsized[allowance],
      required: minimums[allowance],
    });
    if (!fit.fits) return 0;
  }
  const req = minimums[allowance];
  if (
    cap.status === "available" && cap.remaining.length > 0 && typeof req === "number" && req > 0
  ) {
    const minAvail = Math.min(
      ...cap.remaining.map((amount) => amount - (reserved.minimums[allowance] ?? 0)),
    );
    return Math.max(0, Math.floor((minAvail + 1e-9) / req));
  }
  return undefined;
}

function validInput(input: unknown): input is PlanJudgments {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",") !== "choices,digest,minimums,places" ||
    typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest) ||
    !Number.isSafeInteger(value.places) || (value.places as number) < 0 ||
    (value.places as number) > DIRECTOR_TERMINAL_LIMIT ||
    !Array.isArray(value.choices) || value.choices.length > 1000 ||
    !value.minimums || typeof value.minimums !== "object" || Array.isArray(value.minimums) ||
    Object.entries(value.minimums).some(([key, amount]) =>
      !["codex", "claude-code", "agy-gemini", "agy-claude-gpt"].includes(key) ||
      typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > 1
    )
  ) return false;
  return value.choices.every((raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const choice = raw as Record<string, unknown>;
    return Object.keys(choice).sort().join(",") ===
        "effort,fitsCapacity,key,minutes,reviewer,tool,uncertain,worker" &&
      typeof choice.key === "string" && typeof choice.worker === "string" &&
      typeof choice.tool === "string" &&
      typeof choice.effort === "string" && typeof choice.reviewer === "string" &&
      typeof choice.minutes === "number" && Number.isFinite(choice.minutes) && choice.minutes > 0 &&
      choice.minutes <= 100000 &&
      typeof choice.uncertain === "boolean" && typeof choice.fitsCapacity === "boolean";
  });
}

export async function challengePlan(
  runId: string,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
  source: PlanSource = githubPlanSource(options.env),
) {
  const { identity, record } = await requireOwnedRun(runId, options);
  if (record.scope.kind === "prs") throw new Error("PR runs do not have an issue plan");
  const scope = withOperationalBlockers(
    discoveryScopeFor(record.scope, record.approvals),
    record.operationalBlockers,
  );
  const snapshot = await discover(scope);
  if (scope.operationalBlockers?.length || snapshot.operationalDependencies?.length) {
    const issueMap = new Map(snapshot.issues.map((issue) => [issueKey(issue.ref), issue]));
    const reachable = new Set(snapshot.selected.map((issue) => issueKey(issue.ref)));
    const edges = [
      ...snapshot.children.map((edge) => ({
        from: issueKey(edge.parent),
        to: issueKey(edge.child),
      })),
      ...snapshot.dependencies.map((edge) => ({
        from: issueKey(edge.issue),
        to: issueKey(edge.blockedBy),
      })),
    ];
    let grew = true;
    while (grew) {
      grew = false;
      for (const edge of edges) {
        if (reachable.has(edge.from) && !reachable.has(edge.to)) {
          reachable.add(edge.to);
          grew = true;
        }
      }
    }
    validateOperationalSnapshot(scope, snapshot, issueMap, reachable);
  }
  const relevant = snapshot.issues.filter((issue) =>
    issue.state === "open" && !issue.epic &&
    !(issue.labels.some((label) => label.toLowerCase() === "josh") &&
      !hasPostMergeManualStep(issue.body))
  );
  const links = savedLinks(record);
  const repositories = historyRepositories(record.scope.repository, [
    ...relevant.map((issue) => issue.ref),
    ...links.map((link) => ({ repo: link.repository })),
  ]);
  const work: Array<{
    key: string;
    state: "clean" | "active" | "history" | "unreadable";
    pulls?: PrHistorySummary[];
    failure?: string;
  }> = [];
  for (let index = 0; index < relevant.length; index += 4) {
    work.push(
      ...await Promise.all(
        relevant.slice(index, index + 4).map(async (issue) => {
          const key = issueKey(issue.ref);
          const linked = links.filter((link) => link.issues.some((ref) => issueKey(ref) === key));
          const pending = linked.find((link) => link.unverified);
          if (pending) {
            return {
              key,
              state: "unreadable" as const,
              failure: "The saved PR link needs verification",
            };
          }
          if (source.inspectWork) {
            const inspected = await source.inspectWork(
              issue,
              repositories,
              linked.map((link) => link.repository),
            );
            return {
              key,
              state: inspected.state,
              ...(inspected.pulls?.length ? { pulls: inspected.pulls } : {}),
              ...(inspected.failure ? { failure: inspected.failure } : {}),
            };
          }
          return { key, state: await source.inspect(issue) };
        }),
      ),
    );
  }
  if (work.some((item) => !["clean", "active", "history", "unreadable"].includes(item.state))) {
    throw new Error("Work evidence is incomplete");
  }
  const failures = new Map<string, { repository: string; reason: string }>();
  for (const item of work) {
    if (item.state !== "unreadable") continue;
    const repo = relevant.find((issue) => issueKey(issue.ref) === item.key)?.ref.repo ?? item.key;
    const reason = item.failure ?? `PR history is unavailable for ${repo}`;
    failures.set(`${repo.toLowerCase()}\0${reason}`, { repository: repo, reason });
  }
  const provenance = assessmentProvenance(record);
  const call = await (options.readInvocation ?? readDirectorInvocation)(identity, options);
  const nativeListing = await readPlanNativeListing(identity.sessionId, source, options);
  const exclusion = await neonExclusion(record, options);
  const raw = await (source.capacities ?? planningCapacities)(runId, options, exclusion?.provider);
  const capacities = exclusion?.provider ? withoutGemini(raw) : raw;
  const names: Allowance[] = ["codex", "claude-code", "agy-gemini", "agy-claude-gpt"];
  if (
    !capacities || names.some((name) =>
      !capacities[name] ||
      !["available", "exhausted", "unknown"].includes(capacities[name].status) ||
      !Array.isArray(capacities[name].remaining) || capacities[name].remaining.some((amount) =>
        typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 1
      )
    )
  ) throw new Error("Allowance evidence is malformed");
  const nativeDigest = await nativeListingDigest(nativeListing);
  const restriction = workerRestriction(record.scope);
  const digest = await planDigest({
    runId,
    provenance,
    scope,
    snapshot,
    work,
    nativeDigest,
    capacities,
    neonExclusion: exclusion,
    invocation: call.arguments,
  });
  const allRuns = await listRuns(options);
  if (allRuns.some((item) => "unreadable" in item)) {
    throw new Error("A Director run is unreadable");
  }
  const runRecords = allRuns.flatMap((item) => "record" in item ? [item.record] : []);
  const terminalResolution = await resolveTerminalOriginDetail(options, "capacity");
  const currentTerminal = terminalResolution.origin;
  const externalJobs = [
    ...await readExternalLocalJobs(currentTerminal, options),
    ...await siblingNativeJobs(terminalResolution, runRecords),
  ];
  const terminalCapacity = await countTerminalLiveJobs({
    options,
    currentTerminal,
    terminalOriginFailure: terminalResolution.failureReason,
    capacityBlocked: terminalResolution.capacityBlocked,
    coordinatorSessionId: identity.sessionId,
    runs: runRecords,
    nativeListing,
    externalJobs,
    budget: DIRECTOR_TERMINAL_LIMIT,
  });
  const activeReservations = (await readReservedAllowances({
    coordinatorSessionId: identity.sessionId,
    runs: runRecords,
    nativeListing,
    externalJobs,
  })).counts;
  const liveNativeCount =
    Object.entries(nativeListing).filter(([name, status]) =>
      name !== "/root" && (status === "running" || status === "idle")
    ).length;
  return {
    runId,
    provenance,
    scope,
    ...(restriction ? { workerRestriction: restriction } : {}),
    ...(exclusion ? { neonExclusion: exclusion } : {}),
    snapshot,
    work,
    ...(failures.size ? { historyFailures: [...failures.values()] } : {}),
    nativeWorkers: liveNativeCount,
    nativeDigest,
    capacities,
    activeReservations,
    codexOverrideUntil: (await codexOverride(record, options))?.expiresAt,
    terminalCapacity: {
      limit: terminalCapacity.limit,
      occupied: terminalCapacity.occupied,
      confirmedLocal: terminalCapacity.jobs.length,
      possibleLocal: terminalCapacity.uncertainJobs.length,
      remaining: terminalCapacity.remaining,
      elsewhereCount: terminalCapacity.elsewhereCount,
      finishedClaimCount: terminalCapacity.finishedClaimCount,
      ...(terminalCapacity.originFailure ? { originFailure: terminalCapacity.originFailure } : {}),
      ...(terminalCapacity.waitReason ? { waitReason: terminalCapacity.waitReason } : {}),
    },
    invocation: call.arguments,
    digest,
  };
}

/** Carry a plan across only the exact verified standing Opus label correction. */
export async function refreshRoutedPlan(
  runId: string,
  routeId: string,
  pickup: PickupSource,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
  source: PlanSource = githubPlanSource(options.env),
  kind: "fallback" | "stale" = "fallback",
): Promise<void> {
  const { record } = await requireOwnedRun(runId, options);
  const intent = kind === "fallback"
    ? record.routingIntents?.find((item) => item.id === routeId)
    : record.staleIntents?.find((item) => item.id === routeId);
  if (kind === "fallback") {
    if (!intent) {
      throw new DirectorRefusal("conflict", "The fallback route does not belong to this run");
    }
    if (intent.status === "launching") {
      throw new DirectorRefusal(
        "conflict",
        "The fallback route reservation has already been consumed for launch",
      );
    }
    if (intent.status !== "verified") {
      throw new DirectorRefusal(
        "conflict",
        "The fallback route has not verified its label readback",
      );
    }
    const active = record.assignments.find((item) =>
      isActive(item) && item.key.toLowerCase() === intent.assignment.toLowerCase()
    );
    if (!active) {
      throw new DirectorRefusal(
        "conflict",
        "The pending reservation is missing or no longer active",
      );
    }
    if (active.status !== "intended") {
      throw new DirectorRefusal(
        "conflict",
        `The reservation is no longer pending launch (assignment status is ${active.status})`,
      );
    }
    if (active.handoffs.at(-1)?.id !== intent.handoffId) {
      throw new DirectorRefusal(
        "conflict",
        "The pending handoff was replaced and no longer matches the saved reservation",
      );
    }
  }
  const assignment = intent &&
    record.assignments.find((item) =>
      item.key === intent.assignment && item.status === "intended" &&
      item.handoffs.at(-1)?.id === intent.handoffId
    );
  const saved = record.planJudgments as SavedJudgments | undefined;
  if (
    !intent || intent.status !== "verified" || !assignment || !saved ||
    saved.sessionId !== record.coordinator.sessionId ||
    !validInput({
      digest: saved.digest,
      places: saved.places,
      choices: saved.choices,
      minimums: saved.minimums,
    })
  ) throw new Error("The verified fallback plan is unavailable");
  const originalLabel = "originalLabel" in intent ? intent.originalLabel : intent.oldLabel;
  if (kind === "stale") {
    const receipt = record.staleAssessment as {
      evidenceRef?: string;
      sessionId?: string;
      validUntil?: string;
    } | undefined;
    if (
      !("evidenceRef" in intent) || receipt?.evidenceRef !== intent.evidenceRef ||
      receipt.sessionId !== record.coordinator.sessionId ||
      !(Date.parse(receipt.validUntil ?? "") > (options.now?.() ?? new Date()).getTime())
    ) {
      throw new Error("The triage judgment is no longer current");
    }
  }
  const issue = await pickup.readIssue(assignment.repository, assignment.number);
  validateIssue(issue, assignment.repository, assignment.number);
  const labels = issue.labels.filter((label) => loadModelLabels().has(label));
  if (
    labels.length !== 1 || labels[0] !== intent.workerLabel ||
    await issueDigest(normalized(issue, [
        ...issue.labels.filter((label) => label !== intent.workerLabel),
        originalLabel,
      ])) !== intent.metadataDigest
  ) throw new Error("The corrected issue changed");
  const current = await challengePlan(runId, discover, options, source);
  if (saved.digest === current.digest) return;
  const restore = (items: DirectorIssue[]) =>
    items.map((item) => {
      if (issueKey(item.ref) !== assignment.key.toLowerCase()) return item;
      const modelLabels = item.labels.filter((label) => loadModelLabels().has(label));
      if (modelLabels.length !== 1 || modelLabels[0] !== intent.workerLabel) {
        throw new Error("The corrected issue changed in discovery");
      }
      return {
        ...item,
        labels: [
          ...item.labels.filter((label) => label !== intent.workerLabel),
          originalLabel,
        ],
      };
    });
  const snapshot = {
    ...current.snapshot,
    selected: restore(current.snapshot.selected),
    issues: restore(current.snapshot.issues),
    dependencyClear: restore(current.snapshot.dependencyClear),
    unverified: restore(current.snapshot.unverified),
  };
  const matched = await matchExpiredAvailabilityDigest(
    runId,
    saved.digest,
    { ...current, snapshot },
    options,
  );
  if (!matched) {
    throw new Error("Planning evidence changed beyond the verified fallback correction");
  }
  await updateRun(
    runId,
    (latest) => {
      if (
        JSON.stringify(latest.planJudgments) !== JSON.stringify(saved) ||
        !(kind === "fallback" ? latest.routingIntents : latest.staleIntents)?.some((item) =>
          JSON.stringify(item) === JSON.stringify(intent)
        ) ||
        kind === "stale" &&
          JSON.stringify(latest.staleAssessment) !== JSON.stringify(record.staleAssessment) ||
        !latest.assignments.some((item) => JSON.stringify(item) === JSON.stringify(assignment))
      ) {
        throw new Error("Fallback ownership changed during replanning");
      }
      return { ...latest, planJudgments: { ...saved, digest: current.digest } };
    },
    options,
    current.provenance,
  );
}

async function matchExpiredAvailabilityDigest(
  runId: string,
  expectedDigest: string,
  current: Pick<
    Awaited<ReturnType<typeof challengePlan>>,
    | "runId"
    | "provenance"
    | "scope"
    | "snapshot"
    | "work"
    | "nativeDigest"
    | "neonExclusion"
    | "capacities"
    | "invocation"
    | "digest"
  >,
  options: DirectorOptions,
): Promise<PlanningCapacities | null> {
  if (await planDigest(current) === expectedDigest) return current.capacities;
  const names: Allowance[] = ["codex", "claude-code", "agy-gemini", "agy-claude-gpt"];
  const states: OperatorCapacityState[] = await Promise.all(
    names.map((name) =>
      current.neonExclusion?.provider && name === "agy-gemini"
        ? { status: "none" as const }
        : inspectOperatorCapacity(runId, name, options)
    ),
  );
  const expiredAvailable = names.filter((name, index) =>
    states[index].kind === "available" && states[index].expired === true &&
    !states[index].invalid && current.capacities[name].status !== "available"
  );
  if (expiredAvailable.length === 0) return null;
  const subsets = 1 << expiredAvailable.length;
  for (let mask = 1; mask < subsets; mask++) {
    const priorCapacities: PlanningCapacities = { ...current.capacities };
    for (let bit = 0; bit < expiredAvailable.length; bit++) {
      if ((mask & (1 << bit)) !== 0) {
        const name = expiredAvailable[bit];
        priorCapacities[name] = { ...current.capacities[name], status: "available" };
      }
    }
    if (await planDigest({ ...current, capacities: priorCapacities }) === expectedDigest) {
      return priorCapacities;
    }
  }
  return null;
}

export async function attestPlan(
  runId: string,
  input: unknown,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
  source: PlanSource = githubPlanSource(options.env),
): Promise<void> {
  if (!validInput(input)) throw new Error("Planning judgments are malformed");
  const current = await challengePlan(runId, discover, options, source);
  const eligibilityCapacities = await matchExpiredAvailabilityDigest(
    runId,
    input.digest,
    current,
    options,
  );
  if (!eligibilityCapacities) throw new Error("Planning evidence changed");
  const { record } = await requireOwnedRun(runId, options);
  const stale = record.staleAssessment as Parameters<typeof eligibleChoice>[3];
  const issues = new Map(current.snapshot.issues.map((issue) => [issueKey(issue.ref), issue]));
  const seen = new Set<string>();
  for (const choice of input.choices) {
    const issue = issues.get(choice.key);
    const label = modelLabel(choice);
    const id =
      `${choice.key}\0${choice.tool}\0${choice.worker}\0${choice.effort}\0${choice.reviewer}`;
    if (
      !issue || issue.state !== "open" || issue.epic || !label ||
      !availableReviewer(choice.reviewer) ||
      !choice.effort || !restrictionAllows(record.scope, label) ||
      !eligibleChoice(
        issue,
        choice,
        eligibilityCapacities,
        stale,
        input.digest,
        record.coordinator.sessionId,
        options.now?.() ?? new Date(),
        current.neonExclusion,
      ) || seen.has(id)
    ) {
      throw new Error("A planning choice is outside the live issue or model lane");
    }
    seen.add(id);
  }
  const saved: SavedJudgments = { ...input, sessionId: current.provenance.sessionId };
  await updateRun(
    runId,
    (record) => ({ ...record, planJudgments: saved }),
    options,
    current.provenance,
  );
}

export async function readAssessedPlan(
  runId: string,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
  source: PlanSource = githubPlanSource(options.env),
  pendingClaim?: PendingReservationRef,
): Promise<PlanEvidence> {
  const { record } = await requireOwnedRun(runId, options);
  const saved = record.planJudgments as SavedJudgments | undefined;
  if (
    !saved ||
    !validInput({
      digest: saved.digest,
      places: saved.places,
      choices: saved.choices,
      minimums: saved.minimums,
    }) ||
    saved.sessionId !== record.coordinator.sessionId
  ) throw new Error("Current planning judgments are required");
  const current = await challengePlan(runId, discover, options, source);
  const eligibilityCapacities = await matchExpiredAvailabilityDigest(
    runId,
    saved.digest,
    current,
    options,
  );
  if (!eligibilityCapacities) {
    throw new Error("Planning evidence changed; reassess the plan");
  }
  const issues = new Map(current.snapshot.issues.map((issue) => [issueKey(issue.ref), issue]));
  const work = new Map(current.work.map((item) => [item.key, item]));
  const runs = await listRuns(options);
  if (runs.some((item) => "unreadable" in item)) throw new Error("A Director run is unreadable");
  const runRecords = runs.flatMap((item) => "record" in item ? [item.record] : []);
  const ownedByOtherRun: Record<string, string> = {};
  const active: string[] = [];
  for (const item of runRecords) {
    if (item.runId === runId) continue;
    for (const assignment of item.assignments.filter(isActive)) {
      if (assignment.targetKind === "pr") continue;
      const key = assignment.key.toLowerCase();
      if (issues.has(key)) {
        active.push(key);
        ownedByOtherRun[key] = item.runId;
      }
    }
  }
  const nativeListing = await readPlanNativeListing(record.coordinator.sessionId, source, options);
  if (await nativeListingDigest(nativeListing) !== current.nativeDigest) {
    throw new Error("Native worker evidence changed");
  }
  const terminalResolution = await resolveTerminalOriginDetail(options, "capacity");
  const currentTerminal = terminalResolution.origin;
  const externalJobs = [
    ...await readExternalLocalJobs(currentTerminal, options),
    ...await siblingNativeJobs(terminalResolution, runRecords),
  ];
  let exclude: ReturnType<typeof verifyPendingReservation> | undefined;
  if (pendingClaim) {
    exclude = verifyPendingReservation({
      runs: runRecords,
      runId,
      coordinatorSessionId: record.coordinator.sessionId,
      claim: pendingClaim,
      expectedMinimums: options.allowanceMinimums ?? saved.minimums,
    });
    if (pendingClaim.worker) {
      const matchesPlan = saved.choices.some((choice) =>
        choice.key === pendingClaim.key.toLowerCase() &&
        choice.worker === pendingClaim.worker!.model &&
        choice.tool === pendingClaim.worker!.tool &&
        choice.effort === pendingClaim.worker!.effort &&
        (pendingClaim.reviewer === undefined || choice.reviewer === pendingClaim.reviewer)
      );
      if (!matchesPlan) {
        throw new DirectorRefusal(
          "conflict",
          "The current plan no longer matches the pending reservation",
        );
      }
    }
    await verifyPendingClaimNotRunning({
      runs: runRecords,
      exclude,
      coordinatorSessionId: record.coordinator.sessionId,
      nativeListing,
      externalJobs,
    });
  }
  const terminalReport = await countTerminalLiveJobs({
    options,
    currentTerminal,
    terminalOriginFailure: terminalResolution.failureReason,
    capacityBlocked: terminalResolution.capacityBlocked,
    coordinatorSessionId: record.coordinator.sessionId,
    runs: runRecords,
    nativeListing,
    externalJobs,
    budget: saved.places,
    exclude,
  });
  const reserved = await readLaunchReservations(record, options, {
    coordinatorSessionId: record.coordinator.sessionId,
    runs: runRecords,
    nativeListing,
    externalJobs,
    exclude,
  });
  let codexLabels = current.capacities.codex.windowLabels;
  if (!codexLabels && !source.capacities && current.capacities.codex.remaining.length > 0) {
    try {
      const snap = await readCodexSnapshot(options);
      if (snap.windows.length === current.capacities.codex.remaining.length) {
        codexLabels = snap.windows.map((window) => codexWindowLabel(window.durationMinutes));
      }
    } catch { /* use default window labels */ }
  }
  const windowLabelsFor = (allowance: Allowance): string[] | undefined =>
    allowance === "codex" ? codexLabels : current.capacities[allowance].windowLabels;
  const pendingReasons: Record<string, string> = {};
  for (const [key, item] of work) {
    if (item.state === "active") active.push(key);
    else if (item.state === "unreadable") {
      pendingReasons[key] = item.failure ?? "PR history is unavailable";
    }
  }
  const choices: Record<string, PlanChoice[]> = {},
    contributors: Record<string, string[]> = {},
    reviewerSlots: Record<string, number> = {},
    allowanceSlots: Partial<Record<Allowance, number>> = {};
  // An operator report alone gives no windows to size an estimate against; launch refuses that.
  const windowsUnread = (allowance: Allowance | undefined) =>
    allowance === "claude-code" && !!saved.minimums[allowance] &&
    current.capacities[allowance].status === "available" &&
    current.capacities[allowance].remaining.length === 0;
  const allowanceDiagnostics: Partial<Record<Allowance, AllowanceFitEvaluation>> = {};
  const evaluate = (allowance: Allowance): AllowanceFitEvaluation => {
    const cached = allowanceDiagnostics[allowance];
    if (cached) return cached;
    const capacity = current.capacities[allowance];
    const result = evaluateAllowanceFit({
      allowance,
      status: capacity.status,
      remaining: capacity.remaining,
      windowLabels: windowLabelsFor(allowance),
      activeReserved: reserved.minimums[allowance],
      activeCount: reserved.counts[allowance],
      unsized: reserved.unsized[allowance],
      required: saved.minimums[allowance],
    });
    allowanceDiagnostics[allowance] = result;
    return result;
  };
  for (const choice of saved.choices) {
    const issue = issues.get(choice.key), label = modelLabel(choice);
    if (
      !issue || !label || work.get(choice.key)?.state !== "clean" ||
      !restrictionAllows(record.scope, label) ||
      !eligibleChoice(
        issue,
        choice,
        eligibilityCapacities,
        record.staleAssessment as Parameters<typeof eligibleChoice>[3],
        saved.digest,
        record.coordinator.sessionId,
        options.now?.() ?? new Date(),
        current.neonExclusion,
      )
    ) continue;
    const allowance = allowanceForWorker({
      model: choice.worker,
      tool: choice.tool,
      effort: choice.effort,
    });
    if (!allowance || !availableReviewer(choice.reviewer)) continue;
    const reviewerAllowance = reviewerAllowanceFor(choice.reviewer);
    const reviewer = modelIdentity(choice.reviewer) === "opus" ? "Opus" : choice.reviewer;
    contributors[choice.key] = [];
    for (const name of new Set([allowance, ...reviewerAllowance ? [reviewerAllowance] : []])) {
      const room = allowanceRoom(
        name,
        current.capacities,
        saved.minimums,
        reserved,
        windowLabelsFor(name),
      );
      if (room !== undefined) allowanceSlots[name] = room;
    }
    reviewerSlots[reviewer] = reviewerAllowance
      ? Math.min(
        saved.places,
        DIRECTOR_TERMINAL_LIMIT,
        allowanceSlots[reviewerAllowance] ?? Infinity,
      )
      : 0;
    const workerFit = evaluate(allowance);
    const reviewerFit = reviewerAllowance ? evaluate(reviewerAllowance) : undefined;
    (choices[choice.key] ??= []).push({
      ...choice,
      reviewer,
      allowance,
      eligible: true,
      reviewerEligible: true,
      ...(current.capacities[allowance].remaining.length && !saved.minimums[allowance]
        ? { missingEstimate: true }
        : {}),
      // pairAvailable checks the overall estimate separately. Preserve which
      // individual allowance actually falls short for the wait reason.
      workerAvailable: workerFit.fits,
      reviewerAvailable: !!reviewerFit?.fits &&
        (reviewerAllowance !== "claude-code" || !!saved.minimums[reviewerAllowance]),
    });
  }
  for (const [key, list] of Object.entries(choices)) {
    if (
      !list.some(pairAvailable) && list.some((choice) =>
        windowsUnread(choice.allowance) ||
        windowsUnread(reviewerAllowanceFor(choice.reviewer))
      )
    ) pendingReasons[key] ??= CLAUDE_WINDOWS_REQUIRED;
  }
  return {
    judgments: JSON.stringify(saved),
    places: terminalReport.remaining,
    active: [...new Set(active)],
    manual: [],
    contributors,
    choices,
    reviewerSlots,
    allowanceSlots,
    ...(Object.keys(pendingReasons).length ? { pendingReasons } : {}),
    ...(terminalReport.waitReason ? { waitPlaceDetail: terminalReport.waitReason } : {}),
    ...(Object.keys(allowanceDiagnostics).length ? { allowanceDiagnostics } : {}),
    ...(Object.keys(ownedByOtherRun).length ? { ownedByOtherRun } : {}),
  };
}
