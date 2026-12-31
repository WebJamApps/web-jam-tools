/** Prepare and independently observe one native follow-up to the same Codex worker. */
import {
  readCodexActiveTurn,
  readCodexIdentity,
  readCodexSession,
} from "../shared/codex_running_model.ts";
import { requireOwnedRun } from "./authority.ts";
import { supportedNewLaunch } from "./launch_models.ts";
import { codexTurnEvidence } from "./codex_turn.ts";
import {
  checkoutIdentity,
  matchesNativeSpawn,
  repairTargetPrompt,
  verifyAgyWorktree,
  verifyRepairWorktree,
} from "./dispatch.ts";
import { invocationDigest } from "./invocation.ts";
import { codexWorkerSpawn } from "./identity.ts";
import { nativeTaskName } from "./native_handoff.ts";
import {
  issueNotificationIndex,
  unusedPreparation,
  verifyParentHistory,
} from "./native_worker_read.ts";
import { parseNativeListing, readNativeListing } from "./native_capacity.ts";
import { worktreeFingerprint } from "./progress.ts";
import { localRecoverySource } from "./recovery_source.ts";
import {
  activeAssignment,
  type Assignment,
  assignmentAllowances,
  blocksRunningWork,
  hasPendingWriteForPr,
  isActive,
  nativeDeliveryOwner,
  reservationReleased,
  type RunRecord,
} from "./record.ts";
import { listRuns } from "./store.ts";
import {
  claimContinuation,
  type DirectorOptions,
  recheckContinuation,
  recordContinuation,
  recordNativeContinuation,
  settleUnsentContinuation,
} from "./run.ts";
import { type StoppedRepairDependencies, verifyStoppedRepair } from "./stopped_repair.ts";

export {
  readNativeContinuationInstruction,
  type WorkerReadDependencies,
  type WorkerReadResult,
} from "./native_worker_read.ts";

export const NATIVE_NOTICE_PREFIX = "Director continuation notice:";

export function readCommand(runId: string, key: string, continuationId: string) {
  return `deno task --quiet --config ~/WebJamApps/web-jam-tools/deno.json director read-codex-continuation ${runId} ${key} ${continuationId}`;
}

/** Build a distinct notification identifying the attempt and worker read command without instructions. */
export function nativeContinuationNotice(
  runId: string,
  key: string,
  continuationId: string,
): string {
  return [
    `${NATIVE_NOTICE_PREFIX} ${continuationId}`,
    `Run: ${runId}`,
    `Assignment: ${key}`,
    `Read your assigned instructions before editing by running: ${
      readCommand(runId, key, continuationId)
    }`,
    "This notice carries no authority to edit. Stop if the read command fails.",
  ].join("\n");
}

export type NativeContinuationDependencies = {
  verifyWorktree?: typeof verifyAgyWorktree;
  fingerprint?: typeof worktreeFingerprint;
  repair?: StoppedRepairDependencies;
};

export function parseEvidence(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Native session evidence is unreadable");
  }
}

export interface NativeEvent {
  type?: string;
  payload: {
    type?: string;
    thread_id?: string;
    trigger_turn?: unknown;
    namespace?: string;
    name?: string;
    arguments?: string;
    call_id?: string;
    status?: string;
    model?: string;
    effort?: string;
    output?: string;
    author?: string;
    recipient?: string;
    turn_id?: string;
    content?: Array<{ type?: string; encrypted_content?: string }>;
    internal_chat_message_metadata_passthrough?: { turn_id?: string };
    item?: {
      type?: string;
      id?: string;
      command?: string | string[];
      status?: string;
      exit_code?: number;
      aggregated_output?: string;
    };
  };
}

export function sessionEvents(text: string): NativeEvent[] {
  return text.split("\n").filter(Boolean).map((line) => {
    const event = parseEvidence(line);
    if (
      !event || typeof event !== "object" || Array.isArray(event) ||
      !("payload" in event) || !event.payload || typeof event.payload !== "object" ||
      Array.isArray(event.payload)
    ) {
      throw new Error("Native session evidence is unreadable");
    }
    return event as NativeEvent;
  });
}

/**
 * Require that the saved session of a native worker is the child that `coordinator` started for the
 * assignment's latest handoff: its parent, path, depth, model and the call that spawned it.
 */
