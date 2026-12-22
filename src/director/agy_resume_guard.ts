/** The shell wrapper may resume only an already reserved, owned Director continuation. */
import { verifyCoordinator, verifyDirectorRepairProcessChain } from "./identity.ts";
import { activeAssignment, assignmentAllowances, hasBlockingQuestion } from "./record.ts";
import { consumeAgyRepairRoute, type DirectorOptions } from "./run.ts";
import { readRun } from "./store.ts";
import { verifyAgySession } from "./agy.ts";
import { agyWorkerIdle, resolveTerminalOrigin, sameTerminalOrigin } from "./terminal_capacity.ts";
import { invocationDigest } from "./invocation.ts";
import { worktreeFingerprint } from "./progress.ts";
import { githubPullRequests } from "./pull_requests.ts";

export async function verifyAgyResume(
  runId: string,
  key: string,
  continuationId: string,
  session: string,
  model: string,
  cwd: string,
  options: DirectorOptions = {},
): Promise<boolean> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const nonce = env("DIRECTOR_AGY_REPAIR_NONCE");
  if (nonce) {
    const original = options;
    options = {
      ...options,
      verifyNestedCaller: async () => {
        try {
          const saved = await readRun(runId, original);
          if (!("record" in saved) || saved.record.status !== "active") return false;
          const item = activeAssignment(saved.record, key), continuation = item?.continuation;
          const route = continuation?.launchRoute, handoff = item?.handoffs.at(-1);
          if (
            !item || item.skill !== "fix-pr" || item.worker.tool !== "agy" ||
            item.worker.sessionRef !== session || item.worker.model !== model ||
            !item.worktree || !continuation || continuation.id !== continuationId ||
            continuation.outcome || !continuation.external || !route || route.started || !handoff ||
            route.coordinatorGeneration !== saved.record.coordinator.generation ||
            route.nonceDigest !== await invocationDigest(nonce) ||
            route.promptDigest !== continuation.external.promptDigest ||
            await Deno.realPath(cwd) !== await Deno.realPath(item.worktree)
          ) return false;
          return await verifyDirectorRepairProcessChain({
            launcher: { pid: route.pid, parent: route.parent, startTick: route.startTick },
            runId,
            key,
            handoffId: handoff.id,
            continuationId,
            session,
            model,
            promptDigest: route.promptDigest,
            outerArgsDigest: route.outerArgsDigest,
            worktree: item.worktree,
          });
        } catch {
          return false;
        }
      },
    };
  }
  const coordinator = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (!("record" in saved) || saved.record.coordinator.sessionId !== coordinator.sessionId) {
    return false;
  }
  const assignment = activeAssignment(saved.record, key);
  const continuation = assignment?.continuation;
  if (
    !assignment || assignment.status !== "dispatched" || assignment.worker.tool !== "agy" ||
    assignment.worker.sessionRef !== session || assignment.worker.model !== model ||
    assignment.worker.effort !== "high" ||
    !assignment.worktree || !continuation ||
    continuation.id !== continuationId ||
    continuation.outcome !== undefined ||
    (continuation.coordinatorGeneration !== undefined &&
      continuation.coordinatorGeneration !== saved.record.coordinator.generation) ||
    hasBlockingQuestion(saved.record, key, assignmentAllowances(assignment))
  ) return false;
  if (continuation.terminalOrigin) {
    const originMatch = sameTerminalOrigin(
      continuation.terminalOrigin,
      await resolveTerminalOrigin(options),
    );
    if (originMatch !== true) return false;
  }
  if (await Deno.realPath(cwd) !== await Deno.realPath(assignment.worktree)) return false;
  if (!await agyWorkerIdle(session, assignment.worktree, options)) return false;
  if (assignment.skill === "fix-pr" && !nonce) return false;
  if (
    !await verifyAgySession(
      session,
      model,
      env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
      assignment.worktree,
    )
  ) return false;
  if (assignment.skill === "fix-pr") {
    await consumeAgyRepairRoute(runId, key, continuationId, options, async (current) => {
      if (
        !current.pullRequest || !current.worktree || !current.prAction ||
        !current.worktreeDigest || !current.continuation?.external ||
        await worktreeFingerprint(current.worktree) !== current.worktreeDigest ||
        !await agyWorkerIdle(session, current.worktree, options) ||
        !await verifyAgySession(
          session,
          model,
          env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
          current.worktree,
        )
      ) {
        return false;
      }
      const source = githubPullRequests();
      const pr = await source.read(current.repository, current.pullRequest.number);
      const tip = await source.baseTip(current.repository, current.prAction.baseBranch);
      return await invocationDigest(JSON.stringify({ pr, tip })) ===
        current.continuation.external.repairRefsDigest;
    });
  }
  return true;
}

if (import.meta.main) {
  try {
    if (
      Deno.args.length !== 5 ||
      !await verifyAgyResume(
        Deno.args[0],
        Deno.args[1],
        Deno.args[2],
        Deno.args[3],
        Deno.args[4],
        Deno.cwd(),
      )
    ) Deno.exit(1);
  } catch {
    Deno.exit(1);
  }
}
