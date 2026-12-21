import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  agyCheckoutIdle,
  agyWorkerIdle,
  countTerminalLiveJobs,
  readAgyProcesses,
  readCoordinatorNativeListing,
  resolveTerminalOrigin,
} from "../src/director/terminal_capacity.ts";
import { claimAssignment, recordOutcome, startRun } from "../src/director/run.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import { readRun } from "../src/director/store.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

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
