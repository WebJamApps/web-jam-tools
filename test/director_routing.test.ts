import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  type IssueMetadata,
  launchOpusFallback,
  type PickupSource,
  prepareOpusFallback,
  reconcileOpusFallback,
} from "../src/director/routing.ts";
import { liveRecoveryPlan } from "../src/director/recovery_plan.ts";
import { currentRoutingCapacity, routingCapacity } from "../src/director/routing_capacity.ts";
import type { OpusCapacityEvidence } from "../src/director/quota.ts";
import type { DiscoveryScope } from "../src/director/discovery_seam.ts";
import { activeAssignment, type RunRecord, takeOver } from "../src/director/record.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import type { ExternalLocalJob } from "../src/director/terminal_capacity.ts";
import {
  claimAssignment,
  claimRoutingLaunch,
  finishAssignment,
  recordOutcome,
  recordRoutingIntent,
  recordRoutingReadback,
  startRun,
} from "../src/director/run.ts";
import { reconcileHeldAssignment, resumeAndReconcile } from "../src/director/recovery.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { directorCommand } from "../scripts/director.ts";
import {
  attestPlan,
  challengePlan,
  readAssessedPlan,
  refreshRoutedPlan,
} from "../src/director/plan_assessment.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { fakeAgyWrapper } from "./support/director_fake_agy.ts";
import {
  ASTRA_AUTHOR,
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const repo = "WebJamApps/web-jam-tools";
const original: IssueMetadata = {
  number: 2355,
  repository: repo,
  state: "OPEN",
  title: "Task",
  body: "Spec",
  author: "author",
  labels: ["Opus", "Urgent"],
  assignees: ["josh"],
};
const evidence: OpusCapacityEvidence = {
  opus: "exhausted",
  neon: "available",
  codex: "available",
  reviewer: { model: "Astra", capacity: "available", eligible: true },
  contributors: [],
  allowedModels: ["Opus", "Neon", "Terra"],
};
const report = (value: OpusCapacityEvidence = evidence) => ({
  evidence: value,
  sourceRef: "fixture-report",
  observedAt: new Date(Date.now() - 1_000).toISOString(),
  validUntil: new Date(Date.now() + 60_000).toISOString(),
});
const readiness = {
  issue: () =>
    Promise.resolve({
      state: "OPEN",
      labels: ["Opus", "Urgent"],
      body: "",
      totalBlockedBy: 0,
      openBlockedBy: 0,
    }),
  blockers: () => Promise.resolve([]),
  existingWork: () => Promise.resolve(false),
  modelLabels: loadModelLabels,
};

Deno.test("standing fallback carries forward only the exact verified label transition", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A, {
        readAllowanceBalances: () =>
          Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.9, 0.9] }),
      }),
      run = await startRun(EPIC_SCOPE, director);
    let issue = structuredClone(original), changed = false;
    const discover = async (scope: DiscoveryScope) => {
      const snapshot = await discoverWithLabels(issue.labels)(scope);
      if (!changed) return snapshot;
      return {
        ...snapshot,
        issues: snapshot.issues.map((item) =>
          item.ref.number === 2355 ? { ...item, title: "changed" } : item
        ),
      };
    };
    const source = {
      inspect: () => Promise.resolve("clean" as const),
      nativeWorkers: () => Promise.resolve([]),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: [0.9, 0.9] },
          "claude-code": { status: "exhausted" as const, remaining: [0, 0.5] },
          "agy-gemini": { status: "available" as const, remaining: [0.9, 0.9] },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
    };
    const pickup: PickupSource = {
      capacity: () => Promise.resolve(report()),
      readIssue: () => Promise.resolve(structuredClone(issue)),
      editLabels: (_repo, _number, remove, add) => {
        issue = { ...issue, labels: [...issue.labels.filter((label) => label !== remove), add] };
        return Promise.resolve();
      },
    };
    const challenge = await challengePlan(run.runId, discover, director, source);
    await attestPlan(
      run.runId,
      {
        digest: challenge.digest,
        places: 2,
        minimums: { codex: 0.1, "agy-gemini": 0.1 },
        choices: [{
          key: `${repo.toLowerCase()}#2355`,
          worker: "gemini-4-neon-high",
          tool: "agy",
          effort: "high",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
      discover,
      director,
      source,
    );
    let launches = 0;
    const options = {
      director,
      pickup,
      discover,
      planSource: source,
      readiness: {
        ...readiness,
        issue: () =>
          Promise.resolve({
            state: "OPEN",
            labels: issue.labels,
            body: issue.body,
            totalBlockedBy: 0,
            openBlockedBy: 0,
          }),
      },
      queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
      toolCapacity: (name: string) =>
        Promise.resolve(
          name === "claude-code" ? "exhausted" as const : "available" as const,
        ),
      reviewRanks: () => Promise.resolve({ neon: 1, astra: 2 }),
      launchAgy: () => {
        launches++;
        return Promise.resolve({ evidence: {}, turn: "unknown" as const });
      },
    };
    const prepared = await directorCommand([
      "prepare-opus-fallback",
      run.runId,
      repo,
      "2355",
      "/tmp",
    ], options) as { routeId: string };
    await assertRejects(
      () => readAssessedPlan(run.runId, discover, director, source),
      Error,
      "changed",
    );
    changed = true;
    await assertRejects(
      () => refreshRoutedPlan(run.runId, prepared.routeId, pickup, discover, director, source),
      Error,
      "beyond",
    );
    changed = false;
    issue.title = "different";
    await assertRejects(
      () => refreshRoutedPlan(run.runId, prepared.routeId, pickup, discover, director, source),
      Error,
      "corrected issue changed",
    );
    issue.title = original.title;
    await directorCommand(["launch-opus-fallback", run.runId, prepared.routeId, "/tmp"], options);
    assertEquals(launches, 1);
    const plan = await readAssessedPlan(run.runId, discover, director, source);
    assertEquals(plan.choices[`${repo.toLowerCase()}#2355`][0].worker, "gemini-4-neon-high");
  }));

Deno.test("quota pickup records intent and verifies the whole label readback", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    let issue = structuredClone(original);
    const pickup: PickupSource = {
      capacity: () => Promise.resolve(report()),
      readIssue: () => Promise.resolve(structuredClone(issue)),
      editLabels: (_repo, _number, remove, add) => {
        issue = { ...issue, labels: [...issue.labels.filter((label) => label !== remove), add] };
        return Promise.resolve();
      },
    };
    const result = await prepareOpusFallback(run.runId, repo, 2355, {
      readiness,
      discover: discoverWithLabels(["Opus", "Urgent"]),
      beforeLaunch: () => Promise.resolve(),
      pickup,
      director,
    });
    assertEquals(result.model, "Neon");
    assertEquals(issue.labels.sort(), ["Neon", "Urgent"]);
    assertEquals(issue.assignees, ["josh"]);
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.routingIntents?.[0].status, "verified");
    assertEquals(activeAssignment(saved.record, result.key)?.worker.model, "gemini-4-neon-high");
  }));

Deno.test("unknown capacity or changed metadata never launches or silently retries", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    let edits = 0;
    let issue = structuredClone(original);
    const pickup: PickupSource = {
      capacity: () => Promise.resolve(report({ ...evidence, neon: "unknown" })),
      readIssue: () => Promise.resolve(structuredClone(issue)),
      editLabels: () => {
        edits++;
        return Promise.resolve();
      },
    };
    await assertRejects(() =>
      prepareOpusFallback(run.runId, repo, 2355, {
        readiness,
        discover: discoverWithLabels(["Opus", "Urgent"]),
        beforeLaunch: () => Promise.resolve(),
        pickup,
        director,
      })
    );
    assertEquals(edits, 0);
    pickup.capacity = () =>
      Promise.resolve({ ...report(), validUntil: new Date(Date.now() - 1).toISOString() });
    await assertRejects(() =>
      prepareOpusFallback(run.runId, repo, 2355, {
        readiness,
        discover: discoverWithLabels(["Opus", "Urgent"]),
        beforeLaunch: () => Promise.resolve(),
        pickup,
        director,
      })
    );
    assertEquals(edits, 0);
    pickup.capacity = () => Promise.resolve(report());
    pickup.editLabels = () => {
      edits++;
      issue = { ...issue, labels: ["Neon"], assignees: [] };
      return Promise.resolve();
    };
    await assertRejects(() =>
      prepareOpusFallback(run.runId, repo, 2355, {
        readiness,
        discover: discoverWithLabels(["Opus", "Urgent"]),
        beforeLaunch: () => Promise.resolve(),
        pickup,
        director,
      })
    );
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.routingIntents?.[0].status, "intended");
    assertEquals(activeAssignment(saved.record, `${repo}#2355`)?.status, "intended");
    await assertRejects(() =>
      prepareOpusFallback(run.runId, repo, 2355, {
        readiness,
        discover: discoverWithLabels(["Opus", "Urgent"]),
        beforeLaunch: () => Promise.resolve(),
        pickup,
        director,
      })
    );
    assertEquals(edits, 1);
  }));

