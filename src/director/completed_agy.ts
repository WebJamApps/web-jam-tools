/** Historical publication evidence only. Never use this to identify a caller or resume a turn. */
import { join } from "@std/path";
import { ALLOWED_AGY_MODELS } from "../../hooks/lib/check_agy_model.ts";
import { agyLaunchAuthor } from "../../scripts/running-model.ts";
import { readAuthorRoster } from "../shared/codex_running_model.ts";
import { type Assignment, assignmentKey, type RunRecord, verifiedWorktreeTurn } from "./record.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import { agyPrompt, verifyExternalReceipt } from "./external_receipt.ts";
import { invocationDigest } from "./invocation.ts";
import { listRuns, runPaths } from "./store.ts";
import type { DirectorOptions } from "./run.ts";

type Row = Record<string, unknown>;
function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error("Incomplete Antigravity publication evidence");
}

function rows(text: string): Row[] {
  return text.split("\n").filter((line) => line.trim()).map((line) => {
    const row: unknown = JSON.parse(line);
    requireEvidence(row && typeof row === "object" && !Array.isArray(row));
    return row as Row;
  });
}

function ownsAttempt(
  record: RunRecord,
  attempt: Assignment["handoffs"][number] | NonNullable<Assignment["continuation"]>,
) {
  const owners = [...record.previousCoordinators, record.coordinator].filter((c) =>
    c.generation === attempt.coordinatorGeneration
  );
  const start = Date.parse(attempt.intendedAt);
  const end = Date.parse(attempt.outcome!.recordedAt);
  const terminal = attempt.terminalOrigin;
  requireEvidence(
    terminal &&
      (terminal.kind === "tmux"
        ? terminal.id ===
          `tmux:${terminal.tmuxSocket}:${terminal.tmuxServerPid}:${terminal.tmuxPane}`
        : terminal.kind === "tty"
        ? terminal.tty && terminal.id === "tty:" + terminal.tty
        : /^session:.+/.test(terminal.id)),
  );
  requireEvidence(
    owners.length === 1 &&
      Date.parse(owners[0].since) <= start && start <= end &&
      (owners[0] === record.coordinator || end <= Date.parse(owners[0].endedAt!)),
  );
  return owners[0];
}

function verifyAttempt(a: Assignment, record: RunRecord) {
  const { worker, continuation, pullRequest: pr, prAction: action } = a;
  const h = a.handoffs.at(-1)!;
  const result = h.outcome;
  requireEvidence(
    a.status === "completed" && worker.tool === "agy" &&
      a.key === assignmentKey(a.repository, a.number, a.targetKind) && a.worktree &&
      a.worktreeDigest && a.worktreeObservedTurn &&
      a.worktreeObservedTurn === verifiedWorktreeTurn(a) &&
      pr?.verifiedHead && !h.launchRefusal && h.started?.sessionRef === worker.sessionRef &&
      h.started?.reportedModel === worker.model && h.started.worktree === a.worktree &&
      result?.status === "dispatched" && result.sessionRef === worker.sessionRef &&
      result.reportedModel === worker.model && worker.effort === "high" &&
      result.observedEffort === worker.effort && result.exitCode === 0,
  );
  let owner = ownsAttempt(record, h);
  if (continuation) {
    requireEvidence(
      !continuation.native && continuation.outcome?.status === "observed" &&
        continuation.outcome.attempted && continuation.outcome.turnStatus === "finished" &&
        continuation.outcome.observedEffort === worker.effort &&
        continuation.priorTurnStatus === result.turnStatus &&
        Date.parse(continuation.intendedAt) >= Date.parse(result.recordedAt),
    );
    owner = ownsAttempt(record, continuation);
    if (action) requireEvidence(continuation.external?.coordinatorSessionId === owner.sessionId);
  } else requireEvidence(result.turnStatus === "finished");
  if (a.skill === "work-issue") {
    requireEvidence(
      !action && a.targetKind !== "pr" &&
        a.endedReason === "Verified worker pull request is ready for review",
    );
    return "/work-issue " + a.repository.split("/")[1] + "#" + a.number;
  }
  const target = h.verifiedTarget;
  requireEvidence(
    a.skill === "fix-pr" && a.targetKind === "pr" && action?.launchConsumed &&
      a.endedReason === "Verified PR action result" && pr.number === a.number &&
      action.worktree === a.worktree && action.head !== pr.verifiedHead && !action.sourceUnknown &&
      consumedCheckouts(record, a, "any").length === 1 && target?.runId === record.runId &&
      target.handoffId === h.id && target.assignment === a.key && target.workerTool === "agy" &&
      target.workerSession === worker.sessionRef && target.workerModel === worker.model &&
      target.worktree === a.worktree && target.head === action.head &&
      target.repository === a.repository && target.number === a.number &&
      target.baseBranch === action.baseBranch && target.branch === action.headBranch &&
      target.coordinatorSessionId === owner.sessionId &&
      target.coordinatorGeneration === owner.generation &&
      target.baseTip === action.baseTip && target.checkoutBranch === "fix-pr/" + a.number,
  );
  return "/fix-pr " + a.repository + "#" + a.number + "\n\nDirector run " + record.runId +
    ", assignment " + a.key + ", handoff " + h.id + ",";
}

