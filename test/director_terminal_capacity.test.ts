import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { reconcileAllowances } from "../src/director/automatic_release.ts";
import {
  activeAllowanceReservations,
  agyCheckoutIdle,
  agyWorkerIdle,
  agyWorkerRunningState,
  allowanceFitsWithReservations,
  CODEX_CLIENT_START_BOUNDS_BASH,
  continuationNeeds,
  countTerminalLiveJobs,
  evaluateAllowanceFit,
  type ExternalLocalJob,
  readAgyProcesses,
  readCoordinatorNativeListing,
  readReservedAllowances,
  resolveTerminalOrigin,
  resolveTerminalOriginDetail,
  sameTerminalOrigin,
  savedTerminalFailure,
  siblingNativeJobs,
  type TerminalOriginResolution,
  verifyPendingClaimNotRunning,
  verifyPendingReservation,
  WRITER_LOCK_CHECK_BASH,
} from "../src/director/terminal_capacity.ts";
import {
  claimAssignment,
  claimContinuation,
  reconcileWorkerAllowances,
  recordAgyWorkerStart,
  recordContinuation,
  recordOutcome,
  recordRoutingIntent,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import {
  observeContinuation,
  parseRunRecord,
  recordHandoffOutcome,
  type RunRecord,
  takeOver,
} from "../src/director/record.ts";
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import {
  fixtureProcessExited,
  holdsFixtureWriterLock,
  recheckHeldPositive,
} from "./support/director_terminal_probe.ts";
import {
  ASTRA_AUTHOR,
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import {
  AFTER,
  balance,
  continuedRun,
  endOriginal,
  expectedTotals,
  heldRun,
  NEON,
  OTHER_KEY,
  OTHER_RUN,
  proceed,
  release,
  RELEASED,
  replacedContinuation,
  REQUEST,
  reservation,
  RESERVATION_CASES,
  sized,
  TERRA,
} from "./support/director_reservation_fixture.ts";

Deno.test("terminal origin verifies a real tmux command and caller ancestry", async () => {
  const dir = await Deno.makeTempDir();
  const bin = join(dir, "tmux");
  const socket = join(dir, "socket");
  const originalPath = Deno.env.get("PATH");
  const path = `${dir}:${originalPath ?? "/usr/bin:/bin"}`;
  const env = (name: string) =>
    ({
      TMUX: `${socket},777,0`,
      TMUX_PANE: "%9",
      PATH: path,
      HOME: dir,
    })[name];
  const writeResult = (panePid: number, tty = "/dev/pts/9") =>
    Deno.writeTextFile(
      bin,
      `#!/bin/sh\nprintf '%s\\t%s\\t%s\\t%s\\t%s\\n' '${socket}' 777 '%9' '${tty}' '${panePid}'\n`,
      { mode: 0o755 },
    );
  try {
    Deno.env.set("PATH", path);
    await writeResult(Deno.pid);
    assertEquals((await resolveTerminalOrigin({ env }))?.id, `tmux:${socket}:777:%9`);
    await writeResult(Deno.pid + 100000);
    assertEquals(await resolveTerminalOrigin({ env }), undefined);
    await writeResult(Deno.pid, "/tmp/not-a-tty");
    assertEquals(await resolveTerminalOrigin({ env }), undefined);
    await Deno.writeTextFile(bin, "#!/bin/sh\nprintf 'incomplete\\n'\n", { mode: 0o755 });
    assertEquals(await resolveTerminalOrigin({ env }), undefined);
    await Deno.writeTextFile(
      bin,
      `#!/bin/sh\nprintf '%s\\t%s\\t%s\\t%s\\n' '${socket}' nope '%9' '/dev/pts/9'\n`,
      { mode: 0o755 },
    );
    assertEquals(await resolveTerminalOrigin({ env }), undefined);
    await Deno.writeTextFile(bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assertEquals(await resolveTerminalOrigin({ env }), undefined);
  } finally {
    if (originalPath === undefined) Deno.env.delete("PATH");
    else Deno.env.set("PATH", originalPath);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a terminal lookup that times out ends what its command left running", async () => {
  const dir = await Deno.makeTempDir(), left = join(dir, "left");
  const originalPath = Deno.env.get("PATH"), path = `${dir}:${originalPath ?? "/usr/bin:/bin"}`;
  const env = (name: string) =>
    ({ TMUX: `${dir}/socket,777,0`, TMUX_PANE: "%9", PATH: path, HOME: dir })[name];
  const running = async (pid: string) => {
    const { code, stdout, stderr } = await new Deno.Command("ps", {
      args: ["-o", "stat=", "-p", pid],
    }).output();
    const [state, problem] = [stdout, stderr].map((text) => new TextDecoder().decode(text).trim());
    // It exits with 1 and says nothing when there is no such process. Anything else is no answer.
    assert(/^[1-9]\d*$/.test(pid) && problem === "" && code === (state ? 0 : 1), `ps: ${problem}`);
    return state !== "" && !state.startsWith("Z");
  };
  try {
    Deno.env.set("PATH", path);
    // The command waits for its child, or ends first and leaves it with the output still open.
    for (const last of ["wait", "exit 0"]) {
      await Deno.writeTextFile(
        join(dir, "tmux"),
        `#!/bin/sh\nsleep 60 &\necho $! > '${left}'\n${last}\n`,
        { mode: 0o755 },
      );
      const started = Date.now();
      assertEquals(
        (await resolveTerminalOriginDetail({ env, terminalProbeTimeoutMs: 1_000 })).failureReason,
        "tmux pane lookup timed out",
      );
      assert(Date.now() - started < 30_000);
      const pid = (await Deno.readTextFile(left)).trim();
      for (let tries = 0; tries < 50 && await running(pid); tries++) {
        await new Promise((done) => setTimeout(done, 20));
      }
      assertEquals([last, await running(pid)], [last, false]);
      await Deno.remove(left);
    }
  } finally {
    if (originalPath === undefined) Deno.env.delete("PATH");
    else Deno.env.set("PATH", originalPath);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("terminal origin rejects malformed tmux identities and accepts verified fallbacks", async () => {
  const origin = (values: Record<string, string | undefined>) =>
    resolveTerminalOrigin({ env: (key) => values[key] });
  for (
    const values of [
      { TMUX: "/tmp/socket,77,0" },
      { TMUX_PANE: "%1" },
      { TMUX: "/tmp/socket,77", TMUX_PANE: "%1" },
      { TMUX: "relative,77,0", TMUX_PANE: "%1" },
      { TMUX: "/tmp/socket,0,0", TMUX_PANE: "%1" },
      { TMUX: "/tmp/socket,77,0", TMUX_PANE: "1" },
    ]
  ) assertEquals(await origin(values), undefined);
  assertEquals(await origin({ TTY: " /dev/pts/24 " }), {
    kind: "tty",
    id: "tty:/dev/pts/24",
    tty: "/dev/pts/24",
  });
  assertEquals(await origin({ TERM_SESSION_ID: " tab-1 " }), {
    kind: "session",
    id: "session:tab-1",
  });
  assertEquals(await origin({ TERM_SESSION_ID: "bad\nname" }), undefined);
  assertEquals(
    await resolveTerminalOrigin({ readTerminalOrigin: () => Promise.resolve(undefined) }),
    undefined,
  );
  assertEquals(
    await resolveTerminalOrigin({
      readTerminalOrigin: () => Promise.resolve({ kind: "tty", id: "bad\nid" }),
    }),
    undefined,
  );
  assertEquals(
    await resolveTerminalOrigin({
      readTerminalOrigin: () => Promise.resolve({ kind: "tmux", id: "fake" }),
    }),
    undefined,
  );
});

Deno.test("terminal session IDs use the same rule for resolution, comparison and capacity", async () => {
  const resolve = (id: string) =>
    resolveTerminalOrigin({ env: (name) => name === "TERM_SESSION_ID" ? id : undefined });
  const origin = await resolve("w0t0p0:terminal-1");
  assert(origin);
  assertEquals(sameTerminalOrigin(origin, origin), true);
  assertEquals(sameTerminalOrigin(origin, await resolve("w0t0p0:terminal-2")), false);
  const report = await countTerminalLiveJobs({
    currentTerminal: origin,
    coordinatorSessionId: SESSION_A,
    runs: [],
    nativeListing: { "/root": "running" },
  });
  assertEquals(report.remaining, 3);
  for (const malformed of ["", "  ", "bad\nname", "bad\0name"]) {
    assertEquals(await resolve(malformed), undefined);
    assertEquals(
      sameTerminalOrigin(origin, { kind: "session", id: `session:${malformed}` }),
      "unknown",
    );
  }
});

Deno.test("terminal origin inspects the real caller when no terminal environment is supplied", async () => {
  const names = ["TMUX", "TMUX_PANE", "TTY", "TERM_SESSION_ID"];
  const prior = names.map((name) => Deno.env.get(name));
  try {
    for (const name of names) Deno.env.delete(name);
    const origin = await resolveTerminalOrigin();
    if (origin) {
      assertEquals(origin.kind, "tty");
      assert(/^\/dev\/(pts\/\d+|tty[A-Za-z0-9_.-]+)$/.test(origin.tty ?? ""));
    }
  } finally {
    names.forEach((name, index) => {
      if (prior[index] === undefined) Deno.env.delete(name);
      else Deno.env.set(name, prior[index]!);
    });
  }
});

Deno.test("agy process discovery distinguishes no processes from an unreadable listing", async () => {
  const dir = await Deno.makeTempDir();
  const bin = join(dir, "pgrep");
  const originalPath = Deno.env.get("PATH");
  try {
    Deno.env.set("PATH", `${dir}:${originalPath ?? "/usr/bin:/bin"}`);
    await Deno.writeTextFile(bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assertEquals(await readAgyProcesses(), []);
    await Deno.writeTextFile(bin, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    await assertRejects(() => readAgyProcesses(), Error, "Cannot check Antigravity");
    await Deno.writeTextFile(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await assertRejects(() => readAgyProcesses(), Error, "Cannot check Antigravity");
  } finally {
    if (originalPath === undefined) Deno.env.delete("PATH");
    else Deno.env.set("PATH", originalPath);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("agy idle checks distinguish matching, unrelated and ambiguous processes", async () => {
  const process = (items: Array<{ pid: number; cwd?: string; conversationId?: string }>) => ({
    readAgyProcesses: () => Promise.resolve(items),
  });
  assertEquals(await agyWorkerIdle("worker-1", "/tmp/one", process([])), true);
  assertEquals(
    await agyWorkerIdle(
      "worker-1",
      "/tmp/one",
      process([{ pid: 1, cwd: "/tmp/two", conversationId: "worker-1" }]),
    ),
    false,
  );
  assertEquals(
    await agyWorkerIdle(
      "worker-1",
      "/tmp/one",
      process([{ pid: 1, cwd: "/tmp/one", conversationId: "worker-2" }]),
    ),
    false,
  );
  assertEquals(
    await agyWorkerIdle(
      "worker-1",
      "/tmp/one",
      process([{ pid: 1, cwd: "/tmp/two", conversationId: "worker-2" }]),
    ),
    true,
  );
  // Missing checkout path fails closed for BOTH matching and different conversation IDs.
  for (const conv of ["worker-1", "worker-2"]) {
    await assertRejects(
      () =>
        agyWorkerRunningState("worker-1", "/tmp/one", process([{ pid: 1, conversationId: conv }])),
      Error,
      "ambiguous",
    );
    await assertRejects(
      () => agyWorkerIdle("worker-1", "/tmp/one", process([{ pid: 1, conversationId: conv }])),
      Error,
      "ambiguous",
    );
    await assertRejects(
      () => agyCheckoutIdle("/tmp/one", "worker-1", process([{ pid: 1, conversationId: conv }])),
      Error,
      "ambiguous",
    );
  }
  await assertRejects(
    () => agyWorkerIdle("bad session", "/tmp/one", process([])),
    Error,
    "Invalid",
  );
  await assertRejects(
    () => agyWorkerIdle("worker-1", "/tmp/one", process([{ pid: 1 }])),
    Error,
    "ambiguous",
  );
  await assertRejects(
    () => agyWorkerIdle("worker-1", undefined, process([{ pid: 1, cwd: "/tmp/two" }])),
    Error,
    "without a saved checkout",
  );
  assertEquals(
    await agyCheckoutIdle(
      "/tmp/one",
      "worker-1",
      process([{ pid: 1, cwd: "/tmp/two", conversationId: "worker-1" }]),
    ),
    false,
  );
  assertEquals(
    await agyCheckoutIdle("/tmp/one", "worker-1", process([{ pid: 1, cwd: "/tmp/one" }])),
    false,
  );
  assertEquals(
    await agyCheckoutIdle(
      "/tmp/one",
      "worker-1",
      process([{ pid: 1, cwd: "/tmp/two", conversationId: "worker-2" }]),
    ),
    true,
  );
  await assertRejects(
    () => agyCheckoutIdle("/tmp/one", undefined, process([{ pid: 1 }])),
    Error,
    "ambiguous",
  );
});

Deno.test("production agy process snapshot reads the intended conversation and checkout", async () => {
  const dir = await Deno.makeTempDir();
  const bin = join(dir, "agy");
  await Deno.symlink(Deno.execPath(), bin);
  const worker = new Deno.Command(bin, {
    args: [
      "eval",
      "await new Promise(() => setInterval(() => {}, 1000));",
      "--",
      "--conversation",
      "fixture-conv",
    ],
    cwd: dir,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  try {
    let match = (await readAgyProcesses()).find((item) => item.pid === worker.pid);
    for (let n = 0; n < 30 && !match; n++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      match = (await readAgyProcesses()).find((item) => item.pid === worker.pid);
    }
    assert(match);
    assertEquals(match.cwd, dir);
    assertEquals(match.conversationId, "fixture-conv");
  } finally {
    try {
      worker.kill("SIGTERM");
    } catch { /* already exited */ }
    await worker.status;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("native listing fallback is limited to mocked callers", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    assertEquals(await readCoordinatorNativeListing(SESSION_A, options), {});
    await assertRejects(
      () =>
        readCoordinatorNativeListing(SESSION_A, { ...options, requireFreshNativeListing: true }),
      Error,
      "fresh native agent listing",
    );
  }));

Deno.test("unverified terminal holds even an empty job list and separates possible jobs", async () => {
  for (const count of [0, 1, 12]) {
    const report = await countTerminalLiveJobs({
      terminalOriginFailure:
        "Director cannot link this conversation to a live Codex client in the recorded pane.",
      coordinatorSessionId: SESSION_A,
      runs: [],
      nativeListing: { "/root": "running" },
      externalJobs: Array.from({ length: count }, (_, index) => ({ id: `fixture-${index}` })),
    });
    assertEquals(report.remaining, 0);
    assertEquals(report.jobs.length, 0);
    assertEquals(report.uncertainJobs.length, count);
    assertStringIncludes(report.waitReason ?? "", "cannot link this conversation");
    assert(!(report.waitReason ?? "").includes("in this terminal"));
  }
});

Deno.test("terminal wait explains live, pending, uncertain and unattributed jobs", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const terminal = { kind: "tty" as const, id: "tty:/dev/pts/21", tty: "/dev/pts/21" };
    const elsewhere = { kind: "tty" as const, id: "tty:/dev/pts/22", tty: "/dev/pts/22" };
    const options = fixture.options(SESSION_A, {
      readTerminalOrigin: () => Promise.resolve(terminal),
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, options);
    const request = {
      repository: EPIC_SCOPE.repository,
      number: 9001,
      skill: "work-issue" as const,
      worker: { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" },
    };
    await claimAssignment(run.runId, request, options);
    const uncertain = await claimAssignment(run.runId, { ...request, number: 9002 }, options);
    await recordOutcome(run.runId, uncertain.key, uncertain.handoffId, { exitCode: 1 }, options);
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const report = await countTerminalLiveJobs({
      currentTerminal: terminal,
      coordinatorSessionId: SESSION_A,
      runs: [saved.record],
      nativeListing: { "/root": "running", "/root/helper": "running" },
      externalJobs: [
        { id: "unattributed", tool: "helper" },
        { id: "remote", tool: "helper", terminalOrigin: elsewhere },
      ],
    });
    assertEquals(report.occupied, 4);
    assertEquals(report.elsewhereCount, 1);
    assertEquals(report.remaining, 0);
    for (
      const detail of [
        "live local job",
        "pending launch",
        "uncertain launch",
        "unattributed record",
      ]
    ) {
      assertStringIncludes(report.waitReason ?? "", detail);
    }
  }));

Deno.test("terminal count refuses two native paths claiming the same handoff", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    const request = {
      repository: EPIC_SCOPE.repository,
      number: 9001,
      skill: "work-issue" as const,
      worker: { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" },
    };
    const claim = await claimAssignment(run.runId, request, options);
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const task = await nativeTaskName(
      claim.handoffId,
      request.repository,
      request.number,
      request.skill,
      request.worker.model,
      request.worker.effort,
    );
    await assertRejects(
      () =>
        countTerminalLiveJobs({
          coordinatorSessionId: SESSION_A,
          runs: [saved.record],
          nativeListing: {
            "/root": "running",
            [`/root/a/${task}`]: "running",
            [`/root/b/${task}`]: "running",
          },
        }),
      Error,
      "Native worker ownership is ambiguous",
    );
  }));

Deno.test("a record without a saved reservation still counts its reviewer's own allowance", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A), run = await startRun(EPIC_SCOPE, options);
    await claimAssignment(run.runId, {
      repository: EPIC_SCOPE.repository,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
    }, options);
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const [assignment] = saved.record.assignments;
    delete assignment.handoffs[0].allowanceReservation;
    const counted = (reviewer?: string) => {
      assignment.issueReviewer = reviewer;
      const { counts } = activeAllowanceReservations([saved.record]);
      return Object.entries(counts).filter(([, count]) => count).map(([name]) => name);
    };
    assertEquals(counted("gemini-4-neon-high"), ["claude-code", "agy-gemini"]);
    assertEquals(counted("claude-sonnet-5-5-high"), ["claude-code", "agy-claude-gpt"]);
    assertEquals(counted(), ["codex", "claude-code"]);
  }));

Deno.test("pending reservation verification reproduces 54% vs 42% math and fails closed on every mismatch", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, "work on urgent issues");
    const optsA = fixture.options(SESSION_A, {
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9], "agy-gemini": [0.4392, 0.9498] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.12 },
    });
    const optsB = fixture.options(SESSION_B, {
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9, 0.95] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.15 },
    });
    const runB = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-back",
      goal: "Earlier Gemini work",
    }, optsB);
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 101,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, optsB);
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 102,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, optsB);

    const runA = await startRun(EPIC_SCOPE, optsA);
    const worker = { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" };
    const claim = await claimAssignment(runA.runId, {
      repository: EPIC_SCOPE.repository,
      number: 2355,
      skill: "work-issue",
      worker,
    }, optsA);
    const routeId = crypto.randomUUID();
    await recordRoutingIntent(runA.runId, {
      id: routeId,
      assignment: claim.key,
      handoffId: claim.handoffId,
      originalLabel: "Opus",
      workerLabel: "Neon",
      reviewer: "Astra",
      metadataDigest: "a".repeat(64),
      capacitySourceRef: "plan:fixture",
      capacityObservedAt: new Date(Date.now() - 1000).toISOString(),
      capacityValidUntil: new Date(Date.now() + 60_000).toISOString(),
      status: "intended",
      recordedAt: new Date().toISOString(),
    }, optsA);

    const savedA = await readRun(runA.runId, optsA);
    const savedB = await readRun(runB.runId, optsB);
    assert("record" in savedA && "record" in savedB);
    const runs = [savedB.record, savedA.record];

    // Without exclusion, the two 15% + pending 12% reservations total 42%, so re-adding 12%
    // reproduces the erroneous 54% charge and fails at 43.92%.
    const unexcluded = activeAllowanceReservations(runs);
    assertEquals(Number(unexcluded.minimums["agy-gemini"].toFixed(2)), 0.42);
    assertEquals(
      allowanceFitsWithReservations({
        remaining: [0.4392, 0.9498],
        activeReserved: unexcluded.minimums["agy-gemini"],
        required: 0.12,
      }),
      false,
    );

    // With verified exclusion, only the two 15% competing reservations (30%) count.
    const verifiedExclude = verifyPendingReservation({
      runs,
      runId: runA.runId,
      coordinatorSessionId: SESSION_A,
      claim: {
        runId: runA.runId,
        key: claim.key,
        handoffId: claim.handoffId,
        routeId,
        worker,
        reviewer: "Astra",
      },
      expectedMinimums: { codex: 0.1, "agy-gemini": 0.12 },
    });
    const excluded = activeAllowanceReservations(runs, verifiedExclude);
    assertEquals(Number(excluded.minimums["agy-gemini"].toFixed(2)), 0.30);

    // 43.92% and 42% fit; 41.99% reports the exact shortfall with allowance, window, and figures.
    assertEquals(
      evaluateAllowanceFit({
        allowance: "agy-gemini",
        remaining: [0.4392, 0.9498],
        activeReserved: excluded.minimums["agy-gemini"],
        activeCount: excluded.counts["agy-gemini"],
        unsized: excluded.unsized["agy-gemini"],
        required: 0.12,
      }).fits,
      true,
    );
    assertEquals(
      evaluateAllowanceFit({
        allowance: "agy-gemini",
        remaining: [0.42, 0.9498],
        activeReserved: excluded.minimums["agy-gemini"],
        activeCount: excluded.counts["agy-gemini"],
        unsized: excluded.unsized["agy-gemini"],
        required: 0.12,
      }).fits,
      true,
    );
    const shortfall = evaluateAllowanceFit({
      allowance: "agy-gemini",
      remaining: [0.4199, 0.9498],
      activeReserved: excluded.minimums["agy-gemini"],
      activeCount: excluded.counts["agy-gemini"],
      unsized: excluded.unsized["agy-gemini"],
      required: 0.12,
    });
    assertEquals(shortfall.fits, false);
    assertEquals(shortfall.reason, "shortfall");
    assertEquals(shortfall.limitingWindow, "weekly");
    assertStringIncludes(shortfall.detail ?? "", "agy-gemini");
    assertStringIncludes(shortfall.detail ?? "", "weekly");
    assertStringIncludes(shortfall.detail ?? "", "41.99% remaining");
    assertStringIncludes(shortfall.detail ?? "", "30% reserved for other work");
    assertStringIncludes(shortfall.detail ?? "", "12% needed");

    // Lowering only the 5h window names the 5h window.
    const fiveHourShortfall = evaluateAllowanceFit({
      allowance: "agy-gemini",
      remaining: [0.4392, 0.4199],
      activeReserved: excluded.minimums["agy-gemini"],
      activeCount: excluded.counts["agy-gemini"],
      unsized: excluded.unsized["agy-gemini"],
      required: 0.12,
    });
    assertEquals(fiveHourShortfall.fits, false);
    assertEquals(fiveHourShortfall.limitingWindow, "5h");
    assertStringIncludes(fiveHourShortfall.detail ?? "", "5h");

    // Unsized competing reservation fails closed with unsized-reservation reason.
    const unsizedFit = evaluateAllowanceFit({
      allowance: "agy-gemini",
      remaining: [0.9, 0.9],
      activeReserved: 0.15,
      activeCount: 2,
      unsized: 1,
      required: 0.12,
    });
    assertEquals(unsizedFit.fits, false);
    assertEquals(unsizedFit.reason, "unsized-reservation");
    assertStringIncludes(unsizedFit.detail ?? "", "Missing estimate");

    // Fail-closed identity checks: wrong run, wrong owner, replaced handoff, wrong worker/effort,
    // mismatched amount, released reservation, uncertain assignment, consumed route.
    const baseClaim = {
      runId: runA.runId,
      key: claim.key,
      handoffId: claim.handoffId,
      routeId,
      worker,
      reviewer: "Astra",
    };
    assertThrows(
      () =>
        verifyPendingReservation({
          runs,
          runId: runA.runId,
          coordinatorSessionId: SESSION_A,
          claim: { ...baseClaim, runId: runB.runId },
        }),
      Error,
      "different Director run",
    );
    assertThrows(
      () =>
        verifyPendingReservation({
          runs,
          runId: runA.runId,
          coordinatorSessionId: SESSION_B,
          claim: baseClaim,
        }),
      Error,
      "coordinator owner changed",
    );
    assertThrows(
      () =>
        verifyPendingReservation({
          runs,
          runId: runA.runId,
          coordinatorSessionId: SESSION_A,
          claim: { ...baseClaim, handoffId: crypto.randomUUID() },
        }),
      Error,
      "replaced",
    );
    assertThrows(
      () =>
        verifyPendingReservation({
          runs,
          runId: runA.runId,
          coordinatorSessionId: SESSION_A,
          claim: { ...baseClaim, worker: { ...worker, effort: "xhigh" } },
        }),
      Error,
      "worker, tool, or effort",
    );
    assertThrows(
      () =>
        verifyPendingReservation({
          runs,
          runId: runA.runId,
          coordinatorSessionId: SESSION_A,
          claim: baseClaim,
          expectedMinimums: { codex: 0.1, "agy-gemini": 0.15 },
        }),
      Error,
      "disagrees with the current plan",
    );

    const releasedRun = structuredClone(savedA.record);
    releasedRun.assignments[0].handoffs[0].allowanceReservation!.releasedAt = new Date()
      .toISOString();
    assertThrows(
      () =>
        verifyPendingReservation({
          runs: [savedB.record, releasedRun],
          runId: runA.runId,
          coordinatorSessionId: SESSION_A,
          claim: baseClaim,
        }),
      Error,
      "already released",
    );

    const uncertainRun = structuredClone(savedA.record);
    uncertainRun.assignments[0].status = "uncertain";
    assertThrows(
      () =>
        verifyPendingReservation({
          runs: [savedB.record, uncertainRun],
          runId: runA.runId,
          coordinatorSessionId: SESSION_A,
          claim: baseClaim,
        }),
      Error,
      "uncertain",
    );

    const launchingRun = structuredClone(savedA.record);
    launchingRun.routingIntents![0].status = "launching";
    assertThrows(
      () =>
        verifyPendingReservation({
          runs: [savedB.record, launchingRun],
          runId: runA.runId,
          coordinatorSessionId: SESSION_A,
          claim: baseClaim,
        }),
      Error,
      "already been consumed",
    );

    // Ensure saving modified record was never needed for the real stored run.
    await saveRecord(savedA.record, optsA);
  }));

Deno.test("a finished worker's reviewer share ends only with current evidence about its own review", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9, 0.9] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.15 },
    });
    const { runId } = await startRun(EPIC_SCOPE, director), repository = EPIC_SCOPE.repository;
    for (const number of [2355, 2356]) {
      await claimAssignment(runId, {
        repository,
        number,
        skill: "work-issue",
        worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
        issueReviewer: "gemini-4-neon-high",
      }, director);
    }
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const { record } = saved, ended = "2026-12-24T12:00:00.000Z", head = "a".repeat(40);
    record.assignments.forEach((item, index) => {
      item.status = "completed";
      item.pullRequest = {
        number: 71 + index,
        verifiedHead: head,
        baseBranch: "dev",
        baseTip: head,
      };
      item.handoffs[0].allowanceReservation!.releasedAt = ended;
    });
    const key = `pr:${repository}#71`;
    const gemini = (
      change: (next: typeof record) => void = () => {},
      claim?: Parameters<typeof activeAllowanceReservations>[1],
      others: typeof record[] = [],
      unknown = 0,
    ) => {
      const next = structuredClone(record);
      change(next);
      const { minimums, counts, unsized } = activeAllowanceReservations([next, ...others], claim);
      assertEquals([minimums.codex, counts.codex, unsized["agy-gemini"]], [0, 0, unknown]);
      return minimums["agy-gemini"];
    };
    /** Another assignment for pull request 71, holding no allowance of its own. */
    const later = (
      status: "completed" | "failed" | "dispatched",
      intendedAt: string,
    ) =>
    (next: typeof record) => {
      const review = structuredClone(next.assignments[0]);
      Object.assign(review, { key, targetKind: "pr", number: 71, skill: "pr-review", status });
      review.handoffs[0].intendedAt = intendedAt;
      next.assignments.push(review);
    };
    const pullRequest = {
      repository,
      number: 71,
      title: "Finished work",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      headBranch: "feature",
      head,
      base: head,
      baseBranch: "dev",
    };
    const approval = { head, baseTip: head, reviewer: "Neon" };
    const ref = { repo: repository, number: 2356 }, old = "c".repeat(40);
    const receipt = { repository, number: 71, head, baseBranch: "dev", baseTip: head };
    const queue = (action: string, refreshedAt: string) => (next: typeof record) =>
      next.reviewQueue = {
        items: [{ repository, number: 71, action, reason: action }],
        readAt: refreshedAt,
        refreshedAt,
      };
    const tracked = (state: "open" | "closed", readAt?: string, refreshedAt = readAt) =>
    (
      next: typeof record,
    ) => {
      next.pullRequests = [{ pullRequest: { ...pullRequest, state } }];
      next.pullRequestsReadAt = readAt;
      next.pullRequestsRefreshedAt = refreshedAt;
    };
    // Both finished issues still wait for their reviews. Evidence about an older commit, another
    // target branch, an open pull request or an earlier queue read settles nothing.
    for (
      const waiting of [
        undefined,
        later("failed", "2026-12-24T13:00:00.000Z"),
        later("completed", "2026-12-24T11:00:00.000Z"),
        // A review that has ended counts only through a result that covers the current refs.
        later("completed", "2026-12-24T13:00:00.000Z"),
        (next: typeof record) => {
          later("completed", "2026-12-24T13:00:00.000Z")(next);
          next.reviewReceipts = [{ ...receipt, baseTip: old, reviewer: "Neon" }];
        },
        (next: typeof record) => {
          later("dispatched", "2026-12-24T13:00:00.000Z")(next);
          Object.assign(next.assignments[2].handoffs[0], {
            outcome: { status: "dispatched", turnStatus: "finished" },
          });
        },
        (next: typeof record) => next.pullRequests = [{ pullRequest }],
        (next: typeof record) => next.assignments[0].pullRequest!.merge = "open",
        (next: typeof record) =>
          next.pullRequests = [{
            pullRequest: { ...pullRequest, head: old },
            approval: { ...approval, head: old },
          }],
        (next: typeof record) =>
          next.pullRequests = [{ pullRequest: { ...pullRequest, baseBranch: "main" }, approval }],
        (next: typeof record) =>
          next.pullRequests = [{ pullRequest, approval: { ...approval, baseTip: old } }],
        (next: typeof record) =>
          next.reviewReceipts = [{ ...receipt, baseTip: old, reviewer: "Neon" }],
        (next: typeof record) => {
          delete next.assignments[0].pullRequest!.baseTip;
          next.pullRequests = [{ pullRequest, approval }];
        },
        tracked("closed", "2026-12-24T11:00:00.000Z"),
        // A closure whose time is unknown, incomplete, reversed or in the future may be an old one.
        tracked("closed"),
        tracked("closed", undefined, "2026-12-24T13:00:00.000Z"),
        tracked("closed", "2026-12-24T13:00:00.000Z", null as unknown as string),
        tracked("closed", "2026-12-24T14:00:00.000Z", "2026-12-24T13:00:00.000Z"),
        tracked("closed", "2099-12-24T13:00:00.000Z"),
        (next: typeof record) => {
          queue("closed", "2026-12-24T13:00:00.000Z")(next);
          delete (next.reviewQueue as { readAt?: string }).readAt;
        },
        // An open answer without a time may be the newest one.
        (next: typeof record) => {
          queue("closed", "2026-12-24T13:00:00.000Z")(next);
          tracked("open")(next);
        },
        // Reopened after it was closed, whichever of the two reads saw it last.
        (next: typeof record) => {
          queue("closed", "2026-12-24T13:00:00.000Z")(next);
          tracked("open", "2026-12-24T14:00:00.000Z")(next);
        },
        (next: typeof record) => {
          tracked("closed", "2026-12-24T13:00:00.000Z")(next);
          queue("blocked", "2026-12-24T14:00:00.000Z")(next);
        },
        (next: typeof record) => {
          tracked("closed", "2026-12-24T13:00:00.000Z")(next);
          queue("blocked", "2026-12-24T13:00:00.000Z")(next);
        },
        (next: typeof record) =>
          next.reviewReceipts = [{ ...receipt, head: old, reviewer: "Neon" }],
        (next: typeof record) =>
          next.reviewReceipts = [{ ...receipt, baseBranch: "main", reviewer: "Neon" }],
        queue("closed", "2026-12-24T11:00:00.000Z"),
        // Only a queue that names the ending shows one.
        (next: typeof record) => {
          queue("closed", "2026-12-24T13:00:00.000Z")(next);
          Object.assign((next.reviewQueue as { items: object[] }).items[0], {
            reason: "unreadable",
          });
        },
        queue("blocked", "2026-12-24T13:00:00.000Z"),
      ]
    ) assertEquals(gemini(waiting), 0.3);
    // The same holds for what another, already completed run saved about an older commit.
    const past = structuredClone(record);
    Object.assign(past, {
      runId: "past",
      status: "complete",
      assignments: [],
      pullRequests: [{
        pullRequest: { ...pullRequest, head: old },
        approval: { ...approval, head: old },
      }],
    });
    assertEquals(gemini(undefined, undefined, [past]), 0.3);
    // The newest read of any run decides whether a closed pull request reopened.
    const other = (state: "open" | "closed", readAt: string) => {
      const next = structuredClone(past);
      next.runId = `${state}-${readAt}`;
      tracked(state, readAt)(next);
      return next;
    };
    const closed = other("closed", "2026-12-24T13:00:00.000Z");
    assertEquals(gemini(undefined, undefined, [closed]), 0.15);
    const reopened = other("open", "2026-12-24T14:00:00.000Z");
    assertEquals(gemini(undefined, undefined, [closed, reopened]), 0.3);
    assertEquals(gemini(undefined, undefined, [reopened, closed]), 0.3);
    // A queue refresh can see it reopened at any moment until it ends.
    const during = (extra = {}) => {
      const next = structuredClone(past);
      Object.assign(next, { runId: "queue", pullRequests: undefined });
      next.reviewQueue = {
        items: [{ repository, number: 71, action: "blocked", ...extra }],
        readAt: "2026-12-24T12:58:00.000Z",
        refreshedAt: "2026-12-24T13:05:00.000Z",
      };
      return next;
    };
    assertEquals(gemini(undefined, undefined, [closed, during()]), 0.3);
    // A review counts only for the refs that were read last, wherever it was saved.
    const moved = during();
    const reading = {
      repository,
      number: 71,
      state: "open" as const,
      head,
      baseBranch: "dev",
      baseTip: old,
      readAt: "2026-12-24T12:58:00.000Z",
      refreshedAt: "2026-12-24T13:05:00.000Z",
    };
    Object.assign(moved.reviewQueue as object, { readings: [reading] });
    const reviewed = (baseTip: string) => (next: typeof record) =>
      next.reviewReceipts = [{ ...receipt, baseTip, reviewer: "Neon" }];
    assertEquals(gemini(reviewed(head), undefined, [moved]), 0.3);
    assertEquals(gemini(reviewed(old), undefined, [moved]), 0.15);
    // A read that ended last may have begun first, so a review has to cover both of two that overlap.
    const overlapping = (readAt: string, refreshedAt: string) => {
      const next = during();
      Object.assign(next, { runId: "overlapping" });
      Object.assign(next.reviewQueue as object, {
        readings: [{ ...reading, baseTip: head, readAt, refreshedAt }],
      });
      return next;
    };
    const inside = overlapping("2026-12-24T13:01:00.000Z", "2026-12-24T13:02:00.000Z");
    assertEquals(gemini(reviewed(old), undefined, [moved, inside]), 0.3);
    assertEquals(gemini(reviewed(head), undefined, [moved, inside]), 0.3);
    const before = overlapping("2026-12-24T12:50:00.000Z", "2026-12-24T12:55:00.000Z");
    assertEquals(gemini(reviewed(old), undefined, [moved, before]), 0.15);
    // A read that began before the work ended may have missed its result. A later one settles it.
    const spanning = (readAt: string, refreshedAt: string) => {
      const next = during();
      Object.assign(next.reviewQueue as object, {
        readings: [{ ...reading, readAt, refreshedAt }],
      });
      return next;
    };
    const across = spanning("2026-12-24T11:59:00.000Z", "2026-12-24T12:01:00.000Z");
    assertEquals(gemini(reviewed(old), undefined, [across]), 0.3);
    assertEquals(gemini(reviewed(head), undefined, [across]), 0.3);
    const earlier = spanning("2026-12-24T11:59:00.000Z", "2026-12-24T11:59:59.000Z");
    assertEquals(gemini(reviewed(old), undefined, [earlier]), 0.3);
    const after = spanning("2026-12-24T12:00:01.000Z", "2026-12-24T12:01:00.000Z");
    assertEquals(gemini(reviewed(old), undefined, [after]), 0.15);
    // A read with a start and no end replaces nothing, so the review must still cover the other one.
    const unended = other("open", "2026-12-24T15:00:00.000Z");
    delete unended.pullRequestsRefreshedAt;
    unended.pullRequests![0].baseTip = head;
    assertEquals(gemini(reviewed(head), undefined, [moved, unended]), 0.3);
    // Director read the worker's own refs after the work ended. An earlier read of the queue says
    // nothing about them, one that overlaps or touches leaves both open, and a later one replaces
    // them.
    const verified = (tip: string) => (next: typeof record) => {
      Object.assign(next.assignments[0].pullRequest!, {
        readAt: "2026-12-24T12:10:00.000Z",
        refreshedAt: "2026-12-24T12:20:00.000Z",
      });
      reviewed(tip)(next);
    };
    for (
      const [from, to, seen, own] of [
        ["12:02", "12:05", 0.3, 0.15],
        ["12:05", "12:15", 0.3, 0.3],
        ["12:15", "12:30", 0.3, 0.3],
        ["12:20", "12:30", 0.3, 0.3],
        ["12:21", "12:30", 0.15, 0.3],
      ] as const
    ) {
      const read = spanning(`2026-12-24T${from}:00.000Z`, `2026-12-24T${to}:00.000Z`);
      assertEquals(gemini(verified(old), undefined, [read]), seen, from);
      assertEquals(gemini(verified(head), undefined, [read]), own, from);
    }
    const early = other("closed", "2026-12-24T12:15:00.000Z");
    assertEquals(gemini(verified(old), undefined, [early]), 0.3);
    const touching = other("closed", "2026-12-24T12:20:00.000Z");
    assertEquals(gemini(verified(old), undefined, [touching]), 0.3);
    assertEquals(gemini(verified(old), undefined, [closed]), 0.15);
    // A later read replaces an earlier one even while a third one overlaps both. Nothing else goes.
    const seen = (tip: string, from: string, to: string) => {
      const next = during();
      Object.assign(next, { runId: from });
      Object.assign(next.reviewQueue as object, {
        readings: [{
          ...reading,
          baseTip: tip,
          readAt: `2026-12-24T${from}:00.000Z`,
          refreshedAt: `2026-12-24T${to}:00.000Z`,
        }],
      });
      return next;
    };
    const wide = seen(old, "12:12", "12:17"), last = seen(old, "12:15", "12:16");
    const obsolete = seen(head, "12:13", "12:14"), overlaps = seen(head, "12:13", "12:15");
    for (const [middle, expected] of [[obsolete, 0.15], [overlaps, 0.3]] as const) {
      for (const order of [[wide, middle, last], [last, middle, wide], [middle, last, wide]]) {
        assertEquals(gemini(reviewed(old), undefined, order), expected);
        assertEquals(gemini(reviewed(head), undefined, order), 0.3);
      }
    }
    // A read that claims to have ended after its run was saved proves nothing, not even once a later
    // save makes that time look possible.
    for (
      const impossible of [
        (next: typeof record) => {
          tracked("closed", "2026-12-24T13:00:00.000Z")(next);
          // Only a run about pull requests tracks them.
          next.scope = { kind: "prs", repository, goal: "PRs" };
        },
        (next: typeof record) => {
          queue("closed", "2026-12-24T13:00:00.000Z")(next);
        },
        (next: typeof record) => {
          queue("closed", "2026-12-24T13:00:00.000Z")(next);
          Object.assign(next.reviewQueue as object, {
            readings: [{
              ...reading,
              state: "closed",
              readAt: "2026-12-24T13:00:00.000Z",
              refreshedAt: "2026-12-24T13:00:00.000Z",
            }],
          });
        },
        // The worker's own refs were read at an unknown moment, so an earlier review of other refs
        // does not settle them.
        (next: typeof record) => {
          reviewed(old)(next);
          Object.assign(next.assignments[0].pullRequest!, {
            readAt: "2026-12-24T12:50:00.000Z",
            refreshedAt: "2026-12-24T12:50:00.000Z",
          });
          Object.assign(next, { reviewQueue: seen(old, "12:10", "12:20").reviewQueue });
        },
      ]
    ) {
      const early = structuredClone(record);
      for (const { worker, handoffs } of early.assignments) {
        worker.sessionRef = "terra";
        handoffs[0].outcome = {
          status: "dispatched",
          reportedModel: worker.model,
          sessionRef: "terra",
          observedEffort: worker.effort,
          turnStatus: "finished",
          reason: "Started",
          recordedAt: ended,
        };
      }
      impossible(early);
      early.updatedAt = "2026-12-24T12:30:00.000Z";
      const read = parseRunRecord(early, early.runId);
      assertEquals(gemini((next) => Object.assign(next, read)), 0.3);
      read.updatedAt = "2026-12-24T18:00:00.000Z";
      const again = parseRunRecord(read, read.runId);
      assertEquals(gemini((next) => Object.assign(next, again)), 0.3);
      // A genuine later read settles it.
      const later = other("closed", "2026-12-24T19:00:00.000Z");
      assertEquals(gemini((next) => Object.assign(next, again), undefined, [later]), 0.15);
    }
    // A target that could not be read settles nothing.
    Object.assign(moved.reviewQueue as object, { readings: [{ ...reading, baseTip: undefined }] });
    assertEquals(gemini(reviewed(head), undefined, [moved]), 0.3);
    const again = other("closed", "2026-12-24T15:00:00.000Z");
    assertEquals(gemini(undefined, undefined, [closed, reopened, again]), 0.15);
    // One of them is reviewed, approved, closed, merged or no longer part of the run.
    for (
      const settled of [
        (next: typeof record) => next.pullRequests = [{ pullRequest, baseTip: head, approval }],
        (next: typeof record) =>
          next.pullRequests = [{ pullRequest: { ...pullRequest, state: "merged" } }],
        (next: typeof record) => next.assignments[0].pullRequest!.merge = "merged",
        (next: typeof record) => next.reviewReceipts = [{ ...receipt, reviewer: "Neon" }],
        (next: typeof record) => next.selectedIssueRefs = [ref],
        queue("closed", "2026-12-24T13:00:00.000Z"),
        tracked("closed", "2026-12-24T13:00:00.000Z"),
      ]
    ) assertEquals(gemini(settled), 0.15);
    // A review without an estimate still counts, as one whose size is unknown.
    const unsized = (next: typeof record) =>
      delete next.assignments[0].handoffs[0].allowanceReservation!.minimums;
    assertEquals(gemini(unsized, undefined, [], 1), 0.15);
    // A review that is still running holds its own share in place of the one it took over.
    const running = structuredClone(record);
    later("dispatched", "2026-12-24T13:00:00.000Z")(running);
    delete running.assignments[2].handoffs[0].allowanceReservation!.releasedAt;
    assertEquals(activeAllowanceReservations([running]).minimums["agy-gemini"], 0.3);
    // It gives that share back if it ends without a result, so the larger of the two is held.
    const [, , review] = running.assignments, { allowanceReservation } = review.handoffs[0];
    const replaced = (own?: number, before?: number, other: Partial<typeof review> = {}) => {
      const next = structuredClone(running), [work, , taken] = next.assignments;
      Object.assign(taken, other);
      const set = (item: typeof work, amount?: number) =>
        item.handoffs[0].allowanceReservation!.minimums = amount ? { "agy-gemini": amount } : {};
      set(work, before);
      set(taken, own);
      taken.handoffs[0].allowanceReservation!.allowances = ["agy-gemini"];
      const { minimums, counts, unsized } = activeAllowanceReservations([next]);
      return [minimums["agy-gemini"], counts["agy-gemini"], unsized["agy-gemini"]];
    };
    assertEquals(allowanceReservation!.releasedAt, undefined);
    assertEquals(replaced(0.05, 0.2), [0.35, 2, 0]);
    assertEquals(replaced(0.2, 0.05), [0.35, 2, 0]);
    assertEquals(replaced(undefined, 0.2), [0.15, 2, 1]);
    assertEquals(replaced(0.05, undefined), [0.15, 2, 1]);
    // So does a repair that takes over, but one that is completed has settled the earlier work.
    assertEquals(replaced(0.05, 0.2, { skill: "fix-pr" }), [0.35, 2, 0]);
    assertEquals(replaced(0.05, 0.2, { skill: "fix-pr", status: "completed" }), [0.15, 1, 0]);
    // A review that has ended without a result gives the share back and holds nothing itself.
    assertEquals(replaced(0.05, 0.2, { status: "failed" }), [0.35, 2, 0]);
    // A continuation covers the larger of its own estimate and the share it would give back.
    const continued = (own?: number, before?: number) => {
      const next = structuredClone(record), [work] = next.assignments;
      const [{ allowanceReservation: held }] = work.handoffs;
      const sized = (amount?: number) => ({
        ...held!,
        minimums: { codex: 0.1, ...(amount ? { "agy-gemini": amount } : {}) },
      });
      const { releasedAt: _none, ...proposed } = sized(own);
      Object.assign(work, {
        status: "dispatched",
        continuation: {
          id: "next",
          heldReservation: sized(before),
          allowanceReservation: proposed,
        },
      });
      const { minimums, counts, unsized } = activeAllowanceReservations([next]);
      return [minimums["agy-gemini"], counts["agy-gemini"], unsized["agy-gemini"], minimums.codex];
    };
    assertEquals(continued(0.05, 0.2), [0.35, 2, 0, 0.1]);
    assertEquals(continued(0.2, 0.05), [0.35, 2, 0, 0.1]);
    assertEquals(continued(undefined, 0.2), [0.15, 2, 1, 0.1]);
    assertEquals(continued(0.05, undefined), [0.15, 2, 1, 0.1]);
    // A claim takes over its own pull request's share and leaves every other one in place.
    const own = { runId, key, onlyIntended: true };
    assertEquals(gemini(undefined, own), 0.15);
    assertEquals(gemini(unsized, own), 0.15);
    assertEquals(gemini(undefined, { ...own, key: `pr:${repository}#99` }), 0.3);
  }));

