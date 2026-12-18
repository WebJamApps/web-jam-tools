/** Laptop Director entry point. Codex handoffs are returned to the coordinator's native agent tool. */
import {
  dispatchAgy,
  dispatchClaude,
  observeCodexHandoff,
  prepareCodexHandoff,
  resumeAgy,
  resumeClaude,
} from "../src/director/dispatch.ts";
import { githubExistingWork, githubReadiness } from "../src/director/readiness.ts";
import type { ReadinessSource } from "../src/director/readiness.ts";
import { type DirectorOptions, resumeRun, startRun } from "../src/director/run.ts";
import type { ClaudeOutcome, ClaudeTurn } from "../src/director/claude.ts";
import type { AgyOutcome } from "../src/director/agy.ts";

interface CommandOptions {
  director?: DirectorOptions;
  readiness?: ReadinessSource;
  launch?: (turn: ClaudeTurn) => Promise<ClaudeOutcome>;
  isIdle?: (session: string) => Promise<boolean>;
  launchAgy?: (repo: string, number: number, model: string, home: string) => Promise<AgyOutcome>;
  verifyAgyWorktree?: (path: string, repo: string, number: number) => Promise<boolean>;
  isAgyIdle?: () => Promise<boolean>;
  verifyAgySession?: (session: string, model: string) => Promise<boolean>;
  continueAgy?: (
    input: Parameters<typeof import("../src/director/agy.ts").runAgyContinuation>[0],
  ) => Promise<AgyOutcome>;
}

function issueNumber(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error("Issue number must be positive");
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error("Issue number is too large");
  return number;
}

export async function directorCommand(
  args: string[],
  options: CommandOptions = {},
): Promise<unknown> {
  const [command, ...rest] = args;
  if (command === "resume" && rest.length <= 1) return await resumeRun(rest[0], options.director);
  if (command === "resume-claude" && rest.length === 3) {
    return await resumeClaude(rest[0], rest[1], rest[2], options);
  }
  if (command === "resume-agy" && rest.length === 3) {
    return await resumeAgy(rest[0], rest[1], rest[2], {
      director: options.director,
      isIdle: options.isAgyIdle,
      verifySession: options.verifyAgySession,
      verifyWorktree: options.verifyAgyWorktree,
      launch: options.continueAgy,
    });
  }
  if (command === "observe-codex" && rest.length === 4) {
    await observeCodexHandoff(rest[0], rest[1], rest[2], rest[3], options.director);
    return { observed: true };
  }
  if (command === "start-epic" && rest.length === 3) {
    return await startRun({
      kind: "epic",
      repository: rest[0],
      epic: issueNumber(rest[1]),
      goal: rest[2],
    }, options.director);
  }
  if (command === "start-urgent" && rest.length === 2) {
    return await startRun({ kind: "urgent", repository: rest[0], goal: rest[1] }, options.director);
  }
  if (command === "dispatch-agy" && (rest.length === 5 || rest.length === 6)) {
    const [runId, repository, numberText, repoDir, model, selectedEffort] = rest;
    const effort = selectedEffort ?? "high";
    const readiness = options.readiness ?? githubReadiness(githubExistingWork(repoDir));
    return await dispatchAgy(runId, {
      repository,
      number: issueNumber(numberText),
      skill: "work-issue",
      worker: { tool: "agy", model, effort },
    }, {
      readiness,
      director: options.director,
      launch: options.launchAgy,
      verifyWorktree: options.verifyAgyWorktree,
    });
  }
  if (
    (command === "dispatch-claude" || command === "handoff-codex") && rest.length >= 6 &&
    rest.length <= 8
  ) {
    const [runId, repository, numberText, repoDir, model] = rest;
    const effort = rest.length === 6 ? "high" : rest[5];
    const prompt = rest.length === 6 ? rest[5] : rest[6];
    if (rest.length === 8 && (command !== "dispatch-claude" || !["on", "off"].includes(rest[7]))) {
      throw new Error("Ultracode must be on or off for Claude Code");
    }
    const ultracode = rest.length === 8 && rest[7] === "on";
    const levels = command === "dispatch-claude" ? ["low", "medium", "high", "xhigh"] : [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      ...(model === "gpt-6-luna" ? [] : ["ultra"]),
      ...(model === "gpt-6.3-astra" ? ["persistent"] : []),
    ];
    if (!levels.includes(effort)) {
      throw new Error("Requested effort is unsupported or unverified for this model");
    }
    const number = issueNumber(numberText);
    const readiness = options.readiness ?? githubReadiness(githubExistingWork(repoDir));
    if (command === "dispatch-claude") {
      return await dispatchClaude(
        runId,
        {
          repository,
          number,
          skill: "work-issue",
          worker: { tool: "claude-code", model, effort, ultracode },
        },
        { cwd: repoDir, prompt, model, effort, ultracode },
        { readiness, fableChosen: false, director: options.director, launch: options.launch },
      );
    }
    return await prepareCodexHandoff(
      runId,
      {
        repository,
        number,
        skill: "work-issue",
        worker: { tool: "codex", model, effort },
      },
      prompt,
      { readiness, director: options.director },
    );
  }
  throw new Error(
    "Usage: director resume [run-id] | resume-claude|resume-agy <run-id> <assignment> <instructions> | start-epic <repo> <issue> <goal> | start-urgent <repo> <goal> | dispatch-agy <run-id> <repo> <issue> <repo-dir> <model> [effort] | dispatch-claude|handoff-codex <run-id> <repo> <issue> <repo-dir> <model> [effort] <instructions> [on|off] | observe-codex <run-id> <assignment> <handoff-id> <session-id>",
  );
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await directorCommand(Deno.args), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Director failed");
    Deno.exitCode = 1;
  }
}
