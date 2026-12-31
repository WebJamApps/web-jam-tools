/** Capacity evidence is read-only except for the owner's explicit notice revocation. */
import { checkoutIdle } from "./checkout_publication.ts";
import { agyRepairEnd } from "./completed_agy.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import { invocationDigest } from "./invocation.ts";
import { nativeRepairEnd } from "./native_continue.ts";
import { type Assignment, type RunRecord } from "./record.ts";
import { repairMerge } from "./repair_merge.ts";
import type { DirectorOptions } from "./run.ts";
import {
  agyCheckoutIdle,
  readCoordinatorNativeListing,
  readExternalLocalJobs,
} from "./terminal_capacity.ts";

export interface TerminalSources {
  github?: Parameters<typeof repairMerge>[1];
  checkoutIdle?: typeof checkoutIdle;
  launcherGone?: typeof launcherGone;
}

async function launcherGone(pid: number, start: string) {
  // A reused PID cannot spend the single-use permit bound to its predecessor.
  const result = await new Deno.Command("/bin/bash", {
    args: [
      "-c",
      `test -r /proc/self/stat || exit 2
if ! test -d "/proc/$1"; then exit 0; fi
read -r stat < "/proc/$1/stat" || exit 2
set -- \${stat##*) }
[[ \${20} =~ ^[0-9]+$ && \${20} != "$expected" ]]`,
      "director",
      String(pid),
    ],
    env: { expected: start },
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).output();
  return result.success;
}

function repairTarget(run: RunRecord, a: Assignment) {
  const h = a.handoffs.at(-1)!, t = h.verifiedTarget, c = a.continuation!, action = a.prAction;
  const owners = [...run.previousCoordinators, run.coordinator].filter((x) =>
    x.generation === c.coordinatorGeneration
  );
  const owner = owners[0], claims = consumedCheckouts(run, a, "any");
  if (
    a.status !== "dispatched" || a.skill !== "fix-pr" || !action || !t || owners.length !== 1 ||
    h.launchRefusal || h.outcome?.status !== "dispatched" ||
    h.outcome.turnStatus !== c.priorTurnStatus ||
    h.outcome.sessionRef !== a.worker.sessionRef || h.outcome.reportedModel !== a.worker.model ||
    !(Date.parse(h.outcome.recordedAt) <= Date.parse(c.intendedAt)) ||
    !(Date.parse(owner.since) <= Date.parse(c.intendedAt)) ||
    (owner !== run.coordinator && !(Date.parse(c.intendedAt) <= Date.parse(owner.endedAt!))) ||
    t.runId !== run.runId || t.assignment !== a.key || t.handoffId !== h.id ||
    t.workerSession !== a.worker.sessionRef || t.workerTool !== a.worker.tool ||
    t.workerModel !== a.worker.model ||
    t.coordinatorSessionId !== owner.sessionId ||
    t.coordinatorGeneration !== c.coordinatorGeneration ||
    t.repository !== a.repository || t.number !== a.pullRequest?.number || t.head !== action.head ||
    t.baseBranch !== action.baseBranch || t.baseTip !== action.baseTip || !a.worktree ||
    t.worktree !== a.worktree || action.worktree !== a.worktree || claims.length !== 1 ||
    claims[0].sourceUnknown || action.sourceUnknown ||
    (claims[0].headBranch ?? action.headBranch) !== t.branch ||
    (action.headBranch && action.headBranch !== t.branch) ||
    t.checkoutBranch !== "fix-pr/" + t.number
  ) throw new Error("Unverified repair attempt");
  return t;
}

async function attemptDigest(run: RunRecord, a: Assignment) {
  const { id, intendedAt, coordinatorGeneration, native, terminalOrigin } = a.continuation!;
  return await invocationDigest(
    JSON.stringify([
      repairTarget(run, a),
      id,
      intendedAt,
      coordinatorGeneration,
      native,
      terminalOrigin,
    ]),
  );
}

async function checkAgy(run: RunRecord, a: Assignment, options: DirectorOptions) {
  const t = repairTarget(run, a), c = a.continuation!, launch = c.launch, receipt = c.external;
  const h = a.handoffs.at(-1)!;
  if (
    !launch || launch.tool !== "agy" || launch.state === "reserved" || !launch.launcherPid ||
    !launch.launcherStartTime || !launch.tokenDigest || !receipt?.repairRefsDigest || c.native ||
    receipt.coordinatorSessionId !== t.coordinatorSessionId ||
    launch.promptDigest !== receipt.promptDigest ||
    launch.worktree !== a.worktree || launch.worktreeDigest !== a.worktreeDigest ||
    !a.prAction?.launchConsumed || h.started?.sessionRef !== t.workerSession ||
    h.started.worktree !== t.worktree || h.started.reportedModel !== t.workerModel ||
    !(Date.parse(launch.updatedAt) >= Date.parse(c.intendedAt))
  ) return { hold: "Antigravity launch or conversation identity is unverified" };
  if (
    !await (options.terminalRecovery?.launcherGone ?? launcherGone)(
      launch.launcherPid,
      launch.launcherStartTime,
    )
  ) return { hold: "Antigravity launcher may still be running" };
  if (!await agyCheckoutIdle(t.worktree, t.workerSession, options)) {
    return { hold: "Antigravity worker activity in the conversation or checkout" };
  }
  if (!await (options.terminalRecovery?.checkoutIdle ?? checkoutIdle)(t.worktree)) {
    return { hold: "checkout inactivity is unverified" };
  }
  return { digest: await agyRepairEnd(run, a, options) };
}

/** No cached positive result. A later turn, lost evidence or conflicting activity restores the hold. */
export async function terminalHold(
  run: RunRecord,
  a: Assignment,
  options: DirectorOptions,
): Promise<string | undefined> {
  const c = a.continuation!;
  if (a.worker.tool === "agy") {
    if (c.launch?.state === "reserved") return "Antigravity launch permission is still outstanding";
    try {
      const first = await checkAgy(run, a, options);
      if (first.hold) return first.hold;
      return (await checkAgy(run, a, options)).digest === first.digest
        ? undefined
        : "conversation or activity changed";
    } catch {
      return "missing ordered Antigravity follow-up and final response or launch evidence";
    }
  }
  if (a.worker.tool === "claude-code") return "Claude Code follow-up end is unverified";
  if (!c.native) return "missing follow-up preparation";
  const pending = !c.native.read && !!c.native.noticeDigest;
  if (pending && !c.withdrawal) {
    return "no verified Codex read or withdrawal, resume owner " + run.runId +
      " to check merge and delivery";
  }
  try {
    const digest = await attemptDigest(run, a);
    const first = await nativeRepairEnd(run, a, options);
    if (first.kind === "unused") {
      const w = c.withdrawal;
      if (
        !w || w.attemptDigest !== digest || w.generation > run.coordinator.generation ||
        w.generation < c.coordinatorGeneration! || first.preparationRef !== w.preparationRef ||
        first.preparationDigest !== w.preparationDigest || first.workerDigest !== w.workerDigest
      ) return "withdrawal evidence changed";
    }
    if (JSON.stringify(await nativeRepairEnd(run, a, options)) === JSON.stringify(first)) return;
    return "worker activity changed";
  } catch {
    return pending
      ? "withdrawal or worker inactivity is unverified"
      : "missing matching Codex delivery, read or final turn";
  }
}

export function canWithdraw(a: Assignment) {
  const c = a.continuation;
  return a.skill === "fix-pr" && a.status === "dispatched" && c?.native?.noticeDigest &&
    !c.native.read && !c.outcome && !c.withdrawal && !c.launch;
}

export async function withdrawalEvidence(run: RunRecord, a: Assignment, options: DirectorOptions) {
  const target = repairTarget(run, a), c = a.continuation!, native = c.native!;
  // Avoid a remote lookup for a notice already delivered or still in flight.
  const initial = await nativeRepairEnd(run, a, options);
  if (initial.kind !== "unused") throw new Error("Notice in use");
  const merge = await repairMerge(target, options.terminalRecovery?.github);
  const listing = await readCoordinatorNativeListing(run.coordinator.sessionId, options);
  const jobs = await readExternalLocalJobs(c.terminalOrigin, options);
  if (
    listing[native.path] === "running" || jobs.some((j) =>
      j.nativePath === native.path ||
      j.sessionRef === native.sessionId || j.handoffId === target.handoffId ||
      j.continuationId === c.id ||
      j.worktree === target.worktree
    )
  ) throw new Error("Worker may be active");
  const proof = await nativeRepairEnd(run, a, options);
  if (proof.kind !== "unused" || JSON.stringify(initial) !== JSON.stringify(proof)) {
    throw new Error("Notice in use");
  }
  return {
    ...merge,
    attemptDigest: await attemptDigest(run, a),
    preparationRef: proof.preparationRef,
    preparationDigest: proof.preparationDigest,
    workerDigest: proof.workerDigest,
  };
}
