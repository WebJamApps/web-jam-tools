/** Bind a stale-assignment judgment to the current coordinator, plan and complete issue metadata. */
import { requireOwnedRun } from "./authority.ts";
import { issueKey } from "./discovery.ts";
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { invocationDigest } from "./invocation.ts";
import { challengePlan, type Judgment, modelLabel, type PlanSource } from "./plan_assessment.ts";
import { digest, normalized, type PickupSource, validateIssue } from "./routing.ts";
import { type DirectorOptions, updateRun } from "./run.ts";
import { isActive } from "./record.ts";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { availableReviewer } from "./launch_models.ts";
import type { StaleSource } from "./stale.ts";

interface Receipt {
  key: string;
  oldLabel: string;
  workerLabel: string;
  worker: string;
  tool: Judgment["tool"];
  effort: string;
  reviewer: string;
  reason: string;
  planDigest: string;
  metadataDigest: string;
  evidenceRef: string;
  sessionId: string;
  observedAt: string;
  validUntil: string;
}

export async function challengeStale(
  runId: string,
  repo: string,
  number: number,
  pickup: PickupSource,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
  source?: PlanSource,
) {
  const { record } = await requireOwnedRun(runId, options);
  const key = issueKey({ repo, number });
  const [plan, issue] = await Promise.all([
    challengePlan(runId, discover, options, source),
    pickup.readIssue(repo, number),
  ]);
  validateIssue(issue, repo, number);
  const selected = plan.snapshot.issues.filter((item) => issueKey(item.ref) === key);
  const work = plan.work.filter((item) => item.key === key);
  const labels = issue.labels.filter((label) => loadModelLabels().has(label));
  const active = record.assignments.filter((item) =>
    item.key.toLowerCase() === key && isActive(item)
  );
  const pending = record.staleIntents?.filter((item) =>
    item.assignment.toLowerCase() === key &&
    ["intended", "verified"].includes(item.status)
  ) ?? [];
  const previous = record.staleAssessment as Receipt | undefined;
  const intent = pending.length === 1 ? pending[0] : undefined;
  const recovery = intent && active.length === 1 && active[0].status === "intended" &&
      !active[0].worker.sessionRef && !active[0].worktree && !active[0].handoffs.at(-1)?.outcome &&
      active[0].handoffs.at(-1)?.id === intent.handoffId && previous?.key === key &&
      previous.evidenceRef === intent.evidenceRef && previous.oldLabel === intent.oldLabel &&
      previous.workerLabel === intent.workerLabel && previous.reason === intent.reason &&
      active[0].worker.model === previous.worker && active[0].worker.tool === previous.tool &&
      active[0].worker.effort === previous.effort
    ? { intent, previous, assignment: active[0] }
    : undefined;
  const originalLabels = recovery && labels[0] === recovery.intent.workerLabel
    ? [
      ...issue.labels.filter((label) => label !== recovery.intent.workerLabel),
      recovery.intent.oldLabel,
    ]
    : issue.labels;
  const metadataDigest = await digest(normalized(issue, originalLabels));
  if (
    selected.length !== 1 || selected[0].state !== "open" || selected[0].epic ||
    !plan.snapshot.dependencyClear.some((item) => issueKey(item.ref) === key) ||
    work.length !== 1 || work[0].state !== "clean" || labels.length !== 1 ||
    labels[0] === "Fable" ||
    (active.length > 0 && !recovery) || pending.length > (recovery ? 1 : 0) ||
    (recovery &&
      (!labels.every((label) =>
        [recovery.intent.oldLabel, recovery.intent.workerLabel].includes(label)
      ) ||
        metadataDigest !== recovery.intent.metadataDigest)) ||
    selected[0].title !== issue.title || selected[0].body !== issue.body ||
    JSON.stringify([...selected[0].labels].sort()) !== JSON.stringify([...issue.labels].sort())
  ) {
    throw new Error("A clean, scoped, dependency-clear issue with one model label is required");
  }
  const challenge = await invocationDigest(
    JSON.stringify({ runId, key, plan: plan.digest, metadataDigest, recovery }),
  );
  return {
    key,
    plan,
    issue,
    oldLabel: recovery?.intent.oldLabel ?? labels[0],
    metadataDigest,
    digest: challenge,
    recovery,
  };
}

