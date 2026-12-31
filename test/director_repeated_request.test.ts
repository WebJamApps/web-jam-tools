import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import type { RunRecord, RunScope, WorkerRef } from "../src/director/record.ts";
import {
  claimAssignment,
  recordQuestion,
  refreshPullRequestRun,
  resumeRun,
  startOrResumeRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import { resumeAndReconcile } from "../src/director/recovery.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { listRuns, publishRecord, runPaths, saveRecord } from "../src/director/store.ts";
import { urgentScopeFor } from "../src/director/urgent_selection.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";
import { orderedQueueSource, reviewTarget } from "./support/ordered_queue_fixture.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";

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
      const first = await startOrResumeRun(EPIC, fx.options(session));
      assert(first.kind === "resumed");
      assertEquals(first.record.runId, epic.runId);
      assertEquals(first.record.coordinator.sessionId, session);
      assertEquals(first.record.coordinator.generation, epic.coordinator.generation + 1);
      // The same message again finishes the same handoff and does not transfer it twice.
      const again = await startOrResumeRun(EPIC, fx.options(session));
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
    const newer = await startOrResumeRun(EPIC, fx.options(SESSION_B));
    assert(newer.kind === "resumed");
    await assertRejects(() => startOrResumeRun(EPIC, fx.options(SESSION_A)), Error, "not newer");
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
    const other = await startOrResumeRun({ ...EPIC, epic: 2400 }, fx.options(SESSION_A));
    assertEquals([other.kind, other.record.coordinator.generation], ["started", 1]);
    assertEquals(await saved(fx, prs.runId), prs);
  }));

Deno.test("a request for another target never continues a run", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    for (
      const [said, why] of [
        ["epic 2999", "names Epic 2999"],
        ["work on epic No.2999", "names Epic 2999"],
        ["work on WebJamApps/web-jam-tools/issues/2999", "names Epic 2999"],
        ["urgent web-jam-tools", "contradicts"],
        ["prs web-jam-tools", "contradicts"],
      ]
    ) {
      await fx.invocation(SESSION_A, said);
      await assertRejects(
        () => startOrResumeRun(EPIC, fx.options(SESSION_A)),
        Error,
        why,
        said,
      );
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
        "please check the status of epic 2352",
        "can you give an update on epic 2352?",
        "Helium epic 2352 - do not start",
        "work on epic 2352 but do not start yet",
        "do a status check on epic 2352",
        "Helium epic 2352, please hold",
        "yesterday I typed `$director epic 2352`",
      ]
    ) {
      await fx.invocation(SESSION_A, said);
      for (const begin of [startOrResumeRun, startRun]) {
        const error = await assertRejects(() => begin(EPIC, options), Error, undefined, said);
        assert(error.message.includes("Nothing was started"), error.message);
      }
    }
    assertEquals(await saved(fx, epic.runId), epic);
    for (
      const said of [
        "can you work on epic 2352?",
        "epic 2352, then tell me the status",
        "work on epic 2352 and report progress",
        "start epic 2352, but do not work on more than 2 issues at a time",
        "resume epic 2352",
      ]
    ) {
      await fx.invocation(SESSION_A, said);
      assertEquals((await startOrResumeRun(EPIC, options)).kind, "resumed", said);
    }
    const before = await saved(fx, epic.runId);
    await fx.invocation(SESSION_A, "epic 2352 once more");
    await fx.human(SESSION_A, "Please stop this run");
    await assertRejects(() => startOrResumeRun(EPIC, options), Error, "cancelled");
    assertEquals(await saved(fx, epic.runId), before);
  }));

