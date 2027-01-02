import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { attestPlan, challengePlan, readAssessedPlan } from "../src/director/plan_assessment.ts";
import { chooseOpusRoute } from "../src/director/quota.ts";
import { currentRoutingCapacity, routingCapacity } from "../src/director/routing_capacity.ts";
import { neonExclusion } from "../src/director/neon_exclusion.ts";
import { urgentScopeFor } from "../src/director/urgent_selection.ts";
import {
  claimAssignment,
  resumeRun,
  startOrResumeRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import type { Capacity } from "../src/director/quota.ts";
import type { RunRecord } from "../src/director/record.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import type { CapacityReading } from "../src/director/operator_capacity.ts";
import type { CapacityReport } from "../src/director/routing.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

/** What a reader of plain statuses says when it knows no end of an exhaustion. */
const reading =
  (status: (allowance: string) => Promise<Capacity>) => async (allowance: string) => ({
    status: await status(allowance),
  });

Deno.test("fallback uses current assessed choices and separate allowance windows", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A), run = await startRun(EPIC_SCOPE, options);
    await updateRun(
      run.runId,
      (record) => ({ ...record, planJudgments: { digest: "a".repeat(64) } }),
      options,
    );
    const key = `${EPIC_SCOPE.repository.toLowerCase()}#2355`;
    const base = {
      eligible: true,
      reviewerEligible: true,
      workerAvailable: true,
      reviewerAvailable: true,
      reviewer: "Astra",
      minutes: 20,
      uncertain: true,
    };
    const neon = {
      ...base,
      worker: "gemini-4-neon-high",
      tool: "agy" as const,
      effort: "high",
      allowance: "agy-gemini" as const,
    };
    const terra = {
      ...base,
      worker: "gpt-6.1-terra",
      tool: "codex" as const,
      effort: "xhigh",
      allowance: "codex" as const,
    };
    let choices = [neon, terra], gemini: "available" | "exhausted" | "unknown" = "available";
    const plan = () =>
      Promise.resolve({
        places: 2,
        active: [],
        manual: [],
        contributors: { [key]: [] },
        choices: { [key]: choices },
        reviewerSlots: { Astra: 1 },
      });
    const capacity = (allowance: string) =>
      Promise.resolve(
        allowance === "claude-code"
          ? "exhausted" as const
          : allowance === "agy-gemini"
          ? gemini
          : "available" as const,
      );
    const route = async () =>
      chooseOpusRoute(
        (await routingCapacity(run.runId, key, plan, reading(capacity), options)).evidence,
      );
    assertEquals(
      (await route()).kind === "worker" && (await route() as { model: string }).model,
      "Neon",
    );
    gemini = "exhausted";
    assertEquals(
      (await route()).kind === "worker" && (await route() as { model: string }).model,
      "Terra",
    );
    gemini = "unknown";
    assertEquals((await route()).kind, "hold");
    gemini = "available";
    choices = [{ ...neon, workerAvailable: false }, terra];
    assertEquals((await route()).kind, "hold");
  }));

