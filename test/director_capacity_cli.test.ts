import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { planningCapacities } from "../src/director/plan_assessment.ts";
import { startRun } from "../src/director/run.ts";
import { toolCapacity } from "../src/director/tool_capacity.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("capacity commands bind reports to current evidence and provider exhaustion wins", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A), run = await startRun(EPIC_SCOPE, options);
    await fx.human(SESSION_A, "The named allowance is available for this work.");
    const args = [run.runId, "claude-code"];
    const challenge = await directorCommand(["challenge-limit", ...args], {
      director: options,
    }) as {
      digest: string;
    };
    await assertRejects(
      () =>
        directorCommand(["attest-availability", ...args], {
          director: options,
          assessmentInput: { digest: challenge.digest, available: false },
        }),
      Error,
      "structured availability",
    );
    assertEquals(
      await directorCommand(["attest-availability", ...args], {
        director: options,
        assessmentInput: { digest: challenge.digest, available: true },
      }),
      { recorded: true },
    );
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
    const codex = [run.runId, "codex"];
    await fx.human(SESSION_A, "The named allowance is exhausted.");
    const limit = await directorCommand(["challenge-limit", ...codex], { director: options }) as {
      digest: string;
    };
    assertEquals(
      await directorCommand(["attest-limit", ...codex], {
        director: options,
        assessmentInput: { digest: limit.digest, exhausted: true },
      }),
      { recorded: true },
    );
    assertEquals(
      await toolCapacity(run.runId, "codex", options, {
        provider: () => Promise.resolve({ status: "available" }),
      }),
      "exhausted",
    );
    await assertRejects(
      () =>
        directorCommand(["attest-availability", ...codex], {
          director: options,
          assessmentInput: { digest: limit.digest, available: true },
        }),
      Error,
      "reconciled",
    );
    const capacities = await planningCapacities(run.runId, options);
    assertEquals(capacities.codex.status, "exhausted");
    assertEquals(capacities["claude-code"].status, "available");
  }));

Deno.test("CLI attest-limit records resolved reset time, rejects ambiguous resets, and supports correct-limit", () =>
  withDirectorFixture(async (fx) => {
    const t0 = new Date("2026-12-20T15:00:00.000Z");
    const tPlus2m = new Date("2026-12-20T15:02:00.000Z");
    const tPlus10m = new Date("2026-12-20T15:10:00.000Z");
    const opts = (time: Date) => fx.options(SESSION_A, { now: () => time });

    await fx.session(SESSION_A);
    const run = await startRun(EPIC_SCOPE, opts(t0));
    await fx.human(SESSION_A, "Claude Code is out until Tuesday at 7 p.m. Eastern.", t0);
    const challenge = await directorCommand(["challenge-limit", run.runId, "claude-code"], {
      director: opts(t0),
    }) as { digest: string; tool: string };
    assertEquals(challenge.tool, "claude-code");

    // Availability command never accepts a reset deadline.
    await assertRejects(
      () =>
        directorCommand(["attest-availability", run.runId, "claude-code"], {
          director: opts(t0),
          assessmentInput: {
            digest: challenge.digest,
            available: true,
            resetUntil: "Tuesday at 7 p.m. Eastern",
          },
        }),
      Error,
      "structured availability",
    );

    // Ambiguous local time is refused.
    await assertRejects(
      () =>
        directorCommand(["attest-limit", run.runId, "claude-code"], {
          director: opts(t0),
          assessmentInput: {
            digest: challenge.digest,
            exhausted: true,
            resetUntil: "Tuesday evening Eastern",
          },
        }),
      Error,
      "ambiguous",
    );

    // Unambiguous relative time resolves and returns the display reset.
    const recorded = await directorCommand(["attest-limit", run.runId, "claude-code"], {
      director: opts(t0),
      assessmentInput: {
        digest: challenge.digest,
        exhausted: true,
        resetUntil: "Tuesday at 7 p.m. Eastern",
      },
    }) as {
      recorded: boolean;
      tool: string;
      allowance: string;
      timeZone: string;
      resetAt: string;
      displayReset: string;
    };
    assertEquals(recorded.recorded, true);
    assertEquals(recorded.tool, "claude-code");
    assertEquals(recorded.allowance, "claude-code");
    assertEquals(recorded.timeZone, "America/New_York");
    assertEquals(recorded.resetAt, "2026-12-23T00:00:00.000Z");

    // Still exhausted after 10 minutes.
    assertEquals(
      await toolCapacity(run.runId, "claude-code", opts(tPlus10m), {
        provider: () => Promise.resolve({ status: "unknown" }),
      }),
      "exhausted",
    );

    // Explicit correction via CLI clears the outage.
    await fx.human(SESSION_A, "Correction: Claude Code is back.", tPlus2m);
    const correctionChallenge = await directorCommand(
      ["challenge-limit", run.runId, "claude-code"],
      { director: opts(tPlus2m) },
    ) as { digest: string };
    assertEquals(
      await directorCommand(["correct-limit", run.runId, "claude-code"], {
        director: opts(tPlus2m),
        assessmentInput: { digest: correctionChallenge.digest, corrected: true },
      }),
      {
        corrected: true,
        allowance: "claude-code",
        tool: "claude-code",
        status: "cleared",
      },
    );
    assertEquals(
      await toolCapacity(run.runId, "claude-code", opts(tPlus2m), {
        provider: () => Promise.resolve({ status: "unknown" }),
      }),
      "unknown",
    );
  }));