// The original RUNNING row is immutable. Only a later system notification from the
// same task settles it. A planner mentioning the task in prose is not a receipt.
async function verifySteps(
  text: string,
  a: Assignment,
  request: string,
  followupEnd?: string,
  latestRefused = false,
) {
  const session = a.worker.sessionRef!;
  const h = a.handoffs.at(-1)!;
  const steps = rows(text), first = steps[0], last = steps.at(-1);
  const original = first?.content;
  requireEvidence(
    typeof original === "string" &&
      original.replace(/^<USER_REQUEST>\n/, "").startsWith(request + (a.prAction ? "" : "\n")) &&
      first.type === "USER_INPUT" && last?.type === "PLANNER_RESPONSE" &&
      typeof last.content === "string" && last.content.trim() && !last.tool_calls,
  );
  const pending = new Set<string>();
  let calls = 0, users = 0;
  let previous = Math.floor(Date.parse(h.intendedAt) / 1000) * 1000;
  const earlier = a.previousContinuations ?? [];
  for (const [index, turn] of earlier.entries()) {
    requireEvidence(
      turn.outcome &&
        (turn.outcome.attempted
          ? turn.outcome.status === "observed" && (!a.prAction || turn.external)
          : (turn.outcome.status === "observed" ||
            turn.launch?.state === "refused" && turn.launch.refusalCode ||
            turn.recovery?.decision === "refused-before-delivery" &&
              ["launcher-receipt", "trusted-launch-trace"].includes(
                turn.recovery.evidenceSource,
              ))) &&
        Date.parse(turn.intendedAt) <= Date.parse(turn.outcome.recordedAt) &&
        Date.parse(turn.outcome.recordedAt) <= Date.parse(
            (earlier[index + 1] ?? a.continuation)?.intendedAt ?? "",
          ),
    );
  }
  const turns = [
    ...earlier.filter((turn) => turn.outcome!.attempted),
    ...(a.continuation && !latestRefused ? [a.continuation] : []),
  ];
  const offsets = [...text.matchAll(/[^\n]*\n/g)].filter((match) => match[0].trim()).map((match) =>
    match.index
  );
  for (const [index, step] of steps.entries()) {
    const time = Date.parse(String(step.created_at ?? step.timestamp));
    if (step.type === "USER_INPUT") {
      requireEvidence(
        step.source === "USER_EXPLICIT" && step.status === "DONE" &&
          typeof step.content === "string" && step.content.trim() && !pending.size && !calls,
      );
      if (++users > 1) {
        const turn = turns[users - 2];
        requireEvidence(
          turn &&
            steps[index - 1].type === "PLANNER_RESPONSE" &&
            typeof steps[index - 1].content === "string" &&
            String(steps[index - 1].content).trim() && !steps[index - 1].tool_calls &&
            time >= Math.floor(Date.parse(turn.intendedAt) / 1000) * 1000,
        );
        const receipt = turn.external;
        if (receipt) {
          const prompt = agyPrompt(step.content);
          requireEvidence(
            receipt.sessionId === session &&
              (!a.prAction ||
                receipt.transcriptPath === a.continuation?.external?.transcriptPath) &&
              receipt.prefixLength === offsets[index] &&
              receipt.priorTurn === String(steps[index - 1].step_index) &&
              await invocationDigest(text.slice(0, offsets[index])) === receipt.prefixDigest &&
              prompt && await invocationDigest(prompt) === receipt.promptDigest,
          );
        } else requireEvidence(!a.prAction || users === 2 && earlier.length === 0);
      }
    }
    const current = turns[users - 2];
    const end = users === 1
      ? h.outcome!.recordedAt
      : current === a.continuation && followupEnd
      ? followupEnd
      : current?.outcome?.recordedAt;
    requireEvidence(
      end && step.step_index === index && previous <= time && time <= Date.parse(end) &&
        (step.conversationId === undefined || step.conversationId === session) &&
        (step.conversation_id === undefined || step.conversation_id === session) &&
        (step.model === undefined || step.model === a.worker.model),
    );
    previous = time;
    if (step.type === "PLANNER_RESPONSE") {
      requireEvidence(
        step.source === "MODEL" && step.status === "DONE" && step.model === a.worker.model &&
          steps[index - 1].type !== "PLANNER_RESPONSE" && !calls,
      );
      if (step.tool_calls !== undefined) {
        requireEvidence(
          Array.isArray(step.tool_calls) &&
            step.tool_calls.every((c) => typeof c?.name === "string"),
        );
        calls += step.tool_calls.length;
      }
    } else if (step.type === "GENERIC") {
      requireEvidence(step.source === "MODEL" && --calls >= 0);
      if (step.status === "RUNNING") {
        const id = session + "/task-" + index;
        requireEvidence(
          typeof step.content === "string" && step.content.split("\n").includes(
            "Tool is running as a background task with task id: " + id,
          ),
        );
        pending.add(id);
      } else requireEvidence(step.status === "DONE" || step.status === "ERROR");
    } else if (step.type === "CHECKPOINT") {
      requireEvidence(step.source === "SYSTEM" && step.status === "DONE" && !calls);
    } else if (step.type === "SYSTEM_MESSAGE") {
      requireEvidence(
        step.source === "SYSTEM" && step.status === "DONE" && typeof step.content === "string",
      );
      const done =
        /^\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=Task id "([^"]+)" finished with result:/m
          .exec(step.content);
      if (done) requireEvidence(done[1] === done[2] && pending.delete(done[1]));
    } else requireEvidence(step.type === "USER_INPUT");
  }
  requireEvidence(!pending.size && !calls && users === turns.length + 1);
}