Deno.test("routingCapacity threads the pending handoff through readAssessedPlan for Neon and Terra", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, "work on urgent issues");

    let geminiRemaining = [0.4392, 0.9498];
    let codexRemaining = [0.9, 0.9];
    let geminiStatus: "available" | "exhausted" = "available";

    const dirB = fixture.options(SESSION_B, {
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.9, 0.95] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.15 },
    });
    const runB = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-back",
      goal: "Competing Gemini claims",
    }, dirB);
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 1,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, dirB);
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 2,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, dirB);

    const dirA = fixture.options(SESSION_A, {
      readAllowanceBalances: () =>
        Promise.resolve({ codex: codexRemaining, "agy-gemini": geminiRemaining }),
    });
    const runA = await startRun(EPIC_SCOPE, dirA);
    const discover = discoverWithLabels(["Opus"]);
    const key = `${EPIC_SCOPE.repository.toLowerCase()}#2355`;
    const planSource = {
      inspect: () => Promise.resolve("clean" as const),
      nativeWorkers: () => Promise.resolve([]),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: codexRemaining },
          "claude-code": { status: "exhausted" as const, remaining: [0] },
          "agy-gemini": { status: geminiStatus, remaining: geminiRemaining },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
    };
    const ch = await challengePlan(runA.runId, discover, dirA, planSource);
    await attestPlan(
      runA.runId,
      {
        digest: ch.digest,
        places: 3,
        minimums: { "agy-gemini": 0.12, codex: 0.1 },
        choices: [{
          key,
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
      dirA,
      planSource,
    );
    const worker = { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" };
    const claim = await claimAssignment(runA.runId, {
      repository: EPIC_SCOPE.repository,
      number: 2355,
      skill: "work-issue",
      worker,
    }, dirA);

    const readPlan = (pending?: Parameters<typeof readAssessedPlan>[4]) =>
      readAssessedPlan(runA.runId, discover, dirA, planSource, pending);
    const cap = (allowance: string) =>
      Promise.resolve(
        allowance === "claude-code"
          ? "exhausted" as const
          : allowance === "agy-gemini"
          ? geminiStatus
          : "available" as const,
      );

    // Without pending claim, the competing view sees all 42% reserved and holds at 43.92%.
    const competingReport = await routingCapacity(runA.runId, key, readPlan, reading(cap), dirA);
    assertEquals(chooseOpusRoute(competingReport.evidence).kind, "hold");
    assertStringIncludes(competingReport.holdReason ?? "", "42% reserved for other work");

    // With verified pending claim, Neon fits at 43.92% and 42%, and holds with exact details at 41.99%.
    const pending = {
      runId: runA.runId,
      key: claim.key,
      handoffId: claim.handoffId,
      worker,
      reviewer: "Astra",
    };
    const ok4392 = await routingCapacity(runA.runId, key, readPlan, reading(cap), dirA, pending);
    assertEquals(chooseOpusRoute(ok4392.evidence), {
      kind: "worker",
      model: "Neon",
      effort: "high",
      reviewer: "Astra",
    });

    geminiRemaining = [0.42, 0.9498];
    const ok42 = await routingCapacity(runA.runId, key, readPlan, reading(cap), dirA, pending);
    assertEquals(chooseOpusRoute(ok42.evidence).kind, "worker");

    geminiRemaining = [0.4199, 0.9498];
    const fail4199 = await routingCapacity(runA.runId, key, readPlan, reading(cap), dirA, pending);
    assertEquals(chooseOpusRoute(fail4199.evidence).kind, "hold");
    assertStringIncludes(fail4199.holdReason ?? "", "agy-gemini");
    assertStringIncludes(fail4199.holdReason ?? "", "weekly");
    assertStringIncludes(fail4199.holdReason ?? "", "41.99% remaining");
    assertStringIncludes(fail4199.holdReason ?? "", "30% reserved for other work");
    assertStringIncludes(fail4199.holdReason ?? "", "12% needed");

    // Lower only 5h window.
    geminiRemaining = [0.4392, 0.4199];
    const fail5h = await routingCapacity(runA.runId, key, readPlan, reading(cap), dirA, pending);
    assertEquals(chooseOpusRoute(fail5h.evidence).kind, "hold");
    assertStringIncludes(fail5h.holdReason ?? "", "5h");

    // Lower only Codex reviewer balance (other run holds 20% Codex; need 10%; drop to 29%).
    geminiRemaining = [0.4392, 0.9498];
    codexRemaining = [0.29, 0.9];
    const failReviewer = await routingCapacity(
      runA.runId,
      key,
      readPlan,
      reading(cap),
      dirA,
      pending,
    );
    assertEquals(chooseOpusRoute(failReviewer.evidence).kind, "hold");
    assertStringIncludes(failReviewer.holdReason ?? "", "Reviewer Astra is unavailable");
    assertStringIncludes(failReviewer.holdReason ?? "", "codex");

    // Remove estimate from one competing reservation -> fails closed with missing-estimate reason.
    codexRemaining = [0.9, 0.9];
    const savedB = await readRun(runB.runId, dirB);
    assert("record" in savedB);
    delete savedB.record.assignments[0].handoffs[0].allowanceReservation!.minimums;
    await saveRecord(savedB.record, dirB);
    const unsizedReport = await routingCapacity(
      runA.runId,
      key,
      readPlan,
      reading(cap),
      dirA,
      pending,
    );
    assertEquals(chooseOpusRoute(unsizedReport.evidence).kind, "hold");
    assertStringIncludes(unsizedReport.holdReason ?? "", "Missing estimate");

    // Terra fallback sharing Codex capacity with Astra reviewer (Gemini exhausted).
    savedB.record.assignments[0].handoffs[0].allowanceReservation!.minimums = {
      codex: 0.15,
      "agy-gemini": 0.15,
    };
    savedB.record.assignments[1].handoffs[0].allowanceReservation!.minimums = {
      codex: 0.15,
      "agy-gemini": 0.15,
    };
    await saveRecord(savedB.record, dirB);
    geminiStatus = "exhausted";
    geminiRemaining = [0, 0];
    codexRemaining = [0.4392, 0.9498];
    const chTerra = await challengePlan(runA.runId, discover, dirA, planSource);
    await attestPlan(
      runA.runId,
      {
        digest: chTerra.digest,
        places: 3,
        minimums: { codex: 0.12 },
        choices: [{
          key,
          worker: "gpt-6.1-terra",
          tool: "codex",
          effort: "xhigh",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
      discover,
      dirA,
      planSource,
    );
    const savedA = await readRun(runA.runId, dirA);
    assert("record" in savedA);
    savedA.record.assignments[0].worker = {
      tool: "codex",
      model: "gpt-6.1-terra",
      effort: "xhigh",
    };
    savedA.record.assignments[0].allowance = "codex";
    savedA.record.assignments[0].handoffs[0].allowanceReservation = {
      allowances: ["codex"],
      minimums: { codex: 0.12 },
      reservedAt: new Date().toISOString(),
    };
    await saveRecord(savedA.record, dirA);
    const terraPending = {
      runId: runA.runId,
      key: claim.key,
      handoffId: claim.handoffId,
      worker: { tool: "codex" as const, model: "gpt-6.1-terra", effort: "xhigh" },
      reviewer: "Astra",
    };
    const terraOk = await routingCapacity(
      runA.runId,
      key,
      readPlan,
      reading(cap),
      dirA,
      terraPending,
    );
    assertEquals(chooseOpusRoute(terraOk.evidence), {
      kind: "worker",
      model: "Terra",
      effort: "xhigh",
      reviewer: "Astra",
    });
    codexRemaining = [0.4199, 0.9498];
    const terraShort = await routingCapacity(
      runA.runId,
      key,
      readPlan,
      reading(cap),
      dirA,
      terraPending,
    );
    assertEquals(chooseOpusRoute(terraShort.evidence).kind, "hold");
    assertStringIncludes(terraShort.holdReason ?? "", "codex");
    assertStringIncludes(terraShort.holdReason ?? "", "41.99% remaining");
    assertStringIncludes(terraShort.holdReason ?? "", "30% reserved for other work");
    assertStringIncludes(terraShort.holdReason ?? "", "12% needed");
  }));

Deno.test("a fallback report is judged again by the allowances as they are, and only for its own plan", async () => {
  const judgments = { digest: "plan-1", places: 1, minimums: { codex: 0.1 }, choices: [] };
  const record = {
    coordinator: { sessionId: SESSION_A },
    planJudgments: judgments,
  } as unknown as RunRecord;
  const report: CapacityReport = {
    evidence: {
      opus: "exhausted",
      neon: "unknown",
      codex: "available",
      reviewer: { model: "Astra", capacity: "available", eligible: true },
      contributors: [],
      allowedModels: ["Opus", "Neon", "Terra"],
    },
    sourceRef: `plan:${SESSION_A}:${await invocationDigest(JSON.stringify(judgments))}`,
    observedAt: "2026-12-25T10:00:00.000Z",
    validUntil: "2026-12-25T10:01:00.000Z",
  };
  const read = (now: Partial<Record<string, CapacityReading>>, before = report) =>
    currentRoutingCapacity(
      before,
      record,
      (name) => Promise.resolve(now[name] ?? { status: "exhausted" }),
    );
  const available = { status: "available" as const };
  assertEquals(await read({ "claude-code": available, "agy-gemini": available }), {
    ...report,
    // The plan had no usable Neon choice, and more allowance does not give it one.
    evidence: { ...report.evidence, opus: "available", neon: "unknown", codex: "exhausted" },
  });
  // It ends when the first allowance that the route passes over may come back, and never later than
  // it did. Without such a time it says so.
  const until = (seconds: string) => ({
    status: "exhausted" as const,
    exhaustedUntil: `2026-12-25T10:${seconds}.000Z`,
  });
  const lasts = async (opus: CapacityReading, neon: CapacityReading, before?: CapacityReport) => {
    const { validUntil, endUnknown } = await read(
      { "claude-code": opus, "agy-gemini": neon, codex: available },
      before,
    );
    return [validUntil.slice(14, 19), endUnknown];
  };
  assertEquals(await lasts(until("00:10"), until("00:20")), ["00:10", undefined]);
  assertEquals(await lasts(until("00:20"), until("00:10")), ["00:10", undefined]);
  assertEquals(await lasts(until("30:00"), until("30:00")), ["01:00", undefined]);
  assertEquals(await lasts(until("00:10"), { status: "exhausted" }), ["00:10", true]);
  const open = { ...report, endUnknown: true as const };
  assertEquals(await lasts(until("30:00"), until("30:00"), open), ["01:00", undefined]);
  // Every judgment counts, not only the evidence that they were made from.
  for (
    const change of [
      { digest: "plan-2" },
      { places: 2 },
      { minimums: { codex: 0.5 } },
      { choices: [{ worker: "gpt-6.1-terra", reviewer: "Sol" }] },
    ]
  ) {
    record.planJudgments = { ...judgments, ...change } as unknown as typeof record.planJudgments;
    await assertRejects(() => read({}), Error, "The plan behind the fallback route changed");
  }
});

Deno.test("only an explicit exclusion passes over an unknown Gemini allowance in planning and pickup", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, options);
    const discover = discoverWithLabels(["Opus"]);
    const key = `${EPIC_SCOPE.repository.toLowerCase()}#2355`;
    let codex = 0.4, geminiReads = 0;
    const source = {
      inspect: () => Promise.resolve("clean" as const),
      nativeWorkers: () => Promise.resolve([]),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: [codex, 0.5] },
          "claude-code": { status: "exhausted" as const, remaining: [0] },
          get "agy-gemini"() {
            ++geminiReads;
            return { status: "unknown" as const, remaining: [] };
          },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
    };
    const attest = (digest: string, effort = "xhigh", reviewer = "Astra") =>
      attestPlan(
        runId,
        {
          digest,
          places: 2,
          minimums: { codex: 0.1 },
          choices: [{
            key,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort,
            reviewer,
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          }],
        },
        discover,
        options,
        source,
      );
    const challenge = () => challengePlan(runId, discover, options, source);
    await fixture.human(SESSION_A, 'Was the instruction "do not use Gemini"?');
    const initial = await challenge();
    await assertRejects(() => attest(initial.digest), Error, "outside");
    assert(geminiReads > 0);
    geminiReads = 0;
    await fixture.human(SESSION_A, "Do not use Gemini.");
    const excluded = await challenge();
    assert(excluded.neonExclusion?.provider);
    await assertRejects(() => attest(initial.digest), Error, "changed");
    await assertRejects(() => attest(excluded.digest, "medium"), Error, "outside");
    await assertRejects(() => attest(excluded.digest, "xhigh", "Opus"), Error, "outside");
    await attest(excluded.digest);
    const read = (name: string) => {
      assert(name !== "agy-gemini");
      return Promise.resolve({
        status: name === "codex" ? "available" as const : "exhausted" as const,
      });
    };
    const report = () =>
      routingCapacity(
        runId,
        key,
        () => readAssessedPlan(runId, discover, options, source),
        read,
        options,
      );
    const decision = await report();
    const saved = await readRun(runId, options);
    assert("record" in saved);
    const again = () => currentRoutingCapacity(decision, saved.record, read, options);
    const expected = {
      kind: "worker",
      model: "Terra",
      effort: "xhigh",
      reviewer: "Astra",
    } as const;
    assertEquals(chooseOpusRoute(decision.evidence), expected);
    assertEquals(chooseOpusRoute((await again()).evidence), expected);
    codex = 0.09;
    assertEquals(chooseOpusRoute((await report()).evidence).kind, "hold");
    assertEquals(geminiReads, 0);
    await fixture.human(SESSION_A, "Use Gemini again");
    await assertRejects(again, Error, "restriction changed");
    await assertRejects(() => attest(excluded.digest), Error, "changed");
  }));

