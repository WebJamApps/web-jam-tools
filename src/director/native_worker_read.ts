/** Worker-only read command for a prepared Codex continuation instruction. */
import { ConfirmedSource, listedSourceFor } from "./confirmed_source.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import { reassignedRepairHead } from "./reassigned_repair_target.ts";
import { gitLine, gitText } from "./git_output.ts";
import { join } from "@std/path";
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";
import { codexAuthor, readCodexSessionWithMeta } from "../shared/codex_running_model.ts";
import { matchesNativeSpawn, verifyAgyWorktree, verifyRepairWorktree } from "./dispatch.ts";
import { type CodexWorkerIdentity, DirectorRefusal, verifyCodexWorker } from "./identity.ts";
import { invocationDigest } from "./invocation.ts";
import { supportedNewLaunch } from "./launch_models.ts";
import {
  checkBeforeRead,
  type NativeEvent,
  parseEvidence,
  readCommand,
  sessionEvents,
} from "./native_continue.ts";
import { nativeTaskName } from "./native_handoff.ts";
import { worktreeFingerprint } from "./progress.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import {
  ACTIVE_STATUSES,
  activeAssignment,
  type Assignment,
  assignmentAllowances,
  hasBlockingQuestion,
  type NativeContinuationRead,
  nativeDeliveryOwner,
  reservationReleased,
  type RunRecord,
} from "./record.ts";
import { type DirectorOptions, recordNativeContinuationRead, requireRecovered } from "./run.ts";
import { listRuns, readRun } from "./store.ts";

export interface WorkerReadDependencies {
  verifyWorktree?: typeof verifyAgyWorktree;
  fingerprint?: typeof worktreeFingerprint;
  pullRequests?: PullRequestSource;
  checkout?: (
    path: string,
    repository: string,
    number: number,
    options: DirectorOptions,
  ) => Promise<{ head: string; digest: string }>;
  /** Test hook invoked after the read is durably saved, before returning the instruction. */
  beforeReturn?: () => Promise<void>;
}

export interface WorkerReadResult {
  key: string;
  continuationId: string;
  turnId: string;
  instructions: string;
}

type NativeEvidence = NonNullable<NonNullable<Assignment["continuation"]>["native"]>;

interface VerifiedParentProof {
  instruction: string;
  preparationRef: string;
  preparationDigest: string;
  followupCallId: string;
  followupMessageDigest: string;
  progress: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validReferenceId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !/\s/.test(value);
}

