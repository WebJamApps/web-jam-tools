import { discoverFixture, discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  dispatchAgy,
  dispatchClaude,
  matchesNativeSpawn,
  observeCodexHandoff,
  prepareCodexHandoff,
  resumeAgy,
  resumeClaude,
} from "../src/director/dispatch.ts";
import { activeAssignment, type HandoffRequest } from "../src/director/record.ts";
import type { ReadinessSource } from "../src/director/readiness.ts";
import { recordAssignmentProgress, recordObstacleReview, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";

const request: HandoffRequest = {
  repository: "WebJamApps/web-jam-tools",
  number: 2355,
  skill: "work-issue",
  worker: { tool: "claude-code", model: "claude-opus-5-5", effort: "xhigh", ultracode: false },
};
const turn = {
  cwd: "/tmp",
  prompt: "Preserve permissions.",
  model: "claude-opus-5-5",
  effort: "xhigh",
  ultracode: false,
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

Deno.test("Ultracode requires current helper capacity and an authorized independent selection", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const selected = { ...request, worker: { ...request.worker, ultracode: true } };
    const selectedTurn = { ...turn, ultracode: true };
    const settings = {
      readiness: ready,
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: turn.model,
            observedEffort: turn.effort,
            observedUltracode: "unknown" as const,
            sessionRef: "worker",
          },
          turn: "finished" as const,
        }),
    };
    await assertRejects(() => dispatchClaude(run.runId, selected, selectedTurn, settings));
    await assertRejects(() =>
      dispatchClaude(run.runId, selected, selectedTurn, {
        ...settings,
        ultracodeEvidence: () =>
          Promise.resolve({
            selectedBy: "automatic" as const,
            independentChecks: false,
            helperPlacesAvailable: true,
          }),
      })
    );
    await dispatchClaude(run.runId, selected, selectedTurn, {
      ...settings,
      ultracodeEvidence: () =>
        Promise.resolve({
          selectedBy: "operator" as const,
          independentChecks: false,
          helperPlacesAvailable: true,
        }),
    });
  }));

Deno.test("Claude handoff claims ownership before launch and records observed session", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const result = await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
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
          evidence: {
            reportedModel: turn.model,
            observedEffort: turn.effort,
            observedUltracode: "unknown" as const,
            sessionRef: "worker-1",
            exitCode: 0,
          },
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
        evidence: {
          reportedModel: turn.model,
          observedEffort: turn.effort,
          observedUltracode: "unknown" as const,
          sessionRef: "worker-1",
        },
        turn: "blocked" as const,
      });
    };
    await assertRejects(() =>
      dispatchClaude(run.runId, request, turn, {
        readiness: { ...ready, issue: () => Promise.reject(new Error("unreadable")) },
        beforeLaunch: () => Promise.resolve(),
        director,
        fableChosen: false,
        launch,
      })
    );
    assertEquals(launched, false);
    await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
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
      {
        readiness: ready,
        discover: discoverFixture,
        beforeLaunch: () => Promise.resolve(),
        director,
      },
    );
    assertEquals(handoff.effort, "xhigh");
    assert(handoff.prompt.includes("$work-issue web-jam-tools#2355"));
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
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: turn.model,
            observedEffort: turn.effort,
            observedUltracode: "unknown" as const,
            sessionRef: "worker-1",
          },
          turn: "finished",
        }),
    });
    await recordAssignmentProgress(
      run.runId,
      first.key,
      first.handoffId,
      { worktree: fx.root, worktreeDigest: "a".repeat(64) },
      director,
    );
    await assertRejects(
      () =>
        resumeClaude(run.runId, first.key, "Continue", {
          director,
          verifySession: () => Promise.resolve(true),
          isIdle: () => Promise.resolve(true),
          verifyWorktree: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve("b".repeat(64)),
          launch: () => {
            throw new Error("must not launch");
          },
        }),
      Error,
      "worktree changed",
    );
    const resumed = await resumeClaude(run.runId, first.key, "Continue from the saved step.", {
      director,
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
      launch: async (input) => {
        assertEquals(input.sessionRef, "worker-1");
        assertEquals(input.effort, "xhigh");
        await assertRejects(() =>
          resumeClaude(run.runId, first.key, "duplicate", {
            director,
            verifySession: () => Promise.resolve(true),
            isIdle: () => Promise.resolve(true),
            verifyWorktree: () => Promise.resolve(true),
            fingerprint: () => Promise.resolve("a".repeat(64)),
          })
        );
        return {
          evidence: {
            sessionRef: "worker-1",
            reportedModel: turn.model,
            observedEffort: turn.effort,
            observedUltracode: "unknown",
          },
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
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: turn.model,
            observedEffort: turn.effort,
            observedUltracode: "unknown" as const,
            sessionRef: "worker-1",
          },
          turn: "finished",
        }),
    });
    await recordAssignmentProgress(
      run.runId,
      first.key,
      first.handoffId,
      { worktree: fx.root, worktreeDigest: "a".repeat(64) },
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
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve("a".repeat(64)),
        launch,
      })
    );
    assertEquals(calls, 0);
    await resumeClaude(run.runId, first.key, "continue", {
      director,
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
      launch,
    });
    await assertRejects(() =>
      resumeClaude(run.runId, first.key, "again", {
        director,
        verifySession: () => Promise.resolve(true),
        isIdle: () => Promise.resolve(true),
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve("a".repeat(64)),
        launch,
      })
    );
    assertEquals(calls, 1);
  }));