Deno.test("two refused follow-ups keep the last delivered turn's shared PR review allowance", async () => {
  for (const delivered of [false, true]) {
    let run = endOriginal(heldRun(reservation({ codex: 0.2 }), TERRA));
    run.assignments[0].issueReviewer = "Astra";
    run.assignments[0].pullRequest = { number: 71 };
    if (delivered) {
      run = observeContinuation(
        proceed(run, "finished", reservation({ codex: 0.1 })),
        OTHER_KEY,
        "finished",
        { sessionRef: "conversation-1", reportedModel: TERRA.model, turnStatus: "finished" },
        true,
        true,
        RELEASED,
      );
    }
    for (const id of ["refused-1", "refused-2"]) {
      run = observeContinuation(
        proceed(run, id, reservation({ codex: 0.3 }), AFTER),
        OTHER_KEY,
        id,
        { notStarted: true },
        true,
        undefined,
        AFTER,
      );
      const { counts, minimums } = activeAllowanceReservations([run]);
      const needs = await continuationNeeds(
        { coordinatorSessionId: SESSION_B, runs: [run], nativeListing: {}, externalJobs: [] },
        run,
        run.assignments[0],
        reservation({ codex: 0.05 }),
      );
      const expected = delivered ? 0.1 : 0.2;
      assertEquals([counts.codex, minimums.codex, needs.get("codex")], [1, expected, expected], id);
    }
  }
});