export async function requireNativeChild(
  assignment: Assignment,
  coordinator: string,
  options: DirectorOptions,
) {
  const sessionId = assignment.worker.sessionRef;
  if (!sessionId || assignment.worker.tool !== "codex" || !assignment.worker.effort) {
    throw new Error("The native worker is unverified");
  }
  const parentEnv = options.env ?? ((name: string) => Deno.env.get(name));
  const workerOptions = {
    ...options,
    env: (name: string) => name === "CODEX_THREAD_ID" ? sessionId : parentEnv(name),
  };
  const [identity, parent] = await Promise.all([
    readCodexIdentity(workerOptions),
    readCodexSession({
      ...options,
      env: (name) => name === "CODEX_THREAD_ID" ? coordinator : parentEnv(name),
    }),
  ]);
  const source = identity.sessionMeta.source as {
    subagent?: {
      thread_spawn?: { parent_thread_id?: unknown; agent_path?: unknown; depth?: unknown };
    };
  } | undefined;
  const spawn = source?.subagent?.thread_spawn;
  if (assignment.skill === "work-issue") codexWorkerSpawn(identity);
  const handoff = assignment.handoffs.at(-1);
  const target = assignment.skill === "fix-pr" ? assignment.pullRequest?.number : assignment.number;
  if (
    !handoff || !target || parent.threadId !== coordinator ||
    identity.model !== assignment.worker.model ||
    (spawn?.depth !== undefined && spawn.depth !== 1) ||
    (identity.sessionMeta.parent_thread_id != null &&
      identity.sessionMeta.parent_thread_id !== coordinator) ||
    spawn?.parent_thread_id !== coordinator || typeof spawn.agent_path !== "string"
  ) throw new Error("The native worker parent or model changed");
  const name = await nativeTaskName(
    handoff.id,
    assignment.repository,
    target,
    assignment.skill,
    assignment.worker.model,
    assignment.worker.effort,
    assignment.prAction?.promptDigest,
  );
  let spawnMatches = false;
  try {
    spawnMatches = matchesNativeSpawn(parent.text, spawn.agent_path, name);
  } catch { /* Unreadable evidence holds. */ }
  if (!spawnMatches) {
    throw new Error("The native spawn does not match this handoff");
  }
  return { sessionId, identity, parent, agentPath: spawn.agent_path };
}

async function workerEvidence(
  assignment: Assignment,
  coordinator: string,
  options: DirectorOptions,
  allowFailed = false,
  historical = false,
) {
  const { sessionId, identity, parent, agentPath } = await requireNativeChild(
    assignment,
    coordinator,
    options,
  );
  const contexts = sessionEvents(identity.sessionText).filter((row) => row.type === "turn_context");
  const turn = codexTurnEvidence(identity.sessionText);
  if (
    contexts.at(-1)?.payload?.effort !== assignment.worker.effort ||
    contexts.at(-1)?.payload?.turn_id !== turn.turnId
  ) {
    throw new Error("The native worker effort or turn context changed");
  }
  // Only the parent can refresh its agent list. Historical receipts instead recheck the
  // worker's terminal event and stopped checkout under the current owner's locks.
  const listing = historical
    ? undefined
    : parseNativeListing(coordinator, parent.text, options.now?.() ?? new Date())[agentPath];
  const acceptable =
    turn.status === "finished" && (historical || listing === "idle" || listing === "completed") ||
    allowFailed && turn.status === "failed" &&
      (historical || listing === "idle" || listing === "failed");
  if (!acceptable || !turn.turnId) {
    throw new Error("The native worker is not verified idle after a terminal turn");
  }
  return {
    path: agentPath,
    sessionId,
    turnId: turn.turnId,
    turnStatus: turn.status as "finished" | "failed",
    parent: parent.text,
    worker: identity.sessionText,
  };
}

function isReadCommand(value: string | string[] | undefined, command: string) {
  if (typeof value === "string") return value === command;
  if (!Array.isArray(value)) return false;
  return (value.length === 3 &&
    ["/bin/bash", "/usr/bin/bash", "bash", "sh", "/bin/sh"].includes(value[0]) &&
    ["-lc", "-c"].includes(value[1]) && value[2] === command) ||
    JSON.stringify(value) === JSON.stringify(command.split(" "));
}

