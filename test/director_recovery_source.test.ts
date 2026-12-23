import { assertEquals } from "@std/assert";
import { localRecoverySource } from "../src/director/recovery_source.ts";
import { type Assignment, prestartRefusalReason } from "../src/director/record.ts";

Deno.test("restart inspection holds unknown workers and verifies saved PR checkouts", async () => {
  const assignment: Assignment = {
    key: "WebJamApps/example#12",
    repository: "WebJamApps/example",
    number: 12,
    skill: "work-issue",
    worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high", sessionRef: "worker" },
    status: "dispatched",
    worktree: "/tmp/fixture",
    handoffs: [{
      id: "handoff",
      intendedAt: "2026-12-19T00:00:00.000Z",
      outcome: {
        status: "dispatched",
        recordedAt: "2026-12-19T00:01:00.000Z",
        reason: "observed",
        turnStatus: "finished",
      },
    }],
  };
  const unknown = localRecoverySource({}, {
    author: () => Promise.reject(new Error("unreadable")),
  });
  assertEquals(await unknown(assignment), { worker: "unknown", worktree: "unknown" });
  assignment.worktreeDigest = "d".repeat(64);
  const ordinary = localRecoverySource({}, {
    author: () => Promise.resolve("agy — Gemini 4 Hydrogen"),
    idle: () => Promise.resolve(true),
    fingerprint: () => Promise.resolve("d".repeat(64)),
  });
  assertEquals(await ordinary(assignment), { worker: "stopped", worktree: "unchanged" });
  assignment.prAction = {
    head: "a".repeat(40),
    baseBranch: "dev",
    baseTip: "b".repeat(40),
    promptDigest: "c".repeat(64),
    worktree: assignment.worktree!,
    worktreeDigest: "d".repeat(64),
    action: "review",
    reviewer: "Astra",
  };
  const inspect = localRecoverySource({}, {
    author: () => Promise.resolve("agy — Gemini 4 Hydrogen"),
    idle: () => Promise.resolve(true),
    fingerprint: () => Promise.resolve("d".repeat(64)),
  });
  assertEquals(await inspect(assignment), { worker: "stopped", worktree: "unchanged" });
  const changed = localRecoverySource({}, {
    author: () => Promise.resolve("agy — Gemini 4 Hydrogen"),
    idle: () => Promise.resolve(false),
    fingerprint: () => Promise.resolve("e".repeat(64)),
  });
  assertEquals(await changed(assignment), { worker: "running", worktree: "changed" });
});