export async function attestStale(
  runId: string,
  repo: string,
  number: number,
  input: unknown,
  pickup: PickupSource,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
  source?: PlanSource,
): Promise<void> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Malformed triage judgment");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",") !==
      "clearMismatch,digest,effort,noConflictingChoice,reason,reviewer,tool,worker" ||
    value.clearMismatch !== true || value.noConflictingChoice !== true ||
    typeof value.digest !== "string" || typeof value.worker !== "string" ||
    typeof value.tool !== "string" || typeof value.effort !== "string" ||
    typeof value.reviewer !== "string" || !value.reviewer.trim() ||
    typeof value.reason !== "string" || !value.reason.trim() || value.reason.length > 2000
  ) {
    throw new Error("A clear and unconflicted scoped triage judgment is required");
  }
  const current = await challengeStale(runId, repo, number, pickup, discover, options, source);
  const worker = {
    key: current.key,
    worker: value.worker,
    tool: value.tool,
    effort: value.effort,
    reviewer: value.reviewer,
    minutes: 1,
    uncertain: true,
    fitsCapacity: true,
  } as Judgment;
  const workerLabel = modelLabel(worker);
  if (
    current.digest !== value.digest || !workerLabel || !availableReviewer(worker.reviewer) ||
    workerLabel === current.oldLabel || current.recovery &&
      (workerLabel !== current.recovery.intent.workerLabel ||
        worker.worker !== current.recovery.previous.worker ||
        worker.tool !== current.recovery.previous.tool ||
        worker.effort !== current.recovery.previous.effort ||
        worker.reviewer !== current.recovery.previous.reviewer ||
        value.reason !== current.recovery.intent.reason)
  ) throw new Error("Triage evidence or worker changed");
  const { record } = await requireOwnedRun(runId, options);
  const now = options.now?.() ?? new Date();
  const receipt: Receipt = {
    key: current.key,
    oldLabel: current.oldLabel,
    workerLabel,
    worker: worker.worker,
    tool: worker.tool,
    effort: worker.effort,
    reviewer: worker.reviewer,
    reason: value.reason,
    planDigest: current.plan.digest,
    metadataDigest: current.metadataDigest,
    evidenceRef: current.recovery?.intent.evidenceRef ?? `triage:${current.digest}`,
    sessionId: record.coordinator.sessionId,
    observedAt: now.toISOString(),
    validUntil: new Date(now.getTime() + 10 * 60_000).toISOString(),
  };
  await updateRun(
    runId,
    (latest) => {
      if (
        current.recovery && (
          JSON.stringify(latest.staleAssessment) !== JSON.stringify(current.recovery.previous) ||
          !latest.staleIntents?.some((item) =>
            JSON.stringify(item) === JSON.stringify(current.recovery!.intent)
          ) ||
          !latest.assignments.some((item) =>
            JSON.stringify(item) === JSON.stringify(current.recovery!.assignment)
          )
        )
      ) throw new Error("Triage ownership changed");
      return { ...latest, staleAssessment: receipt };
    },
    options,
    record.coordinator,
  );
}

/** Read only the session-bound receipt, with metadata rechecked before and after its guarded edit. */
export function assessedStaleSource(
  runId: string,
  pickup: PickupSource,
  options: DirectorOptions = {},
): StaleSource {
  return {
    async assess(repository, number) {
      const { record } = await requireOwnedRun(runId, options);
      const receipt = record.staleAssessment as Receipt | undefined;
      const key = issueKey({ repo: repository, number });
      if (
        !receipt || !availableReviewer(receipt.reviewer) || receipt.key !== key ||
        receipt.sessionId !== record.coordinator.sessionId ||
        !(Date.parse(receipt.validUntil) > (options.now?.() ?? new Date()).getTime())
      ) {
        throw new Error("Current triage judgment is required");
      }
      const issue = await pickup.readIssue(repository, number);
      validateIssue(issue, repository, number);
      const labels = issue.labels.filter((label) => loadModelLabels().has(label));
      const intent = record.staleIntents?.find((item) =>
        item.assignment.toLowerCase() === key &&
        item.oldLabel === receipt.oldLabel && item.workerLabel === receipt.workerLabel &&
        item.evidenceRef === receipt.evidenceRef && ["intended", "verified"].includes(item.status)
      );
      if (
        labels.length !== 1 ||
        ![receipt.oldLabel, ...(intent ? [receipt.workerLabel] : [])].includes(labels[0]) ||
        await digest(normalized(
            issue,
            labels[0] === receipt.oldLabel ? issue.labels : [
              ...issue.labels.filter((label) => label !== receipt.workerLabel),
              receipt.oldLabel,
            ],
          )) !== receipt.metadataDigest
      ) {
        throw new Error("Triaged issue metadata changed");
      }
      return {
        oldLabel: receipt.oldLabel,
        workerLabel: receipt.workerLabel,
        reason: receipt.reason,
        evidenceRef: receipt.evidenceRef,
        observedAt: receipt.observedAt,
        validUntil: receipt.validUntil,
        clearMismatch: true,
        conflictingHumanChoice: false,
        reviewerAvailable: true,
        independentReviewer: true,
        request: {
          repository,
          number,
          skill: "work-issue" as const,
          issueReviewer: receipt.reviewer,
          worker: {
            tool: receipt.tool,
            model: receipt.worker,
            effort: receipt.effort,
            ...(receipt.tool === "claude-code" ? { ultracode: false } : {}),
          },
        },
      };
    },
  };
}
