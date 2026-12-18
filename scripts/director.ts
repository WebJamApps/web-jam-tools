/** Laptop Director entry point. Codex handoffs are returned to the coordinator's native agent tool. */
import { dispatchClaude, prepareCodexHandoff, resumeClaude } from "../src/director/dispatch.ts";
import { githubExistingWork, githubReadiness } from "../src/director/readiness.ts";
import type { ReadinessSource } from "../src/director/readiness.ts";
import { type DirectorOptions, resumeRun, startRun } from "../src/director/run.ts";
import type { ClaudeOutcome, ClaudeTurn } from "../src/director/claude.ts";

interface CommandOptions {
  director?: DirectorOptions;
  readiness?: ReadinessSource;
  launch?: (turn: ClaudeTurn) => Promise<ClaudeOutcome>;
  isIdle?: (session: string) => Promise<boolean>;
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
  if ((command === "dispatch-claude" || command === "handoff-codex") && rest.length === 7) {
    const [runId, repository, numberText, repoDir, model, effort, prompt] = rest;
    const number = issueNumber(numberText);
    const readiness = options.readiness ?? githubReadiness(githubExistingWork(repoDir));
    if (command === "dispatch-claude") {
      return await dispatchClaude(
        runId,
        {
          repository,
          number,
          skill: "work-issue",
          worker: { tool: "claude-code", model, effort, ultracode: true },
        },
        { cwd: repoDir, prompt, model, effort, ultracode: true },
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
    "Usage: director resume [run-id] | resume-claude <run-id> <assignment> <instructions> | start-epic <repo> <issue> <goal> | start-urgent <repo> <goal> | dispatch-claude|handoff-codex <run-id> <repo> <issue> <repo-dir> <model> <effort> <instructions>",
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
