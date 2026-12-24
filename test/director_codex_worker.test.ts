/** Codex workers of a run that Claude Code coordinates, started and continued through the CLI. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { observeCodexHandoff, verifyStoppedWorker } from "../src/director/dispatch.ts";
import {
  resumeCodex,
  startCodexHandoff,
  startReturnedHandoff,
} from "../src/director/codex_worker.ts";
import { codexTurnStatus } from "../src/director/codex_turn.ts";
import { activeAssignment, type RunRecord } from "../src/director/record.ts";
import {
  claimAssignment,
  type DirectorOptions,
  recordAssignmentProgress,
  recordOutcome,
  startOrResumeRun,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { CodexCli } from "./support/codex_exec_fixture.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const REPO = "WebJamApps/web-jam-tools", KEY = `${REPO}#2355`;
const WORKER = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
const LIMITS = {
  readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "claude-code": [0.9, 0.9] }),
  allowanceMinimums: { codex: 0.1, "claude-code": 0.1 },
};

interface World {
  fx: DirectorFixture;
  cli: CodexCli;
  claude: ClaudeSession;
  runId: string;
  options: DirectorOptions;
  /** Reserve a worker and return the handoff that a Codex coordinator would give its agent tool. */
  prepare: () => Promise<{
    kind: string;
    key: string;
    handoffId: string;
    model: string;
    effort: string;
    prompt: string;
  }>;
  assignment: (options?: DirectorOptions) => Promise<RunRecord["assignments"][number]>;
}

const world = (test: (world: World) => Promise<void>) => () =>
  withDirectorFixture(async (fx) => {
    const cli = await CodexCli.install(fx), claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const options = claude.options({ ...LIMITS, env: cli.env(SESSION_A, claude.env()) });
    const { runId } = await startRun(EPIC_SCOPE, options);
    await test({
      fx,
      cli,
      claude,
      runId,
      options,
      prepare: async () => {
        const { key, handoffId } = await claimAssignment(runId, {
          repository: REPO,
          number: 2355,
          skill: "work-issue",
          worker: WORKER,
        }, options);
        const prompt = `Director handoff: ${handoffId}\n$work-issue web-jam-tools#2355\n\nGo.`;
        const { model, effort } = WORKER;
        return { kind: "native-handoff", key, handoffId, model, effort, prompt };
      },
      assignment: async (as = options) => {
        const saved = await readRun(runId, as);
        assert("record" in saved);
        return activeAssignment(saved.record, KEY)!;
      },
    });
  });

const outcome = ({ handoffs }: RunRecord["assignments"][number]) => {
  const { status, turnStatus } = handoffs.at(-1)!.outcome!;
  return [status, turnStatus];
};

Deno.test(
  "Claude Code runs a prepared Codex handoff, and records its session before its result",
  world(async ({ fx, cli, runId, options, prepare, assignment }) => {
    const prepared = await prepare();
    let during: unknown;
    const result = await startCodexHandoff(runId, prepared, fx.root, {
      director: options,
      launch: async (turn) => {
        const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
        return await runCodexExecTurn({
          ...turn,
          onStart: async (event) => {
            await turn.onStart!(event);
            during = (await assignment()).handoffs[0].started;
          },
        }, options.env);
      },
    });
    assert("outcome" in result);
    const { sessionRef } = result.outcome.evidence;
    assertEquals(during, { sessionRef, reportedModel: WORKER.model });
    const saved = await assignment();
    assertEquals([saved.status, saved.worker.sessionRef], ["dispatched", sessionRef]);
    assertEquals(outcome(saved), ["dispatched", "finished"]);
    assertEquals(await verifyStoppedWorker(saved, options), true);
    const [call, ...more] = await cli.calls();
    assertEquals([call.args.at(-1), more], [prepared.prompt, []]);
  }),
);