Deno.test("a verified Neon pickup reaches one simulated setup and launch without a second claim", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    let issue = structuredClone(original);
    const pickup: PickupSource = {
      capacity: () => Promise.resolve(report()),
      readIssue: () => Promise.resolve(structuredClone(issue)),
      editLabels: (_repo, _number, remove, add) => {
        issue = { ...issue, labels: [...issue.labels.filter((label) => label !== remove), add] };
        return Promise.resolve();
      },
    };
    const dynamicReadiness = {
      ...readiness,
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: [...issue.labels],
          body: issue.body,
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
    };
    const discover = async (scope: DiscoveryScope) => await discoverWithLabels(issue.labels)(scope);
    const prepared = await prepareOpusFallback(run.runId, repo, 2355, {
      readiness: dynamicReadiness,
      discover,
      beforeLaunch: () => Promise.resolve(),
      pickup,
      director,
    });
    const fake = await fakeAgyWrapper();
    try {
      let launches = 0;
      const options = {
        readiness: dynamicReadiness,
        discover,
        beforeLaunch: () => Promise.resolve(),
        pickup,
        director,
        verifyWorktree: () => Promise.resolve(true),
        launchAgy: (name: string, number: number, model: string) => {
          launches++;
          return fake.launch(name, number, model);
        },
      };
      const balances = { codex: [0.9, 0.9], "agy-gemini": [0.8, 0.8] };
      for (const allowance of ["agy-gemini", "codex"]) {
        await assertRejects(
          () =>
            launchOpusFallback(run.runId, prepared.routeId, {
              ...options,
              director: {
                ...director,
                readAllowanceBalances: () => Promise.resolve({ ...balances, [allowance]: [] }),
              },
            }),
          Error,
          `Missing current ${allowance}`,
        );
        assertEquals(launches, 0);
      }
      options.director.readAllowanceBalances = () => Promise.resolve(balances);
      // The report ends while the claim is judged, or while it is saved. It can be launched again.
      for (const saving of [false, true]) {
        let late = 0, judged = false;
        const expiring = {
          ...director,
          now: () => new Date(Date.now() + late),
          readAllowanceBalances: () => {
            judged = true;
            if (!saving) late = 61_000;
            return Promise.resolve(balances);
          },
          beforeRename: () => {
            if (judged) late = 61_000;
            return Promise.resolve();
          },
        };
        await assertRejects(
          () => launchOpusFallback(run.runId, prepared.routeId, { ...options, director: expiring }),
          Error,
          "expired before it started",
        );
        assertEquals(launches, 0);
      }
      await launchOpusFallback(run.runId, prepared.routeId, options);
      await assertRejects(() => launchOpusFallback(run.runId, prepared.routeId, options));
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(saved.record.assignments.length, 1);
      assertEquals(
        activeAssignment(saved.record, prepared.key)?.worker.sessionRef,
        "fixture-session",
      );
      assertEquals(launches, 1);
    } finally {
      await fake.cleanup();
    }
  }));

Deno.test("an interrupted label readback is reconciled without a second edit", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    let issue = structuredClone(original), edits = 0, failNextRead = false;
    const pickup: PickupSource = {
      capacity: () => Promise.resolve(report()),
      readIssue: () => {
        if (failNextRead) {
          failNextRead = false;
          return Promise.reject(new Error("unreadable"));
        }
        return Promise.resolve(structuredClone(issue));
      },
      editLabels: (_repo, _number, remove, add) => {
        edits++;
        issue = { ...issue, labels: [...issue.labels.filter((label) => label !== remove), add] };
        failNextRead = true;
        return Promise.resolve();
      },
    };
    const dynamicReadiness = {
      ...readiness,
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: [...issue.labels],
          body: issue.body,
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
    };
    const discover = async (scope: DiscoveryScope) => await discoverWithLabels(issue.labels)(scope);
    await assertRejects(() =>
      prepareOpusFallback(run.runId, repo, 2355, {
        readiness: dynamicReadiness,
        discover,
        beforeLaunch: () => Promise.resolve(),
        pickup,
        director,
      })
    );
    const before = await readRun(run.runId, director);
    assert("record" in before);
    const routeId = before.record.routingIntents![0].id;
    const intent = before.record.routingIntents![0];
    // Before readback the original Opus label can still be present. Both
    // allowances are available, but recovery still needs a positive estimate.
    const worker = activeAssignment(before.record, intent.assignment)!.worker;
    const queue = { items: [], uncertain: 0 };
    for (const fitsCapacity of [false, true]) {
      const recover = liveRecoveryPlan(
        run.runId,
        discoverWithLabels(original.labels),
        () =>
          Promise.resolve({
            places: 1,
            active: [],
            manual: [],
            contributors: {},
            reviewerSlots: { Astra: 1 },
            choices: {
              [intent.assignment.toLowerCase()]: [{
                worker: worker.model,
                tool: worker.tool,
                effort: "high",
                reviewer: intent.reviewer,
                allowance: "agy-gemini" as const,
                eligible: true,
                reviewerEligible: true,
                workerAvailable: true,
                reviewerAvailable: true,
                minutes: 10,
                uncertain: false,
                fitsCapacity,
              }],
            },
          }),
        queue,
        () => Promise.resolve("available"),
        director,
      );
      const record = { ...before.record, reviewQueue: queue };
      assertEquals(await recover(record, intent.assignment), fitsCapacity);
    }
    await fx.invocation(SESSION_A, `resume ${run.runId}`);
    const sources = {
      discover,
      plan: () =>
        Promise.resolve({
          places: 1,
          active: [],
          manual: [],
          choices: {},
          contributors: {},
          reviewerSlots: {},
        }),
      queue: { inspect: () => Promise.reject(new Error("unexpected")) },
      inspect: () => Promise.resolve({ worker: "stopped" as const, worktree: "none" as const }),
    };
    await resumeAndReconcile(run.runId, sources, director);
    await assertRejects(
      () =>
        reconcileOpusFallback(run.runId, routeId, {
          readiness: dynamicReadiness,
          discover,
          pickup,
          director,
        }),
      Error,
      "held",
    );
    await reconcileHeldAssignment(run.runId, intent.assignment, {
      inspect: sources.inspect,
      checkPlan: () => Promise.resolve(true),
    }, director);
    await reconcileOpusFallback(run.runId, routeId, {
      readiness: dynamicReadiness,
      discover,
      pickup,
      director,
    });
    const after = await readRun(run.runId, director);
    assert("record" in after);
    assertEquals(after.record.routingIntents?.[0].status, "verified");
    assertEquals(edits, 1);
    await claimRoutingLaunch(run.runId, routeId, {
      ...director,
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.8, 0.8] }),
    });
    await recordOutcome(run.runId, intent.assignment, intent.handoffId, {
      reportedModel: "gemini-4-neon-high",
      sessionRef: "neon-session",
      observedEffort: "high",
      turnStatus: "finished",
    }, director);
    await finishAssignment(
      run.runId,
      intent.assignment,
      intent.handoffId,
      "completed",
      "finished",
      director,
    );
    await fx.invocation(SESSION_A, `resume ${run.runId}`);
    const completed = await resumeAndReconcile(run.runId, sources, director);
    if (completed.kind !== "reconciled") throw new Error("missing recovery");
    assertEquals(completed.record.recoveryHolds, []);
  }));

