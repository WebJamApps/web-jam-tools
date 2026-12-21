/**
 * A separate Director process for test/director_process.test.ts: one action, as one Codex
 * session, printing one JSON line with its result. `churn` saves until it is killed and
 * `hold-lock` holds the run's lock until it is killed.
 */
import { join } from "@std/path";
import type { HandoffRequest } from "../../src/director/record.ts";
import { claimAssignment, resumeRun, updateRun } from "../../src/director/run.ts";
import { runPaths, withFileLock } from "../../src/director/store.ts";
import { FIXTURE_ROSTER } from "./director_fixture.ts";

export interface DriverInput {
  action: "claim" | "resume" | "churn" | "hold-lock";
  stateDir: string;
  codexHome: string;
  threadId: string;
  runId: string;
  request?: HandoffRequest;
  /** Words per saved decision, for `churn`. */
  size?: number;
}

const input = JSON.parse(Deno.args[0]) as DriverInput;
const env: Record<string, string> = {
  HOME: join(input.stateDir, "home"),
  CODEX_HOME: input.codexHome,
  CODEX_THREAD_ID: input.threadId,
};
const options = {
  stateDir: input.stateDir,
  env: (name: string) => env[name],
  readRoster: () => Promise.resolve([...FIXTURE_ROSTER]),
  readCallerAncestry: () => Promise.resolve(["bash", "codex", "tmux"]),
  readExternalJobs: () => Promise.resolve([]),
  readAllowanceBalances: () =>
    Promise.resolve({
      codex: [0.9],
      "agy-gemini": [0.9],
      "agy-claude-gpt": [0.9],
      "claude-code": [0.9],
    }),
  allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1, "agy-claude-gpt": 0.1, "claude-code": 0.1 },
  lockWaitMs: 20_000,
};

function report(result: Record<string, unknown>): void {
  console.log(JSON.stringify(result));
}

try {
  if (input.action === "claim") {
    const claim = await claimAssignment(input.runId, input.request!, options);
    report({ ok: true, key: claim.key, handoffId: claim.handoffId });
  } else if (input.action === "resume") {
    const result = await resumeRun(input.runId, options);
    report({ ok: true, kind: result.kind });
  } else if (input.action === "churn") {
    await updateRun(input.runId, (record) => ({
      ...record,
      decisions: [{
        id: "churn",
        summary: `pending:${"word ".repeat(input.size ?? 1)}`,
        decidedAt: record.updatedAt,
      }],
    }), {
      ...options,
      beforeRename: async () => {
        report({ ok: true, ready: true });
        await new Promise<void>(() => {
          setInterval(() => {}, 1000);
        });
      },
    });
  } else {
    await withFileLock(runPaths(input.runId, options).lock, async () => {
      report({ ok: true, locked: true });
      await new Promise<void>(() => {
        setInterval(() => {}, 1000);
      });
    }, options);
  }
} catch (error) {
  const kind = (error as { kind?: string }).kind;
  report({ ok: false, kind, message: error instanceof Error ? error.message : String(error) });
}
