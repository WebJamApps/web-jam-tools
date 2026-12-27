/**
 * Process tests for "Both surfaces" and "Recovery after interruptions": separate Deno processes
 * race two Codex sessions for one assignment, resume one run at once, and are killed mid-save or
 * while holding the run lock.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl } from "@std/path";
import type { HandoffRequest, RunRecord } from "../src/director/record.ts";
import { claimAssignment, resumeRun, startRun, updateRun } from "../src/director/run.ts";
import { readRun, runPaths } from "../src/director/store.ts";
import type { DriverInput } from "./support/director_driver.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  URGENT_SCOPE,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const ROOT = fromFileUrl(new URL("..", import.meta.url));
const DRIVER = fromFileUrl(new URL("./support/director_driver.ts", import.meta.url));

interface DriverResult {
  ok: boolean;
  kind?: string;
  message?: string;
  key?: string;
}

function driver(fx: DirectorFixture, input: Omit<DriverInput, "stateDir" | "codexHome" | "home">) {
  return new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-prompt",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      `--config=${ROOT}deno.json`,
      DRIVER,
      JSON.stringify({
        ...input,
        home: fx.env(input.threadId).HOME,
        stateDir: fx.stateDir,
        codexHome: fx.codexHome,
      }),
    ],
    cwd: ROOT,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  });
}

async function run(
  fx: DirectorFixture,
  input: Omit<DriverInput, "stateDir" | "codexHome" | "home">,
): Promise<DriverResult> {
  const output = await driver(fx, input).output();
  const stdout = new TextDecoder().decode(output.stdout).trim();
  assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
  return JSON.parse(stdout.split("\n").at(-1)!) as DriverResult;
}

function issue(number: number): HandoffRequest {
  return {
    repository: "WebJamApps/web-jam-tools",
    number,
    skill: "work-issue",
    worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
  };
}

async function twoRuns(fx: DirectorFixture): Promise<[RunRecord, RunRecord]> {
  await fx.session(SESSION_A);
  await fx.session(SESSION_B);
  await fx.invocation(SESSION_B, "urgent issues web-jam-back");
  return [
    await startRun(EPIC_SCOPE, fx.options(SESSION_A)),
    await startRun(URGENT_SCOPE, fx.options(SESSION_B)),
  ];
}

async function recordOf(fx: DirectorFixture, runId: string): Promise<RunRecord> {
  const read = await readRun(runId, { stateDir: fx.stateDir });
  assert("record" in read, JSON.stringify(read));
  return read.record;
}

Deno.test("two sessions in two processes race for one assignment: exactly one owns it", () =>
  withDirectorFixture(async (fx) => {
    const [epic, urgent] = await twoRuns(fx);
    for (const number of [2401, 2402, 2403]) {
      const results = await Promise.all([
        run(fx, {
          action: "claim",
          threadId: SESSION_A,
          runId: epic.runId,
          request: issue(number),
        }),
        run(fx, {
          action: "claim",
          threadId: SESSION_B,
          runId: urgent.runId,
          request: issue(number),
        }),
      ]);
      const winners = results.filter((result) => result.ok);
      const losers = results.filter((result) => !result.ok);
      assertEquals(winners.length, 1, JSON.stringify(results));
      assertEquals(losers[0].kind, "conflict");
      assertStringIncludes(
        losers[0].message!,
        `WebJamApps/web-jam-tools#${number} is owned by run`,
      );
      const owners = [await recordOf(fx, epic.runId), await recordOf(fx, urgent.runId)]
        .filter((record) => record.assignments.some((a) => a.number === number));
      assertEquals(owners.length, 1);
    }
  }));

Deno.test("two processes of one session race for one assignment: one handoff is recorded", () =>
  withDirectorFixture(async (fx) => {
    const [epic] = await twoRuns(fx);
    const results = await Promise.all([
      run(fx, { action: "claim", threadId: SESSION_A, runId: epic.runId, request: issue(2410) }),
      run(fx, { action: "claim", threadId: SESSION_A, runId: epic.runId, request: issue(2410) }),
    ]);
    assertEquals(results.filter((result) => result.ok).length, 1, JSON.stringify(results));
    assertStringIncludes(results.find((result) => !result.ok)!.message!, "already intended");
    assertEquals((await recordOf(fx, epic.runId)).assignments.length, 1);
  }));

for (const [earlier, later] of [[SESSION_B, SESSION_C], [SESSION_C, SESSION_B]]) {
  Deno.test(`of two sessions resuming one run at once, the later request wins (${later})`, () =>
    withDirectorFixture(async (fx) => {
      const [epic] = await twoRuns(fx);
      await fx.session(SESSION_C);
      const sent = Date.now();
      await fx.invocation(earlier, `resume ${epic.runId}`, new Date(sent + 1));
      await fx.invocation(later, `resume ${epic.runId}`, new Date(sent + 2));
      const results = await Promise.all([
        run(fx, { action: "resume", threadId: SESSION_B, runId: epic.runId }),
        run(fx, { action: "resume", threadId: SESSION_C, runId: epic.runId }),
      ]);
      const [first, last] = earlier === SESSION_B ? results : results.toReversed();
      assert(last.ok, JSON.stringify(results));
      // The earlier request has its turn first, or none.
      if (!first.ok) assertStringIncludes(first.message!, "not newer than");
      const record = await recordOf(fx, epic.runId);
      assertEquals(record.coordinator.sessionId, later);
      assertEquals(record.coordinator.generation, first.ok ? 3 : 2);
      assertEquals(record.previousCoordinators.map((c) => c.sessionId).slice(0, 1), [SESSION_A]);
      const current = record.coordinator.sessionId;
      for (const session of [SESSION_A, SESSION_B, SESSION_C].filter((s) => s !== current)) {
        const refused = await run(fx, {
          action: "claim",
          threadId: session,
          runId: epic.runId,
          request: issue(2420),
        });
        assertEquals(refused.ok, false);
        assertStringIncludes(refused.message!, `coordinated by session ${current}`);
      }
      const owner = await run(fx, {
        action: "claim",
        threadId: current,
        runId: epic.runId,
        request: issue(2420),
      });
      assertEquals(owner.ok, true, JSON.stringify(owner));
    }));
}

Deno.test("a process killed part way through saving leaves the last complete record", () =>
  withDirectorFixture(async (fx) => {
    const [epic] = await twoRuns(fx);
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await recordOf(fx, epic.runId);
      const child = driver(fx, {
        action: "churn",
        threadId: SESSION_A,
        runId: epic.runId,
        size: 100,
      }).spawn();
      const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
      const ready = await reader.read();
      assertStringIncludes(ready.value ?? "", '"ready":true');
      child.kill("SIGKILL");
      const status = await child.status;
      assertEquals(status.signal, "SIGKILL");
      await reader.cancel();
      await child.stderr.cancel();
      assertEquals(await recordOf(fx, epic.runId), before);
      const temp = await Deno.readTextFile(runPaths(epic.runId, { stateDir: fx.stateDir }).temp);
      assertStringIncludes(temp, "pending:");
    }
    const next = await updateRun(
      epic.runId,
      (r) => ({ ...r, decisions: [] }),
      fx.options(SESSION_A),
    );
    assertEquals(await recordOf(fx, epic.runId), next);
    const temp = await Deno.stat(runPaths(epic.runId, { stateDir: fx.stateDir }).temp).catch(() =>
      null
    );
    assertEquals(temp, null);
  }));

Deno.test("a process that dies holding the run lock does not block the next coordinator", () =>
  withDirectorFixture(async (fx) => {
    const [epic] = await twoRuns(fx);
    const child = driver(fx, { action: "hold-lock", threadId: SESSION_A, runId: epic.runId })
      .spawn();
    const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const first = await reader.read();
    assertStringIncludes(first.value ?? "", '"locked":true');
    child.kill("SIGKILL");
    const status = await child.status;
    assertEquals(status.signal, "SIGKILL");
    await reader.cancel();
    await child.stderr.cancel();
    const claimed = await claimAssignment(epic.runId, issue(2430), {
      ...fx.options(SESSION_A),
      lockWaitMs: 2_000,
    });
    assertEquals(claimed.key, "WebJamApps/web-jam-tools#2430");
    const resumed = await resumeRun(epic.runId, fx.options(SESSION_A));
    assertEquals(resumed.kind, "resumed");
  }));
