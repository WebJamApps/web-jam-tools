/** The shell wrapper may resume only an already reserved, owned Director continuation. */
import { fromFileUrl } from "@std/path";
import {
  DirectorRefusal,
  type NestedProcessChain,
  type NestedProcessInfo,
  type NestedRouteExpectation,
  verifyCoordinator,
} from "./identity.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import { worktreeFingerprint } from "./progress.ts";
import {
  activeAssignment,
  assignmentAllowances,
  hasBlockingQuestion,
  reservationReleased,
  sameCoordinator,
} from "./record.ts";
import { type DirectorOptions, transitionContinuationLaunch } from "./run.ts";
import { readRun } from "./store.ts";
import { verifyAgySession } from "./agy.ts";
import { agyWorkerIdle, sameTerminalOrigin, savedTerminalFailure } from "./terminal_capacity.ts";
import { availableReviewer, supportedNewLaunch } from "./launch_models.ts";

export interface AgyResumeGuardOptions extends DirectorOptions {
  /** Exact prompt passed to the wrapper; verified against continuation.launch.promptDigest. */
  prompt?: string;
  /** Single-use resume token; defaults to DIRECTOR_RESUME_TOKEN when nested route is enforced. */
  launchToken?: string;
  /** Require live nested route verification (wrapper -> Director -> Deno task -> Codex) and token binding. */
  enforceNestedRoute?: boolean;
  /** Durably record "refused" (with short reasonCode) or "delivering" before returning. */
  recordLaunchState?: boolean;
  /** Optional fixture seam returning the structured process chain (nearest first). */
  readProcessChain?: () => Promise<NestedProcessInfo[] | NestedProcessChain>;
  realPath?: (path: string) => Promise<string>;
  fingerprint?: (path: string) => Promise<string>;
  verifySession?: (
    session: string,
    model: string,
    recordPath: string,
    worktree: string,
  ) => Promise<boolean>;
  isIdle?: (session: string, worktree: string) => Promise<boolean>;
}

async function defaultRoutePaths(): Promise<{
  wrapperScript: string;
  directorScript: string;
  denoConfig: string;
}> {
  const [wrapperScript, directorScript, denoConfig] = await Promise.all([
    Deno.realPath(fromFileUrl(new URL("../../scripts/handle-agy-tasks.sh", import.meta.url))),
    Deno.realPath(fromFileUrl(new URL("../../scripts/director.ts", import.meta.url))),
    Deno.realPath(fromFileUrl(new URL("../../deno.json", import.meta.url))),
  ]);
  return { wrapperScript, directorScript, denoConfig };
}