for (const worker of [NEON, TERRA]) {
  Deno.test(worker.model + " leaves one claimable review after finishing a PR", async () => {
    const shared = worker.tool === "codex";
    const saved = reservation(shared ? { codex: 0.2 } : { "agy-gemini": 0.1, codex: 0.2 });
    const finished = endOriginal(heldRun(saved, worker));
    const [work] = finished.assignments;
    const { repository } = work, number = 71, head = "a".repeat(40), baseTip = "b".repeat(40);
    const key = "pr:" + repository + "#" + number;
    work.issueReviewer = "Astra";
    work.pullRequest = { number, verifiedHead: head, baseBranch: "dev", baseTip };
    const run = await reconcileAllowances(finished, {
      inspectAllowanceWorker: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
      readExternalJobs: () => Promise.resolve([]),
      readTerminalOrigin: () => Promise.resolve(undefined),
    }, RELEASED);
    const held = run.assignments[0].handoffs[0].allowanceReservation!;
    assertEquals(held.releases?.map((item) => item.allowance) ?? [], shared ? [] : ["agy-gemini"]);
    const total = (record: RunRecord) => activeAllowanceReservations([record]).minimums.codex;
    assertEquals(total(run), 0.2);
    const claim = { runId: run.runId, key, onlyIntended: true };
    const reserved = activeAllowanceReservations([run], claim).minimums.codex;
    assertEquals(reserved, 0);
    assert(
      allowanceFitsWithReservations({ remaining: [0.3], activeReserved: reserved, required: 0.2 }),
    );

    const reviewed = structuredClone(run);
    reviewed.reviewReceipts = [{
      repository,
      number,
      head,
      baseBranch: "dev",
      baseTip,
      reviewer: "Astra",
    }];
    assertEquals(total(reviewed), 0);
    for (const state of ["closed", "merged"]) {
      const settled = structuredClone(run);
      settled.updatedAt = AFTER;
      settled.reviewQueue = {
        readings: [{ repository, number, state, readAt: AFTER, refreshedAt: AFTER }],
      };
      assertEquals(total(settled), 0);
    }

    const running = structuredClone(run);
    const astra = { ...TERRA, model: "gpt-6.3-astra" };
    const [review] = recordHandoffOutcome(
      heldRun(reservation({ codex: 0.2 }), astra, "pr-review"),
      OTHER_KEY,
      "handoff-1",
      { reportedModel: astra.model, sessionRef: "reviewer" },
      AFTER,
    ).assignments;
    Object.assign(review, { key, targetKind: "pr", number });
    review.handoffs[0].intendedAt = AFTER;
    running.assignments.push(review);
    assertEquals(total(running), 0.2);

    // A turn with conflicting activity is still reserved, even for the PR's own claim.
    const unknown = structuredClone(finished);
    unknown.assignments[0].handoffs[0].allowanceReservation!.activityUnverified = true;
    assertEquals(activeAllowanceReservations([unknown], claim).minimums.codex, 0.2);
    unknown.assignments[0].status = "completed";
    assertEquals(total(unknown), 0.2);
    assertEquals(activeAllowanceReservations([unknown], claim).minimums.codex, 0);
  });
}

Deno.test("finished Codex work keeps the Codex share of the reviewer that its route named", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9] }),
      allowanceMinimums: { codex: 0.1 },
    });
    const { runId } = await startRun(EPIC_SCOPE, director), { repository } = EPIC_SCOPE;
    await claimAssignment(runId, {
      repository,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, director);
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const { record } = saved, [work] = record.assignments, handoffId = work.handoffs[0].id;
    work.status = "completed";
    work.pullRequest = { number: 71 };
    work.handoffs[0].allowanceReservation!.releasedAt = "2026-12-24T12:00:00.000Z";
    const shares = (reviewer: string | undefined, kind: "fallback" | "transfer", sized = true) => {
      const next = structuredClone(record);
      if (!sized) delete next.assignments[0].handoffs[0].allowanceReservation!.minimums;
      const intent = kind === "fallback" ? { handoffId } : { nextHandoffId: handoffId };
      if (reviewer) {
        Object.assign(next, {
          [kind === "fallback" ? "routingIntents" : "transferIntents"]: [{ ...intent, reviewer }],
        });
      }
      const { minimums, unsized } = activeAllowanceReservations([next]);
      return [minimums.codex, unsized.codex, unsized["agy-gemini"]];
    };
    for (const kind of ["fallback", "transfer"] as const) {
      assertEquals(shares("Astra", kind), [0.1, 0, 0]);
      // Without an estimate it still counts, as a share whose size is unknown.
      assertEquals(shares("Astra", kind, false), [0, 1, 0]);
      // The route's own reviewer decides, not the Codex review that is otherwise assumed.
      assertEquals(shares("Neon", kind, false), [0, 0, 1]);
    }
    // An older record that names no reviewer was reserved for a review on Codex.
    assertEquals(shares(undefined, "transfer", false), [0, 1, 0]);
  }));

Deno.test("each refresh saves when it read the pull requests, so a reopened one waits again", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    let at = "2026-12-24T11:00:00.000Z", state: "open" | "closed" = "open";
    const director = fixture.options(SESSION_A, {
      now: () => new Date(at),
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9] }),
      allowanceMinimums: { codex: 0.1 },
    });
    const { repository } = EPIC_SCOPE, head = "a".repeat(40);
    const { runId } = await startRun({ kind: "prs", repository, goal: "PRs" }, director);
    const read = () => ({
      repository,
      number: 71,
      title: "Finished work",
      state,
      draft: false,
      owner: "author",
      headRepository: repository,
      headBranch: "feature",
      head,
      base: head,
      baseBranch: "dev",
    });
    const refresh = async (to: typeof state, when: string) => {
      [state, at] = [to, when];
      await refreshPullRequestRun(runId, {
        open: () => {
          at = new Date(Date.parse(when) + 60_000).toISOString();
          return Promise.resolve(state === "open" ? [read()] : []);
        },
        read: () => Promise.resolve(read()),
        baseTip: () => Promise.resolve(head),
      }, director);
      const saved = await readRun(runId, director);
      assert("record" in saved);
      const { pullRequestsReadAt, pullRequestsRefreshedAt } = saved.record;
      const ended = new Date(Date.parse(when) + 60_000).toISOString();
      assertEquals([pullRequestsReadAt, pullRequestsRefreshedAt], [when, ended]);
      return saved.record;
    };
    const opened = await refresh("open", at);
    /** A repair in another run, finished at noon, whose review is still owed. */
    const owed = structuredClone(opened);
    Object.assign(owed, { runId: "repair", pullRequests: undefined });
    owed.assignments = [{
      key: `pr:${repository}#71`,
      targetKind: "pr",
      repository,
      number: 71,
      skill: "fix-pr",
      status: "completed",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
      pullRequest: { number: 71 },
      handoffs: [{
        id: "repair",
        intendedAt: "2026-12-24T11:00:00.000Z",
        allowanceReservation: {
          allowances: ["codex"],
          minimums: { codex: 0.1 },
          reservedAt: "2026-12-24T11:00:00.000Z",
          releasedAt: "2026-12-24T12:00:00.000Z",
        },
      }],
    }] as unknown as typeof owed.assignments;
    const held = (record: typeof owed) =>
      activeAllowanceReservations([owed, record]).minimums.codex;
    assertEquals(held(opened), 0.1);
    assertEquals(held(await refresh("closed", "2026-12-24T13:00:00.000Z")), 0);
    assertEquals(held(await refresh("open", "2026-12-24T14:00:00.000Z")), 0.1);
  }));