Deno.test("continuation verifies a unique recorded session and exact model", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const first = await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: turn.model,
            observedEffort: turn.effort,
            observedUltracode: "unknown" as const,
            sessionRef: "worker-1",
          },
          turn: "finished",
        }),
    });
    await recordAssignmentProgress(
      run.runId,
      first.key,
      first.handoffId,
      { worktree: fx.root, worktreeDigest: "a".repeat(64) },
      director,
    );
    let calls = 0;
    const launch = () => {
      calls++;
      return Promise.resolve({
        evidence: {
          reportedModel: turn.model,
          observedEffort: turn.effort,
          observedUltracode: "unknown" as const,
          sessionRef: "worker-1",
        },
        turn: "finished" as const,
      });
    };
    await assertRejects(() =>
      resumeClaude(run.runId, first.key, "continue", {
        director,
        isIdle: () => Promise.resolve(true),
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve("a".repeat(64)),
        launch,
      })
    );
    const project = join(fx.root, "home", ".claude", "projects", "fixture");
    await Deno.mkdir(project, { recursive: true });
    const path = join(project, "worker-1.jsonl");
    await Deno.writeTextFile(
      path,
      JSON.stringify({ type: "assistant", sessionId: "worker-1", message: { model: "wrong" } }) +
        "\n",
    );
    await assertRejects(() =>
      resumeClaude(run.runId, first.key, "continue", {
        director,
        isIdle: () => Promise.resolve(true),
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve("a".repeat(64)),
        launch,
      })
    );
    await Deno.writeTextFile(
      path,
      JSON.stringify({ type: "assistant", sessionId: "worker-1", message: { model: turn.model } }) +
        "\n",
    );
    await assertRejects(() =>
      resumeClaude(run.runId, first.key, "continue", {
        director,
        isIdle: () => Promise.resolve(true),
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve("a".repeat(64)),
        launch,
      })
    );
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        type: "user",
        sessionId: "worker-1",
        message: { role: "user", content: "continue" },
      }) + "\n" + JSON.stringify({
        type: "assistant",
        sessionId: "worker-1",
        effort: "xhigh",
        perTurnEffort: "xhigh",
        message: { model: turn.model },
      }) +
        "\n",
    );
    await resumeClaude(run.runId, first.key, "continue", {
      director,
      isIdle: () => Promise.resolve(true),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
      launch,
    });
    assertEquals(calls, 1);
  }));

