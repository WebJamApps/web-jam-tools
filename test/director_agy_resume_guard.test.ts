import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { verifyAgyResume } from "../src/director/agy_resume_guard.ts";
import { dispatchAgy } from "../src/director/dispatch.ts";
import { claimContinuation, startRun } from "../src/director/run.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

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
