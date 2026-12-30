import { availableUsage as display, fullWeek, installClaudeUsage } from "./support/claude_usage.ts";
import { emptyHistory } from "./fixtures/agent_messages.ts";
import { assert, assertEquals, assertObjectMatch, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { parseClaudeUsage, readClaudeCapacity } from "../src/director/claude_capacity.ts";
import { planningCapacities } from "../src/director/plan_assessment.ts";
import {
  claimAssignment,
  claimContinuation,
  confirmContinuation,
  recheckContinuation,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { toolCapacity } from "../src/director/tool_capacity.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";

const available = { status: "available" as const, remaining: [0.83, 0.97] };
const unknown = { status: "unknown" as const, remaining: [] };
const exhausted = { status: "exhausted", remaining: [1, 0] };
/** A moment at which both windows of `display` still have to reset. */
const SHOWN = new Date("2026-12-20T05:00:00Z");
function resets(minutes: number, dated: boolean): string {
  const reset = new Date(Date.now() + minutes * 60_000);
  const [hour, minute] = [reset.getUTCHours(), `${reset.getUTCMinutes()}`.padStart(2, "0")];
  const month = reset.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const day = dated ? `${month} ${reset.getUTCDate()}, ` : "";
  return `${day}${hour % 12 || 12}:${minute}${hour < 12 ? "am" : "pm"} (UTC)`;
}
const current = (session = resets(60, false), week = resets(2 * 1_440, true)) =>
  display.replace("2:30am (America/New_York)", session)
    .replace("Dec 22, 7pm (America/New_York)", week);
const bothResets = fullWeek.replace("0% used", "0% used\nResets 2:30am (America/New_York)");

Deno.test("only a full all-models week can explain an unused session with no reset", () => {
  assertObjectMatch(parseClaudeUsage(fullWeek), exhausted);
  assertObjectMatch(parseClaudeUsage(fullWeek.replace(/█.+100%/, "100%")), exhausted);
  assertObjectMatch(parseClaudeUsage(fullWeek.replace("0% used", "┃   0% used\n   ")), exhausted);
  assertObjectMatch(parseClaudeUsage(bothResets), exhausted);
  // The omitted session reset stays unknown even when the weekly reset is known.
  assertObjectMatch(parseClaudeUsage(fullWeek, new Date("2026-12-28T00:00:00Z")), {
    ...exhausted,
    resetAt: "2026-12-29T23:59:00.000Z",
    resetUnknown: true,
  });
  for (const usage of ["99% used", "101% used", "100% left", "100.0% used"]) {
    assertEquals(parseClaudeUsage(fullWeek.replace("100% used", usage)), unknown);
  }
  for (
    const warning of [
      "Refreshing usage…",
      "Failed to refresh",
      "Cached",
      "Sign in",
      "Trust this folder?",
    ]
  ) {
    assertEquals(parseClaudeUsage(fullWeek + "\n" + warning), unknown);
  }
  for (
    const bad of [
      fullWeek.replace("0% used", "1% used"),
      fullWeek.replace("0% used", "0% used\nResets unknown"),
      fullWeek.replace(/Resets .+/, ""),
      fullWeek.replace("all models", "Opus only"),
      fullWeek + "\nCurrent session",
      fullWeek.replace("Current session\n0% used\n", "").replace(
        "esc",
        "Current session\n0% used\nesc",
      ),
      fullWeek.replace("esc to close", ""),
    ]
  ) assertEquals(parseClaudeUsage(bad), unknown);
});

Deno.test("Claude /usage requires two unambiguous completed windows and ignores local activity", () => {
  assertEquals(parseClaudeUsage(display, SHOWN), {
    ...available,
    resetAt: "2026-12-20T07:29:00.000Z",
  });
  for (const used of ["17%", "3%"]) {
    assertEquals(parseClaudeUsage(display.replace(used, "100%")).status, "exhausted");
    for (const invalid of ["101%", "-1%", "1.5%", "?", "1% left"]) {
      assertEquals(parseClaudeUsage(display.replace(used, invalid)), unknown);
    }
  }
  for (
    const bad of [
      "",
      display + display,
      display.slice(0, 135),
      display.replace("all models", "Sonnet"),
      display.replace("Resets", ""),
      display.replace(/Resets .+/, "Resets unknown"),
      display + "\nRefreshing usage…",
      display + "\nFailed to refresh",
      "Trust this folder?\n" + display,
      display + "\nCurrent week (Opus only)",
    ]
  ) {
    assertEquals(parseClaudeUsage(bad), unknown);
  }
});

Deno.test("Claude /usage tells when the first of its windows resets, or that it cannot be told", () => {
  const at = (session: string, week: string, now: string) => {
    const { resetAt, resetUnknown } = parseClaudeUsage(
      display.replace("2:30am (America/New_York)", session)
        .replace("Dec 22, 7pm (America/New_York)", week),
      new Date(now),
    );
    return [resetAt, resetUnknown];
  };
  const [soon, later] = ["2:30am (America/New_York)", "Dec 22, 7pm (America/New_York)"];
  // The display rounds to the minute, so the reading ends one minute earlier.
  const cases: [string, string, string, string | undefined, true?][] = [
    [soon, later, "2026-12-20T05:00:00Z", "2026-12-20T07:29:00.000Z"],
    // The next day of that time zone, and a week that ends before the session does.
    [soon, later, "2026-12-20T03:00:00Z", "2026-12-20T07:29:00.000Z"],
    ["11pm (UTC)", later, "2026-12-22T22:00:00Z", "2026-12-22T22:59:00.000Z"],
    [
      "2am (America/New_York)",
      "Dec 22 at 11pm (America/New_York)",
      "2026-12-23T03:00:00Z",
      "2026-12-23T03:59:00.000Z",
    ],
    // Across the end of the year, and across a change of the clocks.
    ["11pm (UTC)", "Jan 1, 1am (UTC)", "2026-12-31T21:00:00Z", "2026-12-31T22:59:00.000Z"],
    ["2am (UTC)", "Jan 1, 1am (UTC)", "2026-12-31T23:00:00Z", "2027-01-01T00:59:00.000Z"],
    [
      "3:30am (America/New_York)",
      "Mar 20, 7pm (America/New_York)",
      "2027-03-14T06:00:00Z",
      "2027-03-14T07:29:00.000Z",
    ],
    // A time that has passed or is too far away tells nothing. The other one still ends the reading.
    [soon, later, "2026-12-20T07:31:00Z", "2026-12-22T23:59:00.000Z", true],
    [soon, later, "2026-12-23T05:00:00Z", "2026-12-23T07:29:00.000Z", true],
    // The clocks of New York have no 2:30am on this day.
    [
      soon,
      "Mar 20, 7pm (America/New_York)",
      "2027-03-14T06:00:00Z",
      "2027-03-20T22:59:00.000Z",
      true,
    ],
    ["9am (Nowhere/Else)", "Dez 22, 7pm (UTC)", "2026-12-20T05:00:00Z", undefined, true],
  ];
  for (const [session, week, now, reset, incomplete] of cases) {
    assertEquals(at(session, week, now), [reset, incomplete], `${session}, ${week} at ${now}`);
  }
  // Neither does a line that no clock or calendar can show.
  for (const wrong of ["14:30am", "0am", "13pm", "1:90am"]) {
    assertEquals(at(`${wrong} (UTC)`, later, "2026-12-20T00:00:00Z"), [
      "2026-12-22T23:59:00.000Z",
      true,
    ], wrong);
  }
  for (const wrong of ["Dez 22", "Dec 0", "Dec 32", "Nov 31", "Feb 30"]) {
    for (const now of ["2026-12-27T05:00:00Z", "2026-11-27T05:00:00Z", "2027-02-25T05:00:00Z"]) {
      const [, unread] = at(soon, `${wrong}, 7pm (UTC)`, now);
      assertEquals(unread, true, `${wrong} at ${now}`);
    }
  }
});

Deno.test("Claude /usage takes the first of a repeated local time and reads it again", () => {
  const cases = [
    ["Europe/London", "Oct 25", "2026-10-25T00:30:00Z", "4am (UTC)", "Oct 27, 7pm (UTC)"],
    ["America/New_York", "Nov 1", "2026-11-01T05:30:00Z", "9am (UTC)", "Nov 3, 7pm (UTC)"],
  ];
  for (const [zone, day, first, session, week] of cases) {
    const from = (minutes: number) => new Date(Date.parse(first) + minutes * 60_000);
    const repeated = `1:30am (${zone})`;
    for (const lines of [[repeated, week], [session, `${day}, ${repeated}`]]) {
      const at = (minutes: number) => {
        const { resetAt, resetUnknown } = parseClaudeUsage(
          display.replace("2:30am (America/New_York)", lines[0])
            .replace("Dec 22, 7pm (America/New_York)", lines[1]),
          from(minutes),
        );
        return [resetAt, resetUnknown];
      };
      // Before the first of the two, and then between them.
      assertEquals(at(-3), [from(-1).toISOString(), true], lines.join());
      assertEquals(at(3), [from(59).toISOString(), undefined], lines.join());
    }
  }
});

Deno.test("a Claude reviewer's reading ends at its window reset, or is read again when that is unknown", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const bin = `${fx.root}/bin`, env: Record<string, string> = fx.env(SESSION_A);
    await Deno.mkdir(bin);
    Object.assign(env, { PATH: bin, HOME: fx.root });
    emptyHistory(env.HOME);
    await Deno.writeTextFile(
      `${bin}/tmux`,
      `#!/bin/sh
case "$5" in
  new-session) echo read >> "$HOME/reads" ;;
  capture-pane) /bin/cat "$HOME/screen" ;;
esac`,
      { mode: 0o755 },
    );
    const show = (screen: string) => Deno.writeTextFile(`${fx.root}/screen`, screen);
    const unreadable = "9am (Nowhere/Else)";
    const reads = async () =>
      (await Deno.readTextFile(`${fx.root}/reads`)).trim().split("\n").length;
    let late = 0;
    const director = fx.options(SESSION_A, {
      now: () => new Date(Date.now() + late),
      readCodexAccount: () =>
        Promise.resolve({
          ordinaryUsageAllowed: true,
          accountId: "acct-local",
          rateLimitsByLimitId: {
            codex: {
              limitId: "codex",
              primary: {
                usedPercent: 10,
                windowDurationMins: 10_080,
                resetsAt: Math.floor(Date.now() / 1000) + 86_400,
              },
              secondary: null,
            },
          },
        }),
      allowanceMinimums: { codex: 0.1, "claude-code": 0.1 },
    });
    const { runId } = await startRun(EPIC_SCOPE, director);
    await show(current());
    const { key, handoffId } = await claimAssignment(runId, {
      repository: EPIC_SCOPE.repository,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
      issueReviewer: "claude-opus-5-6",
    }, director);
    await recordOutcome(runId, key, handoffId, {
      reportedModel: "gpt-6.1-terra",
      sessionRef: "terra",
      observedEffort: "high",
      turnStatus: "finished",
    }, director);
    let { continuationId } = await claimContinuation(runId, key, director);
    let looks = 0;
    /** A refused continuation has ended, so the next attempt claims another one. */
    const refused = async (attempt: Promise<unknown>, reason: string) => {
      await assertRejects(() => attempt, Error, reason);
      late = 0;
      await show(current());
      ({ continuationId } = await claimContinuation(runId, key, director));
    };
    /** Deliver the work, and run `during` when the checkout is looked at for the time `look`. */
    const deliver = async (during: () => Promise<unknown>, look = 1) => {
      looks = 0;
      const approval = await recheckContinuation(runId, key, continuationId, director);
      const before = await reads();
      await confirmContinuation(runId, key, continuationId, {
        approval,
        checkout: async () => {
          if (++looks === look) await during();
        },
        worker: () => Promise.resolve(),
      }, director);
      return await reads() - before;
    };
    // A known reset ends the reading that was made before it.
    await show(current(resets(3, false)));
    assertEquals([await deliver(() => Promise.resolve()), looks], [0, 2]);
    await refused(
      deliver(() => Promise.resolve(void (late = 4 * 60_000))),
      "capacity evidence expired",
    );
    // An unknown one makes the last step read the display again, which now shows too little.
    await show(current(unreadable));
    assertEquals([await deliver(() => Promise.resolve()), looks], [1, 2]);
    await refused(
      deliver(async () => {
        const screen = await Deno.readTextFile(`${fx.root}/screen`);
        await Deno.writeTextFile(`${fx.root}/screen`, screen.replace("17% used", "95% used"));
      }),
      "Insufficient claude-code",
    );
    // What is known about the other window still ends the new reading, up to the last look.
    await show(current(unreadable, resets(3, true)));
    await assertRejects(
      () => deliver(() => Promise.resolve(void (late = 4 * 60_000)), 2),
      Error,
      "capacity evidence expired",
    );
    assertEquals(looks, 2);
  }));