Deno.test("fallback counts a pending reservation once across 43.92%, 42%, 41.99%, 5h/reviewer/terminal shifts, Terra, Opus control, and competing Director", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "work on urgent issues");

    const termA = { kind: "tty" as const, id: "tty:/dev/pts/41", tty: "/dev/pts/41" };
    const termB = { kind: "tty" as const, id: "tty:/dev/pts/42", tty: "/dev/pts/42" };

    let geminiRemaining = [0.4392, 0.9498];
    let codexRemaining = [0.9, 0.9];
    let claudeStatus: "available" | "exhausted" = "exhausted";
    let geminiStatus: "available" | "exhausted" = "available";
    let nativeWorkersA: string[] = ["/root/local-1", "/root/local-2"];

    const dirB = fx.options(SESSION_B, {
      readTerminalOrigin: () => Promise.resolve(termB),
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.9, 0.95] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.15 },
    });
    const runB = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-back",
      goal: "Two earlier 15% Gemini claims",
    }, dirB);
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 11,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, dirB);
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 12,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, dirB);

    const dirA = fx.options(SESSION_A, {
      readTerminalOrigin: () => Promise.resolve(termA),
      readAllowanceBalances: () =>
        Promise.resolve({ codex: codexRemaining, "agy-gemini": geminiRemaining }),
    });
    const runA = await startRun(EPIC_SCOPE, dirA);

    let issue = structuredClone(original);
    let edits = 0;
    let agyLaunches = 0;
    let claudeLaunches = 0;

    const discover = (scope: DiscoveryScope) => discoverWithLabels(issue.labels)(scope);
    const planSource = {
      inspect: () => Promise.resolve("clean" as const),
      nativeWorkers: () => Promise.resolve(nativeWorkersA),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: codexRemaining },
          "claude-code": { status: claudeStatus, remaining: [] },
          "agy-gemini": { status: geminiStatus, remaining: geminiRemaining },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
    };
    const cap = (allowance: string) =>
      Promise.resolve(
        allowance === "claude-code"
          ? claudeStatus
          : allowance === "agy-gemini"
          ? geminiStatus
          : "available" as const,
      );
    const pickup: PickupSource = {
      capacity: (pending) =>
        routingCapacity(
          runA.runId,
          `${repo.toLowerCase()}#2355`,
          (claim) => readAssessedPlan(runA.runId, discover, dirA, planSource, claim),
          async (name) => ({ status: await cap(name) }),
          dirA,
          pending,
        ),
      recheck: (report, record) =>
        currentRoutingCapacity(report, record, async (name) => ({ status: await cap(name) })),
      readIssue: () => Promise.resolve(structuredClone(issue)),
      editLabels: (_r, _n, remove, add) => {
        edits++;
        issue = { ...issue, labels: [...issue.labels.filter((l) => l !== remove), add] };
        return Promise.resolve();
      },
    };
    const makeOpts = () => ({
      director: dirA,
      pickup,
      discover,
      planSource,
      readiness: {
        ...readiness,
        issue: () =>
          Promise.resolve({
            state: "OPEN",
            labels: [...issue.labels],
            body: issue.body,
            totalBlockedBy: 0,
            openBlockedBy: 0,
          }),
      },
      queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
      toolCapacity: cap,
      reviewRanks: () => Promise.resolve({ neon: 2, terra: 1, opus: 4, astra: 5 }),
      launchAgy: () => {
        agyLaunches++;
        return Promise.resolve({
          evidence: {
            reportedModel: "gemini-4-neon-high",
            sessionRef: `neon-${agyLaunches}`,
            observedEffort: "high",
            exitCode: 0,
          },
          turn: "finished" as const,
        });
      },
      launch: () => {
        claudeLaunches++;
        return Promise.resolve({
          evidence: {
            reportedModel: "claude-opus-5-6",
            sessionRef: `opus-${claudeLaunches}`,
            observedEffort: "high",
            observedUltracode: "off" as const,
            exitCode: 0,
          },
          turn: "finished" as const,
        });
      },
    });

    const attest = async (
      minimums: Record<string, number>,
      choices: Array<{
        worker: string;
        tool: "agy" | "codex" | "claude-code";
        effort: string;
        reviewer: string;
      }>,
    ) => {
      const ch = await directorCommand(["challenge-plan", runA.runId], makeOpts()) as {
        digest: string;
      };
      await directorCommand(["attest-plan", runA.runId], {
        ...makeOpts(),
        assessmentInput: {
          digest: ch.digest,
          places: 3,
          minimums,
          choices: choices.map((c) => ({
            ...c,
            key: `${repo.toLowerCase()}#2355`,
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          })),
        },
      });
    };

    const neonChoice = {
      worker: "gemini-4-neon-high",
      tool: "agy" as const,
      effort: "high",
      reviewer: "Astra",
    };
    await attest({ "agy-gemini": 0.12, codex: 0.1 }, [neonChoice]);

    // 1) 41.99% before pickup: refuses before claiming, editing, or launching; explains shortfall.
    geminiRemaining = [0.4199, 0.9498];
    const err4199 = await assertRejects(
      () =>
        directorCommand(["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"], makeOpts()),
      Error,
    );
    assertStringIncludes(err4199.message, "agy-gemini");
    assertStringIncludes(err4199.message, "weekly");
    assertStringIncludes(err4199.message, "41.99% remaining");
    assertStringIncludes(err4199.message, "30% reserved for other work");
    assertStringIncludes(err4199.message, "12% needed");
    assertEquals([edits, agyLaunches], [0, 0]);

    // 2) Full terminal before pickup (3 live local jobs): refuses naming terminal.
    geminiRemaining = [0.4392, 0.9498];
    nativeWorkersA = ["/root/local-1", "/root/local-2", "/root/local-3"];
    await attest({ "agy-gemini": 0.12, codex: 0.1 }, [neonChoice]);
    const errTerminal = await assertRejects(
      () =>
        directorCommand(["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"], makeOpts()),
      Error,
    );
    assertStringIncludes(errTerminal.message, "live local jobs");
    assertEquals([edits, agyLaunches], [0, 0]);

    // 3) 43.92% with 1 free terminal place (2 local jobs): prepare succeeds, pending reservation
    //    and pending terminal place are each counted once, and competing Director B sees 42%.
    nativeWorkersA = ["/root/local-1", "/root/local-2"];
    await attest({ "agy-gemini": 0.12, codex: 0.1 }, [neonChoice]);
    const prep4392 = await directorCommand(
      ["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"],
      makeOpts(),
    ) as { routeId: string; handoffId: string; key: string };
    assertEquals(edits, 1);
    assertEquals(issue.labels.sort(), ["Neon", "Urgent"]);

    // Competing Director B cannot fit a new 12% Neon claim while Director A holds its 12% (total 42%).
    await assertRejects(
      () =>
        claimAssignment(runB.runId, {
          repository: "WebJamApps/web-jam-back",
          number: 13,
          skill: "work-issue",
          worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        }, {
          ...dirB,
          readAllowanceBalances: () =>
            Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.4392, 0.9498] }),
          allowanceMinimums: { codex: 0.1, "agy-gemini": 0.12 },
        }),
      Error,
      "42% reserved for other work",
    );

    // Lower only 5h window after reservation -> launch waits naming 5h, 0 launches, reservation kept.
    geminiRemaining = [0.4392, 0.4199];
    const err5h = await assertRejects(
      () =>
        directorCommand(
          ["launch-opus-fallback", runA.runId, prep4392.routeId, "/tmp"],
          makeOpts(),
        ),
      Error,
    );
    assertStringIncludes(err5h.message, "5h");
    assertEquals(agyLaunches, 0);

    // Lower only Codex reviewer balance after reservation -> launch waits naming Reviewer Astra / codex.
    geminiRemaining = [0.4392, 0.9498];
    codexRemaining = [0.29, 0.9];
    const errRev = await assertRejects(
      () =>
        directorCommand(
          ["launch-opus-fallback", runA.runId, prep4392.routeId, "/tmp"],
          makeOpts(),
        ),
      Error,
    );
    assertStringIncludes(errRev.message, "Reviewer Astra is unavailable");
    assertStringIncludes(errRev.message, "codex");
    assertEquals(agyLaunches, 0);

    // Restore balances at exactly 42.00% -> launch succeeds once!
    codexRemaining = [0.9, 0.9];
    geminiRemaining = [0.42, 0.9498];
    await directorCommand(
      ["launch-opus-fallback", runA.runId, prep4392.routeId, "/tmp"],
      makeOpts(),
    );
    assertEquals([edits, agyLaunches], [1, 1]);
    await finishAssignment(
      runA.runId,
      prep4392.key,
      prep4392.handoffId,
      "completed",
      "done",
      dirA,
    );

    // 4) Terra fallback sharing Codex with Astra (Claude + Gemini exhausted; Run B reserves 30% Codex).
    const savedB = await readRun(runB.runId, dirB);
    assert("record" in savedB);
    savedB.record.assignments[0].handoffs[0].allowanceReservation!.minimums = {
      codex: 0.15,
      "agy-gemini": 0.15,
    };
    savedB.record.assignments[1].handoffs[0].allowanceReservation!.minimums = {
      codex: 0.15,
      "agy-gemini": 0.15,
    };
    await saveRecord(savedB.record, dirB);
    issue = structuredClone(original);
    geminiStatus = "exhausted";
    geminiRemaining = [0, 0];
    codexRemaining = [0.4199, 0.9498];
    const terraChoice = {
      worker: "gpt-6.1-terra",
      tool: "codex" as const,
      effort: "xhigh",
      reviewer: "Astra",
    };
    await attest({ codex: 0.12 }, [terraChoice]);
    const terraErr = await assertRejects(
      () =>
        directorCommand(["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"], makeOpts()),
      Error,
    );
    assertStringIncludes(terraErr.message, "codex");
    assertStringIncludes(terraErr.message, "41.99% remaining");
    assertEquals(edits, 1);

    codexRemaining = [0.42, 0.9498];
    const prepTerra = await directorCommand(
      ["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"],
      makeOpts(),
    ) as { routeId: string; handoffId: string; key: string; model: string };
    assertEquals(prepTerra.model, "Terra");
    assertEquals(edits, 2);
    const terraLaunch = await directorCommand(
      ["launch-opus-fallback", runA.runId, prepTerra.routeId, "/tmp"],
      makeOpts(),
    ) as { kind: string; model: string; effort: string };
    assertEquals(terraLaunch.kind, "native-handoff");
    assertEquals([terraLaunch.model, terraLaunch.effort], ["gpt-6.1-terra", "xhigh"]);
    await recordOutcome(runA.runId, prepTerra.key, prepTerra.handoffId, {
      reportedModel: "gpt-6.1-terra",
      sessionRef: "terra-sess-1",
      observedEffort: "xhigh",
      turnStatus: "finished",
    }, dirA);
    await finishAssignment(
      runA.runId,
      prepTerra.key,
      prepTerra.handoffId,
      "completed",
      "done",
      dirA,
    );

    // 5) Control: Opus available -> fallback refuses ("Opus remains the selected worker"),
    //    and ordinary Claude Code Opus dispatch counts its 12% Codex review reservation once.
    issue = structuredClone(original);
    claudeStatus = "available";
    geminiStatus = "available";
    geminiRemaining = [0.9, 0.9];
    codexRemaining = [0.42, 0.9498];
    await attest({ codex: 0.12 }, [{
      worker: "claude-opus-5-6",
      tool: "claude-code",
      effort: "high",
      reviewer: "Astra",
    }]);
    await assertRejects(
      () =>
        directorCommand(["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"], makeOpts()),
      Error,
      "Opus remains the selected worker",
    );
    codexRemaining = [0.4199, 0.9498];
    await assertRejects(
      () =>
        directorCommand([
          "dispatch-claude",
          runA.runId,
          repo,
          "2355",
          fx.root,
          "claude-opus-5-6",
          "high",
          "Ordinary Opus pickup",
          "off",
        ], makeOpts()),
      Error,
      "41.99% remaining",
    );
    assertEquals(claudeLaunches, 0);
    codexRemaining = [0.42, 0.9498];
    await directorCommand([
      "dispatch-claude",
      runA.runId,
      repo,
      "2355",
      fx.root,
      "claude-opus-5-6",
      "high",
      "Ordinary Opus pickup",
      "off",
    ], makeOpts());
    assertEquals(claudeLaunches, 1);
  }));