/** Requests that ask for no work on the Epic, and requests that do, by what tells them apart. */
const UNCLEAR = [
  "do not run epic 2352",
  "please do not restart epic 2352",
  "Can you get me the current status of epic 2352?",
  "do you know the status of epic 2352",
  "will epic 2352 run tonight",
  "put epic 2352 on hold",
  "start cancelling epic 2352",
  "work on epic 2352, but don't start it yet",
  "epic 2352 in web-jam-tools status",
  "epic 2352 in web-jam-tools is on hold",
  "work on epic 2352, do not start any work yet",
  "work on epic 2352, do not start a run",
  "start epic 2352, scratch that",
  "work on epic No.2999",
  "work on WebJamApps/web-jam-tools/issues/2999",
  "work on epic 2352, skip issue #2352",
  "work on the Helium epic, exclude #2352",
  "work on the Helium epic, wait until I am back",
  "hi",
  "please",
  "yes",
  "please run the tests",
];
const CLEAR = [
  "please work on the status page epic 2352",
  "work on the reviews epic 2352",
  "can you work on epic 2352?",
  "resume epic 2352",
  "please resume epic 2352",
  "work on the Helium epic",
  "work on the Codex epic",
  "work on the Antigravity epic",
  "work on the Helium epic, do not use Gemini",
  "work on epic 2352, skip issue #2386",
  "work on epic No.2352",
  "work on WebJamApps/web-jam-tools/issues/2352",
  "work on epic 2352, do not work on more than 2 issues at a time",
];

Deno.test("an unclear request creates no run and takes none over, and a clear one does both", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    for (const said of UNCLEAR) {
      await fx.invocation(SESSION_A, said);
      await assertRejects(
        () => startOrResumeRun(EPIC, options),
        Error,
        "Nothing was started",
        said,
      );
    }
    assertEquals(await listRuns(options), []);
    // Whether a run matches does not change how the words are read.
    for (const said of CLEAR) {
      await fx.invocation(SESSION_A, said);
      const { kind, record } = await startOrResumeRun(EPIC, options);
      assertEquals(kind, "started", said);
      await saveRecord({ ...record, status: "complete" }, options);
    }
    const { epic } = await twoRuns(fx);
    await fx.session(SESSION_B);
    for (const said of UNCLEAR) {
      await fx.invocation(SESSION_B, said);
      await assertRejects(
        () => startOrResumeRun(EPIC, fx.options(SESSION_B)),
        Error,
        "Nothing was started",
      );
    }
    assertEquals(await saved(fx, epic.runId), epic);
    for (const said of CLEAR) {
      await fx.invocation(SESSION_B, said);
      const { kind, record } = await startOrResumeRun(EPIC, fx.options(SESSION_B));
      assertEquals([kind, record.runId], ["resumed", epic.runId], said);
    }
  }));

Deno.test("two sessions that ask at once leave one owner, the one that asked last", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    const now = Date.now();
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_A, "epic 2352 from here", new Date(now + 1000));
    await fx.invocation(SESSION_B, "epic 2352 from there", new Date(now + 2000));
    const results = await Promise.allSettled([
      startOrResumeRun(EPIC, fx.options(SESSION_A)),
      startOrResumeRun(EPIC, fx.options(SESSION_B)),
    ]);
    assertEquals(results[1].status, "fulfilled");
    const { coordinator, previousCoordinators } = await saved(fx, epic.runId);
    assertEquals(coordinator.sessionId, SESSION_B);
    // The earlier request may have had its turn first, but it never takes the run back.
    assertEquals(previousCoordinators.length, results[0].status === "fulfilled" ? 2 : 1);
    await assertRejects(() => startOrResumeRun(EPIC, fx.options(SESSION_A)), Error, "not newer");
  }));

Deno.test("a start command never moves a run that a resume request does not name", () =>
  withDirectorFixture(async (fx) => {
    const { epic, prs } = await twoRuns(fx);
    await fx.session(SESSION_B);
    for (
      const said of [
        "resume",
        "please resume",
        "continue the run",
        `resume ${prs.runId}`,
        `resume ${epic.runId}`,
        `I want to resume ${prs.runId}`,
        `continue run ${prs.runId}`,
        `work on epic 2352 in ${prs.runId}`,
      ]
    ) {
      await fx.invocation(SESSION_B, said);
      for (
        const args of [["start-epic", REPO, "2352", "Helium"], ["start-prs", REPO, "PRs"]]
      ) {
        await assertRejects(
          () => directorCommand(args, { director: fx.options(SESSION_B), pullRequests: NO_PRS }),
          Error,
          undefined,
          `${args[0]} for "${said}"`,
        );
      }
    }
    assertEquals([await saved(fx, epic.runId), await saved(fx, prs.runId)], [epic, prs]);
    // The named run still resumes.
    await fx.invocation(SESSION_B, `resume ${prs.runId}`);
    assertEquals((await resumeRun(prs.runId, fx.options(SESSION_B))).kind, "resumed");
    assertEquals(await saved(fx, epic.runId), epic);
  }));

