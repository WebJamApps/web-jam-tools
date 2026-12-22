/** Construct an Opus fallback report from the current assessed plan and live allowances. */
import { requireOwnedRun } from "./authority.ts";
import { modelIdentity } from "./model_identity.ts";
import { pairAvailable, type PlanEvidence } from "./plan.ts";
import type { Allowance } from "./operator_capacity.ts";
import type { Capacity } from "./quota.ts";
import type { CapacityReport } from "./routing.ts";
import type { DirectorOptions } from "./run.ts";
import type { PendingReservationRef } from "./terminal_capacity.ts";
import { restrictionAllows } from "./urgent_selection.ts";

export async function routingCapacity(
  runId: string,
  key: string,
  readPlan: (pending?: PendingReservationRef) => Promise<PlanEvidence>,
  capacity: (allowance: Allowance) => Promise<Capacity>,
  options: DirectorOptions = {},
  /** A claimed handoff being rechecked; its saved reservation is this request's own cost. */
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
  const usable = (model: string) =>
    choices.some((choice) =>
      modelIdentity(choice.worker) === model.toLowerCase() && pairAvailable(choice) &&
      choice.eligible && choice.reviewerEligible &&
      modelIdentity(choice.reviewer) === "astra"
    );
  const waiting = (model: string) =>
    choices.find((choice) => modelIdentity(choice.worker) === model)?.workerWait;
  const allowedModels = ["Opus", ...["Neon", "Terra"].filter(has)].filter((model) =>
    restrictionAllows(record.scope, model)
  );
  const reviewer =
    choices.some((choice) =>
        modelIdentity(choice.reviewer) === "astra" && choice.fitsCapacity !== false &&
        choice.reviewerAvailable &&
        choice.reviewerEligible
      )
      ? { model: "Astra", capacity: "available" as const, eligible: true }
      : undefined;
  const waits = {
    ...(gemini === "available" ? { neon: waiting("neon") } : {}),
    ...(codex === "available" ? { codex: waiting("terra") } : {}),
    ...(reviewer ? {} : {
      reviewer: choices.find((choice) => modelIdentity(choice.reviewer) === "astra")?.reviewerWait,
    }),
  };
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
      waits,
    },
    sourceRef: `plan:${identity.sessionId}:${saved.digest}`,
    observedAt: now.toISOString(),
    validUntil: new Date(now.getTime() + 60_000).toISOString(),
  };
}
