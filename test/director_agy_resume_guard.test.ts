import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { verifyAgyResume } from "../src/director/agy_resume_guard.ts";
import { verifyAndConsumeAgyPr } from "../src/director/agy_pr_guard.ts";
import { dispatchAgy, resumeAgy } from "../src/director/dispatch.ts";
import {
  claimAssignment,
  claimContinuation,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("agy wrapper launch guards reject held Claude models before consuming authority", async () => {
  for (const model of ["claude-sonnet-5-5-high", "claude-opus-5-5-high"]) {
    assertEquals(await verifyAgyResume("run", "key", "continuation", "session", model, "/"), false);
    assertEquals(await verifyAndConsumeAgyPr("run", "key", "handoff", model, "prompt", "/"), false);
  }
});

Deno.test("Sonnet on agy stays on hold even when quota is available", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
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
    let status: "available" | "exhausted" | "unknown" = "unknown";
    let launches = 0;
    const options = {
      readiness,
      discover: discoverWithLabels(["Sonnet"]),
      beforeLaunch: () => Promise.resolve(),
      director,
      agyClaudeUsage: () => Promise.resolve({ status }),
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
    await assertRejects(() => dispatchAgy(run.runId, request, options));
    status = "exhausted";
    await assertRejects(() => dispatchAgy(run.runId, request, options));
    assertEquals(launches, 0);
    status = "available";
    await assertRejects(() => dispatchAgy(run.runId, request, options));
    assertEquals(launches, 0);
    // Simulate a historical assignment without starting a provider.
    const claim = await claimAssignment(run.runId, request, director);
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      reportedModel: request.worker.model,
      sessionRef: "old-session",
      exitCode: 0,
    }, director);
    const before = await readRun(run.runId, director);
    await assertRejects(() => resumeAgy(run.runId, claim.key, "Continue", { director }));
    assertEquals(await readRun(run.runId, director), before);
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
