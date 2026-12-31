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
  type CodexExecSession,
  type CodexExecTurn,
  readCodexExecSession,
  type RecordedTurn,
  runCodexExecTurn,
  runConsumedTurn,
  sameFolder,
  sameSession,
  startedByCodexExec,
  turnDigest,
  verifyCodexExecSession,
} from "./codex_exec.ts";
import {
  checkoutIdentity,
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
import { requireOwnedRun } from "./authority.ts";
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
  confirmContinuation,
  consumeCodexLaunch,
  type DirectorOptions,
  type LaunchEvidence,
  recheckContinuation,
  recordCodexTerminal,
  recordCodexWorkerStart,
  recordContinuation,
  recordExternalContinuation,
  recordOutcome,
  recordTransferOutcome,
  settleUnsentContinuation,
  settleUnusedLaunch,
} from "./run.ts";
import { readRun } from "./store.ts";
import { type TransferCheckoutReaders, transferChecks, transferredFrom } from "./transfer.ts";

export type LaunchCodex = (turn: CodexExecTurn) => Promise<CodexExecOutcome>;

export interface PreparedCodexHandoff {
  key: string;
  handoffId: string;
  /** Which launch of a transfer this is. An earlier, refused one can never run. */
  launchId?: string;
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
 * Code coordinator run it through the Codex CLI, and record its start and its result. Its one launch
 * is used up, and its command started, in the same step under the locks. A handoff that is refused
 * before that is saved as unused, so that its work can be prepared again.
 */
export async function startCodexHandoff<T extends PreparedCodexHandoff>(
  runId: string,
  prepared: T,
  cwd: string,
  options:
    & {
      launch?: LaunchCodex;
      isIdle?: typeof codexExecIdle;
      /** Read the live target and the selection again. A transfer cannot start without this. */
      target?: (record: RunRecord, key: string) => Promise<LaunchEvidence | void>;
    }
    & TransferCheckoutReaders = {},
): Promise<
  T | { kind: "codex-turn"; key: string; handoffId: string; outcome: CodexExecOutcome }
> {
  const { director } = options, { key, handoffId, launchId, model, effort, prompt } = prepared;
  if ((await verifyCoordinator(director)).tool !== "claude-code") return prepared;
  let { record } = await requireOwnedRun(runId, director);
  const { generation } = record.coordinator;
  const start = async (): Promise<CodexExecOutcome> => {
    const transfer = record.transferIntents?.find((item) => item.nextHandoffId === handoffId);
    const folder = await Deno.realPath(transfer?.worktree ?? cwd).catch(() => {
      throw new DirectorRefusal("unreadable", "The Codex worker's folder cannot be read");
    });
    const previous = transfer && transferredFrom(record, transfer);
    if (transfer && !(previous && options.target)) {
      throw new DirectorRefusal("conflict", "The transfer's evidence cannot be read again");
    }
    const promptDigest = await invocationDigest(prompt);
    return await runConsumedTurn(
      {
        cwd: folder,
        prompt,
        model,
        effort: effort ?? "",
        onStart: async ({ sessionRef }) => {
          await recordCodexWorkerStart(runId, key, handoffId, sessionRef, model, false, director);
        },
      },
      options.launch ?? ((turn) => runCodexExecTurn(turn, environment(director))),
      (begin) =>
        consumeCodexLaunch(
          runId,
          key,
          handoffId,
          { model, effort, launchId },
          { promptDigest, cwd: folder },
          director,
          {
            // The run as it is under the lock, which can hold more than when this start was prepared.
            target: (live) => options.target?.(live, key) ?? Promise.resolve(),
            ...(transfer ? transferChecks(transfer, previous!, folder, options) : {}),
            start: (used) => {
              record = used;
              begin();
            },
          },
        ),
    );
  };
  let outcome = await start().catch(async (error) => {
    const worker = { model, effort, launchId, generation };
    await settleUnusedLaunch(runId, key, handoffId, worker, director);
    throw error;
  });
  if (outcome.turn !== "unknown" && !outcome.evidence.notStarted) {
    const { sessionRef } = outcome.evidence;
    /** Nothing uses the session any more, and it holds only the turn that the command proved. */
    const settled = async () => {
      if (!await (options.isIdle ?? codexExecIdle)(sessionRef, handoffId)) return false;
      const { turns } = await readCodexExecSession(sessionRef!, environment(director));
      const [turn] = turns;
      return turns.length === 1 && turn.status === outcome.turn &&
        await turnDigest(turn) === outcome.evidence.verifiedTurn;
    };
    if (!await settled().catch(() => false)) {
      outcome = { evidence: outcome.evidence, turn: "unknown" };
    }
  }
  await saveResult(runId, record, prepared, codexTurnResult(outcome), director);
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

/**
 * Whether a session's first turn ran the whole instruction of this handoff in its own folder. Both
 * were saved before the launch. An older record without them proves nothing.
 */
async function givenInstruction(
  { handoffs, prAction }: Assignment,
  { prompt, cwd }: Pick<RecordedTurn, "prompt" | "cwd">,
): Promise<boolean> {
  const launch = handoffs.at(-1)?.cliLaunch ??
    (prAction?.launchConsumed
      ? { promptDigest: prAction.promptDigest, cwd: prAction.worktree }
      : undefined);
  return !!launch && typeof prompt === "string" &&
    await invocationDigest(prompt) === launch.promptDigest && await sameFolder(cwd, launch.cwd);
}

/**
 * Require that the last turn of a saved session is one that Director verified, and that nothing in it
 * changed. A turn that somebody else ran there stays in the way until the worker is reconciled,
 * however often it is tried again.
 */
export async function requireVerifiedTurn(
  { turns }: CodexExecSession,
  assignment: Assignment,
): Promise<void> {
  const verified = assignment.handoffs.at(-1)?.verifiedTurn, last = turns.at(-1);
  // An older record names no turn. Before any continuation there can only be the launched one, and it
  // must have run the saved instruction in the saved folder.
  if (
    verified
      ? !!last && await turnDigest(last) === verified
      : turns.length === 1 && !assignment.continuation?.outcome?.attempted &&
        await givenInstruction(assignment, turns[0]).catch(() => false)
  ) return;
  throw new DirectorRefusal(
    "conflict",
    "The Codex session holds a turn that Director did not verify; reconcile the worker first",
  );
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
  const unfinished = () =>
    new DirectorRefusal(
      "unreadable",
      "The Codex session does not show this handoff's finished turn",
    );
  const finishedTurn = async () => {
    const { turns: [turn, ...later] } = await verifyCodexExecSession(
      sessionId,
      worker.model,
      worker.effort,
      environment(options),
    ).catch((error) => {
      throw new DirectorRefusal("unreadable", (error as Error).message);
    });
    if (
      later.length || turn.status === "running" || !await givenInstruction(assignment, turn)
    ) throw unfinished();
    return { status: turn.status, effort: turn.effort, digest: await turnDigest(turn) };
  };
  const { status, effort, digest } = await finishedTurn();
  // Looking for its processes takes time, and one of them could still have changed the turn.
  if (!await idle(sessionId, handoffId) || (await finishedTurn()).digest !== digest) {
    throw unfinished();
  }
  if (assignment.status === "dispatched") {
    await recordCodexTerminal(
      runId,
      key,
      handoffId,
      sessionId,
      status,
      options,
      digest,
    );
    return;
  }
  await saveResult(runId, record, { key, handoffId }, {
    sessionRef: sessionId,
    reportedModel: worker.model,
    observedEffort: effort,
    observedUltracode: "unknown",
    turnStatus: status,
    verifiedTurn: digest,
  }, options);
}

export interface ResumeCodexOptions {
  director?: DirectorOptions;
  launch?: LaunchCodex;
  capacity?: () => Promise<Capacity>;
  isIdle?: typeof codexExecIdle;
  verifyWorktree?: typeof verifyAgyWorktree;
  fingerprint?: typeof worktreeFingerprint;
  /** The first target of a repair, and a check that it still matches the live pull request. */
  repairTarget?: VerifiedRepairTarget;
  recheckTarget?: (target: VerifiedRepairTarget) => Promise<void>;
  repair?: RepairResumeDependencies;
  /** The worker's session as the caller verified it, before it judged anything for this turn. */
  prior?: CodexExecSession;
}

/** Continue one verified `codex exec` session in its saved worktree. */
export async function resumeCodex(
  runId: string,
  key: string,
  prompt: string,
  options: ResumeCodexOptions = {},
): Promise<CodexExecOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
  const { repairTarget, recheckTarget } = options;
  if (repairTarget && !recheckTarget) {
    throw new DirectorRefusal("unreadable", "A repair target needs a live check before delivery");
  }
  const { director } = options, env = environment(director);
  const fingerprint = options.fingerprint ?? worktreeFingerprint;
  const idle = options.isIdle ?? codexExecIdle;
  const requireSameSession = async () => {
    if (!sameSession(await readCodexExecSession(sessionRef, env), prior)) {
      throw new DirectorRefusal(
        "conflict",
        "The saved Codex session changed before continuation",
      );
    }
  };
  /** Require that no process names the worker, and that its session is still the one first read. */
  const requireSettled = async (handoffId: string | undefined) => {
    if (!await idle(sessionRef, handoffId)) {
      throw new DirectorRefusal("conflict", "The saved Codex session is still running");
    }
    await requireSameSession();
  };
  const held = await readRun(runId, director);
  const owned = "record" in held ? activeAssignment(held.record, key) : undefined;
  const worker = owned?.worker;
  if (worker?.tool !== "codex" || !worker.sessionRef || !worker.effort) {
    throw new DirectorRefusal("unreadable", "A verified Codex session is required");
  }
  const { sessionRef, model, effort } = worker;
  if (!supportedNewLaunch("codex", model)) {
    throw new DirectorRefusal("conflict", "The saved Codex model is unavailable for continuation");
  }
  // Everything is judged for the session as it was first read, so any later change to it is noticed.
  const prior = options.prior ?? await verifyCodexExecSession(sessionRef, model, effort, env).catch(
    async (error) => {
      throw new DirectorRefusal(
        "conflict",
        await startedByCodexExec(sessionRef, env)
          ? (error as Error).message
          : "Only the Codex session that started this native worker can continue it; use the recovery commands",
      );
    },
  );
  await requireVerifiedTurn(prior, owned!);
  const repair = options.repairTarget
    ? undefined
    : await repairResumeEvidence(runId, key, director, options.repair);
  const { record, continuationId } = await claimContinuation(
    runId,
    key,
    director,
    options.repairTarget,
    repair ? repairRecheck(runId, key, repair, director, options.repair) : undefined,
    "all",
  );
  const assignment = activeAssignment(record, key);
  let turn: CodexExecTurn, before: string, receipt: ExternalReceipt;
  let refusal: { error: unknown } | undefined;
  /** Record that the claimed continuation was never sent, unless its refusal saved that already. */
  const recordUnsent = () => settleUnsentContinuation(runId, key, continuationId, director);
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
    /** Its verified folder, branch and origin. The digest shows only the commit and the changes. */
    const verifyCheckout = async (): Promise<string> => {
      const found = options.verifyWorktree ? "" : await checkoutIdentity(worktree);
      const verified = options.verifyWorktree
        ? options.verifyWorktree(worktree, repository, number)
        : assignment.skill === "fix-pr"
        ? verifyRepairWorktree(worktree, repository, prAction?.worktree)
        : verifyAgyWorktree(worktree, repository, number);
      if (!await verified) {
        throw new DirectorRefusal("unreadable", "The saved Codex worktree cannot be verified");
      }
      return found;
    };
    const checkout = await verifyCheckout();
    const handoffId = assignment.handoffs.at(-1)?.id;
    await requireSettled(handoffId);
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
      prior,
    };
    receipt = await prepareExternalReceipt("codex", sessionRef, turn.prompt, env);
    if (assignment.skill === "work-issue") {
      receipt.checkoutIdentityDigest = await invocationDigest(checkout);
    }
    if (
      receipt.transcriptPath !== prior.path ||
      receipt.prefixDigest !== await invocationDigest(prior.text)
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The saved Codex session changed before continuation",
      );
    }
    const refs = repair
      ? await invocationDigest(JSON.stringify({ pr: repair.target.pr, tip: repair.target.tip }))
      : repairTarget
      ? await invocationDigest(JSON.stringify(repairTarget))
      : undefined;
    await recordExternalContinuation(runId, key, continuationId, receipt, before, refs, director);
    // Preparing took time, so the providers are read again. The last step then judges everything
    // else once more while it holds the locks, and starts the turn before it gives them up.
    const approval = await recheckContinuation(runId, key, continuationId, director);
    turn.authorize = (start) =>
      confirmContinuation(runId, key, continuationId, {
        approval,
        checkout: async () => {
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
          }
          if (repairTarget) {
            await recheckTarget!(repairTarget);
            await verifyReservedRepairCheckout(repairTarget, expected, options.fingerprint);
          }
          if (await fingerprint(worktree) !== before || await verifyCheckout() !== checkout) {
            throw new DirectorRefusal("conflict", "The saved worktree changed before delivery");
          }
        },
        worker: () => requireSettled(handoffId),
        // Looking for its processes took time. The session is read last, because a turn can hide there.
        settled: async () => {
          if (await verifyCheckout() !== checkout || await fingerprint(worktree) !== before) {
            throw new DirectorRefusal("conflict", "The saved worktree changed before delivery");
          }
          await requireSameSession();
        },
        start,
      }, director).catch((error) => {
        refusal = { error };
        throw error;
      });
  } catch (error) {
    await recordUnsent();
    throw error;
  }
  let outcome: CodexExecOutcome;
  try {
    outcome = await (options.launch ?? ((input) => runCodexExecTurn(input, env)))(turn);
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  if (refusal && outcome.evidence.notStarted) {
    await recordUnsent();
    throw refusal.error;
  }
  let after: string | undefined;
  try {
    after = await fingerprint(turn.cwd);
  } catch { /* Progress remains unknown. */ }
  // A command that never started has nothing to prove, and leaves its receipt unused.
  if (!outcome.evidence.notStarted) {
    try {
      if (!await idle(sessionRef)) throw new Error("The continued Codex session is still running");
      // Read last: a turn that ran while the worktree was read could have changed it.
      const ended = await codexContinuationTurn(receipt, turn.prompt);
      if (
        ended.status !== outcome.turn ||
        await turnDigest(ended) !== outcome.evidence.verifiedTurn
      ) throw new Error("The continued Codex session is unverified");
      if (repair) {
        if (!after) throw new Error("The continued worktree cannot be read");
        await recheckContinuedRepair(
          runId,
          key,
          continuationId,
          after,
          repair,
          director,
          options.repair,
        );
      }
      if (repairTarget) await recheckTarget!(repairTarget);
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
