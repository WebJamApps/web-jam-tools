/** Worker handoff: preflight, durable intent, launch, then record observed identity. */
import {
  type ClaudeOutcome,
  type ClaudeTurn,
  runClaudeTurn,
  verifyClaudeSettings,
} from "./claude.ts";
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

/** Resume the saved Claude session only after recording intent and checking for a live process. */
export async function resumeClaude(
  runId: string,
  key: string,
  prompt: string,
  options: {
    director?: DirectorOptions;
    launch?: (turn: ClaudeTurn) => Promise<ClaudeOutcome>;
    isIdle?: (session: string) => Promise<boolean>;
    verifySession?: (session: string, model: string, effort: string) => Promise<boolean>;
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
      ((session: string, model: string, effort: string) =>
        verifyClaudeSettings(
          session,
          model,
          effort,
          options.director?.env?.("HOME") ?? Deno.env.get("HOME"),
        ));
    if (!await verify(worker.sessionRef, worker.model, worker.effort)) {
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

/** Verify a native Codex agent's own rollout before recording the launch as dispatched. */
export async function observeCodexHandoff(
  runId: string,
  key: string,
  handoffId: string,
  sessionId: string,
  options: DirectorOptions = {},
): Promise<void> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)) {
    throw new DirectorRefusal("unreadable", "The native worker session id is invalid");
  }
  const { verifyCoordinator } = await import("./identity.ts");
  const { readRun } = await import("./store.ts");
  const { readCodexIdentity, readCodexSession } = await import("../shared/codex_running_model.ts");
  const coordinator = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (!("record" in saved) || saved.record.coordinator.sessionId !== coordinator.sessionId) {
    throw new DirectorRefusal("unreadable", "The owned run cannot be read");
  }
  const assignment = activeAssignment(saved.record, key);
  if (
    !assignment || assignment.worker.tool !== "codex" ||
    assignment.handoffs.at(-1)?.id !== handoffId || assignment.status !== "intended"
  ) {
    throw new DirectorRefusal("conflict", "The intended Codex handoff is not active");
  }
  const parentEnv = options.env ?? ((name: string) => Deno.env.get(name));
  const workerOptions = {
    ...options,
    env: (name: string) => name === "CODEX_THREAD_ID" ? sessionId : parentEnv(name),
  };
  let reportedModel: string;
  try {
    const identity = await readCodexIdentity(workerOptions);
    const source = identity.sessionMeta.source as {
      subagent?: { thread_spawn?: { parent_thread_id?: unknown } };
    } | undefined;
    if (source?.subagent?.thread_spawn?.parent_thread_id !== coordinator.sessionId) {
      throw new Error("worker parent does not match");
    }
    const session = await readCodexSession(workerOptions);
    const turns = session.text.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((
      line,
    ) => line.type === "turn_context");
    const effort = turns.at(-1)?.payload?.effort;
    if (assignment.worker.effort && effort !== assignment.worker.effort) {
      throw new Error("worker effort cannot be verified");
    }
    reportedModel = identity.model;
  } catch (error) {
    if (error instanceof DirectorRefusal) throw error;
    await recordOutcome(runId, key, handoffId, { sessionRef: sessionId }, options);
    throw new DirectorRefusal(
      "unreadable",
      "The native worker identity or effort could not be verified",
    );
  }
  await recordOutcome(runId, key, handoffId, { reportedModel, sessionRef: sessionId }, options);
}