async function stableRead(path: string, uid: number) {
  const info = await Deno.lstat(path);
  requireEvidence(
    info.isFile && info.uid === uid && info.nlink === 1 && info.size <= 50_000_000 &&
      await Deno.realPath(path) === path,
  );
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await Deno.readFile(path));
  const current = await Deno.lstat(path);
  requireEvidence(
    current.ino === info.ino && current.dev === info.dev &&
      current.ctime?.getTime() === info.ctime?.getTime() && current.size === info.size &&
      await Deno.realPath(path) === path,
  );
  return text;
}

/** Match the complete conversation, including its pre-launch prefix, independently of PR state. */
export async function agyRepairEnd(record: RunRecord, a: Assignment, options: DirectorOptions) {
  const c = a.continuation!, receipt = c.external, session = a.worker.sessionRef;
  const home = (options.env ?? Deno.env.get)("HOME");
  requireEvidence(
    home && session && /^[\w-]{1,128}$/.test(session) && receipt?.sessionId === session,
  );
  const path = join(
    home,
    ".gemini/antigravity-cli/brain",
    session,
    ".system_generated/logs/transcript.jsonl",
  );
  const uid = (await Deno.lstat(runPaths(record.runId, options).state)).uid;
  requireEvidence(uid !== null && receipt.transcriptPath === path);
  const text = await stableRead(path, uid);
  const prefix = text.slice(0, receipt.prefixLength);
  const original = rows(prefix);
  const prompt = agyPrompt(original[0]?.content);
  requireEvidence(
    text.endsWith("\n") && prefix.endsWith("\n") &&
      prompt && await invocationDigest(prompt) === a.prAction?.promptDigest &&
      await invocationDigest(prefix) === receipt.prefixDigest &&
      String(original.at(-1)?.step_index) === receipt.priorTurn,
  );
  const request = "/fix-pr " + a.repository + "#" + (a.pullRequest?.number ?? a.number) +
    "\n\nDirector run " + record.runId +
    ", assignment " + a.key + ", handoff " + a.handoffs.at(-1)!.id + ",";
  if (c.launch?.state === "refused") {
    requireEvidence(text === prefix && c.launch.refusalCode && !c.outcome?.attempted);
    await verifySteps(text, a, request, undefined, true);
  } else {
    requireEvidence(await verifyExternalReceipt("agy", receipt));
    await verifySteps(text, a, request, (options.now?.() ?? new Date()).toISOString());
  }
  requireEvidence(await stableRead(path, uid) === text);
  return await invocationDigest(text);
}

