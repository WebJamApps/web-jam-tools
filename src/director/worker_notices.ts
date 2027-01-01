/** Recover only notices that the old Director launcher and the worker's own history both prove. */
import {
  isUserTurnBoundary,
  parseTranscriptJsonl,
} from "../../hooks/lib/select_transcript_entry.ts";
import { verifyAgySession } from "./agy.ts";
import { currentBranch, readClaudeRecord } from "./claude_session.ts";
import { invocationDigest } from "./invocation.ts";
import {
  type Assignment,
  isActive,
  NOTICE_SCHEMA,
  type PendingQuestion,
  type RunRecord,
  workerRestriction,
} from "./record.ts";

type Env = (name: string) => string | undefined;

function matchesWriter(q: PendingQuestion, a: Assignment) {
  const { key, worker, skill } = a;
  if (
    q.assignment !== key || !worker.sessionRef || q.from !== `${worker.tool} ${worker.sessionRef}`
  ) return false;
  if (skill === "work-issue" && worker.tool === "claude-code") {
    return q.text ===
      `Claude reported a denied or deferred tool for ${key}; inspect its saved session and use the existing permission controls before resuming.`;
  }
  return a.targetKind === "pr" && !!a.prAction && worker.tool !== "codex" &&
    q.text === `The ${skill} worker for ${key} needs attention.`;
}

function generated(q: PendingQuestion, run: RunRecord) {
  return !q.answer && !q.allowance && !!q.savedAt &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-)4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(q.id) &&
    Object.keys(q).every((key) =>
      ["id", "text", "from", "askedAt", "savedAt", "assignment"].includes(key)
    ) &&
    run.pendingQuestions.filter((item) =>
        item.id === q.id ||
        (item.assignment === q.assignment && item.from === q.from && item.text === q.text)
      ).length === 1;
}

async function matchesRequest(a: Assignment, prompt: unknown) {
  if (typeof prompt !== "string") return false;
  if (a.prAction) return await invocationDigest(prompt) === a.prAction.promptDigest;
  return prompt.startsWith(`/work-issue ${a.repository.split("/")[1]}#${a.number}\n\n`);
}

/** Require the original command and its own structured, terminal refusal. Mixed content,
 * free-form explanations, human responses and outstanding tool calls remain unresolved. */
