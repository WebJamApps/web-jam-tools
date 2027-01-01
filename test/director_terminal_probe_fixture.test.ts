import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import {
  fixtureProcessExited,
  holdsFixtureWriterLock,
  recheckHeldPositive,
} from "./support/director_terminal_probe.ts";

const missingLock =
  "caller Codex app server does not hold the exclusive writer lock for this thread";

function runInterruptedFixture(record: string, tmpdir?: string): Promise<Deno.CommandOutput> {
  return new Deno.Command(Deno.execPath(), {
    args: [
      "test",
      "-A",
      "--filter",
      "shared Codex background server verifies live tmux panes on Linux",
      fromFileUrl(new URL("./director_terminal_capacity.test.ts", import.meta.url)),
    ],
    env: {
      WJT_TEST_FIXTURE_SHUTDOWN_RECORD: record,
      ...(tmpdir ? { TMPDIR: tmpdir } : {}),
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(120_000),
  }).output();
}

Deno.test("fixture positive recheck requires a held refusal and independently owned lock", async () => {
  for (
    const scenario of ["wrong reason", "competing lock", "lost lock", "second failure"] as const
  ) {
    let calls = 0, heldChecks = 0, lockChecks = 0;
    const reason = scenario === "wrong reason"
      ? "interactive client is not verified"
      : scenario === "competing lock"
      ? "another process holds a competing lock on the Codex thread writer lock"
      : missingLock;
    const result = await recheckHeldPositive(
      () => {
        calls++;
        return Promise.resolve({ failureReason: reason });
      },
      () => {
        heldChecks++;
        return Promise.resolve();
      },
      () => {
        lockChecks++;
        return Promise.resolve(scenario !== "lost lock");
      },
    );
    assertEquals(result.failureReason, reason);
    assertEquals(calls, scenario === "second failure" ? 2 : 1);
    assertEquals(heldChecks, scenario === "lost lock" || scenario === "second failure" ? 1 : 0);
    assertEquals(lockChecks, heldChecks);
  }
  let calls = 0, held = 0;
  const result = await recheckHeldPositive(
    () => Promise.resolve(++calls === 1 ? { failureReason: missingLock } : { origin: "verified" }),
    () => {
      held++;
      return Promise.resolve();
    },
    () => Promise.resolve(true),
  );
  assertEquals(result, { origin: "verified" });
  assertEquals(calls, 2);
  assertEquals(held, 1);
});

Deno.test("a changed shared pane gets one fresh probe only with blocked capacity and both locks", async () => {
  const changed = {
    failureReason: "interactive Codex client verification changed during check",
    capacityBlocked: true,
  };
  const verified = { origin: "verified" };
  const unblocked = { ...changed, capacityBlocked: false };
  for (
    const [first, locksHeld, second, expected, order] of [
      [unblocked, true, verified, unblocked, ["probe"]],
      [changed, false, verified, changed, ["probe", "capacity", "locks"]],
      [changed, true, changed, changed, ["probe", "capacity", "locks", "probe"]],
      [changed, true, verified, verified, ["probe", "capacity", "locks", "probe"]],
    ] as const
  ) {
    const events: string[] = [];
    const result = await recheckHeldPositive(
      () => {
        events.push("probe");
        return Promise.resolve(events.length === 1 ? first : second);
      },
      (refusal) => {
        assertEquals(refusal, changed);
        events.push("capacity");
        return Promise.resolve();
      },
      () => {
        events.push("locks");
        return Promise.resolve(locksHeld);
      },
    );
    assertEquals(events, [...order]);
    assertEquals(result, expected);
  }
});

Deno.test("fixture verifies the server's own live lock by exact file identity", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/lock`;
  const other = `${dir}/other`;
  const file = await Deno.open(path, { create: true, read: true, write: true });
  try {
    await Deno.writeTextFile(other, "");
    await file.lock(true);
    assertEquals(await holdsFixtureWriterLock(Deno.pid, path), true);
    assertEquals(await holdsFixtureWriterLock(Deno.pid, other), false);
    await file.unlock();
    assertEquals(await holdsFixtureWriterLock(Deno.pid, path), false);
  } finally {
    file.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("fixture interruption waits for the active probe and removes its server", async () => {
  const dir = await Deno.makeTempDir();
  const record = join(dir, "server.json");
  try {
    const result = await runInterruptedFixture(record);
    assertEquals(result.success, false);
    assertStringIncludes(
      new TextDecoder().decode(result.stdout),
      "Intentional fixture interruption",
    );
    const saved = JSON.parse(await Deno.readTextFile(record)) as {
      root: string;
      pid: number;
      stopMarkerExists: boolean;
      serverExited: boolean;
    };
    assert(Number.isSafeInteger(saved.pid) && saved.pid > 1);
    assertEquals(saved.stopMarkerExists, true);
    assertEquals(saved.serverExited, true);
    let rootExists = true;
    try {
      await Deno.stat(saved.root);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      rootExists = false;
    }
    assertEquals(rootExists, false);
    assertEquals(await fixtureProcessExited(saved.pid), true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("fixture preserves an existing shutdown record and still removes its files", async () => {
  const dir = await Deno.makeTempDir({ prefix: "r26-" });
  const record = join(dir, "server.json");
  const tmpdir = join(dir, "t");
  await Deno.mkdir(tmpdir);
  const sentinel = new Uint8Array([0, 17, 255, 42, 10]);
  await Deno.writeFile(record, sentinel, { createNew: true });
  try {
    const result = await runInterruptedFixture(record, tmpdir);
    assertEquals(result.success, false);
    assertStringIncludes(new TextDecoder().decode(result.stdout), "AlreadyExists");
    assertEquals(await Deno.readFile(record), sentinel);
    const leftovers = [];
    for await (const entry of Deno.readDir(tmpdir)) leftovers.push(entry.name);
    assertEquals(leftovers, []);
  } finally {
    // Preserve the fixture for investigation if a timeout or failed shutdown left files behind.
    const entries = [];
    for await (const entry of Deno.readDir(tmpdir)) entries.push(entry.name);
    if (entries.length === 0) await Deno.remove(dir, { recursive: true });
  }
});