/** Reject even an edit that was reverted before the final checkout inspection. */
export function checkBeforeRead(events: NativeEvent[], command: string, readId?: string) {
  let pendingExec = false;
  for (const { type, payload } of events) {
    if (type === "response_item" && payload.type === "function_call") {
      const input = parseEvidence(payload.arguments ?? "") as { cmd?: unknown };
      if (!pendingExec && payload.name === "exec_command" && input?.cmd === command) {
        pendingExec = true;
        continue;
      }
      throw new Error("The worker invoked a tool before its instruction read");
    }
    // Codex wraps the command in one exec call. Its output follows CommandExecution.
    if (
      type === "response_item" && payload.type === "custom_tool_call" &&
      payload.name === "exec" && !pendingExec
    ) {
      pendingExec = true;
      continue;
    }
    if (
      type === "response_item" &&
      ["custom_tool_call", "custom_tool_call_output", "function_call_output"].includes(
        payload.type ?? "",
      )
    ) {
      throw new Error("The worker invoked a tool before its instruction read");
    }
    if (type !== "event_msg") continue;
    if (
      payload.type === "item_started" && payload.item?.type === "CommandExecution" &&
      (!readId || payload.item.id === readId) && isReadCommand(payload.item.command, command)
    ) continue;
    if (
      (["item_started", "item_completed"].includes(payload.type ?? "") &&
        ["CommandExecution", "FileChange", "McpToolCall", "DynamicToolCall"].includes(
          payload.item?.type ?? "",
        )) ||
      ["patch_apply_begin", "patch_apply_end", "exec_command_end"].includes(payload.type ?? "")
    ) throw new Error("The worker operated before its instruction read");
  }
}

/** Link one immediate successor to its sender, independently of whether the read succeeded. */
async function preparedTurn(
  assignment: Assignment,
  options: DirectorOptions,
  owner?: string,
  previousGeneration = false,
) {
  const continuation = assignment.continuation!;
  const native = continuation.native!;
  const issue = assignment.skill === "work-issue";
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const currentParent = env("CODEX_THREAD_ID");
  const historical = issue ? currentParent !== native.coordinatorSessionId : previousGeneration;
  const observed = await workerEvidence(
    assignment,
    native.coordinatorSessionId,
    options,
    true,
    historical,
  );
  if (issue && historical && currentParent) {
    const listing = await (options.readNativeListing ?? readNativeListing)(currentParent, options);
    if (listing[native.path] !== undefined) {
      throw new Error("A second worker claims this issue path");
    }
  }
  const proof = await verifyParentHistory(
    assignment,
    continuation.id,
    native,
    options,
    owner,
  );
  const { worker, turnId, turnStatus, path } = observed;
  if (
    path !== native.path || (!issue && !await workerReceivedPrompt(
      worker,
      path,
      native.priorTurnId,
      turnId,
      turnStatus,
      proof.followupMessageDigest,
    ))
  ) throw new Error("The worker notification is unverified");
  const events = sessionEvents(worker);
  const ended = events.findLastIndex((event) =>
    event.type === "event_msg" &&
    ["task_complete", "turn_aborted"].includes(event.payload.type ?? "")
  );
  const beforeEnd = events.slice(0, ended);
  const turn = readCodexActiveTurn(
    beforeEnd.map((e) => JSON.stringify(e)).join("\n"),
    "worker history",
  );
  if (
    turn.turnId !== turnId || turn.completedTurns.at(-1) !== native.priorTurnId ||
    turn.model !== assignment.worker.model || turn.effort !== assignment.worker.effort
  ) {
    throw new Error("The worker turn does not immediately follow the prepared turn");
  }
  const started = beforeEnd.findLastIndex((event) =>
    event.type === "event_msg" && event.payload.type === "task_started"
  );
  if (
    issue &&
    !beforeEnd.slice(0, started).some(({ type, payload }) =>
      type === "event_msg" && payload.type === "task_complete" &&
      payload.turn_id === native.priorTurnId
    )
  ) throw new Error("The prior issue turn was not completed");
  const current = beforeEnd.slice(started + 1);
  const notification = issue
    ? await issueNotificationIndex(current, path, turnId, proof)
    : current.findIndex((event) =>
      event.type === "response_item" && event.payload.type === "agent_message"
    );
  if (notification < 0) throw new Error("The issue notification is unverified");
  if (issue) verifyIssueActivity(events, started, ended, native.sessionId, turnId);
  return { observed, current, notification, proof };
}