Deno.test("Claude display is isolated, refreshed between passes and rechecked under the claim lock", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const env = fx.env(SESSION_A);
    emptyHistory(env.HOME);
    await installClaudeUsage(env, current());
    const director = fx.options(SESSION_A, {
      claudeCapacityCache: {},
      readCodexAccount: () => Promise.resolve(undefined),
      allowanceMinimums: { "claude-code": 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, director);
    assertObjectMatch(await directorCommand(["claude-usage"], { director }) as object, available);
    assertObjectMatch((await planningCapacities(run.runId, director))["claude-code"], available);
    assertEquals(await toolCapacity(run.runId, "claude-code", director), "available");
    assertEquals(await Deno.readTextFile(env.HOME + "/calls"), "start\nstop\n");
    await Deno.writeTextFile(env.HOME + "/screen", current().replace("3% used", "96% used"));
    const request = {
      repository: EPIC_SCOPE.repository,
      number: 2355,
      skill: "work-issue" as const,
      worker: {
        tool: "claude-code" as const,
        model: "claude-opus-5-6",
        effort: "high",
        ultracode: false,
      },
    };
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "Insufficient claude-code capacity in the weekly window: 4% remaining",
    );
    await Deno.writeTextFile(env.HOME + "/screen", current().replace("17% used", "95% used"));
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "Insufficient claude-code capacity in the 5h window: 5% remaining",
    );
    await Deno.writeTextFile(env.HOME + "/screen", current().replace("17% used", "100% used"));
    assertEquals(
      await toolCapacity(run.runId, "claude-code", { ...director, claudeCapacityCache: {} }),
      "exhausted",
    );
    await Deno.writeTextFile(env.HOME + "/screen", fullWeek);
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "The claude-code allowance is unavailable",
    );
    const fresh = { ...director, claudeCapacityCache: {} };
    assertObjectMatch(
      await directorCommand(["claude-usage"], { director: fresh }) as object,
      exhausted,
    );
    assertObjectMatch((await planningCapacities(run.runId, fresh))["claude-code"], exhausted);
    assertEquals(await toolCapacity(run.runId, "claude-code", fresh), "exhausted");
    await Deno.writeTextFile(env.HOME + "/screen", display);
    assertObjectMatch(await readClaudeCapacity({ env: director.env }), available);
    await Deno.writeTextFile(env.HOME + "/screen", "Trust this folder?");
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "Fresh Claude Code",
    );
    assertEquals(await Deno.readTextFile(env.HOME + "/calls"), "start\nstop\n".repeat(8));
    assertEquals(await readClaudeCapacity({ env: () => undefined }), unknown);
  }));