Deno.test("native Codex dispatch verifies the child rollout model, effort and parent", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const handoff = await prepareCodexHandoff(
      run.runId,
      { ...request, worker: { tool: "codex", model: "gpt-6.2-sol", effort: "xhigh" } },
      "Continue.",
      {
        readiness: ready,
        discover: discoverFixture,
        beforeLaunch: () => Promise.resolve(),
        director,
      },
    );
    const childPath = `/root/${handoff.taskName}`;
    await fx.session(SESSION_B, {
      model: "gpt-6.2-sol",
      meta: {
        source: {
          subagent: { thread_spawn: { parent_thread_id: SESSION_A, agent_path: childPath } },
        },
      },
    });
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "xhigh" } }) +
        "\n",
      { append: true },
    );
    const call = {
      type: "response_item",
      payload: {
        type: "function_call",
        namespace: "collaboration",
        name: "spawn_agent",
        call_id: "call-1",
        arguments: JSON.stringify({ task_name: handoff.taskName, message: "[opaque]" }),
      },
    };
    const result = {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call-1",
        output: JSON.stringify({ task_name: childPath }),
      },
    };
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      [call, result].map((row) => JSON.stringify(row)).join("\n") + "\n",
      { append: true },
    );
    await observeCodexHandoff(run.runId, handoff.key, handoff.handoffId, SESSION_B, director);
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(activeAssignment(saved.record, handoff.key)?.worker.sessionRef, SESSION_B);
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-1" },
      }) + "\n",
      { append: true },
    );
    await assertRejects(() =>
      observeCodexHandoff(run.runId, handoff.key, handoff.handoffId, SESSION_B, director)
    );
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "turn-1" },
      }) + "\n",
      { append: true },
    );
    await observeCodexHandoff(run.runId, handoff.key, handoff.handoffId, SESSION_B, director);
    const terminal = await readRun(run.runId, director);
    assert("record" in terminal);
    assertEquals(
      activeAssignment(terminal.record, handoff.key)?.handoffs[0].outcome?.turnStatus,
      "finished",
    );
    await assertRejects(() =>
      observeCodexHandoff(run.runId, handoff.key, handoff.handoffId, SESSION_B, director)
    );
  }));

Deno.test("unverified native effort preserves the session without claiming dispatch", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const handoff = await prepareCodexHandoff(
      run.runId,
      { ...request, worker: { tool: "codex", model: "gpt-6.2-sol", effort: "xhigh" } },
      "Continue.",
      {
        readiness: ready,
        discover: discoverFixture,
        beforeLaunch: () => Promise.resolve(),
        director,
      },
    );
    const childPath = `/root/${handoff.taskName}`;
    await fx.session(SESSION_B, {
      model: "gpt-6.2-sol",
      meta: {
        source: {
          subagent: { thread_spawn: { parent_thread_id: SESSION_A, agent_path: childPath } },
        },
      },
    });
    const call = {
      type: "response_item",
      payload: {
        type: "function_call",
        namespace: "collaboration",
        name: "spawn_agent",
        call_id: "call-2",
        arguments: JSON.stringify({ task_name: handoff.taskName, message: "[opaque]" }),
      },
    };
    const result = {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call-2",
        output: JSON.stringify({ task_name: childPath }),
      },
    };
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      [call, result].map((row) => JSON.stringify(row)).join("\n") + "\n",
      { append: true },
    );
    await assertRejects(() =>
      observeCodexHandoff(run.runId, handoff.key, handoff.handoffId, SESSION_B, director)
    );
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    const assignment = activeAssignment(saved.record, handoff.key);
    assertEquals(assignment?.status, "uncertain");
    assertEquals(assignment?.handoffs[0].outcome?.sessionRef, SESSION_B);
  }));

Deno.test("Antigravity handoff uses the guarded model and preserves the verified worktree", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const agy = {
      ...request,
      worker: { tool: "agy" as const, model: "gemini-4-hydrogen-high", effort: "high" },
    };
    const readiness: ReadinessSource = {
      ...ready,
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Hydrogen"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
    };
    let calls = 0;
    const options = {
      readiness,
      discover: discoverWithLabels(["Hydrogen"]),
      beforeLaunch: () => Promise.resolve(),
      director,
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("d".repeat(64)),
      launch: () => {
        calls++;
        return Promise.resolve({
          evidence: {
            reportedModel: "gemini-4-hydrogen-high",
            sessionRef: "conversation-1",
            exitCode: 0,
          },
          turn: "finished" as const,
          worktree: fx.root,
        });
      },
    };
    await assertRejects(() =>
      dispatchAgy(run.runId, { ...agy, worker: { ...agy.worker, effort: "xhigh" } }, options)
    );
    assertEquals(calls, 0);
    const result = await dispatchAgy(run.runId, agy, options);
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(activeAssignment(saved.record, result.key)?.worktree, fx.root);
    assertEquals(activeAssignment(saved.record, result.key)?.worktreeDigest, "d".repeat(64));
    assertEquals(calls, 1);
  }));

