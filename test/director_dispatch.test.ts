import { directorCommand } from "../scripts/director.ts";
import { WEEKLY_WINDOW_MINUTES } from "../src/director/codex_capacity.ts";
import {
  attestOperatorAvailability,
  attestOperatorLimit,
  challengeOperatorLimit,
  inspectOperatorCapacity,
} from "../src/director/operator_capacity.ts";
import { planningCapacities } from "../src/director/plan_assessment.ts";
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
  verifyRepairWorktree,
} from "../src/director/dispatch.ts";
import { activeAssignment, addHandoffIntent, type HandoffRequest } from "../src/director/record.ts";
import type { ReadinessSource } from "../src/director/readiness.ts";
import {
  claimAssignment,
  claimPullRequestAction,
  recordAssignmentProgress,
  recordObstacleReview,
  recordOutcome,
  recordQuestion,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { MAX_RUNNING_SUBAGENTS } from "../hooks/lib/check_agent_concurrency.ts";
import {
  activeAllowanceReservations,
  DIRECTOR_TERMINAL_LIMIT,
} from "../src/director/terminal_capacity.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import { REPORT_WORK } from "../src/director/inventory_record.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import {
  EPIC_SCOPE,
  HUMAN_META,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { readDirectorInvocation } from "../src/director/invocation.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { CodexCli } from "./support/codex_exec_fixture.ts";
import { INSTALLED_TIER_ORDER, OPUS_56_ROW } from "./support/model_label_cases.ts";

const request: HandoffRequest = {
  repository: "WebJamApps/web-jam-tools",
  number: 2355,
  skill: "work-issue",
  worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "xhigh", ultracode: false },
};
const turn = {
  cwd: "/tmp",
  prompt: "Preserve permissions.",
  model: "claude-opus-5-6",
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

Deno.test("Director hands an Opus issue to Astra with separately reserved Claude Code review", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const design = join(fx.env(SESSION_A).HOME, "Dropbox/web-jam-llms/Token_Savings");
    await Deno.mkdir(design, { recursive: true });
    await Deno.writeTextFile(
      join(design, "model-tier-order-design-2026-10-02.md"),
      INSTALLED_TIER_ORDER.replace("## Next", OPUS_56_ROW),
    );
    let windows = [0.75, 0.05];
    const director = fx.options(SESSION_A, {
      readNativeListing: () => Promise.resolve({ "/root": "running" as const }),
      readAllowanceBalances: () => Promise.resolve({ codex: [0.5], "claude-code": windows }),
    });
    const { runId } = await startRun(EPIC_SCOPE, director);
    const options = {
      director,
      discover: discoverFixture,
      readiness: ready,
      codexLevels: () => Promise.resolve(["high"]),
      queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
      toolCapacity: () => Promise.resolve("available" as const),
      planSource: {
        nativeWorkers: () => Promise.resolve([]),
        inspect: () => Promise.resolve("clean" as const),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.5] },
            "claude-code": { status: "available" as const, remaining: windows },
            "agy-gemini": { status: "unknown" as const, remaining: [] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
    };
    const { digest } = await directorCommand(["challenge-plan", runId], options) as {
      digest: string;
    };
    const minimums = { codex: 0.2, "claude-code": 0.1 };
    const worker = "gpt-6.3-astra";
    const key = `${request.repository}#${request.number}`;
    await directorCommand(["attest-plan", runId], {
      ...options,
      assessmentInput: {
        digest,
        places: 1,
        minimums,
        choices: [{
          key: key.toLowerCase(),
          worker,
          tool: "codex",
          effort: "high",
          reviewer: "Opus",
          minutes: 50,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
    });
    const plan = async () =>
      (await directorCommand(["plan", runId], options) as { status: string }[])[0].status;
    assertEquals(await plan(), "waiting");
    windows = [];
    assertEquals(await plan(), "waiting");
    windows = [0.75, 0.5];
    assertEquals(await plan(), "candidate");
    await directorCommand([
      "handoff-codex",
      runId,
      request.repository,
      String(request.number),
      fx.root,
      worker,
      "high",
      "Fixture",
    ], options);
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const assignment = activeAssignment(saved.record, key)!;
    assertEquals(assignment.worker.model, worker);
    assertEquals(assignment.issueReviewer, "claude-opus-5-6");
    const reservation = assignment.handoffs[0].allowanceReservation!;
    assertEquals(reservation.allowances, ["codex", "claude-code"]);
    assertEquals(reservation.minimums, minimums);
  }));

Deno.test("a question before a Codex launch leaves the public command ready to run again", () =>
  withDirectorFixture(async (fx) => {
    const cli = await CodexCli.install(fx), claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const balances = { codex: [0.5], "claude-code": [0.75, 0.5] };
    const director = claude.options({
      env: cli.env(SESSION_A, claude.env()),
      readAllowanceBalances: () => Promise.resolve(balances),
    });
    const { runId } = await startRun(EPIC_SCOPE, director);
    const reading = (remaining: number[]) => ({ status: "available" as const, remaining });
    const unknown = { status: "unknown" as const, remaining: [] };
    const { repository, number } = request, key = `${repository}#${number}`;
    const model = "gpt-6.3-astra";
    const options = {
      director,
      discover: discoverFixture,
      readiness: ready,
      codexLevels: () => Promise.resolve(["high"]),
      queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
      toolCapacity: () => Promise.resolve("available" as const),
      planSource: {
        nativeWorkers: () => Promise.resolve([]),
        inspect: () => Promise.resolve("clean" as const),
        capacities: () =>
          Promise.resolve({
            codex: reading(balances.codex),
            "claude-code": reading(balances["claude-code"]),
            "agy-gemini": unknown,
            "agy-claude-gpt": unknown,
          }),
      },
    };
    const design = join(claude.env().HOME!, "Dropbox/web-jam-llms/Token_Savings");
    await Deno.mkdir(design, { recursive: true });
    await Deno.writeTextFile(
      join(design, "model-tier-order-design-2026-10-02.md"),
      INSTALLED_TIER_ORDER.replace("## Next", OPUS_56_ROW),
    );
    const assess = async () => {
      const { digest } = await directorCommand(["challenge-plan", runId], options) as {
        digest: string;
      };
      await directorCommand(["attest-plan", runId], {
        ...options,
        assessmentInput: {
          digest,
          places: 1,
          minimums: { codex: 0.2, "claude-code": 0.1 },
          choices: [{
            key: key.toLowerCase(),
            worker: model,
            tool: "codex",
            effort: "high",
            reviewer: "Opus",
            minutes: 50,
            uncertain: true,
            fitsCapacity: true,
          }],
        },
      });
    };
    await assess();
    const command = ["handoff-codex", runId, repository, String(number), fx.root, model, "high"];
    const id = "which-way";
    // The question is saved after the claim and before the launch takes its locks.
    let asked = false;
    const asking: typeof director = {
      ...director,
      readInvocation: async (identity, checks) => {
        const saved = await readRun(runId, director);
        if (!asked && "record" in saved && activeAssignment(saved.record, key)) {
          asked = true;
          await recordQuestion(runId, {
            id,
            text: "Which way?",
            from: "coordinator",
            assignment: key,
            askedAt: new Date().toISOString(),
          }, director);
        }
        return await readDirectorInvocation(identity, checks);
      },
    };
    await assertRejects(
      () => directorCommand([...command, "Fixture"], { ...options, director: asking }),
      Error,
      "Waiting for Josh to answer a question that holds this work",
    );
    assertEquals([asked, await cli.calls()], [true, []]);
    const held = async () => {
      const saved = await readRun(runId, director);
      assert("record" in saved);
      const { counts } = activeAllowanceReservations([saved.record]);
      return { record: saved.record, counts: [counts.codex, counts["claude-code"]] };
    };
    const { record, counts } = await held();
    assertEquals([record.assignments[0].status, counts], ["failed", [0, 0]]);
    record.pendingQuestions[0].answer = { text: "Left", answeredAt: new Date().toISOString() };
    await saveRecord(record, director);
    await assess();
    // Each of these happens while the launch reads its balances, after every check of the claim.
    const changes: [Record<string, unknown>, boolean, string][] = [
      [{ state: "CLOSED" }, false, "Issue is not open"],
      [{ labels: ["Opus", "Sonnet"] }, false, ""],
      [{ labels: ["Opus", "Urgent"] }, false, "The issue changed after it was selected"],
      [{ body: "Another task" }, false, "The issue changed after it was selected"],
      [{}, true, "Existing work must be reconciled"],
    ];
    for (const [change, exists, reason] of changes) {
      let changed = false;
      const changing = {
        ...options,
        readiness: {
          ...ready,
          issue: async () => ({ ...(await ready.issue("", 0))!, ...(changed ? change : {}) }),
          existingWork: () => Promise.resolve(changed && exists),
        },
        director: {
          ...director,
          readAllowanceBalances: async () => {
            const saved = await readRun(runId, director);
            changed ||= "record" in saved && !!activeAssignment(saved.record, key);
            return balances;
          },
        },
      };
      await assertRejects(
        () => directorCommand([...command, "Fixture"], changing),
        Error,
        reason,
      );
      assertEquals([changed, await cli.calls(), (await held()).counts], [true, [], [0, 0]]);
      await assess();
    }
    await directorCommand([...command, "Fixture"], options);
    assertEquals((await cli.calls()).length, 1);
    const after = await held();
    assertEquals(activeAssignment(after.record, key)?.handoffs[0].outcome?.turnStatus, "finished");
  }));

Deno.test("Astra handoff stops when the reserved reviewer changes before launch", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, director);
    const worker = { tool: "codex" as const, model: "gpt-6.3-astra", effort: "high" };
    let passes = 0;
    await assertRejects(
      () =>
        prepareCodexHandoff(runId, { ...request, worker }, "Fixture", {
          director,
          readiness: ready,
          discover: discoverFixture,
          beforeLaunch: () => Promise.resolve(++passes === 1 ? "opus" : "another reviewer"),
        }),
      Error,
      "reviewer changed",
    );
    const saved = await readRun(runId, director);
    assert("record" in saved);
    assertEquals(saved.record.assignments[0].status, "failed");
  }));