/** Start an Antigravity work-issue turn through the existing scrubbed wrapper. */
export async function dispatchAgy(
  runId: string,
  request: HandoffRequest,
  options: {
    readiness: ReadinessSource;
    director?: DirectorOptions;
    launch?: (
      repo: string,
      number: number,
      model: string,
      home: string,
    ) => Promise<import("./agy.ts").AgyOutcome>;
    verifyWorktree?: (path: string, repo: string, number: number) => Promise<boolean>;
  },
): Promise<{ key: string; handoffId: string; outcome: import("./agy.ts").AgyOutcome }> {
  const { AGY_MODEL_FAMILIES, ALLOWED_SESSION_SLUGS } = await import(
    "../../hooks/lib/check_agy_model.ts"
  );
  const family = AGY_MODEL_FAMILIES.find((item) =>
    request.worker.model === `${item.slugStem}-high`
  );
  if (
    request.repository.split("/")[0].toLowerCase() !== "webjamapps" ||
    request.skill !== "work-issue" ||
    request.worker.tool !== "agy" || !family || family.label === "Opus" ||
    request.worker.effort !== "high" ||
    !ALLOWED_SESSION_SLUGS.includes(request.worker.model) || request.worker.sessionRef !== undefined
  ) {
    throw new DirectorRefusal(
      "conflict",
      "Antigravity assignment uses an unsupported model, effort or skill",
    );
  }
  const target = {
    repo: request.repository,
    number: request.number,
    workerLabel: family.label,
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
  let outcome: import("./agy.ts").AgyOutcome;
  try {
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    if (!home) throw new Error("HOME is unset");
    const launch = options.launch ?? (await import("./agy.ts")).runAgyTurn;
    outcome = await launch(
      request.repository.split("/")[1],
      request.number,
      request.worker.model,
      home,
    );
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  const model = outcome.evidence.reportedModel;
  const display = `${family.displayStem} (High)`;
  const evidence = {
    ...outcome.evidence,
    ...(model === display ? { reportedModel: request.worker.model } : {}),
    ...(outcome.turn === "unknown" ? {} : { turnStatus: outcome.turn }),
  };
  const question = outcome.turn === "blocked"
    ? {
      id: crypto.randomUUID(),
      text:
        `Antigravity reported a denied tool for ${claim.key}; inspect the saved conversation and use the existing permission controls before resuming.`,
      from: `agy ${evidence.sessionRef ?? "unknown session"}`,
      assignment: claim.key,
      askedAt: (options.director?.now?.() ?? new Date()).toISOString(),
    }
    : undefined;
  const recorded = await recordOutcomeAndQuestion(
    runId,
    claim.key,
    claim.handoffId,
    evidence,
    question,
    options.director,
  );
  if (
    outcome.worktree && activeAssignment(recorded, claim.key)?.status === "dispatched" &&
    await (options.verifyWorktree ?? verifyAgyWorktree)(
      outcome.worktree,
      request.repository,
      request.number,
    )
  ) {
    const { recordAssignmentProgress } = await import("./run.ts");
    await recordAssignmentProgress(runId, claim.key, claim.handoffId, {
      worktree: outcome.worktree,
    }, options.director);
  }
  return { key: claim.key, handoffId: claim.handoffId, outcome };
}

async function verifyAgyWorktree(path: string, repo: string, number: number): Promise<boolean> {
  try {
    const actual = await Deno.realPath(path);
    if (!actual.startsWith("/tmp/agy-worktrees/")) return false;
    const git = async (args: string[]) => {
      const result = await new Deno.Command("git", {
        args,
        cwd: actual,
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!result.success) throw new Error("git read failed");
      return new TextDecoder().decode(result.stdout).trim();
    };
    const root = await git(["rev-parse", "--show-toplevel"]);
    if (await Deno.realPath(root) !== actual) return false;
    if (!(await git(["branch", "--show-current"])).startsWith(`agy/${number}-`)) return false;
    const url = (await git(["remote", "get-url", "origin"])).toLowerCase();
    return [
      `https://github.com/${repo}`,
      `https://github.com/${repo}.git`,
      `git@github.com:${repo}`,
      `git@github.com:${repo}.git`,
    ].some((value) => value.toLowerCase() === url);
  } catch {
    return false;
  }
}

async function noAgyProcess(): Promise<boolean> {
  const result = await new Deno.Command("pgrep", {
    args: ["-x", "agy"],
    stdout: "null",
    stderr: "null",
  }).output();
  if (result.code === 0) return false;
  if (result.code === 1) return true;
  throw new Error("Cannot check Antigravity process state");
}

/** Resume one verified Antigravity conversation without changing its saved worktree. */
export async function resumeAgy(
  runId: string,
  key: string,
  prompt: string,
  options: {
    director?: DirectorOptions;
    isIdle?: () => Promise<boolean>;
    verifySession?: (session: string, model: string) => Promise<boolean>;
    verifyWorktree?: (path: string, repo: string, number: number) => Promise<boolean>;
    launch?: (
      input: Parameters<typeof import("./agy.ts").runAgyContinuation>[0],
    ) => Promise<import("./agy.ts").AgyOutcome>;
  } = {},
): Promise<import("./agy.ts").AgyOutcome> {
  if (!prompt.trim()) throw new DirectorRefusal("conflict", "A continuation needs instructions");
  const claim = await claimContinuation(runId, key, options.director);
  const assignment = activeAssignment(claim.record, key);
  const worker = assignment?.worker;
  let input: Parameters<typeof import("./agy.ts").runAgyContinuation>[0];
  try {
    if (
      !assignment || worker?.tool !== "agy" || !worker.sessionRef || worker.effort !== "high" ||
      !assignment.worktree
    ) {
      throw new DirectorRefusal(
        "unreadable",
        "A verified Antigravity conversation and saved worktree are required",
      );
    }
    if (
      !await (options.verifyWorktree ?? verifyAgyWorktree)(
        assignment.worktree,
        assignment.repository,
        assignment.number,
      )
    ) {
      throw new DirectorRefusal("unreadable", "The saved Antigravity worktree cannot be verified");
    }
    const env = options.director?.env ?? ((name: string) => Deno.env.get(name));
    const verify = options.verifySession ??
      (async (session: string, model: string) =>
        await (await import("./agy.ts")).verifyAgySession(
          session,
          model,
          env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
        ));
    if (!await verify(worker.sessionRef, worker.model)) {
      throw new DirectorRefusal(
        "unreadable",
        "Antigravity conversation evidence cannot be verified",
      );
    }
    if (!await (options.isIdle ?? noAgyProcess)()) {
      throw new DirectorRefusal("conflict", "An Antigravity process is still running");
    }
    const home = env("HOME");
    if (!home) throw new Error("HOME is unset");
    input = {
      home,
      runId,
      key,
      continuationId: claim.continuationId,
      session: worker.sessionRef,
      model: worker.model,
      cwd: assignment.worktree,
      prompt,
    };
  } catch (error) {
    await recordContinuation(
      runId,
      key,
      claim.continuationId,
      { notStarted: true },
      true,
      undefined,
      options.director,
    );
    throw error;
  }
  let outcome: import("./agy.ts").AgyOutcome;
  try {
    outcome = await (options.launch ?? (await import("./agy.ts")).runAgyContinuation)(input);
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  const { ALLOWED_AGY_MODELS } = await import("../../hooks/lib/check_agy_model.ts");
  const spec = ALLOWED_AGY_MODELS.find((item) => item.slug === input.model);
  let evidence = {
    ...outcome.evidence,
    ...(outcome.evidence.reportedModel === spec?.displayName ? { reportedModel: input.model } : {}),
    ...(outcome.turn === "unknown" ? {} : { turnStatus: outcome.turn }),
  };
  try {
    if (
      !outcome.worktree || await Deno.realPath(outcome.worktree) !== await Deno.realPath(input.cwd)
    ) {
      evidence = { sessionRef: evidence.sessionRef, exitCode: evidence.exitCode };
    }
  } catch {
    evidence = { sessionRef: evidence.sessionRef, exitCode: evidence.exitCode };
  }
  const question = outcome.turn === "blocked"
    ? {
      id: crypto.randomUUID(),
      text:
        `Antigravity reported a denied tool for ${key}; inspect the saved conversation and use existing permission controls before resuming.`,
      from: `agy ${input.session}`,
      assignment: key,
      askedAt: (options.director?.now?.() ?? new Date()).toISOString(),
    }
    : undefined;
  await recordContinuation(
    runId,
    key,
    claim.continuationId,
    evidence,
    outcome.turn !== "unknown",
    question,
    options.director,
  );
  return outcome;
}