async function defaultRepairCheckout(
  path: string,
  repository: string,
  number: number,
  options: DirectorOptions,
  fingerprintFn: typeof worktreeFingerprint,
): Promise<{ head: string; digest: string }> {
  if (path !== `/tmp/fix-pr-${number}` || !await verifyRepairWorktree(path, repository, path)) {
    throw new DirectorRefusal("conflict", "The repair checkout cannot be verified");
  }
  const home = options.env?.("HOME") ?? Deno.env.get("HOME");
  const repo = repository.split("/")[1];
  if (!home || !repo) throw new DirectorRefusal("missing", "The repair repository is unavailable");
  const git = async (cwd: string, args: string[]) => {
    const result = await new Deno.Command("git", {
      args,
      cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!result.success) {
      throw new DirectorRefusal("unreadable", "The repair checkout evidence is unreadable");
    }
    return gitLine(gitText(result.stdout));
  };
  const [branch, head, common, expectedCommon, digest] = await Promise.all([
    git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(path, ["rev-parse", "--verify", "HEAD^{commit}"]),
    git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    git(join(home, "WebJamApps", repo), [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
    fingerprintFn(path),
  ]);
  if (
    branch !== `fix-pr/${number}` || !/^[0-9a-f]{40}$/i.test(head) ||
    await Deno.realPath(common) !== await Deno.realPath(expectedCommon)
  ) {
    throw new DirectorRefusal("conflict", "The repair checkout identity changed");
  }
  return { head, digest };
}

function verifyReservation(
  runId: string,
  key: string,
  continuationId: string,
  record: RunRecord,
  worker: CodexWorkerIdentity,
  allRuns: RunRecord[],
): {
  assignment: Assignment;
  native: NativeEvidence;
  originalBranch?: string;
  expectedLocalHead?: string;
} {
  if (record.status !== "active") {
    throw new DirectorRefusal("conflict", `Run ${runId} is not active`);
  }
  requireRecovered(record, key);
  const assignment = activeAssignment(record, key);
  const continuation = assignment?.continuation;
  const native = continuation?.native;
  if (
    !assignment || assignment.status !== "dispatched" ||
    !["work-issue", "fix-pr"].includes(assignment.skill) ||
    assignment.worker.tool !== "codex" || !supportedNewLaunch("codex", assignment.worker.model) ||
    !continuation || continuation.id !== continuationId ||
    continuation.withdrawal || continuation.outcome || !native || !native.noticeDigest
  ) {
    throw new DirectorRefusal("conflict", "No active prepared Codex continuation matches");
  }
  if (native.read) {
    throw new DirectorRefusal("conflict", "The continuation instruction was already read");
  }
  if (
    record.coordinator.sessionId !== native.coordinatorSessionId ||
    continuation.coordinatorGeneration !== record.coordinator.generation
  ) {
    throw new DirectorRefusal("conflict", "The continuation belongs to a stale coordinator");
  }
  if (
    reservationReleased(continuation.allowanceReservation) ||
    (assignment.skill === "work-issue" &&
      !continuation.allowanceReservation?.allowances.includes("codex"))
  ) {
    throw new DirectorRefusal("conflict", "The continuation reservation is no longer active");
  }
  if (hasBlockingQuestion(record, key, assignmentAllowances(assignment))) {
    throw new DirectorRefusal("conflict", "The assignment has a blocking question");
  }
  if (
    record.usageLimits?.some((limit) =>
      limit.assignment.toLowerCase() === key.toLowerCase() && !limit.resolvedAt &&
      limit.tool === assignment.worker.tool && limit.model === assignment.worker.model &&
      limit.sessionRef === assignment.worker.sessionRef
    )
  ) {
    throw new DirectorRefusal("conflict", "The assignment has an unresolved usage limit");
  }
  if (
    record.transferIntents?.some((item) =>
      item.assignment.toLowerCase() === key.toLowerCase() && item.status !== "completed"
    ) ||
    [...record.routingIntents ?? [], ...record.staleIntents ?? []].some((item) =>
      item.assignment.toLowerCase() === key.toLowerCase() && (item.status !== "launching" ||
        !record.assignments.some((a) =>
          a.key.toLowerCase() === key.toLowerCase() &&
          a.handoffs.some((h) =>
            h.id === item.handoffId && ["dispatched", "failed"].includes(h.outcome?.status ?? "")
          )
        ))
    )
  ) {
    throw new DirectorRefusal("conflict", "The assignment has unresolved recovery evidence");
  }
  const handoff = assignment.handoffs.at(-1);
  if (
    !handoff || handoff.outcome?.status !== "dispatched" ||
    handoff.outcome.sessionRef !== native.sessionId ||
    assignment.worker.sessionRef !== native.sessionId ||
    worker.sessionId !== native.sessionId ||
    worker.agentPath !== native.path ||
    worker.parentSessionId !== native.coordinatorSessionId ||
    worker.model !== assignment.worker.model ||
    worker.effort !== assignment.worker.effort ||
    worker.turnId === native.priorTurnId ||
    !worker.completedTurns.includes(native.priorTurnId)
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The worker identity, parent, model, effort or turn does not match the reservation",
    );
  }
  if (!assignment.worktree || assignment.worktreeDigest !== native.worktreeDigest) {
    throw new DirectorRefusal("conflict", "The reserved checkout does not match the continuation");
  }
  const repoLower = assignment.repository.toLowerCase();
  const keyLower = assignment.key.toLowerCase();
  for (const otherRun of allRuns) {
    const conflictingAssignment = otherRun.assignments.some((other) => {
      if (!ACTIVE_STATUSES.includes(other.status)) return false;
      if (otherRun.runId === runId && other.key.toLowerCase() === keyLower) return false;
      if (other.key.toLowerCase() === keyLower) return true;
      if (other.worktree && other.worktree === assignment.worktree) return true;
      if (
        assignment.skill === "fix-pr" && assignment.pullRequest &&
        other.repository.toLowerCase() === repoLower &&
        other.pullRequest?.number === assignment.pullRequest.number
      ) return true;
      return false;
    });
    if (conflictingAssignment) {
      throw new DirectorRefusal("conflict", "Another run owns this assignment or checkout");
    }
    if (
      assignment.skill === "fix-pr" && assignment.pullRequest &&
      otherRun.repairCheckouts?.some((other) =>
        !["consumed", "cancelled"].includes(other.status) &&
        (other.path === assignment.worktree ||
          other.repository.toLowerCase() === repoLower &&
            other.number === assignment.pullRequest!.number)
      )
    ) {
      throw new DirectorRefusal("conflict", "Another repair checkout reservation is active");
    }
  }
  if (assignment.skill !== "fix-pr") {
    return { assignment, native };
  }
  const action = assignment.prAction;
  const prNumber = assignment.pullRequest?.number;
  if (!action || !prNumber || !native.repairRefsDigest || assignment.worktree !== action.worktree) {
    throw new DirectorRefusal("conflict", "The repair reservation references are incomplete");
  }
  const claims = consumedCheckouts(
    record,
    assignment,
    reassignedRepairHead(record, assignment) ? "transferred" : "original",
  );
  if (claims.length !== 1) {
    throw new DirectorRefusal("conflict", "The consumed repair checkout reservation is unverified");
  }
  const tracked = record.pullRequests?.find((item) =>
    item.pullRequest.repository.toLowerCase() === repoLower &&
    item.pullRequest.number === prNumber
  );
  const confirmed = new ConfirmedSource(
    claims[0].headBranch,
    handoff.verifiedTarget?.branch,
    action.headBranch,
    listedSourceFor(record, assignment.repository, prNumber, claims[0], action),
  );
  const originalBranch = confirmed.branch;
  if (
    !originalBranch || ["dev", "main"].includes(originalBranch) || /^[+-]/.test(originalBranch) ||
    (tracked && (tracked.obstacle ||
      !confirmed.confirms(tracked.pullRequest.headBranch) ||
      tracked.pullRequest.head !== action.head ||
      tracked.pullRequest.baseBranch !== action.baseBranch))
  ) {
    throw new DirectorRefusal("conflict", "The saved pull request references cannot be verified");
  }
  const verifiedTarget = handoff.verifiedTarget;
  if (
    !verifiedTarget || verifiedTarget.branch !== originalBranch ||
    !nativeDeliveryOwner(record, assignment)
  ) {
    throw new DirectorRefusal("conflict", "The verified repair target reservation does not match");
  }
  return {
    assignment,
    native,
    originalBranch,
    expectedLocalHead: verifiedTarget.localHead,
  };
}

function preparationOutput(output: string): string {
  const text = output.trim();
  const prefix = "Task director bash -c ";
  if (!text.startsWith(prefix)) return text;

  // Deno echoes quoted arguments verbatim, including newlines. Only a newline
  // outside those quotes ends the banner. Leave the entire result for JSON.parse.
  let quote = "";
  for (let i = prefix.length; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "\n") {
      return text.slice(i + 1).trimStart();
    }
  }
  return "";
}

/**
 * The model recorded for the turn that holds `events[at]`. Later turns are ignored, so a session
 * that changes model afterwards does not change who delivered.
 */
function deliveryTurnModel(events: NativeEvent[], at: number): string {
  const { turn_id, internal_chat_message_metadata_passthrough } = events[at].payload;
  const eventTurn = turn_id ?? internal_chat_message_metadata_passthrough?.turn_id;
  let openTurn: string | undefined;
  let contexts: NativeEvent["payload"][] = [];
  for (const { type, payload } of events.slice(0, at)) {
    if (
      type === "event_msg" &&
      ["task_started", "task_complete", "turn_aborted"].includes(payload.type ?? "")
    ) {
      openTurn = payload.type === "task_started" ? payload.turn_id : undefined;
      contexts = [];
    } else if (type === "turn_context") {
      contexts = openTurn ? [...contexts, payload] : [payload];
    }
  }
  const model = contexts[0]?.model;
  if (
    typeof model !== "string" || !model ||
    contexts.some((context) =>
      context.model !== model ||
      (openTurn && context.turn_id && context.turn_id !== openTurn)
    ) ||
    (openTurn && eventTurn && eventTurn !== openTurn)
  ) {
    throw new DirectorRefusal("ambiguous", "The delivery turn's model is missing or ambiguous");
  }
  return model;
}

function isOpaqueMessage(message: string): boolean {
  return message.length % 4 === 0 && /^gAAAAA[A-Za-z0-9_-]{92,}={0,2}$/.test(message);
}

/** Replay the original preparation and notification for both the worker and its observer. */
async function preparationHistory(
  assignment: Assignment,
  continuationId: string,
  native: NativeEvidence,
  options: DirectorOptions,
) {
  const baseEnv = options.env ?? ((name: string) => Deno.env.get(name));
  const parentOptions = {
    ...options,
    env: (name: string) => name === "CODEX_THREAD_ID" ? native.coordinatorSessionId : baseEnv(name),
  };
  let parent;
  try {
    parent = await readCodexSessionWithMeta(parentOptions);
  } catch (error) {
    throw new DirectorRefusal(
      "missing",
      `The parent coordinator session evidence cannot be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (
    parent.threadId !== native.coordinatorSessionId ||
    !isHumanStartedCodexMeta(parent.sessionMeta)
  ) {
    throw new DirectorRefusal("conflict", "The parent session is not the verified coordinator");
  }
  const handoff = assignment.handoffs.at(-1);
  const targetNumber = assignment.skill === "fix-pr"
    ? assignment.pullRequest?.number
    : assignment.number;
  if (!handoff || !targetNumber || !assignment.worker.effort) {
    throw new DirectorRefusal("conflict", "The native worker spawn metadata is incomplete");
  }
  const taskName = await nativeTaskName(
    handoff.id,
    assignment.repository,
    targetNumber,
    assignment.skill,
    assignment.worker.model,
    assignment.worker.effort,
    assignment.prAction?.promptDigest,
  );
  let spawnMatches = false;
  try {
    spawnMatches = matchesNativeSpawn(parent.text, native.path, taskName);
  } catch { /* Unreadable evidence holds. */ }
  if (!spawnMatches) {
    throw new DirectorRefusal("conflict", "The parent spawn record does not match this handoff");
  }
  let events: NativeEvent[];
  try {
    events = sessionEvents(parent.text);
  } catch {
    throw new DirectorRefusal("unreadable", "The parent session evidence is unreadable");
  }

  interface PrepCandidate {
    index: number;
    itemId: unknown;
    rawOutput: string;
    parsed: Record<string, unknown>;
    threadId: unknown;
  }
  const matchingPreps: PrepCandidate[] = [];
  const otherTargetPreps: number[] = [];
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (event.type !== "event_msg" || event.payload.type !== "item_completed") continue;
    const item = event.payload.item;
    if (
      !item || item.type !== "CommandExecution" || item.status !== "completed" ||
      item.exit_code !== 0 || typeof item.aggregated_output !== "string"
    ) continue;
    const trimmed = preparationOutput(item.aggregated_output);
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;
    if (parsed.continuationId === continuationId) {
      matchingPreps.push({
        index,
        itemId: item.id,
        rawOutput: trimmed,
        parsed,
        threadId: event.payload.thread_id,
      });
    } else if (
      typeof parsed.continuationId === "string" && parsed.target === native.path &&
      typeof parsed.key === "string" &&
      parsed.key.toLowerCase() === assignment.key.toLowerCase()
    ) {
      otherTargetPreps.push(index);
    }
  }

  if (matchingPreps.length === 0) {
    throw new DirectorRefusal(
      "conflict",
      "No matching successful preparation result was found in parent history",
    );
  }
  if (matchingPreps.length > 1) {
    throw new DirectorRefusal(
      "ambiguous",
      "Multiple preparation results match this continuation in parent history",
    );
  }
  const prep = matchingPreps[0];
  if (prep.threadId !== undefined && prep.threadId !== native.coordinatorSessionId) {
    throw new DirectorRefusal("conflict", "The preparation result belongs to another session");
  }
  const legacy = native.noticeDigest === undefined;
  const allowedPrepKeys = new Set(["key", "continuationId", "target", "prompt"]);
  if (!legacy) allowedPrepKeys.add("notice");
  const prepKeys = Object.keys(prep.parsed);
  if (
    prepKeys.length !== allowedPrepKeys.size ||
    prepKeys.some((key) => !allowedPrepKeys.has(key))
  ) {
    throw new DirectorRefusal("conflict", "The preparation result shape is invalid");
  }
  const { key: prepKey, target, prompt, notice } = prep.parsed;
  if (
    typeof prepKey !== "string" || prepKey.toLowerCase() !== assignment.key.toLowerCase() ||
    target !== native.path ||
    typeof prompt !== "string" || !prompt.trim() ||
    (!legacy && (typeof notice !== "string" || !notice.trim())) ||
    notice === prompt ||
    !validReferenceId(prep.itemId)
  ) {
    throw new DirectorRefusal("conflict", "The preparation result conflicts with the reservation");
  }
  const [promptDigest, noticeDigest, preparationDigest] = await Promise.all([
    invocationDigest(prompt),
    typeof notice === "string" ? invocationDigest(notice) : undefined,
    invocationDigest(prep.rawOutput),
  ]);
  if (promptDigest !== native.promptDigest || noticeDigest !== native.noticeDigest) {
    throw new DirectorRefusal(
      "conflict",
      "The preparation instruction or notice does not match the saved fingerprints",
    );
  }

  return {
    events,
    prep: { ...prep, itemId: prep.itemId },
    otherTargetPreps,
    preparationDigest,
    prompt,
    notice,
    legacy,
  };
}

// Only the guarded notice can be cancelled. The preparing turn must have closed,
// with no send (even an unfinished call or an alias) to this worker.
export async function unusedPreparation(
  assignment: Assignment,
  options: DirectorOptions,
  author: string,
) {
  const c = assignment.continuation!, native = c.native!;
  const { events, prep, otherTargetPreps, preparationDigest } = await preparationHistory(
    assignment,
    c.id,
    native,
    options,
  );
  const turn = events[prep.index].payload.turn_id;
  const started = events.slice(0, prep.index).findLast(({ type, payload }) =>
    type === "event_msg" &&
    ["task_started", "task_complete", "turn_aborted"].includes(payload.type ?? "")
  );
  if (
    !turn || started?.payload.type !== "task_started" || started.payload.turn_id !== turn ||
    otherTargetPreps.some((index) => index > prep.index) ||
    await codexAuthor(deliveryTurnModel(events, prep.index), options) !== author
  ) throw new Error("Unverified preparation");
  const after = events.slice(prep.index + 1);
  const end = after.find(({ type, payload }) =>
    type === "event_msg" &&
    ["task_complete", "turn_aborted", "task_started"].includes(payload.type ?? "")
  );
  if (end?.payload.type !== "task_complete" || end.payload.turn_id !== turn) {
    throw new Error("Preparation still in flight");
  }
  for (const { type, payload } of after) {
    if (
      type !== "response_item" || payload.type !== "function_call" ||
      !["followup_task", "send_message"].includes(payload.name ?? "")
    ) continue;
    const args = parseEvidence(payload.arguments ?? "");
    if (
      !isPlainObject(args) || typeof args.target !== "string" ||
      [native.path, native.sessionId, native.path.split("/").at(-1)].includes(args.target)
    ) throw new Error("Possible worker delivery");
  }
  return { preparationRef: prep.itemId, preparationDigest };
}

export async function verifyParentHistory(
  assignment: Assignment,
  continuationId: string,
  native: NativeEvidence,
  options: DirectorOptions,
  expectedAuthor?: string,
): Promise<VerifiedParentProof> {
  const { events, prep, otherTargetPreps, preparationDigest, prompt, notice, legacy } =
    await preparationHistory(assignment, continuationId, native, options);
  const followupCalls: Array<{
    index: number;
    event: NativeEvent;
    message: string;
  }> = [];
  const issue = assignment.skill === "work-issue";
  const progress: string[] = [];
  const sends = new Set<string>();
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    const update = event.payload.name === "send_message";
    if (
      event.type !== "response_item" || event.payload.type !== "function_call" ||
      event.payload.namespace !== "collaboration" ||
      (!update && event.payload.name !== "followup_task")
    ) continue;
    if (typeof event.payload.arguments !== "string") {
      throw new DirectorRefusal("unreadable", "The parent follow-up call arguments are unreadable");
    }
    let input: unknown;
    try {
      input = parseEvidence(event.payload.arguments);
    } catch {
      throw new DirectorRefusal("unreadable", "The parent follow-up call arguments are unreadable");
    }
    if (!isPlainObject(input)) {
      throw new DirectorRefusal("unreadable", "The parent follow-up call arguments are malformed");
    }
    if (index <= prep.index) continue;
    if (
      !issue &&
      (input.target === native.sessionId || input.target === native.path.split("/").at(-1) ||
        (input.target === native.path && update))
    ) {
      throw new DirectorRefusal("ambiguous", "Another message may have reached the repair worker");
    }
    if (input.target !== native.path) continue;
    if (typeof input.message !== "string" || !input.message) {
      throw new DirectorRefusal("conflict", "The parent follow-up message is missing");
    }
    if (issue) {
      const id = event.payload.call_id;
      if (!validReferenceId(id) || sends.has(id)) {
        throw new DirectorRefusal("ambiguous", "Issue messages require distinct call ids");
      }
      sends.add(id);
    }
    if (update) {
      const callId = event.payload.call_id;
      const results = events.slice(index + 1).filter(({ type, payload }) =>
        type === "response_item" && payload.type === "function_call_output" &&
        payload.call_id === callId
      );
      if (
        !validReferenceId(callId) || event.payload.status !== "completed" ||
        results.length !== 1 || results[0].payload.output !== "" ||
        isOpaqueMessage(input.message) || input.message === notice || input.message === prompt ||
        input.message.includes(continuationId) ||
        /Director continuation(?: notice)?:|read-codex-continuation/.test(input.message)
      ) throw new DirectorRefusal("ambiguous", "An issue update conflicts with the instruction");
      progress.push(await invocationDigest(input.message));
    } else {
      followupCalls.push({ index, event, message: input.message });
    }
  }
  if (followupCalls.length === 0) {
    throw new DirectorRefusal(
      "conflict",
      "No matching follow-up call after preparation was found in parent history",
    );
  }
  if (followupCalls.length > 1) {
    throw new DirectorRefusal(
      "ambiguous",
      "Multiple follow-up calls target this worker after preparation",
    );
  }
  const followup = followupCalls[0];
  if (otherTargetPreps.some((idx) => idx > prep.index && (issue || idx < followup.index))) {
    throw new DirectorRefusal(
      "ambiguous",
      "Another preparation result intervened before the follow-up call",
    );
  }
  const callId = followup.event.payload.call_id;
  if (followup.event.payload.status !== "completed" || !validReferenceId(callId)) {
    throw new DirectorRefusal("conflict", "The follow-up call did not complete cleanly");
  }
  const outputs = events.slice(followup.index + 1).filter((event) =>
    event.type === "response_item" &&
    event.payload.type === "function_call_output" &&
    event.payload.call_id === callId
  );
  if (outputs.length !== 1 || outputs[0].payload.output !== "") {
    throw new DirectorRefusal("conflict", "The follow-up call output is missing or unsuccessful");
  }
  const followupMessageDigest = await invocationDigest(followup.message);
  const opaque = isOpaqueMessage(followup.message);
  // A legacy opaque pair may identify an issue turn. It cannot establish delivery.
  if (legacy && followup.message !== prompt && !(issue && opaque)) {
    throw new DirectorRefusal("conflict", "The legacy instruction lacks independent proof");
  }
  if (!legacy && followupMessageDigest === native.promptDigest) {
    throw new DirectorRefusal(
      "conflict",
      "The follow-up call carried the raw instruction instead of a distinct notice",
    );
  }
  if (
    !legacy && followup.message !== notice && !opaque
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The follow-up notice does not match the prepared continuation notice",
    );
  }
  // Both the preparation and the send must have run as the saved owner.
  for (const at of [prep.index, followup.index]) {
    const model = deliveryTurnModel(events, at);
    let author: string;
    try {
      author = await codexAuthor(model, options);
    } catch (error) {
      throw new DirectorRefusal(
        "missing",
        `The delivery turn's author cannot be verified: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (expectedAuthor !== undefined && author !== expectedAuthor) {
      throw new DirectorRefusal(
        "conflict",
        "The delivery turn did not run on the verified coordinator model",
      );
    }
  }
  return {
    instruction: prompt,
    preparationRef: prep.itemId,
    preparationDigest,
    followupCallId: callId,
    followupMessageDigest,
    progress,
  };
}

/** Only a separately confirmed, non-triggering send can be an unrelated issue update. */
export async function issueNotificationIndex(
  events: NativeEvent[],
  path: string,
  turnId: string,
  proof: VerifiedParentProof,
): Promise<number> {
  let notification = -1;
  let update = 0;
  let trigger: unknown;
  for (const [index, { type, payload }] of events.entries()) {
    if (type === "inter_agent_communication_metadata") {
      if (trigger !== undefined || !Object.hasOwn(payload, "trigger_turn")) return -1;
      trigger = payload.trigger_turn;
    }
    if (type !== "response_item" || payload.type !== "agent_message") continue;
    const parts = payload.content;
    if (
      payload.author !== "/root" || payload.recipient !== path ||
      payload.internal_chat_message_metadata_passthrough?.turn_id !== turnId ||
      !Array.isArray(parts) || parts.length !== 2 || parts[0]?.type !== "input_text" ||
      parts[1]?.type !== "encrypted_content" || typeof parts[1].encrypted_content !== "string" ||
      !parts[1].encrypted_content
    ) return -1;
    const digest = await invocationDigest(parts[1].encrypted_content);
    if (digest === proof.followupMessageDigest) {
      if (notification !== -1 || (trigger !== true && trigger !== proof.followupCallId)) return -1;
      notification = index;
    } else if (trigger !== false || proof.progress[update++] !== digest) return -1;
    trigger = undefined;
  }
  return trigger === undefined && update === proof.progress.length ? notification : -1;
}

async function verifyWorkerNotification(
  worker: CodexWorkerIdentity,
  native: NativeEvidence,
  proof: VerifiedParentProof,
  command: string,
  issue: boolean,
): Promise<void> {
  let events: NativeEvent[];
  try {
    events = sessionEvents(worker.sessionText);
  } catch {
    throw new DirectorRefusal("unreadable", "The worker session evidence is unreadable");
  }
  const priorEnded = events.findLastIndex((event) =>
    event.type === "event_msg" &&
    (event.payload.type === "task_complete" || event.payload.type === "turn_aborted") &&
    event.payload.turn_id === native.priorTurnId
  );
  const activeStarted = events.findLastIndex((event) =>
    event.type === "event_msg" &&
    event.payload.type === "task_started" &&
    event.payload.turn_id === worker.turnId
  );
  if (priorEnded < 0 || activeStarted <= priorEnded) {
    throw new DirectorRefusal(
      "conflict",
      "The active worker turn did not start after the recorded prior turn",
    );
  }
  if (worker.completedTurns.at(-1) !== native.priorTurnId) {
    throw new DirectorRefusal("conflict", "An intervening worker turn preceded the read");
  }
  const turnEvents = events.slice(activeStarted + 1);
  checkBeforeRead(turnEvents, command);
  if (
    turnEvents.some((event) =>
      event.type === "event_msg" &&
      (event.payload.type === "task_complete" || event.payload.type === "turn_aborted")
    )
  ) {
    throw new DirectorRefusal("conflict", "The worker turn has already ended");
  }
  if (issue) {
    if (await issueNotificationIndex(turnEvents, native.path, worker.turnId, proof) < 0) {
      throw new DirectorRefusal("conflict", "The issue worker notification is unverified");
    }
    return;
  }
  const metadata = turnEvents.filter((event) =>
    event.type === "inter_agent_communication_metadata" &&
    Object.hasOwn(event.payload, "trigger_turn")
  );
  if (metadata.length !== 1) {
    throw new DirectorRefusal(
      "conflict",
      "The active worker turn lacks a unique inter-agent trigger",
    );
  }
  const messages = turnEvents.filter((event) =>
    event.type === "response_item" && event.payload.type === "agent_message"
  );
  if (messages.length !== 1) {
    throw new DirectorRefusal("conflict", "The active worker turn lacks a unique notification");
  }
  const message = messages[0].payload;
  const parts = message.content;
  if (
    message.author !== "/root" ||
    message.recipient !== native.path ||
    message.internal_chat_message_metadata_passthrough?.turn_id !== worker.turnId ||
    !Array.isArray(parts) || parts.length !== 2 ||
    parts[0]?.type !== "input_text" ||
    parts[1]?.type !== "encrypted_content" ||
    typeof parts[1].encrypted_content !== "string" || !parts[1].encrypted_content ||
    await invocationDigest(parts[1].encrypted_content) !== proof.followupMessageDigest
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The worker notification does not match the parent follow-up call",
    );
  }
}