Deno.test("a writer lock counts as free only after three reads of the lock list miss it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "lock-reads-" });
  try {
    const lock = join(dir, "thread.lock");
    await Deno.writeTextFile(lock, "");
    const number = await new Deno.Command("stat", { args: ["-c", "%Hd:%Ld:%i", lock] }).output();
    const [major, minor, inode] = new TextDecoder().decode(number.stdout).trim().split(":");
    const id = [major, minor].map((n) => Number(n).toString(16).padStart(2, "0")).join(":");
    const entry = (owner: number) => `1: FLOCK  ADVISORY  WRITE ${owner} ${id}:${inode} 0 EOF\n`;
    const SERVER = 4242;
    const lists: Record<string, string> = {
      held: entry(SERVER),
      missed: "2: FLOCK  ADVISORY  WRITE 99 00:01:1 0 EOF\n",
      other: entry(SERVER) + entry(77),
    };
    for (const [name, text] of Object.entries(lists)) {
      await Deno.writeTextFile(join(dir, name), text);
    }
    for (
      const [reads, role, expected] of [
        ["held", "caller", "held"],
        ["missed held", "caller", "held"],
        ["missed missed held", "caller", "held"],
        ["missed missed missed held", "caller", "FAIL:not_held"],
        ["missed other", "caller", "FAIL:competing"],
        ["missed absent", "caller", "FAIL:thread_lock_unreadable"],
        ["missed held", "sibling", "held"],
        ["missed missed missed held", "sibling", "unlocked"],
      ] as const
    ) {
      // Each read of the list takes the next of these files.
      const out = await new Deno.Command("/bin/bash", {
        args: [
          "-c",
          `${WRITER_LOCK_CHECK_BASH}
role=$1 lock=$2 server_pid=$3
shift 3
reads=("$@")
declare -n locks_file='reads[attempt-1]'
check_writer_lock not_held competing "$lock" "$role"
case "$lock_devino_key" in unlocked-*) echo unlocked;; *) echo held;; esac
`,
          "lock-reads",
          role,
          lock,
          String(SERVER),
          ...reads.split(" ").map((name) => join(dir, name)),
        ],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).output();
      assertEquals(new TextDecoder().decode(out.stdout).trim(), expected, `${role}: ${reads}`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("shared Codex background server verifies live tmux panes on Linux and fails closed on mismatches", async () => {
  const root = await Deno.makeTempDir({ prefix: "c-tm-" });
  const sockDir = await Deno.makeTempDir({ prefix: "codex-sock-" });
  const home = join(root, "home");
  const serverBin = join(home, ".codex/packages/app-server-daemon/current/bin/codex");
  const clientBin = join(home, ".codex/packages/standalone/current/bin/codex");
  const otherBin = join(home, "other/codex");
  const controlDir = join(home, ".codex/app-server-control");
  const controlLink = join(controlDir, "app-server-control.sock");
  const locksDir = join(home, ".codex/thread-writer-locks");
  const snapshotsDir = join(home, ".codex/shell_snapshots");
  const controlTarget = join(sockDir, "control.sock");
  const tmuxSocket = join(sockDir, "tmux.sock");
  const repoRoot = fromFileUrl(new URL("../", import.meta.url));
  const terminalCapacityUrl = new URL("../src/director/terminal_capacity.ts", import.meta.url)
    .href;
  const basePath = Deno.env.get("PATH") ?? "/usr/local/bin:/usr/bin:/bin";
  const cleanEnv = {
    HOME: home,
    PATH: basePath,
    USER: Deno.env.get("USER") ?? "joshua",
    TMPDIR: Deno.env.get("TMPDIR") ?? "/tmp",
    DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
  };

  for (const executable of [serverBin, clientBin, otherBin]) {
    await Deno.mkdir(join(executable, ".."), { recursive: true });
    await Deno.copyFile(Deno.execPath(), executable);
    await Deno.chmod(executable, 0o755);
  }
  await Deno.mkdir(controlDir, { recursive: true });
  await Deno.mkdir(locksDir, { recursive: true });
  await Deno.mkdir(snapshotsDir, { recursive: true });

  const thread1 = "11111111-aaaa-4bbb-8ccc-deadbeef0001";
  const thread2 = "22222222-aaaa-4bbb-8ccc-deadbeef0002";
  const threadUnheld = "33333333-aaaa-4bbb-8ccc-deadbeef0003";
  const threadNoSnap = "44444444-aaaa-4bbb-8ccc-deadbeef0004";
  const threadAmbiguous = "55555555-aaaa-4bbb-8ccc-deadbeef0005";
  const threadP3 = "66666666-aaaa-4bbb-8ccc-deadbeef0006";
  const threadP4 = "77777777-aaaa-4bbb-8ccc-deadbeef0007";
  const threadP5 = "88888888-aaaa-4bbb-8ccc-deadbeef0008";
  const threadOpenUnlocked = "99999999-aaaa-4bbb-8ccc-deadbeef0009";
  const threadCompeting = "aaaaaaaa-aaaa-4bbb-8ccc-deadbeef0010";
  const threadRelease = "bbbbbbbb-aaaa-4bbb-8ccc-deadbeef0011";
  const heldThreads = [
    thread1,
    thread2,
    threadNoSnap,
    threadAmbiguous,
    threadP3,
    threadP4,
    threadP5,
    threadRelease,
  ];
  for (const t of [...heldThreads, threadUnheld, threadOpenUnlocked, threadCompeting]) {
    await Deno.writeTextFile(join(locksDir, `${t}.lock`), "");
  }

  const probeScript = join(root, "probe.ts");
  await Deno.writeTextFile(
    probeScript,
    `import { resolveTerminalOriginDetail, siblingNativeJobs } from ${
      JSON.stringify(terminalCapacityUrl)
    };
const fixtureDelay = Number(Deno.env.get("TEST_FIXTURE_DELAY_MS") || "0");
if (fixtureDelay) await new Promise((resolve) => setTimeout(resolve, fixtureDelay));
const timeoutRaw = Deno.env.get("TEST_PROBE_TIMEOUT_MS");
try {
  const result = await resolveTerminalOriginDetail(
    timeoutRaw ? { terminalProbeTimeoutMs: Number(timeoutRaw) } : {},
    Deno.env.get("TEST_UNIQUE_CALLER") ? "unique" : "capacity",
  );
  const siblingJobs = await siblingNativeJobs(result, []);
  console.log(JSON.stringify({ origin: result.origin, failureReason: result.failureReason, capacityBlocked: result.capacityBlocked, siblingJobs }));
} catch (error) {
  console.log(JSON.stringify({ refusal: { name: error?.name, kind: error?.kind, message: error?.message } }));
}
`,
  );

  const clientScript = join(root, "client.ts");
  await Deno.writeTextFile(
    clientScript,
    `const [mode, socketPath, readyFile, stopFile, reconnectFile, reconnectedFile] = Deno.args;
let conn: Deno.UnixConn | undefined;
async function connectOnce() {
  for (let i = 0; i < 100; i++) {
    let client: Deno.UnixConn;
    try {
      client = await Deno.connect({ transport: "unix", path: socketPath });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
      continue;
    }
    // A queued connection can complete before the server owns its end of the socket.
    // Publish readiness only after the server has accepted and retained this connection.
    const ack = new Uint8Array(1);
    if (await client.read(ack) !== 1 || ack[0] !== 1) throw new Error("Missing server acknowledgement");
    return client;
  }
  Deno.exit(1);
}
if (mode === "connect") {
  conn = await connectOnce();
}
// The replacement client reader uses the PID as soon as this path exists.
await Deno.writeTextFile(readyFile + ".tmp", String(Deno.pid));
await Deno.rename(readyFile + ".tmp", readyFile);
let didReconnect = false;
for (;;) {
  if (mode === "connect" && reconnectFile && reconnectedFile && !didReconnect) {
    try {
      await Deno.stat(reconnectFile);
      didReconnect = true;
      try { conn?.close(); } catch { /* ignore */ }
      conn = await connectOnce();
      await Deno.writeTextFile(reconnectedFile, String(Deno.pid));
    } catch { /* not requested */ }
  }
  try {
    await Deno.stat(stopFile);
    break;
  } catch { /* stay alive */ }
  await new Promise((resolve) => setTimeout(resolve, 20));
}
conn?.close();
`,
  );

  const serverScript = join(root, "server.ts");
  await Deno.writeTextFile(
    serverScript,
    `const [
  socketTarget,
  socketLink,
  reqDir,
  denoBin,
  probePath,
  repoDir,
  locksDirPath,
  heldCsv,
  openUnlockedId,
  releaseId,
] = Deno.args;
// Wait for setsid's short-lived parent to exit before serving requests so caller ancestry stays stable.
{
  let previous = 0, stable = 0;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const parent = Deno.ppid;
      const status = await Deno.readTextFile("/proc/" + parent + "/status");
      stable = parent === previous && !/^Name:\\s*setsid\\s*$/m.test(status) ? stable + 1 : 0;
      previous = parent;
      if (stable >= 5) break;
    } catch { /* retry while setsid exits */ }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const lockFiles = new Map<string, Deno.FsFile>();
for (const threadId of heldCsv.split(",").filter(Boolean)) {
  const file = await Deno.open(locksDirPath + "/" + threadId + ".lock", { read: true, write: true });
  await file.lock(true);
  lockFiles.set(threadId, file);
}
const unlockedFile = await Deno.open(locksDirPath + "/" + openUnlockedId + ".lock", {
  read: true,
  write: true,
});
let releasedOnce = false;
let releasePending = Promise.resolve();
const releaseWatcher = setInterval(() => {
  releasePending = releasePending.then(async () => {
    if (releasedOnce) return;
    try {
      await Deno.stat(reqDir + "/unlock-release");
      releasedOnce = true;
      const f = lockFiles.get(releaseId);
      if (f) await f.unlock();
      await Deno.writeTextFile(reqDir + "/unlocked-release", "1");
    } catch { /* not requested */ }
  });
}, 15);
const listener = Deno.listen({ transport: "unix", path: socketTarget });
await Deno.symlink(socketTarget, socketLink);
const conns: Deno.Conn[] = [];
(async () => {
  for await (const conn of listener) {
    conns.push(conn);
    await conn.write(Uint8Array.of(1));
  }
})().catch(() => {});
await Deno.writeTextFile(reqDir + "/server-ready.tmp", String(Deno.pid));
await Deno.rename(reqDir + "/server-ready.tmp", reqDir + "/server-ready");
for (let index = 0;;) {
  try {
    await Deno.stat(reqDir + "/stop-server");
    break;
  } catch { /* continue */ }
  const reqPath = reqDir + "/req-" + index + ".json";
  let request;
  try {
    request = await Deno.readTextFile(reqPath);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 20));
    continue;
  }
  const req = JSON.parse(request);
  const activeProbe = new Deno.Command(denoBin, {
    args: ["run", "--config", repoDir + "/deno.json", "-A", probePath, ...(req.extraArgs ?? [])],
    cwd: repoDir,
    clearEnv: true,
    env: req.env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    // The caller allows five 10-second checks plus startup time. If the probe
    // outlives that budget, fail shutdown without claiming it completed.
    signal: AbortSignal.timeout(60_000),
  }).spawn();
  if (req.env.TEST_FIXTURE_DELAY_MS) {
    await Deno.writeTextFile(reqDir + "/probe-started", "1");
  }
  const child = await activeProbe.output();
  let stopping = false;
  try { await Deno.stat(reqDir + "/stop-server"); stopping = true; }
  catch (error) { if (!(error instanceof Deno.errors.NotFound)) throw error; }
  if (stopping) break;
  // The final filename signals completion to the other process. Publish
  // each JSON message by same-directory rename only after the write closes.
  const resPath = reqDir + "/res-" + index + ".json";
  await Deno.writeTextFile(
    resPath + ".tmp",
    JSON.stringify({
      code: child.code,
      stdout: new TextDecoder().decode(child.stdout),
      stderr: new TextDecoder().decode(child.stderr),
    }),
  );
  await Deno.rename(resPath + ".tmp", resPath);
  index++;
}
clearInterval(releaseWatcher);
await releasePending;
for (const conn of conns) {
  try { conn.close(); } catch { /* ignore */ }
}
try { unlockedFile.close(); } catch { /* ignore */ }
for (const file of lockFiles.values()) {
  try { file.close(); } catch { /* ignore */ }
}
try { listener.close(); } catch { /* ignore */ }
// This is the last filesystem write, after requests and timers have stopped.
await Deno.writeTextFile(reqDir + "/server-stopped.tmp", "1");
await Deno.rename(reqDir + "/server-stopped.tmp", reqDir + "/server-stopped");
`,
  );

  const startupTimeoutMs = 4_500;
  const waitForFile = async (path: string, timeoutMs = startupTimeoutMs) => {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      try {
        return await Deno.readTextFile(path);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    }
  };

  const runTmux = async (args: string[]) => {
    const out = await new Deno.Command("tmux", {
      args: ["-S", tmuxSocket, ...args],
      clearEnv: true,
      env: cleanEnv,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(15_000),
    }).output();
    assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };

  const waitForServerShutdown = async () => {
    try {
      const pid = Number(await waitForFile(join(root, "server-ready"), 15_000));
      if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid server identity");
      await waitForFile(join(root, "server-stopped"), 65_000);
      const deadline = performance.now() + 15_000;
      while (!await fixtureProcessExited(pid)) {
        if (performance.now() >= deadline) throw new Error("server is still running");
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    } catch {
      throw new Error("Fixture server shutdown was not confirmed; temporary files retained");
    }
  };

  let serverStarted = false;
  let fixtureServerPid = 0;
  try {
    // Start detached shared app-server OUTSIDE tmux.
    const started = await new Deno.Command("setsid", {
      args: [
        "-f",
        serverBin,
        "run",
        "-A",
        serverScript,
        controlTarget,
        controlLink,
        root,
        Deno.execPath(),
        probeScript,
        repoRoot,
        locksDir,
        heldThreads.join(","),
        threadOpenUnlocked,
        threadRelease,
      ],
      cwd: repoRoot,
      clearEnv: true,
      env: cleanEnv,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    assertEquals(started.code, 0);
    serverStarted = true;
    fixtureServerPid = Number(await waitForFile(join(root, "server-ready")));
    assert(Number.isSafeInteger(fixtureServerPid) && fixtureServerPid > 1);

    const parsePane = (line: string) => {
      const [socketPath, serverPid, paneId, paneTty, panePid] = line.split("|");
      return {
        socketPath,
        serverPid: Number(serverPid),
        paneId,
        paneTty,
        panePid: Number(panePid),
      };
    };
    const paneFmt = "#{socket_path}|#{pid}|#{pane_id}|#{pane_tty}|#{pane_pid}";

    // Start real isolated tmux server with 5 panes:
    // pane1: live standalone Codex client directly as pane_pid, connected to the shared server
    // pane2: live standalone Codex client as a child of bash (matching real tmux shell -> codex), connected to the shared server
    // pane3: mismatched executable connected to the shared server
    // pane4: standalone Codex client NOT connected to the shared server
    // pane5: non-Codex shell pane
    const p1 = parsePane(
      await runTmux([
        "new-session",
        "-d",
        "-P",
        "-F",
        paneFmt,
        "-s",
        "shared",
        clientBin,
        "run",
        "-A",
        clientScript,
        "connect",
        controlLink,
        join(root, "ready-1"),
        join(root, "stop-1"),
        join(root, "reconnect-1"),
        join(root, "reconnected-1"),
      ]),
    );
    // The negative controls must outlive every probe, even on slow hosts.
    // The fixture's finally block closes these panes with its private tmux server.
    const p2 = parsePane(
      await runTmux([
        "new-window",
        "-d",
        "-P",
        "-F",
        paneFmt,
        "-t",
        "shared",
        "bash",
        "-c",
        `"$@"
while [ ! -f "${join(root, "start-2b")}" ] && [ ! -f "${
          join(root, "stop-2b")
        }" ]; do sleep 0.02; done
if [ -f "${join(root, "start-2b")}" ]; then
  "$1" run -A "$4" connect "$6" "${join(root, "ready-2b")}" "${join(root, "stop-2b")}"
fi
exec sleep infinity`,
        "pane2-shell",
        clientBin,
        "run",
        "-A",
        clientScript,
        "connect",
        controlLink,
        join(root, "ready-2"),
        join(root, "stop-2"),
      ]),
    );
    const p3 = parsePane(
      await runTmux([
        "new-window",
        "-d",
        "-P",
        "-F",
        paneFmt,
        "-t",
        "shared",
        otherBin,
        "run",
        "-A",
        clientScript,
        "connect",
        controlLink,
        join(root, "ready-3"),
        join(root, "stop-3"),
      ]),
    );
    const p4 = parsePane(
      await runTmux([
        "new-window",
        "-d",
        "-P",
        "-F",
        paneFmt,
        "-t",
        "shared",
        clientBin,
        "run",
        "-A",
        clientScript,
        "idle",
        controlLink,
        join(root, "ready-4"),
        join(root, "stop-4"),
      ]),
    );
    const p5 = parsePane(
      await runTmux([
        "new-window",
        "-d",
        "-P",
        "-F",
        paneFmt,
        "-t",
        "shared",
        "sleep",
        "infinity",
      ]),
    );

    for (const n of [1, 2, 3, 4]) {
      await waitForFile(join(root, `ready-${n}`));
    }
    // Snapshots must clearly postdate client startup. The verifier's estimate of that start
    // widens by however long its own commands take, so leave room for a busy machine.
    const startupMarginMs = 2_000;
    await new Promise((resolve) => setTimeout(resolve, startupMarginMs));

    const nowNs = () => String(BigInt(Date.now()) * 1_000_000n);
    const writeSnapshot = async (
      threadId: string,
      paneInfo: { socketPath: string; serverPid: number; paneId: string },
      ts = nowNs(),
    ) => {
      const path = join(snapshotsDir, `${threadId}.${ts}.sh`);
      await Deno.writeTextFile(
        path,
        `# Snapshot file\ndeclare -x TMUX="${paneInfo.socketPath},${paneInfo.serverPid},0"\ndeclare -x TMUX_PANE="${paneInfo.paneId}"\n`,
      );
      return path;
    };
    const snap1 = await writeSnapshot(thread1, p1);
    await writeSnapshot(thread2, p2);
    await writeSnapshot(threadP3, p3);
    await writeSnapshot(threadP4, p4);
    await writeSnapshot(threadP5, p5);

    // Seed a reusable 6-record run (5 elsewhere + 1 originless uncertain) to verify failed lookups keep all 6 counted.
    const sixRecordOtherOrigin = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/other:8888:%0",
      tmuxSocket: "/tmp/tmux-1000/other",
      tmuxServerPid: 8888,
      tmuxPane: "%0",
      tty: "/dev/pts/1",
    };
    const sixRecordRun = {
      runId: "run-six-records",
      status: "active" as const,
      scope: EPIC_SCOPE,
      coordinator: {
        tool: "codex" as const,
        sessionId: SESSION_A,
        author: "Codex — GPT-6.3 Astra",
        generation: 1,
      },
      previousCoordinators: [],
      assignments: [1, 2, 3, 4, 5, 6].map((n) => ({
        key: `${EPIC_SCOPE.repository}#920${n}`,
        repository: EPIC_SCOPE.repository,
        number: 9200 + n,
        targetKind: "issue" as const,
        skill: "work-issue" as const,
        status: n <= 4 ? ("intended" as const) : ("uncertain" as const),
        worker: { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" },
        handoffs: [{
          id: `handoff-${n}`,
          requestedAt: new Date().toISOString(),
          ...(n <= 5 ? { terminalOrigin: sixRecordOtherOrigin } : {}),
        }],
      })),
      questions: [],
      approvals: [],
      usageLimits: [],
      recoveryHolds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const assertCountsAllSix = async (
      res: { origin?: { id: string }; failureReason?: string },
    ) => {
      assertEquals(res.origin, undefined);
      const report = await countTerminalLiveJobs({
        currentTerminal: undefined,
        terminalOriginFailure: res.failureReason,
        coordinatorSessionId: SESSION_A,
        runs: [sixRecordRun as never],
        nativeListing: { "/root": "running" },
      });
      assertEquals(report.occupied, 6);
      assertEquals(report.remaining, 0);
      assertEquals(report.elsewhereCount, 0);
    };

    // Deno refuses to read process files without every permission, which CI does not give, so a
    // direct check would call every process stopped there.
    const isPidAlive = async (pid: number) => !await fixtureProcessExited(pid);
    assert(await isPidAlive(Deno.pid), "the process check cannot see a live process");

    let reqIndex = 0;
    const canarySecretArg = "--secret-arg=PRIVATE_CANARY_ARG_VALUE";
    const canaryEnvSecret = "PRIVATE_CANARY_ENV_VALUE";

    const probeFromServer = async (
      extraEnv: Record<string, string | undefined>,
      // Allow for contention between coverage workers. Stall tests use a short deadline.
      probeTimeoutMs = 10_000,
    ): Promise<
      TerminalOriginResolution & { refusal?: { name: string; kind: string; message: string } }
    > => {
      const id = reqIndex++;
      const env: Record<string, string> = {
        ...cleanEnv,
        CODEX_THREAD_ID: thread1,
        PRIVATE_TEST_SECRET: canaryEnvSecret,
      };
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      env.TEST_PROBE_TIMEOUT_MS = String(probeTimeoutMs);
      const reqPath = join(root, `req-${id}.json`);
      await Deno.writeTextFile(
        reqPath + ".tmp",
        JSON.stringify({ env, extraArgs: [canarySecretArg] }),
      );
      await Deno.rename(reqPath + ".tmp", reqPath);
      // One response can include two pane reads, one ancestry lookup and two shared-server
      // checks. Allow each its own deadline plus time to start the child and publish the reply.
      const responseTimeoutMs = 5 * probeTimeoutMs + startupTimeoutMs;
      const raw = JSON.parse(
        await waitForFile(join(root, `res-${id}.json`), responseTimeoutMs),
      ) as {
        code: number;
        stdout: string;
        stderr: string;
      };
      assertEquals(raw.code, 0, raw.stderr);
      return JSON.parse(raw.stdout);
    };

    const assertNoPrivateLeak = (text: string | undefined) => {
      for (
        const secret of [
          thread1,
          thread2,
          threadUnheld,
          threadNoSnap,
          threadAmbiguous,
          threadOpenUnlocked,
          threadCompeting,
          threadRelease,
          canarySecretArg,
          canaryEnvSecret,
          tmuxSocket,
        ]
      ) {
        assert(!(text ?? "").includes(secret), `Diagnostic leaked private token: ${text}`);
      }
    };

    // Exercise cleanup while a real probe is still running in a disposable child test.
    const forcedShutdownRecord = Deno.env.get("WJT_TEST_FIXTURE_SHUTDOWN_RECORD");
    if (forcedShutdownRecord) {
      await Deno.writeTextFile(
        join(root, "req-0.json.tmp"),
        JSON.stringify({ env: { ...cleanEnv, TEST_FIXTURE_DELAY_MS: "1000" } }),
      );
      await Deno.rename(join(root, "req-0.json.tmp"), join(root, "req-0.json"));
      await waitForFile(join(root, "probe-started"));
      throw new Error("Intentional fixture interruption");
    }

    // Only stable positive controls may repeat an observation. For a shared pane the
    // fixture must still own both writer locks. Deliberate mismatches stay single probes.
    const probeConnected = (thread: string, pane: typeof p1, sibling?: string) =>
      recheckHeldPositive(
        () =>
          probeFromServer({
            CODEX_THREAD_ID: thread,
            TMUX: `${pane.socketPath},${pane.serverPid},0`,
            TMUX_PANE: pane.paneId,
          }),
        async (result) => {
          assertNoPrivateLeak(result.failureReason);
          await assertCountsAllSix(result);
        },
        async () => {
          for (const id of sibling ? [thread, sibling] : [thread]) {
            if (!await holdsFixtureWriterLock(fixtureServerPid, join(locksDir, `${id}.lock`))) {
              return false;
            }
          }
          return true;
        },
      );
    for (const [thread, pane] of [[thread1, p1], [thread2, p2]] as const) {
      const result = await probeConnected(thread, pane);
      assertEquals(
        result.origin?.id,
        `tmux:${pane.socketPath}:${pane.serverPid}:${pane.paneId}`,
        result.failureReason ?? "expected verified origin for the connected pane",
      );
      assertEquals(result.failureReason, undefined);
    }

    // A busy computer can pause the probe between its clock reads. The snapshot still counts.
    const slowClock = join(root, "slow-clock");
    await Deno.mkdir(slowClock);
    await Deno.writeTextFile(
      join(slowClock, "date"),
      `#!/bin/sh\ncase "$*" in +%s%N) sleep 1 ;; esac\nPATH='${basePath}' exec date "$@"\n`,
      { mode: 0o755 },
    );
    for (const [thread, pane] of [[thread1, p1], [thread2, p2]] as const) {
      const paused = await probeFromServer({
        CODEX_THREAD_ID: thread,
        TMUX: `${pane.socketPath},${pane.serverPid},0`,
        TMUX_PANE: pane.paneId,
        PATH: `${slowClock}:${basePath}`,
      });
      assertEquals(
        paused.origin?.id,
        `tmux:${pane.socketPath}:${pane.serverPid}:${pane.paneId}`,
        paused.failureReason,
      );
    }

    // One live client can keep two conversations open after a third has closed.
    const paneRequest = {
      TMUX: `${p1.socketPath},${p1.serverPid},0`,
      TMUX_PANE: p1.paneId,
    };
    const sessionsDir = join(home, ".codex/sessions");
    await Deno.mkdir(sessionsDir, { recursive: true });
    const writeListing = async (
      thread: string,
      workers: string[],
      stamp = new Date().toISOString(),
    ) => {
      const events = [
        {
          type: "session_meta",
          payload: { id: thread, source: "cli", originator: "codex-tui", thread_source: "user" },
        },
        {
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "list_agents",
            status: "completed",
            call_id: "one",
            arguments: "{}",
          },
        },
        {
          type: "response_item",
          timestamp: stamp,
          payload: {
            type: "function_call_output",
            call_id: "one",
            output: JSON.stringify({
              agents: ["/root", ...workers].map((agent_name) => ({
                agent_name,
                agent_status: "running",
              })),
            }),
          },
        },
      ];
      await Deno.writeTextFile(
        join(sessionsDir, `rollout-${thread}.jsonl`),
        events.map((event) => JSON.stringify(event)).join("\n"),
      );
    };
    const siblingTime = nowNs();
    const sibling = await writeSnapshot(threadAmbiguous, p1, siblingTime);
    const historical = await writeSnapshot("cccccccc-aaaa-4bbb-8ccc-deadbeef0012", p1);
    try {
      for (const thread of [thread1, threadAmbiguous, thread1]) {
        await writeListing(thread1, []);
        await writeListing(threadAmbiguous, []);
        const result = await probeConnected(
          thread,
          p1,
          thread === thread1 ? threadAmbiguous : thread1,
        );
        assertEquals(
          result.origin?.id,
          `tmux:${p1.socketPath}:${p1.serverPid}:${p1.paneId}`,
          result.failureReason,
        );
        const shared = {
          currentTerminal: result.origin,
          coordinatorSessionId: thread,
          runs: [sixRecordRun as never],
          nativeListing: { "/root": "running" as const },
        };
        const report = await countTerminalLiveJobs(shared);
        assertEquals([report.elsewhereCount, report.occupied, report.remaining], [5, 1, 2]);
        const full = await countTerminalLiveJobs({
          ...shared,
          nativeListing: { ...shared.nativeListing, "/root/a": "running" },
          externalJobs: [
            { id: "a", nativePath: "/root/a", terminalOrigin: result.origin },
            { id: "b", terminalOrigin: result.origin },
          ],
        });
        assertEquals([full.elsewhereCount, full.occupied, full.remaining], [5, 3, 0]);
      }
      await writeListing(threadAmbiguous, ["/root/unrecorded"]);
      const withHelper = await probeConnected(thread1, p1, threadAmbiguous);
      assertEquals(
        withHelper.origin?.id,
        `tmux:${p1.socketPath}:${p1.serverPid}:${p1.paneId}`,
        withHelper.failureReason,
      );
      const siblingJobs =
        (withHelper as typeof withHelper & { siblingJobs: ExternalLocalJob[] }).siblingJobs;
      const report = await countTerminalLiveJobs({
        currentTerminal: withHelper.origin,
        coordinatorSessionId: thread1,
        runs: [],
        nativeListing: { "/root": "running", "/root/unrecorded": "running" },
        externalJobs: siblingJobs,
      });
      assertEquals([report.occupied, report.remaining], [2, 1]);
      await writeListing(threadAmbiguous, [], "2020-01-01T00:00:00Z");
      // The pane and both locks stay verified here, so each check gets the same recheck as above.
      const stale = await probeConnected(thread1, p1, threadAmbiguous);
      assertEquals(stale.refusal, {
        name: "DirectorRefusal",
        kind: "unreadable",
        message: "Sibling native worker activity cannot be verified",
      }, stale.failureReason);
      assertNoPrivateLeak(stale.refusal?.message);
      await Deno.writeTextFile(join(sessionsDir, `rollout-${threadAmbiguous}.jsonl`), "invalid\n");
      const malformed = await probeConnected(thread1, p1, threadAmbiguous);
      assertEquals(malformed.refusal, stale.refusal, malformed.failureReason);
      await Deno.remove(join(sessionsDir, `rollout-${threadAmbiguous}.jsonl`));
      const absent = await probeConnected(thread1, p1, threadAmbiguous);
      assertEquals(absent.refusal, stale.refusal, absent.failureReason);
      await writeListing(threadAmbiguous, []);
      const strict = await probeFromServer({ ...paneRequest, TEST_UNIQUE_CALLER: "1" });
      assertStringIncludes(strict.failureReason ?? "", "binding is ambiguous");
      await assertCountsAllSix(strict);
      for (const [pane, stamp] of [[p2, nowNs()], [p1, siblingTime.slice(0, -6)]] as const) {
        const conflict = await writeSnapshot(threadAmbiguous, pane, stamp);
        try {
          const refused = await probeFromServer(paneRequest);
          assertStringIncludes(refused.failureReason ?? "", "binding is ambiguous");
          assertNoPrivateLeak(refused.failureReason);
          assertEquals(refused.capacityBlocked, true);
          const empty = await countTerminalLiveJobs({
            coordinatorSessionId: thread1,
            runs: [],
            nativeListing: { "/root": "running" },
            terminalOriginFailure: refused.failureReason,
            capacityBlocked: refused.capacityBlocked,
          });
          assertEquals([empty.occupied, empty.remaining], [0, 0]);
          await assertCountsAllSix(refused);
        } finally {
          await Deno.remove(conflict);
        }
      }
      await Deno.utime(sibling, 1, 1);
      await assertCountsAllSix(await probeFromServer(paneRequest));
    } finally {
      await Deno.remove(sibling);
      await Deno.remove(historical);
    }

    // 1b. Swapping pane claims between two live connected clients fails closed on BOTH sides!
    const swap1to2 = await probeFromServer({
      CODEX_THREAD_ID: thread1,
      TMUX: `${p2.socketPath},${p2.serverPid},0`,
      TMUX_PANE: p2.paneId,
    });
    assertEquals(swap1to2.origin, undefined);
    assertStringIncludes(swap1to2.failureReason ?? "", "does not match the claimed tmux pane");
    assertNoPrivateLeak(swap1to2.failureReason);

    const swap2to1 = await probeFromServer({
      CODEX_THREAD_ID: thread2,
      TMUX: `${p1.socketPath},${p1.serverPid},0`,
      TMUX_PANE: p1.paneId,
    });
    assertEquals(swap2to1.origin, undefined);
    assertStringIncludes(swap2to1.failureReason ?? "", "does not match the claimed tmux pane");
    assertNoPrivateLeak(swap2to1.failureReason);

    // 1c. Writer lock ownership checks: unheld lock, open-but-unlocked file, competing holder,
    //     and lock release between passes all fail closed and keep all 6 jobs counted!
    const unheldSnap = await writeSnapshot(threadUnheld, p1);
    try {
      const unheldRes = await probeFromServer({
        CODEX_THREAD_ID: threadUnheld,
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
      });
      assertStringIncludes(
        unheldRes.failureReason ?? "",
        "does not hold the exclusive writer lock",
      );
      assertNoPrivateLeak(unheldRes.failureReason);
      await assertCountsAllSix(unheldRes);
    } finally {
      await Deno.remove(unheldSnap).catch(() => {});
    }

    const openUnlockedSnap = await writeSnapshot(threadOpenUnlocked, p1);
    try {
      const openUnlockedRes = await probeFromServer({
        CODEX_THREAD_ID: threadOpenUnlocked,
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
      });
      assertStringIncludes(
        openUnlockedRes.failureReason ?? "",
        "does not hold the exclusive writer lock",
      );
      assertNoPrivateLeak(openUnlockedRes.failureReason);
      await assertCountsAllSix(openUnlockedRes);
    } finally {
      await Deno.remove(openUnlockedSnap).catch(() => {});
    }

    // Competing lock holder: a separate process holds the exclusive FLOCK on threadCompeting.lock.
    const competingReady = join(root, "competing-ready");
    const competingStop = join(root, "competing-stop");
    const competingHolder = new Deno.Command(Deno.execPath(), {
      args: [
        "eval",
        `const [lockPath, ready, stop] = Deno.args;
const f = await Deno.open(lockPath, { read: true, write: true });
await f.lock(true);
await Deno.writeTextFile(ready, String(Deno.pid));
for (;;) {
  try { await Deno.stat(stop); break; } catch { /* wait */ }
  await new Promise((r) => setTimeout(r, 20));
}
f.close();`,
        join(locksDir, `${threadCompeting}.lock`),
        competingReady,
        competingStop,
      ],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).spawn();
    const competingSnap = await writeSnapshot(threadCompeting, p1);
    try {
      await waitForFile(competingReady);
      const competingRes = await probeFromServer({
        CODEX_THREAD_ID: threadCompeting,
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
      });
      assertStringIncludes(competingRes.failureReason ?? "", "competing lock");
      assertNoPrivateLeak(competingRes.failureReason);
      await assertCountsAllSix(competingRes);
      const blockedSibling = await probeFromServer(paneRequest);
      assertStringIncludes(blockedSibling.failureReason ?? "", "competing lock");
      assertNoPrivateLeak(blockedSibling.failureReason);
      await assertCountsAllSix(blockedSibling);
    } finally {
      await Deno.writeTextFile(competingStop, "1").catch(() => {});
      await competingHolder.status.catch(() => {});
      await Deno.remove(competingSnap).catch(() => {});
    }

    // Release writer lock between pass 1 and pass 2 (keeping the fd open!) -> fails closed!
    const realTmuxPath = new TextDecoder().decode(
      (await new Deno.Command("which", { args: ["tmux"], stdout: "piped" }).output()).stdout,
    ).trim();
    // Both observations would succeed alone. Replacing the sibling, removing it
    // or creating its previously absent lock file must invalidate the pair.
    const changeDir = join(root, "change-tmux");
    await Deno.mkdir(changeDir);
    const historicalId = "cccccccc-aaaa-4bbb-8ccc-deadbeef0012";
    for (const change of ["replace", "remove", "lock"]) {
      const path = await writeSnapshot(historicalId, p1);
      const lock = join(locksDir, `${historicalId}.lock`);
      const marker = join(changeDir, change);
      await Deno.writeTextFile(
        join(changeDir, "tmux"),
        `#!/bin/sh
set -e
if [ -e "${marker}" ]; then
  case "${change}" in
    replace) cp -p "${path}" "${marker}" && mv "${marker}" "${path}" ;;
    remove) mv "${path}" "${marker}" ;;
    lock) touch "${lock}" ;;
  esac
else
  touch "${marker}"
fi
exec "${realTmuxPath}" "$@"
`,
        { mode: 0o755 },
      );
      const changed = await probeFromServer({ ...paneRequest, PATH: `${changeDir}:${basePath}` });
      assertStringIncludes(changed.failureReason ?? "", "changed during check");
      assertNoPrivateLeak(changed.failureReason);
      await assertCountsAllSix(changed);
      if (change !== "remove") await Deno.remove(path);
      if (change === "lock") await Deno.remove(lock);
    }
    const releaseTmuxDir = join(root, "release-tmux");
    await Deno.mkdir(releaseTmuxDir);
    const releaseCountFile = join(root, "release-tmux-count");
    await Deno.writeTextFile(
      join(releaseTmuxDir, "tmux"),
      `#!/bin/sh
count=0
if [ -f "${releaseCountFile}" ]; then count=$(cat "${releaseCountFile}"); fi
count=$((count + 1))
printf '%s' "$count" > "${releaseCountFile}"
if [ "$count" -eq 2 ]; then
  printf '1' > "${join(root, "unlock-release")}"
  i=0
  while [ ! -f "${join(root, "unlocked-release")}" ] && [ "$i" -lt 100 ]; do
    sleep 0.02
    i=$((i + 1))
  done
fi
exec "${realTmuxPath}" "$@"
`,
      { mode: 0o755 },
    );
    const snap1Backup = join(root, "snap1-backup");
    await Deno.rename(snap1, snap1Backup);
    const releaseSnap = await writeSnapshot(threadRelease, p1);
    try {
      const releaseRes = await probeFromServer({
        CODEX_THREAD_ID: threadRelease,
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
        PATH: `${releaseTmuxDir}:${basePath}`,
      });
      assertEquals(await Deno.readTextFile(releaseCountFile), "2");
      assertStringIncludes(
        releaseRes.failureReason ?? "",
        "does not hold the exclusive writer lock",
      );
      assertNoPrivateLeak(releaseRes.failureReason);
      await assertCountsAllSix(releaseRes);
    } finally {
      await Deno.remove(releaseSnap).catch(() => {});
      await Deno.rename(snap1Backup, snap1);
    }

    const noSnapRes = await probeFromServer({
      CODEX_THREAD_ID: threadNoSnap,
      TMUX: `${p1.socketPath},${p1.serverPid},0`,
      TMUX_PANE: p1.paneId,
    });
    assertEquals(noSnapRes.origin, undefined);
    assertStringIncludes(noSnapRes.failureReason ?? "", "no verified terminal snapshot binding");
    assertNoPrivateLeak(noSnapRes.failureReason);

    const ambigSnap = join(snapshotsDir, `${threadAmbiguous}.${nowNs()}.sh`);
    await Deno.writeTextFile(
      ambigSnap,
      `declare -x TMUX="${p1.socketPath},${p1.serverPid},0"\ndeclare -x TMUX_PANE="${p1.paneId}"\ndeclare -x TMUX_PANE="${p2.paneId}"\n`,
    );
    try {
      const ambigRes = await probeFromServer({
        CODEX_THREAD_ID: threadAmbiguous,
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
      });
      assertEquals(ambigRes.origin, undefined);
      assertStringIncludes(ambigRes.failureReason ?? "", "binding is ambiguous");
      assertNoPrivateLeak(ambigRes.failureReason);

      // While another thread's fresh competing snapshot is ambiguous/conflicting, thread1 on pane 1
      // must ALSO fail closed and keep all six jobs counted!
      const blockedByAmbig = await probeFromServer({
        CODEX_THREAD_ID: thread1,
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
      });
      assertStringIncludes(blockedByAmbig.failureReason ?? "", "binding is ambiguous");
      assertNoPrivateLeak(blockedByAmbig.failureReason);
      await assertCountsAllSix(blockedByAmbig);
    } finally {
      await Deno.remove(ambigSnap).catch(() => {});
    }

    // Malformed competing TMUX_PANE values (empty "" and truncated "%1) on the same tmux server
    // do not establish a different pane and must fail closed as ambiguous while keeping all 6 jobs counted.
    for (
      const malformedPaneLine of [
        "",
        `declare -x TMUX_PANE=""`,
        `declare -x TMUX_PANE="%1`,
      ]
    ) {
      const malformedCompSnap = join(snapshotsDir, `${threadAmbiguous}.${nowNs()}.sh`);
      await Deno.writeTextFile(
        malformedCompSnap,
        `declare -x TMUX="${p1.socketPath},${p1.serverPid},0"\n${malformedPaneLine}\n`,
      );
      try {
        const blockedByMalformedPane = await probeFromServer({
          CODEX_THREAD_ID: thread1,
          TMUX: `${p1.socketPath},${p1.serverPid},0`,
          TMUX_PANE: p1.paneId,
        });
        assertStringIncludes(blockedByMalformedPane.failureReason ?? "", "binding is ambiguous");
        assertNoPrivateLeak(blockedByMalformedPane.failureReason);
        await assertCountsAllSix(blockedByMalformedPane);
      } finally {
        await Deno.remove(malformedCompSnap).catch(() => {});
      }
    }

    // Unreadable fresh competing snapshot: start with an otherwise valid UNRELATED pane (p2),
    // verify thread1 passes while readable, then deny read access (verifying read actually fails)
    // and confirm thread1 now flips to failing closed and keeps all six jobs counted!
    const unreadableCompSnap = join(snapshotsDir, `${threadAmbiguous}.${nowNs()}.sh`);
    await Deno.writeTextFile(
      unreadableCompSnap,
      `declare -x TMUX="${p2.socketPath},${p2.serverPid},0"\ndeclare -x TMUX_PANE="${p2.paneId}"\n`,
    );
    try {
      const readableUnrelated = await probeConnected(thread1, p1);
      assertEquals(
        readableUnrelated.origin?.id,
        `tmux:${p1.socketPath}:${p1.serverPid}:${p1.paneId}`,
        readableUnrelated.failureReason ??
          "expected readable unrelated-pane competing snapshot to allow thread1",
      );

      await Deno.chmod(unreadableCompSnap, 0o000);
      let readDenied = false;
      try {
        await Deno.readTextFile(unreadableCompSnap);
      } catch {
        readDenied = true;
      }
      assert(readDenied, "expected chmod 000 fixture to actually deny read access on test runner");

      const blockedByUnreadable = await probeFromServer({
        CODEX_THREAD_ID: thread1,
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
      });
      assertStringIncludes(blockedByUnreadable.failureReason ?? "", "binding is ambiguous");
      assertNoPrivateLeak(blockedByUnreadable.failureReason);
      await assertCountsAllSix(blockedByUnreadable);
    } finally {
      await Deno.chmod(unreadableCompSnap, 0o600).catch(() => {});
      await Deno.remove(unreadableCompSnap).catch(() => {});
    }

    // Positive control: with only valid unrelated-pane snapshots (thread2 -> p2), thread1 resolves cleanly!
    const positiveControl = await probeConnected(thread1, p1);
    assertEquals(
      positiveControl.origin?.id,
      `tmux:${p1.socketPath}:${p1.serverPid}:${p1.paneId}`,
      positiveControl.failureReason ?? "expected positive control for thread1",
    );

    // 1c2. Mixed timestamp units & same-instant ties across snapshots for the same thread:
    //      A newer ms snapshot for pane 2 must outrank an older ns snapshot for pane 1,
    //      and two representations of the exact same instant (ms vs ns) must fail closed as ambiguous!
    const baseMs = BigInt(Date.now()) + 1_000n;
    const olderNsForP1 = String(baseMs * 1_000_000n);
    const newerMsForP2 = String(baseMs + 1_000n);
    const sameInstantNsForP1 = String((baseMs + 1_000n) * 1_000_000n);
    const mixedOlderP1 = await writeSnapshot(thread1, p1, olderNsForP1);
    const mixedNewerP2 = await writeSnapshot(thread1, p2, newerMsForP2);
    try {
      // Newer ms snapshot points to pane 2, so claiming pane 1 must fail as a mismatch (not pick older ns!).
      const staleP1 = await probeFromServer({
        CODEX_THREAD_ID: thread1,
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
      });
      assertStringIncludes(staleP1.failureReason ?? "", "does not match the claimed tmux pane");
      assertNoPrivateLeak(staleP1.failureReason);
      await assertCountsAllSix(staleP1);

      // Two representations of the exact same instant (ms vs ns) must fail closed as ambiguous!
      const tieNsP1 = await writeSnapshot(thread1, p1, sameInstantNsForP1);
      try {
        const tieRes = await probeFromServer({
          CODEX_THREAD_ID: thread1,
          TMUX: `${p1.socketPath},${p1.serverPid},0`,
          TMUX_PANE: p1.paneId,
        });
        assertStringIncludes(tieRes.failureReason ?? "", "binding is ambiguous");
        assertNoPrivateLeak(tieRes.failureReason);
        await assertCountsAllSix(tieRes);
      } finally {
        await Deno.remove(tieNsP1).catch(() => {});
      }
    } finally {
      await Deno.remove(mixedOlderP1).catch(() => {});
      await Deno.remove(mixedNewerP2).catch(() => {});
    }

    // 1d. Reconnect between pass 1 and pass 2 with BOTH processes alive at the same PIDs fails closed!
    const reconnectTmuxDir = join(root, "reconnect-tmux");
    await Deno.mkdir(reconnectTmuxDir);
    const tmuxCountFile = join(root, "tmux-call-count");
    await Deno.writeTextFile(
      join(reconnectTmuxDir, "tmux"),
      `#!/bin/sh
count=0
if [ -f "${tmuxCountFile}" ]; then count=$(cat "${tmuxCountFile}"); fi
count=$((count + 1))
printf '%s' "$count" > "${tmuxCountFile}"
if [ "$count" -eq 2 ]; then
  printf '1' > "${join(root, "reconnect-1")}"
  i=0
  while [ ! -f "${join(root, "reconnected-1")}" ] && [ "$i" -lt 100 ]; do
    sleep 0.02
    i=$((i + 1))
  done
fi
exec "${realTmuxPath}" "$@"
`,
      { mode: 0o755 },
    );
    const reconnectedRes = await probeFromServer({
      CODEX_THREAD_ID: thread1,
      TMUX: `${p1.socketPath},${p1.serverPid},0`,
      TMUX_PANE: p1.paneId,
      PATH: `${reconnectTmuxDir}:${basePath}`,
    });
    assertEquals(reconnectedRes.origin, undefined);
    assertStringIncludes(reconnectedRes.failureReason ?? "", "changed during check");
    assertNoPrivateLeak(reconnectedRes.failureReason);
    await assertCountsAllSix(reconnectedRes);
    // Confirm both processes stayed alive and the new stable connection resolves afterward.
    const afterReconnect = await probeConnected(thread1, p1);
    assertEquals(
      afterReconnect.origin?.id,
      `tmux:${p1.socketPath}:${p1.serverPid}:${p1.paneId}`,
      afterReconnect.failureReason ?? "expected stable reconnected client to verify",
    );

    // 2. Mismatched client executable (p3), unconnected client (p4), non-Codex pane (p5) all fail closed!
    for (
      const [badThread, badPane] of [
        [threadP3, p3],
        [threadP4, p4],
        [threadP5, p5],
      ] as const
    ) {
      const res = await probeFromServer({
        CODEX_THREAD_ID: badThread,
        TMUX: `${badPane.socketPath},${badPane.serverPid},0`,
        TMUX_PANE: badPane.paneId,
      });
      assertEquals(res.origin, undefined);
      assertStringIncludes(res.failureReason ?? "", "cannot link this conversation");
      assertNoPrivateLeak(res.failureReason);
      const twelve = {
        ...sixRecordRun,
        assignments: Array.from({ length: 12 }, (_, index) => ({
          ...sixRecordRun.assignments[0],
          key: `${EPIC_SCOPE.repository}#${9300 + index}`,
          number: 9300 + index,
          status: index === 0 ? "dispatched" : index <= 6 ? "intended" : "uncertain",
          handoffs: [{ id: `attempt-${index}`, requestedAt: new Date().toISOString() }],
        })),
      };
      const report = await countTerminalLiveJobs({
        currentTerminal: undefined,
        terminalOriginFailure: res.failureReason,
        coordinatorSessionId: SESSION_A,
        runs: [twelve as never],
        nativeListing: { "/root": "running" },
      });
      assertEquals(report.remaining, 0);
      assertEquals(report.jobs.length, 0);
      assertEquals(report.uncertainJobs.length, 12);
      assertStringIncludes(report.waitReason ?? "", "1 unattributed record");
      assertStringIncludes(report.waitReason ?? "", "6 pending launches");
      assertStringIncludes(report.waitReason ?? "", "5 uncertain launches");
    }

    // 3. Shared server identity alone (no TMUX/TMUX_PANE) or malformed TMUX fails closed!
    const noTmux = await probeFromServer({});
    assertEquals(noTmux.origin, undefined);
    assertStringIncludes(noTmux.failureReason ?? "", "terminal environment is missing");
    assertNoPrivateLeak(noTmux.failureReason);

    // 4. Competing tool marker or missing CODEX_THREAD_ID refuses shared-server fallback!
    for (
      const extra of [
        { CODEX_THREAD_ID: undefined },
        { CLAUDE_CODE_SESSION_ID: "claude-sess-1" },
        { AGY_CONVERSATION_ID: "agy-conv-1" },
      ]
    ) {
      const res = await probeFromServer({
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
        ...extra,
      });
      assertEquals(res.origin, undefined);
      assertStringIncludes(res.failureReason ?? "", "outside the claimed tmux pane");
      assertNoPrivateLeak(res.failureReason);
    }

    // 5. Unreadable socket lookup (`ss` failing on PATH) fails closed cleanly!
    const failingSsDir = join(root, "fail-ss");
    await Deno.mkdir(failingSsDir);
    await Deno.writeTextFile(join(failingSsDir, "ss"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const badSs = await probeFromServer({
      TMUX: `${p1.socketPath},${p1.serverPid},0`,
      TMUX_PANE: p1.paneId,
      PATH: `${failingSsDir}:${basePath}`,
    });
    assertEquals(badSs.origin, undefined);
    assertStringIncludes(badSs.failureReason ?? "", "Unix socket state could not be read");
    assertNoPrivateLeak(badSs.failureReason);

    // 5b. Stalled socket lookup (`ss` hanging with child `sleep`) times out promptly AND terminates descendants!
    const slowSsDir = join(root, "slow-ss");
    const slowSsPidsFile = join(root, "slow-ss-pids");
    await Deno.mkdir(slowSsDir);
    await Deno.writeTextFile(
      join(slowSsDir, "ss"),
      `#!/bin/sh
sleep 30 &
child=$!
printf '%s %s\\n' "$$" "$child" > "${slowSsPidsFile}"
wait "$child"
`,
      { mode: 0o755 },
    );
    const slowStart = performance.now();
    const slowSs = await probeFromServer({
      TMUX: `${p1.socketPath},${p1.serverPid},0`,
      TMUX_PANE: p1.paneId,
      PATH: `${slowSsDir}:${basePath}`,
    }, 1000);
    assert(performance.now() - slowStart < 3_500, "stalled ss probe should time out promptly");
    assertEquals(slowSs.origin, undefined);
    assertStringIncludes(slowSs.failureReason ?? "", "timed out");
    assertNoPrivateLeak(slowSs.failureReason);
    const slowSsPids = (await Deno.readTextFile(slowSsPidsFile)).trim().split(/\s+/).map(Number);
    assertEquals(slowSsPids.length, 2);
    for (const pid of slowSsPids) {
      assertEquals(
        await isPidAlive(pid),
        false,
        `stalled ss descendant pid ${pid} survived timeout`,
      );
    }

    // 6. Unreadable tmux lookup (`tmux` failing on PATH) and stalled tmux lookup terminate descendants!
    const failingTmuxDir = join(root, "fail-tmux");
    await Deno.mkdir(failingTmuxDir);
    await Deno.writeTextFile(join(failingTmuxDir, "tmux"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const badTmux = await probeFromServer({
      TMUX: `${p1.socketPath},${p1.serverPid},0`,
      TMUX_PANE: p1.paneId,
      PATH: `${failingTmuxDir}:${basePath}`,
    });
    assertEquals(badTmux.origin, undefined);
    assertStringIncludes(badTmux.failureReason ?? "", "tmux pane lookup failed");
    assertNoPrivateLeak(badTmux.failureReason);

    const slowTmuxDir = join(root, "slow-tmux");
    const slowTmuxPidsFile = join(root, "slow-tmux-pids");
    await Deno.mkdir(slowTmuxDir);
    await Deno.writeTextFile(
      join(slowTmuxDir, "tmux"),
      `#!/bin/sh
sleep 30 &
child=$!
printf '%s %s\\n' "$$" "$child" > "${slowTmuxPidsFile}"
wait "$child"
`,
      { mode: 0o755 },
    );
    const slowTmux = await probeFromServer({
      TMUX: `${p1.socketPath},${p1.serverPid},0`,
      TMUX_PANE: p1.paneId,
      PATH: `${slowTmuxDir}:${basePath}`,
    }, 1000);
    assertEquals(slowTmux.origin, undefined);
    assertStringIncludes(slowTmux.failureReason ?? "", "timed out");
    assertNoPrivateLeak(slowTmux.failureReason);
    const slowTmuxPids = (await Deno.readTextFile(slowTmuxPidsFile)).trim().split(/\s+/).map(
      Number,
    );
    assertEquals(slowTmuxPids.length, 2);
    for (const pid of slowTmuxPids) {
      assertEquals(
        await isPidAlive(pid),
        false,
        `stalled tmux descendant pid ${pid} survived timeout`,
      );
    }

    // 7. When pane 2's client exits, pane 2 fails closed while pane 1 continues to resolve!
    await Deno.writeTextFile(join(root, "stop-2"), "1");
    let stoppedRes: { origin?: { id: string }; failureReason?: string } | undefined;
    for (let i = 0; i < 40; i++) {
      stoppedRes = await probeFromServer({
        CODEX_THREAD_ID: thread2,
        TMUX: `${p2.socketPath},${p2.serverPid},0`,
        TMUX_PANE: p2.paneId,
      });
      if (!stoppedRes.origin) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assertEquals(stoppedRes?.origin, undefined);
    assertStringIncludes(stoppedRes?.failureReason ?? "", "cannot link this conversation");
    assertNoPrivateLeak(stoppedRes?.failureReason);

    // 7b. Pane reuse: a NEW client starts immediately in the SAME pane 2 shell while only thread2's
    //     OLD snapshot (or snapshots stamped just before replacement startup, e.g. 30 ms or 1 ms before)
    //     remains! Must fail closed ("predates the live interactive client") and keep all 6 jobs counted!
    await Deno.writeTextFile(join(root, "start-2b"), "1");
    const replacementPid = Number((await waitForFile(join(root, "ready-2b"))).trim());
    assert(Number.isSafeInteger(replacementPid) && replacementPid > 1);
    const reusedPaneRes = await probeFromServer({
      CODEX_THREAD_ID: thread2,
      TMUX: `${p2.socketPath},${p2.serverPid},0`,
      TMUX_PANE: p2.paneId,
    });
    assertStringIncludes(reusedPaneRes.failureReason ?? "", "predates the live interactive client");
    assertNoPrivateLeak(reusedPaneRes.failureReason);
    await assertCountsAllSix(reusedPaneRes);

    // Anchor pre-startup controlled timestamps directly to the replacement client's actual kernel
    // start time (so shell polling or slow CI runners cannot shift them outside the 50 ms window).
    const replacementBoundOut = await new Deno.Command("/bin/bash", {
      args: [
        "-c",
        `${CODEX_CLIENT_START_BOUNDS_BASH}
clk_tck=$(getconf CLK_TCK 2>/dev/null || printf '100')
t_before_ns=$(date +%s%N)
now_stat=$(cat /proc/self/stat)
t_after_ns=$(date +%s%N)
nrest=\${now_stat##*)}
read -ra nfields <<< "$nrest"
cstat=$(<"/proc/$1/stat")
crest=\${cstat##*)}
read -ra cfields <<< "$crest"
compute_client_start_bounds "$clk_tck" "$t_before_ns" "$t_after_ns" "\${nfields[19]}" "\${cfields[19]}"
printf '%s %s\\n' "$client_start_lower_ns" "$client_start_upper_ns"
`,
        "measure-client-start",
        String(replacementPid),
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(replacementBoundOut.code, 0, new TextDecoder().decode(replacementBoundOut.stderr));
    const [replacementLowerNs] = new TextDecoder().decode(replacementBoundOut.stdout).trim()
      .split(/\s+/).map((v) => BigInt(v));
    const replacementStartMs = Number(replacementLowerNs / 1_000_000n);

    // Controlled pre-startup timestamps just before the replacement client's actual start time:
    // neither filename time nor mtime within the old 50 ms window may be accepted as fresh.
    for (
      const spec of [
        { nameOffsetMs: -30, mtimeOffsetMs: -30 },
        { nameOffsetMs: -1, mtimeOffsetMs: -1 },
        { nameOffsetMs: -5, mtimeOffsetMs: 500 },
        { nameOffsetMs: 500, mtimeOffsetMs: -5 },
      ]
    ) {
      const nameMs = replacementStartMs + spec.nameOffsetMs;
      const mtimeDate = new Date(replacementStartMs + spec.mtimeOffsetMs);
      const controlledSnap = await writeSnapshot(
        thread2,
        p2,
        String(BigInt(nameMs) * 1_000_000n),
      );
      await Deno.utime(controlledSnap, mtimeDate, mtimeDate);
      try {
        const res = await probeFromServer({
          CODEX_THREAD_ID: thread2,
          TMUX: `${p2.socketPath},${p2.serverPid},0`,
          TMUX_PANE: p2.paneId,
        });
        assertStringIncludes(res.failureReason ?? "", "predates the live interactive client");
        assertNoPrivateLeak(res.failureReason);
        await assertCountsAllSix(res);
      } finally {
        await Deno.remove(controlledSnap).catch(() => {});
      }
    }

    // Positive control after pane reuse: a genuinely fresh snapshot created after replacement startup
    // cleanly binds thread2 to the new live client in pane 2.
    await new Promise((resolve) => setTimeout(resolve, startupMarginMs));
    const freshAfterRestartSnap = await writeSnapshot(thread2, p2);
    try {
      // The replacement client stays connected and both locks stay held, so this gets the same
      // recheck as the other positive controls. The refusals above stay single probes.
      const freshAfterRestartRes = await probeConnected(thread2, p2);
      assert(await isPidAlive(replacementPid), "the replacement client stopped during its check");
      assertEquals(
        freshAfterRestartRes.origin?.id,
        `tmux:${p2.socketPath}:${p2.serverPid}:${p2.paneId}`,
        freshAfterRestartRes.failureReason ??
          "expected fresh post-restart snapshot to verify on replacement client",
      );
    } finally {
      await Deno.remove(freshAfterRestartSnap).catch(() => {});
    }

    const stillP1 = await probeConnected(thread1, p1);
    assertEquals(
      stillP1.origin?.id,
      `tmux:${p1.socketPath}:${p1.serverPid}:${p1.paneId}`,
      stillP1.failureReason ?? "expected pane 1 to remain verified",
    );

    // 8. Distinct-executable invariant: replacing clientBin with a hard link to serverBin fails closed!
    const backupClient = join(root, "client-backup");
    await Deno.rename(clientBin, backupClient);
    try {
      await Deno.link(serverBin, clientBin);
      const linked = await probeFromServer({
        CODEX_THREAD_ID: thread1,
        TMUX: `${p1.socketPath},${p1.serverPid},0`,
        TMUX_PANE: p1.paneId,
      });
      assertEquals(linked.origin, undefined);
      assertStringIncludes(linked.failureReason ?? "", "missing or not distinct");
      assertNoPrivateLeak(linked.failureReason);
    } finally {
      await Deno.remove(clientBin).catch(() => {});
      await Deno.rename(backupClient, clientBin);
    }
  } finally {
    for (
      const name of ["stop-1", "stop-2", "stop-2b", "stop-3", "stop-4", "stop-server"]
    ) {
      await Deno.writeTextFile(join(root, name), "1").catch(() => {});
    }
    await new Deno.Command("tmux", {
      args: ["-S", tmuxSocket, "kill-server"],
      clearEnv: true,
      env: cleanEnv,
      stdin: "null",
      stdout: "null",
      stderr: "null",
      signal: AbortSignal.timeout(15_000),
    }).output();
    if (serverStarted) await waitForServerShutdown();
    try {
      const shutdownRecord = Deno.env.get("WJT_TEST_FIXTURE_SHUTDOWN_RECORD");
      if (shutdownRecord && serverStarted) {
        const stopMarkerExists = await Deno.stat(join(root, "server-stopped")).then(
          () => true,
          () => false,
        );
        await Deno.writeTextFile(
          shutdownRecord,
          JSON.stringify({
            root,
            pid: fixtureServerPid,
            stopMarkerExists,
            serverExited: await fixtureProcessExited(fixtureServerPid),
          }),
          { createNew: true, mode: 0o600 },
        );
      }
    } finally {
      await Deno.remove(root, { recursive: true }).catch(() => {});
      await Deno.remove(sockDir, { recursive: true }).catch(() => {});
    }
  }
});

Deno.test("shared-server mid-check exit and unreadable verification fail closed without discounting jobs or leaking session data", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const otherOrigin = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/other:8888:%0",
      tmuxSocket: "/tmp/tmux-1000/other",
      tmuxServerPid: 8888,
      tmuxPane: "%0",
      tty: "/dev/pts/1",
    };
    const pane = {
      socketPath: "/tmp/tmux-1000/default",
      serverPid: 10630,
      paneId: "%3",
      paneTty: "/dev/pts/4",
      panePid: 661646,
    };
    const seedOrigin = (paneId: string) => ({
      kind: "tmux" as const,
      id: `tmux:/tmp/tmux-1000/other:8888:${paneId}`,
      tmuxSocket: "/tmp/tmux-1000/other",
      tmuxServerPid: 8888,
      tmuxPane: paneId,
      tty: "/dev/pts/1",
    });
    const optsForSeed = (paneId: string) =>
      fixture.options(SESSION_A, {
        readTerminalOrigin: () => Promise.resolve(seedOrigin(paneId)),
        readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9, 0.9] }),
        allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
      });
    const otherOpts = optsForSeed("%0");
    const run = await startRun(EPIC_SCOPE, otherOpts);
    // Reproduce the 6-record case: 5 records on another tmux server/pane (4 pending + 1 uncertain)
    // plus 1 uncertain record lacking an origin.
    for (
      const [number, seedPane] of [[9101, "%0"], [9102, "%0"], [9103, "%0"], [9104, "%1"]] as const
    ) {
      await claimAssignment(run.runId, {
        repository: EPIC_SCOPE.repository,
        number,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
      }, optsForSeed(seedPane));
    }
    const uncOther = await claimAssignment(run.runId, {
      repository: EPIC_SCOPE.repository,
      number: 9105,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, optsForSeed("%1"));
    await recordOutcome(
      run.runId,
      uncOther.key,
      uncOther.handoffId,
      { exitCode: 1 },
      optsForSeed("%1"),
    );

    const uncOriginless = await claimAssignment(run.runId, {
      repository: EPIC_SCOPE.repository,
      number: 9106,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, optsForSeed("%1"));
    await recordOutcome(
      run.runId,
      uncOriginless.key,
      uncOriginless.handoffId,
      { exitCode: 1 },
      optsForSeed("%1"),
    );
    const saved = await readRun(run.runId, otherOpts);
    assert("record" in saved);
    const sixRecordRun = structuredClone(saved.record);
    for (const assignment of sixRecordRun.assignments) {
      if (assignment.number === 9106) delete assignment.handoffs[0].terminalOrigin;
      else assignment.handoffs[0].terminalOrigin = otherOrigin;
    }
    await saveRecord(sixRecordRun, otherOpts);

    const sharedEnv: Record<string, string | undefined> = {
      ...fixture.env(SESSION_A),
      TMUX: `${pane.socketPath},${pane.serverPid},0`,
      TMUX_PANE: pane.paneId,
    };

    // 1. Verified shared-server session counts only the 1 originless record (2 places free).
    const verified = await resolveTerminalOriginDetail({
      env: (name) => sharedEnv[name],
      readTmuxPane: () => Promise.resolve(pane),
      readCallerPids: () => Promise.resolve([9001, 667199, 4517, 1]),
      verifySharedCodexTerminal: () =>
        Promise.resolve({ ok: true, pairingKey: "667199:4517:1231596:661646:2992040-2994729" }),
    });
    assertEquals(
      verified.origin?.id,
      `tmux:${pane.socketPath}:${pane.serverPid}:${pane.paneId}`,
      verified.failureReason ?? "expected verified shared-server origin",
    );
    assertEquals(verified.failureReason, undefined);
    const okReport = await countTerminalLiveJobs({
      currentTerminal: verified.origin,
      terminalOriginFailure: verified.failureReason,
      coordinatorSessionId: SESSION_A,
      runs: [sixRecordRun],
      nativeListing: { "/root": "running" },
    });
    assertEquals(okReport.occupied, 1);
    assertEquals(okReport.remaining, 2);
    assertEquals(okReport.elsewhereCount, 5);
    assertEquals(okReport.uncertainJobs.length, 1);

    // Delivery checks the reserved pane for capacity, without relaxing recipient lookup.
    const delivery = fixture.options(SESSION_A, {
      env: (name) => sharedEnv[name],
      readTmuxPane: () => Promise.resolve(pane),
      readCallerPids: () => Promise.resolve([9001, 667199, 4517, 1]),
      verifySharedCodexTerminal: (_pane, _key, thread, purpose) =>
        Promise.resolve({
          ok: thread === SESSION_A && purpose === "capacity",
          pairingKey: "shared-pair",
          siblingThreads: [SESSION_B],
        }),
      readNativeListing: () => Promise.resolve({ "/root": "running" as const }),
    });
    assertEquals(await savedTerminalFailure(verified.origin, delivery), undefined);
    assertEquals(
      await savedTerminalFailure(otherOrigin, delivery),
      "The reserved terminal changed",
    );
    assertEquals(await resolveTerminalOrigin(delivery), undefined);

    // The previous coordinator in this pane can still see a worker after takeover.
    const finished = recordHandoffOutcome(
      heldRun(reservation({ codex: 0.15, "claude-code": 0.12 }), TERRA),
      OTHER_KEY,
      "handoff-1",
      {
        sessionRef: "worker-1",
        reportedModel: TERRA.model,
        observedEffort: "high",
        turnStatus: "finished",
      },
      AFTER,
    );
    const owned = takeOver(finished, run.coordinator, AFTER);
    const item = owned.assignments[0];
    item.issueReviewer = "Opus";
    const task = await nativeTaskName(
      item.handoffs[0].id,
      item.repository,
      item.number,
      item.skill,
      TERRA.model,
      TERRA.effort,
    );
    const held = await reconcileAllowances(owned, {
      ...delivery,
      readNativeListing: (session) =>
        Promise.resolve(
          {
            "/root": "running",
            ["/root/" + task]: session === SESSION_B ? "running" : "completed",
          } as const,
        ),
    }, AFTER);
    assertEquals(held.assignments[0].handoffs[0].allowanceReservation?.activityUnverified, true);
    assertEquals(activeAllowanceReservations([held]).minimums.codex, 0.15);
    const cleared = await reconcileAllowances(held, delivery, AFTER);
    assertEquals(cleared.assignments[0].handoffs[0].allowanceReservation?.releases?.length, 1);
    assertEquals(activeAllowanceReservations([cleared]).minimums["claude-code"], 0.12);

    for (
      const scenario of [
        "pane-unreadable",
        "pane-changed",
        "verifier-throws",
        "missing-pair",
      ] as const
    ) {
      let paneReads = 0;
      let verificationReads = 0;
      const result = await resolveTerminalOriginDetail({
        env: (name) => sharedEnv[name],
        readTmuxPane: () => {
          paneReads++;
          if (paneReads > 1 && scenario === "pane-unreadable") return Promise.resolve(undefined);
          return Promise.resolve(
            paneReads > 1 && scenario === "pane-changed"
              ? { ...pane, panePid: pane.panePid + 1 }
              : pane,
          );
        },
        readCallerPids: () => Promise.resolve([9001, 667199, 4517, 1]),
        verifySharedCodexTerminal: () => {
          verificationReads++;
          if (verificationReads > 1 && scenario === "verifier-throws") {
            return Promise.reject(new Error(`private ${SESSION_B}`));
          }
          return Promise.resolve({
            ok: true,
            ...(scenario === "missing-pair" ? {} : { pairingKey: "stable-pair" }),
            siblingThreads: [SESSION_B],
          });
        },
      }, "capacity");
      assertEquals(result.capacityBlocked, true, scenario);
      assert(!(result.failureReason ?? "").includes(SESSION_B));
      const emptyReport = await countTerminalLiveJobs({
        coordinatorSessionId: SESSION_A,
        runs: [],
        nativeListing: { "/root": "running" },
        terminalOriginFailure: result.failureReason,
        capacityBlocked: result.capacityBlocked,
      });
      assertEquals([emptyReport.occupied, emptyReport.remaining], [0, 0], scenario);
    }

    // 2. Client reconnects between passes (same PIDs/PPIDs, new socket inodes) -> fails closed, counts all 6!
    let reconnectPass = 0;
    const reconnected = await resolveTerminalOriginDetail({
      env: (name) => sharedEnv[name],
      readTmuxPane: () => Promise.resolve(pane),
      readCallerPids: () => Promise.resolve([9001, 667199, 4517, 1]),
      verifySharedCodexTerminal: () => {
        reconnectPass++;
        return Promise.resolve({
          ok: true,
          pairingKey: reconnectPass === 1
            ? "667199:4517:1231596:661646:2992040-2994729"
            : "667199:4517:1231596:661646:3001111-3001112",
        });
      },
    });
    assertEquals(reconnected.origin, undefined);
    assertStringIncludes(reconnected.failureReason ?? "", "changed during check");
    assert(!(reconnected.failureReason ?? "").includes(SESSION_A));
    const reconnectedReport = await countTerminalLiveJobs({
      currentTerminal: reconnected.origin,
      terminalOriginFailure: reconnected.failureReason,
      coordinatorSessionId: SESSION_A,
      runs: [sixRecordRun],
      nativeListing: { "/root": "running" },
    });
    assertEquals(reconnectedReport.occupied, 6);
    assertEquals(reconnectedReport.remaining, 0);
    assertEquals(reconnectedReport.elsewhereCount, 0);
    assertStringIncludes(reconnectedReport.waitReason ?? "", "changed during check");

    // 2b. Missing connection identity in pass 1 or pass 2 fails closed and retains all 6 jobs!
    const missingPairKey = await resolveTerminalOriginDetail({
      env: (name) => sharedEnv[name],
      readTmuxPane: () => Promise.resolve(pane),
      readCallerPids: () => Promise.resolve([9001, 667199, 4517, 1]),
      verifySharedCodexTerminal: () => Promise.resolve({ ok: true }),
    });
    assertEquals(missingPairKey.origin, undefined);
    assertStringIncludes(missingPairKey.failureReason ?? "", "changed during check");

    // 2c. Client exits mid-check (pass 1 succeeds, pass 2 fails) -> fails closed, counts all 6!
    let pass = 0;
    const midExit = await resolveTerminalOriginDetail({
      env: (name) => sharedEnv[name],
      readTmuxPane: () => Promise.resolve(pane),
      readCallerPids: () => Promise.resolve([9001, 667199, 4517, 1]),
      verifySharedCodexTerminal: () => {
        pass++;
        return Promise.resolve(
          pass === 1 ? { ok: true, pairingKey: "667199:4517:1231596:661646:2992040-2994729" } : {
            ok: false,
            failureReason: "interactive Codex client verification changed during check",
          },
        );
      },
    });
    assertEquals(midExit.origin, undefined);
    assertStringIncludes(midExit.failureReason ?? "", "changed during check");
    assert(!(midExit.failureReason ?? "").includes(SESSION_A));

    const midExitReport = await countTerminalLiveJobs({
      currentTerminal: midExit.origin,
      terminalOriginFailure: midExit.failureReason,
      coordinatorSessionId: SESSION_A,
      runs: [sixRecordRun],
      nativeListing: { "/root": "running" },
    });
    assertEquals(midExitReport.occupied, 6);
    assertEquals(midExitReport.remaining, 0);
    assertEquals(midExitReport.elsewhereCount, 0);
    assertStringIncludes(midExitReport.originFailure ?? "", "changed during check");
    assertStringIncludes(
      midExitReport.waitReason ?? "",
      "4 pending launches, 2 uncertain launches",
    );
    assertStringIncludes(midExitReport.waitReason ?? "", "changed during check");
    assert(!(midExitReport.waitReason ?? "").includes(SESSION_A));

    // 3. Pane state changes between tmux check 1 and tmux check 2 -> fails closed!
    let paneReads = 0;
    const paneChanged = await resolveTerminalOriginDetail({
      env: (name) => sharedEnv[name],
      readTmuxPane: () => {
        paneReads++;
        return Promise.resolve(paneReads === 1 ? pane : { ...pane, panePid: pane.panePid + 1 });
      },
      readCallerPids: () => Promise.resolve([9001, 667199, 4517, 1]),
      verifySharedCodexTerminal: () =>
        Promise.resolve({ ok: true, pairingKey: "667199:4517:1231596:661646:2992040-2994729" }),
    });
    assertEquals(paneChanged.origin, undefined);
    assertStringIncludes(paneChanged.failureReason ?? "", "tmux pane state changed");

    // 4. Unreadable lookup (verifier throws) -> fails closed, counts all 6!
    const unreadable = await resolveTerminalOriginDetail({
      env: (name) => sharedEnv[name],
      readTmuxPane: () => Promise.resolve(pane),
      readCallerPids: () => Promise.resolve([9001, 667199, 4517, 1]),
      verifySharedCodexTerminal: () => Promise.reject(new Error(`leak:${SESSION_A}`)),
    });
    assertEquals(unreadable.origin, undefined);
    assertStringIncludes(unreadable.failureReason ?? "", "could not be read");
    assert(!(unreadable.failureReason ?? "").includes(SESSION_A));

    const unreadableReport = await countTerminalLiveJobs({
      currentTerminal: unreadable.origin,
      terminalOriginFailure: unreadable.failureReason,
      coordinatorSessionId: SESSION_A,
      runs: [sixRecordRun],
      nativeListing: { "/root": "running" },
    });
    assertEquals(unreadableReport.occupied, 6);
    assertEquals(unreadableReport.remaining, 0);
    assertStringIncludes(unreadableReport.waitReason ?? "", "could not be read");
    assert(!(unreadableReport.waitReason ?? "").includes(SESSION_A));

    // All 6 records remain intact with their original owner.
    const reloaded = await readRun(run.runId, otherOpts);
    assert("record" in reloaded);
    assertEquals(reloaded.record.assignments.length, 6);
    assertEquals(reloaded.record.coordinator.sessionId, SESSION_A);
  }));

Deno.test(
  "shared Codex client start bounds reject pre-startup and uncertain snapshots deterministically",
  async () => {
    if (Deno.build.os !== "linux") return;

    const evalBounds = async (
      clkTck: number,
      tBeforeNs: bigint,
      tAfterNs: bigint,
      nowTicks: number,
      startTicks: number,
    ): Promise<
      | { ok: true; lowerNs: bigint; upperNs: bigint }
      | { ok: false; failCode: string }
    > => {
      const out = await new Deno.Command("/bin/bash", {
        args: [
          "-c",
          `${CODEX_CLIENT_START_BOUNDS_BASH}
if compute_client_start_bounds "$1" "$2" "$3" "$4" "$5"; then
  printf 'OK %s %s\\n' "$client_start_lower_ns" "$client_start_upper_ns"
else
  printf 'FAIL %s\\n' "$bound_fail_code"
fi
`,
          "eval-bounds",
          String(clkTck),
          String(tBeforeNs),
          String(tAfterNs),
          String(nowTicks),
          String(startTicks),
        ],
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
      const parts = new TextDecoder().decode(out.stdout).trim().split(/\s+/);
      if (parts[0] === "OK") {
        return { ok: true, lowerNs: BigInt(parts[1]), upperNs: BigInt(parts[2]) };
      }
      return { ok: false, failCode: parts[1] ?? "" };
    };

    const evalFresh = async (
      snapTsNs: bigint,
      snapMtimeNs: bigint,
      upperNs: bigint,
    ): Promise<boolean> => {
      const out = await new Deno.Command("/bin/bash", {
        args: [
          "-c",
          `${CODEX_CLIENT_START_BOUNDS_BASH}
if is_snapshot_fresh_for_client "$1" "$2" "$3"; then printf 'FRESH\\n'; else printf 'STALE\\n'; fi
`,
          "eval-fresh",
          String(snapTsNs),
          String(snapMtimeNs),
          String(upperNs),
        ],
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
      return new TextDecoder().decode(out.stdout).trim() === "FRESH";
    };

    const evalCompetingPredates = async (
      rawOtherTs: string,
      lowerNs: bigint,
      snapTsNs: bigint,
    ): Promise<boolean> => {
      const out = await new Deno.Command("/bin/bash", {
        args: [
          "-c",
          `${CODEX_CLIENT_START_BOUNDS_BASH}
normalize_ts_ns "$1" || exit 2
if is_competing_snapshot_predating "$norm_ns" "$norm_unit_ns" "$2" "$3"; then
  printf 'SKIP\\n'
else
  printf 'INSPECT\\n'
fi
`,
          "eval-competing",
          rawOtherTs,
          String(lowerNs),
          String(snapTsNs),
        ],
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
      return new TextDecoder().decode(out.stdout).trim() === "SKIP";
    };

    // Controlled 100 Hz kernel clock (10 ms/tick): nominal client start T0 = 1_798_216_000_000_000_000 ns,
    // 20 ticks (200 ms) elapsed with a 2 ms wall-clock bracket [T0+200ms, T0+202ms].
    const t0 = 1_798_216_000_000_000_000n;
    const ms = 1_000_000n;
    const bounds = await evalBounds(100, t0 + 200n * ms, t0 + 202n * ms, 5020, 5000);
    assert(bounds.ok);
    // min age = 19 * 10ms = 190ms => upper = T0 + 12ms; max age = 21 * 10ms = 210ms => lower = T0 - 10ms.
    assertEquals(bounds.lowerNs, t0 - 10n * ms);
    assertEquals(bounds.upperNs, t0 + 12n * ms);

    // Every pre-startup snapshot — including 30 ms and 1 ms before T0 (inside the former 50 ms window)
    // as well as anything inside the [T0, upperNs) uncertainty band — MUST be rejected as stale!
    assertEquals(await evalFresh(t0 - 30n * ms, t0 - 30n * ms, bounds.upperNs), false);
    assertEquals(await evalFresh(t0 - 1n * ms, t0 - 1n * ms, bounds.upperNs), false);
    assertEquals(await evalFresh(t0, t0, bounds.upperNs), false);
    assertEquals(await evalFresh(bounds.upperNs - 1n, bounds.upperNs - 1n, bounds.upperNs), false);
    // Both filename timestamp and mtime must meet client_start_upper_ns.
    assertEquals(await evalFresh(bounds.upperNs, bounds.upperNs - 1n, bounds.upperNs), false);
    assertEquals(await evalFresh(bounds.upperNs - 1n, bounds.upperNs, bounds.upperNs), false);
    // Exact boundary and after-boundary snapshots are accepted.
    assertEquals(await evalFresh(bounds.upperNs, bounds.upperNs, bounds.upperNs), true);
    assertEquals(await evalFresh(t0 + 80n * ms, t0 + 80n * ms, bounds.upperNs), true);

    // tick_delta = 0 and tick_delta = 1 collapse min_client_age_ns to 0 => upperNs == t_after_ns.
    for (const delta of [0, 1]) {
      const freshClient = await evalBounds(100, t0 + 5n * ms, t0 + 7n * ms, 5000 + delta, 5000);
      assert(freshClient.ok);
      assertEquals(freshClient.upperNs, t0 + 7n * ms);
      assertEquals(
        await evalFresh(t0 + 7n * ms - 1n, t0 + 7n * ms - 1n, freshClient.upperNs),
        false,
      );
    }

    // Non-dividing CLK_TCK (e.g., 300 Hz) rounds floor down for min_age and ceil up for max_age.
    const bounds300 = await evalBounds(300, t0 + 100n * ms, t0 + 101n * ms, 1030, 1000);
    assert(bounds300.ok);
    assertEquals(bounds300.upperNs, t0 + 101n * ms - 29n * 3_333_333n);
    assertEquals(bounds300.lowerNs, t0 + 100n * ms - 31n * 3_333_334n);

    // Invalid clock ordering fails closed with the expected static error codes.
    const backwardsWall = await evalBounds(100, t0 + 202n * ms, t0 + 200n * ms, 5020, 5000);
    assertEquals(backwardsWall, { ok: false, failCode: "thread_binding_missing" });
    const futureClientTick = await evalBounds(100, t0 + 200n * ms, t0 + 202n * ms, 5000, 5001);
    assertEquals(futureClientTick, { ok: false, failCode: "verification_changed" });

    // Competing snapshot cutoff uses lowerNs + coarse-unit upper bound so uncertain/overlapping
    // competing snapshots are never skipped.
    const verifiedSnapNs = t0 + 80n * ms;
    assertEquals(
      await evalCompetingPredates(String(bounds.lowerNs - 1n), bounds.lowerNs, verifiedSnapNs),
      true,
    );
    assertEquals(
      await evalCompetingPredates(String(bounds.lowerNs), bounds.lowerNs, verifiedSnapNs),
      false,
    );
    // 13-digit ms timestamp whose 1 ms bucket overlaps a sub-ms lowerNs (even though norm_ns < lowerNs): must inspect!
    const lowerWithSubMs = bounds.lowerNs + 500_000n;
    const overlappingMs = String(bounds.lowerNs / 1_000_000n);
    assertEquals(
      await evalCompetingPredates(overlappingMs, lowerWithSubMs, verifiedSnapNs),
      false,
    );
    // 13-digit ms timestamp strictly before lowerWithSubMs bucket: safely skipped.
    const olderMs = String(bounds.lowerNs / 1_000_000n - 1n);
    assertEquals(await evalCompetingPredates(olderMs, lowerWithSubMs, verifiedSnapNs), true);
    // 10-digit s timestamp whose 1 s bucket overlaps lowerNs (t0 - 10 ms falls in second 1_798_215_999): must inspect!
    assertEquals(
      await evalCompetingPredates("1798215999", bounds.lowerNs, verifiedSnapNs),
      false,
    );
    assertEquals(
      await evalCompetingPredates("1798215998", bounds.lowerNs, verifiedSnapNs),
      true,
    );
  },
);

Deno.test("released amounts contribute nothing while every other commitment stays counted", async () => {
  for (const item of RESERVATION_CASES) {
    const runs = [item.run()];
    assertEquals(activeAllowanceReservations(runs), expectedTotals(item), item.name);
    const shared = { coordinatorSessionId: SESSION_A, runs, nativeListing: {}, externalJobs: [] };
    assertEquals(await readReservedAllowances(shared), expectedTotals(item), item.name);
  }
});

Deno.test("partial release keeps the pending review once across a successor and a live earlier attempt", async () => {
  const original = reservation({ "agy-gemini": 0.15, codex: 0.12 });
  const continuation = reservation({ "agy-gemini": 0.1, codex: 0.05 });
  const prior = proceed(
    endOriginal(release(heldRun(original), ["agy-gemini"]), AFTER),
    "continuation-1",
    continuation,
    AFTER,
  );
  prior.assignments[0].pullRequest = { number: 71 };
  const review = heldRun(reservation({ codex: 0.08 }), TERRA, "pr-review");
  review.runId = `${OTHER_RUN}-review`;
  Object.assign(review.assignments[0], {
    key: `pr:${EPIC_SCOPE.repository}#71`,
    targetKind: "pr",
    number: 71,
    pullRequest: { number: 71 },
  });
  review.assignments[0].handoffs[0].intendedAt = AFTER;
  const read = (externalJobs: ExternalLocalJob[] = []) =>
    readReservedAllowances({
      coordinatorSessionId: SESSION_A,
      runs: [prior, review],
      nativeListing: {},
      externalJobs,
    });
  const idle = await read();
  assertEquals([idle.counts["agy-gemini"], idle.minimums["agy-gemini"]], [1, 0.1]);
  assertEquals([idle.counts.codex, idle.minimums.codex], [1, 0.12]);
  const earlierLive = await read([{ id: "pid:earlier", tool: "agy", handoffId: "handoff-1" }]);
  assertEquals([earlierLive.counts["agy-gemini"], earlierLive.minimums["agy-gemini"]], [2, 0.25]);
  assertEquals([earlierLive.counts.codex, earlierLive.minimums.codex], [1, 0.12]);
});

Deno.test("a retired claim with no reservation counts only when live activity contradicts retirement", async () => {
  const run = heldRun(undefined);
  const assignment = run.assignments[0];
  assignment.status = "intended";
  const handoff = assignment.handoffs[0];
  delete handoff.outcome;
  handoff.launchRetiredAt = AFTER;
  const read = (externalJobs: ExternalLocalJob[] = []) =>
    readReservedAllowances({
      coordinatorSessionId: SESSION_A,
      runs: [run],
      nativeListing: {},
      externalJobs,
    });
  assertEquals((await read()).counts["agy-gemini"], 0);
  const live = await read([{ id: "pid:retired", tool: "agy", handoffId: handoff.id }]);
  assertEquals([live.counts["agy-gemini"], live.unsized["agy-gemini"]], [1, 1]);
  delete handoff.launchRetiredAt;
  const unknown = await read();
  assertEquals([unknown.counts["agy-gemini"], unknown.unsized["agy-gemini"]], [1, 1]);
});

Deno.test("an estimate for Claude Code needs its windows even with nothing else reserved", () => {
  const fit = (
    allowance: "claude-code" | "codex",
    remaining: number[],
    required?: number,
  ) =>
    evaluateAllowanceFit({
      allowance,
      remaining,
      activeReserved: 0,
      activeCount: 0,
      unsized: 0,
      required,
    });
  assertEquals(fit("claude-code", [], 0.1).fits, false);
  assertEquals(fit("claude-code", [], 0.1).reason, "missing-evidence");
  assertEquals(fit("claude-code", []).fits, true);
  assertEquals(fit("claude-code", [0.5, 0.1], 0.1).fits, true);
  assertEquals(fit("claude-code", [0.5, 0.09], 0.1).reason, "shortfall");
  // The other tools keep their rule: with nothing reserved, no reading does not stop the work.
  assertEquals(fit("codex", [], 0.1).fits, true);
});

Deno.test("a worker seen running keeps a released amount in use", async () => {
  const run = heldRun(reservation({ "agy-gemini": 0.15, codex: 0.12 }));
  run.assignments[0].worker.sessionRef = "conversation-1";
  const released = release(run, ["agy-gemini", "codex"]);
  const read = (sessionRef: string) =>
    readReservedAllowances({
      coordinatorSessionId: SESSION_A,
      runs: [released],
      nativeListing: {},
      externalJobs: [{ id: "pid:9999", tool: "agy", sessionRef }],
    });
  assertEquals((await read("unrelated")).counts["agy-gemini"], 0);
  const live = await read("conversation-1");
  assertEquals([live.counts["agy-gemini"], live.minimums["agy-gemini"]], [1, 0.15]);
  assertEquals(live.counts.codex, 0);
  // The roles saved with the release decide this, not the ones the record implies now.
  const codex = released.assignments[0].handoffs[0].allowanceReservation!.releases![1];
  codex.roles = ["worker", "reviewer"];
  assertEquals((await read("conversation-1")).minimums.codex, 0.12);
  codex.roles = ["reviewer"];
  // A result saved after the release also shows that the worker did start.
  const started = structuredClone(released);
  started.assignments[0].status = "dispatched";
  started.assignments[0].handoffs[0].outcome!.recordedAt = "2026-12-20T09:20:00.000Z";
  assertEquals(activeAllowanceReservations([started]).minimums["agy-gemini"], 0.15);
});

Deno.test("activity restores the amount of the exact attempt it names", async () => {
  const both = ["agy-gemini", "codex"] as const;
  const live = continuedRun(
    reservation({ "agy-gemini": 0.15, codex: 0.12 }),
    reservation({ "agy-gemini": 0.05, codex: 0.05 }),
  );
  const released = release(live, [...both], "continuation");
  const gemini = async (
    run: typeof live,
    ...externalJobs: Parameters<typeof readReservedAllowances>[0]["externalJobs"]
  ) => {
    const read = await readReservedAllowances({
      coordinatorSessionId: SESSION_A,
      runs: [run],
      nativeListing: {},
      externalJobs,
    });
    return [read.counts["agy-gemini"], read.minimums["agy-gemini"]];
  };
  const job = { id: "pid:9999", tool: "agy" as const };
  const session = { ...job, sessionRef: "conversation-1" };
  assertEquals(await gemini(released), [0, 0]);
  assertEquals(await gemini(released, { ...job, handoffId: "handoff-1" }), [1, 0.15]);
  assertEquals(await gemini(released, { ...job, continuationId: "continuation-1" }), [1, 0.05]);
  assertEquals(await gemini(released, { ...job, continuationId: "unrelated" }), [0, 0]);
  // Naming the original decides it even when the continuation reserved more.
  const larger = structuredClone(released);
  const saved = larger.assignments[0].continuation!.allowanceReservation!;
  saved.minimums!["agy-gemini"] = 0.2;
  assertEquals(await gemini(larger, { ...job, handoffId: "handoff-1" }), [1, 0.15]);
  assertEquals(await gemini(larger, session), [1, 0.2]);
  // Both turns share the conversation, so the larger amount stays, and only once.
  assertEquals(await gemini(released, session), [1, 0.15]);
  assertEquals(await gemini(released, session, { ...session, id: "pid:9998" }), [1, 0.15]);
  released.assignments[0].worktree = "/tmp/director-attempt-checkout";
  const anonymous = { ...job, worktree: "/tmp/director-attempt-checkout" };
  assertEquals(await gemini(released, anonymous), [1, 0.15]);
  assertEquals(await gemini(released, { ...anonymous, worktree: "/tmp/elsewhere" }), [0, 0]);
  // While the continuation still holds its amount, that activity is its own.
  assertEquals(await gemini(live, session), [1, 0.05]);
  // A continuation that a later one replaced can still be named.
  assertEquals(
    await gemini(replacedContinuation(), { ...job, continuationId: "continuation-1" }),
    [2, 0.2],
  );
  // Records created before settledContinuations existed retain the full prior attempt.
  const legacy = replacedContinuation();
  delete legacy.assignments[0].settledContinuations;
  assertEquals(await gemini(legacy, { ...job, continuationId: "continuation-1" }), [2, 0.2]);
});

Deno.test("a continuation needs room for the review its assignment still holds", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const attempt = async (codex: number, estimated: boolean) => {
      const options = fixture.options(SESSION_A, {
        stateDir: join(fixture.root, crypto.randomUUID(), "director"),
        readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9], codex: [codex] }),
        allowanceMinimums: { "agy-gemini": 0.1, codex: 0.05 },
      });
      const run = await startRun(EPIC_SCOPE, options);
      const saved = await readRun(run.runId, options);
      assert("record" in saved);
      const held = heldRun(
        estimated ? reservation({ "agy-gemini": 0.15, codex: 0.12 }) : undefined,
      );
      const { assignments } = endOriginal(release(held, ["agy-gemini"]), AFTER);
      await saveRecord({ ...saved.record, assignments }, options);
      await claimContinuation(run.runId, OTHER_KEY, options);
      const after = await readRun(run.runId, options);
      assert("record" in after);
      return activeAllowanceReservations([after.record]).minimums.codex;
    };
    await assertRejects(() => attempt(0.119, true), Error, "Insufficient codex capacity");
    assertEquals(await attempt(0.12, true), 0.12);
    await assertRejects(() => attempt(0.9, false), Error, "own outstanding codex");
  }));

Deno.test("a continuation needs room for an earlier attempt that is still running", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const both = reservation({ "agy-gemini": 0.15, codex: 0.12 });
    const original = endOriginal(heldRun(both));
    const followed = (saved: typeof both | undefined) =>
      observeContinuation(
        continuedRun(both, saved),
        OTHER_KEY,
        "continuation-1",
        {
          reportedModel: NEON.model,
          sessionRef: "conversation-1",
          turnStatus: "finished",
        },
        true,
        true,
        AFTER,
      );
    const job = { id: "pid:9999", tool: "agy" as const };
    const attempt = async (
      held: RunRecord,
      gemini: number,
      ...externalJobs: ExternalLocalJob[]
    ) => {
      const options = fixture.options(SESSION_A, {
        stateDir: join(fixture.root, crypto.randomUUID(), "director"),
        readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [gemini], codex: [0.9] }),
        allowanceMinimums: { "agy-gemini": REQUEST, codex: 0.05 },
        readExternalJobs: () => Promise.resolve(externalJobs),
      });
      const run = await startRun(EPIC_SCOPE, options);
      const load = async () => {
        const saved = await readRun(run.runId, options);
        assert("record" in saved);
        return saved.record;
      };
      const read = async () => {
        const { minimums, unsized } = await readReservedAllowances({
          coordinatorSessionId: SESSION_A,
          runs: [await load()],
          nativeListing: {},
          externalJobs,
        });
        return [Number(minimums["agy-gemini"].toFixed(6)), unsized["agy-gemini"]];
      };
      await saveRecord({ ...await load(), assignments: held.assignments }, options);
      const before = await read();
      await claimContinuation(run.runId, OTHER_KEY, options);
      return [before, await read()];
    };
    const live = { ...job, handoffId: "handoff-1" };
    assertEquals(await attempt(original, REQUEST), [[0, 0], [0.1, 0]]);
    await assertRejects(() => attempt(original, 0.2, live), Error, "25% needed");
    await assertRejects(() => attempt(original, 0.249, live), Error, "25% needed");
    assertEquals(await attempt(original, 0.25, live), [[0.15, 0], [0.25, 0]]);
    // A process known only by its conversation started before this continuation did.
    const session = { ...job, sessionRef: "conversation-1" };
    await assertRejects(() => attempt(original, 0.249, session), Error, "25% needed");
    // The same holds for an earlier continuation, and one without an estimate cannot be sized.
    const named = { ...job, continuationId: "continuation-1" };
    const explicit = followed(reservation({ "agy-gemini": 0.05, codex: 0.05 }));
    await assertRejects(() => attempt(explicit, 0.149, named), Error, "15% needed");
    assertEquals(await attempt(explicit, 0.15, named), [[0.05, 0], [0.15, 0]]);
    const older = followed(undefined);
    await assertRejects(() => attempt(older, 0.9, named), Error, "own outstanding agy-gemini");
    // With the worker stopped, only the unsized independent review still needs room.
    await assertRejects(() => attempt(older, REQUEST), Error, "own outstanding codex");
  }));

Deno.test("a replaced continuation keeps the reservation inferred for it", async () => {
  const older = observeContinuation(
    continuedRun(reservation({ "agy-gemini": 0.15, codex: 0.12 }), undefined),
    OTHER_KEY,
    "continuation-1",
    { reportedModel: NEON.model, sessionRef: "conversation-1", turnStatus: "finished" },
    true,
    true,
    AFTER,
  );
  const read = async (run: RunRecord) => {
    const { counts, minimums, unsized } = await readReservedAllowances({
      coordinatorSessionId: SESSION_A,
      runs: [parseRunRecord(JSON.parse(JSON.stringify(run)), run.runId)],
      nativeListing: {},
      externalJobs: [{ id: "pid:9999", tool: "agy", continuationId: "continuation-1" }],
    });
    return [counts["agy-gemini"], minimums["agy-gemini"], unsized["agy-gemini"]];
  };
  assertEquals(await read(older), [1, 0, 1]);
  const next = proceed(older, "continuation-2", reservation({ "agy-gemini": 0.1, codex: 0.05 }));
  assertEquals(await read(next), [2, 0.1, 1]);
  assertEquals(activeAllowanceReservations([next]).counts["agy-gemini"], 1);
});

Deno.test("the locked launch and continuation checks read another Director's reservations the same way", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    for (const item of RESERVATION_CASES) {
      let spare = REQUEST;
      const options = fixture.options(SESSION_A, {
        stateDir: join(fixture.root, crypto.randomUUID(), "director"),
        readAllowanceBalances: () =>
          Promise.resolve({
            "agy-gemini": [balance(item, "agy-gemini", spare)],
            codex: [balance(item, "codex", spare)],
          }),
        allowanceMinimums: { "agy-gemini": REQUEST, codex: REQUEST },
      });
      const run = await startRun(EPIC_SCOPE, options);
      const claim = (number: number) =>
        claimAssignment(run.runId, {
          repository: EPIC_SCOPE.repository,
          number,
          skill: "work-issue",
          worker: NEON,
        }, options);
      // A finished turn of our own that the same conversation could continue.
      const own = await claim(9101);
      await recordOutcome(run.runId, own.key, own.handoffId, {
        reportedModel: NEON.model,
        observedEffort: "high",
        sessionRef: "conversation-9101",
        turnStatus: "finished",
      }, options);
      await Deno.mkdir(runPaths(OTHER_RUN, options).dir, { recursive: true });
      await saveRecord(item.run(), options);
      const proceed = () => claimContinuation(run.runId, own.key, options);
      if (sized(item, "agy-gemini") && sized(item, "codex")) {
        spare = REQUEST - 0.001;
        await assertRejects(proceed, Error, "Insufficient", item.name);
        await assertRejects(() => claim(9102), Error, "Insufficient", item.name);
        spare = REQUEST;
        await proceed();
        // The accepted continuation now holds that amount against the next claim.
        await assertRejects(() => claim(9102), Error, "Insufficient", item.name);
        spare = 2 * REQUEST;
        await claim(9102);
      } else {
        spare = 0.5;
        await assertRejects(proceed, Error, "Missing estimate", item.name);
        await assertRejects(() => claim(9102), Error, "Missing estimate", item.name);
      }
    }
  }));

Deno.test("a verified release frees only its share for one of two racing claims", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.2], codex: [0.5] }),
      allowanceMinimums: { "agy-gemini": REQUEST, codex: REQUEST },
    });
    const run = await startRun(EPIC_SCOPE, options);
    const claim = (number: number) =>
      claimAssignment(run.runId, {
        repository: EPIC_SCOPE.repository,
        number,
        skill: "work-issue",
        worker: NEON,
      }, options);
    // Two Neon attempts hold 15% and 10%: nothing fits in the last 20%.
    const other = heldRun(reservation({ "agy-gemini": 0.15, codex: 0.12 }));
    const second = structuredClone(other.assignments[0]);
    second.key = `${EPIC_SCOPE.repository}#9002`;
    second.number = 9002;
    second.handoffs[0].id = "handoff-2";
    second.handoffs[0].allowanceReservation!.minimums!["agy-gemini"] = REQUEST;
    other.assignments.push(second);
    await Deno.mkdir(runPaths(OTHER_RUN, options).dir, { recursive: true });
    await saveRecord(other, options);
    await assertRejects(() => claim(9101), Error, "Insufficient");
    // Releasing the first leaves exactly one place beside the second.
    await saveRecord(release(other, ["agy-gemini"]), options);
    const race = await Promise.allSettled([claim(9101), claim(9102)]);
    assertEquals(race.map((item) => item.status).sort(), ["fulfilled", "rejected"]);
    const saved = await readRun(OTHER_RUN, options);
    assert("record" in saved);
    assertEquals(saved.record.assignments.map((item) => item.key), [OTHER_KEY, second.key]);
    assertEquals(saved.record.assignments.map((item) => item.status), ["uncertain", "uncertain"]);
  }));

Deno.test("a released reservation refuses the launch it was saved for", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9], codex: [0.9] }),
      allowanceMinimums: { "agy-gemini": REQUEST, codex: REQUEST },
    });
    const run = await startRun(EPIC_SCOPE, options);
    const claim = await claimAssignment(run.runId, {
      repository: EPIC_SCOPE.repository,
      number: 9101,
      skill: "work-issue",
      worker: NEON,
    }, options);
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const handoff = saved.record.assignments[0].handoffs[0];
    handoff.allowanceReservation!.releasedAt = new Date().toISOString();
    await saveRecord(saved.record, options);
    await assertRejects(
      () =>
        recordAgyWorkerStart(
          run.runId,
          claim.key,
          claim.handoffId,
          "conversation-1",
          NEON.model,
          undefined,
          options,
        ),
      Error,
      "not current",
    );
  }));

