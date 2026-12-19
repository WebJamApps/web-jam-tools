import { assertEquals } from "@std/assert";
import { limitEvent, watchCoordinatorLimit } from "../src/director/limit_watch.ts";
import { startRun } from "../src/director/run.ts";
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
