/** Observe a delivered external continuation without sending it again. */
import { requireOwnedRun } from "./authority.ts";
import { observeClaudeSettings } from "./claude.ts";
import { verifyAgySession } from "./agy.ts";
import { codexExecStopped, sameFolder, turnDigest } from "./codex_exec.ts";
import {
  codexContinuationTurn,
  prepareExternalReceipt,
  verifyExternalReceipt,
} from "./external_receipt.ts";
import { invocationDigest } from "./invocation.ts";
import { worktreeFingerprint } from "./progress.ts";
import {
  ACTIVE_STATUSES,
  activeAssignment,
  assignmentAllowances,
  hasBlockingQuestion,
  reservationReleased,
} from "./record.ts";
import { type DirectorOptions, recordContinuation, requireRecovered } from "./run.ts";
import { listRuns } from "./store.ts";
import { type StoppedRepairDependencies, verifyStoppedRepair } from "./stopped_repair.ts";
import { checkoutIdentity, verifyAgyWorktree } from "./dispatch.ts";

export interface ExternalObservationDependencies {
  fingerprint?: typeof worktreeFingerprint;
  repair?: StoppedRepairDependencies;
  receipt?: typeof verifyExternalReceipt;
  claudeSettings?: typeof observeClaudeSettings;
  agySession?: typeof verifyAgySession;
  codexStopped?: typeof codexExecStopped;
  locate?: typeof prepareExternalReceipt;
  verifyWorktree?: typeof verifyAgyWorktree;
  checkoutIdentity?: typeof checkoutIdentity;
}