Deno.test("verifyPendingReservation rejects stale or missing coordinator generation even for the same session", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9], codex: [0.9] }),
      allowanceMinimums: { "agy-gemini": 0.12, codex: 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, options);
    const claim = await claimAssignment(run.runId, {
      repository: EPIC_SCOPE.repository,
      number: 9201,
      skill: "work-issue",
      worker: NEON,
    }, options);
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const claimRef = {
      runId: run.runId,
      key: claim.key,
      handoffId: claim.handoffId,
      worker: NEON,
    };

    // Matching generation 1 passes.
    assertEquals(
      verifyPendingReservation({
        runs: [saved.record],
        runId: run.runId,
        coordinatorSessionId: SESSION_A,
        claim: claimRef,
      }).handoffId,
      claim.handoffId,
    );

    // Same coordinator session returning at generation 3 (A -> B -> A) must refuse gen-1 claim.
    const takenB = takeOver(
      saved.record,
      { sessionId: SESSION_B, author: ASTRA_AUTHOR },
      "2026-12-20T10:00:00.000Z",
    );
    const takenBackA = takeOver(
      takenB,
      { sessionId: SESSION_A, author: ASTRA_AUTHOR },
      "2026-12-20T10:05:00.000Z",
    );
    assertEquals(takenBackA.coordinator.generation, 3);
    assertEquals(takenBackA.assignments[0].handoffs[0].coordinatorGeneration, 1);
    assertThrows(
      () =>
        verifyPendingReservation({
          runs: [takenBackA],
          runId: run.runId,
          coordinatorSessionId: SESSION_A,
          claim: claimRef,
        }),
      Error,
      "earlier or unverified coordinator generation",
    );
    // reconcilingHold without the assignment in recoveryHolds still refuses.
    assertThrows(
      () =>
        verifyPendingReservation({
          runs: [takenBackA],
          runId: run.runId,
          coordinatorSessionId: SESSION_A,
          claim: { ...claimRef, reconcilingHold: true },
        }),
      Error,
      "earlier or unverified coordinator generation",
    );

    // Missing coordinatorGeneration is also refused.
    const missingGen = structuredClone(saved.record);
    delete missingGen.assignments[0].handoffs[0].coordinatorGeneration;
    assertThrows(
      () =>
        verifyPendingReservation({
          runs: [missingGen],
          runId: run.runId,
          coordinatorSessionId: SESSION_A,
          claim: claimRef,
        }),
      Error,
      "earlier or unverified coordinator generation",
    );
  }));

