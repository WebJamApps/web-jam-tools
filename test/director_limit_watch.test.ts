import { assertEquals } from "@std/assert";
import { readClaudeRecord } from "../src/director/claude_session.ts";
import {
  claudeLimitEvent,
  coordinatorAlert,
  limitEvent,
  watchCoordinatorLimit,
} from "../src/director/limit_watch.ts";
import { startOrResumeRun, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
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

/** How Claude Code saves a usage limit: an error reply that no model wrote. */
const limited = (
  claude: ClaudeSession,
  timestamp: string,
  text = "You've hit your session limit · resets 3pm (America/New_York)",
  extra: Record<string, unknown> = {},
) =>
  claude.reply(undefined, {
    timestamp,
    error: "rate_limit",
    isApiErrorMessage: true,
    message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text }] },
    ...extra,
  });

Deno.test("a Claude Code coordinator's limit is saved and shown once, across a restart and replay", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const started = new Date("2026-12-18T12:00:00.000Z");
    const run = await startRun(EPIC_SCOPE, claude.options({ now: () => started }));
    let displays = 0;
    const options = claude.options();
    const watch = (sleep: () => Promise<void>, fail = false) =>
      watchCoordinatorLimit(run.runId, {
        stateDir: options.stateDir,
        env: options.env,
        intervalMs: 1000,
        sleep,
        display: () =>
          fail ? Promise.reject(new Error("no terminal")) : Promise.resolve(void displays++),
      });
    // The laptop alert fails, and then the watcher itself stops.
    let polls = 0;
    const stopped = await watch(async () => {
      if (++polls === 1) return void await limited(claude, "2026-12-18T17:00:00.000Z");
      throw new Error("watcher stopped");
    }, true).catch((error) => error.message);
    assertEquals([stopped, displays], ["watcher stopped", 0]);
    const saved = async () => {
      const read = await readRun(run.runId, options);
      if (!("record" in read)) throw new Error("missing run");
      return read.record;
    };
    assertEquals((await saved()).status, "paused");
    const unexpected = () => Promise.reject(new Error("still polling"));
    assertEquals([await watch(unexpected), displays], ["recorded", 1]);
    assertEquals([await watch(unexpected), displays], ["stopped", 1]);
    assertEquals(
      (await saved()).coordinatorAlerts?.map((alert) => [alert.observedAt, alert.resetAt]),
      [["2026-12-18T17:00:00.000Z", "2026-12-18T20:00:00.000Z"]],
    );
  }));

Deno.test("only the limit that ended a Claude Code session's newest reply counts", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    const env = claude.options().env!, at = "2026-12-18T17:00:00.000Z";
    let probes = 0;
    const event = async (exhausted = false) =>
      await claudeLimitEvent(
        (await readClaudeRecord(SESSION_A, env)).rows,
        SESSION_A,
        () => Promise.resolve((probes++, exhausted)),
      );
    // A model or a person can write the same words.
    await claude.say("You've hit your session limit · resets 3pm (America/New_York)");
    await claude.reply([{ type: "text", text: "You've hit your session limit" }]);
    assertEquals(await event(true), undefined);
    await limited(claude, at, undefined, { isSidechain: true });
    assertEquals(await event(true), undefined);
    await limited(claude, at, "API Error: Overloaded", { error: "server_error" });
    assertEquals([await event(true), probes], [undefined, 0]);
    // Unfamiliar wording counts only when a usage window is empty.
    await limited(claude, at, "Request rejected");
    assertEquals([await event(), probes], [undefined, 1]);
    assertEquals((await event(true))?.observedAt, at);
    for (
      const [text, resetAt] of [
        [
          "You’ve hit your weekly limit · resets Dec 21, 3:30pm (America/New_York)",
          "2026-12-21T20:30:00.000Z",
        ],
        ["You've hit your Opus limit · resets soon", undefined],
        ["You're out of extra usage · resets 1am (UTC)", "2026-12-19T01:00:00.000Z"],
      ]
    ) {
      await limited(claude, at, text);
      const found = await event();
      assertEquals([found?.sessionId, found?.resetAt], [SESSION_A, resetAt], text);
      assertEquals((await event())?.id, found?.id);
    }
    assertEquals(probes, 2);
    await claude.say("Continue");
    await claude.reply();
    assertEquals(await event(true), undefined);
  }));

for (const tool of ["codex", "claude-code"] as const) {
  Deno.test(`a failed laptop alert does not hold back or repeat the phone alert (${tool})`, () =>
    withDirectorFixture(async (fx) => {
      const claude = new ClaudeSession(fx, SESSION_A);
      const started = new Date("2026-12-18T12:00:00.000Z");
      const at = "2026-12-18T17:00:00.000Z";
      if (tool === "codex") await fx.session(SESSION_A);
      else await claude.start("epic 2352");
      const options = tool === "codex"
        ? fx.options(SESSION_A, { now: () => started })
        : claude.options({ now: () => started });
      const run = await startRun(EPIC_SCOPE, options);
      if (tool === "claude-code") await limited(claude, at);
      const codexLimit = JSON.stringify({
        type: "event_msg",
        timestamp: at,
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 100, resets_at: Date.parse("2026-12-18T20:00:00Z") / 1000 },
            secondary: null,
          },
        },
      });
      const sent: string[] = [];
      let laptop = false, phone = false;
      const channels = coordinatorAlert(run.runId, tool, {
        local: (message) => {
          sent.push(/Claude Code|Codex/.exec(message)![0]);
          return laptop ? Promise.resolve() : Promise.reject(new Error("no terminal"));
        },
        phone: (name) => {
          sent.push(name);
          return phone ? Promise.resolve() : Promise.reject(new Error("no network"));
        },
      });
      // Each call is a new watcher. It stops at its second wait, so it tries the alert twice.
      const watch = () => {
        let waits = 0;
        return watchCoordinatorLimit(run.runId, {
          stateDir: options.stateDir,
          env: options.env,
          now: () => new Date(at),
          intervalMs: 1000,
          ...(tool === "codex" ? { readSession: () => Promise.resolve(codexLimit) } : {}),
          sleep: () => ++waits < 2 ? Promise.resolve() : Promise.reject(new Error("stopped")),
          ...channels,
        }).catch((error) => error.message);
      };
      const saved = async () => {
        const read = await readRun(run.runId, options);
        if (!("record" in read)) throw new Error("missing run");
        assertEquals([read.record.status, read.record.coordinatorAlerts?.length], ["paused", 1]);
        const { phonedAt, displayedAt } = read.record.coordinatorAlerts![0];
        return [typeof phonedAt, typeof displayedAt];
      };
      const name = tool === "codex" ? "Codex" : "Claude Code";
      // A phone that could not be reached is tried again with the laptop.
      assertEquals([await watch(), sent.splice(0)], ["stopped", [tool, name, tool, name]]);
      assertEquals(await saved(), ["undefined", "undefined"]);
      phone = true;
      assertEquals([await watch(), sent.splice(0)], ["stopped", [tool, name, name]]);
      assertEquals(await saved(), ["string", "undefined"]);
      laptop = true;
      assertEquals([await watch(), sent.splice(0)], ["recorded", [name]]);
      assertEquals(await saved(), ["string", "string"]);
      assertEquals([await watch(), sent], ["stopped", []]);
    }));
}
