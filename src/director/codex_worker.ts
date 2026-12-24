/**
 * src/director/codex_worker.ts — start, continue and reconcile the Codex workers of a run that a
 * Claude Code session coordinates ("Starting Director with Astra or Opus" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * A Codex coordinator starts native children and never comes through here to start one. Either tool
 * may continue a session that `codex exec` started, because a saved session has no parent.
 */
import {
  codexExecIdle,
  type CodexExecOutcome,
  type CodexExecTurn,
  runCodexExecTurn,
  sameFolder,
  startedByCodexExec,
  verifyCodexExecSession,
} from "./codex_exec.ts";
import {
  continuationInstructions,
  recheckContinuedRepair,
  repairRecheck,
  type RepairResumeDependencies,
  repairResumeEvidence,
  verifyAgyWorktree,
  verifyRepairWorktree,
  verifyReservedRepairCheckout,
} from "./dispatch.ts";
import {
  codexContinuationTurn,
  type ExternalReceipt,
  prepareExternalReceipt,
} from "./external_receipt.ts";
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { invocationDigest } from "./invocation.ts";
import { supportedNewLaunch } from "./launch_models.ts";
import { inspectOperatorCapacity } from "./operator_capacity.ts";
import { worktreeFingerprint } from "./progress.ts";
import type { Capacity } from "./quota.ts";
import {
  activeAssignment,
  type Assignment,
  type HandoffEvidence,
  type RunRecord,
  sameCoordinator,
  type VerifiedRepairTarget,
} from "./record.ts";
import {
  claimContinuation,
  type DirectorOptions,
  recordCodexTerminal,
  recordCodexWorkerStart,
  recordContinuation,
  recordExternalContinuation,
  recordOutcome,
  recordTransferOutcome,
} from "./run.ts";
import { readRun } from "./store.ts";

export type LaunchCodex = (turn: CodexExecTurn) => Promise<CodexExecOutcome>;

export interface PreparedCodexHandoff {
  key: string;
  handoffId: string;
  model: string;
  effort?: string;
  prompt: string;
}

const environment = (options?: DirectorOptions) =>
  options?.env ?? ((name: string) => Deno.env.get(name));

/** What the record keeps of a turn: an unproven ending stays out of it. */
export const codexTurnResult = ({ evidence, turn }: CodexExecOutcome): HandoffEvidence => ({
  ...evidence,
  ...(turn === "unknown" ? {} : { turnStatus: turn }),
});

/** Record a handoff's result where it belongs: with the transfer that is launching, or alone. */
async function saveResult(
  runId: string,
  record: RunRecord,
  { key, handoffId }: Pick<PreparedCodexHandoff, "key" | "handoffId">,
  evidence: HandoffEvidence,
  options?: DirectorOptions,
): Promise<void> {
  const transfer = record.transferIntents?.find((item) =>
    item.nextHandoffId === handoffId && item.status === "launching"
  );
  if (transfer) {
    await recordTransferOutcome(
      runId,
      transfer.id,
      key,
      handoffId,
      evidence,
      undefined,
      options,
    );
  } else await recordOutcome(runId, key, handoffId, evidence, options);
}

/**
 * Hand a prepared handoff back to a Codex coordinator, whose own agent tool starts it. For a Claude
 * Code coordinator run it through the Codex CLI and record its start and its result.
 */
export async function startCodexHandoff<T extends PreparedCodexHandoff>(
  runId: string,
  prepared: T,
  cwd: string,
  options: { director?: DirectorOptions; launch?: LaunchCodex } = {},
): Promise<
  T | { kind: "codex-turn"; key: string; handoffId: string; outcome: CodexExecOutcome }
> {
  const { director } = options, { key, handoffId, model, effort, prompt } = prepared;
  if ((await verifyCoordinator(director)).tool !== "claude-code") return prepared;
  const saved = await readRun(runId, director);
  if (!("record" in saved)) throw new DirectorRefusal("unreadable", "The run cannot be read");
  const transfer = saved.record.transferIntents?.find((item) => item.nextHandoffId === handoffId);
  const launch = options.launch ?? ((turn) => runCodexExecTurn(turn, environment(director)));
  let outcome: CodexExecOutcome;
  try {
    outcome = await launch({
      cwd: transfer?.worktree ?? cwd,
      prompt,
      model,
      effort: effort ?? "",
      onStart: async ({ sessionRef }) => {
        await recordCodexWorkerStart(runId, key, handoffId, sessionRef, model, false, director);
      },
    });
  } catch {
    // It may have started before the failure: retain ownership until checked.
    outcome = { evidence: {}, turn: "unknown" };
  }
  await saveResult(runId, saved.record, prepared, codexTurnResult(outcome), director);
  return { kind: "codex-turn", key, handoffId, outcome };
}