Deno.test("a Codex coordinator still gets the same handoff for its own agent tool", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, director);
    const prepared = { key: KEY, handoffId: "h", model: "m", prompt: "p", taskName: "t" };
    const launch = () => Promise.reject(new Error("must not launch"));
    assertEquals(
      await startCodexHandoff(runId, prepared, "/", { director, launch }),
      prepared,
    );
  }));

Deno.test(
  "a launch that hands work to Codex is run, and any other launch result is left alone",
  world(async ({ fx, cli, runId, options, prepare, assignment }) => {
    const { kind: _kind, ...other } = await prepare();
    for (const result of [undefined, other, { kind: "launched" }]) {
      assertEquals(
        await startReturnedHandoff(runId, result, fx.root, { director: options }),
        result,
      );
    }
    assertEquals(await cli.calls(), []);
    await startReturnedHandoff(runId, { kind: "native-handoff", ...other }, fx.root, {
      director: options,
    });
    assertEquals((await cli.calls()).length, 1);
    assertEquals(outcome(await assignment()), ["dispatched", "finished"]);
  }),
);

for (
  const [name, change, expected, turnStatus] of [
    ["a worker that never starts", undefined, "failed", "failed"],
    ["a usage limit", { end: "error" }, "dispatched", "failed"],
    ["another model", { model: "gpt-6.3-astra" }, "identity-mismatch", undefined],
    ["a turn that never ends", { end: "never" }, "dispatched", undefined],
    ["a second session", { alsoNames: SESSION_B }, "dispatched", undefined],
  ] as const
) {
  Deno.test(
    `${name} leaves its true state behind`,
    world(async ({ fx, cli, runId, options, prepare, assignment }) => {
      const prepared = await prepare();
      if (change) await cli.next(change);
      else await Deno.remove(`${cli.bin}/codex`);
      const env = change
        ? options.env
        : (name: string) => name === "PATH" ? cli.bin : options.env!(name);
      await startCodexHandoff(runId, prepared, fx.root, { director: { ...options, env } });
      const saved = await readRun(runId, options);
      assert("record" in saved);
      const [item] = saved.record.assignments;
      assertEquals([item.status, item.handoffs[0].outcome?.turnStatus], [expected, turnStatus]);
      if (change?.end !== "error") assertEquals(await verifyStoppedWorker(item, options), false);
      if (expected !== "failed") assertEquals((await assignment()).key, KEY);
    }),
  );
}

Deno.test(
  "an interrupted launch is recorded once from its own session only",
  world(async ({ fx, runId, options, prepare, assignment }) => {
    const prepared = await prepare(), { key, handoffId } = prepared;
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const run = (prompt: string) =>
      runCodexExecTurn({ ...prepared, cwd: fx.root, prompt }, options.env);
    const other = (await run("Quoting: " + prepared.prompt)).evidence.sessionRef!;
    let session = "";
    // The command ends after the worker's start was saved, so its result is lost.
    await startCodexHandoff(runId, prepared, fx.root, {
      director: options,
      launch: async (turn) => {
        const { evidence } = await runCodexExecTurn(turn, options.env);
        session = evidence.sessionRef!;
        return { evidence: { sessionRef: session, reportedModel: turn.model }, turn: "unknown" };
      },
    });
    assertEquals(outcome(await assignment()), ["dispatched", undefined]);
    await fx.session(SESSION_B);
    const observe = (id: string, handoff = handoffId) =>
      observeCodexHandoff(runId, key, handoff, id, options);
    for (const id of [other, SESSION_B, crypto.randomUUID()]) {
      await assertRejects(() => observe(id), Error, "Codex CLI handoff is not active");
    }
    await assertRejects(() => observe(session, crypto.randomUUID()), Error, "not active");
    assertEquals(outcome(await assignment()), ["dispatched", undefined]);
    await observe(session);
    assertEquals(outcome(await assignment()), ["dispatched", "finished"]);
    await assertRejects(() => observe(session), Error, "already has a terminal result");
  }),
);