/** Never infer delivery from a stopped worker, including an opaque notice with no read. */
async function verifyDelivery(
  record: RunRecord,
  assignment: Assignment,
  { observed, current, notification, proof }: Awaited<ReturnType<typeof preparedTurn>>,
) {
  const continuation = assignment.continuation!;
  const native = continuation.native!;
  const { turnId } = observed;
  // Older preparations can prove the literal instruction independently of opaque notices.
  const observedGeneration = record.coordinator.generation;
  if (!native.noticeDigest && !native.read) {
    if (proof.followupMessageDigest !== native.promptDigest) {
      throw new Error("The legacy instruction lacks independent proof");
    }
    checkBeforeRead(current.slice(0, notification), "");
    return {
      turnId,
      resultRef: proof.preparationRef,
      resultDigest: proof.preparationDigest,
      observedGeneration,
    };
  }
  const read = native.read;
  if (
    !read || read.turnId !== turnId || read.preparationRef !== proof.preparationRef ||
    read.preparationDigest !== proof.preparationDigest ||
    read.followupCallId !== proof.followupCallId ||
    read.followupMessageDigest !== proof.followupMessageDigest
  ) {
    throw new Error("The saved read does not match the original delivery");
  }
  const command = readCommand(record.runId, assignment.key, continuation.id);
  const expected = {
    key: assignment.key,
    continuationId: continuation.id,
    turnId,
    instructions: proof.instruction,
  };
  const results = current.filter(({ type, payload }) =>
    type === "event_msg" &&
    payload.type === "item_completed" && payload.item?.type === "CommandExecution" &&
    (isReadCommand(payload.item.command, command) ||
      (payload.item.aggregated_output?.includes(continuation.id) &&
        payload.item.aggregated_output.includes('"instructions"')))
  );
  const result = results[0];
  const item = result?.payload.item;
  const output = item?.aggregated_output?.trim();
  if (
    results.length !== 1 || !item || !item.id || !isReadCommand(item.command, command) ||
    result.payload.thread_id !== native.sessionId || result.payload.turn_id !== turnId ||
    current.indexOf(result) <= notification || item.status !== "completed" ||
    item.exit_code !== 0 ||
    (output !== JSON.stringify(expected, null, 2) && output !== JSON.stringify(expected))
  ) {
    throw new Error("A unique successful worker read with the exact instruction is required");
  }
  checkBeforeRead(current.slice(0, current.indexOf(result)), command, item.id);
  return {
    turnId,
    resultRef: item.id,
    resultDigest: await invocationDigest(output),
    observedGeneration,
  };
}

/** Bind the new terminal turn to the message delivered in this worker's own session. */
async function workerReceivedPrompt(
  text: string,
  path: string,
  priorTurnId: string,
  turnId: string,
  turnStatus: "finished" | "failed",
  promptDigest: string,
): Promise<boolean> {
  const events = sessionEvents(text);
  const prior = events.findLastIndex((event) =>
    event.type === "event_msg" &&
    event.payload?.type === "task_complete" && event.payload.turn_id === priorTurnId
  );
  const started = events.findLastIndex((event) =>
    event.type === "event_msg" &&
    event.payload?.type === "task_started" && event.payload.turn_id === turnId
  );
  const ended = events.findLastIndex((event) =>
    event.type === "event_msg" &&
    event.payload?.type === (turnStatus === "finished" ? "task_complete" : "turn_aborted") &&
    event.payload.turn_id === turnId
  );
  if (prior < 0 || started <= prior || ended <= started) return false;
  const metadata = events.slice(started + 1, ended).filter((event) =>
    event.type === "inter_agent_communication_metadata" &&
    event.payload && Object.hasOwn(event.payload, "trigger_turn")
  );
  if (metadata.length !== 1) return false;
  const messages = events.slice(started + 1, ended).filter((event) =>
    event.type === "response_item" && event.payload?.type === "agent_message"
  );
  if (messages.length !== 1) return false;
  const message = messages[0].payload, parts = message.content;
  if (!Array.isArray(parts)) return false;
  return message.author === "/root" && message.recipient === path &&
    message.internal_chat_message_metadata_passthrough?.turn_id === turnId &&
    parts.length === 2 && parts[0]?.type === "input_text" &&
    parts[1]?.type === "encrypted_content" && typeof parts[1].encrypted_content === "string" &&
    await invocationDigest(parts[1].encrypted_content) === promptDigest;
}

