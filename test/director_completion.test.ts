import { assertEquals, assertRejects } from "@std/assert";
import { completeIssueRun, startRun } from "../src/director/run.ts";
import { refreshDirectorDiscovery } from "../src/director/discovery_seam.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { directorCommand } from "../scripts/director.ts";

Deno.test("Epic completion requires fresh discovery and verification of each tracked issue", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    await refreshDirectorDiscovery(run.runId, discoverFixture, options);
    const queue = { inspect: () => Promise.reject(new Error("unexpected PR read")) };
    await assertRejects(() =>
      completeIssueRun(run.runId, discoverFixture, queue, () => Promise.resolve(true), options)
    );
    const done: typeof discoverFixture = async (scope) => {
      const snapshot = await discoverFixture(scope);
      const update = (item: typeof snapshot.issues[number]) =>
        item.epic ? item : { ...item, state: "closed" as const };
      return {
        ...snapshot,
        selected: snapshot.selected.map(update),
        issues: snapshot.issues.map(update),
        dependencyClear: [],
        selectedComplete: true,
      };
    };
    await assertRejects(() =>
      completeIssueRun(run.runId, done, queue, () => Promise.resolve(false), options)
    );
    assertEquals(
      (await completeIssueRun(run.runId, done, queue, () => Promise.resolve(true), options)).status,
      "complete",
    );
  }));

Deno.test("an issue run cannot complete while restart reconciliation is pending", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    await assertRejects(() => directorCommand(["resume", run.runId], { director: options }));
    const done: typeof discoverFixture = async (scope) => {
      const snapshot = await discoverFixture(scope);
      const close = (item: typeof snapshot.issues[number]) =>
        item.epic ? item : { ...item, state: "closed" as const };
      return {
        ...snapshot,
        selected: snapshot.selected.map(close),
        issues: snapshot.issues.map(close),
        dependencyClear: [],
        selectedComplete: true,
      };
    };
    await assertRejects(() =>
      completeIssueRun(
        run.runId,
        done,
        { inspect: () => Promise.reject(new Error("unexpected")) },
        () => Promise.resolve(true),
        options,
      )
    );
  }));