Deno.test(
  "a lost launch is matched to the session that was given its instruction",
  world(async ({ fx, runId, options, prepare, assignment }) => {
    const prepared = await prepare(), { key, handoffId } = prepared;
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const run = async (prompt: string, model = WORKER.model) =>
      (await runCodexExecTurn({ ...prepared, cwd: fx.root, prompt, model }, options.env)).evidence
        .sessionRef!;
    // Nothing was saved about the start, so only the instruction shows whose session it is.
    for (
      const [id, reason] of [
        [await run("Quoting: " + prepared.prompt), "does not show"],
        [await run(prepared.prompt, "gpt-6-luna"), "model or effort changed"],
        [SESSION_C, ""],
      ]
    ) {
      await assertRejects(
        () => observeCodexHandoff(runId, key, handoffId, id, options),
        Error,
        reason,
      );
      assertEquals((await assignment()).status, "intended");
    }
    const session = await run(prepared.prompt);
    await observeCodexHandoff(runId, key, handoffId, session, options);
    const saved = await assignment();
    assertEquals([saved.worker.sessionRef, ...outcome(saved)], [session, "dispatched", "finished"]);
  }),
);

/** A finished CLI worker with a saved worktree, ready to continue. */
async function finished(at: World) {
  const { fx, runId, options, prepare } = at;
  const prepared = await prepare(), worktree = `${fx.root}/worktree`;
  await Deno.mkdir(worktree);
  await startCodexHandoff(runId, prepared, fx.root, { director: options });
  let digest = "a".repeat(64);
  await recordAssignmentProgress(runId, KEY, prepared.handoffId, {
    worktree,
    worktreeDigest: digest,
  }, options);
  return {
    worktree,
    change: (to: string) => digest = to.repeat(64),
    resume: (extra: Parameters<typeof resumeCodex>[3] = {}, prompt = "Continue") =>
      resumeCodex(runId, KEY, prompt, {
        director: options,
        capacity: () => Promise.resolve("available"),
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(digest),
        ...extra,
      }),
  };
}

Deno.test(
  "a finished Codex worker continues its own session in its saved worktree",
  world(async (at) => {
    const { cli, assignment } = at;
    const { worktree, resume, change } = await finished(at);
    const { sessionRef } = (await assignment()).worker;
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const result = await resume({
      launch: async (turn) => {
        const ended = await runCodexExecTurn(turn, at.options.env);
        change("b");
        return ended;
      },
    });
    assertEquals([result.turn, result.evidence.sessionRef], ["finished", sessionRef]);
    const { continuation, worktreeDigest } = await assignment();
    assertEquals(
      [continuation?.outcome?.status, continuation?.outcome?.turnStatus, worktreeDigest],
      ["observed", "finished", "b".repeat(64)],
    );
    const call = (await cli.calls()).at(-1)!;
    assertEquals(call.args.slice(0, 2), ["exec", "resume"]);
    assertEquals([call.args.slice(-2), call.cwd], [[sessionRef, "Continue"], worktree]);
    // The next turn meets a usage limit, which ends it without ending the worker.
    await cli.next({ end: "error" });
    assertEquals((await resume()).error, "usage_limit_exceeded");
    assertEquals((await assignment()).continuation?.outcome?.turnStatus, "failed");
  }),
);