Deno.test("an Epic exclusion survives a verified takeover, never a changed request", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "work on epic 2352, do not use Gemini");
    const options = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    const direct = await neonExclusion(run, options);
    assert(direct?.provider);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`);
    const other = fx.options(SESSION_B);
    const resumed = await resumeRun(run.runId, other);
    assert(resumed.kind === "resumed");
    assertEquals(await neonExclusion(resumed.record, other), direct);
    const forged = structuredClone(resumed.record);
    forged.previousCoordinators[0].invocation!.digest = "0".repeat(64);
    await assertRejects(() => neonExclusion(forged, other), Error, "Cannot verify");
    await fx.human(SESSION_B, "Should we use Gemini now?");
    await assertRejects(() => neonExclusion(resumed.record, other), Error, "may change");
    await fx.human(SESSION_B, "Use Gemini again.");
    assertEquals(await neonExclusion(resumed.record, other), undefined);
  }));

Deno.test("only a verified Urgent worker restriction excludes Neon, never a list filter", async () => {
  for (const limit of ["", " use only Terra"]) {
    await withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const repo = EPIC_SCOPE.repository;
      const input =
        `https://github.com/${repo}/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra${limit}`;
      await fx.invocation(SESSION_A, input);
      const options = fx.options(SESSION_A);
      const run = await startRun(urgentScopeFor(repo, "filtered", input), options);
      const restriction = await neonExclusion(run, options);
      assertEquals(!!restriction, !!limit);
      if (restriction) assertEquals(restriction.provider, false);
    });
  }
});