for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"]) {
  Deno.test(`saved ${model} evidence remains intact when continuation is held`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const director = fx.options(SESSION_A);
      const run = await startRun(EPIC_SCOPE, director);
      const worker = { tool: "claude-code" as const, model, effort: "high", ultracode: false };
      await assertRejects(() => claimAssignment(run.runId, { ...request, worker }, director));
      const handoffId = crypto.randomUUID(), key = `${request.repository}#${request.number}`;
      await saveRecord(
        addHandoffIntent(run, { ...request, worker }, handoffId, new Date().toISOString()),
        director,
      );
      await recordOutcome(run.runId, key, handoffId, {
        reportedModel: model,
        sessionRef: "historical-session",
        observedEffort: "high",
        observedUltracode: "unknown",
        exitCode: 0,
      }, director);
      const before = await readRun(run.runId, director);
      await assertRejects(() => resumeClaude(run.runId, key, "Continue", { director }));
      assertEquals(await readRun(run.runId, director), before);
    }));
}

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

Deno.test("an agy Sonnet review reserves both agy Claude windows independently of Codex", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    let windows = [0.5, 0];
    const director = fx.options(SESSION_A, {
      allowanceMinimums: { "claude-code": 0.1, "agy-claude-gpt": 0.1 },
      readAllowanceBalances: () =>
        Promise.resolve({
          "claude-code": [0.5, 0.5],
          "agy-claude-gpt": windows,
          "agy-gemini": [0, 0],
          codex: [0],
        }),
    });
    const { runId } = await startRun(EPIC_SCOPE, director);
    const reviewer = "claude-sonnet-5-5-high";
    const model = "claude-haiku-5-5";
    const labels = ["Haiku"];
    const checks: string[] = [];
    let launches = 0;
    const launch = () =>
      dispatchClaude(
        runId,
        {
          ...request,
          worker: { ...request.worker, model, effort: "high" },
        },
        { ...turn, model, effort: "high" },
        {
          director,
          readiness: {
            ...ready,
            issue: async () => ({
              ...await ready.issue(request.repository, request.number),
              labels,
            }),
          },
          discover: discoverWithLabels(labels),
          fableChosen: false,
          beforeLaunch: () => Promise.resolve(reviewer),
          reviewerCapacity: (allowance) => {
            checks.push(allowance);
            return Promise.resolve("available");
          },
          launch: () => {
            launches++;
            return Promise.resolve({
              evidence: {
                reportedModel: model,
                observedEffort: "high",
                observedUltracode: "unknown",
                sessionRef: "worker",
                exitCode: 0,
              },
              turn: "finished",
            });
          },
        },
      );
    await assertRejects(launch);
    const denied = await readRun(runId, director);
    assert("record" in denied);
    assertEquals(denied.record.assignments, []);
    assertEquals(launches, 0);
    windows = [0.5, 0.5];
    await launch();
    assertEquals(launches, 1);
    assertEquals(checks, ["agy-claude-gpt", "agy-claude-gpt", "agy-claude-gpt"]);
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const [assignment] = saved.record.assignments;
    assertEquals(assignment.issueReviewer, reviewer);
    assertEquals(assignment.handoffs[0].allowanceReservation?.allowances, [
      "claude-code",
      "agy-claude-gpt",
    ]);
  }));