/** A terminal marker alone cannot settle a pending command or a later write. */
function verifyIssueActivity(
  events: NativeEvent[],
  started: number,
  ended: number,
  session: string,
  turn: string,
) {
  const pending = new Set<string>();
  const startedIds = new Set<string>();
  for (const [index, { type, payload }] of events.entries()) {
    if (index > ended && (type !== "event_msg" || payload.type !== "token_count")) {
      throw new Error("There is activity after the issue turn");
    }
    if (
      index >= started &&
      ((payload.thread_id !== undefined && payload.thread_id !== session) ||
        (payload.turn_id !== undefined && payload.turn_id !== turn))
    ) {
      throw new Error("Issue worker activity belongs to a different turn");
    }
    const kind = payload.type ?? "";
    const item = payload.item;
    let key: string | undefined;
    let start = false;
    if (
      type === "response_item" &&
      ["function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output"]
        .includes(kind)
    ) {
      start = !kind.endsWith("_output");
      key = payload.call_id && kind.replace(/_output$/, "") + "/" + payload.call_id;
    } else if (
      type === "event_msg" && (kind === "item_started" || kind === "item_completed") &&
      ["CommandExecution", "FileChange", "McpToolCall", "DynamicToolCall"].includes(
        item?.type ?? "",
      )
    ) {
      start = kind === "item_started";
      key = item?.id && item.type + "/" + item.id;
      // Codex also emits standalone item_completed without an item_started event.
      if (
        !start && (!["completed", "failed", "declined"].includes(item?.status ?? "") ||
          (item?.type === "CommandExecution" && !Number.isInteger(item.exit_code)))
      ) {
        throw new Error("The issue operation has no final result");
      }
    } else if (
      type === "event_msg" &&
      ["exec_command_begin", "exec_command_end", "patch_apply_begin", "patch_apply_end"].includes(
        kind,
      )
    ) {
      start = kind.endsWith("_begin");
      key = payload.call_id && kind.replace(/_(begin|end)$/, "") + "/" + payload.call_id;
    } else continue;
    if (!key || (start && startedIds.has(key))) throw new Error("Ambiguous issue operation");
    if (start) {
      pending.add(key);
      startedIds.add(key);
    } else pending.delete(key);
  }
  if (pending.size) throw new Error("The issue worker still has an outstanding operation");
}

/** Used by restart inspection even when delivery remains unknown. */
export async function inspectNativeIssueTurn(assignment: Assignment, options: DirectorOptions) {
  const native = assignment.continuation?.native;
  if (
    !native || !assignment.worktree || native.sessionId !== assignment.worker.sessionRef ||
    assignment.handoffs.at(-1)?.outcome?.sessionRef !== native.sessionId
  ) {
    throw new Error("The issue assignment and worker do not match");
  }
  // A terminal turn proves activity only. observeNativeContinuation checks the original
  // owner's model against both delivery events before recording a receipt.
  const { observed } = await preparedTurn(assignment, options);
  const expected = native.read?.turnId ?? native.delivery?.turnId;
  if (expected && observed.turnId !== expected) throw new Error("The issue worker turn changed");
}

