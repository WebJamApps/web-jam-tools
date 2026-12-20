/** Re-read local worker identity, process state and saved checkout evidence on restart. */
import type { Assignment } from "./record.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import { worktreeFingerprint } from "./progress.ts";
import type { RecoverySources } from "./recovery.ts";
import type { DirectorOptions } from "./run.ts";
import { readCodexSession } from "../shared/codex_running_model.ts";
import { codexTurnStatus } from "./codex_turn.ts";
import { agyWorkerIdle } from "./terminal_capacity.ts";

async function idle(assignment: Assignment, options: DirectorOptions): Promise<boolean> {
  const session = assignment.worker.sessionRef;
  if (!session || !/^[A-Za-z0-9_-]{1,128}$/.test(session)) {
    throw new Error("Invalid worker session");
  }
  if (assignment.worker.tool === "codex") {
    const parent = options.env ?? ((name: string) => Deno.env.get(name));
    const observed = await readCodexSession({
      env: (name) => name === "CODEX_THREAD_ID" ? session : parent(name),
    });
    const turns = observed.text.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((
      row,
    ) => row.type === "turn_context");
    if (
      observed.threadId !== session || turns.at(-1)?.payload?.effort !== assignment.worker.effort ||
      codexTurnStatus(observed.text) === "unknown"
    ) throw new Error("Codex worker turn is not terminal");
    return true;
  }
  if (assignment.worker.tool === "agy") {
    return await agyWorkerIdle(
      session,
      assignment.worktree ?? assignment.prAction?.worktree,
      options,
    );
  }
  const args = ["-f", `claude.*${session}`];
  const result = await new Deno.Command("pgrep", {
    args,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).output();
  if (result.code === 1) return true;
  if (result.code === 0) return false;
  throw new Error("Worker process state is unavailable");
}

export function localRecoverySource(
  options: DirectorOptions = {},
  dependencies: {
    author?: typeof verifiedWorkerAuthor;
    idle?: (assignment: Assignment) => Promise<boolean>;
    fingerprint?: (path: string) => Promise<string>;
  } = {},
): NonNullable<RecoverySources["inspect"]> {
  return async (assignment) => {
    let worker: "running" | "stopped" | "unknown" = "unknown";
    let worktree: "unchanged" | "changed" | "unknown" | "none" = assignment.worktree
      ? "unknown"
      : "none";
    const outcome = assignment.handoffs.at(-1)?.outcome;
    if (
      assignment.worker.sessionRef && outcome?.status === "dispatched" &&
      (assignment.worker.tool === "codex" ||
        ["finished", "blocked", "failed"].includes(outcome.turnStatus ?? ""))
    ) {
      try {
        await (dependencies.author ?? verifiedWorkerAuthor)(assignment.worker, options);
        worker = await (dependencies.idle ?? ((item) => idle(item, options)))(assignment)
          ? "stopped"
          : "running";
      } catch { /* Unknown identity or process state retains the hold. */ }
    }
    const expected = assignment.worktreeDigest ??
      (assignment.prAction?.worktree === assignment.worktree
        ? assignment.prAction?.worktreeDigest
        : undefined);
    if (assignment.worktree && expected) {
      try {
        worktree =
          await (dependencies.fingerprint ?? worktreeFingerprint)(assignment.worktree) === expected
            ? "unchanged"
            : "changed";
      } catch { /* Unreadable checkout remains unknown. */ }
    }
    return { worker, worktree };
  };
}
