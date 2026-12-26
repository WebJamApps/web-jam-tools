/** One Codex CLI turn, judged by the session that it saved. */
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  codexExecArguments,
  type CodexExecOutcome,
  type CodexExecTurn,
  readCodexExecSession,
  recordedTurns,
  runCodexExecTurn,
  turnDigest,
} from "../src/director/codex_exec.ts";
import { CodexCli, type FakeCodex } from "./support/codex_exec_fixture.ts";
import {
  type DirectorFixture,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const TURN = { prompt: "--do the task\n\n'quoted'", model: "gpt-6.1-terra", effort: "high" };

async function withCli(
  test: (
    fixture: {
      fx: DirectorFixture;
      cli: CodexCli;
      run: (change?: FakeCodex, turn?: Partial<CodexExecTurn>) => Promise<CodexExecOutcome>;
    },
  ) => Promise<void>,
) {
  await withDirectorFixture(async (fx) => {
    const cli = await CodexCli.install(fx);
    await test({
      fx,
      cli,
      run: async (change, turn) => {
        await cli.next(change);
        return await runCodexExecTurn({ cwd: fx.root, ...TURN, ...turn }, cli.env(SESSION_A));
      },
    });
  });
}

Deno.test("a new and a resumed Codex worker run unattended in their own session", () =>
  withCli(async ({ fx, cli, run }) => {
    const started: unknown[] = [];
    const onStart = (event: unknown) => Promise.resolve(void started.push(event));
    const first = await run({}, { onStart });
    const sessionRef = first.evidence.sessionRef!;
    const evidence = {
      exitCode: 0,
      sessionRef,
      reportedModel: TURN.model,
      observedEffort: "high",
      observedUltracode: "unknown",
    };
    const digests = async () => {
      const { turns } = await readCodexExecSession(sessionRef, cli.env(SESSION_A));
      return await Promise.all(turns.map(turnDigest));
    };
    const [verifiedTurn] = await digests();
    assertEquals(first as unknown, { evidence: { ...evidence, verifiedTurn }, turn: "finished" });
    const second = await run({}, { sessionRef, prompt: "Continue", onStart });
    const [, next] = await digests();
    assertEquals(second as unknown, {
      evidence: { ...evidence, verifiedTurn: next },
      turn: "finished",
    });
    const event = { sessionRef, model: TURN.model };
    assertEquals(started, [event, event]);
    assertEquals(
      (await readCodexExecSession(sessionRef, cli.env(SESSION_A))).turns.map((turn) => turn.prompt),
      [TURN.prompt, "Continue"],
    );
    const options = ["--json", "--dangerously-bypass-hook-trust", "--model", TURN.model];
    const env = {
      CODEX_THREAD_ID: "",
      CLAUDE_CODE_SESSION_ID: "",
      CLAUDECODE: "",
      WJT_UNATTENDED: "1",
    };
    const cwd = await Deno.realPath(fx.root);
    assertEquals(await cli.calls(), [
      { args: ["exec", ...options, "--effort", "high", "--", TURN.prompt], cwd, env },
      {
        args: ["exec", "resume", ...options, "--effort", "high", "--", sessionRef, "Continue"],
        cwd,
        env,
      },
    ]);
  }));

Deno.test("only a turn that its session proves gets credit", () =>
  withCli(async ({ fx, run }) => {
    const other = await Deno.makeTempDir({ dir: fx.root });
    for (
      const [change, turn, reported, error] of [
        [{ end: "error" }, "failed", TURN.model, "usage_limit_exceeded"],
        [{ end: "aborted" }, "failed", TURN.model],
        [{ exitCode: 1 }, "failed", TURN.model],
        [{ end: "never" }, "unknown", TURN.model],
        [{ prompt: "Something else" }, "unknown", undefined],
        [{ alsoNames: SESSION_B }, "unknown", TURN.model],
        [{ model: "gpt-6.3-astra" }, "unknown", "gpt-6.3-astra"],
        [{ effort: "low" }, "unknown", TURN.model],
      ] as [FakeCodex, string, string | undefined, string?][]
    ) {
      let started = false;
      const outcome = await run(change, { onStart: () => Promise.resolve(void (started = true)) });
      // A session on another instruction or other settings is never announced as this worker.
      assertEquals(started, !("prompt" in change || "model" in change || "effort" in change));
      assertEquals(
        [outcome.turn, outcome.evidence.reportedModel, outcome.error],
        [turn, reported, error],
        JSON.stringify(change),
      );
    }
    assertEquals((await run({ effort: "low" })).evidence.observedEffort, "low");
    assertEquals((await run({ silent: true })).evidence, {
      exitCode: 1,
      observedEffort: "unknown",
      observedUltracode: "unknown",
    });
    // Its session never proves the turn, so the run waits for it to appear and then gives up.
    const unproven = await Promise.all(
      ([
        { cwd: other },
        { turns: 2 },
        { meta: { source: { subagent: {} } } },
        { meta: { originator: "codex-tui" } },
        { meta: { parent_thread_id: SESSION_B } },
        { meta: { thread_source: "guardian_review" } },
      ] as FakeCodex[]).map((change) =>
        withDirectorFixture(async (own) => {
          const cli = await CodexCli.install(own);
          await cli.next(change);
          const outcome = await runCodexExecTurn({ cwd: own.root, ...TURN }, cli.env(SESSION_A));
          assertEquals(outcome.turn, "unknown", JSON.stringify(change));
          if (!change.turns) assertEquals(outcome.evidence.reportedModel, undefined);
        })
      ),
    );
    assertEquals(unproven.length, 6);
  }));

Deno.test("a Codex worker that cannot be saved or resumed safely is stopped or never started", () =>
  withCli(async ({ fx, cli, run }) => {
    const began = performance.now();
    const refused = await run({ end: "wait" }, {
      onStart: () => Promise.reject(new Error("The run has another owner")),
    });
    assertEquals([refused.turn, refused.evidence.reportedModel], ["unknown", TURN.model]);
    assertEquals(performance.now() - began < 20_000, true);
    const none = { evidence: { notStarted: true }, turn: "failed" };
    const calls = (await cli.calls()).length;
    // Its last turn never ended, another one is not saved, and the third is a native child.
    await fx.session(SESSION_B);
    for (const sessionRef of [refused.evidence.sessionRef!, crypto.randomUUID(), SESSION_B]) {
      assertEquals(await run({}, { sessionRef }) as unknown, none);
    }
    for (const model of ["gpt-6.2-sol", "gpt-6-luna-x"]) {
      assertEquals(await run({}, { model }) as unknown, none);
    }
    assertEquals((await cli.calls()).length, calls);
    const missing = { ...TURN, cwd: `${fx.root}/missing` };
    assertEquals(await runCodexExecTurn(missing, cli.env(SESSION_A)) as unknown, none);
    await assertRejects(() => run({}, { prompt: " " }), Error, "requires a working directory");
    assertThrows(() => codexExecArguments({ ...TURN, cwd: "/", sessionRef: "--last" }), Error);
  }));

Deno.test("turns that overlap, repeat or disagree are refused", () => {
  const row = (type: string, payload: unknown) => JSON.stringify({ type, payload });
  const start = (turn_id: unknown) => row("event_msg", { type: "task_started", turn_id });
  const end = (turn_id: string) => row("event_msg", { type: "task_complete", turn_id });
  const context = (turn_id: string, model = "m") =>
    row("turn_context", { turn_id, model, effort: "high", cwd: "/" });
  const said = (turn_id: string) =>
    row("event_msg", {
      type: "item_completed",
      turn_id,
      item: { type: "UserMessage", content: [{ type: "text", text: "Go" }] },
    });
  assertEquals(recordedTurns([start("a"), context("a"), said("a"), end("a")].join("\n")), [
    { id: "a", status: "finished", model: "m", effort: "high", cwd: "/", prompt: "Go" },
  ]);
  assertEquals(recordedTurns([start("a"), said("a"), said("a")].join("\n"))[0].prompt, null);
  for (
    const rows of [
      [start("a"), start("b")],
      [start("a"), end("b")],
      [start("a"), end("a"), end("a")],
      [start("a"), end("a"), start("a")],
      [start("")],
      [start("a"), context("b")],
      [start("a"), context("a"), context("a", "n")],
      [start("a"), said("b")],
      [said("a")],
      [start("a"), "{"],
    ]
  ) assertThrows(() => recordedTurns(rows.join("\n")), Error, undefined, rows.join());
});