Deno.test("repeating the Director request carries a Gemini exclusion across generations until restored", async () => {
  for (const source of ["request", "followup"] as const) {
    for (const where of ["same-session", "new-session"] as const) {
      await withDirectorFixture(async (fx) => {
        const t0 = new Date("2026-12-28T10:00:00.000Z");
        const t1 = new Date("2026-12-28T10:01:00.000Z");
        const t2 = new Date("2026-12-28T10:02:00.000Z");
        const t3 = new Date("2026-12-28T10:03:00.000Z");
        await fx.session(SESSION_A, { at: t0 });
        await fx.invocation(
          SESSION_A,
          source === "request" ? "work on epic 2352, do not use Gemini" : "work on epic 2352",
          t0,
        );
        const optA = fx.options(SESSION_A, { now: () => t0 });
        const started = await startOrResumeRun(EPIC_SCOPE, optA);
        assertEquals(started.kind, "started");
        if (source === "followup") {
          await fx.human(SESSION_A, "Do not use Gemini.", t1);
        }
        const before = await neonExclusion(started.record, optA);
        assert(before?.provider, `${source}/${where} initial exclusion`);

        const repeatSession = where === "same-session" ? SESSION_A : SESSION_B;
        if (where === "new-session") await fx.session(SESSION_B, { at: t2 });
        await fx.invocation(repeatSession, "work on epic 2352 please", t2);
        const optRepeat = fx.options(repeatSession, { now: () => t2 });
        const repeated = await startOrResumeRun(EPIC_SCOPE, optRepeat);
        assertEquals(repeated.kind, "resumed");
        assertEquals(repeated.record.coordinator.generation, 2);
        assertEquals(
          await neonExclusion(repeated.record, optRepeat),
          before,
          `${source}/${where} must keep exclusion after repeat`,
        );

        await fx.human(repeatSession, "Use Gemini again.", t3);
        assertEquals(await neonExclusion(repeated.record, optRepeat), undefined);
      });
    }
  }
});