async function claudeTurn(a: Assignment, env: Env, start: number, end: number, settle = false) {
  const session = a.worker.sessionRef!;
  const { rows } = await readClaudeRecord(session, env);
  const branch = currentBranch(rows);
  if (
    rows.some((row) =>
      row.isSidechain || row.isApiErrorMessage || row.type === "attachment" ||
      row.type === "permission_request" || row.type === "permission_result" ||
      row.promptSource === "typed" || (row.origin as { kind?: unknown })?.kind === "human" ||
      (row.sessionId !== undefined && row.sessionId !== session) ||
      (row.type === "assistant" || row.type === "user") && !branch.includes(row)
    )
  ) return;
  const messages = branch.filter((row) => ["user", "assistant"].includes(String(row.type)));
  const requests = messages.filter(isUserTurnBoundary);
  const original = requests[0]?.message?.content;
  const prompt = Array.isArray(original) && original.length === 1 ? original[0].text : original;
  if (!await matchesRequest(a, prompt)) return;
  const request = requests.at(-1);
  if (!request || requests.length !== (a.continuation ? 2 : 1)) return;
  const turn = messages.slice(messages.indexOf(request));
  let prior = start;
  const calls = new Map<string, string>();
  let refusal: string | undefined;
  for (const row of turn) {
    const time = Date.parse(String(row.timestamp));
    if (
      row.sessionId !== session || !(prior <= time && time <= end) || typeof row.uuid !== "string"
    ) return;
    prior = time;
    if (row === request) continue;
    const blocks = row.message?.content;
    if (!Array.isArray(blocks)) return;
    if (row.type === "assistant" && row.message?.model !== a.worker.model) return;
    for (const block of blocks) {
      if (row.type === "assistant" && block.type === "thinking") continue;
      if (
        row.type === "assistant" && block.type === "tool_use" && typeof block.id === "string" &&
        typeof block.name === "string" && block.name !== "AskUserQuestion" && !calls.has(block.id)
      ) {
        calls.set(block.id, block.name);
        continue;
      }
      if (
        row.type !== "user" || block.type !== "tool_result" ||
        typeof block.tool_use_id !== "string" || !calls.has(block.tool_use_id)
      ) return;
      // The permission notice alone says nothing about earlier commands. An unobserved
      // background process or ambiguous side effect precludes automatic retirement.
      if (settle && block.is_error !== true) return;
      if (block.is_error === true) {
        const denied = typeof block.content === "string" &&
          /^Permission to use ([\w:-]+) has been denied because Claude Code is running in (?:don't ask|dontAsk) mode\.?$/
            .exec(block.content);
        if (refusal || !denied || denied[1] !== calls.get(block.tool_use_id)) return;
        refusal = row.uuid;
      }
      calls.delete(block.tool_use_id);
    }
    if (
      row.type === "assistant" && row.message?.stop_reason === "tool_deferred_unavailable" &&
      row === turn.at(-1) &&
      calls.size === 1 && !settle
    ) {
      return row.uuid;
    }
  }
  if (calls.size === 0 && refusal && turn.at(-1)?.uuid === refusal) return refusal;
}

async function agyTurn(a: Assignment, env: Env, start: number, end: number) {
  const session = a.worker.sessionRef!;
  const log = env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl";
  // A pull request worker keeps its checkout on the action it was given and on its observed start.
  const checkout = a.worktree ?? a.prAction?.worktree;
  const started = a.handoffs.at(-1)!.started?.worktree;
  const real = (path: string) => Deno.realPath(path).catch(() => path);
  if (
    !checkout || (started && await real(started) !== await real(checkout)) ||
    !await verifyAgySession(session, a.worker.model, log, checkout)
  ) return;
  const records = parseTranscriptJsonl(await Deno.readTextFile(log), true);
  const paths = new Set(
    records.filter((row) => row.conversationId === session).map((row) => row.transcriptPath),
  );
  const [path] = paths;
  if (
    paths.size !== 1 || typeof path !== "string" ||
    records.some((row) => row.transcriptPath === path && row.conversationId !== session)
  ) return;
  const rows = parseTranscriptJsonl(await Deno.readTextFile(path), true);
  const [request, call, result] = rows;
  if (
    rows.length !== 3 || call.type !== "PLANNER_RESPONSE" || call.source !== "MODEL" ||
    call.status !== "DONE" || call.content || !Array.isArray(call.tool_calls) ||
    call.tool_calls.length !== 1 || call.tool_calls[0]?.name !== "run_command" ||
    typeof call.tool_calls[0].id !== "string" || call.tool_calls[0].id !== result.tool_call_id ||
    request?.type !== "USER_INPUT" || request.source !== "USER_EXPLICIT" ||
    !await matchesRequest(a, request.content)
  ) return;
  let last = -1, prior = start;
  for (const row of rows) {
    const time = Date.parse(String(row.timestamp));
    if (
      !(prior <= time && time <= end) || typeof row.step_index !== "number" ||
      !Number.isSafeInteger(row.step_index) || row.step_index <= last ||
      (row.conversationId && row.conversationId !== session)
    ) return;
    prior = time;
    last = row.step_index;
  }
  if (
    result?.source === "SYSTEM" && result.status === "DENIED" && result.type === "TOOL_RESULT" &&
    result.permission_mode === "request-review" && result.reason === "UNATTENDED" && !result.content
  ) return String(last);
}

/** Re-read the last turn, including activity since the notice was recorded. */
export async function refusedBeforePosting(a: Assignment, env: Env = Deno.env.get) {
  const notice = workerRestriction(a), handoff = a.handoffs.at(-1);
  const outcome = handoff?.outcome;
  if (
    a.skill !== "pr-review" || a.status !== "dispatched" || !a.prAction ||
    a.continuation || !a.worker.sessionRef || a.worker.tool === "codex" ||
    !handoff || !notice || notice.turn !== `handoff:${handoff.id}` ||
    outcome?.status !== "dispatched" || outcome.turnStatus !== "blocked" ||
    outcome.sessionRef !== a.worker.sessionRef || outcome.reportedModel !== a.worker.model ||
    handoff.started?.sessionRef !== a.worker.sessionRef ||
    handoff.started.reportedModel !== a.worker.model ||
    notice.recordedAt !== outcome.recordedAt
  ) return false;
  const start = Date.parse(handoff.intendedAt);
  const end = Date.parse(notice.original?.askedAt ?? notice.recordedAt);
  const turn = a.worker.tool === "claude-code"
    ? await claudeTurn(a, env, start, end, true)
    : await agyTurn(a, env, start, end);
  return !!turn && (!notice.original || turn === notice.transcriptTurn);
}

async function verifiedNotice(run: RunRecord, question: PendingQuestion, env: Env) {
  if (!generated(question, run)) return;
  const matches = run.assignments.filter((a) => matchesWriter(question, a));
  if (matches.length !== 1) return;
  const a = matches[0], handoff = a.handoffs.at(-1)!;
  const session = a.worker.sessionRef!;
  const outcome = handoff.outcome;
  if (
    outcome?.status !== "dispatched" || outcome.reportedModel !== a.worker.model ||
    outcome.sessionRef !== session || handoff.notices?.length ||
    run.assignments.flatMap((item) => item.handoffs).filter((h) =>
        h.id === handoff.id || h.outcome?.sessionRef === session ||
        h.started?.sessionRef === session
      ).length !== 1 ||
    (handoff.started &&
      (handoff.started.sessionRef !== session ||
        handoff.started.reportedModel !== a.worker.model)) ||
    (a.prAction && (!handoff.started || a.continuation))
  ) return;
  const turn = a.continuation ?? handoff;
  const result = turn.outcome;
  if (
    result?.turnStatus !== "blocked" ||
    a.continuation &&
      (a.continuation.outcome?.status !== "observed" || !a.continuation.outcome.attempted ||
        outcome.turnStatus === "blocked")
  ) return;
  const start = Date.parse(turn.intendedAt), asked = Date.parse(question.askedAt);
  const recorded = Date.parse(result.recordedAt), saved = Date.parse(question.savedAt!);
  if (
    !(start <= asked && asked <= recorded && recorded <= saved &&
      saved <= Date.parse(run.updatedAt))
  ) return;
  const transcriptTurn = await (a.worker.tool === "claude-code" ? claudeTurn : agyTurn)(
    a,
    env,
    start,
    asked,
  );
  if (!transcriptTurn) return;
  return { a, handoff, turn, result, transcriptTurn };
}

/** Caller holds the run lock for publication. Read-only callers pass a private copy for preview. */
export async function classifyWorkerNotices(
  run: RunRecord,
  env: Env = Deno.env.get,
): Promise<boolean> {
  const moved = new Set<PendingQuestion>();
  for (const question of run.pendingQuestions) {
    const proof = await verifiedNotice(run, question, env).catch(() => undefined);
    if (!proof) continue;
    const { a, handoff, turn, result, transcriptTurn } = proof;
    handoff.notices = [{
      id: question.id,
      original: question,
      worker: { ...a.worker },
      transcriptTurn,
      turn: `${a.continuation ? "continuation" : "handoff"}:${turn.id}`,
      recordedAt: result.recordedAt,
      reason: "permission",
      evidence: {
        turnStatus: "blocked",
        reportedModel: a.worker.model,
        sessionRef: a.worker.sessionRef,
        observedEffort: result.observedEffort,
        observedUltracode: result.observedUltracode,
      },
    }];
    moved.add(question);
  }
  if (!moved.size) return false;
  run.schema = NOTICE_SCHEMA;
  run.pendingQuestions = run.pendingQuestions.filter((q) => !moved.has(q));
  return true;
}

/** Inspection never retires a claim or grants permission to repeat a tool call. */
export function workerChecks(run: RunRecord) {
  return run.assignments.filter(isActive).flatMap((a) => {
    const handoff = a.handoffs.at(-1)!;
    const turn = a.continuation ?? handoff;
    const notice = workerRestriction(a);
    const status = turn.outcome?.turnStatus;
    const limit = run.usageLimits?.find((l) =>
      !l.resolvedAt && l.assignment === a.key && l.sessionRef === a.worker.sessionRef
    );
    const interruption = handoff.interruptions?.find((i) =>
      i.turn === (a.continuation ? "continuation:" : "handoff:") + turn.id
    );
    const uncertain = a.worker.tool === "claude-code" && turn.outcome?.status === "uncertain" &&
      turn.outcome.observedPermissionMode === "auto" && !notice;
    if (!notice && !status && !uncertain && !limit) return [];
    const check = a.skill === "work-issue"
      ? "setup, checkout and draft"
      : a.skill === "pr-review"
      ? "original head and review posting result"
      : "checkout, push and comment";
    return [{
      key: a.key,
      ...(a.pullRequest ? { pullRequest: `pr:${a.repository}#${a.pullRequest.number}` } : {}),
      handoffId: handoff.id,
      worker: a.worker,
      turn: turn.id,
      reason: notice?.reason ?? status ?? "uncertain",
      ...(limit ? { limit: { window: limit.window, resetAt: limit.resetAt } } : {}),
      ...(interruption
        ? {
          interruption: {
            event: interruption.event,
            noReply: interruption.noReply,
            automatedRefusals: interruption.refusals.length,
            checkout: interruption.checkout,
          },
        }
        : {}),
      nextCheck: interruption
        ? "Worker stopped at a verified Claude limit. Preserve the checkout and any refused actions. Check current capacity and independent review before continuing."
        : uncertain
        ? "Verify the assigned session, last reply, refusal source, stopped worker and saved checkout against the live target. Keep this claim until verified."
        : `Inspect the original request, permission result and any live prompt before checking the ${check}. Keep the claim and recheck on new evidence or the next observation.`,
    }];
  });
}
