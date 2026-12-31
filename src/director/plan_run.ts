/** Persist advisory planning against a freshly refreshed issue discovery snapshot. */
import { verifiedOperationalLinks } from "./discovery.ts";
import { type DiscoveryProducer, refreshDirectorDiscovery } from "./discovery_seam.ts";
import { planDiscovery, type PlanEvidence, type PlannedIssue, questionHeld } from "./plan.ts";
import {
  type DirectorOptions,
  holdingQuestions,
  reconcileWorkerNotices,
  updateRun,
} from "./run.ts";
import { workerChecks } from "./worker_notices.ts";
import { DirectorRefusal } from "./identity.ts";
import { readRun } from "./store.ts";
import { isActive } from "./record.ts";
import { DIRECTOR_TERMINAL_LIMIT } from "./terminal_capacity.ts";
import { splitTrackedWork } from "./urgent_selection.ts";

export async function replanRun(
  runId: string,
  producer: DiscoveryProducer,
  evidence: PlanEvidence,
  options: DirectorOptions = {},
): Promise<PlannedIssue[]> {
  if (
    !Number.isSafeInteger(evidence.places) || evidence.places < 0 ||
    evidence.places > DIRECTOR_TERMINAL_LIMIT
  ) {
    throw new DirectorRefusal("conflict", "Planning places exceed the Director terminal limit");
  }
  await reconcileWorkerNotices(runId, options);
  const snapshot = await refreshDirectorDiscovery(runId, producer, options);
  const current = await readRun(runId, options);
  if (!("record" in current)) throw new DirectorRefusal("unreadable", "The run cannot be read");
  const savedPlaces = (current.record.planJudgments as { places?: unknown } | undefined)?.places;
  const maxPlaces =
    typeof savedPlaces === "number" && Number.isSafeInteger(savedPlaces) && savedPlaces >= 0 &&
      savedPlaces <= DIRECTOR_TERMINAL_LIMIT
      ? Math.min(DIRECTOR_TERMINAL_LIMIT, savedPlaces)
      : DIRECTOR_TERMINAL_LIMIT;
  const active = current.record.assignments.filter((item) =>
    isActive(item) && item.targetKind !== "pr"
  )
    .map((item) => item.key.toLowerCase()).sort();
  const tracked = splitTrackedWork(current.record.scope, snapshot, active);
  const plan = planDiscovery(snapshot, {
    ...evidence,
    places: Math.min(evidence.places, maxPlaces),
    active: [...new Set([...evidence.active, ...tracked.inside])],
    held: questionHeld(current.record, snapshot),
  });
  const checks = workerChecks(current.record);
  for (const item of plan) {
    const check = checks.find((entry) => entry.key.toLowerCase() === item.key.toLowerCase());
    if (item.status === "active" && check) item.reason = check.nextCheck;
  }
  const ready = snapshot.dependencyClear.map((item) =>
    `${item.ref.repo}#${item.ref.number}`.toLowerCase()
  ).sort();
  const dependencies = snapshot.dependencies.map((edge) => ({
    issue: `${edge.issue.repo}#${edge.issue.number}`,
    blockedBy: `${edge.blockedBy.repo}#${edge.blockedBy.number}`,
  }));
  const operationalBlockers = verifiedOperationalLinks(current.record.operationalBlockers);
  await updateRun(
    runId,
    (record) => {
      if (
        JSON.stringify(checks) !== JSON.stringify(workerChecks(record)) ||
        JSON.stringify(holdingQuestions(record)) !==
          JSON.stringify(holdingQuestions(current.record)) ||
        !Array.isArray(record.readyCandidates) ||
        record.readyCandidates.some((item) => typeof item !== "string") ||
        JSON.stringify([...record.readyCandidates].sort()) !== JSON.stringify(ready) ||
        JSON.stringify(record.dependencies) !== JSON.stringify(dependencies) ||
        JSON.stringify(verifiedOperationalLinks(record.operationalBlockers)) !==
          JSON.stringify(operationalBlockers) ||
        JSON.stringify(
            record.assignments.filter((item) => isActive(item) && item.targetKind !== "pr")
              .map((item) => item.key.toLowerCase()).sort(),
          ) !== JSON.stringify(active)
      ) {
        throw new DirectorRefusal("conflict", "Discovery changed while the plan was prepared");
      }
      return {
        ...record,
        plan: { items: plan, createdAt: (options.now?.() ?? new Date()).toISOString() },
      };
    },
    options,
    current.record.coordinator,
  );
  return plan;
}