/** Do the same with a launch command's result when it is a handoff for the native agent tool. */
export async function startReturnedHandoff(
  runId: string,
  result: unknown,
  cwd: string,
  options: Parameters<typeof startCodexHandoff>[3],
): Promise<unknown> {
  return (result as { kind?: unknown } | undefined)?.kind === "native-handoff"
    ? await startCodexHandoff(runId, result as PreparedCodexHandoff, cwd, options)
    : result;
}

/** Whether the first instruction of a session is the one that this handoff was given. */
async function givenInstruction(
  assignment: Assignment,
  handoffId: string,
  prompt: string | null | undefined,
): Promise<boolean> {
  if (typeof prompt !== "string") return false;
  return assignment.prAction
    ? await invocationDigest(prompt) === assignment.prAction.promptDigest
    : prompt.startsWith(`Director handoff: ${handoffId}\n`);
}

/**
 * Record the result of a CLI worker whose launching command was interrupted. Only its own saved
 * session counts. Anything unproven is refused and leaves the record as it was.
 */
export async function observeCodexExecHandoff(
  runId: string,
  key: string,
  handoffId: string,
  sessionId: string,
  options: DirectorOptions = {},
  idle = codexExecIdle,
): Promise<void> {
  const coordinator = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (!("record" in saved) || !sameCoordinator(saved.record.coordinator, coordinator)) {
    throw new DirectorRefusal("unreadable", "The owned run cannot be read");
  }
  const { record } = saved, assignment = activeAssignment(record, key);
  const handoff = assignment?.handoffs.at(-1), worker = assignment?.worker;
  if (
    !assignment || worker?.tool !== "codex" || handoff?.id !== handoffId ||
    !["intended", "uncertain", "dispatched"].includes(assignment.status) ||
    (worker.sessionRef ?? handoff.started?.sessionRef ?? sessionId) !== sessionId ||
    assignment.continuation
  ) throw new DirectorRefusal("conflict", "The Codex CLI handoff is not active");
  const session = await verifyCodexExecSession(
    sessionId,
    worker.model,
    worker.effort,
    environment(options),
  ).catch((error) => {
    throw new DirectorRefusal("unreadable", (error as Error).message);
  });
  const [turn, ...later] = session.turns;
  const folder = assignment.prAction?.worktree ??
    record.transferIntents?.find((item) => item.nextHandoffId === handoffId)?.worktree;
  if (
    later.length || turn.status === "running" ||
    !await givenInstruction(assignment, handoffId, turn.prompt) ||
    (folder !== undefined && !await sameFolder(turn.cwd, folder)) ||
    !await idle(sessionId, handoffId)
  ) {
    throw new DirectorRefusal(
      "unreadable",
      "The Codex session does not show this handoff's finished turn",
    );
  }
  if (assignment.status === "dispatched") {
    await recordCodexTerminal(runId, key, handoffId, sessionId, turn.status, options);
    return;
  }
  await saveResult(runId, record, { key, handoffId }, {
    sessionRef: sessionId,
    reportedModel: worker.model,
    observedEffort: turn.effort,
    observedUltracode: "unknown",
    turnStatus: turn.status,
  }, options);
}

export interface ResumeCodexOptions {
  director?: DirectorOptions;
  launch?: LaunchCodex;
  capacity?: () => Promise<Capacity>;
  isIdle?: typeof codexExecIdle;
  verifyWorktree?: typeof verifyAgyWorktree;
  fingerprint?: typeof worktreeFingerprint;
  repairTarget?: VerifiedRepairTarget;
  repair?: RepairResumeDependencies;
}

