import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import type { RunRecord, RunScope } from "../src/director/record.ts";
import { resumeRun, startRun, updateRun } from "../src/director/run.ts";
import { listRuns } from "../src/director/store.ts";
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
