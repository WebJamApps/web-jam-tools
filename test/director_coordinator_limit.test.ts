import { assertEquals, assertRejects } from "@std/assert";
import { captureCoordinatorLimit } from "../src/director/coordinator_limit.ts";
import { readRun } from "../src/director/store.ts";
import { claimAssignment, startRun } from "../src/director/run.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

Deno.test("a local observer saves and reports a coordinator limit once while workers remain owned", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A, { now: () => new Date("2026-12-18T12:00:00.000Z") });
    const run = await startRun(EPIC_SCOPE, options);
    await claimAssignment(run.runId, {
      repository: EPIC_SCOPE.repository,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, options);
    const event = {
      id: "limit-1",
      sessionId: SESSION_A,
      observedAt: "2026-12-18T12:01:00.000Z",
      resetAt: "2026-12-18T13:00:00.000Z",
    };
    let displays = 0, failDisplay = true;
    const detached = {
      stateDir: options.stateDir,
      display: () => {
        if (failDisplay) return Promise.reject(new Error("terminal unavailable"));
        displays++;
        return Promise.resolve();
      },
    };
    await assertRejects(() => captureCoordinatorLimit(run.runId, undefined, detached));
    await assertRejects(() =>
      captureCoordinatorLimit(
        run.runId,
        () => Promise.resolve({ ...event, sessionId: SESSION_B }),
        detached,
      )
    );
    await assertRejects(() =>
      captureCoordinatorLimit(run.runId, () => Promise.resolve(event), detached)
    );
    const pending = await readRun(run.runId, detached);
    if (!("record" in pending)) throw new Error("missing run");
    assertEquals(pending.record.status, "paused");
    assertEquals(pending.record.coordinatorAlerts?.[0].displayedAt, undefined);
    failDisplay = false;
    assertEquals(
      await captureCoordinatorLimit(run.runId, () => Promise.resolve(event), detached),
      "recorded",
    );
    assertEquals(
      await captureCoordinatorLimit(run.runId, () => Promise.resolve(event), detached),
      "already-recorded",
    );
    const saved = await readRun(run.runId, detached);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.status, "paused");
    assertEquals(saved.record.assignments[0].status, "intended");
    assertEquals(saved.record.coordinatorAlerts?.length, 1);
    assertEquals(saved.record.coordinatorAlerts?.[0].resetAt, event.resetAt);
    assertEquals(displays, 1);
    assertEquals(typeof saved.record.coordinatorAlerts?.[0].displayedAt, "string");
  }));
