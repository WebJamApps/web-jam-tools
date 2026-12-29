/** Re-read local worker identity, process state and saved checkout evidence on restart. */
import { type Assignment, prestartRefusalReason } from "./record.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import { worktreeFingerprint } from "./progress.ts";
import type { RecoverySources } from "./recovery.ts";
import type { DirectorOptions } from "./run.ts";
import { readCodexSession } from "../shared/codex_running_model.ts";
import { codexExecStopped, startedByCodexExec } from "./codex_exec.ts";
import { codexTurnEvidence } from "./codex_turn.ts";
import { inspectNativeIssueTurn } from "./native_continue.ts";
import { agyCheckoutIdle, agyWorkerIdle } from "./terminal_capacity.ts";
import { completedAgyEvidence } from "./completed_agy.ts";
import { checkoutIdle } from "./checkout_publication.ts";

async function idle(assignment: Assignment, options: DirectorOptions): Promise<boolean> {
  const session = assignment.worker.sessionRef;
  if (!session || !/^[A-Za-z0-9_-]{1,128}$/.test(session)) {
    throw new Error("Invalid worker session");
  }
  if (assignment.worker.tool === "codex") {
    if (assignment.skill === "work-issue" && assignment.continuation?.native) {
      await inspectNativeIssueTurn(assignment, options);
      return true;
    }
    const parent = options.env ?? ((name: string) => Deno.env.get(name));
    if (await startedByCodexExec(session, parent)) {
      return await codexExecStopped(assignment, parent);
    }
    const observed = await readCodexSession({
      env: (name) => name === "CODEX_THREAD_ID" ? session : parent(name),
    });
    const turns = observed.text.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((
      row,
    ) => row.type === "turn_context");
    const terminal = codexTurnEvidence(observed.text);
    const receipt = assignment.continuation?.native?.delivery;
    if (
      observed.threadId !== session || turns.at(-1)?.payload?.effort !== assignment.worker.effort ||
      terminal.status === "unknown" || (receipt && receipt.turnId !== terminal.turnId)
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

async function prestartIdle(assignment: Assignment, options: DirectorOptions): Promise<boolean> {
  const handoff = assignment.handoffs.at(-1);
  // Before returning a native handoff, preparePrHandoff records notStarted if its
  // final check fails. prestartRefusalReason has already ruled out any start,
  // consumption, worker session or continuation. A missing session alone proves nothing.
  if (
    assignment.worker.tool === "codex" && assignment.skill === "fix-pr" &&
    assignment.status === "failed" && handoff?.outcome?.status === "failed" &&
    handoff.outcome.exitCode === undefined && !handoff.verifiedTarget &&
    !handoff.previousVerifiedTargets?.length
  ) return true;
  if (assignment.worker.tool === "agy") {
    if (!handoff || !/^[A-Za-z0-9_-]{1,128}$/.test(handoff.id)) {
      throw new Error("Attempt identity is unavailable");
    }
    const wrapper = await new Deno.Command("pgrep", {
      args: ["-f", "--", `--director-pr-action.*${handoff.id}`],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    if (wrapper.code === 0) return false;
    if (wrapper.code !== 1) throw new Error("Launcher state is unavailable");
    const checkout = assignment.worktree ?? assignment.prAction?.worktree;
    if (!checkout) throw new Error("Attempt checkout is unavailable");
    return await agyCheckoutIdle(checkout, undefined, options);
  }
  if (assignment.worker.tool === "claude-code") {
    if (!handoff || !/^[A-Za-z0-9_-]{1,128}$/.test(handoff.id)) {
      throw new Error("Invalid handoff identifier");
    }
    const result = await new Deno.Command("pgrep", {
      args: ["-f", `claude.*${handoff.id}`],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    if (result.code === 1) return true;
    if (result.code === 0) return false;
    throw new Error("Claude Code process state is unavailable");
  }
  throw new Error("Pre-start worker state is unavailable");
}

export function localRecoverySource(
  options: DirectorOptions = {},
  dependencies: {
    author?: typeof verifiedWorkerAuthor;
    idle?: (assignment: Assignment) => Promise<boolean>;
    fingerprint?: (path: string) => Promise<string>;
    checkoutIdle?: typeof checkoutIdle;
  } = {},
): NonNullable<RecoverySources["inspect"]> {
  return async (assignment) => {
    const checkout = assignment.worktree ?? assignment.prAction?.worktree;
    let worker: "running" | "stopped" | "unknown" = "unknown";
    let worktree: "unchanged" | "changed" | "unknown" | "none" = checkout ? "unknown" : "none";
    const outcome = assignment.handoffs.at(-1)?.outcome;
    let publication;
    if (
      assignment.worker.sessionRef && outcome?.status === "dispatched" &&
      (assignment.worker.tool === "codex" ||
        ["finished", "blocked", "failed"].includes(outcome.turnStatus ?? ""))
    ) {
      try {
        if (
          assignment.worker.tool === "agy" && assignment.status === "completed" &&
          (assignment.skill === "work-issue" || assignment.skill === "fix-pr")
        ) {
          publication = await completedAgyEvidence(assignment, options);
        } else {
          await (dependencies.author ?? verifiedWorkerAuthor)(assignment.worker, options);
        }
        worker = await (dependencies.idle ?? ((item) => idle(item, options)))(assignment) &&
            (!publication || await (dependencies.checkoutIdle ?? checkoutIdle)(checkout!))
          ? "stopped"
          : "running";
      } catch { /* Unknown identity or process state retains the hold. */ }
    } else if (prestartRefusalReason(assignment)) {
      try {
        worker = await (dependencies.idle ?? ((item) => prestartIdle(item, options)))(assignment)
          ? "stopped"
          : "running";
      } catch { /* Unknown process state retains the hold. */ }
    }
    const expected = assignment.worktreeDigest ??
      (assignment.prAction?.worktree === checkout
        ? assignment.prAction?.worktreeDigest
        : undefined);
    if (checkout && expected) {
      try {
        worktree = await (dependencies.fingerprint ?? worktreeFingerprint)(checkout) === expected
          ? "unchanged"
          : "changed";
      } catch { /* Unreadable checkout remains unknown. */ }
    }
    return {
      worker,
      worktree,
      ...(publication && worker === "stopped" && worktree === "unchanged" ? { publication } : {}),
    };
  };
}