Deno.test("an Opus handoff reserves Gemini for its Neon review and rechecks that balance", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    let gemini = [0.9, 0.05], shown = "exhausted" as "exhausted" | "available";
    const director = fx.options(SESSION_A, {
      allowanceMinimums: { codex: 0.1, "claude-code": 0.1, "agy-gemini": 0.1 },
      readAllowanceBalances: () =>
        Promise.resolve({ "claude-code": [0.5, 0.5], codex: [0.5], "agy-gemini": gemini }),
    });
    const { runId } = await startRun(EPIC_SCOPE, director);
    const reviewer = "gemini-4-neon-high", checks: string[] = [];
    const reviewerCapacity = (allowance: string) => {
      checks.push(allowance);
      return Promise.resolve(shown);
    };
    const common = { director, readiness: ready, discover: discoverFixture, reviewerCapacity };
    const dispatch = () =>
      dispatchClaude(runId, request, turn, {
        ...common,
        fableChosen: false,
        beforeLaunch: () => Promise.resolve(reviewer),
        launch: () =>
          Promise.resolve({
            evidence: {
              reportedModel: "claude-opus-5-6",
              observedEffort: "xhigh",
              observedUltracode: "off",
              sessionRef: "worker",
              exitCode: 0,
            },
            turn: "finished",
          }),
      });
    // A Codex worker's own check says nothing about Gemini, so its reviewer is checked too.
    const codex = () =>
      prepareCodexHandoff(
        runId,
        { ...request, worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" } },
        "Fixture",
        { ...common, beforeLaunch: () => Promise.resolve(reviewer) },
      );
    for (const launch of [dispatch, codex]) {
      await assertRejects(launch, Error, "Review capacity is unavailable");
    }
    shown = "available";
    await assertRejects(dispatch, Error, "Insufficient agy-gemini capacity");
    const held = await readRun(runId, director);
    assert("record" in held);
    assertEquals(held.record.assignments, []);
    gemini = [0.9, 0.1];
    await dispatch();
    assertEquals(new Set(checks), new Set(["agy-gemini"]));
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const [assignment] = saved.record.assignments;
    assertEquals(assignment.issueReviewer, reviewer);
    const reservation = assignment.handoffs[0].allowanceReservation!;
    assertEquals(reservation.allowances, ["claude-code", "agy-gemini"]);
    assertEquals(reservation.minimums, { "claude-code": 0.1, "agy-gemini": 0.1 });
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
        const handoff = activeAssignment(saved.record, "WebJamApps/web-jam-tools#2355")
          ?.handoffs.at(-1);
        assert(handoff);
        assert(input.prompt.includes(`Director handoff: ${handoff.id}`));
        assert(input.prompt.includes(REPORT_WORK));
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

Deno.test("unreadable readiness refuses launch and a blocked worker records a notice", () =>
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
    assertEquals(saved.record.pendingQuestions, []);
    const notice = saved.record.assignments[0].handoffs[0].notices![0];
    assertEquals(notice.worker.sessionRef, "worker-1");
    assertEquals(notice.evidence.turnStatus, "blocked");
    assertEquals(saved.record.approvals, []);
    const { replanRun } = await import("../src/director/plan_run.ts");
    const plan = await replanRun(run.runId, discoverFixture, {
      places: 1,
      active: [],
      manual: [],
      contributors: {},
      choices: {},
      reviewerSlots: {},
    }, director);
    assertEquals(plan[0].status, "active");
    assert(plan[0].reason.includes("setup, checkout and draft"));
  }));

Deno.test("native Codex handoff records intent but does not claim a worker launched", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const worker = { tool: "codex" as const, model: "gpt-6.3-astra", effort: "xhigh" };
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
      { ...request, worker: { tool: "codex", model: "gpt-6.3-astra", effort: "xhigh" } },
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
      model: "gpt-6.3-astra",
      meta: {
        source: {
          subagent: { thread_spawn: { parent_thread_id: SESSION_A, agent_path: childPath } },
        },
      },
    });
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.3-astra", effort: "xhigh" },
      }) +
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
    const observed = await directorCommand(["monitor", run.runId], {
      director,
      recoveryInspect: () => Promise.resolve({ worker: "stopped", worktree: "none" }),
    }) as { checks: { turn: string; reason: string }[]; pendingQuestions: unknown[] };
    assertEquals(observed.checks[0].turn, handoff.handoffId);
    assertEquals(observed.checks[0].reason, "finished");
    assertEquals(observed.pendingQuestions, []);
    assertEquals(await readRun(run.runId, director), terminal);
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
      { ...request, worker: { tool: "codex", model: "gpt-6.3-astra", effort: "xhigh" } },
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
      model: "gpt-6.3-astra",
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
    assertEquals(saved.record.pendingQuestions, []);
    const attempt = saved.record.assignments[0];
    assertEquals(attempt.handoffs[0].notices![0].turn, `continuation:${attempt.continuation!.id}`);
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

