import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  attestOperatorAvailability,
  attestOperatorLimit,
  challengeOperatorLimit,
  correctOperatorLimit,
  inspectOperatorCapacity,
  operatorCapacity,
  reconcileOperatorLimit,
  resolveResetTime,
} from "../src/director/operator_capacity.ts";
import { directorCommand } from "../scripts/director.ts";
import { planningCapacities } from "../src/director/plan_assessment.ts";
import { resumeAndReconcile } from "../src/director/recovery.ts";
import { readRun } from "../src/director/store.ts";
import { toolCapacity } from "../src/director/tool_capacity.ts";
import { claimAssignment, startRun, updateRun } from "../src/director/run.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";

Deno.test("a current usable-capacity report never overrides provider exhaustion", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A), run = await startRun(EPIC_SCOPE, options);
    await fx.human(SESSION_A, "Claude Code currently has usable capacity for this run.");
    const challenge = await challengeOperatorLimit(run.runId, "claude-code", options);
    await attestOperatorAvailability(run.runId, "claude-code", challenge.digest, true, options);
    assertEquals(await operatorCapacity(run.runId, "claude-code", options), "available");
    assertEquals(
      await toolCapacity(run.runId, "claude-code", options, {
        provider: () => Promise.resolve({ status: "unknown" }),
      }),
      "available",
    );
    assertEquals(
      await toolCapacity(run.runId, "claude-code", options, {
        provider: () => Promise.resolve({ status: "exhausted" }),
      }),
      "exhausted",
    );
    const later = fx.options(SESSION_A, { now: () => new Date(Date.now() + 6 * 60_000) });
    assertEquals(
      await toolCapacity(run.runId, "claude-code", later, {
        provider: () => Promise.resolve({ status: "unknown" }),
      }),
      "unknown",
    );
    await fx.human(SESSION_A, "Claude Code is exhausted again.");
    const exhausted = await challengeOperatorLimit(run.runId, "claude-code", options);
    await attestOperatorLimit(run.runId, "claude-code", exhausted.digest, true, options);
    await fx.human(SESSION_A, "Claude Code seems usable.");
    const contradicted = await challengeOperatorLimit(run.runId, "claude-code", options);
    await assertRejects(() =>
      attestOperatorAvailability(run.runId, "claude-code", contradicted.digest, true, options)
    );
  }));

Deno.test("operator exhaustion is bound to the current human message and expires", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    await fx.human(SESSION_A, "Claude Code is out of usage.");
    const challenge = await challengeOperatorLimit(run.runId, "claude-code", options);
    await assertRejects(() =>
      attestOperatorLimit(run.runId, "claude-code", challenge.digest, false, options)
    );
    await assertRejects(() =>
      attestOperatorLimit(run.runId, "codex", challenge.digest, true, options)
    );
    await attestOperatorLimit(run.runId, "claude-code", challenge.digest, true, options);
    assertEquals(await operatorCapacity(run.runId, "claude-code", options), "exhausted");
    assertEquals(await operatorCapacity(run.runId, "codex", options), "none");
    const later = fx.options(SESSION_A, { now: () => new Date(Date.now() + 6 * 60_000) });
    assertEquals(await operatorCapacity(run.runId, "claude-code", later), "unknown");
    await fx.human(SESSION_A, "The situation changed.");
    assertEquals(await operatorCapacity(run.runId, "claude-code", options), "exhausted");
    await fx.human(SESSION_A, "The agy Claude allowance is also exhausted.");
    const agy = await challengeOperatorLimit(run.runId, "agy-claude-gpt", options);
    await attestOperatorLimit(run.runId, "agy-claude-gpt", agy.digest, true, options);
    await assertRejects(() =>
      reconcileOperatorLimit(
        run.runId,
        "agy-claude-gpt",
        options,
        () => Promise.resolve({ status: "available" }),
      )
    );
    await assertRejects(() =>
      reconcileOperatorLimit(
        run.runId,
        "agy-claude-gpt",
        later,
        () => Promise.resolve({ status: "unknown" }),
      )
    );
    await reconcileOperatorLimit(
      run.runId,
      "agy-claude-gpt",
      later,
      () => Promise.resolve({ status: "available" }),
    );
    assertEquals(await operatorCapacity(run.runId, "agy-claude-gpt", later), "none");
    await updateRun(run.runId, (record) => ({ ...record, operatorLimits: [null] }), options);
    assertEquals(await operatorCapacity(run.runId, "claude-code", options), "unknown");
    await assertRejects(() =>
      attestOperatorLimit(run.runId, "agy-claude-gpt", agy.digest, true, options)
    );
  }));