Deno.test("verifyPendingClaimNotRunning refuses exact running native or external activity for a pending handoff", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const checkout = await Deno.makeTempDir();
    try {
      const options = fixture.options(SESSION_A, {
        readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9], codex: [0.9] }),
        allowanceMinimums: { "agy-gemini": 0.12, codex: 0.1 },
      });
      const run = await startRun(EPIC_SCOPE, options);
      const terraClaim = await claimAssignment(run.runId, {
        repository: EPIC_SCOPE.repository,
        number: 9202,
        skill: "work-issue",
        worker: TERRA,
      }, options);
      const saved = await readRun(run.runId, options);
      assert("record" in saved);
      saved.record.assignments[0].worktree = checkout;
      const exclude = {
        runId: run.runId,
        key: terraClaim.key,
        handoffId: terraClaim.handoffId,
        onlyIntended: true as const,
      };
      const task = await nativeTaskName(
        terraClaim.handoffId,
        EPIC_SCOPE.repository,
        9202,
        "work-issue",
        TERRA.model,
        TERRA.effort,
      );

      const origin = { kind: "tty" as const, id: "tty:/dev/pts/9", tty: "/dev/pts/9" };
      saved.record.assignments[0].handoffs[0].terminalOrigin = {
        kind: "tty",
        id: "tty:/dev/pts/8",
        tty: "/dev/pts/8",
      };
      const siblingJobs = await siblingNativeJobs({
        origin,
        siblingListings: new Map([[SESSION_A, {
          "/root": "running",
          [`/root/${task}`]: "running",
        }]]),
      }, [saved.record]);
      const siblingInput = {
        currentTerminal: origin,
        coordinatorSessionId: SESSION_B,
        runs: [saved.record],
        nativeListing: { "/root": "running" as const },
        externalJobs: siblingJobs,
      };
      const siblingReport = await countTerminalLiveJobs(siblingInput);
      assertEquals(siblingReport.occupied, 1);
      assertEquals(siblingReport.remaining, 2);
      assertEquals(siblingReport.uncertainJobs.length, 1);
      assertEquals(siblingReport.elsewhereCount, 0);

      const elsewhere = await countTerminalLiveJobs({ ...siblingInput, externalJobs: [] });
      assertEquals([elsewhere.occupied, elsewhere.elsewhereCount], [0, 1]);

      const sameTerminal = structuredClone(saved.record);
      sameTerminal.assignments[0].handoffs[0].terminalOrigin = origin;
      const local = await countTerminalLiveJobs({ ...siblingInput, runs: [sameTerminal] });
      assertEquals([local.occupied, local.jobs.length, local.uncertainJobs.length], [1, 1, 0]);

      const takeover = structuredClone(saved.record);
      takeover.previousCoordinators.push({
        ...takeover.coordinator,
        sessionId: SESSION_B,
        endedAt: new Date().toISOString(),
      });
      const listing = { "/root": "running" as const, [`/root/${task}`]: "running" as const };
      const twoSiblings = await siblingNativeJobs({
        origin,
        siblingListings: new Map([[SESSION_A, listing], [SESSION_B, listing]]),
      }, [takeover]);
      const twoSiblingsReport = await countTerminalLiveJobs({
        currentTerminal: origin,
        coordinatorSessionId: "another-coordinator",
        runs: [takeover],
        nativeListing: { "/root": "running" },
        externalJobs: twoSiblings,
      });
      assertEquals([twoSiblingsReport.occupied, twoSiblingsReport.remaining], [2, 1]);
      const oneSibling = await siblingNativeJobs({
        origin,
        siblingListings: new Map([[SESSION_B, listing]]),
      }, [takeover]);
      const callerAndSibling = await countTerminalLiveJobs({
        currentTerminal: origin,
        coordinatorSessionId: SESSION_A,
        runs: [takeover],
        nativeListing: listing,
        externalJobs: oneSibling,
      });
      assertEquals([callerAndSibling.occupied, callerAndSibling.remaining], [2, 1]);

      // Unrelated native and external workers are allowed.
      await verifyPendingClaimNotRunning({
        runs: [saved.record],
        exclude,
        coordinatorSessionId: SESSION_A,
        nativeListing: { "/root": "running", "/root/other_worker": "running" },
        externalJobs: [{ id: "pid:1111", tool: "codex", handoffId: "other-handoff" }],
      });

      // Exact running or idle native worker is refused.
      for (const status of ["running", "idle"] as const) {
        await assertRejects(
          () =>
            verifyPendingClaimNotRunning({
              runs: [saved.record],
              exclude,
              coordinatorSessionId: SESSION_A,
              nativeListing: { "/root": "running", [`/root/${task}`]: status },
              externalJobs: [],
            }),
          Error,
          "already running as a native worker",
        );
      }

      // Exact external job by handoffId or checkout is refused.
      await assertRejects(
        () =>
          verifyPendingClaimNotRunning({
            runs: [saved.record],
            exclude,
            coordinatorSessionId: SESSION_A,
            nativeListing: { "/root": "running" },
            externalJobs: [{ id: "pid:2222", tool: "agy", handoffId: terraClaim.handoffId }],
          }),
        Error,
        "already has live external worker activity",
      );
      await assertRejects(
        () =>
          verifyPendingClaimNotRunning({
            runs: [saved.record],
            exclude,
            coordinatorSessionId: SESSION_A,
            nativeListing: { "/root": "running" },
            externalJobs: [{ id: "pid:3333", tool: "codex", worktree: checkout }],
          }),
        Error,
        "already has live external worker activity",
      );
    } finally {
      await Deno.remove(checkout, { recursive: true }).catch(() => {});
    }
  }));

