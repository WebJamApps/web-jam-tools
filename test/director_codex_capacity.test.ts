import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  CodexCapacityCache,
  codexSnapshotEnd,
  parseCodexAccountRateLimits,
  parseCodexBalances,
  parseCodexCapacity,
  parseCodexSessionSnapshot,
  queryCodexAppServerRateLimits,
  readCodexBalances,
  readCodexCapacity,
  readCodexSnapshot,
  WEEKLY_WINDOW_MINUTES,
} from "../src/director/codex_capacity.ts";
import {
  EPIC_SCOPE,
  HUMAN_META,
  SESSION_A,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { claimAssignment, startRun } from "../src/director/run.ts";

const NOW = new Date("2026-12-20T18:11:00.000Z");
const FUTURE_RESET_1 = Math.floor(Date.parse("2026-12-20T22:00:00.000Z") / 1000);
const FUTURE_RESET_2 = Math.floor(Date.parse("2026-12-27T18:00:00.000Z") / 1000);
const PAST_RESET = Math.floor(Date.parse("2026-12-20T17:00:00.000Z") / 1000);

Deno.test("a Codex reading ends at its first reset, or five minutes after the session reported it", () => {
  const report = (minutesAgo: number, resetsAt: number) =>
    parseCodexSessionSnapshot(
      JSON.stringify({
        timestamp: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 20, window_minutes: 300, resets_at: resetsAt },
            secondary: {
              used_percent: 20,
              window_minutes: WEEKLY_WINDOW_MINUTES,
              resets_at: FUTURE_RESET_2,
            },
          },
        },
      }),
      NOW,
    );
  const old = report(4, FUTURE_RESET_1);
  assertEquals(old.status, "available");
  assertEquals(codexSnapshotEnd(old), NOW.getTime() + 60_000);
  const soon = Math.floor(NOW.getTime() / 1000) + 10;
  assertEquals(codexSnapshotEnd(report(4, soon)), soon * 1000);
  assertEquals(codexSnapshotEnd(parseCodexSessionSnapshot("", NOW)), undefined);
  // A planning pass keeps it no longer than that either.
  const cache = new CodexCapacityCache();
  cache.set("k", old, NOW.getTime());
  assertEquals(cache.get("k", NOW.getTime() + 59_000)?.status, "available");
  assertEquals(cache.get("k", NOW.getTime() + 61_000), undefined);
});

Deno.test("locked reservation respects live account denial even with positive fractions", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A, {
      now: () => NOW,
      readExternalJobs: () => Promise.resolve([]),
      readCodexAccount: () => Promise.resolve(accountResponse({ ordinaryUsageAllowed: false })),
      allowanceMinimums: { codex: 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, options);
    await assertRejects(
      () =>
        claimAssignment(run.runId, {
          repository: EPIC_SCOPE.repository,
          number: 9001,
          skill: "work-issue",
          worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
        }, options),
      Error,
      "allowance is unavailable",
    );
  }));

function sessionEvent(
  rateLimits: Record<string, unknown>,
  timestamp = "2026-12-20T18:10:00.000Z",
) {
  return JSON.stringify({
    type: "event_msg",
    timestamp,
    payload: { type: "token_count", rate_limits: rateLimits },
  });
}

function accountResponse(overrides: Record<string, unknown> = {}) {
  return {
    ordinaryUsageAllowed: true,
    accountId: "acct-primary-1",
    rateLimits: {},
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        limitName: null,
        normalModelSlug: null,
        primary: {
          usedPercent: 16,
          windowDurationMins: WEEKLY_WINDOW_MINUTES,
          resetsAt: FUTURE_RESET_2,
        },
        secondary: null,
        credits: null,
        individualLimit: null,
        spendControlReached: false,
        planType: "prolite",
        rateLimitReachedType: null,
      },
    },
    rateLimitResetCredits: null,
    rateLimitUpsell: null,
    ...overrides,
  };
}