export async function verifyAgyResume(
  runId: string,
  key: string,
  continuationId: string,
  session: string,
  model: string,
  cwd: string,
  options: AgyResumeGuardOptions = {},
): Promise<boolean> {
  if (!supportedNewLaunch("agy", model)) return false;
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const saved = await readRun(runId, options);
  if (!("record" in saved)) return false;
  const assignment = activeAssignment(saved.record, key);
  const continuation = assignment?.continuation;
  const reviewer = assignment?.issueReviewer ?? assignment?.prAction?.reviewer;
  if (continuation?.withdrawal) return false;
  const launch = continuation?.launch;

  let guardOptions: DirectorOptions = options;
  let tokenDigest: string | undefined;

  if (options.enforceNestedRoute) {
    const token = options.launchToken ?? env("DIRECTOR_RESUME_TOKEN");
    if (
      !token || !/^[0-9a-f]{64}$/i.test(token) || !launch || launch.state !== "reserved" ||
      launch.launcherPid === undefined || !launch.launcherStartTime || !launch.tokenDigest
    ) {
      return false;
    }
    tokenDigest = await invocationDigest(token);
    if (tokenDigest !== launch.tokenDigest) return false;
    const paths = await defaultRoutePaths();
    const nestedRoute: NestedRouteExpectation = {
      kind: "agy-resume",
      ...paths,
      launcherPid: launch.launcherPid,
      launcherStartTime: launch.launcherStartTime,
      runId,
      key,
      continuationId,
      ...(options.readProcessChain ? { readProcessChain: options.readProcessChain } : {}),
    };
    guardOptions = { ...options, nestedRoute };
  } else if (options.launchToken !== undefined && launch?.tokenDigest) {
    tokenDigest = await invocationDigest(options.launchToken);
    if (tokenDigest !== launch.tokenDigest) return false;
  }

  const coordinator = await verifyCoordinator(guardOptions);
  if (
    saved.record.status !== "active" ||
    saved.record.recoveryPending !== undefined ||
    saved.record.recoveryHolds?.some((entry) => entry.toLowerCase() === key.toLowerCase()) ||
    !sameCoordinator(saved.record.coordinator, coordinator)
  ) {
    return false;
  }

  if (options.enforceNestedRoute || options.recordLaunchState) {
    const call = await (options.readInvocation ?? readDirectorInvocation)(
      coordinator,
      guardOptions,
    );
    if (
      saved.record.coordinator.invocation?.messageId !== call.messageId ||
      saved.record.coordinator.invocation.timestamp !== call.timestamp ||
      saved.record.coordinator.invocation.digest !== call.digest
    ) {
      return false;
    }
  }
  if (
    !assignment || assignment.status !== "dispatched" || assignment.worker.tool !== "agy" ||
    (reviewer !== undefined && !availableReviewer(reviewer)) ||
    assignment.worker.sessionRef !== session || assignment.worker.model !== model ||
    assignment.worker.effort !== "high" ||
    !assignment.worktree || !continuation ||
    continuation.id !== continuationId ||
    continuation.outcome !== undefined ||
    reservationReleased(continuation.allowanceReservation) ||
    (continuation.coordinatorGeneration !== undefined &&
      continuation.coordinatorGeneration !== saved.record.coordinator.generation)
  ) return false;

  if (launch) {
    if (launch.state !== "reserved") return false;
    if (options.prompt !== undefined) {
      if (await invocationDigest(options.prompt) !== launch.promptDigest) return false;
    }
  } else if (options.recordLaunchState) {
    return false;
  }

  const refuse = async (refusalCode: string, refusalReason: string): Promise<false> => {
    if (options.recordLaunchState && launch?.state === "reserved") {
      await transitionContinuationLaunch(
        runId,
        key,
        continuationId,
        {
          state: "refused",
          refusalCode,
          refusalReason,
          ...(tokenDigest ? { expectedTokenDigest: tokenDigest } : {}),
        },
        guardOptions,
      ).catch(() => {});
    }
    return false;
  };

  if (hasBlockingQuestion(saved.record, key, assignmentAllowances(assignment))) {
    return await refuse("blocking-question", "A pending question blocks continuation");
  }
  const terminalFailure = await savedTerminalFailure(continuation.terminalOrigin, options);
  if (terminalFailure) {
    options.reportTerminalFailure?.(terminalFailure);
    return false;
  }
  const realPath = options.realPath ?? Deno.realPath;
  try {
    if (await realPath(cwd) !== await realPath(assignment.worktree)) {
      return await refuse("worktree-mismatch", "Current directory does not match saved checkout");
    }
  } catch {
    return await refuse("worktree-unreadable", "Saved checkout path could not be resolved");
  }
  if (launch && (options.recordLaunchState || options.fingerprint)) {
    try {
      const actualDigest = await (options.fingerprint ?? worktreeFingerprint)(cwd);
      if (actualDigest !== launch.worktreeDigest) {
        return await refuse("worktree-changed", "Saved checkout changed before delivery");
      }
    } catch {
      return await refuse("worktree-unreadable", "Saved checkout fingerprint could not be read");
    }
  }
  try {
    const idle = options.isIdle
      ? await options.isIdle(session, assignment.worktree)
      : await agyWorkerIdle(session, assignment.worktree, options);
    if (!idle) {
      return await refuse("worker-busy", "The saved Antigravity conversation or checkout is busy");
    }
  } catch {
    return await refuse("worker-state-unknown", "Antigravity process state could not be verified");
  }
  try {
    const recordPath = env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl";
    const ok = await (options.verifySession ?? verifyAgySession)(
      session,
      model,
      recordPath,
      assignment.worktree,
    );
    if (!ok) {
      return await refuse("session-unverified", "Antigravity conversation record is unverified");
    }
  } catch {
    return await refuse("session-unverified", "Antigravity conversation record is unreadable");
  }
  if (continuation.external) {
    try {
      const text = await Deno.readTextFile(continuation.external.transcriptPath);
      if (
        text.length !== continuation.external.prefixLength ||
        await invocationDigest(text) !== continuation.external.prefixDigest
      ) {
        return await refuse(
          "transcript-changed",
          "Conversation transcript changed before delivery",
        );
      }
    } catch {
      return await refuse("transcript-unreadable", "Conversation transcript could not be read");
    }
  }

  if (options.recordLaunchState) {
    try {
      await transitionContinuationLaunch(
        runId,
        key,
        continuationId,
        {
          state: "delivering",
          expectedTerminalOrigin: continuation.terminalOrigin,
          ...(tokenDigest ? { expectedTokenDigest: tokenDigest } : {}),
        },
        guardOptions,
      );
    } catch (error) {
      if (
        error instanceof DirectorRefusal &&
        error.message === "A pending question blocks continuation"
      ) {
        return await refuse("blocking-question", "A pending question blocks continuation");
      }
      return false;
    }
  } else {
    const latest = await readRun(runId, guardOptions);
    if (!("record" in latest)) return false;
    const latestAssignment = activeAssignment(latest.record, key);
    if (
      !latestAssignment || latestAssignment.continuation?.id !== continuationId ||
      latestAssignment.continuation.outcome !== undefined ||
      sameTerminalOrigin(
          latestAssignment.continuation.terminalOrigin,
          continuation.terminalOrigin,
        ) !== true ||
      sameCoordinator(latest.record.coordinator, coordinator) === false ||
      hasBlockingQuestion(latest.record, key, assignmentAllowances(latestAssignment))
    ) {
      return false;
    }
    const failure = await savedTerminalFailure(
      latestAssignment.continuation.terminalOrigin,
      options,
    );
    if (failure) {
      options.reportTerminalFailure?.(failure);
      return false;
    }
  }
  return true;
}

if (import.meta.main) {
  try {
    if (
      Deno.args.length !== 6 ||
      !await verifyAgyResume(
        Deno.args[0],
        Deno.args[1],
        Deno.args[2],
        Deno.args[3],
        Deno.args[4],
        Deno.cwd(),
        {
          prompt: Deno.args[5],
          enforceNestedRoute: true,
          recordLaunchState: true,
          reportTerminalFailure: (reason) => console.error(reason),
        },
      )
    ) Deno.exit(1);
  } catch {
    Deno.exit(1);
  }
}
