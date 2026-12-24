import { assert, assertEquals, assertRejects } from "@std/assert";
import { claimAssignment, resumeRun, startRun, updateRun } from "../src/director/run.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  URGENT_SCOPE,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { invocationMatchesScope } from "../src/director/invocation.ts";

Deno.test("repository PR invocation binds both mode and repository", () => {
  const scope = { kind: "prs" as const, repository: "WebJamApps/web-jam-tools", goal: "PRs" };
  assertEquals(invocationMatchesScope("prs web-jam-tools", scope), true);
  assertEquals(invocationMatchesScope("prs WebJamApps/web-jam-tools", scope), true);
  assertEquals(invocationMatchesScope("prs other", scope), false);
  assertEquals(invocationMatchesScope("urgent issues web-jam-tools", scope), false);
  assertEquals(invocationMatchesScope("prs web-jam-tools", URGENT_SCOPE), false);
});

Deno.test("clear scope contradictions refuse while descriptive Epic requests stay available", () => {
  assertEquals(invocationMatchesScope("urgent issues web-jam-back", EPIC_SCOPE), false);
  assertEquals(invocationMatchesScope("urgent issues web-jam-tools", URGENT_SCOPE), false);
  assertEquals(invocationMatchesScope("urgent issues web-jam-back", URGENT_SCOPE), true);
  assertEquals(invocationMatchesScope("urgent issues web-jam-back label:bug", URGENT_SCOPE), false);
  assertEquals(
    invocationMatchesScope(
      "urgent issues https://github.com/WebJamApps/web-jam-back/issues?q=is%3Aissue",
      URGENT_SCOPE,
    ),
    false,
  );
  const filtered =
    "https://github.com/WebJamApps/web-jam-back/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra";
  assertEquals(invocationMatchesScope(filtered, URGENT_SCOPE), false);
  assertEquals(invocationMatchesScope(filtered, EPIC_SCOPE), false);
  assertEquals(invocationMatchesScope("epic #99", EPIC_SCOPE), false);
  assertEquals(invocationMatchesScope("epic 99", EPIC_SCOPE), false);
  assertEquals(invocationMatchesScope("epic #2352", EPIC_SCOPE), true);
  assertEquals(
    invocationMatchesScope("epic https://github.com/WebJamApps/web-jam-back/issues/99", EPIC_SCOPE),
    false,
  );
  assertEquals(
    invocationMatchesScope(
      "epic https://github.com/WebJamApps/web-jam-tools/issues/99",
      EPIC_SCOPE,
    ),
    false,
  );
  assertEquals(
    invocationMatchesScope(
      "epic https://github.com/WebJamApps/web-jam-tools/issues/2352",
      EPIC_SCOPE,
    ),
    true,
  );
  assertEquals(
    invocationMatchesScope("work on epic WebJamApps/web-jam-tools#2353", EPIC_SCOPE),
    false,
  );
  assertEquals(
    invocationMatchesScope("work on epic WebJamApps/web-jam-tools#2352", EPIC_SCOPE),
    true,
  );
  assertEquals(
    invocationMatchesScope(
      "work on that epic for the design-issue skill i cannot remember the number",
      EPIC_SCOPE,
    ),
    true,
  );
});

Deno.test("a direct urgent request cannot create an unrelated Epic run", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-back");
    await assertRejects(
      () => startRun(EPIC_SCOPE, fx.options(SESSION_A)),
      Error,
      "contradicts this run",
    );
    for (
      const [args, reason] of [
        ["epic #99", "contradicts this run"],
        [
          "epic https://github.com/WebJamApps/web-jam-back/issues/99",
          "names WebJamApps/web-jam-back",
        ],
      ]
    ) {
      await fx.invocation(SESSION_A, args);
      await assertRejects(
        () => startRun(EPIC_SCOPE, fx.options(SESSION_A)),
        Error,
        reason,
      );
    }
    await fx.invocation(
      SESSION_A,
      "work on that epic for the design-issue skill i cannot remember the number",
    );
    assertEquals((await startRun(EPIC_SCOPE, fx.options(SESSION_A))).scope, EPIC_SCOPE);
  }));

Deno.test("each human invocation owns one immutable run and a later call cannot reuse it", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const epic = await startRun(EPIC_SCOPE, fx.options(SESSION_A));
    assert(epic.coordinator.invocation?.messageId);
    await assertRejects(
      () => startRun(URGENT_SCOPE, fx.options(SESSION_A)),
      Error,
      "scope contradicts",
    );
    await fx.invocation(SESSION_A, "work on urgent issues");
    const urgent = await startRun(URGENT_SCOPE, fx.options(SESSION_A));
    assert(urgent.coordinator.invocation?.messageId !== epic.coordinator.invocation?.messageId);
    await assertRejects(
      () => updateRun(epic.runId, (record) => record, fx.options(SESSION_A)),
      Error,
      "does not own this run",
    );
    await assertRejects(
      () => resumeRun(epic.runId, fx.options(SESSION_A)),
      Error,
      "explicitly resume",
    );
    await fx.invocation(SESSION_A, `resume ${epic.runId}`);
    const resumed = await resumeRun(epic.runId, fx.options(SESSION_A));
    assert(resumed.kind === "resumed");
    assertEquals(resumed.record.coordinator.generation, 2);
    await fx.human(SESSION_A, "Please stop this run");
    await assertRejects(
      () =>
        claimAssignment(epic.runId, {
          repository: EPIC_SCOPE.repository,
          number: 123,
          skill: "fix-pr",
          worker: { tool: "codex", model: "gpt-6.1-terra" },
        }, fx.options(SESSION_A)),
      Error,
      "cancelled",
    );
    await fx.invocation(SESSION_A, `resume ${epic.runId}`);
    assertEquals((await resumeRun(epic.runId, fx.options(SESSION_A))).kind, "resumed");
  }));
