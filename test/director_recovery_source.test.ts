import { completedAgy } from "./support/completed_agy.ts";
import {
  ASTRA_MODEL,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { runPaths, saveRecord } from "../src/director/store.ts";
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

Deno.test("a completed publication survives hook rotation without recreating identity", () =>
  withDirectorFixture(async (fx) => {
    const { inspect, a, author, log, hook, env, options, path, steps, write, record, h } =
      await completedAgy(fx);
    const check = async (expected: string | undefined) =>
      assertEquals((await inspect(a)).publication?.author, expected);
    await check(author);
    assertEquals(await Deno.stat(log).catch(() => null), null);
    options.readAgyProcesses = () =>
      Promise.resolve([{ pid: 77, cwd: fx.root, conversationId: "other" }]);
    for (
      const [data, expected] of [
        ['{"conversationId":"other"}', author],
        ['{"event":"PreToolUse"}', author],
        [hook, author],
        [
          "{bad",
          undefined,
        ],
        [
          '{"conversationId":"worker-a","modelName":"different","transcriptPath":"other"}',
          undefined,
        ],
      ] as const
    ) {
      await Deno.writeTextFile(log, data);
      await check(expected);
      assertEquals(await Deno.readTextFile(log), data);
    }
    await Deno.writeTextFile(log, hook);
    env.AGY_HOOK_RECORD_PATH = fx.root;
    await check(undefined);
    env.AGY_HOOK_RECORD_PATH = "off";
    await check(undefined);
    env.AGY_HOOK_RECORD_PATH = log;
    options.readAgyProcesses = () => Promise.resolve([{ pid: 77, conversationId: "worker-a" }]);
    assertEquals((await inspect(a)).worker, "unknown");
    options.readAgyProcesses = () =>
      Promise.resolve([{ pid: 77, cwd: a.worktree, conversationId: "worker-a" }]);
    assertEquals((await inspect(a)).worker, "running");
    options.readAgyProcesses = () => Promise.resolve([]);
    const good = await Deno.readTextFile(path);
    for (
      const change of [
        good.slice(0, -1),
        good.replace("finished with result", "still running"),
        good.replace('"step_index":1', '"step_index":3'),
        good.replace(a.worker.model, "another-model"),
        good.replace("tools#23", "tools#24"),
        good +
        JSON.stringify({
          ...steps[4],
          created_at: h.intendedAt,
          source: "MODEL",
          step_index: 5,
          status: "DONE",
        }) + "\n",
        good +
        JSON.stringify({ ...steps[0], created_at: h.intendedAt, step_index: 5, status: "DONE" }) +
        "\n",
      ]
    ) {
      await Deno.writeTextFile(path, change);
      await check(undefined);
    }
    await Deno.rename(path, path + ".other");
    await check(undefined);
    await Deno.symlink(path + ".other", path);
    await check(undefined);
    await Deno.remove(path);
    await write();
    for (
      const mutate of [
        () => h.started!.worktree = fx.root,
        () => h.started!.sessionRef = "other",
        () => h.outcome!.reportedModel = "another-model",
        () => h.outcome!.observedEffort = "low",
        () => a.worktreeObservedTurn = "handoff:deadbeef",
        () => delete a.pullRequest!.verifiedHead,
        () => delete h.terminalOrigin,
        () => h.coordinatorGeneration = 999,
      ]
    ) {
      const original = structuredClone(a);
      mutate();
      await Deno.writeTextFile(runPaths(record.runId, options).state, JSON.stringify(record));
      await check(undefined);
      Object.assign(a, original);
      Object.assign(h, a.handoffs[0]);
      a.handoffs[0] = h;
    }
    await saveRecord(record, options);
    await check(author);
    await Deno.writeTextFile(a.worktree + "/unpublished", "local change");
    assertEquals((await inspect(a)).worktree, "changed");
    await check(undefined);
  }));

Deno.test("compaction accepts only a completed system checkpoint between tool calls", () =>
  withDirectorFixture(async (fx) => {
    const { a, inspect, author, steps, write } = await completedAgy(fx);
    const checkpoint = { type: "CHECKPOINT", source: "SYSTEM", status: "DONE" };
    const result = { type: "GENERIC", status: "DONE" };
    // Use a synchronous result so its position can change without altering a background task ID.
    steps.splice(2, 2, result, checkpoint);
    await write();
    assertEquals((await inspect(a)).publication?.author, author);
    for (const invalid of [{ source: "MODEL" }, { status: "RUNNING" }]) {
      steps[3] = { ...checkpoint, ...invalid };
      await write();
      assertEquals((await inspect(a)).worker, "unknown");
    }
    steps.splice(2, 2, checkpoint, result);
    await write();
    assertEquals((await inspect(a)).worker, "unknown");
  }));

Deno.test("a finished continuation survives coordinator transfer but an uncertain turn holds", () =>
  withDirectorFixture(async (fx) => {
    const { inspect, a, h, record, options, steps, write, author } = await completedAgy(fx);
    const at = h.outcome!.recordedAt;
    const second = new Date(Date.parse(at) + 1000).toISOString();
    record.previousCoordinators.push({ ...record.coordinator, endedAt: at });
    record.coordinator = {
      ...record.coordinator,
      sessionId: "successor",
      generation: 2,
      since: at,
    };
    a.continuation = {
      id: "beef",
      intendedAt: second,
      terminalOrigin: h.terminalOrigin,
      coordinatorGeneration: 2,
      priorPrompted: false,
      priorTurnStatus: "finished",
      askObstacle: false,
      outcome: {
        status: "observed",
        recordedAt: second,
        reason: "verified",
        attempted: true,
        turnStatus: "finished",
        observedEffort: "high",
      },
    };
    a.worktreeObservedTurn = "continuation:beef";
    steps.push({ ...steps[0], created_at: second, content: "Continue" }, {
      ...steps[4],
      created_at: second,
    });
    await write();
    await saveRecord(record, options);
    assertEquals((await inspect(a)).publication?.author, author);
    a.continuation.outcome!.status = "uncertain";
    await saveRecord(record, options);
    assertEquals((await inspect(a)).worker, "unknown");
  }));

Deno.test("completed evidence never substitutes for a live caller or an unpublished turn", () =>
  withDirectorFixture(async (fx) => {
    const { a, options } = await completedAgy(fx);
    let calls = 0;
    const inspect = localRecoverySource(options, {
      author: () => {
        calls++;
        throw new Error("No live identity");
      },
      idle: () => Promise.resolve(true),
    });
    for (
      const changed of [
        { ...a, status: "dispatched" as const },
        { ...a, status: "failed" as const, skill: "fix-pr" as const },
        { ...a, skill: "pr-review" as const },
        { ...a, status: "intended" as const },
      ]
    ) assertEquals((await inspect(changed)).worker, "unknown");
    assertEquals(calls, 4);
    await fx.session(SESSION_B);
    const claude = new ClaudeSession(fx, SESSION_C);
    await claude.start();
    const verify = localRecoverySource(options, { idle: () => Promise.resolve(true) });
    for (
      const worker of [
        { tool: "codex", model: ASTRA_MODEL, sessionRef: SESSION_B },
        { tool: "claude-code", model: claude.model, sessionRef: SESSION_C },
      ] as const
    ) {
      assertEquals(await verify({ ...a, worker }), { worker: "stopped", worktree: "unchanged" });
      const mismatch = { ...worker, model: "wrong-model" };
      assertEquals((await verify({ ...a, worker: mismatch })).worker, "unknown");
      assertEquals((await inspect({ ...a, worker })).worker, "unknown");
    }
    assertEquals(calls, 6);
    const busy = localRecoverySource(options, { checkoutIdle: () => Promise.resolve(false) });
    assertEquals((await busy(a)).worker, "running");
  }));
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

Deno.test("a stopped native repair must match the saved delivery rather than a later terminal turn", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_B);
    const assignment: Assignment = {
      key: "pr:WebJamApps/example#12",
      repository: "WebJamApps/example",
      number: 12,
      skill: "fix-pr",
      worker: { tool: "codex", model: ASTRA_MODEL, effort: "high", sessionRef: SESSION_B },
      status: "dispatched",
      handoffs: [{
        id: "original",
        intendedAt: "2026-12-19T00:00:00.000Z",
        outcome: {
          status: "dispatched",
          turnStatus: "finished",
          recordedAt: "2026-12-19T00:01:00.000Z",
          reason: "verified",
        },
      }],
      continuation: {
        id: "followup",
        intendedAt: "2026-12-19T00:02:00.000Z",
        priorTurnStatus: "finished",
        priorPrompted: false,
        askObstacle: false,
        native: {
          path: "/root/worker",
          coordinatorSessionId: SESSION_C,
          sessionId: SESSION_B,
          priorTurnId: "first",
          worktreeDigest: "a".repeat(64),
          promptDigest: "b".repeat(64),
          delivery: {
            turnId: "second",
            resultRef: "receipt",
            resultDigest: "c".repeat(64),
            observedGeneration: 1,
          },
        },
      },
    };
    const inspect = localRecoverySource(fixture.options(SESSION_C), {
      author: () => Promise.resolve("Codex"),
    });
    for (const turn_id of ["second", "later"]) {
      const events = [
        { type: "event_msg", payload: { type: "task_started", turn_id } },
        { type: "turn_context", payload: { model: ASTRA_MODEL, effort: "high", turn_id } },
        { type: "event_msg", payload: { type: "task_complete", turn_id } },
      ];
      await Deno.writeTextFile(
        fixture.sessionPath(SESSION_B),
        events.map((row) => JSON.stringify(row) + "\n").join(""),
        { append: true },
      );
      assertEquals(
        (await inspect(assignment)).worker,
        turn_id === "second" ? "stopped" : "unknown",
      );
    }
  }));
