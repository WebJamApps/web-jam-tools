/** Worker handoff: preflight, durable intent, launch, then record observed identity. */
import { type ClaudeOutcome, type ClaudeTurn, runClaudeTurn } from "./claude.ts";
import { claudeSessionRecord } from "../../scripts/running-model.ts";
import {
  parseTranscriptJsonl,
  selectSessionModel,
} from "../../hooks/lib/select_transcript_entry.ts";
import { DirectorRefusal } from "./identity.ts";
import { activeAssignment, type HandoffRequest, type PendingQuestion } from "./record.ts";
import { checkReadiness, type ReadinessSource } from "./readiness.ts";
import {
  claimAssignment,
  claimContinuation,
  type DirectorOptions,
  recordContinuation,
  recordOutcome,
  recordOutcomeAndQuestion,
} from "./run.ts";

function blockedQuestion(
  key: string,
  session: string | undefined,
  options?: DirectorOptions,
): Omit<PendingQuestion, "answer"> {
  return {
    id: crypto.randomUUID(),
    text:
      `Claude reported a denied or deferred tool for ${key}; inspect its saved session and use the existing permission controls before resuming.`,
    from: `claude-code ${session ?? "unknown session"}`,
    assignment: key,
    askedAt: (options?.now?.() ?? new Date()).toISOString(),
  };
}

// Exact model identifiers; an unknown version never silently inherits a known model's authority.
const CLAUDE_LABELS: Readonly<Record<string, string>> = {
  "claude-haiku-5-5": "Haiku",
  "claude-sonnet-5-5": "Sonnet",
  "claude-opus-5-5": "Opus",
  "claude-fable-5-2": "Fable",
};

export interface ClaudeDispatchOptions {
  readiness: ReadinessSource;
  director?: DirectorOptions;
  /** The recorded human choice is supplied by the coordinator, not by a worker. */
  fableChosen: boolean;
  launch?: (turn: ClaudeTurn) => Promise<ClaudeOutcome>;
}

/** This entry point handles new work-issue assignments; fixes and reviews require their own checks. */
export async function dispatchClaude(
  runId: string,
  request: HandoffRequest,
  turn: ClaudeTurn,
  options: ClaudeDispatchOptions,
): Promise<{ key: string; handoffId: string; outcome: ClaudeOutcome }> {
  const label = CLAUDE_LABELS[request.worker.model];
  if (
    request.repository.split("/")[0].toLowerCase() !== "webjamapps" ||
    request.skill !== "work-issue" || request.worker.tool !== "claude-code" || !label ||
    request.worker.model !== turn.model || request.worker.effort !== turn.effort ||
    request.worker.ultracode !== turn.ultracode || turn.sessionRef !== undefined
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The requested worker, skill or settings do not match this new Claude assignment",
    );
  }
  const target = {
    repo: request.repository,
    number: request.number,
    workerLabel: label,
    fableChosen: options.fableChosen,
  };
  const preflight = async () => {
    const decision = await checkReadiness(options.readiness, target);
    if (!decision.eligible) throw new DirectorRefusal("conflict", decision.reason);
  };
  await preflight();
  const claim = await claimAssignment(runId, request, options.director);
  try {
    await preflight();
  } catch (error) {
    await recordOutcome(runId, claim.key, claim.handoffId, { notStarted: true }, options.director);
    throw error;
  }
  let outcome: ClaudeOutcome;
  try {
    const repoName = request.repository.split("/")[1];
    outcome = await (options.launch ?? runClaudeTurn)({
      ...turn,
      prompt: `/work-issue ${repoName}#${request.number}\n\n${turn.prompt}`,
    });
  } catch {
    // It may have started before the failure: retain ownership until checked.
    outcome = { evidence: {}, turn: "unknown" };
  }
  const evidence = {
    ...outcome.evidence,
    ...(outcome.turn === "unknown" ? {} : { turnStatus: outcome.turn }),
  };
  await recordOutcomeAndQuestion(
    runId,
    claim.key,
    claim.handoffId,
    evidence,
    outcome.turn === "blocked"
      ? blockedQuestion(claim.key, outcome.evidence.sessionRef, options.director)
      : undefined,
    options.director,
  );
  return { key: claim.key, handoffId: claim.handoffId, outcome };
}

const CODEX_LABELS: Readonly<Record<string, string>> = {
  "gpt-6-luna": "Luna",
  "gpt-6.1-terra": "Terra",
  "gpt-6.2-sol": "Sol",
  "gpt-6.3-astra": "Astra",
};

/**
 * Codex native agents can only be started by the coordinator's agent tool, not a detached CLI.
 * Return a handoff for that tool while keeping its outcome intended until independently observed.
 */