export async function completedAgyEvidence(a: Assignment, options: DirectorOptions) {
  const session = a.worker.sessionRef;
  const env = options.env ?? Deno.env.get;
  const home = env("HOME"), log = env("AGY_HOOK_RECORD_PATH") ?? "/tmp/agy-hook-invocations.jsonl";
  const model = ALLOWED_AGY_MODELS.find((m) => m.slug === a.worker.model);
  requireEvidence(
    session && /^[\w-]{1,128}$/.test(session) && home && model &&
      !["off", "false", "none", "0", ""].includes(log.trim().toLowerCase()),
  );
  const owners: RunRecord[] = [];
  for (const item of await listRuns(options)) {
    requireEvidence("record" in item);
    const run = item.record;
    for (const entry of run.assignments) {
      if (
        entry.worker.tool !== "agy" || !(entry.worker.sessionRef === session ||
          entry.handoffs.some((h) =>
            h.started?.sessionRef === session || h.outcome?.sessionRef === session
          ))
      ) continue;
      requireEvidence(JSON.stringify(a) === JSON.stringify(entry));
      owners.push(run);
    }
  }
  requireEvidence(owners.length === 1);
  const request = verifyAttempt(a, owners[0]);
  const path = join(
    home,
    ".gemini/antigravity-cli/brain",
    session,
    ".system_generated/logs/transcript.jsonl",
  );
  // Use the private run record as the owner reference within Director's read permissions.
  const uid = (await Deno.lstat(runPaths(owners[0].runId, options).state)).uid;
  requireEvidence(uid !== null);
  const text = await stableRead(path, uid);
  requireEvidence(text.endsWith("\n"));
  await verifySteps(text, a, request);
  const receipt = a.continuation?.external;
  if (receipt) {
    requireEvidence(
      receipt.sessionId === session && receipt.transcriptPath === path &&
        await verifyExternalReceipt("agy", receipt),
    );
  }
  const info = await Deno.lstat(log).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
  const data = info ? await stableRead(log, uid) : "";
  for (const row of rows(data)) {
    // The shim also records tool invocations with no conversation or transcript.
    requireEvidence(
      (typeof row.conversationId === "string" && row.conversationId.length) ||
        (row.conversationId === undefined && row.transcriptPath === undefined &&
          (row.event === "PreToolUse" || row.event === "PostToolUse")),
    );
    if (row.conversationId === session) {
      requireEvidence(
        row.transcriptPath === path &&
          (row.modelName === model.slug || row.modelName === model.displayName) &&
          (!row.cwd || row.cwd === a.worktree) &&
          (row.timestamp === undefined || Date.parse(String(row.timestamp)) <=
              Date.parse((a.continuation ?? a.handoffs.at(-1)!).outcome!.recordedAt)),
      );
    } else requireEvidence(row.transcriptPath !== path);
  }
  requireEvidence(await stableRead(path, uid) === text);
  const author = agyLaunchAuthor(model.slug, await (options.readRoster ?? readAuthorRoster)());
  if (a.prAction) requireEvidence(a.handoffs.at(-1)!.verifiedTarget?.workerAuthor === author);
  return {
    author,
    digest: await invocationDigest(
      JSON.stringify([owners[0].runId, a, author, await invocationDigest(text)]),
    ),
  };
}