Deno.test("shared Director dispatch exercises Claude Code worker separately against live weekly-only Codex review capacity", () =>
  withDirectorFixture(async (fx) => {
    const now = new Date("2026-12-20T18:11:00.000Z");
    const futureReset = Math.floor(Date.parse("2026-12-27T18:00:00.000Z") / 1000);
    const weeklyOk = () => ({
      ordinaryUsageAllowed: true,
      accountId: "acct-codex-1",
      rateLimits: {},
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: {
            usedPercent: 16,
            windowDurationMins: WEEKLY_WINDOW_MINUTES,
            resetsAt: futureReset,
          },
          secondary: null,
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      },
    });
    const blockedVariants = [
      // Denied
      { ...weeklyOk(), ordinaryUsageAllowed: false },
      // Exhausted
      {
        ...weeklyOk(),
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: {
              usedPercent: 100,
              windowDurationMins: WEEKLY_WINDOW_MINUTES,
              resetsAt: futureReset,
            },
            secondary: null,
          },
        },
      },
      // Missing secondary field
      {
        ...weeklyOk(),
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: {
              usedPercent: 16,
              windowDurationMins: WEEKLY_WINDOW_MINUTES,
              resetsAt: futureReset,
            },
          },
        },
      },
      // Changed account
      { ...weeklyOk(), accountId: "acct-other-2" },
      // Timeout / unavailable
      undefined,
    ];

    // Surface 1: Claude Code worker via shared `dispatch-claude` with Codex review capacity.
    await fx.session(SESSION_A, {
      meta: {
        ...HUMAN_META,
        account_scoped: true,
        creator_account_id: "acct-codex-1",
        model_provider: "openai",
      },
    });
    let claudeCodexResp: unknown = weeklyOk();
    const claudeDir = fx.options(SESSION_A, {
      now: () => now,
      readCodexAccount: () => Promise.resolve(claudeCodexResp),
    });
    const claudeRun = await startRun(EPIC_SCOPE, claudeDir);
    await fx.human(SESSION_A, "Claude Code is available right now.", now);
    const ccAvail = await challengeOperatorLimit(claudeRun.runId, "claude-code", claudeDir);
    await attestOperatorAvailability(
      claudeRun.runId,
      "claude-code",
      ccAvail.digest,
      true,
      claudeDir,
    );
    await fx.human(SESSION_A, "Antigravity Claude is out until Tuesday at 7 p.m. Eastern.", now);
    const agyOut = await challengeOperatorLimit(claudeRun.runId, "agy-claude-gpt", claudeDir);
    await attestOperatorLimit(claudeRun.runId, "agy-claude-gpt", agyOut.digest, true, claudeDir, {
      resetUntil: "Tuesday at 7 p.m. Eastern",
    });

    let claudeLaunches = 0;
    const claudeCmdOpts = {
      director: claudeDir,
      discover: discoverWithLabels(["Opus"]),
      readiness: ready,
      queueSource: { inspect: () => Promise.reject(new Error("no PR")) },
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: (id: string, opts: Parameters<typeof planningCapacities>[1]) =>
          planningCapacities(id, opts),
      },
      reviewRanks: () => Promise.resolve({ opus: 4, astra: 5 }),
      launch: () => {
        claudeLaunches++;
        return Promise.resolve({
          evidence: {
            reportedModel: "claude-opus-5-6",
            observedEffort: "xhigh",
            observedUltracode: "unknown" as const,
            sessionRef: "claude-session-1",
          },
          turn: "finished" as const,
        });
      },
    };
    const claudeChallenge = await directorCommand(
      ["challenge-plan", claudeRun.runId],
      claudeCmdOpts,
    ) as { digest: string };
    await directorCommand(["attest-plan", claudeRun.runId], {
      ...claudeCmdOpts,
      assessmentInput: {
        digest: claudeChallenge.digest,
        places: 2,
        minimums: { codex: 0.1 },
        choices: [{
          key: `${EPIC_SCOPE.repository.toLowerCase()}#2355`,
          worker: "claude-opus-5-6",
          tool: "claude-code",
          effort: "xhigh",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
    });
    // Every Codex failure arriving between assessment and dispatch stops launch and preserves the dated outage.
    for (const bad of blockedVariants) {
      claudeCodexResp = bad;
      await assertRejects(() =>
        directorCommand([
          "dispatch-claude",
          claudeRun.runId,
          EPIC_SCOPE.repository,
          "2355",
          fx.root,
          "claude-opus-5-6",
          "xhigh",
          "Implement with Codex review check.",
        ], claudeCmdOpts)
      );
      assertEquals(claudeLaunches, 0);
      assertEquals(
        (await inspectOperatorCapacity(claudeRun.runId, "agy-claude-gpt", claudeDir)).resetAt,
        "2026-12-23T00:00:00.000Z",
      );
    }
    // Restoring weekly-only Codex capacity lets Claude Code dispatch succeed.
    claudeCodexResp = weeklyOk();
    await directorCommand([
      "dispatch-claude",
      claudeRun.runId,
      EPIC_SCOPE.repository,
      "2355",
      fx.root,
      "claude-opus-5-6",
      "xhigh",
      "Implement with Codex review check.",
    ], claudeCmdOpts);
    assertEquals(claudeLaunches, 1);
  }));