Deno.test("a request takes over only when it is provably newer than the owner's", () =>
  withDirectorFixture(async (fx) => {
    const { prs } = await twoRuns(fx);
    const unknown = structuredClone(prs);
    delete unknown.coordinator.invocation;
    await saveRecord(unknown, fx.options(SESSION_A));
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "prs web-jam-tools", new Date(Date.now() - 2000));
    await assertRejects(
      () => startOrResumeRun(PRS, fx.options(SESSION_B)),
      Error,
      "does not say which request controls it",
    );
    assertEquals(await saved(fx, prs.runId), unknown);
  }));

for (const first of [SESSION_A, SESSION_B]) {
  Deno.test(`two first requests leave one run with the later one, ${first === SESSION_A ? "older" : "newer"} first`, () =>
    withDirectorFixture(async (fx) => {
      const now = Date.now();
      await fx.session(SESSION_A);
      await fx.session(SESSION_B);
      await fx.invocation(SESSION_A, "prs web-jam-tools", new Date(now + 1000));
      await fx.invocation(SESSION_B, "prs web-jam-tools", new Date(now + 2000));
      const command = (id: string) =>
        directorCommand(["start-prs", REPO, "PRs"], {
          director: fx.options(id),
          pullRequests: NO_PRS,
        });
      const order = first === SESSION_A ? [SESSION_A, SESSION_B] : [SESSION_B, SESSION_A];
      const results = await Promise.allSettled(order.map(command));
      const newer = results[order.indexOf(SESSION_B)];
      assertEquals(newer.status, "fulfilled", JSON.stringify(newer));
      const runs = await listRuns(fx.options(SESSION_B));
      assertEquals(runs.length, 1);
      assert("record" in runs[0] && runs[0].record);
      assertEquals(runs[0].record.coordinator.sessionId, SESSION_B);
      await assertRejects(() => command(SESSION_A), Error, "not newer");
    }));
}

Deno.test("a match that is unclear or unreadable starts and changes nothing", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    const options = fx.options(SESSION_A);
    const twin = { ...epic, runId: `${epic.runId.slice(0, -8)}0000abcd` };
    twin.scope = { ...EPIC, goal: "Neon" } as RunScope;
    await publishRecord(twin, options);
    await fx.invocation(SESSION_A, "epic 2352");
    const both = await assertRejects(
      () => startOrResumeRun(EPIC, options),
      Error,
      "Which work do you mean?",
    );
    assert(both.message.includes('"Helium"') && both.message.includes('"Neon"'), both.message);
    await Deno.writeTextFile(runPaths(twin.runId, options).state, "{");
    await assertRejects(() => startOrResumeRun(EPIC, options), Error, "cannot be read");
    assertEquals(await saved(fx, epic.runId), epic);
  }));

Deno.test("a completed run stays complete when its work is requested again", () =>
  withDirectorFixture(async (fx) => {
    const { epic } = await twoRuns(fx);
    const options = fx.options(SESSION_A);
    const done = { ...epic, status: "complete" as const };
    await saveRecord(done, options);
    await fx.invocation(SESSION_A, "epic 2352");
    const next = await startOrResumeRun(EPIC, options);
    assertEquals([next.kind, next.record.runId === epic.runId], ["started", false]);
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
    assertEquals((await startOrResumeRun(everything, options)).kind, "started");
    await fx.invocation(SESSION_B, link);
    const other = { ...scope, workerRestriction: ["Opus"] } as RunScope;
    await assertRejects(() => startOrResumeRun(other, options), Error);
    const continued = await startOrResumeRun(scope, options);
    assert(continued.kind === "resumed");
    assertEquals([continued.record.runId, continued.record.scope], [run.runId, scope]);
  }));