Deno.test("fallback interrupts on each side of the label edit, resumes twice, and refuses changed owner/run/handoff/uncertain/unsized", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "work on urgent issues");

    const dirB = fx.options(SESSION_B, {
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.9, 0.95] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.15 },
    });
    const runB = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-back",
      goal: "Competing 30% reservations",
    }, dirB);
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 21,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, dirB);
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 22,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, dirB);

    const dirA = fx.options(SESSION_A, {
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.4392, 0.9498] }),
    });
    const runA = await startRun(EPIC_SCOPE, dirA);

    let issue = structuredClone(original);
    let edits = 0;
    let launches = 0;
    let failBeforeWrite = false;
    let failReadbackOnce = false;

    const discover = (scope: DiscoveryScope) => discoverWithLabels(issue.labels)(scope);
    const planSource = {
      inspect: () => Promise.resolve("clean" as const),
      nativeWorkers: () => Promise.resolve([]),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: [0.9, 0.9] },
          "claude-code": { status: "exhausted" as const, remaining: [] },
          "agy-gemini": { status: "available" as const, remaining: [0.4392, 0.9498] },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
    };
    const cap = (allowance: string) =>
      Promise.resolve(allowance === "claude-code" ? "exhausted" as const : "available" as const);
    const pickupFor = (targetRunId: string, opts: typeof dirA): PickupSource => ({
      capacity: (pending) =>
        routingCapacity(
          targetRunId,
          `${repo.toLowerCase()}#2355`,
          (claim) => readAssessedPlan(targetRunId, discover, opts, planSource, claim),
          async (name) => ({ status: await cap(name) }),
          opts,
          pending,
        ),
      recheck: (report, record) =>
        currentRoutingCapacity(report, record, async (name) => ({ status: await cap(name) })),
      readIssue: () => {
        if (failReadbackOnce) {
          failReadbackOnce = false;
          return Promise.reject(new Error("readback interrupted"));
        }
        return Promise.resolve(structuredClone(issue));
      },
      editLabels: (_r, _n, remove, add) => {
        if (failBeforeWrite) {
          failBeforeWrite = false;
          return Promise.reject(new Error("edit interrupted before write"));
        }
        edits++;
        return new Promise<void>((resolve) =>
          setTimeout(() => {
            issue = { ...issue, labels: [...issue.labels.filter((l) => l !== remove), add] };
            resolve();
          }, 60)
        );
      },
    });
    const makeOpts = (targetRunId = runA.runId, opts = dirA) => ({
      director: opts,
      pickup: pickupFor(targetRunId, opts),
      discover,
      planSource,
      readiness: {
        ...readiness,
        issue: () =>
          Promise.resolve({
            state: "OPEN",
            labels: [...issue.labels],
            body: issue.body,
            totalBlockedBy: 0,
            openBlockedBy: 0,
          }),
      },
      queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
      recoveryInspect: () =>
        Promise.resolve({ worker: "stopped" as const, worktree: "none" as const }),
      toolCapacity: cap,
      reviewRanks: () => Promise.resolve({ neon: 2, astra: 5 }),
      launchAgy: () => {
        launches++;
        return Promise.resolve({
          evidence: {
            reportedModel: "gemini-4-neon-high",
            sessionRef: `neon-rec-${launches}`,
            observedEffort: "high",
            exitCode: 0,
          },
          turn: "finished" as const,
        });
      },
    });

    const attestA = async () => {
      const ch = await directorCommand(["challenge-plan", runA.runId], makeOpts()) as {
        digest: string;
      };
      await directorCommand(["attest-plan", runA.runId], {
        ...makeOpts(),
        assessmentInput: {
          digest: ch.digest,
          places: 3,
          minimums: { "agy-gemini": 0.12, codex: 0.1 },
          choices: [{
            key: `${repo.toLowerCase()}#2355`,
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
    };

    // Case A: Interrupt BEFORE label edit writes, then resume twice -> 1 edit, 1 launch.
    await attestA();
    failBeforeWrite = true;
    await assertRejects(
      () =>
        directorCommand(["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"], makeOpts()),
      Error,
      "interrupted before write",
    );
    assertEquals(edits, 0);
    let saved = await readRun(runA.runId, dirA);
    assert("record" in saved);
    const routeBefore = saved.record.routingIntents![0].id;
    const key = saved.record.routingIntents![0].assignment;
    const handoffBefore = saved.record.routingIntents![0].handoffId;

    // Resume #1 -> re-attest -> reconcile-held -> reconcile-opus-fallback writes label ONCE.
    await fx.invocation(SESSION_A, `resume ${runA.runId}`);
    await assertRejects(() => directorCommand(["resume", runA.runId], makeOpts()));
    await attestA();
    await directorCommand(["resume", runA.runId], makeOpts());
    await directorCommand(["reconcile-held", runA.runId, key], makeOpts());
    const retry = () =>
      directorCommand(["reconcile-opus-fallback", runA.runId, routeBefore, "/tmp"], makeOpts());
    const retried = await Promise.allSettled([retry(), retry()]);
    assertEquals(retried.filter((result) => result.status === "fulfilled").length, 1);
    assertEquals(launches, 0);
    assertEquals(edits, 1);
    assertEquals(issue.labels.sort(), ["Neon", "Urgent"]);

    // Resume #2 -> reconcile-held -> second reconcile-opus-fallback refuses (0 extra edits) -> launch once.
    await fx.invocation(SESSION_A, `resume ${runA.runId}`);
    await assertRejects(() => directorCommand(["resume", runA.runId], makeOpts()));
    await attestA();
    await directorCommand(["resume", runA.runId], makeOpts());
    await directorCommand(["reconcile-held", runA.runId, key], makeOpts());
    await assertRejects(
      () =>
        directorCommand(["reconcile-opus-fallback", runA.runId, routeBefore, "/tmp"], makeOpts()),
      Error,
      "already verified",
    );
    assertEquals(edits, 1);
    await directorCommand(["launch-opus-fallback", runA.runId, routeBefore, "/tmp"], makeOpts());
    assertEquals([edits, launches], [1, 1]);
    await finishAssignment(runA.runId, key, handoffBefore, "completed", "done", dirA);

    // Case B: Interrupt AFTER label edit writes (before readback), resume twice -> 1 edit, 1 launch.
    issue = structuredClone(original);
    edits = 0;
    launches = 0;
    await attestA();
    const afterWritePickup = pickupFor(runA.runId, dirA);
    const wrappedEdit = afterWritePickup.editLabels;
    afterWritePickup.editLabels = async (r, n, rm, add) => {
      await wrappedEdit(r, n, rm, add);
      failReadbackOnce = true;
    };
    await assertRejects(
      () =>
        directorCommand(["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"], {
          ...makeOpts(),
          pickup: afterWritePickup,
        }),
      Error,
      "readback interrupted",
    );
    assertEquals(edits, 1);
    saved = await readRun(runA.runId, dirA);
    assert("record" in saved);
    const routeAfter = saved.record.routingIntents!.at(-1)!.id;
    const handoffAfter = saved.record.routingIntents!.at(-1)!.handoffId;

    // Resume #1 -> reconcile-opus-fallback verifies readback without writing again.
    await fx.invocation(SESSION_A, `resume ${runA.runId}`);
    await assertRejects(() => directorCommand(["resume", runA.runId], makeOpts()));
    await attestA();
    await directorCommand(["resume", runA.runId], makeOpts());
    await directorCommand(["reconcile-held", runA.runId, key], makeOpts());
    await directorCommand(["reconcile-opus-fallback", runA.runId, routeAfter, "/tmp"], makeOpts());
    assertEquals(edits, 1);

    // Resume #2 -> launch once, then refuse a second launch.
    await fx.invocation(SESSION_A, `resume ${runA.runId}`);
    await assertRejects(() => directorCommand(["resume", runA.runId], makeOpts()));
    await attestA();
    await directorCommand(["resume", runA.runId], makeOpts());
    await directorCommand(["reconcile-held", runA.runId, key], makeOpts());

    // Refusal matrix BEFORE launching routeAfter:
    // 1) Different run with the same routeId is refused; Run A retains its reservation.
    await assertRejects(
      () =>
        directorCommand(
          ["launch-opus-fallback", runB.runId, routeAfter, "/tmp"],
          makeOpts(runB.runId, dirB),
        ),
      Error,
      "does not belong to this run",
    );
    // 2) Different coordinator (SESSION_B) trying to launch Run A is refused as changed owner.
    await assertRejects(
      () =>
        directorCommand(
          ["launch-opus-fallback", runA.runId, routeAfter, "/tmp"],
          makeOpts(runA.runId, dirB),
        ),
      Error,
      "does not own",
    );
    // 3) Removing a competing estimate in Run B fails closed with missing-estimate reason.
    const savedB = await readRun(runB.runId, dirB);
    assert("record" in savedB);
    const savedBMinimums = structuredClone(
      savedB.record.assignments[0].handoffs[0].allowanceReservation!.minimums,
    );
    delete savedB.record.assignments[0].handoffs[0].allowanceReservation!.minimums;
    await saveRecord(savedB.record, dirB);
    await assertRejects(
      () => directorCommand(["launch-opus-fallback", runA.runId, routeAfter, "/tmp"], makeOpts()),
      Error,
      "Missing estimate",
    );
    savedB.record.assignments[0].handoffs[0].allowanceReservation!.minimums = savedBMinimums;
    await saveRecord(savedB.record, dirB);

    // 4) Replaced handoff fails closed, preserving the active assignment.
    saved = await readRun(runA.runId, dirA);
    assert("record" in saved);
    const backupA = structuredClone(saved.record);
    const currentAssign = activeAssignment(saved.record, key)!;
    currentAssign.handoffs.push({
      id: crypto.randomUUID(),
      intendedAt: new Date().toISOString(),
    });
    await saveRecord(saved.record, dirA);
    await assertRejects(
      () => directorCommand(["launch-opus-fallback", runA.runId, routeAfter, "/tmp"], makeOpts()),
      Error,
      "replaced",
    );

    // 5) Prior uncertain launch fails closed and preserves the uncertain claim.
    await saveRecord(backupA, dirA);
    await recordOutcome(runA.runId, key, handoffAfter, { exitCode: 1 }, dirA);
    await assertRejects(
      () => directorCommand(["launch-opus-fallback", runA.runId, routeAfter, "/tmp"], makeOpts()),
      Error,
      "uncertain",
    );
    const afterUncertain = await readRun(runA.runId, dirA);
    assert("record" in afterUncertain);
    assertEquals(activeAssignment(afterUncertain.record, key)?.status, "uncertain");
    assertEquals(
      activeAssignment(afterUncertain.record, key)?.handoffs.at(-1)?.allowanceReservation
        ?.releasedAt,
      undefined,
    );

    // Restore valid verified state and launch once -> 1 edit, 1 launch, and Run B's two 15% reservations survive.
    await saveRecord(backupA, dirA);
    await directorCommand(["launch-opus-fallback", runA.runId, routeAfter, "/tmp"], makeOpts());
    assertEquals([edits, launches], [1, 1]);
    await assertRejects(
      () => directorCommand(["launch-opus-fallback", runA.runId, routeAfter, "/tmp"], makeOpts()),
      Error,
    );
    const finalB = await readRun(runB.runId, dirB);
    assert("record" in finalB);
    assertEquals(
      finalB.record.assignments.map((a) =>
        a.handoffs[0].allowanceReservation?.minimums?.["agy-gemini"]
      ),
      [0.15, 0.15],
    );
    await finishAssignment(runA.runId, key, handoffAfter, "completed", "done", dirA);
  }));

Deno.test("stale coordinator generation after takeover A -> B -> A is refused in planning and at launch without rewriting generation", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "work on urgent issues");

    const termA = { kind: "tty" as const, id: "tty:/dev/pts/71", tty: "/dev/pts/71" };
    const termB = { kind: "tty" as const, id: "tty:/dev/pts/72", tty: "/dev/pts/72" };

    const dirB = fx.options(SESSION_B, {
      readTerminalOrigin: () => Promise.resolve(termB),
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.9, 0.95] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.15 },
    });
    const runB = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-back",
      goal: "Competing 30% Gemini claims",
    }, dirB);
    for (const number of [41, 42]) {
      await claimAssignment(runB.runId, {
        repository: "WebJamApps/web-jam-back",
        number,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
      }, dirB);
    }

    const dirA = fx.options(SESSION_A, {
      readTerminalOrigin: () => Promise.resolve(termA),
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.42, 0.9] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.12 },
    });
    const runA = await startRun(EPIC_SCOPE, dirA);

    const issue = structuredClone(original);
    let launches = 0;
    const discover = (scope: DiscoveryScope) => discoverWithLabels(issue.labels)(scope);
    const planSource = {
      inspect: () => Promise.resolve("clean" as const),
      nativeWorkers: () => Promise.resolve([]),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: [0.9, 0.9] },
          "claude-code": { status: "exhausted" as const, remaining: [] },
          "agy-gemini": { status: "available" as const, remaining: [0.42, 0.9] },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
    };
    const cap = (tool: string) =>
      Promise.resolve(tool === "claude-code" ? "exhausted" as const : "available" as const);
    const pickup: PickupSource = {
      capacity: (pending) =>
        routingCapacity(
          runA.runId,
          `${repo.toLowerCase()}#2355`,
          (claim) => readAssessedPlan(runA.runId, discover, dirA, planSource, claim),
          async (name) => ({ status: await cap(name) }),
          dirA,
          pending,
        ),
      recheck: (report, record) =>
        currentRoutingCapacity(report, record, async (name) => ({ status: await cap(name) })),
      readIssue: () => Promise.resolve(structuredClone(issue)),
      editLabels: (_r, _n, remove, add) => {
        issue.labels = [...issue.labels.filter((l) => l !== remove), add];
        return Promise.resolve();
      },
    };
    const cmdOpts = {
      director: dirA,
      discover,
      planSource,
      pickup,
      readiness: {
        ...readiness,
        issue: () =>
          Promise.resolve({
            state: "OPEN",
            labels: [...issue.labels],
            body: issue.body,
            totalBlockedBy: 0,
            openBlockedBy: 0,
          }),
      },
      queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
      toolCapacity: cap,
      reviewRanks: () => Promise.resolve({ neon: 2, astra: 3 }),
      launchAgy: () => {
        launches++;
        return Promise.resolve({
          evidence: {
            reportedModel: "gemini-4-neon-high",
            sessionRef: "neon-stale-gen",
            observedEffort: "high",
            exitCode: 0,
          },
          turn: "finished" as const,
        });
      },
    };

    const attestNeon = async () => {
      const ch = await directorCommand(["challenge-plan", runA.runId], cmdOpts) as {
        digest: string;
      };
      await directorCommand(["attest-plan", runA.runId], {
        ...cmdOpts,
        assessmentInput: {
          digest: ch.digest,
          places: 3,
          minimums: { "agy-gemini": 0.12, codex: 0.1 },
          choices: [{
            key: `${repo.toLowerCase()}#2355`,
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
    };
    await attestNeon();
    const prepared = await directorCommand(
      ["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"],
      cmdOpts,
    ) as { routeId: string; handoffId: string };

    // Take over Run A: SESSION_A (gen 1) -> SESSION_B (gen 2) -> SESSION_A (gen 3).
    const saved = await readRun(runA.runId, dirA);
    assert("record" in saved);
    const key = `${repo}#2355`;
    const request = `$director resume ${runA.runId}`;
    const digest = await invocationDigest(request);
    const takeover = async (record: RunRecord, sessionId: string, at: number) => {
      const timestamp = new Date(at).toISOString();
      const messageId = await fx.human(sessionId, request, timestamp);
      return takeOver(record, {
        sessionId,
        author: ASTRA_AUTHOR,
        invocation: { messageId, timestamp, digest },
      }, timestamp);
    };
    const now = Date.now();
    const takenB = await takeover(saved.record, SESSION_B, now + 1);
    const takenBackA = await takeover(takenB, SESSION_A, now + 2);
    const incomplete = structuredClone(takenBackA);
    delete incomplete.previousCoordinators[1].invocation;
    await saveRecord(incomplete, dirA);
    await assertRejects(attestNeon, Error, "Cannot verify this run's model restrictions");
    await saveRecord(takenBackA, dirA);
    await attestNeon();

    const pendingClaim = {
      runId: runA.runId,
      key,
      handoffId: prepared.handoffId,
      routeId: prepared.routeId,
      worker: { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" },
      reviewer: "Astra",
    };

    // Both planning and launch refuse the gen-1 claim at gen 3.
    await assertRejects(
      () => readAssessedPlan(runA.runId, discover, dirA, planSource, pendingClaim),
      Error,
      "earlier or unverified coordinator generation",
    );
    await assertRejects(
      () =>
        directorCommand(["launch-opus-fallback", runA.runId, prepared.routeId, "/tmp"], cmdOpts),
      Error,
      "earlier or unverified coordinator generation",
    );
    assertEquals(launches, 0);

    // The gen-1 claim is preserved untouched and its generation is NOT rewritten to 3.
    const afterRefusal = await readRun(runA.runId, dirA);
    assert("record" in afterRefusal);
    assertEquals(afterRefusal.record.coordinator.generation, 3);
    const preserved = activeAssignment(afterRefusal.record, key);
    assertEquals(preserved?.status, "intended");
    assertEquals(preserved?.handoffs.at(-1)?.coordinatorGeneration, 1);

    // Missing coordinatorGeneration is also refused in both planning and launch.
    const withoutGen = structuredClone(takenBackA);
    delete activeAssignment(withoutGen, key)!.handoffs.at(-1)!.coordinatorGeneration;
    await saveRecord(withoutGen, dirA);
    await attestNeon();
    await assertRejects(
      () => readAssessedPlan(runA.runId, discover, dirA, planSource, pendingClaim),
      Error,
      "earlier or unverified coordinator generation",
    );
    await assertRejects(
      () =>
        directorCommand(["launch-opus-fallback", runA.runId, prepared.routeId, "/tmp"], cmdOpts),
      Error,
      "earlier or unverified coordinator generation",
    );
    assertEquals(launches, 0);
  }));

Deno.test("fallback launch refuses when exact pending handoff is already running as native Terra or external Neon", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const termA = { kind: "tty" as const, id: "tty:/dev/pts/81", tty: "/dev/pts/81" };

    // Part A: Terra native worker running for the exact pending handoff.
    {
      const issue = structuredClone(original);
      let nativeWorkers: string[] = [];
      let nativeListing: Record<string, "running" | "idle" | "completed" | "failed"> = {
        "/root": "running",
      };
      const dirA = fx.options(SESSION_A, {
        readTerminalOrigin: () => Promise.resolve(termA),
        readNativeListing: () => Promise.resolve(nativeListing),
        readExternalJobs: () => Promise.resolve([]),
        readAllowanceBalances: () => Promise.resolve({ codex: [0.9, 0.9] }),
        allowanceMinimums: { codex: 0.1 },
      });
      const runA = await startRun(EPIC_SCOPE, dirA);
      const discover = (scope: DiscoveryScope) => discoverWithLabels(issue.labels)(scope);
      const planSource = {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve(nativeWorkers),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.9, 0.9] },
            "claude-code": { status: "exhausted" as const, remaining: [] },
            "agy-gemini": { status: "exhausted" as const, remaining: [] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      };
      const cap = (tool: string) =>
        Promise.resolve(tool === "codex" ? "available" as const : "exhausted" as const);
      const pickup: PickupSource = {
        capacity: (pending) =>
          routingCapacity(
            runA.runId,
            `${repo.toLowerCase()}#2355`,
            (claim) => readAssessedPlan(runA.runId, discover, dirA, planSource, claim),
            async (name) => ({ status: await cap(name) }),
            dirA,
            pending,
          ),
        recheck: (report, record) =>
          currentRoutingCapacity(report, record, async (name) => ({ status: await cap(name) })),
        readIssue: () => Promise.resolve(structuredClone(issue)),
        editLabels: (_r, _n, remove, add) => {
          issue.labels = [...issue.labels.filter((l) => l !== remove), add];
          return Promise.resolve();
        },
      };
      const cmdOpts = {
        director: dirA,
        discover,
        planSource,
        pickup,
        readiness: {
          ...readiness,
          issue: () =>
            Promise.resolve({
              state: "OPEN",
              labels: [...issue.labels],
              body: issue.body,
              totalBlockedBy: 0,
              openBlockedBy: 0,
            }),
        },
        queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
        toolCapacity: cap,
        reviewRanks: () => Promise.resolve({ terra: 1, astra: 3 }),
        launchAgy: () => Promise.reject(new Error("Terra fallback should not launch Neon")),
      };

      const challenge = await directorCommand(["challenge-plan", runA.runId], cmdOpts) as {
        digest: string;
      };
      await directorCommand(["attest-plan", runA.runId], {
        ...cmdOpts,
        assessmentInput: {
          digest: challenge.digest,
          places: 3,
          minimums: { codex: 0.1 },
          choices: [{
            key: `${repo.toLowerCase()}#2355`,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "xhigh",
            reviewer: "Astra",
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          }],
        },
      });
      const prepared = await directorCommand(
        ["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"],
        cmdOpts,
      ) as { routeId: string; handoffId: string };
      const task = await nativeTaskName(
        prepared.handoffId,
        repo,
        2355,
        "work-issue",
        "gpt-6.1-terra",
        "xhigh",
      );
      const nativePath = `/root/${task}`;
      const pendingClaim = {
        runId: runA.runId,
        key: `${repo}#2355`,
        handoffId: prepared.handoffId,
        routeId: prepared.routeId,
        worker: { tool: "codex" as const, model: "gpt-6.1-terra", effort: "xhigh" },
        reviewer: "Astra",
      };

      // Planning refuses when the exact native worker is already running in the attested snapshot.
      nativeWorkers = [nativePath];
      const liveChallenge = await directorCommand(["challenge-plan", runA.runId], cmdOpts) as {
        digest: string;
      };
      await directorCommand(["attest-plan", runA.runId], {
        ...cmdOpts,
        assessmentInput: {
          digest: liveChallenge.digest,
          places: 3,
          minimums: { codex: 0.1 },
          choices: [{
            key: `${repo.toLowerCase()}#2355`,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "xhigh",
            reviewer: "Astra",
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          }],
        },
      });
      await assertRejects(
        () => readAssessedPlan(runA.runId, discover, dirA, planSource, pendingClaim),
        Error,
        "already running as a native worker",
      );

      // Even if planning saw an empty listing, the lock refuses when the worker is live.
      nativeWorkers = [];
      const emptyChallenge = await directorCommand(["challenge-plan", runA.runId], cmdOpts) as {
        digest: string;
      };
      await directorCommand(["attest-plan", runA.runId], {
        ...cmdOpts,
        assessmentInput: {
          digest: emptyChallenge.digest,
          places: 3,
          minimums: { codex: 0.1 },
          choices: [{
            key: `${repo.toLowerCase()}#2355`,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "xhigh",
            reviewer: "Astra",
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          }],
        },
      });
      nativeListing = { "/root": "running", [nativePath]: "running" };
      await assertRejects(
        () =>
          directorCommand(["launch-opus-fallback", runA.runId, prepared.routeId, "/tmp"], cmdOpts),
        Error,
        "already running as a native worker",
      );
      const saved = await readRun(runA.runId, dirA);
      assert("record" in saved);
      assertEquals(saved.record.routingIntents?.[0].status, "verified");
      assertEquals(activeAssignment(saved.record, `${repo}#2355`)?.status, "intended");
      assertEquals(
        activeAssignment(saved.record, `${repo}#2355`)?.handoffs.at(-1)?.allowanceReservation
          ?.releasedAt,
        undefined,
      );
    }

    // Part B: Neon external job already running for the exact pending handoff with a free slot.
    {
      const issue = structuredClone(original);
      let launches = 0;
      let externalJobs: ExternalLocalJob[] = [];
      const dirA = fx.options(SESSION_A, {
        stateDir: `${fx.root}/neon-live/director`,
        readTerminalOrigin: () => Promise.resolve(termA),
        readNativeListing: () => Promise.resolve({ "/root": "running" }),
        readExternalJobs: () => Promise.resolve(externalJobs),
        readAllowanceBalances: () =>
          Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.9, 0.9] }),
        allowanceMinimums: { codex: 0.1, "agy-gemini": 0.12 },
      });
      const runA = await startRun(EPIC_SCOPE, dirA);
      const discover = (scope: DiscoveryScope) => discoverWithLabels(issue.labels)(scope);
      const planSource = {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.9, 0.9] },
            "claude-code": { status: "exhausted" as const, remaining: [] },
            "agy-gemini": { status: "available" as const, remaining: [0.9, 0.9] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      };
      const cap = (tool: string) =>
        Promise.resolve(tool === "claude-code" ? "exhausted" as const : "available" as const);
      const pickup: PickupSource = {
        capacity: (pending) =>
          routingCapacity(
            runA.runId,
            `${repo.toLowerCase()}#2355`,
            (claim) => readAssessedPlan(runA.runId, discover, dirA, planSource, claim),
            async (name) => ({ status: await cap(name) }),
            dirA,
            pending,
          ),
        recheck: (report, record) =>
          currentRoutingCapacity(report, record, async (name) => ({ status: await cap(name) })),
        readIssue: () => Promise.resolve(structuredClone(issue)),
        editLabels: (_r, _n, remove, add) => {
          issue.labels = [...issue.labels.filter((l) => l !== remove), add];
          return Promise.resolve();
        },
      };
      const cmdOpts = {
        director: dirA,
        discover,
        planSource,
        pickup,
        readiness: {
          ...readiness,
          issue: () =>
            Promise.resolve({
              state: "OPEN",
              labels: [...issue.labels],
              body: issue.body,
              totalBlockedBy: 0,
              openBlockedBy: 0,
            }),
        },
        queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
        toolCapacity: cap,
        reviewRanks: () => Promise.resolve({ neon: 2, astra: 3 }),
        launchAgy: () => {
          launches++;
          return Promise.resolve({
            evidence: {
              reportedModel: "gemini-4-neon-high",
              sessionRef: "neon-duplicate",
              observedEffort: "high",
              exitCode: 0,
            },
            turn: "finished" as const,
          });
        },
      };

      const attestNeon = async () => {
        const ch = await directorCommand(["challenge-plan", runA.runId], cmdOpts) as {
          digest: string;
        };
        await directorCommand(["attest-plan", runA.runId], {
          ...cmdOpts,
          assessmentInput: {
            digest: ch.digest,
            places: 3,
            minimums: { codex: 0.1, "agy-gemini": 0.12 },
            choices: [{
              key: `${repo.toLowerCase()}#2355`,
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
      };
      await attestNeon();
      const prepared = await directorCommand(
        ["prepare-opus-fallback", runA.runId, repo, "2355", "/tmp"],
        cmdOpts,
      ) as { routeId: string; handoffId: string };
      const pendingClaim = {
        runId: runA.runId,
        key: `${repo}#2355`,
        handoffId: prepared.handoffId,
        routeId: prepared.routeId,
        worker: { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" },
        reviewer: "Astra",
      };

      // Planning refuses when an external job names this exact pending handoff.
      externalJobs = [{ id: "pid:9999", tool: "agy", handoffId: prepared.handoffId }];
      await attestNeon();
      await assertRejects(
        () => readAssessedPlan(runA.runId, discover, dirA, planSource, pendingClaim),
        Error,
        "already has live external worker activity",
      );
      // Launch under lock also refuses even when the external job appears after planning.
      await assertRejects(
        () =>
          directorCommand(["launch-opus-fallback", runA.runId, prepared.routeId, "/tmp"], cmdOpts),
        Error,
        "already has live external worker activity",
      );
      assertEquals(launches, 0);
      const saved = await readRun(runA.runId, dirA);
      assert("record" in saved);
      assertEquals(saved.record.routingIntents?.[0].status, "verified");
      assertEquals(activeAssignment(saved.record, `${repo}#2355`)?.status, "intended");
      assertEquals(
        activeAssignment(saved.record, `${repo}#2355`)?.handoffs.at(-1)?.allowanceReservation
          ?.releasedAt,
        undefined,
      );
    }
  }));

Deno.test("fallback refuses missing reservation+claim before label edit, enforces route deadline at label write, and rechecks unknown reset on Neon and native launches", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    let nowMs = Date.now();
    const director = fx.options(SESSION_A, {
      now: () => new Date(nowMs),
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9, 0.9], codex: [0.9, 0.9] }),
    });
    const run = await startRun(EPIC_SCOPE, director);
    const key = `${repo}#2355`;

    // 1) Removing both allowanceReservation and allowanceClaim stops both recordRoutingIntent and recordRoutingReadback.
    const claimed = await claimAssignment(run.runId, {
      repository: repo,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "xhigh" },
    }, director);
    const saved1 = await readRun(run.runId, director);
    assert("record" in saved1);
    const h1 = activeAssignment(saved1.record, key)!.handoffs[0];
    const backupRes = structuredClone(h1.allowanceReservation);
    const backupClaim = h1.allowanceClaim;
    delete h1.allowanceReservation;
    delete h1.allowanceClaim;
    await saveRecord(saved1.record, director);
    const atIso = new Date(nowMs).toISOString();
    const validUntil = new Date(nowMs + 60_000).toISOString();
    const intent = {
      id: "route-missing-claim",
      assignment: key,
      handoffId: claimed.handoffId,
      originalLabel: "Opus" as const,
      workerLabel: "Terra" as const,
      reviewer: "Astra",
      metadataDigest: "a".repeat(64),
      capacitySourceRef: "report",
      capacityObservedAt: atIso,
      capacityValidUntil: validUntil,
      status: "intended" as const,
      recordedAt: atIso,
    };
    await assertRejects(
      () => recordRoutingIntent(run.runId, intent, director),
      Error,
      "no longer holds its allowance",
    );
    // Restore reservation+claim to record intent, then remove both before recordRoutingReadback -> edit callback must not run.
    h1.allowanceReservation = backupRes;
    h1.allowanceClaim = backupClaim;
    await saveRecord(saved1.record, director);
    const withIntent = await recordRoutingIntent(run.runId, intent, director);
    const h2 = activeAssignment(withIntent, key)!.handoffs[0];
    delete h2.allowanceReservation;
    delete h2.allowanceClaim;
    await saveRecord(withIntent, director);
    let editCalled = 0;
    await assertRejects(
      () =>
        recordRoutingReadback(run.runId, intent, () => {
          editCalled++;
          return Promise.resolve();
        }, director),
      Error,
      "no longer holds its allowance",
    );
    assertEquals(editCalled, 0);
    await finishAssignment(run.runId, key, claimed.handoffId, "released", "reset", director);

    // 2) Advancing clock past the 60s route deadline before editLabels aborts label write; read-only recovery still works.
    let issue = structuredClone(original);
    let edits = 0;
    let opusStatus: "exhausted" | "available" = "exhausted";
    let neonStatus: "exhausted" | "available" = "available";
    let advanceBeforeEdit = true;
    const makePickup = (endUnknown = false): PickupSource => {
      const cap = () =>
        Promise.resolve({
          evidence: {
            opus: opusStatus,
            neon: neonStatus,
            codex: "available" as const,
            reviewer: { model: "Astra", capacity: "available" as const, eligible: true },
            contributors: [],
            allowedModels: ["Opus", "Neon", "Terra"],
          },
          sourceRef: "report",
          observedAt: new Date(nowMs - 1_000).toISOString(),
          validUntil: new Date(nowMs + 60_000).toISOString(),
          ...(endUnknown ? { endUnknown: true as const } : {}),
        });
      return {
        capacity: cap,
        recheck: cap,
        readIssue: () => {
          if (advanceBeforeEdit) {
            advanceBeforeEdit = false;
            nowMs += 65_000;
          }
          return Promise.resolve(structuredClone(issue));
        },
        editLabels: (_r, _n, remove, add) => {
          edits++;
          issue = { ...issue, labels: [...issue.labels.filter((l) => l !== remove), add] };
          return Promise.resolve();
        },
      };
    };
    const baseOpts = (pickup: PickupSource) => ({
      readiness: {
        issue: () =>
          Promise.resolve({
            state: issue.state,
            labels: issue.labels,
            body: issue.body,
            totalBlockedBy: 0,
            openBlockedBy: 0,
          }),
        blockers: () => Promise.resolve([]),
        existingWork: () => Promise.resolve(false),
        modelLabels: loadModelLabels,
      },
      discover: (scope: DiscoveryScope) => discoverWithLabels(issue.labels)(scope),
      beforeLaunch: () => Promise.resolve(),
      pickup,
      director,
    });
    // Delay the clock advance until the readIssue inside applyRoute (3rd readIssue call: initial, current, applyRoute).
    let readCount = 0;
    const expiringPickup = makePickup(false);
    const origRead = expiringPickup.readIssue;
    advanceBeforeEdit = false;
    expiringPickup.readIssue = () => {
      if (++readCount === 3) nowMs += 65_000;
      return origRead(repo, 2355);
    };
    await assertRejects(
      () => prepareOpusFallback(run.runId, repo, 2355, baseOpts(expiringPickup)),
      Error,
      "expired before the label edit",
    );
    assertEquals(edits, 0);
    // Simulate label already edited on GitHub: read-only reconcileOpusFallback still verifies past the expired deadline.
    const expiredRun = await readRun(run.runId, director);
    assert("record" in expiredRun);
    const expiredIntent = expiredRun.record.routingIntents!.at(-1)!;
    assertEquals(expiredIntent.status, "intended");
    issue = { ...issue, labels: [...issue.labels.filter((l) => l !== "Opus"), "Neon"] };
    await reconcileOpusFallback(run.runId, expiredIntent.id, baseOpts(makePickup(false)));
    const recoveredRun = await readRun(run.runId, director);
    assert("record" in recoveredRun);
    assertEquals(
      recoveredRun.record.routingIntents!.find((item) => item.id === expiredIntent.id)?.status,
      "verified",
    );

    // 3) Unannounced Opus reset during save stops Neon (agy) launch when endUnknown is set.
    let agySpawned = 0;
    const neonEndUnknownPickup: PickupSource = {
      ...makePickup(true),
      recheck: () => {
        opusStatus = "available";
        return makePickup(true).capacity();
      },
    };
    await assertRejects(
      () =>
        launchOpusFallback(run.runId, expiredIntent.id, {
          ...baseOpts(neonEndUnknownPickup),
          launchAgy: () => {
            agySpawned++;
            return Promise.resolve({ evidence: {}, turn: "finished" });
          },
        }),
      Error,
      "no longer lead to this fallback worker",
    );
    assertEquals(agySpawned, 0);
    const afterNeonRefusal = await readRun(run.runId, director);
    assert("record" in afterNeonRefusal);
    assertEquals(
      afterNeonRefusal.record.routingIntents!.find((item) => item.id === expiredIntent.id)?.status,
      "verified",
    );
    await finishAssignment(
      run.runId,
      key,
      expiredIntent.handoffId,
      "released",
      "done",
      director,
    );

    // 4) Unannounced Opus reset during save stops Terra native-handoff launch when endUnknown is set.
    opusStatus = "exhausted";
    neonStatus = "exhausted";
    issue = structuredClone(original);
    const terraPrepared = await prepareOpusFallback(
      run.runId,
      repo,
      2355,
      baseOpts(makePickup(true)),
    );
    const terraEndUnknownPickup: PickupSource = {
      ...makePickup(true),
      recheck: () => {
        opusStatus = "available";
        return makePickup(true).capacity();
      },
    };
    await assertRejects(
      () => launchOpusFallback(run.runId, terraPrepared.routeId, baseOpts(terraEndUnknownPickup)),
      Error,
      "no longer lead to this fallback worker",
    );
    const afterTerraRefusal = await readRun(run.runId, director);
    assert("record" in afterTerraRefusal);
    assertEquals(
      afterTerraRefusal.record.routingIntents!.find((item) => item.id === terraPrepared.routeId)
        ?.status,
      "verified",
    );
  }));
