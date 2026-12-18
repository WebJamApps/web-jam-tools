import { assert, assertEquals, assertRejects } from "@std/assert";
import { dispatchClaude, prepareCodexHandoff, resumeClaude } from "../src/director/dispatch.ts";
import { activeAssignment, type HandoffRequest } from "../src/director/record.ts";
import type { ReadinessSource } from "../src/director/readiness.ts";
import { recordAssignmentProgress, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";

const request: HandoffRequest = {
  repository: "WebJamApps/web-jam-tools",
  number: 2355,
  skill: "work-issue",
  worker: { tool: "claude-code", model: "claude-opus-5-5", effort: "xhigh", ultracode: true },
};
const turn = {
  cwd: "/tmp",
  prompt: "Preserve permissions.",
  model: "claude-opus-5-5",
  effort: "xhigh",
  ultracode: true,
};
const ready: ReadinessSource = {
  issue: () =>
    Promise.resolve({
      state: "OPEN",
      labels: ["Opus"],
      body: "",
      totalBlockedBy: 0,
      openBlockedBy: 0,
    }),
  blockers: () => Promise.resolve([]),
  existingWork: () => Promise.resolve(false),
  modelLabels: loadModelLabels,
};

Deno.test("Claude handoff claims ownership before launch and records observed session", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const result = await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      director,
      fableChosen: false,
      launch: async (input) => {
        assert(input.prompt.startsWith("/work-issue web-jam-tools#2355"));
        const saved = await readRun(run.runId, director);
        assert("record" in saved);
        assertEquals(
          activeAssignment(saved.record, "WebJamApps/web-jam-tools#2355")?.status,
          "intended",
        );
        return {
          evidence: { reportedModel: turn.model, sessionRef: "worker-1", exitCode: 0 },
          turn: "finished",
        };
      },
    });
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(activeAssignment(saved.record, result.key)?.worker.sessionRef, "worker-1");
  }));

Deno.test("unreadable readiness refuses launch; a blocked worker records a question", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    let launched = false;
    const launch = () => {
      launched = true;
      return Promise.resolve({
        evidence: { reportedModel: turn.model, sessionRef: "worker-1" },
        turn: "blocked" as const,
      });
    };
    await assertRejects(() =>
      dispatchClaude(run.runId, request, turn, {
        readiness: { ...ready, issue: () => Promise.reject(new Error("unreadable")) },
        director,
        fableChosen: false,
        launch,
      })
    );
    assertEquals(launched, false);
    await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      director,
      fableChosen: false,
      launch,
    });
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.pendingQuestions.length, 1);
  }));

Deno.test("native Codex handoff records intent but does not claim a worker launched", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const worker = { tool: "codex" as const, model: "gpt-6.2-sol", effort: "xhigh" };
    const handoff = await prepareCodexHandoff(
      run.runId,
      { ...request, worker },
      "Follow the skill.",
      { readiness: ready, director },
    );
    assertEquals(handoff.effort, "xhigh");
    assert(handoff.prompt.startsWith("$work-issue web-jam-tools#2355"));
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(activeAssignment(saved.record, handoff.key)?.status, "intended");
  }));

Deno.test("Claude continuation reserves the exact session and refuses concurrent resumes", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const first = await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: { reportedModel: turn.model, sessionRef: "worker-1" },
          turn: "finished",
        }),
    });
    await recordAssignmentProgress(
      run.runId,
      first.key,
      first.handoffId,
      { worktree: fx.root },
      director,
    );
    const resumed = await resumeClaude(run.runId, first.key, "Continue from the saved step.", {
      director,
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
      launch: async (input) => {
        assertEquals(input.sessionRef, "worker-1");
        assertEquals(input.effort, "xhigh");
        await assertRejects(() =>
          resumeClaude(run.runId, first.key, "duplicate", {
            director,
            verifySession: () => Promise.resolve(true),
            isIdle: () => Promise.resolve(true),
          })
        );
        return {
          evidence: { sessionRef: "worker-1", reportedModel: turn.model },
          turn: "finished",
        };
      },
    });
    assertEquals(resumed.turn, "finished");
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(
      activeAssignment(saved.record, first.key)?.continuation?.outcome?.status,
      "observed",
    );
  }));

Deno.test("running or uncertain continuations do not start a second worker", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const first = await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: { reportedModel: turn.model, sessionRef: "worker-1" },
          turn: "finished",
        }),
    });
    await recordAssignmentProgress(
      run.runId,
      first.key,
      first.handoffId,
      { worktree: fx.root },
      director,
    );
    let calls = 0;
    const launch = () => {
      calls++;
      return Promise.resolve({ evidence: {}, turn: "unknown" as const });
    };
    await assertRejects(() =>
      resumeClaude(run.runId, first.key, "continue", {
        director,
        verifySession: () => Promise.resolve(true),
        isIdle: () => Promise.resolve(false),
        launch,
      })
    );
    assertEquals(calls, 0);
    await resumeClaude(run.runId, first.key, "continue", {
      director,
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
      launch,
    });
    await assertRejects(() =>
      resumeClaude(run.runId, first.key, "again", {
        director,
        verifySession: () => Promise.resolve(true),
        isIdle: () => Promise.resolve(true),
        launch,
      })
    );
    assertEquals(calls, 1);
  }));
