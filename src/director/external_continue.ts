/** Observe a delivered external repair continuation without sending it again. */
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
import { activeAssignment } from "./record.ts";
import { type DirectorOptions, recordContinuation } from "./run.ts";
import { type StoppedRepairDependencies, verifyStoppedRepair } from "./stopped_repair.ts";

export interface ExternalObservationDependencies {
  fingerprint?: typeof worktreeFingerprint;
  repair?: StoppedRepairDependencies;
  receipt?: typeof verifyExternalReceipt;
  claudeSettings?: typeof observeClaudeSettings;
  agySession?: typeof verifyAgySession;
  codexStopped?: typeof codexExecStopped;
  locate?: typeof prepareExternalReceipt;
}

export async function observeExternalContinuation(
  runId: string,
  key: string,
  id: string,
  options: DirectorOptions = {},
  dependencies: ExternalObservationDependencies = {},
) {
  const { record, identity } = await requireOwnedRun(runId, options);
  const assignment = activeAssignment(record, key), continuation = assignment?.continuation;
  const receipt = continuation?.external;
  if (
    !assignment || assignment.skill !== "fix-pr" || !assignment.prAction || !assignment.worktree ||
    !assignment.worktreeDigest ||
    !["claude-code", "agy", "codex"].includes(assignment.worker.tool) ||
    !continuation || continuation.id !== id || continuation.outcome?.status === "observed" ||
    !receipt ||
    receipt.coordinatorSessionId !== identity.sessionId ||
    continuation.coordinatorGeneration !== record.coordinator.generation ||
    receipt.sessionId !== assignment.worker.sessionRef
  ) {
    throw new Error("The saved external continuation is unavailable");
  }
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
      return { effort, ultracode: "unknown" as const, verifiedTurn: await turnDigest(turn) };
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
  const inspect = async () => {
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
    const verified = await verifyStoppedRepair(runId, key, options, {
      ...dependencies.repair,
      pendingContinuationId: id,
      afterDigest: after,
      receiptOnly: true,
    });
    if (
      await invocationDigest(
          JSON.stringify({ pr: verified.target.pr, tip: verified.target.tip }),
        ) !== receipt.repairRefsDigest ||
      await (dependencies.fingerprint ?? worktreeFingerprint)(assignment.worktree!) !== after
    ) {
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
      turnStatus: "finished",
      ...("verifiedTurn" in second ? { verifiedTurn: second.verifiedTurn } : {}),
    },
    true,
    after !== assignment.worktreeDigest,
    undefined,
    undefined,
    options,
    { path: assignment.worktree, digest: after },
    JSON.stringify(record),
  );
}
