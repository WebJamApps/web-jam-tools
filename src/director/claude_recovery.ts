/** The owner calls this inside the usual ownership and run locks. No launching or relabelling. */
import {
  activeAssignment,
  addUsageLimit,
  type Assignment,
  hasBlockingQuestion,
  isActive,
  observeContinuation,
  recordHandoffOutcome,
  type RunRecord,
  setAssignmentProgress,
} from "./record.ts";
import { inspectInterruptedTurn, InterruptionHold } from "./claude_interruption.ts";
import { interruptedCheckout } from "./interrupted_checkout.ts";
import { matchingLimit } from "./claude_limit.ts";
import type { DirectorOptions } from "./run.ts";

const attempt = (a: Assignment) =>
  a.continuation ? "continuation:" + a.continuation.id : "handoff:" + a.handoffs.at(-1)!.id;
export function interruptionCandidate(a: Assignment) {
  const h = a.handoffs.at(-1);
  const current = a.continuation?.outcome ?? h?.outcome;
  return isActive(a) && a.worker.tool === "claude-code" && !!h?.outcome?.sessionRef &&
    (a.status === "uncertain" || a.status === "dispatched") &&
    (current?.status === "uncertain" || current?.turnStatus === "blocked") &&
    current.observedPermissionMode === "auto" &&
    !h.interruptions?.some((item) => item.turn === attempt(a));
}

type Sources = { turn: typeof inspectInterruptedTurn; checkout: typeof interruptedCheckout };
export async function settleInterruption(
  run: RunRecord,
  a: Assignment,
  options: DirectorOptions,
  now: string,
  sources: Sources = { turn: inspectInterruptedTurn, checkout: interruptedCheckout },
) {
  const h = a.handoffs.at(-1)!, c = a.continuation;
  if (
    !interruptionCandidate(a) || hasBlockingQuestion(run, a.key) ||
    activeAssignment(run, a.key) !== a || run.status === "complete" ||
    ![run.coordinator, ...run.previousCoordinators].some((owner) =>
      owner.generation === (c ?? h).coordinatorGeneration
    )
  ) return;
  const original = (c ?? h).outcome!;
  const read = async () => {
    const { evidence, messages } = await sources.turn(a, options.env ?? Deno.env.get);
    if (
      evidence.noReply &&
      (!c?.external?.worktreeDigest || c.external.worktreeDigest !== a.worktreeDigest ||
        c.launch?.state !== "delivering" || c.launch.promptDigest !== c.external.promptDigest ||
        !a.worker.sessionRef)
    ) return;
    if (
      run.assignments.some((other) =>
        other !== a && (other.worker.sessionRef === evidence.session ||
          other.handoffs.some((x) => x.outcome?.sessionRef === evidence.session))
      )
    ) return;
    const observed = { ...a, worker: { ...a.worker, sessionRef: evidence.session } };
    const checkout = await sources.checkout(run, observed, messages, options);
    if (evidence.noReply && checkout.digest !== a.worktreeDigest) return;
    return { evidence, checkout };
  };
  const before = await read();
  if (!before || JSON.stringify(before) !== JSON.stringify(await read())) return;
  const { evidence, checkout } = before;
  const { session, quota, ...proof } = evidence;
  const worker = {
    sessionRef: session,
    reportedModel: a.worker.model,
    observedEffort: a.worker.effort,
    observedUltracode: a.worker.ultracode ? "on" as const : "unknown" as const,
    observedPermissionMode: "auto",
    turnStatus: "blocked" as const,
  };
  let next = run;
  if (c) {
    if (c.outcome?.status === "uncertain") {
      if (evidence.noReply) {
        next = structuredClone(run);
        const current = activeAssignment(next, a.key)!.continuation!;
        current.outcome = {
          ...current.outcome!,
          status: "observed",
          turnStatus: "blocked",
          observableChange: false,
          recordedAt: now,
          reason: "Claude rejected the delivered continuation before any new work",
        };
      } else {
        next = observeContinuation(
          run,
          a.key,
          c.id,
          worker,
          true,
          c.external?.worktreeDigest !== checkout.digest,
          now,
        );
      }
    }
    if (activeAssignment(next, a.key)?.continuation?.outcome?.status !== "observed") return;
  } else if (a.status === "uncertain") {
    next = recordHandoffOutcome(
      run,
      a.key,
      h.id,
      { ...worker, exitCode: h.outcome!.exitCode },
      now,
    );
  }
  if (activeAssignment(next, a.key)?.status !== "dispatched") return;
  next = setAssignmentProgress(next, a.key, h.id, {
    worktree: checkout.path,
    worktreeDigest: checkout.digest,
  });
  const handoff = activeAssignment(next, a.key)!.handoffs.at(-1)!;
  const turn = attempt(a);
  (handoff.interruptions ??= []).push({
    ...proof,
    session,
    turn,
    original: structuredClone(original),
    recordedAt: now,
    generation: run.coordinator.generation,
    checkout: checkout.digest,
    remote: checkout.remote,
    notices: h.notices?.filter((n) => n.turn === turn).map((n) => n.id) ?? [],
  });
  const previous = next.usageLimits?.find((l) =>
    l.assignment === a.key && l.sessionRef === session &&
    l.model === a.worker.model && l.tool === "claude-code" &&
    Date.parse(l.recordedAt) >= Date.parse((c ?? h).intendedAt)
  );
  if (previous) {
    if (!matchingLimit(previous, quota)) return;
    Object.assign(previous, quota);
    return next;
  }
  return addUsageLimit(next, {
    id: crypto.randomUUID(),
    assignment: a.key,
    tool: "claude-code",
    model: a.worker.model,
    sessionRef: session,
    recordedAt: now,
    ...quota,
  });
}

export async function recoverInterruptions(
  run: RunRecord,
  options: DirectorOptions,
  now: string,
  holds?: Map<string, string>,
) {
  let next = run;
  for (const { key } of run.assignments.filter(interruptionCandidate)) {
    const a = activeAssignment(next, key);
    if (!a) continue;
    try {
      const result = await settleInterruption(next, a, options, now);
      if (!result) {
        holds?.set(
          key,
          "Recheck the attempt, its owner, outstanding decisions and matching observations",
        );
      } else next = result;
    } catch (error) {
      holds?.set(
        key,
        error instanceof InterruptionHold
          ? error.message
          : "The conversation, checkout, process or publication state could not be verified",
      );
      // Missing local or remote evidence must never retire this attempt or other holds.
    }
  }
  return next === run ? undefined : next;
}