Deno.test(
  "a Codex worker that cannot be continued safely gets no instruction",
  world(async (at) => {
    const { cli, assignment } = at;
    const { resume } = await finished(at);
    const { handoffs, worker } = await assignment();
    const calls = (await cli.calls()).length;
    for (
      const [extra, reason] of [
        [{ isIdle: () => Promise.resolve(false) }, "still running"],
        [{ capacity: () => Promise.resolve("exhausted" as const) }, "capacity"],
        [{ verifyWorktree: () => Promise.resolve(false) }, "worktree cannot be verified"],
        [{ fingerprint: () => Promise.resolve("c".repeat(64)) }, "changed before continuation"],
      ] as [Parameters<typeof resumeCodex>[3], string][]
    ) {
      await assertRejects(() => resume(extra), Error, reason);
      // The refused attempt is recorded as never started, so the next one is allowed.
      assertEquals((await assignment()).continuation?.outcome?.attempted ?? false, false);
    }
    await assertRejects(() => resume({}, " "), Error, "needs instructions");
    assertEquals((await cli.calls()).length, calls);
    // Another process still names the session or its handoff.
    const named = `/bin/sleep 20 # /codex exec -- ${worker.sessionRef} ${handoffs[0].id}`;
    const busy = new Deno.Command("/bin/bash", {
      args: ["-c", `exec -a "codex exec ${handoffs[0].id}" sleep 20`, named],
    }).spawn();
    try {
      await new Promise((done) => setTimeout(done, 200));
      assertEquals(await verifyStoppedWorker(await assignment(), at.options), false);
      await assertRejects(() => resume(), Error, "still running");
    } finally {
      busy.kill();
      await busy.status;
    }
    assertEquals((await cli.calls()).length, calls);
    assertEquals((await resume()).turn, "finished");
  }),
);

Deno.test(
  "a CLI worker outlives its coordinator, and either tool can continue it",
  world(async (at) => {
    const { fx, cli, runId, options, assignment } = at;
    const { resume } = await finished(at);
    await fx.session(SESSION_B);
    await new Promise((done) => setTimeout(done, 3));
    await fx.invocation(SESSION_B, "epic 2352");
    const second = fx.options(SESSION_B, {
      ...LIMITS,
      env: cli.env(SESSION_B),
      readNativeListing: () => Promise.resolve({ "/root": "running" }),
    });
    await startOrResumeRun(EPIC_SCOPE, second);
    const calls = (await cli.calls()).length;
    await assertRejects(() => resume(), Error, "does not own the active run");
    assertEquals((await cli.calls()).length, calls);
    assertEquals((await resume({ director: second })).turn, "finished");
    assertEquals((await assignment(second)).continuation?.outcome?.status, "observed");
    await assertRejects(() => startOrResumeRun(EPIC_SCOPE, options), Error, "not newer");
    assertEquals(runId.length > 0, true);
  }),
);

Deno.test(
  "Claude Code cannot continue or credit a native Codex child",
  world(async (at) => {
    const { fx, cli, runId, options, prepare, assignment } = at;
    const { key, handoffId } = await prepare();
    await fx.session(SESSION_B, {
      model: WORKER.model,
      meta: { source: { subagent: { thread_spawn: { parent_thread_id: SESSION_C } } } },
    });
    await assertRejects(
      () => observeCodexHandoff(runId, key, handoffId, SESSION_B, options),
      Error,
      "not a Codex worker that the CLI started",
    );
    assertEquals((await assignment()).status, "intended");
    await recordOutcome(runId, key, handoffId, {
      sessionRef: SESSION_B,
      reportedModel: WORKER.model,
      observedEffort: "high",
      turnStatus: "finished",
    }, options);
    await assertRejects(
      () => resumeCodex(runId, key, "Continue", { director: options }),
      Error,
      "started this native worker",
    );
    assertEquals(await cli.calls(), []);
    assertEquals(await verifyStoppedWorker(await assignment(), options), false);
  }),
);

Deno.test("a turn that an error completed is a failed turn", () => {
  const row = (payload: unknown) => JSON.stringify({ type: "event_msg", payload });
  const started = row({ type: "task_started", turn_id: "t" });
  const ended = (error?: unknown) => row({ type: "task_complete", turn_id: "t", error });
  assertEquals(codexTurnStatus(`${started}\n${ended()}`), "finished");
  assertEquals(codexTurnStatus(`${started}\n${ended(null)}`), "finished");
  assertEquals(
    codexTurnStatus(`${started}\n${ended({ codex_error_info: "usage_limit_exceeded" })}`),
    "failed",
  );
});
