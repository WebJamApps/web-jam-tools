import { assertEquals } from "@std/assert";
import { limitEvent, watchCoordinatorLimit } from "../src/director/limit_watch.ts";
import { startOrResumeRun, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("independent watcher saves a verified local coordinator limit and alerts once", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const start = new Date("2026-12-18T12:00:00.000Z");
    const options = fx.options(SESSION_A, { now: () => start });
    const run = await startRun(EPIC_SCOPE, options);
    const now = new Date("2026-12-18T12:01:00.000Z");
    const row = {
      type: "event_msg",
      timestamp: now.toISOString(),
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 100, resets_at: Date.parse("2026-12-18T13:00:00Z") / 1000 },
          secondary: null,
        },
      },
    };
    const text = JSON.stringify(row);
    assertEquals((await limitEvent(text, SESSION_A, now))?.sessionId, SESSION_A);
    assertEquals(await limitEvent("{}", SESSION_A, now), undefined);
    let reads = 0, displays = 0;
    assertEquals(
      await watchCoordinatorLimit(run.runId, {
        stateDir: options.stateDir,
        now: () => now,
        intervalMs: 1000,
        readSession: () => Promise.resolve(++reads === 1 ? "{}" : text),
        sleep: () => Promise.resolve(),
        display: () => {
          displays++;
          return displays === 1
            ? Promise.reject(new Error("terminal unavailable"))
            : Promise.resolve();
        },
      }),
      "recorded",
    );
    const saved = await readRun(run.runId, options);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.status, "paused");
    assertEquals(saved.record.coordinatorAlerts?.length, 1);
    assertEquals(displays, 2);
  }));

Deno.test("each ownership of a run has one watcher, and a repeated request ends the old one", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    let polls = 0, ready = 0, second: string | undefined, third: string | undefined;
    const watch = (sleep: () => Promise<void>) =>
      watchCoordinatorLimit(run.runId, {
        stateDir: options.stateDir,
        intervalMs: 1000,
        readSession: () => Promise.resolve("{}"),
        ready: () => Promise.resolve(void ready++),
        sleep,
      });
    const unexpected = () => Promise.reject(new Error("A second watcher is polling"));
    const first = await watch(async () => {
      if (++polls > 1) throw new Error("The old watcher kept polling");
      second = await watch(unexpected);
      await fx.invocation(SESSION_A, "epic 2352 again");
      assertEquals((await startOrResumeRun(EPIC_SCOPE, options)).kind, "resumed");
      // The new ownership gets its own watcher although the old one has not stopped yet.
      third = await watch(unexpected).catch((error) => error.message);
    });
    assertEquals([first, second, third], ["stopped", "stopped", "A second watcher is polling"]);
    assertEquals(ready, 3);
  }));
