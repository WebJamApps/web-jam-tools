import { assertEquals, assertRejects } from "@std/assert";
import { readClaudeRecord } from "../src/director/claude_session.ts";
import { PHONE_ATTEMPTS } from "../src/director/coordinator_limit.ts";
import {
  claudeLimitEvent,
  coordinatorAlert,
  limitEvent,
  showPhoneAlert,
  watchCoordinatorLimit,
} from "../src/director/limit_watch.ts";
import { startOrResumeRun, startRun } from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { fullWeek, installClaudeUsage } from "./support/claude_usage.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  SESSION_A,
  withDirectorFixture,
} from "./support/director_fixture.ts";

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

Deno.test("a full week confirms an ambiguous coordinator limit without inventing a reset", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const env = claude.env();
    await installClaudeUsage(env, fullWeek);
    const options = claude.options({ now: () => new Date("2026-12-29T12:00:00Z") }, env);
    const run = await startRun(EPIC_SCOPE, options);
    const at = "2026-12-29T17:00:00.000Z";
    let polls = 0;
    const result = await watchCoordinatorLimit(run.runId, {
      ...options,
      sleep: async () => {
        if (++polls > 1) throw new Error("Expected the limit on the first poll");
        await limited(claude, at, "Request rejected");
      },
      display: () => Promise.resolve(),
    });
    assertEquals(result, "recorded");
    const saved = await readRun(run.runId, options);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.coordinatorAlerts?.map((a) => [a.observedAt, a.resetAt]), [[
      at,
      undefined,
    ]]);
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

const AT = "2026-12-18T17:00:00.000Z";

/** A run whose coordinator reached its limit, and a watcher whose laptop and phone are simulated. */
async function interrupted(fx: DirectorFixture, tool: "codex" | "claude-code") {
  const claude = new ClaudeSession(fx, SESSION_A);
  const now = () => new Date("2026-12-18T12:00:00.000Z");
  if (tool === "codex") await fx.session(SESSION_A);
  else await claude.start("epic 2352");
  const options = tool === "codex" ? fx.options(SESSION_A, { now }) : claude.options({ now });
  const run = await startRun(EPIC_SCOPE, options);
  if (tool === "claude-code") await limited(claude, AT);
  const primary = { used_percent: 100, resets_at: Date.parse("2026-12-18T20:00:00Z") / 1000 };
  const codexLimit = JSON.stringify({
    type: "event_msg",
    timestamp: AT,
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary, secondary: null } },
  });
  const works = { laptop: false, phone: false };
  const sent: string[] = [], ids = new Set<string>();
  const channels = coordinatorAlert(run.runId, tool, {
    local: (message) => {
      const name = tool === "codex" ? "the Codex coordinator" : "the Claude Code coordinator";
      assertEquals(message.includes(name), true, message);
      sent.push(message.includes("phone could not be notified") ? "laptop: no phone" : "laptop");
      return works.laptop ? Promise.resolve() : Promise.reject(new Error("no terminal"));
    },
    phone: (name, id) => {
      assertEquals(name, tool);
      ids.add(id);
      sent.push("phone");
      return works.phone ? Promise.resolve() : Promise.reject(new Error("no network"));
    },
  });
  /** Start a new watcher, stop it after `polls` tries, and return its result and what it sent. */
  const watch = async (polls: number) => {
    let waits = 0;
    const result = await watchCoordinatorLimit(run.runId, {
      stateDir: options.stateDir,
      env: options.env,
      now: () => new Date(AT),
      intervalMs: 1000,
      ...(tool === "codex" ? { readSession: () => Promise.resolve(codexLimit) } : {}),
      sleep: () => ++waits < polls ? Promise.resolve() : Promise.reject(new Error("still trying")),
      ...channels,
    }).catch((error) => error.message);
    return [result, ...sent.splice(0)];
  };
  const saved = async () => {
    const read = await readRun(run.runId, options);
    if (!("record" in read)) throw new Error("missing run");
    return read.record;
  };
  return { run, options, works, ids, watch, saved };
}