/** Rechecked inside both locks before the only state change, including after a takeover. */
async function checkIssueClaims(
  record: RunRecord,
  assignment: Assignment,
  options: DirectorOptions,
) {
  const key = assignment.key.toLowerCase();
  const pending = assignment.continuation!;
  const reservation = pending.allowanceReservation;
  if (
    record.recoveryPending || assignment.prAction || pending.native?.repairRefsDigest ||
    (assignment.pullRequest && hasPendingWriteForPr(
      record,
      assignment.repository,
      assignment.pullRequest.number,
      assignment.pullRequest.verifiedHead,
    )) ||
    !reservation?.allowances.includes("codex") || reservationReleased(reservation) ||
    blocksRunningWork(record, key, assignmentAllowances(assignment)) ||
    record.transferIntents?.some((intent) =>
      intent.assignment.toLowerCase() === key && intent.status !== "completed"
    ) ||
    record.usageLimits?.some((limit) => limit.assignment.toLowerCase() === key && !limit.resolvedAt)
  ) throw new Error("The issue continuation is held by another operation");
  for (const entry of await listRuns(options)) {
    if (!("record" in entry)) throw new Error("Issue ownership cannot be verified");
    if (
      entry.record.assignments.some((other) =>
        isActive(other) && !(entry.runId === record.runId && other.key.toLowerCase() === key) &&
        (other.worktree === assignment.worktree ||
          other.prAction?.worktree === assignment.worktree ||
          other.key.toLowerCase() === key ||
          other.worker.sessionRef === assignment.worker.sessionRef)
      ) || entry.record.repairCheckouts?.some((claim) =>
        !["consumed", "cancelled"].includes(claim.status) && claim.path === assignment.worktree
      )
    ) throw new Error("Another assignment or checkout claim conflicts with the issue");
  }
}

export async function prepareNativeContinuation(
  runId: string,
  key: string,
  instructions: string,
  options: DirectorOptions = {},
  dependencies: NativeContinuationDependencies = {},
) {
  if (!instructions.trim()) throw new Error("A continuation needs instructions");
  const { identity, record } = await requireOwnedRun(runId, options);
  const previous = activeAssignment(record, key);
  if (
    !previous || !["work-issue", "fix-pr"].includes(previous.skill) || !previous.worktree ||
    !previous.worktreeDigest ||
    previous.status !== "dispatched" || !supportedNewLaunch("codex", previous.worker.model)
  ) throw new Error("A verified worker and checkout are required");
  const repair = previous.skill === "fix-pr"
    ? await verifyStoppedRepair(runId, key, options, dependencies.repair)
    : undefined;
  const repairRefsDigest = repair
    ? await invocationDigest(JSON.stringify({ pr: repair.target.pr, tip: repair.target.tip }))
    : undefined;
  const claimed = await claimContinuation(
    runId,
    key,
    options,
    undefined,
    repair
      ? async (current) => {
        if (JSON.stringify(activeAssignment(current, key)) !== JSON.stringify(previous)) {
          throw new Error("The stopped repair assignment changed");
        }
        const again = await verifyStoppedRepair(runId, key, options, dependencies.repair);
        if (JSON.stringify(again.target) !== JSON.stringify(repair.target)) {
          throw new Error("The stopped repair evidence changed");
        }
        return again;
      }
      : undefined,
    "all",
  );
  const assignment = activeAssignment(claimed.record, key);
  try {
    if (!assignment || !assignment.worktree || !assignment.worktreeDigest) {
      throw new Error("The native worker is unavailable");
    }
    const evidence = await workerEvidence(assignment, identity.sessionId, options);
    const observed = await localRecoverySource(options)(assignment);
    if (
      !dependencies.verifyWorktree &&
      (observed.worker !== "stopped" || observed.worktree !== "unchanged")
    ) {
      throw new Error("The native worker or checkout is not verified stopped");
    }
    const { worktree, repository, number, prAction } = assignment;
    /** Its verified folder, branch and origin. The digest shows only the commit and the changes. */
    const verifyCheckout = async (): Promise<string> => {
      const found = dependencies.verifyWorktree ? "" : await checkoutIdentity(worktree);
      if (
        !(assignment.skill === "fix-pr" && !dependencies.verifyWorktree
          ? await verifyRepairWorktree(worktree, repository, prAction?.worktree)
          : await (dependencies.verifyWorktree ?? verifyAgyWorktree)(worktree, repository, number))
      ) {
        throw new Error("The saved issue worktree cannot be verified");
      }
      return found;
    };
    const checkout = await verifyCheckout();
    const before = await (dependencies.fingerprint ?? worktreeFingerprint)(assignment.worktree);
    if (before !== assignment.worktreeDigest) {
      throw new Error("The saved worktree changed before continuation");
    }
    // Preparing took time, so the balances are read once more, for the worker and its reviewer. The
    // last step then judges everything else with that reading while it holds the locks.
    const approval = await recheckContinuation(
      runId,
      key,
      claimed.continuationId,
      options,
    );
    const firstTarget = repair && !previous.handoffs.at(-1)?.verifiedTarget &&
      !previous.continuation &&
      previous.worktreeDigest === previous.prAction?.worktreeDigest;
    const repairContext = firstTarget
      ? `${await repairTargetPrompt(assignment.handoffs.at(-1)!.verifiedTarget!)}\n\n`
      : repair
      ? `Verified repair for ${assignment.repository} pull request ${
        assignment.pullRequest!.number
      }, session ${evidence.sessionId}, checkout ${assignment.worktree}: source branch ${repair.target.pr.headBranch}, remote head ${repair.target.pr.head}, local head ${repair.target.checkout.head}, target branch ${repair.target.pr.baseBranch}, live target ${repair.target.tip}. Preserve the saved work and return results to the coordinator; do not push.\n\n`
      : "";
    const prompt = `Director continuation: ${claimed.continuationId}\n\n${repairContext}${
      assignment.continuation?.askObstacle
        ? "The previous continuation produced no observable worktree change. Explain the specific obstacle or progress to the coordinator before making further changes."
        : instructions
    }`;
    const notice = nativeContinuationNotice(runId, assignment.key, claimed.continuationId);
    const requireCheckout = async () => {
      if (
        await verifyCheckout() !== checkout ||
        await (dependencies.fingerprint ?? worktreeFingerprint)(worktree) !== before
      ) {
        throw new Error("The native worker or checkout changed during preparation");
      }
    };
    const requireWorker = async () => {
      const again = await workerEvidence(assignment, identity.sessionId, options);
      if (
        again.path !== evidence.path || again.sessionId !== evidence.sessionId ||
        again.turnId !== evidence.turnId
      ) {
        throw new Error("The native worker or checkout changed during preparation");
      }
    };
    await recordNativeContinuation(
      runId,
      key,
      claimed.continuationId,
      {
        path: evidence.path,
        coordinatorSessionId: identity.sessionId,
        sessionId: evidence.sessionId,
        priorTurnId: evidence.turnId,
        worktreeDigest: before,
        promptDigest: await invocationDigest(prompt),
        noticeDigest: await invocationDigest(notice),
        ...(repairRefsDigest ? { repairRefsDigest } : {}),
      },
      {
        approval,
        checkout: async () => {
          if (repair) {
            const checked = await verifyStoppedRepair(runId, key, options, {
              ...dependencies.repair,
              pendingContinuationId: claimed.continuationId,
            });
            if (JSON.stringify(checked.target) !== JSON.stringify(repair.target)) {
              throw new Error("The repair target changed before continuation");
            }
          }
          await requireCheckout();
        },
        worker: requireWorker,
        settled: async () => {
          await requireCheckout();
          await requireWorker();
        },
      },
      options,
    );
    return { key, continuationId: claimed.continuationId, target: evidence.path, prompt, notice };
  } catch (error) {
    await settleUnsentContinuation(runId, key, claimed.continuationId, options);
    throw error;
  }
}