Deno.test("shared Director dispatch exercises agy worker separately against live weekly-only Codex review capacity", () =>
  withDirectorFixture(async (fx) => {
    const now = new Date("2026-12-20T18:11:00.000Z");
    const futureReset = Math.floor(Date.parse("2026-12-27T18:00:00.000Z") / 1000);
    const weeklyOk = () => ({
      ordinaryUsageAllowed: true,
      accountId: "acct-codex-1",
      rateLimits: {},
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: {
            usedPercent: 16,
            windowDurationMins: WEEKLY_WINDOW_MINUTES,
            resetsAt: futureReset,
          },
          secondary: null,
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      },
    });
    const blockedVariants = [
      { ...weeklyOk(), ordinaryUsageAllowed: false },
      {
        ...weeklyOk(),
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: {
              usedPercent: 100,
              windowDurationMins: WEEKLY_WINDOW_MINUTES,
              resetsAt: futureReset,
            },
            secondary: null,
          },
        },
      },
      {
        ...weeklyOk(),
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: {
              usedPercent: 16,
              windowDurationMins: WEEKLY_WINDOW_MINUTES,
              resetsAt: futureReset,
            },
          },
        },
      },
      { ...weeklyOk(), accountId: "acct-other-2" },
      undefined,
    ];

    // Surface 2: agy/Antigravity worker via shared `dispatch-agy` with Codex review capacity.
    await fx.session(SESSION_B, {
      meta: {
        ...HUMAN_META,
        account_scoped: true,
        creator_account_id: "acct-codex-1",
        model_provider: "openai",
      },
    });
    let agyCodexResp: unknown = weeklyOk();
    const agyDir = fx.options(SESSION_B, {
      now: () => now,
      readCodexAccount: () => Promise.resolve(agyCodexResp),
    });
    const agyRun = await startRun(
      { ...EPIC_SCOPE, epic: 2353, goal: "Antigravity surface run" },
      agyDir,
    );
    await fx.human(SESSION_B, "Claude Code is out until Tuesday at 7 p.m. Eastern.", now);
    const ccOut = await challengeOperatorLimit(agyRun.runId, "claude-code", agyDir);
    await attestOperatorLimit(agyRun.runId, "claude-code", ccOut.digest, true, agyDir, {
      resetUntil: "Tuesday at 7 p.m. Eastern",
    });

    let agyLaunches = 0;
    const neonReady: ReadinessSource = {
      ...ready,
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Neon"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
    };
    const agyCmdOpts = {
      director: agyDir,
      discover: discoverWithLabels(["Neon"]),
      readiness: neonReady,
      queueSource: { inspect: () => Promise.reject(new Error("no PR")) },
      agyGeminiUsage: () => Promise.resolve({ status: "available" as const }),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: async (id: string, opts: Parameters<typeof planningCapacities>[1]) => ({
          ...await planningCapacities(id, opts),
          "agy-gemini": { status: "available" as const, remaining: [0.8, 0.8] },
        }),
      },
      reviewRanks: () => Promise.resolve({ neon: 2, astra: 5 }),
      launchAgy: () => {
        agyLaunches++;
        return Promise.resolve({
          evidence: {
            reportedModel: "gemini-4-neon-high",
            observedEffort: "high",
            observedUltracode: "unknown" as const,
            sessionRef: "agy-conv-1",
          },
          turn: "finished" as const,
        });
      },
    };
    const agyChallenge = await directorCommand(
      ["challenge-plan", agyRun.runId],
      agyCmdOpts,
    ) as { digest: string };
    await directorCommand(["attest-plan", agyRun.runId], {
      ...agyCmdOpts,
      assessmentInput: {
        digest: agyChallenge.digest,
        places: 2,
        minimums: { codex: 0.1, "agy-gemini": 0.2 },
        choices: [{
          key: `${EPIC_SCOPE.repository.toLowerCase()}#2355`,
          worker: "gemini-4-neon-high",
          tool: "agy",
          effort: "high",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
    });
    for (const bad of blockedVariants) {
      agyCodexResp = bad;
      await assertRejects(() =>
        directorCommand([
          "dispatch-agy",
          agyRun.runId,
          EPIC_SCOPE.repository,
          "2355",
          fx.root,
          "gemini-4-neon-high",
          "high",
        ], agyCmdOpts)
      );
      assertEquals(agyLaunches, 0);
      assertEquals(
        (await inspectOperatorCapacity(agyRun.runId, "claude-code", agyDir)).resetAt,
        "2026-12-23T00:00:00.000Z",
      );
    }
    agyCodexResp = weeklyOk();
    await directorCommand([
      "dispatch-agy",
      agyRun.runId,
      EPIC_SCOPE.repository,
      "2355",
      fx.root,
      "gemini-4-neon-high",
      "high",
    ], agyCmdOpts);
    assertEquals(agyLaunches, 1);
  }));