Deno.test("the installed command adds a verified order to a legacy PR run and retains it", () =>
  withDirectorFixture(async (fx) => {
    const { prs, epic } = await twoRuns(fx);
    const before = fx.options(SESSION_A);
    // A coordinator-written goal must not supply authority for an order.
    const legacy = await saved(fx, prs.runId);
    legacy.scope.goal = "oldest first";
    await saveRecord(legacy, before);
    const { source } = orderedQueueSource();
    await refreshPullRequestRun(prs.runId, source.pullRequests, before);
    await recordQuestion(prs.runId, {
      id: "hold-first",
      text: "Hold this PR?",
      from: `codex ${SESSION_A}`,
      holds: "pull-request",
      pullRequest: { repository: REPO, number: 1 },
      askedAt: new Date().toISOString(),
    }, before);
    await fx.session(SESSION_B);
    const options = fx.options(SESSION_B);
    const command = () =>
      directorCommand(["start-prs", REPO, "Other words"], {
        director: options,
        queueSource: source,
        recoveryInspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
      });
    // A goal is not evidence that Josh requested an order.
    await fx.invocation(SESSION_B, "prs Web Jam Tools");
    const unchanged = await command() as { kind: string; record: RunRecord };
    assertEquals(unchanged.record.scope, legacy.scope);
    await fx.invocation(SESSION_B, "prs web-jam-tools oldest first but do not start");
    const prior = await saved(fx, prs.runId);
    await assertRejects(command);
    assertEquals(await saved(fx, prs.runId), prior);
    await fx.invocation(SESSION_B, "prs web-jam-tools oldest first");
    const result = await command() as { kind: string; record: RunRecord };
    assertEquals([result.kind, result.record.runId], ["reconciled", prs.runId]);
    assertEquals(result.record.scope.goal, "oldest first");
    assertEquals(result.record.scope.kind === "prs" && result.record.scope.order, "oldest-first");
    assertEquals(result.record.pendingQuestions[0].id, "hold-first");
    const queue = await refreshReviewQueue(prs.runId, source, undefined, options);
    assertEquals(queue.items.map((item) => item.number), [1, 2, 3]);
    assertEquals(queue.items[0].action, "blocked");
    await assertRejects(
      () => preparePrHandoff(prs.runId, reviewTarget(3), source, options),
      Error,
      "oldest eligible",
    );
    const handoff = await preparePrHandoff(prs.runId, reviewTarget(2), source, options);
    assertEquals(handoff.key, `pr:${REPO}#2`);
    await fx.invocation(SESSION_B, `resume ${prs.runId}`);
    const resumed = await directorCommand(["resume", prs.runId], {
      director: options,
      queueSource: source,
      recoveryInspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
    }) as { record: RunRecord };
    assertEquals(resumed.record.scope.kind === "prs" && resumed.record.scope.order, "oldest-first");
    assertEquals(
      (await refreshReviewQueue(prs.runId, source, undefined, options)).items.map((item) =>
        item.number
      ),
      [1, 2, 3],
    );
    await fx.invocation(SESSION_B, "prs web-jam-tools");
    await assertRejects(command, Error, "Which order do you want?");
    assertEquals(await saved(fx, epic.runId), epic);
  }));

Deno.test("legacy order is not adopted from an older request or unverifiable history", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools", "2026-12-20T12:00:00Z");
    const run = await startRun(PRS, fx.options(SESSION_A));
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "prs web-jam-tools oldest first", "2026-12-20T11:00:00Z");
    const ordered: RunScope = { ...PRS, order: "oldest-first" };
    await assertRejects(() => startOrResumeRun(ordered, fx.options(SESSION_B)), Error, "not newer");
    assertEquals(await saved(fx, run.runId), run);
    const legacy = await saved(fx, run.runId);
    delete legacy.coordinator.invocation;
    await saveRecord(legacy, fx.options(SESSION_A));
    await fx.invocation(SESSION_B, "prs web-jam-tools oldest first", "2026-12-20T13:00:00Z");
    await assertRejects(
      () => startOrResumeRun(ordered, fx.options(SESSION_B)),
      Error,
      "does not say which request controls it",
    );
    assertEquals(await saved(fx, run.runId), legacy);
  }));