Deno.test("unrecognized Gemini or Neon prohibitions hold planning and quote the message", async () => {
  for (
    const phrasing of [
      "Do not use Neon.",
      "Do not use Gemini for anything",
      "Don't use Gemini models",
      "Please do not use Gemini until January 2.",
      "Don't use Gemini or Neon.",
      "Do not assign work to Neon.",
      "Gemini must not be used.",
      "Keep Neon out of this run.",
    ]
  ) {
    await withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const options = fx.options(SESSION_A);
      const run = await startRun(EPIC_SCOPE, options);
      await fx.human(SESSION_A, phrasing);
      const hold = await assertRejects(
        () => neonExclusion(run, options),
        Error,
        phrasing,
      );
      assertStringIncludes(hold.message, 'Send "Do not use Gemini." or "Use Gemini again."');
      await fx.human(SESSION_A, "Do not use Gemini.");
      assert((await neonExclusion(run, options))?.provider);
      await fx.human(SESSION_A, "Use Gemini again.");
      assertEquals(await neonExclusion(run, options), undefined);
    });
  }
});

Deno.test("unrelated instructions beside a model name leave the provider available", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    for (
      const message of [
        "Neon finished the fix, do not merge it yet",
        "Ask Neon to review it without waiting for the build",
        "don't worry, Gemini has tokens",
        "Skip the blocked ones and use Neon",
        "Neon should not merge this.",
        "Use Neon without waiting.",
      ]
    ) {
      await fx.human(SESSION_A, message);
      assertEquals(await neonExclusion(run, options), undefined, message);
    }
  }));
