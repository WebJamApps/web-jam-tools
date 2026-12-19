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
