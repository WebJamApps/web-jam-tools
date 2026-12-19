import { assertEquals, assertRejects } from "@std/assert";
import {
  attestOperatorAvailability,
  attestOperatorLimit,
  challengeOperatorLimit,
  operatorCapacity,
  reconcileOperatorLimit,
} from "../src/director/operator_capacity.ts";
import { toolCapacity } from "../src/director/tool_capacity.ts";
import { startRun, updateRun } from "../src/director/run.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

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
