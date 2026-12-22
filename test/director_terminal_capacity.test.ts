import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  activeAllowanceReservations,
  agyCheckoutIdle,
  agyWorkerIdle,
  allowanceFit,
  allowanceWait,
  countTerminalLiveJobs,
  type ExternalLocalJob,
  readAgyProcesses,
  readCoordinatorNativeListing,
  readReservedAllowances,
  resolveTerminalOrigin,
} from "../src/director/terminal_capacity.ts";
import {
  claimAssignment,
  claimContinuation,
  recordAgyWorkerStart,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import { observeContinuation, parseRunRecord, type RunRecord } from "../src/director/record.ts";
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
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

Deno.test("released amounts contribute nothing while every other commitment stays counted", async () => {
  for (const item of RESERVATION_CASES) {
    const runs = [item.run()];
    assertEquals(activeAllowanceReservations(runs), expectedTotals(item), item.name);
    const shared = { coordinatorSessionId: SESSION_A, runs, nativeListing: {}, externalJobs: [] };
    assertEquals(await readReservedAllowances(shared), expectedTotals(item), item.name);
  }
});

Deno.test("an estimate for Claude Code needs its windows even with nothing else reserved", () => {
  const reserved = activeAllowanceReservations([]);
  const fit = (
    allowance: "claude-code" | "codex",
    remaining: number[] | undefined,
    required?: number,
  ) => allowanceFit({ allowance, reserved, remaining, required });
  assertEquals(fit("claude-code", [], 0.1), "unknown");
  assertEquals(fit("claude-code", undefined, 0.1), "unknown");
  assertEquals(fit("claude-code", []), "fits");
  assertEquals(fit("claude-code", [0.5, 0.1], 0.1), "fits");
  assertEquals(fit("claude-code", [0.5, 0.09], 0.1), "short");
  // The other tools keep their rule: with nothing reserved, no reading does not stop the work.
  assertEquals(fit("codex", [], 0.1), "fits");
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
    await assertRejects(() => attempt(0.119, true), Error, "cannot fit");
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
    await assertRejects(() => attempt(original, 0.2, live), Error, "this needs 25%");
    await assertRejects(() => attempt(original, 0.249, live), Error, "this needs 25%");
    assertEquals(await attempt(original, 0.25, live), [[0.15, 0], [0.25, 0]]);
    // A process known only by its conversation started before this continuation did.
    const session = { ...job, sessionRef: "conversation-1" };
    await assertRejects(() => attempt(original, 0.249, session), Error, "this needs 25%");
    // The same holds for an earlier continuation, and one without an estimate cannot be sized.
    const named = { ...job, continuationId: "continuation-1" };
    const explicit = followed(reservation({ "agy-gemini": 0.05, codex: 0.05 }));
    await assertRejects(() => attempt(explicit, 0.149, named), Error, "this needs 15%");
    assertEquals(await attempt(explicit, 0.15, named), [[0.05, 0], [0.15, 0]]);
    const older = followed(undefined);
    await assertRejects(() => attempt(older, 0.9, named), Error, "own outstanding agy-gemini");
    assertEquals(await attempt(older, REQUEST), [[0, 0], [0.1, 0]]);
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

Deno.test("a refused launch names the allowance, its limiting window and every amount", () => {
  const reserved = activeAllowanceReservations([heldRun(reservation({ codex: 0.3 }), TERRA)]);
  const wait = (
    allowance: Parameters<typeof allowanceWait>[0]["allowance"],
    remaining: number[],
    required?: number,
  ) => allowanceWait({ allowance, reserved, remaining, required });
  assertEquals(wait("codex", [0.42, 0.9], 0.12), undefined);
  for (
    const [allowance, remaining, window] of [
      ["codex", [0.4199, 0.9], "primary window has 41.99%"],
      ["codex", [0.4199], "weekly window has 41.99%"],
      ["agy-gemini", [0.05, 0.9], "weekly window has 5%"],
      ["agy-gemini", [0.9, 0.05], "five-hour window has 5%"],
      ["claude-code", [0.05, 0.9], "five-hour window has 5%"],
      ["claude-code", [0.9, 0.05], "weekly window has 5%"],
      ["agy-claude-gpt", [0], "its window has 0%"],
    ] as const
  ) {
    const held = allowance === "codex" ? "30%" : "0%";
    const message = wait(allowance, [...remaining], 0.12)!;
    assertStringIncludes(message, `The ${allowance} allowance is short`);
    assertStringIncludes(message, window);
    assertStringIncludes(message, `${held} is reserved for other work and this needs 12%`);
  }
  assertStringIncludes(wait("codex", [0.9])!, "this work has no saved estimate");
  assertStringIncludes(wait("codex", [], 0.1)!, "current balance cannot be read");
  const unknown = activeAllowanceReservations([heldRun(undefined, TERRA)]);
  assertStringIncludes(
    allowanceWait({ allowance: "codex", reserved: unknown, remaining: [0.9], required: 0.1 })!,
    "other reserved work has no saved estimate",
  );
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
        await assertRejects(proceed, Error, "cannot fit", item.name);
        await assertRejects(() => claim(9102), Error, "cannot fit", item.name);
        spare = REQUEST;
        await proceed();
        // The accepted continuation now holds that amount against the next claim.
        await assertRejects(() => claim(9102), Error, "cannot fit", item.name);
        spare = 2 * REQUEST;
        await claim(9102);
      } else {
        spare = 0.5;
        await assertRejects(proceed, Error, "Cannot size", item.name);
        await assertRejects(() => claim(9102), Error, "Cannot size", item.name);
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
    await assertRejects(() => claim(9101), Error, "cannot fit");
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
