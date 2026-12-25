import { assertEquals, assertRejects } from "@std/assert";
import { captureCoordinatorLimit, PHONE_ATTEMPTS } from "../src/director/coordinator_limit.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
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

Deno.test("a failed save neither repeats a delivered phone alert nor holds back the laptop", async () => {
  // Saves of a first alert: 1 the pause, 2 the phone attempt, 3 its result, 4 the laptop's result.
  const cases = [
    { fails: [2], first: ["laptop", "pending"], replay: ["phone", "recorded"] },
    { fails: [3], first: ["phone", "laptop", "recorded"], replay: ["already-recorded"] },
    { fails: [4], first: ["phone", "laptop", "disk full"], replay: ["laptop", "recorded"] },
    // Nothing after the attempt was saved: the repeat carries the same ID, so it replaces the first.
    {
      fails: [3, 4],
      first: ["phone", "laptop", "disk full"],
      replay: ["phone", "laptop", "recorded"],
    },
  ];
  for (const { fails, first, replay } of cases) {
    await withDirectorFixture(async (fixture) => {
      await fixture.session(SESSION_A);
      const options = fixture.options(SESSION_A, {
        now: () => new Date("2026-12-18T12:00:00.000Z"),
      });
      const run = await startRun(EPIC_SCOPE, options);
      const event = {
        id: "limit-1",
        sessionId: SESSION_A,
        observedAt: "2026-12-18T12:01:00.000Z",
      };
      let saves = 0;
      const calls: string[] = [], ids = new Set<string>();
      const capture = async (failing: number[]) => {
        const result = await captureCoordinatorLimit(run.runId, () => Promise.resolve(event), {
          stateDir: options.stateDir,
          beforeRename: () =>
            failing.includes(++saves) ? Promise.reject(new Error("disk full")) : Promise.resolve(),
          display: () => Promise.resolve(void calls.push("laptop")),
          phone: (id) => Promise.resolve(void (ids.add(id), calls.push("phone"))),
        }).catch((error) => /disk full/.exec(error.message)?.[0] ?? error.message);
        return [...calls.splice(0), result];
      };
      assertEquals(await capture(fails), first, `saves ${fails}`);
      assertEquals(await capture([]), replay, `replay after ${fails}`);
      assertEquals(await capture([]), ["already-recorded"]);
      assertEquals([...ids], [event.id]);
    });
  }
});

Deno.test("alerts saved before phone results were kept stay finished once they were shown", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A, { now: () => new Date("2026-12-18T12:00:00.000Z") });
    const run = await startRun(EPIC_SCOPE, options);
    const event = { id: "limit-1", sessionId: SESSION_A, observedAt: "2026-12-18T12:01:00.000Z" };
    const calls: string[] = [];
    const capture = async (saved: Record<string, string>) => {
      const read = await readRun(run.runId, options);
      if (!("record" in read)) throw new Error("missing run");
      await saveRecord({ ...read.record, coordinatorAlerts: [{ ...event, ...saved }] }, options);
      const result = await captureCoordinatorLimit(run.runId, () => Promise.resolve(event), {
        stateDir: options.stateDir,
        display: () => Promise.resolve(void calls.push("laptop")),
        phone: () => Promise.resolve(void calls.push("phone")),
      });
      return [...calls.splice(0), result];
    };
    assertEquals(await capture({ displayedAt: event.observedAt }), ["already-recorded"]);
    assertEquals(await capture({}), ["phone", "laptop", "recorded"]);
  }));

Deno.test("a phone attempt that could not be saved, and so was never sent, does not count", async () => {
  // A legacy record has no phone fields yet; its phone alert must not be lost either.
  for (const legacy of [false, true]) {
    await withDirectorFixture(async (fixture) => {
      await fixture.session(SESSION_A);
      const options = fixture.options(SESSION_A, {
        now: () => new Date("2026-12-18T12:00:00.000Z"),
      });
      const run = await startRun(EPIC_SCOPE, options);
      const event = {
        id: "limit-1",
        sessionId: SESSION_A,
        observedAt: "2026-12-18T12:01:00.000Z",
      };
      const saved = async () => {
        const read = await readRun(run.runId, options);
        if (!("record" in read)) throw new Error("missing run");
        return read.record;
      };
      if (legacy) await saveRecord({ ...await saved(), coordinatorAlerts: [event] }, options);
      let saves = 0, sent = 0, displays = 0;
      const capture = (failing?: number) => {
        saves = 0;
        return captureCoordinatorLimit(run.runId, () => Promise.resolve(event), {
          stateDir: options.stateDir,
          beforeRename: () =>
            ++saves === failing ? Promise.reject(new Error("disk full")) : Promise.resolve(),
          display: () => Promise.resolve(void displays++),
          phone: () =>
            ++sent < PHONE_ATTEMPTS ? Promise.reject(new Error("no network")) : Promise.resolve(),
        });
      };
      // The attempt is the second save of a new alert and the first of a legacy one.
      assertEquals(await capture(legacy ? 1 : 2), "pending");
      assertEquals([sent, displays], [0, 1]);
      assertEquals((await saved()).coordinatorAlerts?.[0].phoneAttempts, 0);
      for (let attempt = 1; attempt < PHONE_ATTEMPTS; attempt++) {
        assertEquals(await capture(), "pending");
      }
      assertEquals(await capture(), "recorded");
      const [alert] = (await saved()).coordinatorAlerts!;
      assertEquals([sent, displays, alert.phoneAttempts], [PHONE_ATTEMPTS, 1, PHONE_ATTEMPTS]);
      assertEquals([typeof alert.phonedAt, alert.phoneFailedAt], ["string", undefined]);
    });
  }
});