Deno.test("uncertain follow-up occupies its own terminal and an unknown origin stays charged", async () => {
  const run = continuedRun(reservation({ codex: 0.1 }), undefined);
  const a = run.assignments[0], c = a.continuation!;
  const first = { kind: "tty" as const, id: "tty:/dev/pts/21", tty: "/dev/pts/21" };
  const second = { kind: "tty" as const, id: "tty:/dev/pts/22", tty: "/dev/pts/22" };
  a.handoffs[0].terminalOrigin = first;
  c.terminalOrigin = second;
  c.outcome = { status: "uncertain", attempted: true, reason: "No receipt", recordedAt: AFTER };
  const occupied = async (currentTerminal: typeof first) =>
    (await countTerminalLiveJobs({
      runs: [run],
      coordinatorSessionId: SESSION_A,
      currentTerminal,
      nativeListing: {},
    })).occupied;
  assertEquals([await occupied(first), await occupied(second)], [0, 1]);
  const local = await countTerminalLiveJobs({
    runs: [run],
    coordinatorSessionId: SESSION_A,
    currentTerminal: first,
    nativeListing: {},
    externalJobs: [{
      id: "pid:42",
      tool: "agy",
      sessionRef: a.worker.sessionRef,
      terminalOrigin: first,
    }],
  });
  assertEquals(local.occupied, 1);
  delete c.terminalOrigin;
  assertEquals([await occupied(first), await occupied(second)], [1, 1]);
  delete c.outcome;
  assertEquals(await occupied(second), 1);
});

