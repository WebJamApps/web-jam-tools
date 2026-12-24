import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import type { RunRecord, RunScope, WorkerRef } from "../src/director/record.ts";
import { claimAssignment, resumeRun, startRun, updateRun } from "../src/director/run.ts";
import { resumeAndReconcile } from "../src/director/recovery.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { listRuns, publishRecord, runPaths, saveRecord } from "../src/director/store.ts";
import { urgentScopeFor } from "../src/director/urgent_selection.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

const REPO = "WebJamApps/web-jam-tools";
const EPIC: RunScope = { kind: "epic", repository: REPO, epic: 2352, goal: "Helium" };
const PRS: RunScope = { kind: "prs", repository: REPO, goal: "PRs" };
const NO_PRS = {
  open: () => Promise.resolve([]),
  read: () => Promise.reject(new Error("unexpected")),
  baseTip: () => Promise.reject(new Error("unexpected")),
};
type Fixture = Parameters<Parameters<typeof withDirectorFixture>[0]>[0];

/** A Helium Epic run and a pull request run in the same repository, both from session A. */
async function twoRuns(fx: Fixture) {
  await fx.session(SESSION_A);
  await fx.invocation(SESSION_A, "epic 2352");
  const epic = await startRun(EPIC, fx.options(SESSION_A));
  await fx.invocation(SESSION_A, "prs web-jam-tools");
  const prs = await startRun(PRS, fx.options(SESSION_A));
  return { epic, prs };
}

async function saved(fx: Fixture, runId: string): Promise<RunRecord> {
  const run = (await listRuns(fx.options(SESSION_A))).find((item) => item.runId === runId);
  assert(run && "record" in run && run.record);
  return run.record;
}

for (const session of [SESSION_A, SESSION_B]) {
  const where = session === SESSION_A ? "the same session" : "a new session";
  Deno.test(`a repeated Epic request in ${where} continues only that Epic's run`, () =>
    withDirectorFixture(async (fx) => {
      const { epic, prs } = await twoRuns(fx);
      if (session === SESSION_B) await fx.session(SESSION_B);
      await fx.invocation(session, "work on epic 2352 in web-jam-tools");
      const first = await resumeRun(EPIC, fx.options(session));
      assert(first.kind === "resumed");
      assertEquals(first.record.runId, epic.runId);
      assertEquals(first.record.coordinator.sessionId, session);
      assertEquals(first.record.coordinator.generation, epic.coordinator.generation + 1);
      // The same message again finishes the same handoff and does not transfer it twice.
      const again = await resumeRun(EPIC, fx.options(session));
      assert(again.kind === "resumed");
      assertEquals(again.record.coordinator.generation, epic.coordinator.generation + 1);
      assertEquals(await saved(fx, prs.runId), prs);
      assertEquals((await listRuns(fx.options(session))).length, 2);
    }));
}

Deno.test("the newest repeated request keeps control in whichever order the sessions run", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    await fx.invocation(SESSION_A, "epic 2352 again");
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "epic 2352 please");
    const newer = await resumeRun(EPIC, fx.options(SESSION_B));
    assert(newer.kind === "resumed");
    await assertRejects(() => resumeRun(EPIC, fx.options(SESSION_A)), Error, "not newer");
    const record = await saved(fx, epic.runId);
    assertEquals(record.coordinator.sessionId, SESSION_B);
    // The session that lost the run can no longer change it.
    await assertRejects(
      () => updateRun(epic.runId, (run) => run, fx.options(SESSION_A)),
      Error,
      "is coordinated by session",
    );
  }));

Deno.test("a request with no unfinished match leaves the other runs alone", () =>
  withDirectorFixture(async (fx) => {
    const { prs } = await twoRuns(fx);
    await fx.invocation(SESSION_A, "epic 2400");
    assertEquals(await resumeRun({ ...EPIC, epic: 2400 }, fx.options(SESSION_A)), { kind: "none" });
    assertEquals(await saved(fx, prs.runId), prs);
  }));

Deno.test("a request for another target never continues a run", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    for (const said of ["epic 2999", "urgent web-jam-tools", "prs web-jam-tools"]) {
      await fx.invocation(SESSION_A, said);
      await assertRejects(() => resumeRun(EPIC, fx.options(SESSION_A)), Error, "contradicts", said);
    }
    assertEquals(await saved(fx, epic.runId), epic);
  }));

