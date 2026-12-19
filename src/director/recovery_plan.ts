/** Read-only fresh-plan check before releasing an existing issue worker's recovery hold. */
import { agyModelLabel } from "../../hooks/lib/check_agy_model.ts";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { issueKey } from "./discovery.ts";
import { CLAUDE_LABELS, CODEX_LABELS } from "./dispatch.ts";
import { checkIssueEligibility } from "./eligibility.ts";
import { planDiscovery, type PlanEvidence } from "./plan.ts";
import { hasPostMergeManualStep } from "./readiness.ts";
import { activeAssignment, allowanceForWorker, isActive, type RunRecord } from "./record.ts";
import type { Allowance } from "./operator_capacity.ts";
import type { Capacity } from "./quota.ts";
import type { DirectorOptions } from "./run.ts";
import { listRuns } from "./store.ts";

export function liveRecoveryPlan(
  runId: string,
  discover: DiscoveryProducer,
  plan: () => Promise<PlanEvidence>,
  queue: { items: unknown[]; uncertain: number },
  capacity: (allowance: Allowance) => Promise<Capacity>,
  options: DirectorOptions = {},
  stale?: (assignment: NonNullable<ReturnType<typeof activeAssignment>>) => Promise<boolean>,
) {
  return async (record: RunRecord, key: string): Promise<boolean> => {
    if (
      record.scope.kind === "prs" || queue.uncertain !== 0 ||
      JSON.stringify((record.reviewQueue as { items?: unknown } | undefined)?.items) !==
        JSON.stringify(queue.items)
    ) return false;
    const scope = record.scope.kind === "epic"
      ? { kind: "epic" as const, ref: { repo: record.scope.repository, number: record.scope.epic } }
      : { kind: "urgent" as const, repo: record.scope.repository };
    const [snapshot, evidence, runs] = await Promise.all([
      discover(scope),
      plan(),
      listRuns(options),
    ]);
    if (
      runs.some((item) => !("record" in item)) ||
      runs.some((item) =>
        "record" in item && item.runId !== runId &&
        item.record.assignments.some((assignment) =>
          assignment.key.toLowerCase() === key.toLowerCase() && isActive(assignment)
        )
      )
    ) return false;
    const assignment = activeAssignment(record, key);
    const active = record.assignments.filter((item) => isActive(item) && item.targetKind !== "pr")
      .map((item) => item.key.toLowerCase());
    const rows = planDiscovery(snapshot, {
      ...evidence,
      active: [...new Set([...evidence.active, ...active])],
    });
    if (!assignment) return true;
    if (
      assignment.targetKind === "pr" || assignment.skill !== "work-issue" ||
      rows.find((row) => row.key === key.toLowerCase())?.status !== "active"
    ) return false;
    const issue = snapshot.issues.find((item) => issueKey(item.ref) === key.toLowerCase());
    if (
      !issue || issue.state !== "open" || issue.epic ||
      !snapshot.dependencyClear.some((item) => issueKey(item.ref) === key.toLowerCase()) ||
      issue.labels.includes("Blocked") ||
      (issue.labels.includes("Josh") && !hasPostMergeManualStep(issue.body))
    ) return false;
    const label = assignment.worker.tool === "codex"
      ? CODEX_LABELS[assignment.worker.model]
      : assignment.worker.tool === "claude-code"
      ? CLAUDE_LABELS[assignment.worker.model]
      : agyModelLabel(assignment.worker.model);
    const allowance = allowanceForWorker(assignment.worker);
    const eligible = !!label &&
      checkIssueEligibility(issue.labels, loadModelLabels(), label, false).eligible;
    const triaged = !eligible && assignment.status === "intended" && !!stale &&
      (evidence.choices[key.toLowerCase()] ?? []).some((choice) =>
        choice.worker === assignment.worker.model && choice.tool === assignment.worker.tool &&
        choice.effort === assignment.worker.effort && choice.eligible && choice.reviewerEligible &&
        choice.workerAvailable && choice.reviewerAvailable
      ) && await stale(assignment);
    return !!label && !!allowance && (eligible || triaged) &&
      await capacity(allowance) === "available";
  };
}
