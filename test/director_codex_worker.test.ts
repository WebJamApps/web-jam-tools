/** Codex workers of a run that Claude Code coordinates, started and continued through the CLI. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { observeCodexHandoff, verifyStoppedWorker } from "../src/director/dispatch.ts";
import {
  observeCodexExecHandoff,
  resumeCodex,
  startCodexHandoff,
  startReturnedHandoff,
} from "../src/director/codex_worker.ts";
import { readCodexExecSession, turnDigest } from "../src/director/codex_exec.ts";
import { codexTurnStatus } from "../src/director/codex_turn.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import { observeExternalContinuation } from "../src/director/external_continue.ts";
import { resumeAndReconcile } from "../src/director/recovery.ts";
import {
  attestOperatorAvailability,
  attestOperatorLimit,
  challengeOperatorLimit,
} from "../src/director/operator_capacity.ts";
import { activeAssignment, type RunRecord } from "../src/director/record.ts";
import {
  claimAssignment,
  claimPullRequestAction,
  consumeCodexLaunch,
  type DirectorOptions,
  finishAssignment,
  finishVerifiedPrAssignment,
  recordAssignmentProgress,
  recordOutcome,
  recordQuestion,
  recordRoutingIntent,
  resumeRun,
  startOrResumeRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import { refreshDirectorDiscovery } from "../src/director/discovery_seam.ts";
import { challengePlan } from "../src/director/plan_assessment.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { publishRecord, readRun, saveRecord } from "../src/director/store.ts";
import {
  activeAllowanceReservations,
  type DirectorAllowance,
} from "../src/director/terminal_capacity.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { CodexCli } from "./support/codex_exec_fixture.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  locksHeld,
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

/** An independent reviewer on another allowance than the worker's. */
const NEON = { issueReviewer: "gemini-4-neon-high" };

