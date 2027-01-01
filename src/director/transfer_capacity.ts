/** Fresh, scoped capacity judgment for an already-owned Opus-chain checkout. */
import { requireOwnedRun } from "./authority.ts";
import { DirectorRefusal } from "./identity.ts";
import { verifyStoppedWorker } from "./dispatch.ts";
import { invocationDigest } from "./invocation.ts";
import { neonExclusion } from "./neon_exclusion.ts";
import { modelIdentity } from "./model_identity.ts";
import type { Allowance, CapacityReading } from "./operator_capacity.ts";
import { type PlanningCapacities, planningCapacities, withoutGemini } from "./plan_assessment.ts";
import { assessedPrContributors, type PrAttributionSource } from "./pr_attribution.ts";
import { activeAssignment, type Assignment, type RunRecord } from "./record.ts";
import { readReviewRanks, reviewerEligible, type ReviewRanks } from "./reviewer_eligibility.ts";
import {
  type CapacityReport,
  digest,
  normalized,
  type PickupSource,
  validateIssue,
} from "./routing.ts";
import { limitReport, refreshReportAllowances } from "./routing_capacity.ts";
import { type DirectorOptions, updateRun } from "./run.ts";
import { githubTransferSource, opusOrigin, type TransferSource } from "./transfer.ts";
import { restrictionAllows } from "./urgent_selection.ts";

const ASSESSMENT_MS = 10 * 60_000;

interface Receipt {
  digest: string;
  key: string;
  sessionId: string;
  neon: boolean;
  terra: boolean;
  fitsNeon: boolean;
  fitsTerra: boolean;
  fitsReview: boolean;
  minimums: { codex?: number; "agy-gemini"?: number };
  observedAt: string;
}
export interface TransferCapacitySources {
  snapshot?: TransferSource;
  stopped?: (assignment: Assignment) => Promise<boolean>;
  capacities?: () => Promise<PlanningCapacities>;
  ranks?: () => Promise<ReviewRanks>;
  attribution?: PrAttributionSource;
}