Deno.test("Claude usage requires consecutive matching evidence before the display disappears", () =>
  withDirectorFixture(async (fx) => {
    const frames = [
      fullWeek,
      bothResets,
      fullWeek,
      fullWeek.replace("7pm", "8pm"),
      fullWeek,
      fullWeek.replace("Current session", "Current session · 2x"),
      fullWeek,
      fullWeek.replace("esc to close", "Esc to close"),
      fullWeek,
      fullWeek.replace("100%", "99%"),
      fullWeek,
    ];
    for (const [index, frame] of frames.entries()) {
      await Deno.writeTextFile(fx.root + "/frame" + index, frame);
    }
    await Deno.writeTextFile(
      fx.root + "/tmux",
      `#!/bin/sh
case "$5" in
  new-session) echo 0 > "$HOME/index" ;;
  capture-pane)
    read -r i < "$HOME/index"
    echo $((i+1)) > "$HOME/index"
    /bin/cat "$HOME/frame$i" ;;
esac`,
      { mode: 0o700 },
    );
    const read = () =>
      readClaudeCapacity({
        env: (name) => name === "HOME" || name === "PATH" ? fx.root : undefined,
      });
    assertEquals(await read(), unknown);
    const captures = async () => Number(await Deno.readTextFile(fx.root + "/index"));
    assertEquals(await captures(), frames.length + 1);

    // Keep alternating the two closest readings for longer than the probe deadline.
    for (let i = 0; i < 20; i++) {
      await Deno.writeTextFile(
        fx.root + "/frame" + i,
        i % 2 ? fullWeek.replace("100%", "99%") : fullWeek,
      );
    }
    assertEquals(await read(), unknown);
    assert(await captures() > 3);
  }));