for (const tool of ["codex", "claude-code"] as const) {
  Deno.test(`the laptop and phone alerts are retried separately across restarts (${tool})`, () =>
    withDirectorFixture(async (fx) => {
      const { works, ids, watch, saved } = await interrupted(fx, tool);
      const alert = async () => {
        const { status, coordinatorAlerts } = await saved();
        assertEquals([status, coordinatorAlerts?.length], ["paused", 1]);
        const { phoneAttempts, phonedAt, phoneFailedAt, displayedAt } = coordinatorAlerts![0];
        return [phoneAttempts, !!phonedAt, !!phoneFailedAt, !!displayedAt];
      };
      assertEquals(await watch(2), ["still trying", "phone", "laptop", "phone", "laptop"]);
      assertEquals(await alert(), [2, false, false, false]);
      // The laptop's success does not end the phone's retries.
      works.laptop = true;
      assertEquals(await watch(2), ["still trying", "phone", "laptop", "phone"]);
      assertEquals(await alert(), [4, false, false, true]);
      works.phone = true;
      assertEquals(await watch(1), ["recorded", "phone"]);
      assertEquals(await alert(), [5, true, false, true]);
      assertEquals(await watch(1), ["stopped"]);
      assertEquals(ids.size, 1);
    }));

  Deno.test(`a phone that works first is not notified again for the laptop (${tool})`, () =>
    withDirectorFixture(async (fx) => {
      const { works, watch } = await interrupted(fx, tool);
      works.phone = true;
      assertEquals(await watch(2), ["still trying", "phone", "laptop", "laptop"]);
      works.laptop = true;
      assertEquals(await watch(1), ["recorded", "laptop"]);
      assertEquals(await watch(1), ["stopped"]);
    }));

  Deno.test(`a phone that stays out of reach is given up, and the laptop says so (${tool})`, () =>
    withDirectorFixture(async (fx) => {
      const { works, watch, saved } = await interrupted(fx, tool);
      works.laptop = true;
      const phones = Array(PHONE_ATTEMPTS - 1).fill("phone");
      assertEquals(await watch(9), ["recorded", "phone", "laptop", ...phones, "laptop: no phone"]);
      const [alert] = (await saved()).coordinatorAlerts!;
      assertEquals([alert.phoneAttempts, alert.phonedAt], [PHONE_ATTEMPTS, undefined]);
      assertEquals([typeof alert.phoneFailedAt, typeof alert.displayedAt], ["string", "string"]);
      works.phone = true;
      assertEquals(await watch(1), ["stopped"]);
    }));
}

Deno.test("an unfinished alert from before a resume does not hold up the next one", () =>
  withDirectorFixture(async (fx) => {
    const { options, works, watch, saved } = await interrupted(fx, "codex");
    const record = await saved();
    const old = { id: "old", sessionId: SESSION_A, observedAt: "2026-12-18T11:00:00.000Z" };
    await saveRecord({ ...record, coordinatorAlerts: [{ ...old, phoneAttempts: 1 }] }, options);
    works.laptop = works.phone = true;
    assertEquals(await watch(1), ["recorded", "phone", "laptop"]);
    assertEquals((await saved()).coordinatorAlerts?.map((item) => item.observedAt), [
      old.observedAt,
      AT,
    ]);
  }));

Deno.test("a replacement phone without a replacement display never reaches the real channels", () =>
  withDirectorFixture(async (fx) => {
    const { run, options } = await interrupted(fx, "codex");
    const phone = () => Promise.reject(new Error("the phone was used"));
    await assertRejects(
      () => watchCoordinatorLimit(run.runId, { stateDir: options.stateDir, phone }),
      Error,
      "needs a replacement display",
    );
  }));

Deno.test("the phone alert reports a failed launch, a skipped send and a failed send", () =>
  withDirectorFixture(async (fx) => {
    const script = `${fx.root}/alert.sh`, log = `${fx.root}/alert.log`;
    const alert = async (code: number, shell?: string) => {
      const line = `echo "$1 $2 $AGENT_ALERT_ID" >> '${log}'; exit ${code}`;
      await Deno.writeTextFile(script, line);
      return await showPhoneAlert("claude-code", "limit-1", script, shell)
        .then(() => "sent", (error) => error.message);
    };
    const failed = "The phone alert could not be sent";
    assertEquals(await alert(0, `${fx.root}/no-shell`), failed);
    assertEquals([await alert(3), await alert(1), await alert(0)], [failed, failed, "sent"]);
    assertEquals(await Deno.readTextFile(log), "claude prompt limit-1\n".repeat(3));
  }));