export async function challengeTransfer(
  runId: string,
  key: string,
  pickup: PickupSource,
  options: DirectorOptions = {},
  sources: TransferCapacitySources = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  const pending =
    record.transferIntents?.filter((item) =>
      item.assignment.toLowerCase() === key.toLowerCase() &&
      ["intended", "verified", "launching"].includes(item.status)
    ) ?? [];
  if (pending.length > 1) throw new Error("Transfer ownership is ambiguous");
  const intent = pending[0];
  const currentOwner = activeAssignment(record, key);
  const previous = intent
    ? record.assignments.find((item) =>
      item.key.toLowerCase() === key.toLowerCase() &&
      item.handoffs.at(-1)?.id === intent.previousHandoffId && item.status === "released"
    )
    : activeAssignment(record, key);
  if (
    !previous || (intent && (!currentOwner || currentOwner.status !== "intended" ||
      currentOwner.handoffs.at(-1)?.id !== intent.nextHandoffId ||
      currentOwner.worktree !== intent.worktree)) ||
    !previous.worker.sessionRef || !previous.worktree || !previous.worktreeDigest ||
    !["claude-opus-5-5", "claude-opus-5-6", "gemini-4-neon-high"].includes(previous.worker.model) ||
    !opusOrigin(record, previous) ||
    !await (sources.stopped ?? ((item) => verifyStoppedWorker(item, options, !!intent)))(previous)
  ) {
    throw new Error("A verified stopped Opus-chain worker and saved checkout are required");
  }
  const priorWorkers = record.assignments.filter((item) =>
    item.key.toLowerCase() === key.toLowerCase() && item.worker.sessionRef &&
    item.handoffs.some((handoff) => handoff.outcome?.status === "dispatched")
  ).map((item) => item.worker.model);
  const prContributors = previous.pullRequest
    ? await assessedPrContributors(
      runId,
      { repo: previous.repository, number: previous.pullRequest.number },
      options,
      sources.attribution,
    )
    : [];
  const contributors = [...priorWorkers, ...prContributors].map((name) => modelIdentity(name));
  if (
    !contributors.length || contributors.some((name) => !name) ||
    !contributors.includes(modelIdentity(previous.worker.model))
  ) throw new Error("Contributors are incomplete");
  const names = [...new Set(contributors as string[])].sort();
  const source = sources.snapshot ??
    githubTransferSource(
      pickup,
      options,
      undefined,
      () => Promise.resolve({ contributors: names, reviewer: "Astra" }),
    );
  const exclusion = (await neonExclusion(record, options))?.digest;
  const [snapshot, raw, ranks] = await Promise.all([
    // A new assessment uses the form that its transfer will save; a saved transfer keeps its own.
    source.snapshot(previous, intent ? intent.evidenceForm : "any-order"),
    (sources.capacities ?? (() => planningCapacities(runId, options, !!exclusion)))(),
    (sources.ranks ?? (() => readReviewRanks(options.env)))(),
  ]);
  const capacities = exclusion ? withoutGemini(raw) : raw;
  const allowances = ["codex", "claude-code", "agy-gemini", "agy-claude-gpt"] as const;
  if (
    allowances.some((name) =>
      !capacities[name] ||
      !["available", "exhausted", "unknown"].includes(capacities[name].status) ||
      !Array.isArray(capacities[name].remaining) ||
      capacities[name].remaining.some((value) =>
        typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1
      )
    )
  ) {
    throw new Error("Transfer allowance evidence is malformed");
  }
  if (
    snapshot.repository.toLowerCase() !== previous.repository.toLowerCase() ||
    snapshot.number !== previous.number || snapshot.workerSession !== previous.worker.sessionRef ||
    snapshot.worktree !== previous.worktree ||
    snapshot.worktreeDigest !== previous.worktreeDigest ||
    snapshot.pullRequest !== previous.pullRequest?.number || snapshot.reviewer !== "Astra" ||
    [...snapshot.contributors].sort().join("\0") !== [...names].sort().join("\0")
  ) {
    throw new Error("Stopped worker or checkout evidence changed");
  }
  let issueMetadata: string | undefined;
  if (previous.skill === "work-issue") {
    const issue = await pickup.readIssue(previous.repository, previous.number);
    validateIssue(issue, previous.repository, previous.number);
    const label = previous.worker.model.startsWith("claude-opus-") ? "Opus" : "Neon";
    const labels = intent && issue.labels.includes(intent.workerLabel)
      ? [...issue.labels.filter((item) => item !== intent.workerLabel), label]
      : issue.labels;
    issueMetadata = await digest(normalized(issue, labels));
    if (intent && issueMetadata !== intent.metadataDigest) {
      throw new Error("Transfer issue changed");
    }
  }
  const eligibleNeon = !exclusion && reviewerEligible("Neon", "Astra", names, ranks);
  const eligibleTerra = reviewerEligible("Terra", "Astra", names, ranks);
  const status = Object.fromEntries(
    Object.entries(capacities).map(([name, value]) => [name, value.status]),
  );
  const identity = {
    key: previous.key.toLowerCase(),
    worker: previous.worker,
    handoff: previous.handoffs.at(-1)?.id,
    scope: record.scope,
    coordinator: record.coordinator,
    snapshot,
    issueMetadata,
    eligibleNeon,
    ...(exclusion ? { neonExclusion: exclusion } : {}),
    eligibleTerra,
    status,
  };
  return {
    key: previous.key.toLowerCase(),
    snapshot,
    contributors: names,
    capacities,
    eligibleNeon,
    ...(exclusion ? { neonExclusion: exclusion } : {}),
    eligibleTerra,
    digest: await invocationDigest(JSON.stringify({ runId, identity })),
  };
}

export async function attestTransfer(
  runId: string,
  key: string,
  input: unknown,
  pickup: PickupSource,
  options: DirectorOptions = {},
  sources: TransferCapacitySources = {},
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Malformed transfer judgment");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",") !==
      "digest,fitsNeon,fitsReview,fitsTerra,minimums,neon,terra" ||
    typeof value.digest !== "string" || typeof value.neon !== "boolean" ||
    typeof value.terra !== "boolean" ||
    typeof value.fitsNeon !== "boolean" || typeof value.fitsTerra !== "boolean" ||
    typeof value.fitsReview !== "boolean" ||
    !value.minimums || typeof value.minimums !== "object" || Array.isArray(value.minimums) ||
    Object.entries(value.minimums).some(([name, amount]) =>
      !["codex", "agy-gemini"].includes(name) ||
      typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > 1
    )
  ) {
    throw new Error("Malformed transfer judgment");
  }
  const current = await challengeTransfer(runId, key, pickup, options, sources);
  if (current.digest !== value.digest) throw new Error("Transfer evidence changed");
  const { record } = await requireOwnedRun(runId, options);
  const receipt = {
    ...value,
    key: current.key,
    sessionId: record.coordinator.sessionId,
    observedAt: (options.now?.() ?? new Date()).toISOString(),
  } as unknown as Receipt;
  await updateRun(
    runId,
    (latest) => ({ ...latest, transferAssessment: receipt }),
    options,
    record.coordinator,
  );
}

