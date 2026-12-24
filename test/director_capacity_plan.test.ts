import { assertEquals, assertRejects } from "@std/assert";
import {
  neededCapacityQuestions,
  reconcilePlanCapacityQuestions,
  withAgyClaudeCapacity,
  withCodexCapacity,
  withOperatorLimits,
  withToolCapacity,
} from "../src/director/capacity_plan.ts";
import {
  attestOperatorAvailability,
  challengeOperatorLimit,
} from "../src/director/operator_capacity.ts";
import { planDiscovery, type PlanEvidence } from "../src/director/plan.ts";
import { startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("fresh agy Claude usage affects only its own planning choices", async () => {
  const common = {
    reviewer: "Astra",
    eligible: true,
    reviewerEligible: true,
    workerAvailable: true,
    reviewerAvailable: true,
    minutes: 10,
    uncertain: true,
    effort: "high",
  };
  const evidence: PlanEvidence = {
    places: 2,
    active: [],
    manual: [],
    contributors: {},
    reviewerSlots: {},
    choices: {
      review: [{
        ...common,
        worker: "claude-haiku-5-5",
        tool: "claude-code",
        allowance: "claude-code",
        reviewer: "claude-sonnet-5-5-high",
      }],
      a: [
        { ...common, worker: "claude-sonnet-5-5-high", tool: "agy", allowance: "agy-claude-gpt" },
        { ...common, worker: "claude-sonnet-5-6", tool: "claude-code", allowance: "claude-code" },
        { ...common, worker: "gemini-4-hydrogen-high", tool: "agy", allowance: "agy-gemini" },
      ],
    },
  };
  for (const status of ["exhausted", "unknown"] as const) {
    const planned = await withAgyClaudeCapacity(evidence, () => Promise.resolve({ status }));
    assertEquals(planned.choices.review[0].workerAvailable, true);
    assertEquals(planned.choices.review[0].reviewerAvailable, false);
    assertEquals(planned.choices.a.map((choice) => choice.workerAvailable), [false, true, true]);
  }
  const available = await withAgyClaudeCapacity(
    evidence,
    () => Promise.resolve({ status: "available" }),
  );
  assertEquals(available.choices.a.map((choice) => choice.workerAvailable), [true, true, true]);
  assertEquals(available.choices.review[0].reviewerAvailable, true);
  assertEquals(evidence.choices.a[0].workerAvailable, true);
  const codexOut = await withCodexCapacity(
    evidence,
    () => Promise.resolve({ status: "exhausted" }),
  );
  assertEquals(codexOut.choices.a.map((choice) => choice.workerAvailable), [true, true, true]);
  assertEquals(codexOut.choices.a.map((choice) => choice.reviewerAvailable), [false, false, false]);
  assertEquals(codexOut.choices.review[0].reviewerAvailable, true);
  const reported = await withOperatorLimits(
    evidence,
    (allowance) => Promise.resolve(allowance === "claude-code" ? "exhausted" : "none"),
  );
  assertEquals(reported.choices.a.map((choice) => choice.workerAvailable), [true, false, true]);
});

Deno.test("capacity waits retain pairing and reason, skip questions when blocked, share one question, and retire on verification", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const snapshot = await discoverWithLabels(["Neon"])({
      kind: "epic",
      ref: { repo: EPIC_SCOPE.repository, number: EPIC_SCOPE.epic },
    });
    const key = `${EPIC_SCOPE.repository.toLowerCase()}#2355`;
    const baseEvidence: PlanEvidence = {
      places: 2,
      active: [],
      manual: [],
      contributors: { [key]: [] },
      reviewerSlots: { Astra: 1 },
      choices: {
        [key]: [{
          worker: "gemini-4-neon-high",
          tool: "agy",
          effort: "high",
          allowance: "agy-gemini",
          reviewer: "Astra",
          eligible: true,
          reviewerEligible: true,
          workerAvailable: true,
          reviewerAvailable: true,
          minutes: 30,
          uncertain: false,
        }],
      },
    };

    // Unknown Codex review capacity retains pairing and explicit wait reason.
    const unknownEvidence = await withToolCapacity(
      baseEvidence,
      (name) => Promise.resolve(name === "codex" ? "unknown" : "available"),
    );
    const waitingPlan = planDiscovery(snapshot, unknownEvidence);
    assertEquals(waitingPlan[0].status, "waiting");
    assertEquals(waitingPlan[0].choice?.worker, "gemini-4-neon-high");
    assertEquals(waitingPlan[0].choice?.reviewer, "Astra");
    assertEquals(waitingPlan[0].reason, "Waiting for verified codex review capacity");

    // When no place is free (or queue is at merge limit), DO NOT ask Josh yet.
    assertEquals(
      neededCapacityQuestions(
        planDiscovery(snapshot, { ...unknownEvidence, places: 0 }),
        { ...unknownEvidence, places: 0 },
        { "agy-gemini": "available", codex: "unknown" },
      ),
      { ask: [], resolved: ["agy-gemini"] },
    );
    assertEquals(
      neededCapacityQuestions(
        waitingPlan,
        unknownEvidence,
        { "agy-gemini": "available", codex: "unknown" },
        { queueAllowsNewWork: false },
      ),
      { ask: [], resolved: ["agy-gemini"] },
    );

    // When the assignment could otherwise start, ask once and share across retries.
    const first = await reconcilePlanCapacityQuestions(
      run.runId,
      waitingPlan,
      unknownEvidence,
      { "agy-gemini": "available", codex: "unknown" },
      director,
    );
    assertEquals(first, { asked: ["codex"], retired: 0 });
    const retry = await reconcilePlanCapacityQuestions(
      run.runId,
      waitingPlan,
      unknownEvidence,
      { "agy-gemini": "available", codex: "unknown" },
      director,
    );
    assertEquals(retry, { asked: [], retired: 0 });
    let saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.filter((q) => !q.answer).length, 1);
    assertEquals(saved.record.pendingQuestions[0].allowance, "codex");

    // Once a verified Codex reading resolves availability, retire the shared question automatically.
    const availableEvidence = await withToolCapacity(
      baseEvidence,
      () => Promise.resolve("available"),
    );
    const readyPlan = planDiscovery(snapshot, availableEvidence);
    assertEquals(readyPlan[0].status, "candidate");
    const resolved = await reconcilePlanCapacityQuestions(
      run.runId,
      readyPlan,
      availableEvidence,
      { "agy-gemini": "available", codex: "available" },
      director,
    );
    assertEquals(resolved, { asked: [], retired: 1 });
    saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.filter((q) => !q.answer).length, 0);
  }));

Deno.test("positive operator reports cannot clear provider denials or be renewed by message replay", () =>
  withDirectorFixture(async (fx) => {
    const t0 = new Date("2026-12-20T18:11:00.000Z");
    const director = fx.options(SESSION_A, { now: () => t0 });
    await fx.session(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    await fx.human(SESSION_A, "Codex has capacity for review.", t0);
    const challenge = await challengeOperatorLimit(run.runId, "codex", director);

    // Provider denial/exhaustion refuses a positive report.
    await assertRejects(
      () =>
        attestOperatorAvailability(
          run.runId,
          "codex",
          challenge.digest,
          true,
          director,
          () => Promise.resolve({ status: "exhausted" }),
        ),
      Error,
      "provider denial or exhausted window",
    );

    // Recording once succeeds; replaying the exact same message cannot renew the report.
    await attestOperatorAvailability(
      run.runId,
      "codex",
      challenge.digest,
      true,
      director,
      () => Promise.resolve({ status: "unknown" }),
    );
    await assertRejects(
      () =>
        attestOperatorAvailability(
          run.runId,
          "codex",
          challenge.digest,
          true,
          director,
          () => Promise.resolve({ status: "unknown" }),
        ),
      Error,
      "replaying the same message",
    );
  }));