Deno.test("adding legacy order preserves the existing PR assignment and checkout", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const before = fx.options(SESSION_A);
    const run = await startRun(PRS, before);
    const { source } = orderedQueueSource();
    await preparePrHandoff(run.runId, reviewTarget(3), source, before);
    const original = (await saved(fx, run.runId)).assignments[0];
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "prs web-jam-tools oldest first");
    const result = await directorCommand(["start-prs", REPO, "PRs"], {
      director: fx.options(SESSION_B),
      queueSource: source,
      recoveryInspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
    }) as { record: RunRecord };
    assertEquals(result.record.runId, run.runId);
    assertEquals(result.record.assignments.length, 1);
    const kept = result.record.assignments[0];
    assertEquals([kept.key, kept.worker, kept.worktree, kept.handoffs], [
      original.key,
      original.worker,
      original.worktree,
      original.handoffs,
    ]);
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
  { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
  { tool: "agy", model: "claude-sonnet-5-5-high", effort: "high" },
  { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
] as WorkerRef[];

for (const worker of WORKERS) {
  Deno.test(`a repeated request keeps a running ${worker.tool} worker, also after an interrupted handoff`, () =>
    withDirectorFixture(async (fx) => {
      const limits = {
        readAllowanceBalances: () =>
          Promise.resolve({
            codex: [0.9],
            "claude-code": [0.9, 0.9],
            "agy-claude-gpt": [0.9, 0.9],
          }),
        allowanceMinimums: { codex: 0.1, "claude-code": 0.1, "agy-claude-gpt": 0.1 },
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
      await startOrResumeRun(EPIC, { ...options, markRecovery: true });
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

      const result = await resumeAndReconcile(epic.runId, sources, options);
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

const LINK = "https://github.com/WebJamApps/web-jam-tools/issues?q=is%3Aissue+state%3Aopen+" +
  "label%3AOpus+field.priority%3AUrgent";
for (
  const [name, said, args] of [
    ["Epic", "epic 2352", ["start-epic", REPO, "2352", "Helium"]],
    ["Urgent queue", "urgent web-jam-tools", ["start-urgent", REPO, "Urgent issues"]],
    ["filtered Urgent queue", LINK, ["start-urgent", REPO, "Opus issues"]],
  ] as const
) {
  Deno.test(`the installed command continues a repeated ${name} with its own saved plan`, () =>
    withDirectorFixture(async (fx) => {
      const command = (id: string, words: readonly string[], assessmentInput?: unknown) =>
        directorCommand([...words], {
          director: fx.options(id, {
            readNativeListing: () => Promise.resolve({ "/root": "running" as const }),
          }),
          discover: async (scope) => {
            const epicScope = { kind: "epic", ref: { repo: REPO, number: 2352 } } as const;
            const found = await discoverFixture(epicScope);
            const only = scope.kind === "epic" ? found.issues.filter((issue) => issue.epic) : [];
            const none = { children: [], dependencyClear: [] };
            return { ...found, ...none, selected: only, issues: only };
          },
          queueSource: {
            pullRequests: NO_PRS,
            inspect: () => Promise.reject(new Error("unexpected")),
          },
          recoveryInspect: () => Promise.reject(new Error("unexpected")),
          reviewRanks: () => Promise.resolve({ terra: 1, astra: 2 }),
          planSource: {
            nativeWorkers: () => Promise.resolve([]),
            inspect: () => Promise.resolve("clean" as const),
            capacities: () => {
              const unknown = { status: "unknown" as const, remaining: [] };
              return Promise.resolve({
                codex: { status: "available" as const, remaining: [0.9] },
                "claude-code": unknown,
                "agy-gemini": unknown,
                "agy-claude-gpt": unknown,
              });
            },
          },
          assessmentInput,
        });
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, said);
      const { runId } = await command(SESSION_A, args) as RunRecord;
      await fx.session(SESSION_B);
      await fx.invocation(SESSION_B, said);
      // The new session owns the run, and it makes its own plan before any work starts.
      await assertRejects(() => command(SESSION_B, args), Error, "Current planning judgments");
      const held = await saved(fx, runId);
      assertEquals([held.coordinator.sessionId, held.coordinator.generation], [SESSION_B, 2]);
      assert(held.recoveryPending);
      const challenge = await command(SESSION_B, ["challenge-plan", runId]) as {
        digest: string;
      };
      await command(SESSION_B, ["attest-plan", runId], {
        digest: challenge.digest,
        places: 1,
        minimums: {},
        choices: [],
      });
      const result = await command(SESSION_B, args) as { kind: string; record: RunRecord };
      assertEquals([result.kind, result.record.runId], ["reconciled", runId]);
      assertEquals(result.record.coordinator.generation, 2);
      assertEquals(result.record.recoveryPending, undefined);
      assertEquals((await listRuns(fx.options(SESSION_B))).length, 1);
    }));
}
