import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { verifyAgyResume } from "../src/director/agy_resume_guard.ts";
import { verifyAndConsumeAgyPr } from "../src/director/agy_pr_guard.ts";
import { dispatchAgy, resumeAgy } from "../src/director/dispatch.ts";
import { claimContinuation, startRun } from "../src/director/run.ts";
import { parseAgyClaudeUsage } from "../src/director/quota.ts";
import { readRun } from "../src/director/store.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("agy wrapper launch guards reject held Claude models before consuming authority", async () => {
  for (const model of ["claude-sonnet-5-5", "claude-opus-5-5-high", "claude-sonnet-5-6-high", ""]) {
    assertEquals(await verifyAgyResume("run", "key", "continuation", "session", model, "/"), false);
    assertEquals(await verifyAndConsumeAgyPr("run", "key", "handoff", model, "prompt", "/"), false);
  }
});

Deno.test("agy Sonnet needs two fresh windows before dispatch and continuation", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    let windows: number[] = [];
    const director = fx.options(SESSION_A, {
      allowanceMinimums: { "agy-claude-gpt": 0.1, codex: 0.1 },
      readAllowanceBalances: () =>
        Promise.resolve({
          "agy-claude-gpt": windows,
          codex: [0.5],
          "agy-gemini": [0, 0],
          "claude-code": [0, 0],
        }),
    });
    const run = await startRun(EPIC_SCOPE, director);
    const request = {
      repository: "WebJamApps/web-jam-tools",
      number: 2355,
      skill: "work-issue" as const,
      worker: { tool: "agy" as const, model: "claude-sonnet-5-5-high", effort: "high" },
    };
    const readiness = {
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Sonnet"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    };
    const now = new Date("2026-12-23T01:00Z");
    let reset = "2026-12-24T01:00Z";
    let launches = 0;
    const options = {
      readiness,
      discover: discoverWithLabels(["Sonnet"]),
      beforeLaunch: () => Promise.resolve(),
      director,
      agyClaudeUsage: () =>
        Promise.resolve(parseAgyClaudeUsage({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [{
                name: "Claude and GPT models",
                buckets: windows.map((remaining_fraction, i) => ({
                  window: i === 0 ? "weekly" : "5h",
                  remaining_fraction,
                  reset_time: reset,
                })),
              }],
            },
          },
        }, now)),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
      launch: () => {
        launches++;
        return Promise.resolve({
          evidence: {
            reportedModel: request.worker.model,
            sessionRef: "conversation-1",
            exitCode: 0,
          },
          turn: "finished" as const,
          worktree: fx.root,
        });
      },
    };
    for (const denied of [[], [0.5], [0, 0.5], [0.5, 0], [0.5, 0.05]]) {
      windows = denied;
      await assertRejects(() => dispatchAgy(run.runId, request, options));
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(saved.record.assignments.length, 0);
    }
    windows = [0.5, 0.5];
    reset = now.toISOString();
    await assertRejects(() => dispatchAgy(run.runId, request, options));
    assertEquals(launches, 0);
    reset = "2026-12-24T01:00Z";
    const claim = await dispatchAgy(run.runId, request, options);
    assertEquals(launches, 1);
    const before = await readRun(run.runId, director);
    assert("record" in before);
    assertEquals(before.record.assignments[0].handoffs[0].allowanceReservation?.allowances, [
      "agy-claude-gpt",
      "codex",
    ]);
    windows = [0.5, 0];
    await assertRejects(() => resumeAgy(run.runId, claim.key, "Continue", { director }));
    assertEquals(launches, 1);
    assertEquals(await readRun(run.runId, director), before);
    windows = [0.5, 0.5];
    await resumeAgy(run.runId, claim.key, "Continue", {
      ...options,
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
    });
    assertEquals(launches, 2);
  }));

Deno.test("agy resume guard binds coordinator, reservation, session, model and worktree", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const request = {
      repository: "WebJamApps/web-jam-tools",
      number: 2355,
      skill: "work-issue" as const,
      worker: { tool: "agy" as const, model: "gemini-4-hydrogen-high", effort: "high" },
    };
    const readiness = {
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Hydrogen"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    };
    const result = await dispatchAgy(run.runId, request, {
      readiness,
      discover: discoverWithLabels(["Hydrogen"]),
      beforeLaunch: () => Promise.resolve(),
      director,
      verifyWorktree: () => Promise.resolve(true),
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: request.worker.model,
            sessionRef: "conversation-1",
            exitCode: 0,
          },
          turn: "finished",
          worktree: fx.root,
        }),
    });
    const transcript = join(fx.root, "transcript.jsonl");
    const records = join(fx.root, "hook.jsonl");
    await Deno.writeTextFile(transcript, "{}\n");
    const entry = {
      conversationId: "conversation-1",
      modelName: request.worker.model,
      transcriptPath: transcript,
    };
    await Deno.writeTextFile(records, JSON.stringify(entry) + "\n");
    fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = records;
    const claim = await claimContinuation(run.runId, result.key, director);
    const check = (id: string, session: string, model: string, cwd: string) =>
      verifyAgyResume(run.runId, result.key, id, session, model, cwd, director);
    assertEquals(
      await check(claim.continuationId, "conversation-1", request.worker.model, fx.root),
      true,
    );
    assertEquals(await check("other", "conversation-1", request.worker.model, fx.root), false);
    assertEquals(await check(claim.continuationId, "other", request.worker.model, fx.root), false);
    assertEquals(
      await check(claim.continuationId, "conversation-1", "gemini-4-neon-high", fx.root),
      false,
    );
    await Deno.writeTextFile(
      records,
      JSON.stringify({ ...entry, transcriptPath: join(fx.root, "other") }) + "\n",
      { append: true },
    );
    assertEquals(
      await check(claim.continuationId, "conversation-1", request.worker.model, fx.root),
      false,
    );
  }));