Deno.test("Antigravity continuation keeps the saved conversation and blocks duplicate starts", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const agy = {
      ...request,
      worker: { tool: "agy" as const, model: "gemini-4-hydrogen-high", effort: "high" },
    };
    const readiness: ReadinessSource = {
      ...ready,
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Hydrogen"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
    };
    const initial = await dispatchAgy(run.runId, agy, {
      readiness,
      discover: discoverWithLabels(["Hydrogen"]),
      beforeLaunch: () => Promise.resolve(),
      director,
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
      launch: () =>
        Promise.resolve({
          evidence: { reportedModel: agy.worker.model, sessionRef: "conversation-1", exitCode: 0 },
          turn: "finished",
          worktree: fx.root,
        }),
    });
    const common = {
      director,
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
    };
    await assertRejects(
      () =>
        resumeAgy(run.runId, initial.key, "Continue.", {
          ...common,
          fingerprint: () => Promise.resolve("b".repeat(64)),
          launch: () => {
            throw new Error("must not launch");
          },
        }),
      Error,
      "worktree changed",
    );
    await resumeAgy(run.runId, initial.key, "Continue.", {
      ...common,
      launch: async (input) => {
        assertEquals(input.session, "conversation-1");
        assertEquals(input.cwd, fx.root);
        await assertRejects(() => resumeAgy(run.runId, initial.key, "duplicate", common));
        return {
          evidence: { reportedModel: agy.worker.model, sessionRef: "conversation-1", exitCode: 0 },
          turn: "blocked",
          worktree: fx.root,
        };
      },
    });
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.pendingQuestions.length, 1);
    await assertRejects(() => resumeAgy(run.runId, initial.key, "again", common));
  }));

Deno.test("opaque native spawns bind the handoff, target, skill and worker without replay", async () => {
  const a = await nativeTaskName(
    "handoff-a",
    "WebJamApps/web-jam-tools",
    1,
    "work-issue",
    "gpt-6.1-terra",
    "xhigh",
  );
  const b = await nativeTaskName(
    "handoff-b",
    "WebJamApps/web-jam-tools",
    2,
    "fix-pr",
    "gpt-6.1-terra",
    "xhigh",
  );
  const event = (callId: string, task: string) => [
    {
      type: "response_item",
      payload: {
        type: "function_call",
        namespace: "collaboration",
        name: "spawn_agent",
        call_id: callId,
        arguments: JSON.stringify({
          task_name: task,
          message: "[opaque]",
        }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify({ task_name: `/root/${task}` }),
      },
    },
  ];
  const parent = [
    ...event("a", a),
    ...event("b", b),
  ].map((row) => JSON.stringify(row)).join("\n");
  assertEquals(matchesNativeSpawn(parent, `/root/${a}`, a), true);
  assertEquals(matchesNativeSpawn(parent, `/root/${b}`, a), false);
  assertEquals(matchesNativeSpawn(parent, `/root/${a}`, b), false);
  assertEquals(
    matchesNativeSpawn(
      parent + "\n" + event("c", a).map((row) => JSON.stringify(row)).join("\n"),
      `/root/${a}`,
      a,
    ),
    false,
  );
  assertEquals(
    matchesNativeSpawn(parent + "\n" + JSON.stringify(event("incomplete", a)[0]), `/root/${a}`, a),
    false,
  );
  assert(
    a !==
      await nativeTaskName(
        "handoff-a",
        "WebJamApps/web-jam-tools",
        2,
        "work-issue",
        "gpt-6.1-terra",
        "xhigh",
      ),
  );
  assert(
    a !==
      await nativeTaskName(
        "handoff-a",
        "WebJamApps/web-jam-tools",
        1,
        "fix-pr",
        "gpt-6.1-terra",
        "xhigh",
      ),
  );
});

Deno.test("opaque PR spawn is bound to the saved prompt digest", async () => {
  const args = [
    "handoff",
    "WebJamApps/web-jam-tools",
    7,
    "pr-review",
    "gpt-6.3-astra",
    "high",
  ] as const;
  const task = await nativeTaskName(...args, "a".repeat(64));
  const changed = await nativeTaskName(...args, "b".repeat(64));
  const parent = [
    {
      type: "response_item",
      payload: {
        type: "function_call",
        namespace: "collaboration",
        name: "spawn_agent",
        call_id: "call",
        arguments: JSON.stringify({ task_name: task, message: "[opaque]" }),
      },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call",
        output: JSON.stringify({ task_name: `/root/${task}` }),
      },
    },
  ].map((row) => JSON.stringify(row)).join("\n");
  assertEquals(matchesNativeSpawn(parent, `/root/${task}`, task), true);
  assertEquals(matchesNativeSpawn(parent, `/root/${task}`, changed), false);
});