Deno.test("session readers agree on two-window, weekly-only, exhausted, denied, and malformed events", () => {
  const twoWindows = sessionEvent({
    limit_id: "codex",
    primary: { used_percent: 42, window_minutes: 300, resets_at: FUTURE_RESET_1 },
    secondary: {
      used_percent: 16,
      window_minutes: WEEKLY_WINDOW_MINUTES,
      resets_at: FUTURE_RESET_2,
    },
  });
  assertEquals(parseCodexCapacity(twoWindows, NOW), { status: "available" });
  assertEquals(parseCodexBalances(twoWindows, NOW), {
    status: "available",
    remaining: [0.58, 0.84],
  });

  // A weekly-only session reading has no ordinaryUsageAllowed confirmation: BOTH readers stay unknown.
  const weeklyOnlySession = sessionEvent({
    limit_id: "codex",
    primary: { used_percent: 16, window_minutes: WEEKLY_WINDOW_MINUTES, resets_at: FUTURE_RESET_2 },
    secondary: null,
  });
  assertEquals(parseCodexCapacity(weeklyOnlySession, NOW), { status: "unknown" });
  assertEquals(parseCodexBalances(weeklyOnlySession, NOW), { status: "unknown", remaining: [] });

  // Exhausted window in either position blocks even when the other window has room.
  const primaryOut = sessionEvent({
    limit_id: "codex",
    primary: { used_percent: 100, window_minutes: 300, resets_at: FUTURE_RESET_1 },
    secondary: {
      used_percent: 16,
      window_minutes: WEEKLY_WINDOW_MINUTES,
      resets_at: FUTURE_RESET_2,
    },
  });
  assertEquals(parseCodexCapacity(primaryOut, NOW), {
    status: "exhausted",
    resetAt: new Date(FUTURE_RESET_1 * 1000).toISOString(),
  });
  assertEquals(parseCodexBalances(primaryOut, NOW), {
    status: "exhausted",
    remaining: [0, 0.84],
  });

  const secondaryOut = sessionEvent({
    limit_id: "codex",
    primary: { used_percent: 10, window_minutes: 300, resets_at: FUTURE_RESET_1 },
    secondary: {
      used_percent: 100,
      window_minutes: WEEKLY_WINDOW_MINUTES,
      resets_at: FUTURE_RESET_2,
    },
  });
  assertEquals(parseCodexCapacity(secondaryOut, NOW), {
    status: "exhausted",
    resetAt: new Date(FUTURE_RESET_2 * 1000).toISOString(),
  });
  assertEquals(parseCodexBalances(secondaryOut, NOW), {
    status: "exhausted",
    remaining: [0.9, 0],
  });

  // Explicit spend-control or rate-limit-reached denial blocks even with room in both windows.
  const deniedSession = sessionEvent({
    limit_id: "codex",
    primary: { used_percent: 10, window_minutes: 300, resets_at: FUTURE_RESET_1 },
    secondary: {
      used_percent: 16,
      window_minutes: WEEKLY_WINDOW_MINUTES,
      resets_at: FUTURE_RESET_2,
    },
    spend_control_reached: true,
  });
  assertEquals(parseCodexSessionSnapshot(deniedSession, NOW).status, "exhausted");
  assertEquals(parseCodexSessionSnapshot(deniedSession, NOW).denied, true);

  // Stale timestamp, malformed JSON, wrong allowance, missing field, or past reset all return unknown.
  assertEquals(
    parseCodexCapacity(
      sessionEvent({
        limit_id: "codex",
        primary: { used_percent: 10, window_minutes: 300, resets_at: FUTURE_RESET_1 },
        secondary: {
          used_percent: 16,
          window_minutes: WEEKLY_WINDOW_MINUTES,
          resets_at: FUTURE_RESET_2,
        },
      }, "2026-12-20T18:00:00.000Z"),
      NOW,
    ),
    { status: "unknown" },
  );
  assertEquals(parseCodexCapacity(twoWindows + "\n{", NOW), { status: "unknown" });
  assertEquals(
    parseCodexCapacity(
      sessionEvent({
        limit_id: "premium",
        primary: { used_percent: 10, window_minutes: 300, resets_at: FUTURE_RESET_1 },
        secondary: {
          used_percent: 16,
          window_minutes: WEEKLY_WINDOW_MINUTES,
          resets_at: FUTURE_RESET_2,
        },
      }),
      NOW,
    ),
    { status: "unknown" },
  );
  assertEquals(
    parseCodexCapacity(
      sessionEvent({
        limit_id: "codex",
        primary: { used_percent: 10, window_minutes: 300, resets_at: PAST_RESET },
        secondary: {
          used_percent: 16,
          window_minutes: WEEKLY_WINDOW_MINUTES,
          resets_at: FUTURE_RESET_2,
        },
      }),
      NOW,
    ),
    { status: "unknown" },
  );
});