export async function prepareCodexHandoff(
  runId: string,
  request: HandoffRequest,
  prompt: string,
  options: { readiness: ReadinessSource; director?: DirectorOptions },
): Promise<{ key: string; handoffId: string; model: string; effort?: string; prompt: string }> {
  const label = CODEX_LABELS[request.worker.model];
  if (
    request.repository.split("/")[0].toLowerCase() !== "webjamapps" ||
    request.skill !== "work-issue" || request.worker.tool !== "codex" || !label ||
    request.worker.sessionRef !== undefined || request.worker.ultracode !== undefined ||
    !prompt.trim()
  ) {
    throw new DirectorRefusal("conflict", "The request is not a new Codex work-issue assignment");
  }
  const target = {
    repo: request.repository,
    number: request.number,
    workerLabel: label,
    fableChosen: false,
  };
  const preflight = async () => {
    const decision = await checkReadiness(options.readiness, target);
    if (!decision.eligible) throw new DirectorRefusal("conflict", decision.reason);
  };
  await preflight();
  const claim = await claimAssignment(runId, request, options.director);
  try {
    await preflight();
  } catch (error) {
    await recordOutcome(runId, claim.key, claim.handoffId, { notStarted: true }, options.director);
    throw error;
  }
  return {
    key: claim.key,
    handoffId: claim.handoffId,
    model: request.worker.model,
    effort: request.worker.effort,
    prompt: `$work-issue ${request.repository.split("/")[1]}#${request.number}\n\n${prompt}`,
  };
}

async function claudeSessionIdle(session: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) throw new Error("Unrecognized Claude session id");
  const result = await new Deno.Command("pgrep", {
    args: ["-f", `claude.*${session}`],
    stdout: "null",
    stderr: "null",
  }).output();
  if (result.code === 0) return false;
  if (result.code === 1) return true;
  throw new Error("Cannot check the worker process");
}

async function verifyClaudeSession(
  session: string,
  model: string,
  home: string | undefined,
): Promise<boolean> {
  const path = await claudeSessionRecord(session, home);
  const entries = parseTranscriptJsonl(await Deno.readTextFile(path), true);
  const main = entries.filter((entry) =>
    entry.type === "assistant" && entry.isSidechain !== true && entry.isApiErrorMessage !== true
  );
  return main.some((entry) => entry.sessionId === session) &&
    main.every((entry) => entry.sessionId === undefined || entry.sessionId === session) &&
    selectSessionModel(entries) === model;
}

/** Resume the saved Claude session only after recording intent and checking for a live process. */
export async function resumeClaude(
  runId: string,
  key: string,
  prompt: string,
  options: {
    director?: DirectorOptions;
    launch?: (turn: ClaudeTurn) => Promise<ClaudeOutcome>;
    isIdle?: (session: string) => Promise<boolean>;
    verifySession?: (session: string, model: string) => Promise<boolean>;
  } = {},
): Promise<ClaudeOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
  const claimed = await claimContinuation(runId, key, options.director);
  const assignment = activeAssignment(claimed.record, key);
  const worker = assignment?.worker;
  let turn: ClaudeTurn;
  try {
    if (
      !assignment || worker?.tool !== "claude-code" || !worker.sessionRef || !worker.effort ||
      typeof worker.ultracode !== "boolean" || !assignment.worktree
    ) {
      throw new DirectorRefusal(
        "unreadable",
        "A verified Claude session and saved worktree are required",
      );
    }
    if (!(await Deno.stat(assignment.worktree)).isDirectory) {
      throw new Error("Saved worktree is unavailable");
    }
    const verify = options.verifySession ??
      ((session: string, model: string) =>
        verifyClaudeSession(
          session,
          model,
          options.director?.env?.("HOME") ?? Deno.env.get("HOME"),
        ));
    if (!await verify(worker.sessionRef, worker.model)) {
      throw new DirectorRefusal(
        "unreadable",
        "The saved Claude session record does not verify its model",
      );
    }
    if (!await (options.isIdle ?? claudeSessionIdle)(worker.sessionRef)) {
      throw new DirectorRefusal("conflict", "The saved Claude session is still running");
    }
    turn = {
      cwd: assignment.worktree,
      prompt,
      model: worker.model,
      effort: worker.effort,
      ultracode: worker.ultracode,
      sessionRef: worker.sessionRef,
    };
  } catch (error) {
    await recordContinuation(
      runId,
      key,
      claimed.continuationId,
      { notStarted: true },
      true,
      undefined,
      options.director,
    );
    throw error;
  }
  let outcome: ClaudeOutcome;
  try {
    outcome = await (options.launch ?? runClaudeTurn)(turn);
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  const evidence = {
    ...outcome.evidence,
    ...(outcome.turn === "unknown" ? {} : { turnStatus: outcome.turn }),
  };
  await recordContinuation(
    runId,
    key,
    claimed.continuationId,
    evidence,
    outcome.turn !== "unknown",
    outcome.turn === "blocked"
      ? blockedQuestion(key, turn.sessionRef, options.director)
      : undefined,
    options.director,
  );
  return outcome;
}