Deno.test("dated outage honors reset across five minutes and restarts; same-tool control stays separate", () =>
  withDirectorFixture(async (fx) => {
    // Sunday, December 20, 2026 at 10:00 AM Eastern = 2026-12-20T15:00:00.000Z.
    const t0 = new Date("2026-12-20T15:00:00.000Z");
    const tPlus6m = new Date("2026-12-20T15:06:00.000Z");
    const tLateRestart = new Date("2026-12-21T12:00:00.000Z");
    const tMinBeforeReset = new Date("2026-12-22T23:59:00.000Z");
    const tAtReset = new Date("2026-12-23T00:00:00.000Z");
    const tMinAfterReset = new Date("2026-12-23T00:01:00.000Z");

    await fx.session(SESSION_A);
    const optsAt = (session: string, time: Date) => fx.options(session, { now: () => time });
    const run = await startRun(EPIC_SCOPE, optsAt(SESSION_A, t0));

    // Report Claude Code out until Tuesday at 7 p.m. Eastern -> 2026-12-23T00:00:00.000Z.
    await fx.human(
      SESSION_A,
      "Claude Code is out until Tuesday at 7 p.m. Eastern.",
      t0,
    );
    const claudeChallenge = await challengeOperatorLimit(
      run.runId,
      "claude-code",
      optsAt(SESSION_A, t0),
    );
    assertEquals(claudeChallenge.tool, "claude-code");
    const recorded = await attestOperatorLimit(
      run.runId,
      "claude-code",
      claudeChallenge.digest,
      true,
      optsAt(SESSION_A, t0),
      { resetUntil: "Tuesday at 7 p.m. Eastern" },
    );
    assertEquals(recorded.tool, "claude-code");
    assertEquals(recorded.allowance, "claude-code");
    assertEquals(recorded.observedAt, t0.toISOString());
    assertEquals(recorded.timeZone, "America/New_York");
    assertEquals(recorded.resetAt, "2026-12-23T00:00:00.000Z");
    assert(recorded.displayReset?.includes("2026-12-23T00:00:00.000Z"));

    // Report agy-claude-gpt out until the same reset; agy-gemini (same tool "agy") is the control.
    await fx.human(
      SESSION_A,
      "Antigravity Claude/GPT is out until Tuesday at 7 p.m. Eastern.",
      t0,
    );
    const agyClaudeChallenge = await challengeOperatorLimit(
      run.runId,
      "agy-claude-gpt",
      optsAt(SESSION_A, t0),
    );
    assertEquals(agyClaudeChallenge.tool, "agy");
    await attestOperatorLimit(
      run.runId,
      "agy-claude-gpt",
      agyClaudeChallenge.digest,
      true,
      optsAt(SESSION_A, t0),
      { resetUntil: "Tuesday at 7 p.m. Eastern" },
    );

    // Past 5 minutes: dated outages stay exhausted; agy-gemini control stays unaffected.
    assertEquals(
      await operatorCapacity(run.runId, "claude-code", optsAt(SESSION_A, tPlus6m)),
      "exhausted",
    );
    assertEquals(
      await operatorCapacity(run.runId, "agy-claude-gpt", optsAt(SESSION_A, tPlus6m)),
      "exhausted",
    );
    assertEquals(
      await operatorCapacity(run.runId, "agy-gemini", optsAt(SESSION_A, tPlus6m)),
      "none",
    );
    assertEquals(
      await toolCapacity(run.runId, "agy-gemini", optsAt(SESSION_A, tPlus6m), {
        provider: () => Promise.resolve({ status: "available" }),
      }),
      "available",
    );

    // Late restart into SESSION_B (next day): revalidated from SESSION_A without resetting clocks.
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`, tLateRestart);
    const emptyQueue = { inspect: () => Promise.reject(new Error("unexpected PR")) };
    const resumed = await resumeAndReconcile(
      run.runId,
      {
        discover: discoverWithLabels(["Neon"]),
        plan: () =>
          Promise.resolve({
            places: 1,
            active: [],
            manual: [],
            choices: {},
            contributors: {},
            reviewerSlots: {},
          }),
        queue: emptyQueue,
        inspect: () => Promise.resolve({ worker: "stopped", worktree: "none" }),
      },
      optsAt(SESSION_B, tLateRestart),
    );
    assertEquals(resumed.kind, "reconciled");
    if (resumed.kind !== "reconciled") throw new Error("expected reconciled");
    assertEquals(
      resumed.operatorLimits.map((item) => [item.allowance, item.tool, item.status, item.resetAt]),
      [
        ["claude-code", "claude-code", "exhausted", "2026-12-23T00:00:00.000Z"],
        ["agy-claude-gpt", "agy", "exhausted", "2026-12-23T00:00:00.000Z"],
      ],
    );

    // Second restart into SESSION_C one minute before reset: still exhausted; reconcile refuses.
    await fx.session(SESSION_C);
    await fx.invocation(SESSION_C, `resume ${run.runId}`, tMinBeforeReset);
    const resumedC = await resumeAndReconcile(
      run.runId,
      {
        discover: discoverWithLabels(["Neon"]),
        plan: () =>
          Promise.resolve({
            places: 1,
            active: [],
            manual: [],
            choices: {},
            contributors: {},
            reviewerSlots: {},
          }),
        queue: emptyQueue,
        inspect: () => Promise.resolve({ worker: "stopped", worktree: "none" }),
      },
      optsAt(SESSION_C, tMinBeforeReset),
    );
    assertEquals(resumedC.kind, "reconciled");
    assertEquals(
      await operatorCapacity(run.runId, "claude-code", optsAt(SESSION_C, tMinBeforeReset)),
      "exhausted",
    );
    assertEquals(
      await toolCapacity(run.runId, "agy-claude-gpt", optsAt(SESSION_C, tMinBeforeReset), {
        provider: () => Promise.resolve({ status: "available" }),
      }),
      "exhausted",
    );
    await assertRejects(() =>
      reconcileOperatorLimit(
        run.runId,
        "agy-claude-gpt",
        optsAt(SESSION_C, tMinBeforeReset),
        () => Promise.resolve({ status: "available" }),
      )
    );

    // Exactly at reset: passage of time alone leaves capacity unknown; fresh provider decides.
    assertEquals(
      await operatorCapacity(run.runId, "claude-code", optsAt(SESSION_C, tAtReset)),
      "unknown",
    );
    assertEquals(
      await toolCapacity(run.runId, "claude-code", optsAt(SESSION_C, tAtReset), {
        provider: () => Promise.resolve({ status: "unknown" }),
      }),
      "unknown",
    );
    assertEquals(
      await operatorCapacity(run.runId, "agy-claude-gpt", optsAt(SESSION_C, tAtReset)),
      "unknown",
    );
    // Provider still reports exhaustion -> stays exhausted; reconcile refuses.
    assertEquals(
      await toolCapacity(run.runId, "agy-claude-gpt", optsAt(SESSION_C, tAtReset), {
        provider: () => Promise.resolve({ status: "exhausted" }),
      }),
      "exhausted",
    );
    await assertRejects(() =>
      reconcileOperatorLimit(
        run.runId,
        "agy-claude-gpt",
        optsAt(SESSION_C, tAtReset),
        () => Promise.resolve({ status: "exhausted" }),
      )
    );
    // Unreadable balance -> stays unknown; reconcile refuses.
    assertEquals(
      await toolCapacity(run.runId, "agy-claude-gpt", optsAt(SESSION_C, tAtReset), {
        provider: () => Promise.resolve({ status: "unknown" }),
      }),
      "unknown",
    );
    await assertRejects(() =>
      reconcileOperatorLimit(
        run.runId,
        "agy-claude-gpt",
        optsAt(SESSION_C, tAtReset),
        () => Promise.resolve({ status: "unknown" }),
      )
    );
    // Fresh provider reports available at/after reset -> stale report never hides it; reconcile clears.
    assertEquals(
      await toolCapacity(run.runId, "agy-claude-gpt", optsAt(SESSION_C, tMinAfterReset), {
        provider: () => Promise.resolve({ status: "available" }),
      }),
      "available",
    );
    await reconcileOperatorLimit(
      run.runId,
      "agy-claude-gpt",
      optsAt(SESSION_C, tMinAfterReset),
      () => Promise.resolve({ status: "available" }),
    );
    assertEquals(
      await operatorCapacity(run.runId, "agy-claude-gpt", optsAt(SESSION_C, tMinAfterReset)),
      "none",
    );
    // Claude Code has no verified availability reader, so reconcile still refuses.
    await assertRejects(() =>
      reconcileOperatorLimit(
        run.runId,
        "claude-code",
        optsAt(SESSION_C, tMinAfterReset),
        () => Promise.resolve({ status: "available" }),
      )
    );
    // agy-gemini has a verified provider reader and reconciles independently after expiry.
    await fx.human(SESSION_C, "Gemini is out until Wednesday at 7 p.m. Eastern.", tMinAfterReset);
    const geminiOut = await challengeOperatorLimit(
      run.runId,
      "agy-gemini",
      optsAt(SESSION_C, tMinAfterReset),
    );
    await attestOperatorLimit(
      run.runId,
      "agy-gemini",
      geminiOut.digest,
      true,
      optsAt(SESSION_C, tMinAfterReset),
      { resetUntil: "2026-12-23T19:00", timeZone: "America/New_York" },
    );
    const tBeforeGeminiReset = new Date("2026-12-23T23:59:00.000Z");
    const tAtGeminiReset = new Date("2026-12-24T00:00:00.000Z");
    await assertRejects(() =>
      reconcileOperatorLimit(
        run.runId,
        "agy-gemini",
        optsAt(SESSION_C, tBeforeGeminiReset),
        () => Promise.resolve({ status: "available" }),
      )
    );
    await reconcileOperatorLimit(
      run.runId,
      "agy-gemini",
      optsAt(SESSION_C, tAtGeminiReset),
      () => Promise.resolve({ status: "available" }),
    );
    assertEquals(
      await operatorCapacity(run.runId, "agy-gemini", optsAt(SESSION_C, tAtGeminiReset)),
      "none",
    );
  }));

Deno.test("ambiguous local times and invalid resets are rejected while unambiguous ones resolve", () =>
  withDirectorFixture(async (fx) => {
    const sunday = new Date("2026-12-20T15:00:00.000Z");
    assertEquals(
      resolveResetTime("Tuesday at 7 p.m. Eastern", sunday).resetAt,
      "2026-12-23T00:00:00.000Z",
    );
    assertEquals(
      resolveResetTime("Tuesday at 7pm", sunday, "America/New_York").resetAt,
      "2026-12-23T00:00:00.000Z",
    );
    // Disambiguated DST fall-back times resolve to the two distinct instants.
    const beforeFallBack = new Date("2026-10-31T18:00:00.000Z");
    assertEquals(
      resolveResetTime("November 1, 2026 at 1:30 a.m. EDT", beforeFallBack).resetAt,
      "2026-11-01T05:30:00.000Z",
    );
    assertEquals(
      resolveResetTime("November 1, 2026 at 1:30 a.m. EST", beforeFallBack).resetAt,
      "2026-11-01T06:30:00.000Z",
    );

    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A, { now: () => beforeFallBack });
    const run = await startRun(EPIC_SCOPE, options);
    await fx.human(SESSION_A, "Claude Code is out until Nov 1 at 1:30am Eastern.", beforeFallBack);
    const challenge = await challengeOperatorLimit(run.runId, "claude-code", options);

    const ambiguousInputs = [
      { resetUntil: "November 1, 2026 at 1:30 a.m. Eastern" }, // DST fall-back overlap
      { resetUntil: "2026-11-01T01:30", timeZone: "America/New_York" }, // DST fall-back overlap
      { resetUntil: "March 14, 2027 at 2:30 a.m. Eastern" }, // DST spring-forward gap (2nd Sunday in March 2027)
      { resetUntil: "Tuesday at 7 Eastern" }, // missing AM/PM
      { resetUntil: "Tuesday at 7:00 Eastern" }, // missing AM/PM
      { resetUntil: "Tuesday evening Eastern" }, // vague time
      { resetUntil: "Tuesday Eastern" }, // missing clock time
      { resetUntil: "Tuesday at 7 p.m." }, // missing time zone
      { resetUntil: "Tuesday at 7 p.m. CST" }, // ambiguous abbreviation
      { resetUntil: "next Tuesday at 7 p.m. Eastern" }, // ambiguous relative week
      { resetUntil: "Saturday at 7 p.m. Eastern" }, // same weekday as Saturday Oct 31
      { resetUntil: "Tuesday at midnight Eastern" }, // ambiguous midnight
      { resetUntil: "July 1, 2027 at 7 p.m. EST" }, // EST during EDT
      { resetUntil: "October 30, 2026 at 7 p.m. Eastern" }, // in the past
      { resetUntil: "Monday, November 1, 2026 at 7 p.m. Eastern" }, // wrong weekday
      { resetAt: "2026-11-02T00:00:00Z" }, // missing timeZone
      { timeZone: "America/New_York" }, // missing reset time
    ];
    for (const bad of ambiguousInputs) {
      await assertRejects(() =>
        attestOperatorLimit(run.runId, "claude-code", challenge.digest, true, options, bad)
      );
    }
    assertEquals(await operatorCapacity(run.runId, "claude-code", options), "none");
  }));

Deno.test("explicit correction clears or updates an active outage without affecting other allowances", () =>
  withDirectorFixture(async (fx) => {
    const t0 = new Date("2026-12-20T15:00:00.000Z");
    const tPlus2m = new Date("2026-12-20T15:02:00.000Z");
    const tPlus10m = new Date("2026-12-20T15:10:00.000Z");
    const opts = (time: Date) => fx.options(SESSION_A, { now: () => time });

    await fx.session(SESSION_A);
    const run = await startRun(EPIC_SCOPE, opts(t0));
    await fx.human(
      SESSION_A,
      "Claude Code and agy Claude are out until Tuesday at 7pm Eastern.",
      t0,
    );
    const c1 = await challengeOperatorLimit(run.runId, "claude-code", opts(t0));
    await attestOperatorLimit(run.runId, "claude-code", c1.digest, true, opts(t0), {
      resetUntil: "Tuesday at 7 p.m. Eastern",
    });
    const c2 = await challengeOperatorLimit(run.runId, "agy-claude-gpt", opts(t0));
    await attestOperatorLimit(run.runId, "agy-claude-gpt", c2.digest, true, opts(t0), {
      resetUntil: "Tuesday at 7 p.m. Eastern",
    });

    // Cannot correct with the same message that reported the outage.
    await assertRejects(() =>
      correctOperatorLimit(run.runId, "claude-code", c1.digest, { corrected: true }, opts(t0))
    );

    // Explicit correction in a newer message clears claude-code only.
    await fx.human(SESSION_A, "Correction: Claude Code is not out; only agy Claude is.", tPlus2m);
    const c3 = await challengeOperatorLimit(run.runId, "claude-code", opts(tPlus2m));
    const cleared = await correctOperatorLimit(
      run.runId,
      "claude-code",
      c3.digest,
      { corrected: true },
      opts(tPlus2m),
    );
    assertEquals(cleared.status, "cleared");
    assertEquals(await operatorCapacity(run.runId, "claude-code", opts(tPlus2m)), "none");
    assertEquals(await operatorCapacity(run.runId, "agy-claude-gpt", opts(tPlus2m)), "exhausted");

    // Explicit correction with available: true grants at most 5 minutes and never beats provider exhaustion.
    await fx.human(SESSION_A, "Correction: agy Claude actually has capacity now.", tPlus2m);
    const c4 = await challengeOperatorLimit(run.runId, "agy-claude-gpt", opts(tPlus2m));
    const corrected = await correctOperatorLimit(
      run.runId,
      "agy-claude-gpt",
      c4.digest,
      { corrected: true, available: true },
      opts(tPlus2m),
    );
    assertEquals(corrected.status, "available");
    assertEquals(await operatorCapacity(run.runId, "agy-claude-gpt", opts(tPlus2m)), "available");
    assertEquals(
      await toolCapacity(run.runId, "agy-claude-gpt", opts(tPlus2m), {
        provider: () => Promise.resolve({ status: "exhausted" }),
      }),
      "exhausted",
    );
    // Never extended to the old Tuesday outage deadline: expires after 5 minutes.
    assertEquals(await operatorCapacity(run.runId, "agy-claude-gpt", opts(tPlus10m)), "unknown");
    assertEquals(
      await toolCapacity(run.runId, "agy-claude-gpt", opts(tPlus10m), {
        provider: () => Promise.resolve({ status: "available" }),
      }),
      "available",
    );
  }));

Deno.test("older saved report without a reset time does not acquire one on resume and restart never resets clocks", () =>
  withDirectorFixture(async (fx) => {
    const t0 = new Date("2026-12-20T15:00:00.000Z");
    const tPlus2m = new Date("2026-12-20T15:02:00.000Z");
    const tPlus6m = new Date("2026-12-20T15:06:00.000Z");

    await fx.session(SESSION_A);
    const optsA = (time: Date) => fx.options(SESSION_A, { now: () => time });
    const run = await startRun(EPIC_SCOPE, optsA(t0));

    // Even if the original message text mentions a date, an older saved record lacking resetAt
    // must keep its 5-minute lifetime and never acquire a resetAt on resume.
    await fx.human(SESSION_A, "Claude Code is out until Tuesday at 7 p.m. Eastern.", t0);
    const challenge = await challengeOperatorLimit(run.runId, "claude-code", optsA(t0));
    await updateRun(
      run.runId,
      (record) => ({
        ...record,
        operatorLimits: [{
          allowance: "claude-code",
          sessionId: challenge.sessionId,
          messageId: challenge.messageId,
          digest: challenge.digest,
          observedAt: challenge.observedAt,
        }],
      }),
      optsA(t0),
    );

    // Restart into SESSION_B at +2 minutes.
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`, tPlus2m);
    const optsB = (time: Date) => fx.options(SESSION_B, { now: () => time });
    const resumed = await resumeAndReconcile(
      run.runId,
      {
        discover: discoverWithLabels(["Terra"]),
        plan: () =>
          Promise.resolve({
            places: 1,
            active: [],
            manual: [],
            choices: {},
            contributors: {},
            reviewerSlots: {},
          }),
        queue: { inspect: () => Promise.reject(new Error("unexpected PR")) },
        inspect: () => Promise.resolve({ worker: "stopped", worktree: "none" }),
      },
      optsB(tPlus2m),
    );
    assertEquals(resumed.kind, "reconciled");
    if (resumed.kind !== "reconciled") throw new Error("expected reconciled");
    assertEquals(resumed.operatorLimits, [{
      allowance: "claude-code",
      tool: "claude-code",
      kind: "exhausted",
      status: "exhausted",
      observedAt: t0.toISOString(),
    }]);
    const saved = await readRun(run.runId, optsB(tPlus2m));
    assert("record" in saved);
    const stored = (saved.record.operatorLimits as Array<Record<string, unknown>>)[0];
    assertEquals(stored.resetAt, undefined);
    assertEquals(stored.timeZone, undefined);

    // Still exhausted at +2m (within original 5 min), expired at +6m (4 min after restart!).
    assertEquals(await operatorCapacity(run.runId, "claude-code", optsB(tPlus2m)), "exhausted");
    assertEquals(await operatorCapacity(run.runId, "claude-code", optsB(tPlus6m)), "unknown");
  }));