export async function observeExternalContinuation(
  runId: string,
  key: string,
  id: string,
  options: DirectorOptions = {},
  dependencies: ExternalObservationDependencies = {},
) {
  const { record, identity } = await requireOwnedRun(runId, options);
  requireRecovered(record);
  const assignment = activeAssignment(record, key), continuation = assignment?.continuation;
  const receipt = continuation?.external;
  if (
    !assignment || assignment.status !== "dispatched" || !assignment.worktree ||
    !(assignment.worktreeDigest ?? assignment.prAction?.worktreeDigest) ||
    !(assignment.skill === "fix-pr" && assignment.prAction ||
      assignment.skill === "work-issue" && assignment.worker.tool === "codex") ||
    !["claude-code", "agy", "codex"].includes(assignment.worker.tool) ||
    !continuation || continuation.withdrawal || continuation.id !== id ||
    continuation.outcome?.status === "observed" ||
    !receipt ||
    reservationReleased(continuation.allowanceReservation) ||
    hasBlockingQuestion(record, key, assignmentAllowances(assignment)) ||
    receipt.coordinatorSessionId !== identity.sessionId ||
    continuation.coordinatorGeneration !== record.coordinator.generation ||
    receipt.sessionId !== assignment.worker.sessionRef
  ) {
    throw new Error("The saved external continuation is unavailable");
  }
  if (
    record.recoveryHolds?.some((item) => item.toLowerCase() === key.toLowerCase()) &&
    !record.recoveryReceiptHolds?.some((item) =>
      item.key.toLowerCase() === key.toLowerCase() && item.continuationId === id &&
      item.coordinatorSessionId === identity.sessionId &&
      item.coordinatorGeneration === record.coordinator.generation
    )
  ) throw new Error("The assignment has an unrelated recovery hold");
  if (assignment.skill === "work-issue") {
    if (
      (record.transferIntents ?? []).some((item) =>
        item.assignment.toLowerCase() === key.toLowerCase() && item.status !== "completed"
      ) || [...record.routingIntents ?? [], ...record.staleIntents ?? []].some((item) =>
        item.assignment.toLowerCase() === key.toLowerCase() &&
        (item.status !== "launching" || !record.assignments.some((other) =>
          other.key.toLowerCase() === key.toLowerCase() && other.handoffs.some((handoff) =>
            handoff.id === item.handoffId &&
            ["dispatched", "failed"].includes(handoff.outcome?.status ?? "")
          )
        ))
      )
    ) throw new Error("The issue has unresolved recovery evidence");
  }
  const verifyOtherOwners = async () => {
    if (assignment.skill !== "work-issue") return;
    for (const entry of await listRuns(options)) {
      if (!("record" in entry)) throw new Error("Issue ownership is unreadable");
      if (
        entry.record.assignments.some((other) =>
          ACTIVE_STATUSES.includes(other.status) &&
          !(entry.runId === runId && other.key.toLowerCase() === key.toLowerCase()) &&
          (other.key.toLowerCase() === key.toLowerCase() || other.worktree === assignment.worktree)
        )
      ) throw new Error("Another run owns the issue or checkout");
    }
  };
  const { tool } = assignment.worker;
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const verifySession = async () => {
    if (tool === "codex") {
      if (!await (dependencies.codexStopped ?? codexExecStopped)(assignment, env)) {
        throw new Error("The Codex worker is still running");
      }
      const turn = await codexContinuationTurn(receipt), { model, effort, cwd } = turn;
      if (
        model !== assignment.worker.model || effort !== assignment.worker.effort ||
        !await sameFolder(cwd, assignment.worktree!)
      ) throw new Error("The Codex worker's settings or folder changed");
      return {
        effort,
        ultracode: "unknown" as const,
        verifiedTurn: await turnDigest(turn),
        turnStatus: turn.status,
      };
    }
    if (tool === "claude-code") {
      const settings = await (dependencies.claudeSettings ?? observeClaudeSettings)(
        receipt.sessionId,
        assignment.worker.model,
        env("HOME"),
      );
      if (
        settings.effort !== assignment.worker.effort ||
        (assignment.worker.ultracode && settings.ultracode !== "on")
      ) throw new Error("Claude session settings changed");
      return settings;
    }
    if (
      !await (dependencies.agySession ?? verifyAgySession)(
        receipt.sessionId,
        assignment.worker.model,
        env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
        assignment.worktree,
      )
    ) {
      throw new Error("The agy conversation is unverified");
    }
    return { effort: "high", ultracode: "unknown" as const };
  };
  const after = await (dependencies.fingerprint ?? worktreeFingerprint)(assignment.worktree);
  if (!/^[a-f0-9]{64}$/i.test(after)) throw new Error("The repair checkout is unreadable");
  const before = assignment.worktreeDigest ?? assignment.prAction!.worktreeDigest;
  const checkout = assignment.skill === "work-issue"
    ? await (dependencies.checkoutIdentity ?? checkoutIdentity)(assignment.worktree)
    : undefined;
  const inspect = async () => {
    await verifyOtherOwners();
    if (!await (dependencies.receipt ?? verifyExternalReceipt)(tool, receipt)) {
      throw new Error("The exact external continuation is unverified");
    }
    if (
      (await (dependencies.locate ?? prepareExternalReceipt)(tool, receipt.sessionId, "", env))
        .transcriptPath !== receipt.transcriptPath
    ) {
      throw new Error("The worker transcript changed");
    }
    const settings = await verifySession();
    if (assignment.skill === "fix-pr") {
      const target = assignment.handoffs.at(-1)?.verifiedTarget;
      const savedTarget = target && await invocationDigest(JSON.stringify(target)) ===
          receipt.repairRefsDigest;
      const verified = await verifyStoppedRepair(runId, key, options, {
        ...dependencies.repair,
        pendingContinuationId: id,
        afterDigest: after,
        receiptOnly: true,
        ...(savedTarget ? { initialTarget: target } : {}),
      });
      const { pr, tip } = verified.target;
      if (savedTarget) {
        if (
          pr.repository.toLowerCase() !== target.repository.toLowerCase() ||
          pr.number !== target.number || pr.head !== target.head ||
          pr.headBranch !== target.branch ||
          pr.baseBranch !== target.baseBranch || pr.base !== target.reportedBase ||
          tip !== target.baseTip
        ) throw new Error("The initial repair target changed");
      } else if (await invocationDigest(JSON.stringify({ pr, tip })) !== receipt.repairRefsDigest) {
        throw new Error("The repair target changed");
      }
    } else if (
      receipt.worktreeDigest !== before || !receipt.checkoutIdentityDigest ||
      await invocationDigest(checkout!) !== receipt.checkoutIdentityDigest ||
      !await (dependencies.verifyWorktree ?? verifyAgyWorktree)(
        assignment.worktree!,
        assignment.repository,
        assignment.number,
      ) ||
      await (dependencies.checkoutIdentity ?? checkoutIdentity)(assignment.worktree!) !== checkout
    ) {
      throw new Error("The issue checkout changed identity");
    }
    if (await (dependencies.fingerprint ?? worktreeFingerprint)(assignment.worktree!) !== after) {
      throw new Error("The repair target or checkout changed during observation");
    }
    return settings;
  };
  const first = await inspect(), second = await inspect();
  if (JSON.stringify(first) !== JSON.stringify(second)) {
    throw new Error("The worker evidence changed");
  }
  return await recordContinuation(
    runId,
    key,
    id,
    {
      reportedModel: assignment.worker.model,
      sessionRef: receipt.sessionId,
      observedEffort: second.effort,
      observedUltracode: second.ultracode,
      turnStatus: "turnStatus" in second ? second.turnStatus : "finished",
      ...("verifiedTurn" in second ? { verifiedTurn: second.verifiedTurn } : {}),
    },
    true,
    after !== before,
    undefined,
    undefined,
    options,
    { path: assignment.worktree, digest: after },
    JSON.stringify(record),
    async () => {
      if (JSON.stringify(await inspect()) !== JSON.stringify(second)) {
        throw new Error("The worker evidence changed before recording");
      }
      return undefined;
    },
  );
}