Deno.test("shared Director commands exercise Claude Code and agy workers separately up to 3 places while standalone workflows stay capped at 2", () =>
  withDirectorFixture(async (fx) => {
    // Verify non-Director standalone concurrency cap remains 2 while Director limit is 3.
    assertEquals(MAX_RUNNING_SUBAGENTS, 2);
    assertEquals(DIRECTOR_TERMINAL_LIMIT, 3);

    const term = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/default:303:%1",
      tmuxSocket: "/tmp/tmux-1000/default",
      tmuxServerPid: 303,
      tmuxPane: "%1",
      tty: "/dev/pts/1",
    };

    // 1) Claude Code worker through shared Director commands with 2 live jobs already in terminal
    //    (from a sibling run sharing the terminal -> 3rd place succeeds, continuation at 3/3 refused, succeeds once one finishes).
    await fx.session(SESSION_A);
    const allowanceEvidence = {
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9], "agy-gemini": [0.9], "claude-code": [0.9] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1, "claude-code": 0.1 },
    };
    const dirA = fx.options(SESSION_A, {
      ...allowanceEvidence,
      readTerminalOrigin: () => Promise.resolve(term),
    });
    const runA = await startRun(EPIC_SCOPE, dirA);
    // Sibling run in the same terminal occupies 2 places.
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "work on urgent issues");
    const dirSibling = fx.options(SESSION_B, {
      ...allowanceEvidence,
      readTerminalOrigin: () => Promise.resolve(term),
    });
    const siblingRun = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-back",
      goal: "Sibling terminal jobs",
    }, dirSibling);
    const live1 = await claimAssignment(siblingRun.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 501,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, dirSibling);
    await claimAssignment(siblingRun.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 502,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6-luna", effort: "high" },
    }, dirSibling);

    const claudeReadiness: ReadinessSource = {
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
    const key2355 = `${EPIC_SCOPE.repository.toLowerCase()}#2355`;
    let claudeLaunches = 0;
    const claudeCmdOpts = {
      director: dirA,
      discover: discoverWithLabels(["Opus"]),
      readiness: claudeReadiness,
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.9, 0.9] },
            "claude-code": { status: "available" as const, remaining: [] },
            "agy-gemini": { status: "unknown" as const, remaining: [] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
      toolCapacity: () => Promise.resolve("available" as const),
      reviewRanks: () => Promise.resolve({ opus: 4, astra: 5 }),
      queueSource: { inspect: () => Promise.reject(new Error("no PRs")) },
      launch: () => {
        claudeLaunches++;
        return Promise.resolve({
          evidence: {
            reportedModel: "claude-opus-5-6",
            observedEffort: "high",
            observedUltracode: "off" as const,
            sessionRef: "claude-sess-3rd",
            exitCode: 0,
          },
          turn: "finished" as const,
        });
      },
    };
    const chA = await directorCommand(["challenge-plan", runA.runId], claudeCmdOpts) as {
      digest: string;
    };
    await directorCommand(["attest-plan", runA.runId], {
      ...claudeCmdOpts,
      assessmentInput: {
        digest: chA.digest,
        places: 3,
        minimums: { codex: 0.1 },
        choices: [{
          key: key2355,
          worker: "claude-opus-5-6",
          tool: "claude-code",
          effort: "high",
          reviewer: "Astra",
          minutes: 30,
          uncertain: false,
          fitsCapacity: true,
        }],
      },
    });
    await directorCommand([
      "dispatch-claude",
      runA.runId,
      EPIC_SCOPE.repository,
      "2355",
      fx.root,
      "claude-opus-5-6",
      "high",
      "Implement with Claude in 3rd place",
      "off",
    ], claudeCmdOpts);
    assertEquals(claudeLaunches, 1);

    // Record worktree for the finished Claude worker.
    const savedA = await readRun(runA.runId, dirA);
    if (!("record" in savedA)) throw new Error("missing runA");
    const claudeAssign = activeAssignment(savedA.record, key2355)!;
    assertEquals(claudeAssign.handoffs[0].terminalOrigin?.id, term.id);
    await recordAssignmentProgress(runA.runId, claudeAssign.key, claudeAssign.handoffs[0].id, {
      worktree: fx.root,
      worktreeDigest: "a".repeat(64),
    }, dirA);

    // Now occupy the 3rd place in the sibling run (finished Claude released its place!) -> 3/3 full -> continuation refuses!
    const live3 = await claimAssignment(siblingRun.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 503,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
    }, dirSibling);
    await assertRejects(
      () =>
        directorCommand(["resume-claude", runA.runId, claudeAssign.key, "Continue"], {
          ...claudeCmdOpts,
          verifyAgyWorktree: () => Promise.resolve(true),
          verifySession: () => Promise.resolve(true),
          isIdle: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve("a".repeat(64)),
        }),
      Error,
      "No workstream place",
    );

    // Finish live1 -> frees a place -> Claude continuation immediately succeeds!
    await recordOutcome(siblingRun.runId, live1.key, live1.handoffId, {
      reportedModel: "gpt-6.1-terra",
      observedEffort: "high",
      sessionRef: "worker-501",
      turnStatus: "finished",
    }, dirSibling);
    await directorCommand(["resume-claude", runA.runId, claudeAssign.key, "Continue"], {
      ...claudeCmdOpts,
      verifyAgyWorktree: () => Promise.resolve(true),
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
    });
    assertEquals(claudeLaunches, 2);

    // Release live3, then exercise agy/Antigravity worker separately in a second terminal!
    await recordOutcome(
      siblingRun.runId,
      live3.key,
      live3.handoffId,
      { notStarted: true },
      dirSibling,
    );

    const term2 = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/default:303:%2",
      tmuxSocket: "/tmp/tmux-1000/default",
      tmuxServerPid: 303,
      tmuxPane: "%2",
      tty: "/dev/pts/2",
    };
    const SESSION_D = "0d0d0d0d-4444-4ddd-8ddd-0d0d0d0d0d0d";
    await fx.session(SESSION_D);
    await fx.invocation(SESSION_D, "urgent issues web-jam-tools");
    const dirB = fx.options(SESSION_D, { readTerminalOrigin: () => Promise.resolve(term2) });
    const runB = await startRun({
      kind: "urgent",
      repository: EPIC_SCOPE.repository,
      goal: "Urgent Neon",
    }, dirB);
    // Occupy 2 places in term2 via external standalone helpers -> 3rd place for agy succeeds!
    const dirBWithHelpers = fx.options(SESSION_D, {
      ...allowanceEvidence,
      readTerminalOrigin: () => Promise.resolve(term2),
      readExternalJobs: () =>
        Promise.resolve([
          { id: "standalone-1", tool: "helper" as const, terminalOrigin: term2 },
          { id: "standalone-2", tool: "helper" as const, terminalOrigin: term2 },
        ]),
    });

    const agyReadiness: ReadinessSource = {
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Neon"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    };
    const key2360 = `${EPIC_SCOPE.repository.toLowerCase()}#2360`;
    const discover2360 = () =>
      Promise.resolve({
        selected: [{
          ref: { repo: EPIC_SCOPE.repository, number: 2360 },
          title: "Neon task",
          body: "",
          state: "open" as const,
          epic: false,
          priority: "Urgent" as const,
          labels: ["Neon"],
        }],
        issues: [{
          ref: { repo: EPIC_SCOPE.repository, number: 2360 },
          title: "Neon task",
          body: "",
          state: "open" as const,
          epic: false,
          priority: "Urgent" as const,
          labels: ["Neon"],
        }],
        children: [],
        dependencies: [],
        dependencyClear: [{
          ref: { repo: EPIC_SCOPE.repository, number: 2360 },
          title: "Neon task",
          body: "",
          state: "open" as const,
          epic: false,
          priority: "Urgent" as const,
          labels: ["Neon"],
        }],
        cycles: [],
        unverified: [],
        selectedComplete: true,
      });
    let agyLaunches = 0;
    const agyCmdOpts = {
      director: dirBWithHelpers,
      discover: discover2360,
      readiness: agyReadiness,
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.9, 0.9] },
            "claude-code": { status: "unknown" as const, remaining: [] },
            "agy-gemini": { status: "available" as const, remaining: [0.9, 0.9] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
      toolCapacity: () => Promise.resolve("available" as const),
      reviewRanks: () => Promise.resolve({ neon: 3, astra: 5 }),
      queueSource: { inspect: () => Promise.reject(new Error("no PRs")) },
      verifyAgyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("b".repeat(64)),
      launchAgy: () => {
        agyLaunches++;
        return Promise.resolve({
          evidence: {
            reportedModel: "gemini-4-neon-high",
            sessionRef: "agy-conv-3rd",
            exitCode: 0,
          },
          turn: "finished" as const,
          worktree: fx.root,
        });
      },
    };
    const chB = await directorCommand(["challenge-plan", runB.runId], agyCmdOpts) as {
      digest: string;
    };
    await directorCommand(["attest-plan", runB.runId], {
      ...agyCmdOpts,
      assessmentInput: {
        digest: chB.digest,
        places: 3,
        minimums: { codex: 0.1, "agy-gemini": 0.1 },
        choices: [{
          key: key2360,
          worker: "gemini-4-neon-high",
          tool: "agy",
          effort: "high",
          reviewer: "Astra",
          minutes: 30,
          uncertain: false,
          fitsCapacity: true,
        }],
      },
    });
    await directorCommand([
      "dispatch-agy",
      runB.runId,
      EPIC_SCOPE.repository,
      "2360",
      fx.root,
      "gemini-4-neon-high",
      "high",
    ], agyCmdOpts);
    assertEquals(agyLaunches, 1);
  }));