Deno.test("worker exit and repeat pickup release only the exact worker share across providers", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    for (
      const [worker, allowance] of [
        [NEON, "agy-gemini"],
        [
          { tool: "claude-code", model: "claude-opus-4-6", effort: "high", ultracode: false },
          "claude-code",
        ],
        [TERRA, "codex"],
      ] as const
    ) {
      const options = fixture.options(SESSION_A, {
        stateDir: join(fixture.root, crypto.randomUUID(), "director"),
        inspectAllowanceWorker: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
        readNativeListing: () => Promise.resolve({ "/root": "running" }),
      });
      const run = await startRun(EPIC_SCOPE, options);
      const reviewer = allowance === "codex" ? "agy-gemini" : "codex";
      const { assignments } = heldRun(reservation({ [allowance]: 0.15, [reviewer]: 0.12 }), worker);
      const item = assignments[0];
      item.issueReviewer = allowance === "codex" ? "Neon" : "Astra";
      item.worktree = fixture.root;
      const recoveryHolds = [OTHER_KEY.toLowerCase()];
      await saveRecord({ ...run, assignments, recoveryHolds }, options);
      const exit = () =>
        recordOutcome(run.runId, OTHER_KEY, "handoff-1", {
          sessionRef: "worker-1",
          reportedModel: worker.model,
          observedEffort: "high",
          turnStatus: "finished",
        }, options);
      const saved = await exit();
      await assertRejects(exit);
      const releases = saved.assignments[0].handoffs[0].allowanceReservation?.releases;
      assertEquals(
        releases?.map((r) => [r.allowance, r.amount, r.roles, r.basis, r.decidedBy.sessionId]),
        [[allowance, 0.15, ["worker"], "turn-ended", SESSION_A]],
      );
      for (let i = 0; i < 2; i++) {
        await reconcileWorkerAllowances(run.runId, { ...options });
        const read = await readRun(run.runId, options);
        assert("record" in read);
        assertEquals(read.record.assignments, saved.assignments);
        assertEquals(read.record.assignments[0].worktree, fixture.root);
        assertEquals(read.record.recoveryHolds, recoveryHolds);
        const totals = activeAllowanceReservations([read.record]);
        assertEquals([totals.counts[allowance], totals.minimums[reviewer]], [0, 0.12]);
      }
    }
  }));

Deno.test("unknown or conflicting activity holds a stopped turn until its new owner verifies it", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    const saved = endOriginal(heldRun(reservation({ "agy-gemini": 0.15, codex: 0.12 })));
    const owned = takeOver(
      { ...run, assignments: saved.assignments, coordinator: saved.coordinator },
      run.coordinator,
      AFTER,
    );
    await saveRecord(owned, options);
    const read = async () => {
      const current = await readRun(run.runId, options);
      assert("record" in current);
      return current.record;
    };
    for (
      const readExternalJobs of [
        () => Promise.reject(new Error("unreadable")),
        () => Promise.resolve([{ id: "live", tool: "agy" as const, sessionRef: "conversation-1" }]),
      ]
    ) {
      await reconcileWorkerAllowances(run.runId, { ...options, readExternalJobs });
      const held = await read();
      assertEquals(held.assignments[0].handoffs[0].allowanceReservation?.releases, undefined);
      assertEquals(activeAllowanceReservations([held]).minimums["agy-gemini"], 0.15);
    }
    await Promise.all([
      reconcileWorkerAllowances(run.runId, options),
      reconcileWorkerAllowances(run.runId, options),
    ]);
    const decision = (await read()).assignments[0].handoffs[0].allowanceReservation?.releases;
    assertEquals(decision?.map((r) => r.decidedBy), [{
      sessionId: SESSION_A,
      coordinatorGeneration: owned.coordinator.generation,
    }]);
  }));

Deno.test("settled delivered continuations retry unverified activity without releasing reviewer shares", async () => {
  const stopped = {
    inspectAllowanceWorker: () =>
      Promise.resolve({ worker: "stopped" as const, worktree: "changed" as const }),
    readExternalJobs: () => Promise.resolve([]),
    readTerminalOrigin: () => Promise.resolve(undefined),
  };
  const evidence = {
    sessionRef: "conversation-1",
    reportedModel: NEON.model,
    turnStatus: "finished" as const,
  };
  for (const claimState of ["running", "unknown"] as const) {
    let run = continuedRun(
      reservation({ "agy-gemini": 0.15, codex: 0.12 }),
      reservation({ "agy-gemini": 0.1, codex: 0.05 }),
    );
    run.assignments[0].issueReviewer = "Astra";
    run = observeContinuation(run, OTHER_KEY, "continuation-1", evidence, true, true, AFTER);
    const blocked = (worker: "running" | "unknown") => ({
      ...stopped,
      inspectAllowanceWorker: () => Promise.resolve({ worker, worktree: "changed" as const }),
    });
    run = await reconcileAllowances(run, blocked("running"), AFTER);
    assertEquals(run.assignments[0].continuation?.allowanceReservation?.activityUnverified, true);
    run = await reconcileAllowances(run, blocked(claimState), AFTER);
    run = proceed(run, "continuation-2", reservation({ "agy-gemini": 0.1, codex: 0.05 }), AFTER);
    run = observeContinuation(run, OTHER_KEY, "continuation-2", evidence, true, true, AFTER);

    const stillUnknown = await reconcileAllowances(run, blocked("unknown"), AFTER);
    assertEquals(
      stillUnknown.assignments[0].settledContinuations?.[0].allowanceReservation.releases,
      undefined,
    );
    assertEquals(activeAllowanceReservations([stillUnknown]).minimums["agy-gemini"], 0.2);
    const conflicting = await reconcileAllowances(run, {
      ...stopped,
      readExternalJobs: () =>
        Promise.resolve([{ id: "live", tool: "agy" as const, continuationId: "continuation-1" }]),
    }, AFTER);
    assertEquals(
      conflicting.assignments[0].settledContinuations?.[0].allowanceReservation.releases,
      undefined,
    );

    const wrongOwner = structuredClone(run);
    wrongOwner.assignments[0].previousContinuations![0].coordinatorGeneration = 999;
    const unverifiedOwner = await reconcileAllowances(wrongOwner, stopped, AFTER);
    assertEquals(
      unverifiedOwner.assignments[0].settledContinuations?.[0].allowanceReservation.releases,
      undefined,
    );
    const ambiguous = structuredClone(run);
    ambiguous.assignments[0].previousContinuations!.push(
      structuredClone(ambiguous.assignments[0].previousContinuations![0]),
    );
    const unverifiedAttempt = await reconcileAllowances(ambiguous, stopped, AFTER);
    assertEquals(
      unverifiedAttempt.assignments[0].settledContinuations?.[0].allowanceReservation.releases,
      undefined,
    );
    assertEquals(activeAllowanceReservations([unverifiedAttempt]).minimums["agy-gemini"], 0.1);

    for (let i = 0; i < 3; i++) run = await reconcileAllowances(run, stopped, AFTER);
    const assignment = run.assignments[0];
    const releases = assignment.settledContinuations![0].allowanceReservation.releases;
    assertEquals(releases?.map((item) => [item.allowance, item.amount, item.roles, item.basis]), [
      ["agy-gemini", 0.1, ["worker"], "turn-ended"],
    ]);
    assertEquals(assignment.previousContinuations![0].allowanceReservation?.releases, releases);
    assertEquals(activeAllowanceReservations([run]).counts["agy-gemini"], 0);
    assertEquals(activeAllowanceReservations([run]).minimums.codex, 0.05);
  }
});

Deno.test("pickup racing a successor cannot spend or release its fresh reservation", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const options = fixture.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [1], codex: [1] }),
      allowanceMinimums: { "agy-gemini": 0.1, codex: 0.05 },
    });
    const run = await startRun(EPIC_SCOPE, options);
    const { assignments } = endOriginal(heldRun(reservation({ "agy-gemini": 0.15, codex: 0.12 })));
    await saveRecord({ ...run, assignments }, options);
    const pickup = reconcileWorkerAllowances(run.runId, {
      ...options,
      inspectAllowanceWorker: async () => {
        entered.resolve();
        await resume.promise;
        return { worker: "stopped", worktree: "unknown" };
      },
    });
    await Promise.race([entered.promise, pickup]);
    const successor = claimContinuation(run.runId, OTHER_KEY, options);
    resume.resolve();
    const [, { continuationId }] = await Promise.all([pickup, successor]);
    await reconcileWorkerAllowances(run.runId, {
      ...options,
      readExternalJobs: () => Promise.resolve([{ id: "live", continuationId, tool: "agy" }]),
    });
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const attempt = saved.record.assignments[0];
    assertEquals(attempt.handoffs[0].allowanceReservation?.releases?.length, 1);
    assertEquals(attempt.continuation?.allowanceReservation?.releases, undefined);
    const before = activeAllowanceReservations([saved.record]);
    assertEquals([before.minimums["agy-gemini"], before.minimums.codex], [0.1, 0.12]);
    const result = await recordContinuation(
      run.runId,
      OTHER_KEY,
      continuationId,
      {
        sessionRef: "conversation-1",
        reportedModel: NEON.model,
        turnStatus: "finished",
      },
      true,
      true,
      undefined,
      undefined,
      options,
    );
    assertEquals(
      result.assignments[0].continuation?.allowanceReservation?.releases?.map((r) => r.amount),
      [0.1],
    );
    const after = activeAllowanceReservations([result]);
    assertEquals([after.counts["agy-gemini"], after.minimums.codex], [0, 0.12]);
  }));