Deno.test("restart inspection verifies refused pre-start PR launches for agy and Claude Code and fails closed without refusal or after consumption", async () => {
  const makeRefused = (tool: "agy" | "claude-code"): Assignment => ({
    key: "pr:WebJamApps/example#19",
    repository: "WebJamApps/example",
    number: 19,
    targetKind: "pr",
    skill: "pr-review",
    worker: tool === "agy"
      ? { tool: "agy", model: "gemini-4-neon-high", effort: "high" }
      : { tool: "claude-code", model: "claude-sonnet-5-5", effort: "high", ultracode: false },
    status: "intended",
    worktree: "/tmp/fixture-pr",
    pullRequest: { number: 19 },
    prAction: {
      head: "a".repeat(40),
      baseBranch: "dev",
      baseTip: "b".repeat(40),
      promptDigest: "c".repeat(64),
      worktree: "/tmp/fixture-pr",
      worktreeDigest: "d".repeat(64),
      action: "review",
      reviewer: tool === "agy" ? "Neon" : "Sonnet",
    },
    handoffs: [{
      id: "11111111-1111-4111-8111-111111111111",
      intendedAt: "2026-12-20T00:00:00.000Z",
      launchRefusal: {
        recordedAt: "2026-12-20T00:00:05.000Z",
        tool,
        reason: "Reviewer tool was busy before launch",
        coordinatorGeneration: 1,
      },
    }],
  });

  for (const tool of ["agy", "claude-code"] as const) {
    const refused = makeRefused(tool);
    // Permitted: idle tool + unchanged checkout.
    assertEquals(
      await localRecoverySource({}, {
        idle: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve("d".repeat(64)),
      })(refused),
      { worker: "stopped", worktree: "unchanged" },
    );
    // Denied: conflicting process still running.
    assertEquals(
      await localRecoverySource({}, {
        idle: () => Promise.resolve(false),
        fingerprint: () => Promise.resolve("d".repeat(64)),
      })(refused),
      { worker: "running", worktree: "unchanged" },
    );
    // Denied: checkout changed.
    assertEquals(
      await localRecoverySource({}, {
        idle: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve("f".repeat(64)),
      })(refused),
      { worker: "stopped", worktree: "changed" },
    );
    // Indeterminate: process probe fails -> unknown.
    assertEquals(
      await localRecoverySource({}, {
        idle: () => Promise.reject(new Error("pgrep unavailable")),
        fingerprint: () => Promise.resolve("d".repeat(64)),
      })(refused),
      { worker: "unknown", worktree: "unchanged" },
    );
    // Fail closed: launch already consumed -> worker MUST stay unknown even if idle returns true.
    const consumed = structuredClone(refused);
    consumed.prAction!.launchConsumed = true;
    assertEquals(
      await localRecoverySource({}, {
        idle: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve("d".repeat(64)),
      })(consumed),
      { worker: "unknown", worktree: "unchanged" },
    );
    // Fail closed: no recorded launchRefusal -> worker MUST stay unknown even if idle returns true.
    const unrefused = structuredClone(refused);
    delete unrefused.handoffs[0].launchRefusal;
    assertEquals(
      await localRecoverySource({}, {
        idle: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve("d".repeat(64)),
      })(unrefused),
      { worker: "unknown", worktree: "unchanged" },
    );
  }

  const refused = makeRefused("agy");
  refused.handoffs[0].id = crypto.randomUUID();
  const legacy = structuredClone(refused);
  delete legacy.handoffs[0].launchRefusal;
  legacy.status = "failed";
  legacy.handoffs[0].outcome = {
    status: "failed",
    reason: "The worker never started",
    recordedAt: "2026-12-20T00:00:05.000Z",
    observedEffort: "unknown",
    observedUltracode: "unknown",
    exitCode: 1,
  };
  assertEquals(prestartRefusalReason(legacy), "The worker never started");
  legacy.handoffs[0].outcome.reason = "Unknown launch";
  assertEquals(prestartRefusalReason(legacy), undefined);
  legacy.handoffs[0].outcome.reason = "The worker never started";
  legacy.handoffs[0].outcome.reportedModel = "gemini-4-neon-high";
  assertEquals(prestartRefusalReason(legacy), undefined);
  delete legacy.handoffs[0].outcome.reportedModel;
  legacy.handoffs[0].started = { sessionRef: "worker", reportedModel: "gemini-4-neon-high" };
  assertEquals(prestartRefusalReason(legacy), undefined);
  const inspect = localRecoverySource({}, {
    fingerprint: () => Promise.resolve("d".repeat(64)),
  });
  const otherCheckout = await Deno.makeTempDir();
  await Deno.symlink("/bin/bash", `${otherCheckout}/agy`);
  const unrelated = new Deno.Command(`${otherCheckout}/agy`, {
    args: ["-c", "read -r line"],
    cwd: otherCheckout,
    stdin: "piped",
    stdout: "null",
    stderr: "null",
  }).spawn();
  const conflicting = new Deno.Command("bash", {
    args: [
      "-c",
      `exec -a "bash --director-pr-action ${refused.handoffs[0].id}" sleep 30`,
    ],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  try {
    let seenUnrelated = false;
    for (let i = 0; i < 100; i++) {
      const probe = await new Deno.Command("pgrep", {
        args: ["-x", "agy"],
        stdout: "piped",
        stderr: "null",
        stdin: "null",
      }).output();
      seenUnrelated = new TextDecoder().decode(probe.stdout).split(/\s+/).includes(
        String(unrelated.pid),
      );
      if (seenUnrelated) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assertEquals(seenUnrelated, true);
    // Wait until the simulated launcher has exec'd, without relying on a timing delay.
    for (let i = 0; i < 100; i++) {
      if ((await inspect(refused)).worker === "running") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assertEquals((await inspect(refused)).worker, "running");
    conflicting.kill();
    await conflicting.status;
    assertEquals((await inspect(refused)).worker, "stopped");
    const sameCheckout = localRecoverySource({
      readAgyProcesses: () =>
        Promise.resolve([{ pid: 42, cwd: refused.worktree, conversationId: "other-neon" }]),
    }, { fingerprint: () => Promise.resolve("d".repeat(64)) });
    assertEquals((await sameCheckout(refused)).worker, "running");
    const distinctCheckout = localRecoverySource({
      readAgyProcesses: () =>
        Promise.resolve([{ pid: 43, cwd: otherCheckout, conversationId: "other-neon" }]),
    }, { fingerprint: () => Promise.resolve("d".repeat(64)) });
    assertEquals((await distinctCheckout(refused)).worker, "stopped");
  } finally {
    try {
      conflicting.kill();
    } catch { /* already stopped */ }
    try {
      unrelated.kill();
    } catch { /* already stopped */ }
    await Promise.all([conflicting.status, unrelated.status]);
    await Deno.remove(otherCheckout, { recursive: true });
  }

  // Claude's pre-start check also binds activity to the saved handoff.
  const claude = makeRefused("claude-code");
  claude.handoffs[0].id = crypto.randomUUID();
  const claudeWorker = new Deno.Command("bash", {
    args: ["-c", `exec -a 'claude worker ${claude.handoffs[0].id}' /bin/bash -c 'read -r line'`],
    stdin: "piped",
    stdout: "null",
    stderr: "null",
  }).spawn();
  try {
    for (let i = 0; i < 100; i++) {
      if ((await inspect(claude)).worker === "running") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assertEquals((await inspect(claude)).worker, "running");
    claudeWorker.kill();
    await claudeWorker.status;
    assertEquals((await inspect(claude)).worker, "stopped");
    claude.handoffs[0].id = "bad handoff id";
    assertEquals((await inspect(claude)).worker, "unknown");
  } finally {
    try {
      claudeWorker.kill();
    } catch { /* already stopped */ }
    await claudeWorker.status;
  }
});

Deno.test("a published issue draft never substitutes for external worker delivery", async () => {
  for (const tool of ["agy", "claude-code"] as const) {
    const a: Assignment = {
      key: "WebJamApps/example#12",
      repository: "WebJamApps/example",
      number: 12,
      skill: "work-issue",
      status: "dispatched",
      worker: {
        tool,
        model: tool === "agy" ? "gemini-4-neon-high" : "claude-opus-5-5",
        sessionRef: "worker",
      },
      pullRequest: { number: 8, verifiedHead: "a".repeat(40) },
      handoffs: [{
        id: "handoff",
        intendedAt: "2026-12-19T00:00:00.000Z",
        outcome: {
          status: "dispatched",
          recordedAt: "2026-12-19T00:01:00.000Z",
          reason: "observed",
        },
      }],
    };
    let calls = 0;
    const read = localRecoverySource({}, {
      author: () => Promise.resolve(tool === "agy" ? "agy — Gemini 4 Neon" : "Claude Code — Opus"),
      idle: () => {
        calls++;
        return Promise.resolve(true);
      },
    });
    assertEquals((await read(a)).worker, "unknown");
    assertEquals(calls, 0);
    a.handoffs[0].outcome!.turnStatus = "blocked";
    assertEquals((await read(a)).worker, "stopped");
    assertEquals(calls, 1);
  }
});