Deno.test("account rateLimits/read validates weekly-only, reversed, two-window, denial, missing fields, and account changes", () => {
  // Weekly-only with ordinaryUsageAllowed=true and verified account.
  const weekly = parseCodexAccountRateLimits(accountResponse(), NOW, {
    expectedAccountId: "acct-primary-1",
  });
  assertEquals(weekly.snapshot.status, "available");
  assertEquals(weekly.snapshot.remaining, [0.84]);
  assertEquals(weekly.snapshot.source, "account");
  assertEquals("accountId" in weekly.snapshot, false);

  // Reversed: primary is explicitly null, secondary holds the weekly window.
  const reversed = parseCodexAccountRateLimits(
    accountResponse({
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: null,
          secondary: {
            usedPercent: 25,
            windowDurationMins: WEEKLY_WINDOW_MINUTES,
            resetsAt: FUTURE_RESET_2,
          },
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      },
    }),
    NOW,
    { expectedAccountId: "acct-primary-1" },
  );
  assertEquals(reversed.snapshot.status, "available");
  assertEquals(reversed.snapshot.remaining, [0.75]);

  // Single 5-hour window alone cannot establish availability when weekly is null.
  const fiveHourOnly = parseCodexAccountRateLimits(
    accountResponse({
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: FUTURE_RESET_1 },
          secondary: null,
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      },
    }),
    NOW,
    { expectedAccountId: "acct-primary-1" },
  );
  assertEquals(fiveHourOnly.snapshot.status, "unknown");

  // Two windows with different balances preserve both remaining fractions.
  const twoBalances = parseCodexAccountRateLimits(
    accountResponse({
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: FUTURE_RESET_1 },
          secondary: {
            usedPercent: 95,
            windowDurationMins: WEEKLY_WINDOW_MINUTES,
            resetsAt: FUTURE_RESET_2,
          },
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      },
    }),
    NOW,
    { expectedAccountId: "acct-primary-1" },
  );
  assertEquals(twoBalances.snapshot.status, "available");
  assertEquals(twoBalances.snapshot.remaining, [0.8, 0.05]);

  // Exhausted window in either position blocks even when the other has room.
  for (
    const windows of [
      {
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: FUTURE_RESET_1 },
        secondary: {
          usedPercent: 16,
          windowDurationMins: WEEKLY_WINDOW_MINUTES,
          resetsAt: FUTURE_RESET_2,
        },
      },
      {
        primary: { usedPercent: 16, windowDurationMins: 300, resetsAt: FUTURE_RESET_1 },
        secondary: {
          usedPercent: 100,
          windowDurationMins: WEEKLY_WINDOW_MINUTES,
          resetsAt: FUTURE_RESET_2,
        },
      },
    ]
  ) {
    const res = parseCodexAccountRateLimits(
      accountResponse({
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            ...windows,
            spendControlReached: false,
            rateLimitReachedType: null,
          },
        },
      }),
      NOW,
      { expectedAccountId: "acct-primary-1" },
    );
    assertEquals(res.snapshot.status, "exhausted");
    assert(res.snapshot.resetAt !== undefined);
  }

  // Denied account blocks even with plenty of remaining weekly room.
  const denied = parseCodexAccountRateLimits(
    accountResponse({ ordinaryUsageAllowed: false }),
    NOW,
    { expectedAccountId: "acct-primary-1" },
  );
  assertEquals(denied.snapshot.status, "exhausted");
  assertEquals(denied.snapshot.denied, true);

  // Inconclusive ordinaryUsageAllowed: null leaves capacity unknown.
  const nullAllowed = parseCodexAccountRateLimits(
    accountResponse({ ordinaryUsageAllowed: null }),
    NOW,
    { expectedAccountId: "acct-primary-1" },
  );
  assertEquals(nullAllowed.snapshot.status, "unknown");

  // Absent secondary field, two empty windows, missing codex bucket, unverified/changed account -> unknown.
  const absentSecondary = parseCodexAccountRateLimits(
    accountResponse({
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: {
            usedPercent: 16,
            windowDurationMins: WEEKLY_WINDOW_MINUTES,
            resetsAt: FUTURE_RESET_2,
          },
        },
      },
    }),
    NOW,
    { expectedAccountId: "acct-primary-1" },
  );
  assertEquals(absentSecondary.snapshot.status, "unknown");

  const twoNulls = parseCodexAccountRateLimits(
    accountResponse({
      rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: null, secondary: null },
      },
    }),
    NOW,
    { expectedAccountId: "acct-primary-1" },
  );
  assertEquals(twoNulls.snapshot.status, "unknown");

  const unverifiedAccount = parseCodexAccountRateLimits(
    accountResponse({ accountId: null }),
    NOW,
    { expectedAccountId: "acct-primary-1" },
  );
  assertEquals(unverifiedAccount.snapshot.status, "unknown");

  const changedAccount = parseCodexAccountRateLimits(
    accountResponse({ accountId: "acct-different-2" }),
    NOW,
    { expectedAccountId: "acct-primary-1" },
  );
  assertEquals(changedAccount.snapshot.status, "unknown");
});