export async function assessedTransferCapacity(
  runId: string,
  key: string,
  pickup: PickupSource,
  options: DirectorOptions = {},
  sources: TransferCapacitySources = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  const receipt = record.transferAssessment as Receipt | undefined;
  const now = options.now?.() ?? new Date();
  const observed = receipt && Date.parse(receipt.observedAt);
  if (
    !receipt || receipt.key !== key.toLowerCase() ||
    receipt.sessionId !== record.coordinator.sessionId ||
    !Number.isFinite(observed) || observed! > now.getTime() ||
    now.getTime() - observed! > ASSESSMENT_MS ||
    typeof receipt.neon !== "boolean" || typeof receipt.terra !== "boolean" ||
    typeof receipt.fitsNeon !== "boolean" || typeof receipt.fitsTerra !== "boolean" ||
    typeof receipt.fitsReview !== "boolean" || !receipt.minimums ||
    typeof receipt.minimums !== "object" || Array.isArray(receipt.minimums) ||
    Object.entries(receipt.minimums).some(([name, value]) =>
      !["codex", "agy-gemini"].includes(name) || typeof value !== "number" ||
      !Number.isFinite(value) || value <= 0 || value > 1
    )
  ) {
    throw new Error("Current transfer assessment is required");
  }
  const current = await challengeTransfer(runId, key, pickup, options, sources);
  if (current.digest !== receipt.digest) throw new Error("Transfer evidence changed");
  const fits = (name: "codex" | "agy-gemini") => {
    const balance = current.capacities[name], minimum = receipt.minimums[name];
    return balance.status === "available" && (balance.remaining.length === 0 ||
      typeof minimum === "number" && balance.remaining.every((value) => value >= minimum));
  };
  const codex = current.capacities.codex.status, neon = current.capacities["agy-gemini"].status;
  return limitReport({
    evidence: {
      opus: current.capacities["claude-code"].status,
      ...(current.neonExclusion ? { neonExclusion: current.neonExclusion } : {}),
      neon: neon === "available" &&
          !(receipt.neon && receipt.fitsNeon && current.eligibleNeon && fits("agy-gemini"))
        ? "unknown" as const
        : neon,
      codex: codex === "available" &&
          !(receipt.terra && receipt.fitsTerra && current.eligibleTerra && fits("codex"))
        ? "unknown" as const
        : codex,
      reviewer: {
        model: "Astra",
        capacity: receipt.fitsReview && fits("codex") ? "available" as const : "unknown" as const,
        eligible: current.eligibleNeon || current.eligibleTerra,
      },
      contributors: current.contributors,
      allowedModels: [
        "Opus",
        ...(receipt.neon && !current.neonExclusion ? ["Neon"] : []),
        ...(receipt.terra ? ["Terra"] : []),
      ].filter((model) => restrictionAllows(record.scope, model)),
    },
    minimums: receipt.minimums,
    assessment: {
      saved: JSON.stringify(receipt),
      validUntil: new Date(observed! + ASSESSMENT_MS).toISOString(),
    },
    sourceRef: `transfer:${record.coordinator.sessionId}:${receipt.digest}`,
    observedAt: now.toISOString(),
    validUntil: new Date(now.getTime() + 60_000).toISOString(),
  }, [current.capacities["claude-code"], current.capacities["agy-gemini"]]);
}

/** Re-read live allowances for a transfer report after the launch was saved, without taking locks. */
export async function currentTransferCapacity(
  report: CapacityReport,
  record: RunRecord,
  read: (allowance: Allowance) => Promise<CapacityReading>,
  options?: DirectorOptions,
): Promise<CapacityReport> {
  const receipt = record.transferAssessment as Receipt | undefined;
  if (
    !receipt || report.sourceRef !== `transfer:${record.coordinator.sessionId}:${receipt.digest}`
  ) {
    throw new DirectorRefusal("conflict", "The assessment behind the transfer changed");
  }
  return await refreshReportAllowances(report, read, record, options);
}
