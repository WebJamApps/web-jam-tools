import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  type IssueMetadata,
  launchOpusFallback,
  type PickupSource,
  prepareOpusFallback,
  reconcileOpusFallback,
} from "../src/director/routing.ts";
import type { OpusCapacityEvidence } from "../src/director/quota.ts";
import type { DiscoveryScope } from "../src/director/discovery_seam.ts";
import { activeAssignment } from "../src/director/record.ts";
import {
  claimRoutingLaunch,
  type DirectorOptions,
  finishAssignment,
  recordOutcome,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import { reconcileHeldAssignment, resumeAndReconcile } from "../src/director/recovery.ts";
import { readRun } from "../src/director/store.ts";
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
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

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
/** The approved plan a pickup is launched from; these tests simulate only its capacity reading. */
const approveNeon = (runId: string, director: DirectorOptions) =>
  updateRun(runId, (record) => ({
    ...record,
    planJudgments: {
      choices: [{
        key: `${repo.toLowerCase()}#2355`,
        worker: "gemini-4-neon-high",
        tool: "agy",
        effort: "high",
        reviewer: "Astra",
      }],
    },
  }), director);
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
    const director = fx.options(SESSION_A), run = await startRun(EPIC_SCOPE, director);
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
    await approveNeon(run.runId, director);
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
    await approveNeon(run.runId, director);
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
    await claimRoutingLaunch(run.runId, routeId, director);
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
