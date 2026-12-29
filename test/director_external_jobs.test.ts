import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { readExternalLocalJobs } from "../src/director/terminal_capacity.ts";
import { countTerminalLiveJobs, type ExternalLocalJob } from "../src/director/terminal_capacity.ts";
import { claimAssignment, recordOutcome, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("production external snapshot finds print workers but not an interactive agy process", async () => {
  const dir = await Deno.makeTempDir();
  const agy = join(dir, "agy");
  const claude = join(dir, "claude");
  const script = "#!/bin/bash\nread -r line\n";
  await Deno.writeTextFile(agy, script, { mode: 0o755 });
  await Deno.writeTextFile(claude, script, { mode: 0o755 });
  const spawn = (path: string, args: string[]) =>
    new Deno.Command(path, {
      args,
      cwd: dir,
      stdin: "piped",
      stdout: "null",
      stderr: "null",
    }).spawn();
  const print = spawn(agy, ["--conversation", "fixture-session", "-p", "fixture"]);
  const interactive = spawn(agy, []);
  const claudePrint = spawn(claude, ["-p", "fixture", "--resume", "claude-session"]);
  try {
    let jobs = await readExternalLocalJobs(undefined);
    for (
      let attempt = 0;
      attempt < 20 && !jobs.some((j) => j.id === `pid:${print.pid}`);
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      jobs = await readExternalLocalJobs(undefined);
    }
    const found = jobs.find((j) => j.id === `pid:${print.pid}`);
    assert(found);
    assertEquals(found.tool, "agy");
    assertEquals(found.sessionRef, "fixture-session");
    assertEquals(found.worktree, dir);
    assert(
      jobs.some((j) =>
        j.id === `pid:${claudePrint.pid}` && j.tool === "claude-code" &&
        j.sessionRef === "claude-session"
      ),
    );
    assert(!jobs.some((j) => j.id === `pid:${interactive.pid}`));
  } finally {
    for (const child of [print, interactive, claudePrint]) await child.stdin.close();
    await Promise.all([print.status, interactive.status, claudePrint.status]);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("anonymous print snapshot matches only a unique compatible handoff", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const origin = { kind: "tty" as const, id: "tty:/dev/pts/81", tty: "/dev/pts/81" };
    const options = fx.options(SESSION_A, {
      readTerminalOrigin: () => Promise.resolve(origin),
      readExternalJobs: () => Promise.resolve([]),
    });
    const run = await startRun(EPIC_SCOPE, options);
    await claimAssignment(run.runId, {
      repository: EPIC_SCOPE.repository,
      number: 9001,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, options);
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const handoff = saved.record.assignments[0].handoffs[0];
    handoff.started = {
      sessionRef: "known-session",
      reportedModel: "gemini-4-neon-high",
      worktree: fx.root,
    };
    const external = {
      id: "pid:9999",
      tool: "agy" as const,
      worktree: fx.root,
      terminalOrigin: origin,
    };
    const count = (externalJobs: ExternalLocalJob[]) =>
      countTerminalLiveJobs({
        currentTerminal: origin,
        coordinatorSessionId: SESSION_A,
        runs: [saved.record],
        nativeListing: { "/root": "running" },
        externalJobs,
      });
    assertEquals((await count([external])).occupied, 1);
    assertEquals((await count([{ ...external, sessionRef: "other-session" }])).occupied, 2);
    assertEquals((await count([external, { ...external, id: "pid:10000" }])).occupied, 3);
    assertEquals(
      (await count([
        { ...external, sessionRef: "known-session" },
        { ...external, id: "pid:10000", sessionRef: "known-session" },
      ])).occupied,
      3,
    );
  }));

Deno.test("live external evidence retains a finished worker's shared allowance", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const origin = { kind: "tty" as const, id: "tty:/dev/pts/81", tty: "/dev/pts/81" };
    let jobs: ExternalLocalJob[] = [];
    const options = fx.options(SESSION_A, {
      readTerminalOrigin: () => Promise.resolve(origin),
      readExternalJobs: () => Promise.resolve(jobs),
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.15], codex: [0.9] }),
      allowanceMinimums: { "agy-gemini": 0.1, codex: 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, options);
    const request = {
      repository: EPIC_SCOPE.repository,
      number: 9001,
      skill: "work-issue" as const,
      worker: { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" },
    };
    const first = await claimAssignment(run.runId, request, options);
    await recordOutcome(run.runId, first.key, first.handoffId, {
      reportedModel: request.worker.model,
      sessionRef: "known-session",
      turnStatus: "finished",
    }, options);
    jobs = [{ id: "pid:9999", tool: "agy", sessionRef: "known-session", terminalOrigin: origin }];
    await assertRejects(
      () => claimAssignment(run.runId, { ...request, number: 9002 }, options),
      Error,
      "10% reserved for other work, 10% needed",
    );
    jobs = [];
    await claimAssignment(run.runId, { ...request, number: 9002 }, options);
  }));

Deno.test("production external snapshot associates a print worker with its real terminal", async () => {
  const dir = await Deno.makeTempDir();
  const agy = join(dir, "agy");
  const ttyFile = join(dir, "tty");
  await Deno.writeTextFile(agy, `#!/bin/bash\ntty > '${ttyFile}'\nread -r line\n`, { mode: 0o755 });
  const terminal = new Deno.Command("script", {
    args: ["-q", "-c", `'${agy}' -p fixture`, "/dev/null"],
    cwd: dir,
    stdin: "piped",
    stdout: "null",
    stderr: "null",
  }).spawn();
  let workerPid: number | undefined;
  try {
    let tty = "";
    for (let attempt = 0; attempt < 50 && !tty; attempt++) {
      try {
        tty = (await Deno.readTextFile(ttyFile)).trim();
      } catch { /* worker has not started */ }
      if (!tty) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(/^\/dev\/pts\/\d+$/.test(tty));
    const origin = { kind: "tty" as const, id: `tty:${tty}`, tty };
    const jobs = await readExternalLocalJobs(origin);
    const worker = jobs.find((job) => job.tool === "agy" && job.worktree === dir);
    assert(worker);
    workerPid = Number(worker.id.slice(4));
    assertEquals(worker.terminalOrigin, origin);
  } finally {
    if (workerPid) {
      try {
        Deno.kill(workerPid, "SIGTERM");
      } catch { /* already exited */ }
    }
    terminal.kill("SIGTERM");
    await terminal.status;
    await Deno.remove(dir, { recursive: true });
  }
});
