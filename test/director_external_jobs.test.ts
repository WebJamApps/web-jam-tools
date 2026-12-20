import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { readExternalLocalJobs } from "../src/director/terminal_capacity.ts";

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
  const claudePrint = spawn(claude, ["-p", "fixture"]);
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
    assert(jobs.some((j) => j.id === `pid:${claudePrint.pid}` && j.tool === "claude-code"));
    assert(!jobs.some((j) => j.id === `pid:${interactive.pid}`));
  } finally {
    for (const child of [print, interactive, claudePrint]) await child.stdin.close();
    await Promise.all([print.status, interactive.status, claudePrint.status]);
    await Deno.remove(dir, { recursive: true });
  }
});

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