Deno.test("CLI supports guarded original messageId re-challenge across intervening replies and deadline shortening via correct-limit", () =>
  withDirectorFixture(async (fx) => {
    const t0 = new Date("2026-12-20T15:00:00.000Z");
    const tPlus1m = new Date("2026-12-20T15:01:00.000Z");
    const tPlus2m = new Date("2026-12-20T15:02:00.000Z");
    const tPlus6m = new Date("2026-12-20T15:06:00.000Z");
    const opts = (time: Date) => fx.options(SESSION_A, { now: () => time });

    await fx.session(SESSION_A);
    const run = await startRun(EPIC_SCOPE, opts(t0));
    await fx.human(SESSION_A, "Claude Code is out until Tuesday at 7 p.m. Eastern.", t0);
    const initial = await directorCommand(["challenge-limit", run.runId, "claude-code"], {
      director: opts(t0),
    }) as { digest: string; messageId: string };

    await fx.human(SESSION_A, "Unrelated status question.", tPlus1m);
    const guarded = await directorCommand(
      ["challenge-limit", run.runId, "claude-code", initial.messageId],
      { director: opts(tPlus6m) },
    ) as { digest: string; messageId: string; interveningCount: number; interveningDigest: string };
    assertEquals(guarded.digest, initial.digest);
    assertEquals(guarded.interveningCount, 1);

    const saved = await directorCommand(["attest-limit", run.runId, "claude-code"], {
      director: opts(tPlus6m),
      assessmentInput: {
        digest: guarded.digest,
        exhausted: true,
        resetUntil: "Tuesday at 7 p.m. Eastern",
        messageId: guarded.messageId,
        interveningDigest: guarded.interveningDigest,
        noSupersedingCorrection: true,
      },
    }) as { recorded: boolean; resetAt: string };
    assertEquals(saved.recorded, true);
    assertEquals(saved.resetAt, "2026-12-23T00:00:00.000Z");

    // Shortening via correct-limit on a newer message succeeds.
    await fx.human(SESSION_A, "Correction: Claude Code resets Monday at 7 p.m. Eastern.", tPlus2m);
    const corrChallenge = await directorCommand(["challenge-limit", run.runId, "claude-code"], {
      director: opts(tPlus2m),
    }) as { digest: string };
    const shortened = await directorCommand(["correct-limit", run.runId, "claude-code"], {
      director: opts(tPlus2m),
      assessmentInput: {
        digest: corrChallenge.digest,
        corrected: true,
        resetUntil: "Monday at 7 p.m. Eastern",
      },
    }) as { corrected: boolean; status: string; resetAt: string };
    assertEquals(shortened.corrected, true);
    assertEquals(shortened.status, "exhausted");
    assertEquals(shortened.resetAt, "2026-12-22T00:00:00.000Z");
  }));