Deno.test("a question, a stop request, a quotation or a cancelled call leaves the run alone", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    const options = fx.options(SESSION_A);
    for (
      const said of [
        "is epic 2352 still running?",
        "what is the status of epic 2352",
        "can you tell me what is left on epic 2352",
        "epic 2352 status",
        "epic 2352?",
        "stop epic 2352",
        "please don't start epic 2352",
        "yesterday I typed `$director epic 2352`",
      ]
    ) {
      await fx.invocation(SESSION_A, said);
      for (const begin of [resumeRun, startRun]) {
        const error = await assertRejects(() => begin(EPIC, options), Error, undefined, said);
        assert(/question|contradicts/.test(error.message), error.message);
      }
    }
    assertEquals(await saved(fx, epic.runId), epic);
    for (const said of ["can you work on epic 2352?", "epic 2352, then tell me the status"]) {
      await fx.invocation(SESSION_A, said);
      assertEquals((await resumeRun(EPIC, options)).kind, "resumed", said);
    }
    const before = await saved(fx, epic.runId);
    await fx.invocation(SESSION_A, "epic 2352 once more");
    await fx.human(SESSION_A, "Please stop this run");
    await assertRejects(() => resumeRun(EPIC, options), Error, "cancelled");
    assertEquals(await saved(fx, epic.runId), before);
  }));

Deno.test("two sessions that ask at once leave one owner, the one that asked last", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    const now = Date.now();
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_A, "epic 2352 from here", new Date(now + 1000));
    await fx.invocation(SESSION_B, "epic 2352 from there", new Date(now + 2000));
    const results = await Promise.allSettled([
      resumeRun(EPIC, fx.options(SESSION_A)),
      resumeRun(EPIC, fx.options(SESSION_B)),
    ]);
    assertEquals(results[1].status, "fulfilled");
    const { coordinator, previousCoordinators } = await saved(fx, epic.runId);
    assertEquals(coordinator.sessionId, SESSION_B);
    // The earlier request may have had its turn first, but it never takes the run back.
    assertEquals(previousCoordinators.length, results[0].status === "fulfilled" ? 2 : 1);
    await assertRejects(() => resumeRun(EPIC, fx.options(SESSION_A)), Error, "not newer");
  }));

Deno.test("a match that is unclear or unreadable starts and changes nothing", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    const options = fx.options(SESSION_A);
    const twin = { ...epic, runId: `${epic.runId.slice(0, -8)}0000abcd` };
    twin.scope = { ...EPIC, goal: "Neon" } as RunScope;
    await publishRecord(twin, options);
    await fx.invocation(SESSION_A, "epic 2352");
    const both = await assertRejects(
      () => resumeRun(EPIC, options),
      Error,
      "Which work do you mean?",
    );
    assert(both.message.includes('"Helium"') && both.message.includes('"Neon"'), both.message);
    await Deno.writeTextFile(runPaths(twin.runId, options).state, "{");
    await assertRejects(() => resumeRun(EPIC, options), Error, "cannot be read");
    assertEquals(await saved(fx, epic.runId), epic);
  }));

Deno.test("a completed run stays complete when its work is requested again", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    const options = fx.options(SESSION_A);
    const done = { ...epic, status: "complete" as const };
    await saveRecord(done, options);
    await fx.invocation(SESSION_A, "epic 2352");
    assertEquals(await resumeRun(EPIC, options), { kind: "none" });
    assertEquals((await startRun(EPIC, options)).runId === epic.runId, false);
    assertEquals(await saved(fx, epic.runId), done);
  }));

Deno.test("a filtered Urgent queue continues only with the same filter and workers", () =>
  withDirectorFixture(async (fx) => {
    const link = "https://github.com/WebJamApps/web-jam-tools/issues?q=is%3Aissue+state%3Aopen+" +
      "label%3AOpus+field.priority%3AUrgent";
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, link);
    const scope = urgentScopeFor(REPO, "Opus issues", link);
    const run = await startRun(scope, fx.options(SESSION_A));
    await fx.session(SESSION_B);
    const options = fx.options(SESSION_B);
    await fx.invocation(SESSION_B, "urgent web-jam-tools");
    const everything: RunScope = { kind: "urgent", repository: REPO, goal: "All" };
    assertEquals(await resumeRun(everything, options), { kind: "none" });
    await fx.invocation(SESSION_B, link);
    const other = { ...scope, workerRestriction: ["Opus"] } as RunScope;
    await assertRejects(() => resumeRun(other, options), Error);
    const continued = await resumeRun(scope, options);
    assert(continued.kind === "resumed");
    assertEquals([continued.record.runId, continued.record.scope], [run.runId, scope]);
  }));

