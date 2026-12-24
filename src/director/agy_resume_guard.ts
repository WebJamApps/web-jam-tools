/** The shell wrapper may resume only an already reserved, owned Director continuation. */
import { verifyCoordinator } from "./identity.ts";
import {
  activeAssignment,
  assignmentAllowances,
  hasBlockingQuestion,
  sameCoordinator,
} from "./record.ts";
import type { DirectorOptions } from "./run.ts";
import { readRun } from "./store.ts";
import { verifyAgySession } from "./agy.ts";
import { agyWorkerIdle, resolveTerminalOrigin, sameTerminalOrigin } from "./terminal_capacity.ts";
import { availableReviewer, supportedNewLaunch } from "./launch_models.ts";

export async function verifyAgyResume(
  runId: string,
  key: string,
  continuationId: string,
  session: string,
  model: string,
  cwd: string,
  options: DirectorOptions = {},
): Promise<boolean> {
  if (!supportedNewLaunch("agy", model)) return false;
  const coordinator = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (!("record" in saved) || !sameCoordinator(saved.record.coordinator, coordinator)) {
    return false;
  }
  const assignment = activeAssignment(saved.record, key);
  const continuation = assignment?.continuation;
  const reviewer = assignment?.issueReviewer ?? assignment?.prAction?.reviewer;
  if (
    !assignment || assignment.status !== "dispatched" || assignment.worker.tool !== "agy" ||
    (reviewer !== undefined && !availableReviewer(reviewer)) ||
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
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  return await verifyAgySession(
    session,
    model,
    env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
    assignment.worktree,
  );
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