/** Continue one verified `codex exec` session in its saved worktree. */
export async function resumeCodex(
  runId: string,
  key: string,
  prompt: string,
  options: ResumeCodexOptions = {},
): Promise<CodexExecOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
  const { director } = options, env = environment(director);
  const fingerprint = options.fingerprint ?? worktreeFingerprint;
  const idle = options.isIdle ?? codexExecIdle;
  const held = await readRun(runId, director);
  const worker = "record" in held ? activeAssignment(held.record, key)?.worker : undefined;
  if (worker?.tool !== "codex" || !worker.sessionRef || !worker.effort) {
    throw new DirectorRefusal("unreadable", "A verified Codex session is required");
  }
  const { sessionRef, model, effort } = worker;
  if (!supportedNewLaunch("codex", model)) {
    throw new DirectorRefusal("conflict", "The saved Codex model is unavailable for continuation");
  }
  if (!await startedByCodexExec(sessionRef, env)) {
    throw new DirectorRefusal(
      "conflict",
      "Only the Codex session that started this native worker can continue it; use the recovery commands",
    );
  }
  const repair = options.repairTarget
    ? undefined
    : await repairResumeEvidence(runId, key, director, options.repair);
  const { record, continuationId } = await claimContinuation(
    runId,
    key,
    director,
    options.repairTarget,
    repair ? repairRecheck(runId, key, repair, director, options.repair) : undefined,
  );
  const assignment = activeAssignment(record, key);
  let turn: CodexExecTurn, before: string, receipt: ExternalReceipt | undefined;
  try {
    if (!assignment?.worktree || assignment.worker.sessionRef !== sessionRef) {
      throw new DirectorRefusal("unreadable", "The worker's saved worktree is required");
    }
    const report = options.capacity
      ? { status: await options.capacity(), invalid: false }
      : await inspectOperatorCapacity(runId, "codex", director);
    if (
      report.invalid ||
      (options.capacity ? report.status !== "available" : report.status === "exhausted")
    ) {
      throw new DirectorRefusal("conflict", "Codex capacity is unavailable or unknown");
    }
    const { worktree, repository, number, prAction } = assignment;
    const verified = options.verifyWorktree
      ? options.verifyWorktree(worktree, repository, number)
      : assignment.skill === "fix-pr"
      ? verifyRepairWorktree(worktree, repository, prAction?.worktree)
      : verifyAgyWorktree(worktree, repository, number);
    if (!await verified) {
      throw new DirectorRefusal("unreadable", "The saved Codex worktree cannot be verified");
    }
    await verifyCodexExecSession(sessionRef, model, effort, env);
    if (!await idle(sessionRef, assignment.handoffs.at(-1)?.id)) {
      throw new DirectorRefusal("conflict", "The saved Codex session is still running");
    }
    before = await fingerprint(worktree);
    const expected = (options.repairTarget ? prAction?.worktreeDigest : undefined) ??
      assignment.worktreeDigest ??
      (assignment.skill === "fix-pr" ? prAction?.worktreeDigest : undefined);
    if (!expected || before !== expected) {
      throw new DirectorRefusal("conflict", "The saved worktree changed before continuation");
    }
    if (options.repairTarget) {
      await verifyReservedRepairCheckout(options.repairTarget, expected, options.fingerprint);
    }
    turn = {
      cwd: worktree,
      prompt: await continuationInstructions(
        assignment,
        continuationId,
        prompt,
        options.repairTarget,
        repair,
      ),
      model,
      effort,
      sessionRef,
    };
    if (repair) {
      await recheckContinuedRepair(
        runId,
        key,
        continuationId,
        before,
        repair,
        director,
        options.repair,
      );
      receipt = await prepareExternalReceipt("codex", sessionRef, turn.prompt, env);
      const { pr, tip } = repair.target;
      const refs = await invocationDigest(JSON.stringify({ pr, tip }));
      await recordExternalContinuation(
        runId,
        key,
        continuationId,
        receipt,
        before,
        refs,
        director,
      );
    }
  } catch (error) {
    const end = undefined;
    await recordContinuation(
      runId,
      key,
      continuationId,
      { notStarted: true },
      true,
      end,
      end,
      end,
      director,
    );
    throw error;
  }
  let outcome: CodexExecOutcome;
  try {
    outcome = await (options.launch ?? ((input) => runCodexExecTurn(input, env)))(turn);
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  let after: string | undefined;
  try {
    after = await fingerprint(turn.cwd);
  } catch { /* Progress remains unknown. */ }
  // A command that never started has nothing to prove, and leaves its receipt unused.
  if (receipt && !outcome.evidence.notStarted) {
    try {
      const ended = await codexContinuationTurn(receipt, turn.prompt);
      if (!after || ended.status !== outcome.turn || !await idle(sessionRef)) {
        throw new Error("The continued Codex session is unverified");
      }
      await recheckContinuedRepair(
        runId,
        key,
        continuationId,
        after,
        repair!,
        director,
        options.repair,
      );
    } catch {
      outcome = { evidence: {}, turn: "unknown" };
      after = undefined;
    }
  }
  const changed = after === undefined ? undefined : after !== before;
  await recordContinuation(
    runId,
    key,
    continuationId,
    codexTurnResult(outcome),
    outcome.turn !== "unknown",
    changed,
    undefined,
    undefined,
    director,
    after ? { path: turn.cwd, digest: after } : undefined,
  );
  return {
    ...outcome,
    ...(assignment.continuation?.askObstacle ? { followUp: "ask-obstacle" as const } : {}),
    ...(changed === undefined ? { progressUnavailable: true } : {}),
  };
}
