import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  activeAllowanceReservations,
  agyCheckoutIdle,
  agyWorkerIdle,
  allowanceFitsWithReservations,
  countTerminalLiveJobs,
  evaluateAllowanceFit,
  readAgyProcesses,
  readCoordinatorNativeListing,
  resolveTerminalOrigin,
  verifyPendingReservation,
} from "../src/director/terminal_capacity.ts";
import {
  claimAssignment,
  recordOutcome,
  recordRoutingIntent,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import { parseRunRecord } from "../src/director/record.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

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
    // Director read the worker's own refs after the work ended. An earlier read of the queue says
    // nothing about them, one at the same time leaves both open, and a later one replaces them.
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
        ["12:20", "12:30", 0.15, 0.3],
      ] as const
    ) {
      const read = spanning(`2026-12-24T${from}:00.000Z`, `2026-12-24T${to}:00.000Z`);
      assertEquals(gemini(verified(old), undefined, [read]), seen, from);
      assertEquals(gemini(verified(head), undefined, [read]), own, from);
    }
    const early = other("closed", "2026-12-24T12:15:00.000Z");
    assertEquals(gemini(verified(old), undefined, [early]), 0.3);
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