/** A terminal event proves only the end of the exact delivered turn. No PR or publication decision. */
export async function nativeRepairEnd(record: RunRecord, a: Assignment, options: DirectorOptions) {
  const owner = nativeDeliveryOwner(record, a), c = a.continuation!, native = c.native!;
  if (!owner || c.launch || native.delivery || !a.worktree) {
    throw new Error("Unverified native attempt");
  }
  const unused = !native.read && !!native.noticeDigest;
  const turn = unused ? undefined : await preparedTurn(a, options, owner.author, true);
  const observed = turn?.observed ?? await workerEvidence(a, owner.sessionId, options, true, true);
  const events = sessionEvents(observed.worker);
  const started = events.findLastIndex((e) =>
    e.type === "event_msg" && e.payload.type === "task_started"
  );
  const ended = events.findLastIndex((e) =>
    e.type === "event_msg" &&
    ["task_complete", "turn_aborted"].includes(e.payload.type ?? "")
  );
  if (
    observed.path !== native.path || started < 0 || ended <= started
  ) throw new Error("Activity after terminal event");
  verifyIssueActivity(events, started, ended, native.sessionId, observed.turnId);
  const workerDigest = await invocationDigest(observed.worker);
  if (turn) {
    const proof = await verifyDelivery(record, a, turn);
    return { kind: "ended" as const, digest: proof.resultDigest, workerDigest };
  }
  if (
    c.outcome || observed.turnId !== native.priorTurnId || observed.turnStatus !== "finished" ||
    native.noticeDigest !==
      await invocationDigest(nativeContinuationNotice(record.runId, a.key, c.id))
  ) throw new Error("Notice cannot be withdrawn");
  const proof = await unusedPreparation(a, options, owner.author);
  return {
    kind: "unused" as const,
    ...proof,
    workerDigest,
  };
}