Deno.test("availability report is session-bound, never hides fresh provider readings, and preserves other verified planning decisions", () =>
  withDirectorFixture(async (fx) => {
    const t0 = new Date("2026-12-20T15:00:00.000Z");
    const tPlus2m = new Date("2026-12-20T15:02:00.000Z");
    const tPlus6m = new Date("2026-12-20T15:06:00.000Z");
    const optsA = (time: Date) => fx.options(SESSION_A, { now: () => time });

    await fx.session(SESSION_A);
    const run = await startRun(EPIC_SCOPE, optsA(t0));

    // Record availability reports for claude-code (no provider reader) and agy-gemini (has provider).
    await fx.human(SESSION_A, "Claude Code and Gemini both have capacity right now.", t0);
    const cClaude = await challengeOperatorLimit(run.runId, "claude-code", optsA(t0));
    await attestOperatorAvailability(run.runId, "claude-code", cClaude.digest, true, optsA(t0));
    const cGemini = await challengeOperatorLimit(run.runId, "agy-gemini", optsA(t0));
    await attestOperatorAvailability(run.runId, "agy-gemini", cGemini.digest, true, optsA(t0));

    // Corrupting an availability report with a resetAt fails closed even if provider is available.
    await updateRun(
      run.runId,
      (record) => ({
        ...record,
        operatorLimits: (record.operatorLimits as Array<Record<string, unknown>>).map((item) =>
          item.allowance === "agy-gemini"
            ? { ...item, resetAt: "2026-12-23T00:00:00.000Z", timeZone: "America/New_York" }
            : item
        ),
      }),
      optsA(t0),
    );
    assertEquals(
      await toolCapacity(run.runId, "agy-gemini", optsA(t0), {
        provider: () => Promise.resolve({ status: "available" }),
      }),
      "unknown",
    );
    // Restore valid availability reports.
    await updateRun(
      run.runId,
      (record) => ({
        ...record,
        operatorLimits: (record.operatorLimits as Array<Record<string, unknown>>).map((item) => {
          const { resetAt: _r, timeZone: _z, ...clean } = item;
          return clean;
        }),
      }),
      optsA(t0),
    );

    // At t0, attest a plan covering two issues: 2355 (Terra on codex) and 2356 (Opus on claude-code).
    const discover = async (scope: Parameters<ReturnType<typeof discoverWithLabels>>[0]) => {
      const base = await discoverWithLabels(["Terra"])(scope);
      const root = base.issues[0];
      const first = base.issues[1];
      const second = {
        ...first,
        ref: { repo: EPIC_SCOPE.repository, number: 2356 },
        labels: ["Opus"],
      };
      return {
        ...base,
        selected: [root, first, second],
        issues: [root, first, second],
        children: [...base.children, { parent: root.ref, child: second.ref }],
        dependencyClear: [first, second],
      };
    };
    const makeOptions = (time: Date) => ({
      director: optsA(time),
      discover,
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: async (id: string, dirOpts: Parameters<typeof planningCapacities>[1]) => {
          const [claude, gemini] = await Promise.all([
            inspectOperatorCapacity(id, "claude-code", dirOpts),
            inspectOperatorCapacity(id, "agy-gemini", dirOpts),
          ]);
          return {
            codex: { status: "available" as const, remaining: [0.9, 0.9] },
            "claude-code": {
              status: claude.status === "available" ? "available" as const : "unknown" as const,
              remaining: [],
            },
            "agy-gemini": {
              // Fresh provider balance is available; stale availability report must not hide it.
              status: gemini.invalid ? "unknown" as const : "available" as const,
              remaining: [0.8, 0.8],
            },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          };
        },
      },
      toolCapacity: (allowance: "codex" | "claude-code" | "agy-gemini" | "agy-claude-gpt") =>
        toolCapacity(run.runId, allowance, optsA(time), {
          provider: (name) =>
            Promise.resolve({
              status: name === "codex" || name === "agy-gemini" ? "available" : "unknown",
            }),
        }),
      reviewRanks: () => Promise.resolve({ terra: 1, opus: 2, astra: 3 }),
    });

    const planChallenge = await directorCommand(["challenge-plan", run.runId], makeOptions(t0)) as {
      digest: string;
    };
    const choices = [
      {
        key: `${EPIC_SCOPE.repository.toLowerCase()}#2355`,
        worker: "gpt-6.1-terra",
        tool: "codex",
        effort: "high",
        reviewer: "Astra",
        minutes: 20,
        uncertain: false,
        fitsCapacity: true,
      },
      {
        key: `${EPIC_SCOPE.repository.toLowerCase()}#2356`,
        worker: "claude-opus-5-5",
        tool: "claude-code",
        effort: "high",
        reviewer: "Astra",
        minutes: 30,
        uncertain: false,
        fitsCapacity: true,
      },
    ];
    await directorCommand(["attest-plan", run.runId], {
      ...makeOptions(t0),
      assessmentInput: {
        digest: planChallenge.digest,
        places: 2,
        minimums: { codex: 0.1, "agy-gemini": 0.1 },
        choices,
      },
    });

    // At t0, Astra has one review slot so the longer verified Opus task (#2356) is the candidate.
    const initialPlan = await directorCommand(["plan", run.runId], makeOptions(t0)) as Array<{
      key: string;
      status: string;
    }>;
    assertEquals(
      initialPlan.map((row) => [row.key, row.status]),
      [
        [`${EPIC_SCOPE.repository.toLowerCase()}#2356`, "candidate"],
        [`${EPIC_SCOPE.repository.toLowerCase()}#2355`, "waiting"],
      ],
    );

    // After 6 minutes: both availability reports expired!
    // - agy-gemini automatically refreshes from fresh provider -> still available.
    // - claude-code has no fresh balance -> #2356 is held (waiting), while #2355's verified codex
    //   decision is kept and advances to candidate without discarding the plan!
    assertEquals(
      await toolCapacity(run.runId, "agy-gemini", optsA(tPlus6m), {
        provider: () => Promise.resolve({ status: "available" }),
      }),
      "available",
    );
    assertEquals(
      await toolCapacity(run.runId, "claude-code", optsA(tPlus6m), {
        provider: () => Promise.resolve({ status: "unknown" }),
      }),
      "unknown",
    );
    const refreshedPlan = await directorCommand(["plan", run.runId], makeOptions(tPlus6m)) as Array<
      {
        key: string;
        status: string;
      }
    >;
    assertEquals(
      refreshedPlan.map((row) => [row.key, row.status]),
      [
        [`${EPIC_SCOPE.repository.toLowerCase()}#2355`, "candidate"],
        [`${EPIC_SCOPE.repository.toLowerCase()}#2356`, "waiting"],
      ],
    );

    // Even within 5 minutes (+2m), restarting into SESSION_B expires SESSION_A's availability report
    // without hiding fresh provider readings in SESSION_B.
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`, tPlus2m);
    const optsB = fx.options(SESSION_B, { now: () => tPlus2m });
    const resumed = await resumeAndReconcile(
      run.runId,
      {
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
        queue: { inspect: () => Promise.reject(new Error("unexpected PR")) },
        inspect: () => Promise.resolve({ worker: "stopped", worktree: "none" }),
      },
      optsB,
    );
    assertEquals(resumed.kind, "reconciled");
    assertEquals(await operatorCapacity(run.runId, "claude-code", optsB), "unknown");
    assertEquals(
      await toolCapacity(run.runId, "agy-gemini", optsB, {
        provider: () => Promise.resolve({ status: "available" }),
      }),
      "available",
    );
  }));

Deno.test("recovery holds active work and fails closed if original report evidence disappears", () =>
  withDirectorFixture(async (fx) => {
    const t0 = new Date("2026-12-20T15:00:00.000Z");
    const tPlus10m = new Date("2026-12-20T15:10:00.000Z");

    await fx.session(SESSION_A);
    const optsA = fx.options(SESSION_A, { now: () => t0 });
    const run = await startRun(EPIC_SCOPE, optsA);
    await claimAssignment(
      run.runId,
      {
        repository: EPIC_SCOPE.repository,
        number: 2355,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
      },
      optsA,
    );
    await fx.human(SESSION_A, "Gemini is out until Tuesday at 7 p.m. Eastern.", t0);
    const challenge = await challengeOperatorLimit(run.runId, "agy-gemini", optsA);
    await attestOperatorLimit(run.runId, "agy-gemini", challenge.digest, true, optsA, {
      resetUntil: "Tuesday at 7 p.m. Eastern",
    });

    // Delete SESSION_A's rollout before restarting in SESSION_B.
    await Deno.remove(fx.sessionPath(SESSION_A));
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`, tPlus10m);
    const optsB = fx.options(SESSION_B, { now: () => tPlus10m });

    const resumed = await resumeAndReconcile(
      run.runId,
      {
        discover: discoverWithLabels(["Neon"]),
        plan: () =>
          Promise.resolve({
            places: 1,
            active: [],
            manual: [],
            choices: {},
            contributors: {},
            reviewerSlots: {},
          }),
        queue: { inspect: () => Promise.reject(new Error("unexpected PR")) },
        inspect: () => Promise.resolve({ worker: "stopped", worktree: "none" }),
      },
      optsB,
    );
    assertEquals(resumed.kind, "reconciled");
    if (resumed.kind !== "reconciled") throw new Error("expected reconciled");
    assertEquals(resumed.operatorLimits[0].status, "unverified");
    assert(resumed.record.recoveryHolds?.includes(`${EPIC_SCOPE.repository}#2355`.toLowerCase()));
    // Unverified report fails closed even when provider reports available.
    assertEquals(
      await toolCapacity(run.runId, "agy-gemini", optsB, {
        provider: () => Promise.resolve({ status: "available" }),
      }),
      "unknown",
    );
  }));

