/** Construct an Opus fallback report from the current assessed plan and live allowances. */
import { requireOwnedRun } from "./authority.ts";
import { DirectorRefusal } from "./identity.ts";
import { modelIdentity } from "./model_identity.ts";
import { pairAvailable, type PlanEvidence } from "./plan.ts";
import type { Allowance } from "./operator_capacity.ts";
import type { Capacity } from "./quota.ts";
import type { CapacityReport } from "./routing.ts";
import type { RunRecord } from "./record.ts";
import type { DirectorOptions } from "./run.ts";
import type { PendingReservationRef } from "./terminal_capacity.ts";
import { restrictionAllows } from "./urgent_selection.ts";

export async function routingCapacity(
  runId: string,
  key: string,
  readPlan: (pending?: PendingReservationRef) => Promise<PlanEvidence>,
  capacity: (allowance: Allowance) => Promise<Capacity>,
  options: DirectorOptions = {},
  pending?: PendingReservationRef,
): Promise<CapacityReport> {
  const { record, identity } = await requireOwnedRun(runId, options);
  const evidence = await readPlan(pending);
  const choices = evidence.choices[key.toLowerCase()] ?? [];
  const contributors = evidence.contributors[key.toLowerCase()];
  const [opus, gemini, codex] = await Promise.all([
    capacity("claude-code"),
    capacity("agy-gemini"),
    capacity("codex"),
  ]);
  const has = (model: string) =>
    choices.some((choice) => modelIdentity(choice.worker) === model.toLowerCase());
  const hasReviewerSlot = (name: string) => evidence.reviewerSlots[name] !== 0;
  const usable = (model: string) =>
    choices.some((choice) =>
      modelIdentity(choice.worker) === model.toLowerCase() && pairAvailable(choice) &&
      choice.eligible && choice.reviewerEligible &&
      modelIdentity(choice.reviewer) === "astra" && hasReviewerSlot(choice.reviewer)
    );
  const allowedModels = ["Opus", ...["Neon", "Terra"].filter(has)].filter((model) =>
    restrictionAllows(record.scope, model)
  );
  const reviewer =
    choices.some((choice) =>
        modelIdentity(choice.reviewer) === "astra" && choice.fitsCapacity !== false &&
        choice.reviewerAvailable &&
        choice.reviewerEligible && hasReviewerSlot(choice.reviewer)
      )
      ? { model: "Astra", capacity: "available" as const, eligible: true }
      : undefined;
  const diag = evidence.allowanceDiagnostics;
  let holdReason: string | undefined;
  if (!reviewer) {
    const codexDetail = diag?.codex && !diag.codex.fits ? diag.codex.detail : undefined;
    holdReason = codexDetail
      ? `Reviewer Astra is unavailable: ${codexDetail}`
      : codex === "exhausted"
      ? "Reviewer Astra is unavailable: The codex allowance is exhausted"
      : "Reviewer Astra is unavailable";
  } else if (opus === "exhausted" && gemini === "available" && !usable("Neon")) {
    holdReason =
      (diag?.["agy-gemini"] && !diag["agy-gemini"].fits ? diag["agy-gemini"].detail : undefined) ??
        (diag?.codex && !diag.codex.fits
          ? `Reviewer Astra is unavailable: ${diag.codex.detail}`
          : undefined);
  } else if (
    opus === "exhausted" && gemini === "exhausted" && codex === "available" && !usable("Terra")
  ) {
    holdReason = diag?.codex && !diag.codex.fits ? diag.codex.detail : undefined;
  } else if (opus === "exhausted" && gemini === "unknown") {
    holdReason = diag?.["agy-gemini"] && !diag["agy-gemini"].fits
      ? diag["agy-gemini"].detail
      : undefined;
  } else if (opus === "exhausted" && gemini === "exhausted" && codex !== "available") {
    holdReason = diag?.codex && !diag.codex.fits ? diag.codex.detail : undefined;
  }
  const now = options.now?.() ?? new Date();
  const saved = record.planJudgments as { digest?: unknown } | undefined;
  if (
    !saved || typeof saved.digest !== "string" || !/^[a-f0-9]{64}$/.test(saved.digest) ||
    !Number.isFinite(now.getTime())
  ) throw new Error("Current plan evidence is unavailable");
  return {
    evidence: {
      opus,
      neon: gemini === "available" && !usable("Neon") ? "unknown" : gemini,
      codex: codex === "available" && !usable("Terra") ? "unknown" : codex,
      reviewer,
      contributors,
      allowedModels,
    },
    sourceRef: `plan:${identity.sessionId}:${saved.digest}`,
    observedAt: now.toISOString(),
    validUntil: new Date(now.getTime() + 60_000).toISOString(),
    ...(holdReason ? { holdReason } : {}),
  };
}

/**
 * The same report by the allowances as they are now. The assessed plan behind it has to be the saved
 * one still, and a worker or reviewer that it found unusable stays so. It keeps its expiry.
 */
export async function currentRoutingCapacity(
  report: CapacityReport,
  { coordinator, planJudgments }: RunRecord,
  capacity: (allowance: Allowance) => Promise<Capacity>,
): Promise<CapacityReport> {
  const { digest } = (planJudgments ?? {}) as { digest?: unknown };
  if (report.sourceRef !== `plan:${coordinator.sessionId}:${digest}`) {
    throw new DirectorRefusal("conflict", "The plan behind the fallback route changed");
  }
  const [opus, gemini, codex] = await Promise.all([
    capacity("claude-code"),
    capacity("agy-gemini"),
    capacity("codex"),
  ]);
  const usable = (now: Capacity, before: Capacity): Capacity =>
    now === "available" && before === "unknown" ? "unknown" : now;
  const { neon: neonBefore, codex: codexBefore } = report.evidence;
  return {
    ...report,
    evidence: {
      ...report.evidence,
      opus,
      neon: usable(gemini, neonBefore),
      codex: usable(codex, codexBefore),
    },
  };
}