Deno.test("the installed command continues a repeated pull request list and asks about a new order", () =>
  withDirectorFixture(async (fx) => {
    const { prs, epic } = await twoRuns(fx);
    await fx.session(SESSION_B);
    const command = () =>
      directorCommand(["start-prs", REPO, "Other words"], {
        director: fx.options(SESSION_B),
        pullRequests: NO_PRS,
      });
    await fx.invocation(SESSION_B, "prs web-jam-tools oldest first");
    await assertRejects(command, Error, "Which order do you want?");
    assertEquals(await saved(fx, prs.runId), prs);
    await fx.invocation(SESSION_B, "prs Web Jam Tools");
    const result = await command() as { kind: string; record: RunRecord };
    assertEquals([result.kind, result.record.runId], ["reconciled", prs.runId]);
    assertEquals(result.record.scope.goal, "PRs");
    assertEquals(await saved(fx, epic.runId), epic);
  }));

const PLAN = {
  places: 1,
  active: [],
  manual: [],
  choices: {},
  contributors: {},
  reviewerSlots: {},
};
const WORKERS = [
  { tool: "claude-code", model: "claude-opus-5-5", effort: "high", ultracode: false },
  { tool: "agy", model: "claude-sonnet-5-5-high", effort: "high" },
  { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
] as WorkerRef[];

for (const worker of WORKERS) {
  Deno.test(`a repeated request keeps a running ${worker.tool} worker, also after an interrupted handoff`, () =>
    withDirectorFixture(async (fx) => {
      const limits = {
        readAllowanceBalances: () =>
          Promise.resolve({ codex: [0.9], claude: [0.9], "agy-claude-gpt": [0.9] }),
        allowanceMinimums: { codex: 0.1, claude: 0.1, "agy-claude-gpt": 0.1 },
      };
      const { epic, prs } = await twoRuns(fx);
      await fx.invocation(SESSION_A, `resume ${epic.runId}`);
      const before = fx.options(SESSION_A, limits);
      await resumeRun(epic.runId, before);
      const work = { repository: REPO, number: 2355, skill: "work-issue" as const, worker };
      await claimAssignment(epic.runId, work, before);
      const { assignments, coordinator } = await saved(fx, epic.runId);

      await fx.session(SESSION_B);
      await fx.invocation(SESSION_B, "epic 2352");
      const options = fx.options(SESSION_B, limits);
      const sources = {
        discover: discoverFixture,
        plan: () => Promise.resolve(PLAN),
        queue: { pullRequests: NO_PRS, inspect: () => Promise.reject(new Error("unexpected")) },
        inspect: () => Promise.resolve({ worker: "running" as const, worktree: "none" as const }),
      };
      // Interrupted just after the new owner was saved: no new work starts until it is finished.
      await assertRejects(() => resumeAndReconcile(EPIC, {}, options));
      const cut = await saved(fx, epic.runId);
      assertEquals(cut.coordinator.sessionId, SESSION_B);
      assertEquals(cut.coordinator.generation, coordinator.generation + 1);
      assert(cut.recoveryPending);
      const more = { ...work, number: 2356 };
      await assertRejects(
        () => claimAssignment(epic.runId, more, options),
        Error,
        "reconciliation",
      );

      const result = await resumeAndReconcile(EPIC, sources, options);
      assert(result.kind === "reconciled");
      assertEquals(result.record.coordinator, cut.coordinator);
      assertEquals(result.record.recoveryPending, undefined);
      assertEquals(result.assignments.map((item) => item.worker), ["running"]);
      // The same worker keeps the same assignment, and no second one can take it.
      assertEquals(result.record.assignments.length, 1);
      const [kept] = result.record.assignments, [original] = assignments;
      assertEquals([kept.key, kept.worker, kept.handoffs], [
        original.key,
        original.worker,
        original.handoffs,
      ]);
      await assertRejects(() => claimAssignment(epic.runId, work, options));
      await assertRejects(() => claimAssignment(epic.runId, more, before));
      assertEquals(await saved(fx, prs.runId), prs);
    }));
}