Deno.test("an unchanged continuation asks the same worker for its obstacle and waits for coordinator review", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const first = await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: turn.model,
            observedEffort: turn.effort,
            observedUltracode: "unknown" as const,
            sessionRef: "worker-1",
          },
          turn: "finished",
        }),
    });
    await recordAssignmentProgress(
      run.runId,
      first.key,
      first.handoffId,
      { worktree: fx.root, worktreeDigest: "a".repeat(64) },
      director,
    );
    const common = {
      director,
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
    };
    const ok = () =>
      Promise.resolve({
        evidence: {
          reportedModel: turn.model,
          observedEffort: turn.effort,
          observedUltracode: "unknown" as const,
          sessionRef: "worker-1",
        },
        turn: "finished" as const,
      });
    await resumeClaude(run.runId, first.key, "Continue implementing.", { ...common, launch: ok });
    const result = await resumeClaude(run.runId, first.key, "Continue implementing.", {
      ...common,
      launch: (input) => {
        assert(input.prompt.includes("specific obstacle"));
        assertEquals(input.sessionRef, "worker-1");
        return ok();
      },
    });
    assertEquals(result.followUp, "ask-obstacle");
    await assertRejects(() =>
      resumeClaude(run.runId, first.key, "Continue", { ...common, launch: ok })
    );
    await recordObstacleReview(
      run.runId,
      first.key,
      "Reviewed the worker response and identified the next step.",
      director,
    );
    await resumeClaude(run.runId, first.key, "Continue with that step.", { ...common, launch: ok });
  }));

Deno.test("a verified usage limit is saved and holds continuation without asking for fabricated approval", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const result = await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: turn.model,
            observedEffort: turn.effort,
            observedUltracode: "unknown" as const,
            sessionRef: "worker-1",
            exitCode: 0,
          },
          turn: "blocked",
          quota: { resetAt: "2026-12-19T00:00:00.000Z" },
        }),
    });
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.usageLimits?.[0].resetAt, "2026-12-19T00:00:00.000Z");
    assertEquals(saved.record.pendingQuestions.length, 0);
    await assertRejects(() => resumeClaude(run.runId, result.key, "continue", { director }));
  }));

Deno.test("Claude continuation records observed settings and holds a disagreement", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A), run = await startRun(EPIC_SCOPE, director);
    const first = await dispatchClaude(run.runId, request, turn, {
      readiness: ready,
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: turn.model,
            sessionRef: "worker-settings",
            observedEffort: turn.effort,
            observedUltracode: "unknown",
          },
          turn: "finished",
        }),
    });
    await recordAssignmentProgress(
      run.runId,
      first.key,
      first.handoffId,
      { worktree: fx.root, worktreeDigest: "a".repeat(64) },
      director,
    );
    await resumeClaude(run.runId, first.key, "Continue", {
      director,
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: turn.model,
            sessionRef: "worker-settings",
            observedEffort: "high",
            observedUltracode: "unknown",
          },
          turn: "finished",
        }),
    });
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    const outcome = activeAssignment(saved.record, first.key)?.continuation?.outcome;
    assertEquals(outcome?.status, "uncertain");
    assertEquals(outcome?.observedEffort, "high");
    assertEquals(outcome?.observedUltracode, "unknown");
  }));