export async function observeNativeContinuation(
  runId: string,
  key: string,
  id: string,
  options: DirectorOptions = {},
  dependencies: NativeContinuationDependencies = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  const assignment = activeAssignment(record, key),
    continuation = assignment?.continuation,
    native = continuation?.native;
  if (
    !assignment || assignment.status !== "dispatched" || !continuation || continuation.id !== id ||
    continuation.withdrawal || continuation.outcome?.status === "observed" || !native ||
    !["work-issue", "fix-pr"].includes(assignment.skill) ||
    assignment.worker.sessionRef !== native.sessionId || !assignment.worktree
  ) {
    throw new Error("The prepared native continuation is unavailable");
  }
  const owner = nativeDeliveryOwner(record, assignment);
  if (!owner) throw new Error("The original delivery generation is unverified");
  const inspect = async () => {
    const turn = await preparedTurn(
      assignment,
      options,
      owner.author,
      continuation.coordinatorGeneration !== record.coordinator.generation,
    );
    return { ...turn.observed, delivery: await verifyDelivery(record, assignment, turn) };
  };
  const observed = await inspect();
  if (
    !(assignment.skill === "fix-pr" && !dependencies.verifyWorktree
      ? await verifyRepairWorktree(
        assignment.worktree,
        assignment.repository,
        assignment.prAction?.worktree,
      )
      : await (dependencies.verifyWorktree ?? verifyAgyWorktree)(
        assignment.worktree,
        assignment.repository,
        assignment.number,
      ))
  ) {
    throw new Error("The saved issue worktree cannot be verified");
  }
  const after = await (dependencies.fingerprint ?? worktreeFingerprint)(assignment.worktree);
  if (!/^[a-f0-9]{64}$/.test(after)) throw new Error("Worktree progress is unreadable");
  const checkRepair = async () => {
    if (assignment.skill !== "fix-pr") return;
    if (!native.repairRefsDigest) throw new Error("The repair continuation target is unverified");
    const checked = await verifyStoppedRepair(runId, key, options, {
      ...dependencies.repair,
      pendingContinuationId: id,
      afterDigest: after,
      receiptOnly: true,
    });
    if (
      await invocationDigest(JSON.stringify({ pr: checked.target.pr, tip: checked.target.tip })) !==
        native.repairRefsDigest
    ) {
      throw new Error("The repair target changed during continuation");
    }
  };
  await checkRepair();
  const recheck = async () => {
    await checkRepair();
    if (assignment.skill === "work-issue") {
      await checkIssueClaims(record, assignment, options);
      if (
        !await (dependencies.verifyWorktree ?? verifyAgyWorktree)(
          assignment.worktree!,
          assignment.repository,
          assignment.number,
        )
      ) throw new Error("The issue checkout changed during observation");
    }
    const again = await inspect();
    if (
      again.path !== observed.path || again.turnId !== observed.turnId ||
      again.turnStatus !== observed.turnStatus ||
      JSON.stringify(again.delivery) !== JSON.stringify(observed.delivery) ||
      await (dependencies.fingerprint ?? worktreeFingerprint)(assignment.worktree!) !== after
    ) {
      throw new Error("The native worker or checkout changed during observation");
    }
    return again.delivery;
  };
  return await recordContinuation(
    runId,
    key,
    id,
    {
      reportedModel: assignment.worker.model,
      sessionRef: native.sessionId,
      observedEffort: assignment.worker.effort,
      turnStatus: observed.turnStatus,
    },
    true,
    after !== native.worktreeDigest,
    undefined,
    undefined,
    options,
    { path: assignment.worktree, digest: after },
    JSON.stringify(record),
    recheck,
  );
}
