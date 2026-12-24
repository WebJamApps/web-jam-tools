/** A Linux test server loses its CLI parent after verification, before the locked reread. */
import { assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import type { DirectorBoundRepairTarget } from "../../scripts/resolve-fix-pr-target.ts";
import {
  DirectorRefusal,
  parseCallerStatus,
  verifyCodexWorker,
} from "../../src/director/identity.ts";
import { readDirectorInvocation } from "../../src/director/invocation.ts";
import { verifyPrRepairTarget } from "../../src/director/pr_handoff.ts";
import { recordNativeContinuationRead, resumeRun } from "../../src/director/run.ts";
import {
  type DirectorFixture,
  FIXTURE_ROSTER,
  SESSION_A,
  SESSION_B,
  snapshot,
} from "./director_fixture.ts";

type Operation =
  | { kind: "resume" }
  | { kind: "repair"; target: DirectorBoundRepairTarget }
  | { kind: "worker"; key: string; continuationId: string };

export async function installCallerPair(home: string) {
  const client = join(home, ".codex/packages/standalone/current/bin/codex");
  const server = join(home, ".codex/packages/app-server-daemon/current/bin/codex");
  for (const path of [client, server]) {
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.copyFile(Deno.execPath(), path);
    await Deno.chmod(path, 0o755);
  }
  return { client, server };
}

export async function assertCallerLoss(fx: DirectorFixture, runId: string, op: Operation) {
  const env = fx.env(op.kind === "worker" ? SESSION_B : SESSION_A);
  const { client, server } = await installCallerPair(env.HOME);
  const before = await snapshot(fx.stateDir);
  // The two copies of Deno have distinct file identities. Only the CLI exits when the
  // operation signals readiness. The server and command inherit the original output pipes.
  const clientScript = `const [server, ready, ...args] = Deno.args;
    const child = new Deno.Command(server, { args, stdin:"null", stdout:"inherit", stderr:"inherit" }).spawn();
    child.unref();
    for (let i = 0; i < 600; i++) {
      try { await Deno.stat(ready); Deno.exit(0); } catch { await new Promise(resolve => setTimeout(resolve, 25)); }
    }
    throw new Error("The command never reached its locked check");`;
  const serverScript = `const [deno, ...args] = Deno.args;
    const child = await new Deno.Command(deno, { args: ["run", "-A", ...args], stdout:"inherit", stderr:"inherit" }).output();
    Deno.exit(child.code);`;
  const ready = join(fx.root, "pair-ready");
  const result = await new Deno.Command("setsid", {
    args: [
      "-f",
      client,
      "eval",
      clientScript,
      server,
      ready,
      "eval",
      serverScript,
      Deno.execPath(),
      import.meta.filename!,
      ready,
      fx.stateDir,
      runId,
      JSON.stringify(op),
    ],
    clearEnv: true,
    env: {
      ...env,
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  // setsid forks, so require proof from the command itself, not just the launcher's exit code.
  assertEquals(
    new TextDecoder().decode(result.stdout).trim(),
    "refused",
    new TextDecoder().decode(result.stderr),
  );
  assertEquals(await snapshot(fx.stateDir), before);
}

async function loseClient(ready: string) {
  const path = `/proc/${Deno.ppid}/status`;
  const parent = async () => parseCallerStatus(await Deno.readTextFile(path)).parent;
  const original = await parent();
  await Deno.writeTextFile(ready, "ready");
  for (let i = 0; i < 200; i++) {
    if (await parent() !== original) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The CLI did not exit");
}

async function check(ready: string, stateDir: string, runId: string, op: Operation) {
  const options = { stateDir, readRoster: () => Promise.resolve(FIXTURE_ROSTER) };
  if (op.kind === "worker") {
    const worker = await verifyCodexWorker(options);
    await loseClient(ready);
    return await recordNativeContinuationRead(
      runId,
      op.key,
      op.continuationId,
      worker,
      () => Promise.reject(new Error("Worker reached the evidence callback")),
      options,
    );
  }
  if (op.kind === "repair") {
    const { target } = op;
    return await verifyPrRepairTarget(
      runId,
      target.director.assignment,
      target.director.handoffId,
      {
        director: options,
        resolveTarget: async () => {
          await loseClient(ready);
          return { ok: true, target };
        },
      },
    );
  }
  let first = true;
  return await resumeRun(runId, {
    ...options,
    readInvocation: async (identity, settings) => {
      const call = await readDirectorInvocation(identity, settings);
      if (first) await loseClient(ready);
      first = false;
      return call;
    },
  });
}

if (import.meta.main) {
  const [ready, stateDir, runId, raw] = Deno.args;
  const op: Operation = JSON.parse(raw);
  const refusal = await assertRejects(
    () => check(ready, stateDir, runId, op),
    DirectorRefusal,
    op.kind === "worker"
      ? "worker identity or active turn changed"
      : "coordinator identity changed",
  );
  assertEquals((refusal as DirectorRefusal).kind, "conflict");
  console.log("refused");
}