Deno.test("fix-pr repair dispatch observes Codex arrival and verifies Claude and agy repair checkouts before target delivery", () =>
  withDirectorFixture(async (fx) => {
    const git = async (cwd: string, args: string[]) => {
      const result = await new Deno.Command("git", {
        args,
        cwd,
        env: {
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      if (!result.success) {
        throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(result.stderr)}`);
      }
      return new TextDecoder().decode(result.stdout).trim();
    };
    const repo = "WebJamApps/web-jam-tools";
    const repairDir = join(fx.root, "fix-pr-77");
    await Deno.mkdir(repairDir, { recursive: true });
    await git(repairDir, ["init", "--initial-branch=fix-pr/77"]);
    await Deno.writeTextFile(join(repairDir, "file.txt"), "initial\n");
    await git(repairDir, ["add", "file.txt"]);
    await git(repairDir, ["commit", "-m", "initial"]);
    await git(repairDir, ["remote", "add", "origin", `git@github.com:${repo}.git`]);
    const head = await git(repairDir, ["rev-parse", "HEAD"]);
    const base = "b".repeat(40);
    const digest = await worktreeFingerprint(repairDir);

    assertEquals(await verifyRepairWorktree(repairDir, repo, repairDir), true);
    assertEquals(await verifyRepairWorktree(repairDir, "WebJamApps/other", repairDir), false);
    await git(repairDir, ["checkout", "-b", "main"]);
    assertEquals(await verifyRepairWorktree(repairDir, repo, repairDir), false);
    await git(repairDir, ["checkout", "fix-pr/77"]);

    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const director = {
      ...fx.options(SESSION_A),
      readRoster: () => Promise.resolve(["GPT-6.3 Astra", "GPT-6.1 Terra"]),
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9], "claude-code": [0.9], "agy-gemini": [0.9] }),
      allowanceMinimums: { codex: 0.1, "claude-code": 0.1, "agy-gemini": 0.1 },
    };
    const run = await startRun({ kind: "prs", repository: repo, goal: "PR repairs" }, director);
    const pr = {
      repository: repo,
      number: 77,
      title: "Repair target",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    await refreshPullRequestRun(run.runId, {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(base),
    }, director);

    // 1. Codex PR repair arrival observed through observeCodexHandoff using prAction.promptDigest.
    const codexHandoffId = crypto.randomUUID();
    const promptDigest = await invocationDigest("fix-pr prompt");
    const codexClaim = await claimPullRequestAction(
      run.runId,
      {
        repository: repo,
        number: 77,
        targetKind: "pr",
        skill: "fix-pr",
        worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
        pullRequest: { number: 77 },
        prAction: {
          head,
          baseBranch: "dev",
          baseTip: base,
          promptDigest,
          worktree: repairDir,
          worktreeDigest: digest,
          action: "repair-base",
          reviewer: "Astra",
        },
      },
      codexHandoffId,
      director,
    );
    const taskName = await nativeTaskName(
      codexHandoffId,
      repo,
      77,
      "fix-pr",
      "gpt-6.1-terra",
      "high",
      promptDigest,
    );
    const childPath = `/root/${taskName}`;
    await fx.session(SESSION_B, {
      model: "gpt-6.1-terra",
      meta: {
        source: {
          subagent: { thread_spawn: { parent_thread_id: SESSION_A, agent_path: childPath } },
        },
      },
    });
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.1-terra", effort: "high" },
      }) +
        "\n",
      { append: true },
    );
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      [
        {
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "spawn_agent",
            call_id: "call-pr-77",
            arguments: JSON.stringify({ task_name: taskName, message: "[opaque]" }),
          },
        },
        {
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-pr-77",
            output: JSON.stringify({ task_name: childPath }),
          },
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
      { append: true },
    );
    await observeCodexHandoff(run.runId, codexClaim.key, codexHandoffId, SESSION_B, director);
    const afterCodex = await readRun(run.runId, director);
    assert("record" in afterCodex);
    assertEquals(activeAssignment(afterCodex.record, codexClaim.key)?.worker.sessionRef, SESSION_B);

    // 2. Claude Code & agy PR repair target delivery through resumeClaude / resumeAgy on a non-/tmp/agy-worktrees repair checkout.
    const openPrs = [pr];
    for (const surface of ["claude-code", "agy"] as const) {
      const prNum = surface === "claude-code" ? 78 : 79;
      const surfaceDir = join(fx.root, `fix-pr-${prNum}`);
      await Deno.mkdir(surfaceDir, { recursive: true });
      await git(surfaceDir, ["init", `--initial-branch=fix-pr/${prNum}`]);
      await Deno.writeTextFile(join(surfaceDir, "file.txt"), "clean\n");
      await git(surfaceDir, ["add", "file.txt"]);
      await git(surfaceDir, ["commit", "-m", "clean"]);
      await git(surfaceDir, ["remote", "add", "origin", `git@github.com:${repo}.git`]);
      const surfaceHead = await git(surfaceDir, ["rev-parse", "HEAD"]);
      const surfaceDigest = await worktreeFingerprint(surfaceDir);
      const surfacePr = { ...pr, number: prNum, head: surfaceHead };
      openPrs.push(surfacePr);
      await refreshPullRequestRun(run.runId, {
        open: () => Promise.resolve([...openPrs]),
        read: (_r, n) => Promise.resolve(openPrs.find((item) => item.number === n) ?? pr),
        baseTip: () => Promise.resolve(base),
      }, director);
      const hid = crypto.randomUUID();
      const worker = surface === "claude-code"
        ? {
          tool: "claude-code" as const,
          model: "claude-opus-5-6",
          effort: "high",
          ultracode: false,
        }
        : { tool: "agy" as const, model: "gemini-4-hydrogen-high", effort: "high" };
      const claim = await claimPullRequestAction(
        run.runId,
        {
          repository: repo,
          number: prNum,
          targetKind: "pr",
          skill: "fix-pr",
          worker,
          pullRequest: { number: prNum },
          prAction: {
            head: surfaceHead,
            baseBranch: "dev",
            baseTip: base,
            promptDigest,
            worktree: surfaceDir,
            worktreeDigest: surfaceDigest,
            action: "repair-base",
            reviewer: "Astra",
          },
        },
        hid,
        director,
      );
      await recordOutcome(run.runId, claim.key, hid, {
        reportedModel: worker.model,
        sessionRef: `${surface}-session-${prNum}`,
        observedEffort: "high",
        turnStatus: "finished",
      }, director);

      // An unauthorized pre-verification edit changes the worktree fingerprint and must refuse delivery.
      await Deno.writeTextFile(join(surfaceDir, "file.txt"), "unverified edit\n");
      let delivered = 0;
      if (surface === "claude-code") {
        await assertRejects(
          () =>
            resumeClaude(run.runId, claim.key, "Verified target", {
              director,
              capacity: () => Promise.resolve("available"),
              isIdle: () => Promise.resolve(true),
              verifySession: () => Promise.resolve(true),
              launch: () => {
                delivered++;
                throw new Error("must not launch with unverified edits");
              },
            }),
          Error,
          "verified repair target is required",
        );
      } else {
        await assertRejects(
          () =>
            resumeAgy(run.runId, claim.key, "Verified target", {
              director,
              capacity: () => Promise.resolve("available"),
              isIdle: () => Promise.resolve(true),
              verifySession: () => Promise.resolve(true),
              launch: () => {
                delivered++;
                throw new Error("must not launch with unverified edits");
              },
            }),
          Error,
          "verified repair target is required",
        );
      }
      assertEquals(delivered, 0);

      // A clean checkout still cannot authorize a caller-supplied target.
      await Deno.writeTextFile(join(surfaceDir, "file.txt"), "clean\n");
      if (surface === "claude-code") {
        await assertRejects(
          () =>
            resumeClaude(run.runId, claim.key, "Verified target", {
              director,
              capacity: () => Promise.resolve("available"),
              isIdle: () => Promise.resolve(true),
              verifySession: () => Promise.resolve(true),
              launch: (input) => {
                delivered++;
                assertEquals(input.sessionRef, `${surface}-session-${prNum}`);
                assertEquals(input.cwd, surfaceDir);
                return Promise.resolve({
                  evidence: {
                    reportedModel: worker.model,
                    sessionRef: `${surface}-session-${prNum}`,
                    observedEffort: "high",
                    observedUltracode: "unknown" as const,
                  },
                  turn: "finished" as const,
                });
              },
            }),
          Error,
          "verified repair target is required",
        );
      } else {
        await assertRejects(
          () =>
            resumeAgy(run.runId, claim.key, "Verified target", {
              director,
              capacity: () => Promise.resolve("available"),
              isIdle: () => Promise.resolve(true),
              verifySession: () => Promise.resolve(true),
              launch: (input) => {
                delivered++;
                assertEquals(input.session, `${surface}-session-${prNum}`);
                assertEquals(input.cwd, surfaceDir);
                return Promise.resolve({
                  evidence: {
                    reportedModel: worker.model,
                    sessionRef: `${surface}-session-${prNum}`,
                    observedEffort: "high",
                    observedUltracode: "unknown" as const,
                  },
                  worktree: surfaceDir,
                  turn: "finished" as const,
                });
              },
            }),
          Error,
          "verified repair target is required",
        );
      }
      assertEquals(delivered, 0);
    }
  }));