Deno.test("readCodexCapacity and readCodexBalances fall back to app server, cache per pass, and refresh on changes", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A, {
      meta: {
        ...HUMAN_META,
        account_scoped: true,
        creator_account_id: "acct-primary-1",
        model_provider: "openai",
      },
    });
    // Session carries only a weekly window (secondary: null) — triggers app-server confirmation.
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      sessionEvent({
        limit_id: "codex",
        primary: {
          used_percent: 16,
          window_minutes: WEEKLY_WINDOW_MINUTES,
          resets_at: FUTURE_RESET_2,
        },
        secondary: null,
      }) + "\n",
      { append: true },
    );

    let appCalls = 0;
    let nextResponse: unknown = accountResponse();
    const cache = new CodexCapacityCache();
    let currentTime = NOW;
    let terminalPane = "%1";
    const opts = () =>
      fx.options(SESSION_A, {
        now: () => currentTime,
        codexCapacityCache: cache,
        env: (name) => name === "TMUX_PANE" ? terminalPane : fx.env(SESSION_A)[name],
        readCodexAccount: (ctx) => {
          appCalls++;
          assertEquals(ctx.modelProvider, "openai");
          return Promise.resolve(nextResponse);
        },
      });

    // Both readers agree and share one reading within the same planning pass.
    const cap = await readCodexCapacity(opts());
    const bal = await readCodexBalances(opts());
    assertEquals(cap, { status: "available" });
    assertEquals(bal, { status: "available", remaining: [0.84] });
    assertEquals(appCalls, 1);

    // Changing terminal pane invalidates cache and refreshes.
    terminalPane = "%2";
    const refreshed = await readCodexSnapshot(opts());
    assertEquals(refreshed.status, "available");
    assertEquals(appCalls, 2);

    // Advancing past the window reset invalidates cache and refreshes.
    currentTime = new Date((FUTURE_RESET_2 + 60) * 1000);
    nextResponse = accountResponse({
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: {
            usedPercent: 10,
            windowDurationMins: WEEKLY_WINDOW_MINUTES,
            resetsAt: FUTURE_RESET_2 + 7 * 86400,
          },
          secondary: null,
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      },
    });
    const afterReset = await readCodexBalances(opts());
    assertEquals(afterReset, { status: "available", remaining: [0.9] });
    assertEquals(appCalls, 3);

    // Unavailable app server -> unknown; recovery on a fresh pass -> available.
    const failPass = new CodexCapacityCache();
    const failed = await readCodexSnapshot(fx.options(SESSION_A, {
      now: () => NOW,
      codexCapacityCache: failPass,
      readCodexAccount: () => Promise.reject(new Error("app-server unavailable")),
    }));
    assertEquals(failed.status, "unknown");

    const recoverPass = new CodexCapacityCache();
    const recovered = await readCodexSnapshot(fx.options(SESSION_A, {
      now: () => NOW,
      codexCapacityCache: recoverPass,
      readCodexAccount: () => Promise.resolve(accountResponse()),
    }));
    assertEquals(recovered.status, "available");
    assertEquals(recovered.remaining, [0.84]);
  }));

