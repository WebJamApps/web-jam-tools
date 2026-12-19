/** Recheck the whole plan and merge queue immediately before a new issue handoff. */
import { type DiscoveryProducer, refreshDirectorDiscovery } from "./discovery_seam.ts";
import { planDiscovery, type PlanEvidence } from "./plan.ts";
import { type QueueSource, refreshReviewQueue } from "./queue_run.ts";
import { isActive } from "./record.ts";
import { type DirectorOptions } from "./run.ts";
import { readRun } from "./store.ts";
import { DirectorRefusal } from "./identity.ts";

export async function verifyNewWorkPolicy(
  runId: string,
  target: { repository: string; number: number; model: string },
  source: { discover: DiscoveryProducer; plan: () => Promise<PlanEvidence>; queue: QueueSource },
  options: DirectorOptions = {},
): Promise<void> {
  const snapshot = await refreshDirectorDiscovery(runId, source.discover, options);
  const run = await readRun(runId, options);
  if (!("record" in run)) throw new DirectorRefusal("unreadable", "The active run cannot be read");
  const key = `${target.repository}#${target.number}`.toLowerCase();
  const active = run.record.assignments.filter((item) => isActive(item) && item.targetKind !== "pr")
    .filter((item) =>
      !(item.key.toLowerCase() === key && item.status === "intended" &&
        item.worker.model === target.model)
    )
    .map((item) => item.key.toLowerCase());
  const plan = planDiscovery(snapshot, { ...await source.plan(), active });
  const candidate = plan.find((item) => item.key === key);
  if (candidate?.status !== "candidate" || candidate.choice?.worker !== target.model) {
    throw new DirectorRefusal("conflict", "The current plan does not select this worker and issue");
  }
  const queue = await refreshReviewQueue(runId, source.queue, undefined, options);
  if (!queue.mayAssignNewIssues) {
    throw new DirectorRefusal("conflict", "The review queue is at its limit or unreadable");
  }
}