async function verifyCheckoutAndRefs(
  assignment: Assignment,
  native: NativeEvidence,
  originalBranch: string | undefined,
  expectedLocalHead: string | undefined,
  options: DirectorOptions,
  dependencies: WorkerReadDependencies,
): Promise<void> {
  const fingerprintFn = dependencies.fingerprint ?? worktreeFingerprint;
  if (assignment.skill === "fix-pr") {
    const number = assignment.pullRequest!.number;
    const action = assignment.prAction!;
    if (dependencies.checkout) {
      const checkout = await dependencies.checkout(
        assignment.worktree!,
        assignment.repository,
        number,
        options,
      );
      if (
        checkout.digest !== native.worktreeDigest ||
        (expectedLocalHead && checkout.head !== expectedLocalHead)
      ) {
        throw new DirectorRefusal("conflict", "The repair checkout changed before reading");
      }
      if (
        dependencies.verifyWorktree &&
        !await dependencies.verifyWorktree(assignment.worktree!, assignment.repository, number)
      ) {
        throw new DirectorRefusal("conflict", "The repair checkout cannot be verified");
      }
      if (
        dependencies.fingerprint &&
        await dependencies.fingerprint(assignment.worktree!) !== native.worktreeDigest
      ) {
        throw new DirectorRefusal("conflict", "The repair checkout changed before reading");
      }
    } else if (dependencies.verifyWorktree) {
      if (
        !await dependencies.verifyWorktree(assignment.worktree!, assignment.repository, number) ||
        await fingerprintFn(assignment.worktree!) !== native.worktreeDigest
      ) {
        throw new DirectorRefusal("conflict", "The repair checkout changed before reading");
      }
    } else {
      const checkout = await defaultRepairCheckout(
        assignment.worktree!,
        assignment.repository,
        number,
        options,
        fingerprintFn,
      );
      if (
        checkout.digest !== native.worktreeDigest ||
        (expectedLocalHead && checkout.head !== expectedLocalHead)
      ) {
        throw new DirectorRefusal("conflict", "The repair checkout changed before reading");
      }
    }
    const pullRequests = dependencies.pullRequests ?? githubPullRequests();
    let pr;
    let tip: string;
    try {
      [pr, tip] = await Promise.all([
        pullRequests.read(assignment.repository, number),
        pullRequests.baseTip(assignment.repository, action.baseBranch),
      ]);
    } catch (error) {
      throw new DirectorRefusal(
        "unreadable",
        `Live pull request references could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (
      pr.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
      pr.number !== number ||
      pr.state !== "open" ||
      pr.headRepository?.toLowerCase() !== assignment.repository.toLowerCase() ||
      pr.head !== action.head ||
      pr.headBranch !== originalBranch ||
      pr.baseBranch !== action.baseBranch ||
      tip !== action.baseTip ||
      await invocationDigest(JSON.stringify({ pr, tip })) !== native.repairRefsDigest
    ) {
      throw new DirectorRefusal("conflict", "The pull request references changed before reading");
    }
    let tipAgain: string;
    try {
      tipAgain = await pullRequests.baseTip(assignment.repository, action.baseBranch);
    } catch {
      throw new DirectorRefusal("unreadable", "Live pull request target could not be rechecked");
    }
    if (tipAgain !== tip) {
      throw new DirectorRefusal("conflict", "The target branch moved during verification");
    }
    return;
  }
  const verifyWorktree = dependencies.verifyWorktree ?? verifyAgyWorktree;
  if (!await verifyWorktree(assignment.worktree!, assignment.repository, assignment.number)) {
    throw new DirectorRefusal("conflict", "The saved issue worktree cannot be verified");
  }
  if (await fingerprintFn(assignment.worktree!) !== native.worktreeDigest) {
    throw new DirectorRefusal("conflict", "The saved worktree changed before reading");
  }
}

/**
 * Verify a Codex worker's session, turn, parent preparation, follow-up call, notification,
 * checkout and live references, durably record the read, and only then return the instruction.
 */
export async function readNativeContinuationInstruction(
  runId: string,
  key: string,
  continuationId: string,
  options: DirectorOptions = {},
  dependencies: WorkerReadDependencies = {},
): Promise<WorkerReadResult> {
  const worker = await verifyCodexWorker(options);

  const verifyAll = async (
    record: RunRecord,
    currentWorker: CodexWorkerIdentity,
    allRuns: RunRecord[],
  ): Promise<{
    assignment: Assignment;
    instruction: string;
    read: Omit<NativeContinuationRead, "recordedAt">;
  }> => {
    const { assignment, native, originalBranch, expectedLocalHead } = verifyReservation(
      runId,
      key,
      continuationId,
      record,
      currentWorker,
      allRuns,
    );
    const parentProof = await verifyParentHistory(assignment, continuationId, native, options);
    await verifyWorkerNotification(
      currentWorker,
      native,
      parentProof,
      readCommand(runId, assignment.key, continuationId),
      assignment.skill === "work-issue",
    );
    await verifyCheckoutAndRefs(
      assignment,
      native,
      originalBranch,
      expectedLocalHead,
      options,
      dependencies,
    );
    return {
      assignment,
      instruction: parentProof.instruction,
      read: {
        turnId: currentWorker.turnId,
        preparationRef: parentProof.preparationRef,
        preparationDigest: parentProof.preparationDigest,
        followupCallId: parentProof.followupCallId,
        followupMessageDigest: parentProof.followupMessageDigest,
        promptDigest: native.promptDigest,
        ...(native.noticeDigest !== undefined ? { noticeDigest: native.noticeDigest } : {}),
        worktreeDigest: native.worktreeDigest,
        ...(native.repairRefsDigest !== undefined
          ? { repairRefsDigest: native.repairRefsDigest }
          : {}),
      },
    };
  };

  // Pre-verify before taking locks so malformed/unmatched callers fail closed without contention.
  const entries = await listRuns(options);
  const allRuns: RunRecord[] = [];
  for (const entry of entries) {
    if (!("record" in entry)) {
      throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
    }
    allRuns.push(entry.record);
  }
  const initialSaved = await readRun(runId, options);
  if (!("record" in initialSaved)) {
    throw new DirectorRefusal(
      "missing" in initialSaved ? "missing" : "unreadable",
      "missing" in initialSaved
        ? `Run ${runId} does not exist`
        : `Run ${runId} cannot be read: ${initialSaved.unreadable}`,
    );
  }
  await verifyAll(initialSaved.record, worker, allRuns);

  let verifiedKey = "";
  let verifiedInstruction = "";
  const persisted = await recordNativeContinuationRead(
    runId,
    key,
    continuationId,
    worker,
    async (record, currentWorker, lockedRuns) => {
      const checked = await verifyAll(record, currentWorker, lockedRuns);
      verifiedKey = checked.assignment.key;
      verifiedInstruction = checked.instruction;
      return checked.read;
    },
    options,
  );
  if (dependencies.beforeReturn) await dependencies.beforeReturn();
  return {
    key: verifiedKey,
    continuationId,
    turnId: persisted.read.turnId,
    instructions: verifiedInstruction,
  };
}