Deno.test("queryCodexAppServerRateLimits speaks read-only stdio JSON-RPC and bounds timeouts cleanly", async () => {
  const dir = await Deno.makeTempDir({ prefix: "codex-app-server-test-" });
  try {
    const bin = join(dir, "bin");
    await Deno.mkdir(bin, { recursive: true });
    const logFile = join(dir, "requests.jsonl");
    const modeFile = join(dir, "mode.txt");
    const codexScript = join(bin, "codex");
    const denoBin = await Deno.realPath(Deno.execPath());
    const serverScript = join(dir, "fake_codex_app_server.ts");
    await Deno.writeTextFile(
      serverScript,
      `
const logFile = ${JSON.stringify(logFile)};
const mode = (await Deno.readTextFile(${JSON.stringify(modeFile)})).trim();
await Deno.writeTextFile(logFile, JSON.stringify({ argv: Deno.args }) + "\\n", { append: true });
if (mode === "hang") {
  await new Promise(() => {});
}
const dec = new TextDecoder();
const enc = new TextEncoder();
let buf = "";
for await (const chunk of Deno.stdin.readable) {
  buf += dec.decode(chunk, { stream: true });
  while (buf.includes("\\n")) {
    const idx = buf.indexOf("\\n");
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    await Deno.writeTextFile(logFile, JSON.stringify(msg) + "\\n", { append: true });
    if (msg.method === "initialize") {
      await Deno.stdout.write(enc.encode(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n"));
    } else if (msg.method === "account/rateLimits/read") {
      await Deno.stdout.write(enc.encode(JSON.stringify({
        id: msg.id,
        result: ${JSON.stringify(accountResponse())},
      }) + "\\n"));
    }
  }
}
`,
    );
    await Deno.writeTextFile(
      codexScript,
      `#!/bin/sh\nexec "${denoBin}" run --no-prompt --allow-read --allow-write "${serverScript}" "$@"\n`,
      { mode: 0o755 },
    );

    const envMap: Record<string, string> = {
      HOME: dir,
      PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      CODEX_HOME: join(dir, "codex-home"),
    };
    await Deno.writeTextFile(modeFile, "ok\n");
    const okResult = await queryCodexAppServerRateLimits({
      codexHome: envMap.CODEX_HOME,
      modelProvider: "openai",
      timeoutMs: 3_000,
      env: (name) => envMap[name],
    });
    const parsed = parseCodexAccountRateLimits(okResult, NOW, {
      expectedAccountId: "acct-primary-1",
    });
    assertEquals(parsed.snapshot.status, "available");
    assertEquals(parsed.snapshot.remaining, [0.84]);
    const logged = (await Deno.readTextFile(logFile)).trim().split("\n").map((l) => JSON.parse(l));
    assertEquals(logged[0].argv, ["app-server", "-c", 'model_provider="openai"', "--stdio"]);
    assertEquals(logged[3].method, "account/rateLimits/read");
    assertEquals(logged[3].params, { excludeResetCreditDetails: true });
    assertEquals(
      logged.some((entry) =>
        typeof entry.method === "string" &&
        (entry.method.startsWith("turn/") || entry.method.startsWith("thread/") ||
          entry.method.includes("login") || entry.method.includes("logout"))
      ),
      false,
    );

    // Timeout returns undefined cleanly within the bounded wait, and subsequent call recovers.
    await Deno.writeTextFile(modeFile, "hang\n");
    const start = Date.now();
    const timedOut = await queryCodexAppServerRateLimits({
      codexHome: envMap.CODEX_HOME,
      modelProvider: "openai",
      timeoutMs: 150,
      env: (name) => envMap[name],
    });
    assertEquals(timedOut, undefined);
    assert(Date.now() - start < 2_500);

    await Deno.writeTextFile(modeFile, "ok\n");
    const recovered = await queryCodexAppServerRateLimits({
      codexHome: envMap.CODEX_HOME,
      modelProvider: "openai",
      timeoutMs: 3_000,
      env: (name) => envMap[name],
    });
    assertEquals(parseCodexAccountRateLimits(recovered, NOW).snapshot.status, "available");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("unbounded or malformed reset timestamps never throw and preserve denials or other exhausted windows in both parsers", () => {
  const validExhaustedIso = new Date(FUTURE_RESET_1 * 1000).toISOString();

  // Account parser: weekly-only response with unbounded resetsAt (1e15) returns unknown without throwing.
  const unboundedWeeklyAccount = accountResponse({
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        primary: {
          usedPercent: 16,
          windowDurationMins: WEEKLY_WINDOW_MINUTES,
          resetsAt: 1e15,
        },
        secondary: null,
        spendControlReached: false,
        rateLimitReachedType: null,
      },
    },
  });
  assertEquals(parseCodexAccountRateLimits(unboundedWeeklyAccount, NOW).snapshot, {
    status: "unknown",
    remaining: [],
    windows: [],
    source: "none",
  });

  // Account parser: explicit denial is preserved even when a window has unbounded resetsAt.
  const deniedWithUnboundedReset = accountResponse({
    ordinaryUsageAllowed: false,
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        primary: {
          usedPercent: 16,
          windowDurationMins: WEEKLY_WINDOW_MINUTES,
          resetsAt: 1e15,
        },
        secondary: null,
        spendControlReached: false,
        rateLimitReachedType: null,
      },
    },
  });
  assertEquals(parseCodexAccountRateLimits(deniedWithUnboundedReset, NOW).snapshot, {
    status: "exhausted",
    remaining: [],
    windows: [],
    denied: true,
    source: "account",
  });

  // Account parser: an exhausted window is preserved when the sibling window has unbounded resetsAt (either position).
  for (const reversed of [false, true]) {
    const exhaustedWindow = {
      usedPercent: 100,
      windowDurationMins: 300,
      resetsAt: FUTURE_RESET_1,
    };
    const unboundedWindow = {
      usedPercent: 16,
      windowDurationMins: WEEKLY_WINDOW_MINUTES,
      resetsAt: 1e15,
    };
    const mixed = accountResponse({
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: reversed ? unboundedWindow : exhaustedWindow,
          secondary: reversed ? exhaustedWindow : unboundedWindow,
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      },
    });
    const parsed = parseCodexAccountRateLimits(mixed, NOW).snapshot;
    assertEquals(parsed.status, "exhausted");
    assertEquals(parsed.resetAt, validExhaustedIso);
    assertEquals(parsed.source, "account");
  }

  // Session parser: unbounded resets_at returns unknown without throwing.
  const unboundedSession = sessionEvent({
    limit_id: "codex",
    primary: { used_percent: 20, window_minutes: 300, resets_at: 1e15 },
    secondary: {
      used_percent: 16,
      window_minutes: WEEKLY_WINDOW_MINUTES,
      resets_at: FUTURE_RESET_2,
    },
  });
  assertEquals(parseCodexSessionSnapshot(unboundedSession, NOW), {
    status: "unknown",
    remaining: [],
    windows: [],
    source: "none",
  });
  assertEquals(parseCodexCapacity(unboundedSession, NOW), { status: "unknown" });
  assertEquals(parseCodexBalances(unboundedSession, NOW), { status: "unknown", remaining: [] });

  // Session parser: explicit denial is preserved even when resets_at is unbounded.
  const deniedSession = sessionEvent({
    limit_id: "codex",
    spend_control_reached: true,
    primary: { used_percent: 20, window_minutes: 300, resets_at: 1e15 },
    secondary: null,
  });
  const deniedSnap = parseCodexSessionSnapshot(deniedSession, NOW);
  assertEquals(deniedSnap.status, "exhausted");
  assertEquals(deniedSnap.denied, true);
  assertEquals(deniedSnap.source, "session");

  // Session parser: an exhausted sibling window is preserved when the other window has unbounded resets_at.
  const exhaustedWithUnboundedSession = sessionEvent({
    limit_id: "codex",
    primary: { used_percent: 20, window_minutes: WEEKLY_WINDOW_MINUTES, resets_at: 1e15 },
    secondary: { used_percent: 100, window_minutes: 300, resets_at: FUTURE_RESET_1 },
  });
  const exhaustedSnap = parseCodexSessionSnapshot(exhaustedWithUnboundedSession, NOW);
  assertEquals(exhaustedSnap.status, "exhausted");
  assertEquals(exhaustedSnap.resetAt, validExhaustedIso);
  assertEquals(parseCodexCapacity(exhaustedWithUnboundedSession, NOW), {
    status: "exhausted",
    resetAt: validExhaustedIso,
  });
});