interface World {
  fx: DirectorFixture;
  cli: CodexCli;
  claude: ClaudeSession;
  runId: string;
  options: DirectorOptions;
  /** Reserve a worker and return the handoff that a Codex coordinator would give its agent tool. */
  prepare: (request?: { issueReviewer?: string }, as?: DirectorOptions) => Promise<{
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
      prepare: async (request = {}, as = options) => {
        const { key, handoffId } = await claimAssignment(runId, {
          repository: REPO,
          number: 2355,
          skill: "work-issue",
          worker: WORKER,
          ...request,
        }, as);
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

/** The saved estimates of Codex and Gemini that a new claim would have to leave free. */
const held = async (runId: string, options: DirectorOptions) => {
  const saved = await readRun(runId, options);
  assert("record" in saved);
  const { minimums } = activeAllowanceReservations([saved.record]);
  return [minimums.codex, minimums["agy-gemini"]];
};

/** Limits with a Gemini balance, which a test can change between two steps. */
const withGemini = (options: DirectorOptions) => {
  const balances: Partial<Record<DirectorAllowance, number[]>> = {
    codex: [0.9],
    "agy-gemini": [0.9, 0.9],
  };
  const director: DirectorOptions = {
    ...options,
    readAllowanceBalances: () => Promise.resolve(balances),
    allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
  };
  return { balances, director };
};

const outcome = ({ handoffs }: RunRecord["assignments"][number]) => {
  const { status, turnStatus } = handoffs.at(-1)!.outcome!;
  return [status, turnStatus];
};

Deno.test(
  "Claude Code runs a prepared Codex handoff, and records its session before its result",
  world(async ({ fx, cli, runId, options, prepare, assignment }) => {
    const prepared = await prepare();
    let during: unknown, held: boolean[] = [];
    const result = await startCodexHandoff(runId, prepared, fx.root, {
      director: options,
      launch: async (turn) => {
        const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
        return await runCodexExecTurn({
          ...turn,
          // Nobody else can change the run between the last check and the start.
          authorize: (start) =>
            turn.authorize!(() => {
              held = locksHeld(runId, options);
              start();
            }),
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
    assertEquals(held, [true, true]);
    const saved = await assignment();
    assertEquals([saved.status, saved.worker.sessionRef], ["dispatched", sessionRef]);
    assertEquals(outcome(saved), ["dispatched", "finished"]);
    const { turns } = await readCodexExecSession(sessionRef!, options.env);
    assertEquals(await Promise.all(turns.map(turnDigest)), [saved.handoffs[0].verifiedTurn]);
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
    // The same turn ends in another way while the processes of its session are looked for.
    const { path, text } = await readCodexExecSession(session, options.env);
    const aborted = text.replaceAll('"task_complete"', '"turn_aborted"');
    assert(aborted !== text);
    await assertRejects(
      () =>
        observeCodexExecHandoff(runId, key, handoffId, session, options, async () => {
          await Deno.writeTextFile(path, aborted);
          return true;
        }),
      Error,
      "does not show this handoff's finished turn",
    );
    const unresolved = await assignment();
    assertEquals([outcome(unresolved), unresolved.handoffs[0].verifiedTurn], [
      ["dispatched", undefined],
      undefined,
    ]);
    await Deno.writeTextFile(path, text);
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
    const run = async (prompt: string, model = WORKER.model, cwd = fx.root) =>
      (await runCodexExecTurn({ ...prepared, cwd, prompt, model }, options.env)).evidence
        .sessionRef!;
    const session = await run(prepared.prompt);
    const observe = (id: string) => observeCodexHandoff(runId, key, handoffId, id, options);
    // A record from before launches were saved cannot prove which instruction was sent.
    await assertRejects(() => observe(session), Error, "does not show");
    await consumeCodexLaunch(runId, key, handoffId, prepared, {
      promptDigest: await invocationDigest(prepared.prompt),
      cwd: await Deno.realPath(fx.root),
    }, options);
    const elsewhere = await Deno.makeTempDir({ dir: fx.root });
    // Nothing was saved about the start, so only the instruction shows whose session it is.
    for (
      const [id, reason] of [
        [await run("Quoting: " + prepared.prompt), "does not show"],
        [await run(prepared.prompt.replace("#2355", "#9999")), "does not show"],
        [await run(prepared.prompt, WORKER.model, elsewhere), "does not show"],
        [await run(prepared.prompt, "gpt-6-luna"), "model or effort changed"],
        [SESSION_C, ""],
      ]
    ) {
      await assertRejects(() => observe(id), Error, reason);
      assertEquals((await assignment()).status, "intended");
    }
    await observe(session);
    const saved = await assignment();
    assertEquals([saved.worker.sessionRef, ...outcome(saved)], [session, "dispatched", "finished"]);
  }),
);

Deno.test(
  "a prepared Codex launch runs once, and only for the coordinator that still owns it",
  world(async ({ fx, cli, runId, options, prepare, assignment }) => {
    let prepared = await prepare();
    const start = (extra: Partial<typeof prepared> = {}, cwd = fx.root) =>
      startCodexHandoff(runId, { ...prepared, ...extra }, cwd, { director: options });
    for (
      const extra of [{ model: "gpt-6-luna" }, { effort: "low" }, { handoffId: SESSION_C }]
    ) await assertRejects(() => start(extra), Error, "stale or consumed");
    assertEquals((await assignment()).status, "intended");
    // A folder that cannot be read ends this preparation, and its work can be prepared again.
    await assertRejects(() => start({}, `${fx.root}/missing`), Error, "folder cannot be read");
    assertEquals(await cli.calls(), []);
    assertEquals(await held(runId, options), [0, 0]);
    prepared = await prepare();
    await start();
    await assertRejects(() => start(), Error, "stale or consumed");
    assertEquals((await cli.calls()).length, 1);
    assertEquals(outcome(await assignment()), ["dispatched", "finished"]);
  }),
);

Deno.test(
  "a Codex launch whose own reservation is gone starts nothing and is prepared again",
  world(async ({ fx, cli, runId, options, prepare, assignment }) => {
    type Reserved = {
      allowanceReservation?: {
        releasedAt?: string;
        allowances: string[];
        minimums?: Record<string, number>;
      };
    };
    const breaks: ((handoff: Reserved) => void)[] = [
      (handoff) => delete handoff.allowanceReservation,
      (handoff) => handoff.allowanceReservation!.releasedAt = new Date().toISOString(),
      (handoff) => handoff.allowanceReservation!.allowances = ["claude-code"],
      (handoff) => handoff.allowanceReservation!.minimums = { codex: 0.01 },
    ];
    for (const change of breaks) {
      const prepared = await prepare();
      const saved = await readRun(runId, options);
      assert("record" in saved);
      change(activeAssignment(saved.record, KEY)!.handoffs[0] as Reserved);
      await saveRecord(saved.record, options);
      await assertRejects(
        () => startCodexHandoff(runId, prepared, fx.root, { director: options }),
        Error,
        "no longer holds its allowance",
      );
    }
    assertEquals(await cli.calls(), []);
    await startCodexHandoff(runId, await prepare(), fx.root, { director: options });
    assertEquals(outcome(await assignment()), ["dispatched", "finished"]);
  }),
);

Deno.test(
  "a claimed continuation whose reservation was released or changed is not sent",
  world(async (at) => {
    const { cli, runId, options } = at, { resume } = await finished(at);
    const digest = (await at.assignment()).worktreeDigest!;
    type Claim = NonNullable<ReturnType<typeof activeAssignment>>["continuation"];
    const breaks: ((claim: NonNullable<Claim>) => void)[] = [
      (claim) => claim.allowanceReservation!.releasedAt = new Date().toISOString(),
      (claim) => claim.allowanceReservation!.minimums = { codex: 0.01 },
      (claim) => delete claim.allowanceReservation,
    ];
    for (const [index, change] of breaks.entries()) {
      let prints = 0;
      // The claim is saved by then, and nothing holds the locks.
      const fingerprint = async () => {
        if (++prints === 1) {
          const saved = await readRun(runId, options);
          assert("record" in saved);
          change(activeAssignment(saved.record, KEY)!.continuation!);
          await saveRecord(saved.record, options);
        }
        return digest;
      };
      await assertRejects(
        () => resume({ fingerprint }),
        Error,
        index === 0 ? "external continuation changed" : "no longer holds its allowance",
      );
      assertEquals((await at.assignment()).continuation?.outcome?.attempted, false);
    }
    assertEquals((await cli.calls()).length, 1);
    assertEquals((await resume()).turn, "finished");
  }),
);

Deno.test(
  "a turn that replaces the launched one while its process is looked for proves nothing",
  world(async ({ fx, runId, options, prepare, assignment }) => {
    for (const part of ["id", "prompt"] as const) {
      const prepared = await prepare();
      let session = "";
      await startCodexHandoff(runId, prepared, fx.root, {
        director: options,
        isIdle: async (id) => {
          session = id!;
          const { path, text, turns: [turn] } = await readCodexExecSession(session, options.env);
          const quoted = (value: string) => JSON.stringify(value).slice(1, -1);
          await Deno.writeTextFile(
            path,
            part === "id"
              ? text.replaceAll(turn.id, crypto.randomUUID())
              : text.replaceAll(quoted(prepared.prompt), "Something else"),
          );
          return true;
        },
      });
      const saved = await assignment();
      assertEquals([outcome(saved), saved.handoffs[0].verifiedTurn], [
        ["dispatched", undefined],
        undefined,
      ]);
      const run = await readRun(runId, options);
      assert("record" in run);
      await saveRecord({ ...run.record, assignments: [] }, options);
    }
  }),
);

Deno.test(
  "a verified turn whose instruction or folder changed under the same ID is not continued",
  world(async (at) => {
    const { cli } = at, { resume } = await finished(at);
    const { sessionRef } = (await at.assignment()).worker;
    const { path, text, turns: [turn] } = await readCodexExecSession(sessionRef!, at.options.env);
    const quoted = (value: string) => JSON.stringify(value).slice(1, -1);
    for (
      const changed of [
        text.replaceAll(quoted(turn.prompt!), "Something else"),
        text.replaceAll(quoted(turn.cwd!), "/tmp"),
      ]
    ) {
      assert(changed !== text);
      await Deno.writeTextFile(path, changed);
      const { turns } = await readCodexExecSession(sessionRef!, at.options.env);
      assertEquals(turns.map(({ id }) => id), [turn.id]);
      await assertRejects(() => resume(), Error, "a turn that Director did not verify");
    }
    assertEquals((await cli.calls()).length, 1);
    await Deno.writeTextFile(path, text);
    assertEquals((await resume()).turn, "finished");
  }),
);

for (const part of ["id", "model", "prompt"] as const) {
  Deno.test(
    `a continued turn that changes once its command ended proves nothing (${part})`,
    world(async (at) => {
      const { resume } = await finished(at),
        { runCodexExecTurn } = await import(
          "../src/director/codex_exec.ts"
        );
      const before = (await at.assignment()).handoffs[0].verifiedTurn;
      const result = await resume({
        launch: async (given) => {
          const ended = await runCodexExecTurn(given, at.options.env);
          const { path, text, turns } = await readCodexExecSession(
            given.sessionRef!,
            at.options.env,
          );
          const last = turns.at(-1)!, start = text.indexOf(last.id);
          const from = text.lastIndexOf("\n", start) + 1,
            [old, next] = {
              id: [last.id, crypto.randomUUID()],
              model: [WORKER.model, "gpt-6.3-astra"],
              prompt: [JSON.stringify(last.prompt).slice(1, -1), "Something else"],
            }[part];
          const rest = text.slice(from).replaceAll(old, next);
          assert(rest !== text.slice(from));
          await Deno.writeTextFile(path, text.slice(0, from) + rest);
          return ended;
        },
      });
      assertEquals(result.turn, "unknown");
      const saved = await at.assignment();
      assertEquals(saved.handoffs[0].verifiedTurn, before);
      assertEquals(saved.continuation?.outcome?.status, "uncertain");
    }),
  );
}

Deno.test(
  "an allowance that was claimed for other work, another attempt or another reviewer starts nothing",
  world(async (at) => {
    const { fx, cli, runId, prepare } = at, { director } = withGemini(at.options);
    type Saved = NonNullable<ReturnType<typeof activeAssignment>>;
    const other = await claimAssignment(runId, {
      repository: REPO,
      number: 2358,
      skill: "work-issue",
      worker: WORKER,
      ...NEON,
    }, { ...director, allowanceMinimums: { codex: 0.01, "agy-gemini": 0.01 } });
    const start = (prepared: Awaited<ReturnType<typeof prepare>>) =>
      startCodexHandoff(runId, prepared, fx.root, { director });
    const changes: ((item: Saved, small: Saved) => void)[] = [
      // The whole reservation of smaller work, alone and with what that work saved about it.
      ({ handoffs: [own] }, { handoffs: [small] }) =>
        own.allowanceReservation = small.allowanceReservation,
      ({ handoffs: [own] }, { handoffs: [small] }) => {
        own.allowanceReservation = small.allowanceReservation;
        own.allowanceClaim = small.allowanceClaim;
      },
      // This reviewer draws on Codex alone, which the claim for both providers also covers.
      (item) => item.issueReviewer = "gpt-6.3-astra",
      (item) => delete item.handoffs[0].allowanceClaim,
    ];
    for (const change of changes) {
      const prepared = await prepare(NEON, director), saved = await readRun(runId, director);
      assert("record" in saved);
      change(activeAssignment(saved.record, KEY)!, activeAssignment(saved.record, other.key)!);
      await saveRecord(saved.record, director);
      await assertRejects(() => start(prepared), Error, "no longer holds its allowance");
    }
    // A route may not adopt a reservation that nobody claimed for this work, either.
    const { handoffId } = await prepare(NEON, director), saved = await readRun(runId, director);
    assert("record" in saved);
    const whole = structuredClone(saved.record);
    delete activeAssignment(saved.record, KEY)!.handoffs[0].allowanceClaim;
    await saveRecord(saved.record, director);
    const at_ = new Date().toISOString();
    const intent = {
      id: "route",
      assignment: KEY,
      handoffId,
      originalLabel: "Opus" as const,
      workerLabel: "Terra" as const,
      reviewer: "Astra",
      metadataDigest: "a".repeat(64),
      capacitySourceRef: "report",
      capacityObservedAt: at_,
      capacityValidUntil: new Date(Date.now() + 60_000).toISOString(),
      status: "intended" as const,
      recordedAt: at_,
    };
    await assertRejects(
      () => recordRoutingIntent(runId, intent, director),
      Error,
      "no longer holds its allowance",
    );
    whole.assignments = whole.assignments.filter(({ key }) => key === other.key);
    await saveRecord(whole, director);
    assertEquals(await cli.calls(), []);
    await start(await prepare(NEON, director));
    assertEquals(outcome(await at.assignment()), ["dispatched", "finished"]);
  }),
);

Deno.test(
  "a record that names no verified turn continues only the instruction that it launched",
  world(async (at) => {
    const { cli, runId, options } = at, { resume } = await finished(at);
    const saved = await readRun(runId, options);
    assert("record" in saved);
    const [handoff] = activeAssignment(saved.record, KEY)!.handoffs, { cliLaunch } = handoff;
    delete handoff.verifiedTurn;
    handoff.cliLaunch = { ...cliLaunch!, promptDigest: "9".repeat(64) };
    await saveRecord(saved.record, options);
    await assertRejects(() => resume(), Error, "a turn that Director did not verify");
    assertEquals((await cli.calls()).length, 1);
    handoff.cliLaunch = cliLaunch;
    await saveRecord(saved.record, options);
    assertEquals((await resume()).turn, "finished");
  }),
);

Deno.test(
  "a finished worker that runs again while the balances are read counts against the allowance",
  world(async (at) => {
    const { fx, cli, runId, prepare } = at, { director: limits } = withGemini(at.options);
    const jobs: { id: string; tool: "codex"; sessionRef: string }[] = [];
    let reading = () => {};
    const director: DirectorOptions = {
      ...limits,
      allowanceMinimums: { "agy-gemini": 0.1 },
      readExternalJobs: () => Promise.resolve([...jobs]),
      readAllowanceBalances: () => {
        reading();
        return limits.readAllowanceBalances!();
      },
    };
    await finished(at, {
      options: { ...director, allowanceMinimums: limits.allowanceMinimums },
      request: NEON,
    });
    const { worker } = await at.assignment();
    // Model an unsized worker share in both the reservation and its release evidence.
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const held = activeAssignment(saved.record, KEY)!.handoffs[0].allowanceReservation!;
    held.minimums = { "agy-gemini": 0.1 };
    const released = held.releases?.find((item) => item.allowance === "codex");
    assert(released);
    delete released.amount;
    await saveRecord(saved.record, director);
    const next = { ...director, allowanceMinimums: limits.allowanceMinimums };
    const prepared = await prepare({ number: 2358, ...NEON } as typeof NEON, next);
    const appear = (...ids: string[]) => () => {
      const sessionRef = worker.sessionRef!;
      jobs.splice(0, Infinity, ...ids.map((id) => ({ id, tool: "codex" as const, sessionRef })));
    };
    reading = appear("pid:1");
    const start = (handoff: typeof prepared) =>
      startCodexHandoff(runId, handoff, fx.root, { director: next });
    await assertRejects(() => start(prepared), Error, "codex reservations");
    assertEquals([jobs.length, (await cli.calls()).length], [1, 1]);
    // Two processes that name it leave open which one it is, and still one of them spends.
    [reading, jobs.length] = [() => {}, 0];
    const again = await prepare({ number: 2358, ...NEON } as typeof NEON, next);
    reading = appear("pid:1", "pid:2");
    await assertRejects(() => start(again), Error, "codex reservations");
    assertEquals([jobs.length, (await cli.calls()).length], [2, 1]);
    // The coordinator is shown the same count that its assessed plan will be judged by.
    const { runId: seen } = await readRun(runId, next);
    const { activeReservations } = await challengePlan(seen, discoverFixture, next, {
      inspect: () => Promise.resolve("clean" as const),
      nativeWorkers: () => Promise.resolve([]),
      capacities: () => {
        const unknown = { status: "unknown" as const, remaining: [] };
        return Promise.resolve({
          codex: unknown,
          "claude-code": unknown,
          "agy-gemini": unknown,
          "agy-claude-gpt": unknown,
        });
      },
    });
    assertEquals(activeReservations.codex, 1);
  }),
);

/** Plan a single place for a run, which one other local worker can take. */
const onePlace = async (runId: string, options: DirectorOptions) => {
  const saved = await readRun(runId, options);
  assert("record" in saved);
  saved.record.planJudgments = { places: 1 };
  await saveRecord(saved.record, options);
};

Deno.test(
  "a local worker that takes the only place during the last checks stops a start and a continuation",
  world(async (at) => {
    const { fx, cli, runId, prepare } = at, jobs: { id: string; tool: "codex" }[] = [];
    let reading = () => {};
    const director: DirectorOptions = {
      ...at.options,
      readExternalJobs: () => Promise.resolve([...jobs]),
      readAllowanceBalances: () => {
        reading();
        return at.options.readAllowanceBalances!();
      },
    };
    const appear = () => jobs.push({ id: "pid:1", tool: "codex" });
    await onePlace(runId, director);
    const prepared = await prepare({}, director);
    reading = appear;
    await assertRejects(
      () => startCodexHandoff(runId, prepared, fx.root, { director }),
      Error,
      "No workstream place is available",
    );
    assertEquals(await cli.calls(), []);
    reading = () => {};
    jobs.length = 0;
    const { resume } = await finished(at, { options: director });
    let probes = 0;
    const isIdle = () => {
      if (++probes === 2) appear();
      return Promise.resolve(true);
    };
    await assertRejects(() => resume({ isIdle }), Error, "No workstream place is available");
    assertEquals([probes, (await cli.calls()).length], [2, 1]);
    jobs.length = 0;
    assertEquals((await resume()).turn, "finished");
  }),
);

Deno.test(
  "a new request while a continuation is prepared ends that continuation, and the next can be claimed",
  world(async (at) => {
    const { cli, claude, runId } = at;
    let reads = 0, prints = 0, onRead = 0, onPrint = 0;
    const director: DirectorOptions = {
      ...at.options,
      readAllowanceBalances: async () => {
        if (++reads === onRead) await claude.start(`resume ${runId}`);
        return await at.options.readAllowanceBalances!();
      },
    };
    const { resume } = await finished(at, { options: director });
    const digest = (await at.assignment()).worktreeDigest!;
    const fingerprint = async () => {
      if (++prints === onPrint) await claude.start(`resume ${runId}`);
      return digest;
    };
    // During the first check of the balances after the claim, and before that check takes its locks.
    for (const [read, print] of [[2, 0], [0, 1]]) {
      [reads, prints, onRead, onPrint] = [0, 0, read, print];
      await assertRejects(() => resume({ fingerprint }), Error);
      const { outcome: end, allowanceReservation } = (await at.assignment()).continuation!;
      assertEquals([end?.status, end?.attempted], ["observed", false]);
      // The worker never started. Its shared Codex allowance still covers one review.
      assert(allowanceReservation);
      assertEquals(allowanceReservation.releasedAt, undefined);
      assertEquals(await held(runId, director), [0.1, 0]);
      await resumeRun(runId, director);
      const saved = await readRun(runId, director);
      assert("record" in saved);
      delete saved.record.recoveryPending;
      delete saved.record.recoveryHolds;
      await saveRecord(saved.record, director);
    }
    [onRead, onPrint] = [0, 0];
    assertEquals((await resume()).turn, "finished");
    assertEquals((await cli.calls()).length, 2);
  }),
);

Deno.test(
  "a prepared Codex launch is refused after another coordinator took the run over",
  world(async ({ fx, cli, runId, options, prepare }) => {
    const prepared = await prepare();
    await fx.session(SESSION_B);
    await new Promise((done) => setTimeout(done, 3));
    await fx.invocation(SESSION_B, "epic 2352");
    await startOrResumeRun(
      EPIC_SCOPE,
      fx.options(SESSION_B, {
        ...LIMITS,
        env: cli.env(SESSION_B),
        readNativeListing: () => Promise.resolve({ "/root": "running" }),
      }),
    );
    await assertRejects(
      () => startCodexHandoff(runId, prepared, fx.root, { director: options }),
      Error,
      "does not own the active run",
    );
    assertEquals(await cli.calls(), []);
  }),
);

Deno.test(
  "a worker on another instruction gets no start, and a busy one gets no finish",
  world(async ({ fx, cli, runId, options, prepare, assignment }) => {
    const prepared = await prepare();
    await cli.next({ prompt: "Wrong assignment" });
    await startCodexHandoff(runId, prepared, fx.root, { director: options });
    const saved = await assignment();
    assertEquals([saved.status, saved.worker.sessionRef], ["uncertain", undefined]);
    assertEquals(saved.handoffs[0].started, undefined);
    // Its session is still named, for whoever has to find out what ran.
    assertEquals(typeof saved.handoffs[0].outcome?.sessionRef, "string");
  }),
);

Deno.test(
  "a start whose session another process still names is not credited as finished",
  world(async ({ fx, runId, options, prepare, assignment }) => {
    await startCodexHandoff(runId, await prepare(), fx.root, {
      director: options,
      isIdle: () => Promise.resolve(false),
    });
    assertEquals(outcome(await assignment()), ["dispatched", undefined]);
  }),
);

for (
  const [name, balance, reason] of [
    ["can no longer be read", [], "Missing current agy-gemini capacity evidence"],
    ["no longer fits", [0.05, 0.9], "Insufficient agy-gemini capacity"],
  ] as const
) {
  Deno.test(
    `a launch whose reviewer's balance ${name} never starts, and frees its claim for one retry`,
    world(async ({ fx, cli, runId, options, prepare, assignment }) => {
      const { balances, director } = withGemini(options);
      const prepared = await prepare(NEON, director);
      assertEquals(await held(runId, director), [0.1, 0.1]);
      const start = (handoff = prepared) =>
        startCodexHandoff(runId, handoff, fx.root, { director });
      balances["agy-gemini"] = [...balance];
      await assertRejects(() => start(), Error, reason);
      const saved = await readRun(runId, director);
      assert("record" in saved);
      const [refused] = saved.record.assignments;
      assertEquals([refused.status, refused.endedReason], ["failed", "The worker never started"]);
      assertEquals(await held(runId, director), [0, 0]);
      balances["agy-gemini"] = [0.9, 0.9];
      // The refused handoff is spent. A fresh one starts once.
      await assertRejects(() => start(), Error, "stale or consumed");
      assertEquals(await cli.calls(), []);
      const retry = await prepare(NEON, director);
      await start(retry);
      // A launch that was used keeps its state, whatever the balance is now.
      balances["agy-gemini"] = [...balance];
      await assertRejects(() => start(retry), Error, "stale or consumed");
      assertEquals(outcome(await assignment()), ["dispatched", "finished"]);
      assertEquals((await cli.calls()).length, 1);
    }),
  );
}

Deno.test(
  "a finished worker keeps its reviewer's share until the review takes it over",
  world(async ({ fx, runId, options, prepare }) => {
    const { balances, director } = withGemini(options);
    const prepared = await prepare(NEON, director);
    await startCodexHandoff(runId, prepared, fx.root, { director });
    assertEquals(await held(runId, director), [0, 0.1]);
    const compete = () =>
      claimAssignment(runId, {
        repository: REPO,
        number: 2356,
        skill: "work-issue",
        worker: WORKER,
        ...NEON,
      }, director);
    balances["agy-gemini"] = [0.15, 0.9];
    await assertRejects(compete, Error, "10% reserved for other work");
    await recordAssignmentProgress(runId, KEY, prepared.handoffId, {
      pullRequest: { number: 71 },
    }, director);
    await finishAssignment(runId, KEY, prepared.handoffId, "completed", "Ready", director);
    await assertRejects(compete, Error, "10% reserved for other work");
    // The review itself fits, because it is what the share was kept for.
    const oid = "a".repeat(40);
    await claimPullRequestAction(
      runId,
      {
        repository: REPO,
        number: 71,
        targetKind: "pr",
        skill: "pr-review",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        pullRequest: { number: 71 },
        prAction: {
          head: oid,
          baseBranch: "dev",
          baseTip: "b".repeat(40),
          promptDigest: "c".repeat(64),
          worktree: "/tmp/review-pr-71",
          worktreeDigest: "d".repeat(64),
          action: "review",
          reviewer: "Neon",
        },
      },
      crypto.randomUUID(),
      director,
    );
    assertEquals(await held(runId, director), [0, 0.1]);
    await assertRejects(compete, Error, "10% reserved for other work");
    balances["agy-gemini"] = [0.2, 0.9];
    await compete();
    assertEquals(await held(runId, director), [0.1, 0.2]);
  }),
);

/** A finished CLI worker with a saved worktree, ready to continue. */
async function finished(
  at: World,
  start: {
    options?: DirectorOptions;
    request?: { issueReviewer?: string };
    during?: () => Promise<void>;
  } = {},
) {
  const { fx, runId, prepare } = at, options = start.options ?? at.options;
  const prepared = await prepare(start.request, options), worktree = `${fx.root}/worktree`;
  await Deno.mkdir(worktree);
  const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
  await startCodexHandoff(runId, prepared, fx.root, {
    director: options,
    launch: async (turn) => {
      await start.during?.();
      return await runCodexExecTurn(turn, options.env);
    },
  });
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

for (const mode of ["finished", "failed", "changed-prompt"] as const) {
  Deno.test(
    `interrupted Codex issue continuation is observed once (${mode})`,
    world(async (at) => {
      const { runId, options, cli, assignment } = at;
      const { resume, change } = await finished(at);
      await cli.next({
        ...(mode === "failed" ? { end: "error" as const } : {}),
        ...(mode === "changed-prompt" ? { prompt: "Wrong instruction" } : {}),
      });
      const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
      await resume({
        launch: async (turn) => {
          assert((await assignment()).continuation?.external);
          await runCodexExecTurn(turn, options.env);
          change("b");
          throw new Error("Director interrupted after delivery");
        },
      }, "Exact instruction");
      const before = (await assignment()).continuation!;
      assertEquals(before.outcome?.status, "uncertain");
      const calls = (await cli.calls()).length;
      await resumeAndReconcile(runId, {
        discover: discoverFixture,
        plan: () =>
          Promise.resolve({
            places: 1,
            active: [],
            manual: [],
            choices: {},
            contributors: {},
            reviewerSlots: {},
          }),
        queue: { inspect: () => Promise.reject(new Error("unexpected PR")) },
        inspect: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
      }, options);
      const held = await readRun(runId, options);
      assert("record" in held);
      assert(held.record.recoveryReceiptHolds?.some((item) => item.continuationId === before.id));
      held.record.recoveryHolds!.push("pr:webjamapps/web-jam-tools#8");
      await saveRecord(held.record, options);
      let checkout = "";
      const observe = () =>
        observeExternalContinuation(runId, KEY, before.id, options, {
          fingerprint: () => Promise.resolve("b".repeat(64)),
          codexStopped: () => Promise.resolve(true),
          verifyWorktree: () => Promise.resolve(true),
          checkoutIdentity: () => Promise.resolve(checkout),
        });
      if (mode === "changed-prompt") {
        await assertRejects(observe);
        assertEquals((await assignment()).continuation?.outcome?.status, "uncertain");
      } else {
        checkout = "changed identity";
        await assertRejects(observe, Error, "checkout changed identity");
        checkout = "";
        const receiptHolds = held.record.recoveryReceiptHolds;
        held.record.recoveryReceiptHolds = [];
        await saveRecord(held.record, options);
        await assertRejects(observe, Error, "unrelated recovery hold");
        held.record.recoveryReceiptHolds = receiptHolds;
        await saveRecord(held.record, options);
        await observe();
        const saved = await readRun(runId, options);
        assert("record" in saved);
        assertEquals(saved.record.recoveryHolds?.includes(KEY.toLowerCase()), false);
        assert(saved.record.recoveryHolds?.includes("pr:webjamapps/web-jam-tools#8"));
        assertEquals((await assignment()).continuation?.outcome?.turnStatus, mode);
        await assertRejects(observe);
      }
      assertEquals((await cli.calls()).length, calls);
    }),
  );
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
  "a Claude Code coordinator reads the local Codex account for a claim, a launch and a continuation",
  world(async (at) => {
    const { cli, options } = at, { readAllowanceBalances: _stub, ...real } = options;
    let reads = 0, used = 16;
    const director: DirectorOptions = {
      ...real,
      allowanceMinimums: { codex: 0.1 },
      readCodexAccount: () => {
        reads++;
        return Promise.resolve({
          ordinaryUsageAllowed: true,
          accountId: "acct-local",
          rateLimits: {},
          rateLimitsByLimitId: {
            codex: {
              limitId: "codex",
              limitName: null,
              normalModelSlug: null,
              primary: {
                usedPercent: used,
                windowDurationMins: 10_080,
                resetsAt: Math.floor(Date.now() / 1000) + 86_400,
              },
              secondary: null,
              credits: null,
              individualLimit: null,
              spendControlReached: false,
              planType: "prolite",
              rateLimitReachedType: null,
            },
          },
          rateLimitResetCredits: null,
          rateLimitUpsell: null,
        });
      },
    };
    const { resume } = await finished(at, { options: director });
    // The claim and the launch each read it, and so do a continuation's claim and its last check.
    assertEquals(reads, 2);
    assertEquals((await resume({ director })).turn, "finished");
    assertEquals(reads, 4);
    const calls = (await cli.calls()).length;
    used = 95;
    await assertRejects(() => resume({ director }), Error, "codex");
    assertEquals((await cli.calls()).length, calls);
  }),
);

/**
 * Save a question about work that this run does not hold. `ask` refuses to add one, but a saved run
 * can still carry it, and it must hold nothing else.
 */
async function saveOtherWorkQuestion(runId: string, options: DirectorOptions): Promise<void> {
  const saved = await readRun(runId, options);
  assert("record" in saved);
  saved.record.pendingQuestions.push({
    id: "other",
    text: "Which way for the other work?",
    from: "coordinator",
    assignment: `${REPO}#2356`,
    askedAt: new Date().toISOString(),
  });
  await saveRecord(saved.record, options);
}

Deno.test(
  "a prepared worker is not launched while a question about its work is pending",
  world(async ({ fx, cli, runId, options, prepare, assignment }) => {
    const prepared = await prepare();
    const ask = (id: string, about: string) =>
      recordQuestion(runId, {
        id,
        text: "Which way?",
        from: "coordinator",
        assignment: about,
        askedAt: new Date().toISOString(),
      }, options);
    await saveOtherWorkQuestion(runId, options);
    await ask("own", KEY);
    const start = () => startCodexHandoff(runId, prepared, fx.root, { director: options });
    await assertRejects(start, Error, "has a pending question");
    assertEquals(await cli.calls(), []);
    // The command prints no handoff when it fails, so the claim ends and a new one can start.
    const saved = await readRun(runId, options);
    assert("record" in saved);
    const [refused] = saved.record.assignments;
    assertEquals([refused.status, refused.endedReason], ["failed", "The worker never started"]);
    const own = saved.record.pendingQuestions.find(({ id }) => id === "own")!;
    own.answer = { text: "Left", answeredAt: new Date().toISOString() };
    await saveRecord(saved.record, options);
    await assertRejects(start, Error, "stale or consumed");
    await startCodexHandoff(runId, await prepare(), fx.root, { director: options });
    assertEquals(outcome(await assignment()), ["dispatched", "finished"]);
  }),
);

Deno.test(
  "a start that sizes one allowance still takes the plan's estimate for the other",
  world(async (at) => {
    const { cli, runId } = at, { balances, director } = withGemini(at.options);
    const { allowanceMinimums: _none, ...unsized } = director;
    const { resume } = await finished(at, { options: unsized, request: NEON });
    await updateRun(runId, (record) => ({
      ...record,
      planJudgments: { minimums: { "agy-gemini": 0.2 } },
    }), director);
    balances["agy-gemini"] = [0.1, 0.9];
    const calls = (await cli.calls()).length;
    const partly = { ...director, allowanceMinimums: { codex: 0.15 } };
    await assertRejects(() => resume({ director: unsized }), Error, "Insufficient agy-gemini");
    await assertRejects(() => resume({ director: partly }), Error, "Insufficient agy-gemini");
    assertEquals((await cli.calls()).length, calls);
  }),
);

Deno.test(
  "an estimate given for a continuation that never ran does not change the share held before it",
  world(async (at) => {
    const { runId } = at, { director } = withGemini(at.options);
    const larger = { ...director, allowanceMinimums: { codex: 0.1, "agy-gemini": 0.2 } };
    const { resume, change } = await finished(at, { options: larger, request: NEON });
    const smaller = { ...director, allowanceMinimums: { codex: 0.1, "agy-gemini": 0.05 } };
    change("c");
    await assertRejects(() => resume({ director: smaller }), Error, "changed before continuation");
    assertEquals(await held(runId, director), [0, 0.2]);
    // Once its turn runs, the newer estimate is the one that counts.
    change("a");
    assertEquals((await resume({ director: smaller })).turn, "finished");
    assertEquals(await held(runId, director), [0, 0.05]);
  }),
);

Deno.test(
  "nothing that changes during the last checks lets a continuation go out",
  world(async (at) => {
    const { cli, claude, runId } = at, { balances, director } = withGemini(at.options);
    const { resume, change } = await finished(at, { options: director, request: NEON });
    const calls = (await cli.calls()).length;
    let late = 0, idles = 0, step = () => Promise.resolve();
    const clock = { ...director, now: () => new Date(Date.now() + late) };
    /** Run `during` when the worker's session is read for the second and last time. */
    const attempt = (during: () => Promise<void>) => {
      [late, idles, step] = [0, 0, during];
      return resume({
        director: clock,
        isIdle: async () => {
          if (++idles === 2) await step();
          return true;
        },
      });
    };
    const refused = async (during: () => Promise<void>, reason: string) => {
      await assertRejects(() => attempt(during), Error, reason);
      assertEquals(idles, 2);
      assertEquals((await cli.calls()).length, calls);
      assertEquals(await held(runId, director), [0, 0.1]);
    };
    // The checkout changes at that moment, before anything was sent.
    await refused(() => {
      change("d");
      return Promise.resolve();
    }, "changed before delivery");
    const { outcome: unsent } = (await at.assignment()).continuation!;
    assertEquals([unsent?.attempted, unsent?.observableChange], [false, undefined]);
    change("a");
    // The report that Gemini is usable ends at that moment.
    delete balances["agy-gemini"];
    await claude.say("Gemini currently has usable capacity for this run.");
    const usable = await challengeOperatorLimit(runId, "agy-gemini", director);
    await attestOperatorAvailability(runId, "agy-gemini", usable.digest, true, director);
    await refused(() => {
      late = 5 * 60_000 + 1_000;
      return Promise.resolve();
    }, "Missing current agy-gemini capacity evidence");
    balances["agy-gemini"] = [0.9, 0.9];
    /** Run `during` once, while the worktree is read before the last step takes the locks. */
    const prepared = (during: () => Promise<void>, last = () => Promise.resolve()) => {
      let prints = 0, idles = 0;
      return resume({
        director,
        fingerprint: async () => {
          if (++prints === 1) await during();
          return "a".repeat(64);
        },
        isIdle: async () => {
          if (++idles === 2) await last();
          return true;
        },
      });
    };
    const outage = async (allowance: DirectorAllowance, words: string) => {
      await claude.say(words);
      const { digest } = await challengeOperatorLimit(runId, allowance, director);
      await attestOperatorLimit(runId, allowance, digest, true, director);
    };
    // Josh reports an outage at that moment.
    await assertRejects(
      () => prepared(() => outage("agy-gemini", "Gemini is out of usage.")),
      Error,
      "agy-gemini allowance is reported unavailable",
    );
    assertEquals((await cli.calls()).length, calls);
    await updateRun(runId, (record) => ({ ...record, operatorLimits: [] }), director);
    // The checkout changes while the balances are read.
    const { readAllowanceBalances: read } = director;
    let changes = 0;
    await assertRejects(
      () =>
        resume({
          director: {
            ...director,
            readAllowanceBalances: () => {
              if (++changes === 2) change("d");
              return read!();
            },
          },
        }),
      Error,
      "changed before delivery",
    );
    assertEquals([changes, (await cli.calls()).length], [2, calls]);
    change("a");
    // It changes while the last step looks for other live work, after the checkout was checked.
    let looks = 0;
    await assertRejects(
      () =>
        resume({
          director: {
            ...director,
            readExternalJobs: () => {
              if (++looks === 3) change("d");
              return Promise.resolve([]);
            },
          },
        }),
      Error,
      "changed before delivery",
    );
    assertEquals([looks, (await cli.calls()).length], [3, calls]);
    change("a");
    // A question about other work holds nothing. One about this work does.
    const ask = (id: string, assignment: string) =>
      recordQuestion(runId, {
        id,
        text: "Which way?",
        from: "worker",
        assignment,
        askedAt: new Date().toISOString(),
      }, director);
    let locked = false;
    await prepared(async () => {
      await saveOtherWorkQuestion(runId, director);
      // Neither does an outage of an allowance that this work does not use.
      await outage("claude-code", "Claude is out of usage.");
    }, async () => {
      // During the last step itself nothing about the run can change.
      const change = updateRun(runId, (record) => ({ ...record, operatorLimits: [] }), {
        ...director,
        lockWaitMs: 50,
      });
      await assertRejects(() => change, Error, "held by another Director process");
      locked = true;
    });
    assertEquals([locked, (await cli.calls()).length], [true, calls + 1]);
    await assertRejects(
      () =>
        prepared(async () => {
          await ask("own", KEY);
        }),
      Error,
      "has a pending question",
    );
    assertEquals((await cli.calls()).length, calls + 1);
  }),
);

Deno.test(
  "a new Director request during the last checks sends no continuation, and saves that",
  world(async (at) => {
    const { cli, claude, assignment } = at, { resume } = await finished(at);
    let idles = 0;
    await assertRejects(
      () =>
        resume({
          isIdle: async () => {
            if (++idles === 2) await claude.command("resume");
            return true;
          },
        }),
      Error,
      "Director invocation cannot be verified",
    );
    assertEquals([idles, (await cli.calls()).length], [2, 1]);
    const { outcome: unsent } = (await assignment()).continuation!;
    assertEquals([unsent?.status, unsent?.attempted], ["observed", false]);
  }),
);

/** Another run whose finished work still holds `share` of Gemini for its review. */
async function otherRun(
  runId: string,
  share: number,
  options: DirectorOptions,
): Promise<RunRecord> {
  const saved = await readRun(runId, options);
  assert("record" in saved);
  const other = structuredClone(saved.record);
  const [{ handoffs }] = other.assignments;
  Object.assign(other, { runId: `${runId.slice(0, -1)}${runId.endsWith("0") ? "1" : "0"}` });
  Object.assign(other.assignments[0], { key: `${REPO}#2360`, number: 2360 });
  handoffs[0].allowanceReservation!.minimums = { codex: 0.1, "agy-gemini": share };
  await publishRecord(other, options);
  return other;
}

Deno.test(
  "a smaller continuation keeps the earlier review share covered until its turn has run",
  world(async (at) => {
    const { runId } = at, { balances, director } = withGemini(at.options);
    const sized = (gemini: number) => ({
      ...director,
      allowanceMinimums: { codex: 0.1, "agy-gemini": gemini },
    });
    const { resume } = await finished(at, { options: sized(0.2), request: NEON });
    balances["agy-gemini"] = [0.25, 0.9];
    let during: number[] = [], prints = 0;
    await assertRejects(
      () =>
        resume({
          director: sized(0.05),
          fingerprint: async () => {
            if (++prints > 1) return "c".repeat(64);
            during = await held(runId, director);
            await assertRejects(
              () =>
                claimAssignment(runId, {
                  repository: REPO,
                  number: 2356,
                  skill: "work-issue",
                  worker: WORKER,
                  ...NEON,
                }, sized(0.15)),
              Error,
              "20% reserved for other work",
            );
            return "a".repeat(64);
          },
        }),
      Error,
      "changed before delivery",
    );
    assertEquals(during, [0.1, 0.2]);
    assertEquals(await held(runId, director), [0, 0.2]);
  }),
);

Deno.test(
  "work that another run starts to hold during the last checks stops a continuation",
  world(async (at) => {
    const { cli, runId } = at, { balances, director } = withGemini(at.options);
    const { resume } = await finished(at, { options: director, request: NEON });
    balances["agy-gemini"] = [0.15, 0.9];
    const calls = (await cli.calls()).length;
    let checks = 0;
    await assertRejects(
      () =>
        resume({
          director,
          verifyWorktree: async () => {
            if (++checks === 2) await otherRun(runId, 0.1, director);
            return true;
          },
        }),
      Error,
      "Insufficient agy-gemini",
    );
    assertEquals([checks, (await cli.calls()).length], [2, calls]);
  }),
);

Deno.test(
  "a checkout that is no longer the saved one stops a continuation with the same contents",
  world(async (at) => {
    const { cli } = at, { resume } = await finished(at), calls = (await cli.calls()).length;
    let checks = 0;
    await assertRejects(
      () => resume({ verifyWorktree: () => Promise.resolve(++checks < 2) }),
      Error,
      "worktree cannot be verified",
    );
    assertEquals([checks, (await cli.calls()).length], [2, calls]);
  }),
);

Deno.test(
  "no other run restores a share while a continuation is judged, and an extra turn stops it",
  world(async (at) => {
    const { cli, runId } = at, { director } = withGemini({ ...at.options, lockWaitMs: 300 });
    const { resume } = await finished(at, { options: director, request: NEON });
    const calls = (await cli.calls()).length;
    const { sessionRef } = (await at.assignment()).worker;
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const other = await otherRun(runId, 0.1, director), [repair] = other.assignments;
    let probes = 0, held = 0;
    const isIdle = async () => {
      if (++probes < 2) return true;
      // A refresh can show a closed pull request open again, or select its issue. A repair can finish
      // with refs that need another review, also in another run. All of them have to wait.
      for (
        const refresh of [
          () => refreshReviewQueue(runId, { inspect: () => Promise.reject() }, undefined, director),
          () => refreshDirectorDiscovery(runId, discoverFixture, director),
          () =>
            finishVerifiedPrAssignment(
              other.runId,
              repair,
              repair.handoffs.at(-1)!.id,
              "completed",
              "Repaired",
              director,
              undefined,
              { head: "b".repeat(40), readAt: new Date().toISOString() },
            ),
        ]
      ) {
        await assertRejects(refresh, Error, "ownership.lock is held by another Director process");
        held++;
      }
      // Another turn starts and ends while the running processes are looked up.
      await runCodexExecTurn({
        cwd: at.fx.root,
        prompt: "Another turn",
        model: WORKER.model,
        effort: WORKER.effort,
        sessionRef,
      }, director.env);
      return true;
    };
    await assertRejects(() => resume({ isIdle }), Error, "session changed before continuation");
    assertEquals([probes, held], [2, 3]);
    // Only the extra turn ran.
    assertEquals((await cli.calls()).length, calls + 1);
  }),
);

Deno.test(
  "a turn that runs before the first look at a Codex session, or after the last, stops a continuation",
  world(async (at) => {
    const { cli } = at, { resume } = await finished(at);
    const { sessionRef } = (await at.assignment()).worker;
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const extra = () =>
      runCodexExecTurn({
        cwd: at.fx.root,
        prompt: "Another turn",
        model: WORKER.model,
        effort: WORKER.effort,
        sessionRef,
      }, at.options.env);
    const calls = (await cli.calls()).length;
    let probes = 0;
    const isIdle = async () => {
      if (++probes === 1) await extra();
      return true;
    };
    const { path, text: before } = await readCodexExecSession(sessionRef!, at.options.env);
    await assertRejects(() => resume({ isIdle }), Error, "session changed before continuation");
    assertEquals([probes, (await cli.calls()).length], [1, calls + 1]);
    // Trying again does not make that turn the worker's own.
    await assertRejects(() => resume(), Error, "a turn that Director did not verify");
    assertEquals((await cli.calls()).length, calls + 1);
    await Deno.writeTextFile(path, before);
    // Everything is prepared, and the session is read once more before the turn starts.
    await assertRejects(
      () =>
        resume({
          launch: async (turn) => {
            await extra();
            return await runCodexExecTurn(turn, at.options.env);
          },
        }),
      Error,
      "session changed before continuation",
    );
    assertEquals((await cli.calls()).length, calls + 2);
    assertEquals((await at.assignment()).continuation?.outcome?.attempted ?? false, false);
  }),
);

Deno.test(
  "a turn that runs while a continuation is claimed stops it before it is sent",
  world(async (at) => {
    const { cli } = at, { resume } = await finished(at);
    const { sessionRef } = (await at.assignment()).worker;
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const calls = (await cli.calls()).length;
    let reads = 0;
    const director: DirectorOptions = {
      ...at.options,
      readAllowanceBalances: async () => {
        if (++reads === 1) {
          await runCodexExecTurn({
            cwd: at.fx.root,
            prompt: "Another turn",
            model: WORKER.model,
            effort: WORKER.effort,
            sessionRef,
          }, at.options.env);
        }
        return await at.options.readAllowanceBalances!();
      },
    };
    await assertRejects(
      () => resume({ director }),
      Error,
      "session changed before continuation",
    );
    assertEquals((await cli.calls()).length, calls + 1);
  }),
);

Deno.test(
  "a session that records another model for the same turn gets no instruction",
  world(async (at) => {
    const { cli } = at, { resume } = await finished(at);
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const calls = (await cli.calls()).length;
    await assertRejects(
      () =>
        resume({
          launch: async (turn) => {
            const { readCodexExecSession } = await import("../src/director/codex_exec.ts");
            const { path, text, turns } = turn.prior!;
            await Deno.writeTextFile(path, text.replaceAll(WORKER.model, "gpt-6.3-astra"));
            const now = await readCodexExecSession(turn.sessionRef!, at.options.env);
            assertEquals(now.turns.map(({ id }) => id), turns.map(({ id }) => id));
            return await runCodexExecTurn(turn, at.options.env);
          },
        }),
      Error,
      "session changed before continuation",
    );
    assertEquals((await cli.calls()).length, calls);
  }),
);

Deno.test(
  "an approval that ends, or a question that is asked, up to the start of a continuation stops it",
  world(async (at) => {
    const { cli, runId } = at, { resume } = await finished(at);
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const calls = (await cli.calls()).length;
    // The approval ends while the session is read for the last time.
    let late = 0, probes = 0;
    await assertRejects(
      () =>
        resume({
          director: { ...at.options, now: () => new Date(Date.now() + late) },
          isIdle: () => {
            if (++probes === 2) late = 6 * 60_000;
            return Promise.resolve(true);
          },
        }),
      Error,
      "capacity evidence expired",
    );
    assertEquals([probes, (await cli.calls()).length], [2, calls]);
    await assertRejects(
      () =>
        resume({
          launch: async (turn) => {
            await recordQuestion(runId, {
              id: "which",
              text: "Which way?",
              from: "coordinator",
              assignment: KEY,
              askedAt: new Date().toISOString(),
            }, at.options);
            return await runCodexExecTurn(turn, at.options.env);
          },
        }),
      Error,
      "question",
    );
    assertEquals((await cli.calls()).length, calls);
  }),
);

Deno.test(
  "another branch or origin with the same contents stops a continuation at the last look",
  world(async (at) => {
    const { fx, cli, runId, assignment } = at, { resume } = await finished(at);
    const path = `/tmp/agy-worktrees/test-${crypto.randomUUID()}`;
    const git = async (...args: string[]) => {
      const { success, stderr } = await new Deno.Command("git", { args, cwd: path }).output();
      assert(success, new TextDecoder().decode(stderr));
    };
    try {
      await Deno.mkdir(path, { recursive: true });
      await git("init", "-q", "-b", "agy/2355-first");
      const author = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
      await git(...author, "commit", "-q", "--allow-empty", "-m", "Work");
      await git("branch", "agy/2355-second");
      // A build machine may rewrite HTTPS origins to a form that the check refuses, so this is SSH.
      await git("remote", "add", "origin", `git@github.com:${REPO}.git`);
      const { handoffs } = await assignment();
      await recordAssignmentProgress(runId, KEY, handoffs[0].id, {
        worktree: path,
        worktreeDigest: "a".repeat(64),
      }, at.options);
      const calls = (await cli.calls()).length;
      for (
        const change of [
          ["checkout", "-q", "agy/2355-second"],
          ["remote", "set-url", "--push", "origin", `https://github.com/${REPO}.git`],
        ]
      ) {
        let prints = 0;
        const fingerprint = async () => {
          if (++prints === 2) await git(...change);
          return "a".repeat(64);
        };
        await assertRejects(
          () => resume({ verifyWorktree: undefined, fingerprint }),
          Error,
          "changed before delivery",
        );
        assertEquals([prints, (await cli.calls()).length], [2, calls]);
      }
      assertEquals((await resume({ verifyWorktree: undefined })).turn, "finished");
      assertEquals(fx.root === path, false);
    } finally {
      await Deno.remove(path, { recursive: true });
    }
  }),
);

Deno.test(
  "a Codex window that resets, or grows old, before the work is sent stops it",
  world(async (at) => {
    const { fx, cli, options, prepare, assignment } = at;
    const { readAllowanceBalances: _stub, ...real } = options;
    let late = 0, reset = 86_400, during = () => {};
    const director: DirectorOptions = {
      ...real,
      now: () => new Date(Date.now() + late),
      allowanceMinimums: { codex: 0.1 },
      readCodexAccount: () => {
        const resetsAt = Math.floor((Date.now() + late) / 1000) + reset;
        during();
        return Promise.resolve({
          ordinaryUsageAllowed: true,
          accountId: "acct-local",
          rateLimitsByLimitId: {
            codex: {
              limitId: "codex",
              primary: { usedPercent: 16, windowDurationMins: 10_080, resetsAt },
              secondary: null,
            },
          },
        });
      },
    };
    // The window resets while the first launch is checked, after its balance was read.
    const first = await prepare({}, director);
    [reset, during] = [10, () => late += 15_000];
    await assertRejects(
      () => startCodexHandoff(at.runId, first, fx.root, { director }),
      Error,
      "capacity evidence expired",
    );
    assertEquals(await cli.calls(), []);
    [reset, during] = [86_400, () => {}];
    const { resume } = await finished(at, { options: director });
    const calls = (await cli.calls()).length;
    // The same happens while the worktree is read for the last time.
    let prints = 0;
    reset = 10;
    await assertRejects(
      () =>
        resume({
          director,
          fingerprint: () => {
            if (++prints === 2) late += 15_000;
            return Promise.resolve("a".repeat(64));
          },
        }),
      Error,
      "capacity evidence expired",
    );
    assertEquals([prints, (await cli.calls()).length], [2, calls]);
    reset = 86_400;
    assertEquals((await resume({ director })).turn, "finished");
    assertEquals((await assignment()).continuation?.outcome?.turnStatus, "finished");
  }),
);

Deno.test(
  "a saved plan does not replace an estimate that a later start gave",
  world(async (at) => {
    const { runId } = at, { director } = withGemini(at.options);
    const newer = { ...director, allowanceMinimums: { codex: 0.2, "agy-gemini": 0.3 } };
    const { resume } = await finished(at, { options: newer, request: NEON });
    await updateRun(runId, (record) => ({
      ...record,
      planJudgments: { minimums: { codex: 0.1, "agy-gemini": 0.1 } },
    }), director);
    const { allowanceMinimums: _none, ...unstated } = director;
    let during: unknown;
    await resume({
      director: unstated,
      fingerprint: async () => {
        during ??= await held(runId, director);
        return "a".repeat(64);
      },
    });
    assertEquals(during, [0.2, 0.3]);
    assertEquals(await held(runId, director), [0, 0.3]);
  }),
);

Deno.test(
  "a reviewer that Josh reports exhausted stops every claim, launch and continuation",
  world(async (at) => {
    const { cli, claude, fx, runId } = at, { director } = withGemini(at.options);
    const report = async () => {
      await claude.say("Gemini is out of usage.");
      const { digest } = await challengeOperatorLimit(runId, "agy-gemini", director);
      await attestOperatorLimit(runId, "agy-gemini", digest, true, director);
    };
    const { resume } = await finished(at, { options: director, request: NEON });
    const calls = (await cli.calls()).length;
    const other = await claimAssignment(runId, {
      repository: REPO,
      number: 2356,
      skill: "work-issue",
      worker: WORKER,
      ...NEON,
    }, director);
    await report();
    await assertRejects(() => resume({ director }), Error, "agy-gemini allowance is reported");
    const prompt = `Director handoff: ${other.handoffId}\n$work-issue web-jam-tools#2356\n\nGo.`;
    const { model, effort } = WORKER;
    await assertRejects(
      () => startCodexHandoff(runId, { ...other, model, effort, prompt }, fx.root, { director }),
      Error,
      "agy-gemini allowance is reported",
    );
    assertEquals((await cli.calls()).length, calls);
    // New work is not claimed either, because Gemini could not review it.
    await assertRejects(
      () =>
        claimAssignment(runId, {
          repository: REPO,
          number: 2357,
          skill: "work-issue",
          worker: WORKER,
          ...NEON,
        }, director),
      Error,
      "agy-gemini allowance is reported",
    );
    // The finished worker keeps its reviewer's share, and the refused start holds nothing.
    assertEquals(await held(runId, director), [0, 0.1]);
  }),
);

Deno.test(
  "a reviewer's report that expires while a continuation is prepared stops it before it is sent",
  world(async (at) => {
    const { cli, claude, runId } = at, { balances, director } = withGemini(at.options);
    const { resume } = await finished(at, { options: director, request: NEON });
    const calls = (await cli.calls()).length;
    delete balances["agy-gemini"];
    await claude.say("Gemini currently has usable capacity for this run.");
    const { digest } = await challengeOperatorLimit(runId, "agy-gemini", director);
    await attestOperatorAvailability(runId, "agy-gemini", digest, true, director);
    let late = 0;
    const slow = { ...director, now: () => new Date(Date.now() + late) };
    const attempt = (minutes: number) => {
      late = 0;
      return resume({
        director: slow,
        fingerprint: () => {
          late = minutes * 60_000;
          return Promise.resolve("a".repeat(64));
        },
      });
    };
    await assertRejects(() => attempt(6), Error, "Missing current agy-gemini capacity evidence");
    assertEquals((await cli.calls()).length, calls);
    assertEquals(await held(runId, director), [0, 0.1]);
    // With the report still current, the same continuation is sent once.
    assertEquals((await attempt(0)).turn, "finished");
    assertEquals((await cli.calls()).length, calls + 1);
  }),
);

Deno.test(
  "continuing a worker keeps its reviewer's estimate and needs a current reading for it",
  world(async (at) => {
    const { cli, runId } = at, { balances, director } = withGemini(at.options);
    const { resume, change } = await finished(at, { options: director, request: NEON });
    assertEquals(await held(runId, director), [0, 0.1]);
    // Only the worker's estimate is given again, so the reviewer keeps the one it had.
    const later = { director: { ...director, allowanceMinimums: { codex: 0.2 } } };
    assertEquals((await resume(later)).turn, "finished");
    assertEquals(await held(runId, director), [0, 0.1]);
    change("c");
    await assertRejects(() => resume(later), Error, "changed before continuation");
    assertEquals(await held(runId, director), [0, 0.1]);
    change("a");
    // Without a Gemini reading, nothing shows that the review could still run.
    const calls = (await cli.calls()).length;
    delete balances["agy-gemini"];
    await assertRejects(() => resume(later), Error, "Missing current agy-gemini capacity evidence");
    assertEquals((await cli.calls()).length, calls);
    assertEquals(await held(runId, director), [0, 0.1]);
  }),
);

Deno.test(
  "a Codex worker that cannot be continued safely gets no instruction",
  world(async (at) => {
    const { cli, assignment } = at;
    const { resume } = await finished(at);
    const { handoffs, worker } = await assignment();
    let calls = (await cli.calls()).length;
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
    // Each of these happens while the worktree is being read, after the first checks passed.
    let quiet = true;
    const digest = (await assignment()).worktreeDigest!;
    await assertRejects(
      () =>
        resume({
          isIdle: () => Promise.resolve(quiet),
          fingerprint: () => {
            quiet = false;
            return Promise.resolve(digest);
          },
        }),
      Error,
      "still running",
    );
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const { path, text: before } = await readCodexExecSession(worker.sessionRef!, at.options.env);
    await assertRejects(
      () =>
        resume({
          fingerprint: async () => {
            await runCodexExecTurn({
              cwd: at.fx.root,
              prompt: "Someone else's turn",
              model: WORKER.model,
              effort: WORKER.effort,
              sessionRef: worker.sessionRef,
            }, at.options.env);
            return digest;
          },
        }),
      Error,
      "changed before continuation",
    );
    // Only the foreign turn ran.
    calls++;
    assertEquals((await cli.calls()).length, calls);
    await Deno.writeTextFile(path, before);
    // Another turn that ends during the last reading alone is noticed too.
    let last = 0;
    await assertRejects(
      () =>
        resume({
          fingerprint: async () => {
            if (++last === 3) {
              await runCodexExecTurn({
                cwd: at.fx.root,
                prompt: "Someone else's turn",
                model: WORKER.model,
                effort: WORKER.effort,
                sessionRef: worker.sessionRef,
              }, at.options.env);
            }
            return digest;
          },
        }),
      Error,
      "changed before continuation",
    );
    assertEquals([last, (await cli.calls()).length], [3, ++calls]);
    await Deno.writeTextFile(path, before);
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
    // Repeated refusals still leave exactly one shared review estimate.
    assertEquals(await held(at.runId, at.options), [0.1, 0]);
    // So does another turn that ends while the finished work is being read.
    const kept = (await assignment()).worktreeDigest;
    let prints = 0;
    const joined = await resume({
      fingerprint: async () => {
        if (++prints < 5) return digest;
        await runCodexExecTurn({
          cwd: at.fx.root,
          prompt: "Someone else's turn",
          model: WORKER.model,
          effort: WORKER.effort,
          sessionRef: worker.sessionRef,
        }, at.options.env);
        return "d".repeat(64);
      },
    });
    assertEquals([joined.turn, (await assignment()).worktreeDigest], ["unknown", kept]);
  }),
);

Deno.test(
  "a continuation whose session another process names afterwards stays unproven",
  world(async (at) => {
    const { assignment } = at, { resume } = await finished(at);
    let reads = 0;
    const late = await resume({ isIdle: () => Promise.resolve(++reads < 3) });
    assertEquals([late.turn, reads], ["unknown", 3]);
    assertEquals((await assignment()).continuation?.outcome?.status, "uncertain");
  }),
);

Deno.test(
  "a CLI worker outlives its coordinator, and either tool can continue it",
  world(async (at) => {
    const { fx, cli, runId, assignment } = at;
    const { director: options } = withGemini(at.options);
    const reserved = async (as: DirectorOptions) => [
      (await assignment(as)).issueReviewer,
      ...await held(runId, as),
    ];
    const both = [NEON.issueReviewer, 0.1, 0.1];
    let started: unknown, continued: unknown;
    const { resume } = await finished(at, {
      options,
      request: NEON,
      during: async () => {
        started = await reserved(options);
      },
    });
    assertEquals(started, both);
    assertEquals(await reserved(options), [NEON.issueReviewer, 0, 0.1]);
    await fx.session(SESSION_B);
    await new Promise((done) => setTimeout(done, 3));
    await fx.invocation(SESSION_B, "epic 2352");
    const second = fx.options(SESSION_B, {
      readAllowanceBalances: options.readAllowanceBalances,
      allowanceMinimums: options.allowanceMinimums,
      env: cli.env(SESSION_B),
      readNativeListing: () => Promise.resolve({ "/root": "running" }),
    });
    await startOrResumeRun(EPIC_SCOPE, second);
    const calls = (await cli.calls()).length;
    await assertRejects(() => resume(), Error, "does not own the active run");
    assertEquals((await cli.calls()).length, calls);
    const { runCodexExecTurn } = await import("../src/director/codex_exec.ts");
    const resumed = await resume({
      director: second,
      launch: async (turn) => {
        continued = await reserved(second);
        return await runCodexExecTurn(turn, second.env);
      },
    });
    assertEquals([resumed.turn, continued], ["finished", both]);
    assertEquals(await reserved(second), [NEON.issueReviewer, 0, 0.1]);
    assertEquals((await assignment(second)).continuation?.outcome?.status, "observed");
    await assertRejects(() => startOrResumeRun(EPIC_SCOPE, options), Error, "not newer");
    assertEquals(runId.length > 0, true);
  }),
);

Deno.test(
  "a continuation is not started once another coordinator has taken the run over",
  world(async (at) => {
    const { fx, cli, assignment } = at;
    const { resume } = await finished(at);
    const digest = (await assignment()).worktreeDigest!, calls = (await cli.calls()).length;
    await fx.session(SESSION_B);
    await assertRejects(
      () =>
        resume({
          fingerprint: async () => {
            await fx.invocation(SESSION_B, "epic 2352");
            await startOrResumeRun(
              EPIC_SCOPE,
              fx.options(SESSION_B, {
                ...LIMITS,
                env: cli.env(SESSION_B),
                readNativeListing: () => Promise.resolve({ "/root": "running" }),
              }),
            );
            return digest;
          },
        }),
      Error,
      "is coordinated by session",
    );
    assertEquals((await cli.calls()).length, calls);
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

Deno.test(
  "a continuation is not delivered once the terminal that reserved it has changed",
  world(async (at) => {
    let terminal = "session:fixture";
    const director: DirectorOptions = {
      ...at.options,
      readTerminalOrigin: () => Promise.resolve({ kind: "session", id: terminal }),
    };
    const { resume } = await finished(at, { options: director });
    const calls = (await at.cli.calls()).length;
    await assertRejects(
      () =>
        resume({
          fingerprint: () => {
            terminal = "session:other";
            return Promise.resolve("a".repeat(64));
          },
        }),
      Error,
      "The reserved terminal changed or is missing",
    );
    assertEquals((await at.cli.calls()).length, calls);
  }),
);