Deno.test("dated outage keeps Opus->Neon fallback plan valid past five minutes and reassesses at reset", () =>
  withDirectorFixture(async (fx) => {
    const t0 = new Date("2026-12-20T15:00:00.000Z");
    const tPlus6m = new Date("2026-12-20T15:06:00.000Z");
    const tMinBeforeReset = new Date("2026-12-22T23:59:00.000Z");
    const tAtReset = new Date("2026-12-23T00:00:00.000Z");
    const opts = (time: Date) => fx.options(SESSION_A, { now: () => time });

    await fx.session(SESSION_A);
    const run = await startRun(EPIC_SCOPE, opts(t0));
    await fx.human(SESSION_A, "Claude Code is out until Tuesday at 7 p.m. Eastern.", t0);
    const limitChallenge = await challengeOperatorLimit(run.runId, "claude-code", opts(t0));
    await attestOperatorLimit(run.runId, "claude-code", limitChallenge.digest, true, opts(t0), {
      resetUntil: "Tuesday at 7 p.m. Eastern",
    });

    const makeOptions = (time: Date) => ({
      director: opts(time),
      discover: discoverWithLabels(["Opus"]),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: async (id: string, dirOpts: Parameters<typeof planningCapacities>[1]) => {
          const claude = await inspectOperatorCapacity(id, "claude-code", dirOpts);
          return {
            codex: { status: "available" as const, remaining: [0.9, 0.9] },
            "claude-code": {
              status: claude.status === "exhausted" ? "exhausted" as const : "unknown" as const,
              remaining: [],
            },
            "agy-gemini": { status: "available" as const, remaining: [0.8, 0.7] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          };
        },
      },
      toolCapacity: (allowance: "codex" | "claude-code" | "agy-gemini" | "agy-claude-gpt") =>
        toolCapacity(run.runId, allowance, opts(time), {
          provider: (name) =>
            Promise.resolve({
              status: name === "codex" || name === "agy-gemini" ? "available" : "unknown",
            }),
        }),
      reviewRanks: () => Promise.resolve({ neon: 2, astra: 2 }),
    });

    const planChallenge = await directorCommand(["challenge-plan", run.runId], makeOptions(t0)) as {
      digest: string;
    };
    await directorCommand(["attest-plan", run.runId], {
      ...makeOptions(t0),
      assessmentInput: {
        digest: planChallenge.digest,
        places: 2,
        minimums: { codex: 0.1, "agy-gemini": 0.2 },
        choices: [{
          key: `${EPIC_SCOPE.repository.toLowerCase()}#2355`,
          worker: "gemini-4-neon-high",
          tool: "agy",
          effort: "high",
          reviewer: "Astra",
          minutes: 60,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
    });

    // Past five minutes and one minute before reset: Neon fallback remains active!
    for (const time of [tPlus6m, tMinBeforeReset]) {
      const [planned] = await directorCommand(["plan", run.runId], makeOptions(time)) as Array<{
        status: string;
        choice?: { worker: string };
      }>;
      assertEquals([planned.status, planned.choice?.worker], ["candidate", "gemini-4-neon-high"]);
    }

    // At the stated reset, Claude Code capacity becomes unknown and the plan requires reassessment.
    await assertRejects(
      () => directorCommand(["plan", run.runId], makeOptions(tAtReset)),
      Error,
      "reassess",
    );
  }));