Deno.test("Opus waits on the actual shortfall and a negative total estimate cannot authorize pickup", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    let codex = 0.03, claude = 0.83;
    const options = {
      director,
      discover: discoverWithLabels(["Opus"]),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [codex] },
            "claude-code": { status: "available" as const, remaining: [claude, 0.97] },
            "agy-gemini": { status: "unknown" as const, remaining: [] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
      toolCapacity: () => Promise.resolve("available" as const),
      reviewRanks: () => Promise.resolve({ opus: 5, astra: 5 }),
    };
    const { digest } = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    const key = EPIC_SCOPE.repository.toLowerCase() + "#2355";
    const judge = (fitsCapacity: boolean, measured = true) =>
      directorCommand(["attest-plan", run.runId], {
        ...options,
        assessmentInput: {
          digest,
          places: 2,
          minimums: measured ? { codex: 0.08, "claude-code": 0.12 } : { codex: 0.08 },
          choices: [{
            key,
            worker: "claude-opus-5-6",
            tool: "claude-code",
            effort: "high",
            reviewer: "Astra",
            minutes: 50,
            uncertain: true,
            fitsCapacity,
          }],
        },
      });
    const plan = async () => {
      const items = await directorCommand(["plan", run.runId], options) as {
        key: string;
        status: string;
        reason: string;
      }[];
      const item = items.find((i) => i.key === key);
      assert(item);
      return item;
    };
    await judge(false, false);
    assertEquals(
      (await plan()).reason,
      "Waiting for a claude-code estimate and Codex review capacity",
    );
    await judge(false);
    assertEquals((await plan()).reason, "Waiting for sufficient codex review capacity");
    codex = 0.8;
    assertEquals((await plan()).reason, "Waiting for sufficient capacity through review");
    claude = 0.01;
    assertEquals((await plan()).reason, "Waiting for sufficient claude-code capacity");
    await judge(true);
    assertEquals((await plan()).status, "waiting");
    claude = 0.83;
    assertEquals((await plan()).status, "candidate");
  }));

Deno.test("a hung terminal client and an inherited open pipe cannot certify a partial display", () =>
  withDirectorFixture(async (fx) => {
    const path = fx.root + "/tmux";
    await Deno.writeTextFile(
      path,
      `#!/bin/sh
case "$5" in
  new-session) exit 0 ;;
  capture-pane)
    trap '' TERM
    /bin/sleep 4 &
    /bin/cat "$HOME/screen"
    wait
    ;;
  kill-server) printf 'stopped' > "$HOME/stopped" ;;
esac`,
    );
    await Deno.chmod(path, 0o700);
    await Deno.writeTextFile(fx.root + "/screen", display);
    const start = performance.now();
    const result = await readClaudeCapacity({
      env: (name) => name === "HOME" || name === "PATH" ? fx.root : undefined,
    });
    assertEquals(result, unknown);
    assert(performance.now() - start < 3900);
    assertEquals(await Deno.readTextFile(fx.root + "/stopped"), "stopped");
  }));
