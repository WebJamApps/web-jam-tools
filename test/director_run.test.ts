import { assertCallerLoss } from "./support/director_caller_loss.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { DirectorRefusal, type RefusalKind } from "../src/director/identity.ts";
import {
  activeAssignment,
  approvalApplies,
  type HandoffRequest,
  type RunRecord,
  type RunScope,
} from "../src/director/record.ts";
import {
  claimAssignment,
  completeIssueRun,
  finishAssignment,
  recordApproval,
  recordAssignmentProgress,
  recordOutcome,
  recordQuestion,
  resumeRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import type { DiscoveryProducer } from "../src/director/discovery_seam.ts";
import {
  directorStateDir,
  listRuns,
  newRunId,
  readRun,
  runPaths,
  saveRecord,
  withFileLock,
} from "../src/director/store.ts";

const completedDiscovery: DiscoveryProducer = (scope) => {
  const root = scope.kind === "epic"
    ? [{
      ref: scope.ref,
      title: "Epic",
      body: "",
      state: "open" as const,
      epic: true,
      priority: null,
      labels: [],
    }]
    : [];
  return Promise.resolve({
    selected: root,
    issues: root,
    children: [],
    dependencies: [],
    dependencyClear: [],
    cycles: [],
    unverified: [],
    selectedComplete: true,
  });
};
const emptyQueue = { inspect: () => Promise.reject(new Error("unexpected PR read")) };
import {
  ASTRA_AUTHOR,
  type DirectorFixture,
  EPIC_SCOPE,
  FIXTURE_ROSTER,
  SESSION_A,
  SESSION_B,
  snapshot,
  URGENT_SCOPE,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const KEY = "WebJamApps/web-jam-tools#2353";
const OPUS: HandoffRequest = {
  repository: "WebJamApps/web-jam-tools",
  number: 2353,
  skill: "work-issue",
  worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "xhigh", ultracode: true },
};

async function refused(
  promise: () => Promise<unknown>,
  kind: RefusalKind,
  includes: string,
): Promise<void> {
  const error = await assertRejects(promise, DirectorRefusal, includes);
  assertEquals((error as DirectorRefusal).kind, kind);
}

async function started(
  fx: DirectorFixture,
  id = SESSION_A,
  scope: RunScope = EPIC_SCOPE,
): Promise<RunRecord> {
  await fx.session(id);
  return await startRun(scope, fx.options(id));
}

async function mode(path: string): Promise<number> {
  return (await Deno.stat(path)).mode! & 0o777;
}

async function recordOf(fx: DirectorFixture, runId: string): Promise<RunRecord> {
  const read = await readRun(runId, { stateDir: fx.stateDir });
  assert("record" in read, JSON.stringify(read));
  return read.record;
}

Deno.test("a started run is saved privately as one complete record", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    const paths = runPaths(record.runId, { stateDir: fx.stateDir });
    assertEquals(await recordOf(fx, record.runId), record);
    assertEquals(record.coordinator.sessionId, SESSION_A);
    assertEquals(record.coordinator.author, ASTRA_AUTHOR);
    assertEquals(await mode(paths.state), 0o600);
    assertEquals(await mode(paths.lock), 0o600);
    assertEquals(await mode(paths.dir), 0o700);
    assertEquals(await mode(join(fx.stateDir, "runs")), 0o700);
    await assertRejects(() => Deno.stat(paths.temp), Deno.errors.NotFound);
    assertEquals((await listRuns({ stateDir: fx.stateDir })).length, 1);
  }));

Deno.test("the record lives under ~/.local/state and needs HOME to find it", () => {
  assertEquals(
    directorStateDir({ env: (name) => (name === "HOME" ? "/home/someone" : undefined) }),
    "/home/someone/.local/state/web-jam-tools/director",
  );
  assertThrows(() => directorStateDir({ env: () => undefined }), Error, "HOME is unset");
  assert(/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/.test(newRunId(new Date("2026-12-18T09:00:00Z"))));
  assertEquals(newRunId(new Date("2026-12-18T09:00:00.123Z")).slice(0, 16), "20261218T090000Z");
  assertThrows(() => runPaths("../escape"), Error, "Not a Director run id");
});

Deno.test("refused coordinators leave the state folder untouched", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    const before = await snapshot(fx.stateDir);
    await fx.session(SESSION_B, { model: "gpt-6.2-sol" });
    await refused(() => startRun(URGENT_SCOPE, fx.options(SESSION_B)), "ineligible", "may not");
    await refused(() => resumeRun(undefined, fx.options(SESSION_B)), "ineligible", "may not");
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_B)),
      "ineligible",
      "may not",
    );
    await refused(
      () => updateRun(record.runId, (r) => r, fx.options(SESSION_B)),
      "ineligible",
      "may not",
    );
    delete fx.env(SESSION_A).CODEX_THREAD_ID;
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_A)),
      "missing",
      "CODEX_THREAD_ID",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("a coordinator whose model changes mid-run can no longer change it", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    const before = await snapshot(fx.stateDir);
    await fx.switchModel(SESSION_A, "gpt-6.2-sol");
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_A)),
      "ineligible",
      "GPT-6.2 Sol",
    );
    await refused(
      () => resumeRun(record.runId, fx.options(SESSION_A)),
      "ineligible",
      "GPT-6.2 Sol",
    );
    assertEquals(await snapshot(fx.stateDir), before);
    await fx.switchModel(SESSION_A, "gpt-6.3-astra");
    assertEquals((await claimAssignment(record.runId, OPUS, fx.options(SESSION_A))).key, KEY);
  }));

Deno.test("identity is checked again after waiting for the run lock", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    let release!: () => void;
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => locked = resolve);
    const gate = new Promise<void>((resolve) => release = resolve);
    const holder = withFileLock(runPaths(epic.runId, fx.options(SESSION_A)).lock, async () => {
      locked();
      await gate;
    }, fx.options(SESSION_A));
    await ready;
    let verified!: () => void;
    const startedCheck = new Promise<void>((resolve) => verified = resolve);
    const pending = claimAssignment(
      epic.runId,
      OPUS,
      fx.options(SESSION_A, {
        readRoster: () => {
          verified();
          return Promise.resolve([...FIXTURE_ROSTER]);
        },
      }),
    );
    await startedCheck;
    await fx.switchModel(SESSION_A, "gpt-6.2-sol");
    // Listen before releasing the lock, or a quick refusal arrives with nothing waiting for it.
    const refusal = refused(() => pending, "ineligible", "may not coordinate");
    release();
    await holder;
    await refusal;
    assertEquals((await recordOf(fx, epic.runId)).assignments.length, 0);
  }));

Deno.test({
  name: "a verified caller losing its CLI before the run lock cannot resume",
  ignore: Deno.build.os !== "linux",
  fn: () =>
    withDirectorFixture(async (fx) => {
      const run = await started(fx);
      await fx.invocation(SESSION_A, "resume " + run.runId);
      await assertCallerLoss(fx, run.runId, { kind: "resume" });
    }),
});

Deno.test("changed caller evidence is refused under the run lock without changing saved work", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await recordOf(fx, epic.runId);
    let checks = 0;
    await refused(
      () =>
        claimAssignment(
          epic.runId,
          OPUS,
          fx.options(SESSION_A, {
            readCallerAncestry: () =>
              Promise.resolve(++checks === 1 ? ["bash", "codex"] : ["bash", "codex", "codex"]),
          }),
        ),
      "ineligible",
      "direct Codex",
    );
    assertEquals(checks, 2);
    assertEquals(await recordOf(fx, epic.runId), before);
  }));

Deno.test("one coordinator per run: another session changes nothing until it resumes", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    await fx.session(SESSION_B);
    const before = await snapshot(fx.stateDir);
    await refused(
      () => updateRun(record.runId, (r) => r, fx.options(SESSION_B)),
      "conflict",
      "takes it over only through $director resume",
    );
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_B)),
      "conflict",
      `coordinated by session ${SESSION_A}`,
    );
    assertEquals(await snapshot(fx.stateDir), before);

    await fx.invocation(SESSION_B, "resume");
    const resumed = await resumeRun(undefined, fx.options(SESSION_B));
    assert(resumed.kind === "resumed");
    assertEquals(resumed.previousCoordinator?.sessionId, SESSION_A);
    assertEquals(resumed.record.coordinator.sessionId, SESSION_B);
    assertEquals(resumed.record.coordinator.generation, 2);
    assertEquals(resumed.record.previousCoordinators[0].sessionId, SESSION_A);
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_A)),
      "conflict",
      `coordinated by session ${SESSION_B}`,
    );
    assertEquals((await claimAssignment(record.runId, OPUS, fx.options(SESSION_B))).key, KEY);
  }));

Deno.test("resume picks the one unfinished run, asks among several, and says when there is none", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    assertEquals(await resumeRun(undefined, fx.options(SESSION_A)), { kind: "none" });
    const epic = await startRun(EPIC_SCOPE, fx.options(SESSION_A));
    const same = await resumeRun(undefined, fx.options(SESSION_A));
    assert(same.kind === "resumed");
    assertEquals(same.record, epic);
    assertEquals(same.previousCoordinator, undefined);

    await fx.invocation(SESSION_A, "work on urgent issues");
    const urgent = await startRun(URGENT_SCOPE, fx.options(SESSION_A));
    await fx.invocation(SESSION_A, "resume");
    const choice = await resumeRun(undefined, fx.options(SESSION_A));
    assert(choice.kind === "choose");
    assertEquals(
      choice.candidates.map((c) => [c.runId, c.repository, c.goal]).sort(),
      [
        [epic.runId, EPIC_SCOPE.repository, EPIC_SCOPE.goal],
        [urgent.runId, URGENT_SCOPE.repository, URGENT_SCOPE.goal],
      ].sort(),
    );

    await fx.invocation(SESSION_A, `resume ${urgent.runId}`);
    await resumeRun(urgent.runId, fx.options(SESSION_A));
    await completeIssueRun(
      urgent.runId,
      completedDiscovery,
      emptyQueue,
      () => Promise.resolve(true),
      fx.options(SESSION_A),
    );
    await fx.invocation(SESSION_A, "resume");
    const one = await resumeRun(undefined, fx.options(SESSION_A));
    assert(one.kind === "resumed" && one.record.runId === epic.runId);
    await refused(() => resumeRun(urgent.runId, fx.options(SESSION_A)), "conflict", "is complete");
    await refused(
      () => updateRun(urgent.runId, (r) => r, fx.options(SESSION_A)),
      "conflict",
      "is complete",
    );

    await updateRun(epic.runId, (r) => ({ ...r, status: "paused" }), fx.options(SESSION_A));
    const reopened = await resumeRun(epic.runId, fx.options(SESSION_A));
    assert(reopened.kind === "resumed" && reopened.record.status === "active");
  }));

Deno.test("an unreadable run is offered for a decision, never resumed or ignored", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    const paths = runPaths(record.runId, { stateDir: fx.stateDir });
    await Deno.writeTextFile(paths.state, '{"schema":1,');
    const choice = await resumeRun(undefined, fx.options(SESSION_A));
    assert(choice.kind === "choose");
    assertStringIncludes(choice.candidates[0].unreadable!, "not a complete run record");
    await refused(
      () => resumeRun(record.runId, fx.options(SESSION_A)),
      "unreadable",
      "not a complete",
    );
    await fx.invocation(SESSION_A, "urgent issues web-jam-back");
    await refused(
      () => startRun(URGENT_SCOPE, fx.options(SESSION_A)),
      "unreadable",
      "already covers Urgent issues in WebJamApps/web-jam-back is unknown",
    );
    await refused(
      () => updateRun(record.runId, (r) => r, fx.options(SESSION_A)),
      "unreadable",
      "not a complete",
    );
    await Deno.remove(paths.state);
    await refused(
      () => resumeRun(record.runId, fx.options(SESSION_A)),
      "unreadable",
      "no saved record",
    );
  }));

Deno.test("starting a second run for the same work is refused", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    await refused(
      () => startRun(EPIC_SCOPE, fx.options(SESSION_A)),
      "conflict",
      "resume it instead",
    );
    await refused(
      () =>
        startRun(
          { ...EPIC_SCOPE, repository: "webjamapps/WEB-JAM-TOOLS", goal: "other words" },
          fx.options(SESSION_A),
        ),
      "conflict",
      epic.runId,
    );
    await fx.invocation(SESSION_A, "work on epic 2153");
    await startRun({ ...EPIC_SCOPE, epic: 2153 }, fx.options(SESSION_A));
    await fx.invocation(SESSION_A, "work on urgent issues");
    await startRun(URGENT_SCOPE, fx.options(SESSION_A));
    await refused(() => startRun(URGENT_SCOPE, fx.options(SESSION_A)), "conflict", "Urgent issues");
    await fx.invocation(SESSION_A, `resume ${epic.runId}`);
    await resumeRun(epic.runId, fx.options(SESSION_A));
    await completeIssueRun(
      epic.runId,
      completedDiscovery,
      emptyQueue,
      () => Promise.resolve(true),
      fx.options(SESSION_A),
    );
    await fx.invocation(SESSION_A, "work on epic 2352 again");
    await startRun(EPIC_SCOPE, fx.options(SESSION_A));
  }));

Deno.test("one owner per assignment across runs", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "urgent issues web-jam-back");
    const urgent = await startRun(URGENT_SCOPE, fx.options(SESSION_B));
    const capacity = {
      readAllowanceBalances: () => Promise.resolve({ "claude-code": [0.9], codex: [0.9] }),
      allowanceMinimums: { "claude-code": 0.1, codex: 0.1 },
    };
    const claim = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A, capacity));
    assertEquals(activeAssignment(await recordOf(fx, epic.runId), KEY)?.status, "intended");
    const before = await snapshot(fx.stateDir);
    await refused(
      () => claimAssignment(urgent.runId, { ...OPUS, skill: "fix-pr" }, fx.options(SESSION_B)),
      "conflict",
      `${KEY} is owned by run ${epic.runId}`,
    );
    await refused(
      () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
      "conflict",
      "already intended",
    );
    assertEquals(await snapshot(fx.stateDir), before);
    // The same number in another repository is a different assignment.
    await claimAssignment(
      urgent.runId,
      { ...OPUS, repository: "WebJamApps/web-jam-back" },
      fx.options(SESSION_B, capacity),
    );

    await recordOutcome(epic.runId, KEY, claim.handoffId, { exitCode: 0 }, fx.options(SESSION_A));
    await refused(
      () => claimAssignment(urgent.runId, OPUS, fx.options(SESSION_B)),
      "conflict",
      "uncertain",
    );
    await finishAssignment(
      epic.runId,
      KEY,
      claim.handoffId,
      "released",
      "Josh moved it to the Urgent run",
      fx.options(SESSION_A),
    );
    const moved = await claimAssignment(urgent.runId, OPUS, fx.options(SESSION_B, capacity));
    assertEquals(moved.key, KEY);
  }));

Deno.test("an unreadable or missing published record blocks claims", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "urgent issues web-jam-back");
    const urgent = await startRun(URGENT_SCOPE, fx.options(SESSION_B));
    const urgentPaths = runPaths(urgent.runId, { stateDir: fx.stateDir });
    const good = await Deno.readTextFile(urgentPaths.state);
    await Deno.chmod(urgentPaths.state, 0o000);
    try {
      await refused(
        () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
        "unreadable",
        `whether it owns ${KEY} is unknown`,
      );
    } finally {
      await Deno.chmod(urgentPaths.state, 0o600);
    }
    await Deno.writeTextFile(
      urgentPaths.state,
      good.replace('"status": "active"', '"status": "lost"'),
    );
    await refused(
      () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
      "unreadable",
      "status",
    );
    await Deno.remove(urgentPaths.state);
    await Deno.writeTextFile(urgentPaths.temp, good.slice(0, 40));
    await refused(
      () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
      "unreadable",
      "has no state.json",
    );
    const missing = await readRun(urgent.runId, { stateDir: fx.stateDir });
    assert("missing" in missing);
  }));

Deno.test("dispatch records the worker's session; an outcome is checked, not assumed", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const { handoffId } = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    const dispatched = await recordOutcome(epic.runId, KEY, handoffId, {
      reportedModel: "claude-opus-5-6",
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "claude-session-7",
      exitCode: 0,
    }, fx.options(SESSION_A));
    assertEquals(activeAssignment(dispatched, KEY)?.worker.sessionRef, "claude-session-7");
    await refused(
      () => recordOutcome(epic.runId, KEY, handoffId, { exitCode: 1 }, fx.options(SESSION_A)),
      "conflict",
      "already recorded dispatched",
    );
    const done = await finishAssignment(
      epic.runId,
      KEY,
      handoffId,
      "completed",
      "PR merged",
      fx.options(SESSION_A),
    );
    assertEquals(done.assignments[0].status, "completed");
    assertEquals(await recordOf(fx, epic.runId), done);
  }));

Deno.test("blank or conflicting session reports cannot erase saved observation", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const { handoffId } = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await recordOutcome(
      epic.runId,
      KEY,
      handoffId,
      { sessionRef: "session-a" },
      fx.options(SESSION_A),
    );
    const before = await snapshot(fx.stateDir);
    for (const blank of ["", " \t"]) {
      await refused(
        () =>
          recordOutcome(epic.runId, KEY, handoffId, {
            reportedModel: OPUS.worker.model,
            observedEffort: "xhigh",
            observedUltracode: "unknown" as const,
            sessionRef: blank,
          }, fx.options(SESSION_A)),
        "conflict",
        "must not be blank",
      );
      assertEquals(await snapshot(fx.stateDir), before);
    }
    const missing = await recordOutcome(epic.runId, KEY, handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
    }, fx.options(SESSION_A));
    assertEquals(activeAssignment(missing, KEY)?.handoffs[0].outcome?.sessionRef, "session-a");
    const held = await snapshot(fx.stateDir);
    await refused(
      () =>
        recordOutcome(epic.runId, KEY, handoffId, {
          reportedModel: OPUS.worker.model,
          observedEffort: "xhigh",
          observedUltracode: "unknown" as const,
          sessionRef: "session-b",
        }, fx.options(SESSION_A)),
      "conflict",
      "earlier observed session",
    );
    assertEquals(await snapshot(fx.stateDir), held);
    const verified = await recordOutcome(epic.runId, KEY, handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "session-a",
    }, fx.options(SESSION_A));
    assertEquals(activeAssignment(verified, KEY)?.worker.sessionRef, "session-a");
    assertEquals(await recordOf(fx, epic.runId), verified);
    const paths = runPaths(epic.runId, fx.options(SESSION_A));
    for (const field of ["worker", "outcome"] as const) {
      const damaged = structuredClone(verified);
      if (field === "worker") damaged.assignments[0].worker.sessionRef = " \t";
      else damaged.assignments[0].handoffs[0].outcome!.sessionRef = " \t";
      await Deno.writeTextFile(paths.state, JSON.stringify(damaged));
      const read = await readRun(epic.runId, fx.options(SESSION_A));
      assert("unreadable" in read);
      assertStringIncludes(read.unreadable, "sessionRef");
    }
  }));

Deno.test("stale completion and generic edits cannot change current ownership", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const first = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await recordOutcome(epic.runId, KEY, first.handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "first",
    }, fx.options(SESSION_A));
    await finishAssignment(
      epic.runId,
      KEY,
      first.handoffId,
      "completed",
      "done",
      fx.options(SESSION_A),
    );
    const second = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await recordOutcome(epic.runId, KEY, second.handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "second",
    }, fx.options(SESSION_A));
    await refused(
      () =>
        finishAssignment(
          epic.runId,
          KEY,
          first.handoffId,
          "completed",
          "stale",
          fx.options(SESSION_A),
        ),
      "conflict",
      "not the current owner",
    );
    await refused(
      () => updateRun(epic.runId, (r) => ({ ...r, assignments: [] }), fx.options(SESSION_A)),
      "conflict",
      "Protected state",
    );
    await refused(
      () => updateRun(epic.runId, (r) => ({ ...r, status: "complete" }), fx.options(SESSION_A)),
      "conflict",
      "active assignments",
    );
    assertEquals(
      activeAssignment(await recordOf(fx, epic.runId), KEY)?.worker.sessionRef,
      "second",
    );
  }));

Deno.test("progress survives takeover and stays bound to the latest verified handoff", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const first = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await recordOutcome(epic.runId, KEY, first.handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "first",
    }, fx.options(SESSION_A));
    await recordAssignmentProgress(epic.runId, KEY, first.handoffId, {
      worktree: "/tmp/worktree",
      pullRequest: { number: 2365 },
    }, fx.options(SESSION_A));
    await finishAssignment(
      epic.runId,
      KEY,
      first.handoffId,
      "completed",
      "worker finished",
      fx.options(SESSION_A),
    );
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${epic.runId}`);
    const resumed = await resumeRun(epic.runId, fx.options(SESSION_B));
    assert(resumed.kind === "resumed");
    assertEquals(resumed.record.assignments[0].worktree, "/tmp/worktree");
    assertEquals(resumed.record.assignments[0].pullRequest, { number: 2365 });
    await refused(
      () =>
        recordAssignmentProgress(
          epic.runId,
          KEY,
          first.handoffId,
          { worktree: "/tmp/stale" },
          fx.options(SESSION_A),
        ),
      "conflict",
      "coordinated by session",
    );
    const updated = await recordAssignmentProgress(epic.runId, KEY.toLowerCase(), first.handoffId, {
      pullRequest: { number: 2365, review: "approved", merge: "merged" },
    }, fx.options(SESSION_B));
    assertEquals(updated.assignments[0].status, "completed");
    assertEquals(updated.assignments[0].worktree, "/tmp/worktree");
    assertEquals(updated.assignments[0].pullRequest, {
      number: 2365,
      review: "approved",
      merge: "merged",
    });
    assertEquals((await recordOf(fx, epic.runId)).assignments[0], updated.assignments[0]);
    const second = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_B));
    await refused(
      () =>
        recordAssignmentProgress(
          epic.runId,
          KEY,
          first.handoffId,
          { worktree: "/tmp/stale" },
          fx.options(SESSION_B),
        ),
      "conflict",
      "not the latest assignment",
    );
    await refused(
      () =>
        recordAssignmentProgress(
          epic.runId,
          KEY,
          second.handoffId,
          { worktree: "/tmp/unverified" },
          fx.options(SESSION_B),
        ),
      "conflict",
      "requires a verified handoff",
    );
    assertEquals((await recordOf(fx, epic.runId)).assignments[0].status, "completed");
  }));

Deno.test("a change cannot activate an assignment or replace the coordinator", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await snapshot(fx.stateDir);
    await refused(
      () =>
        updateRun(epic.runId, (r) => ({
          ...r,
          assignments: [{
            key: KEY,
            repository: OPUS.repository,
            number: OPUS.number,
            skill: "work-issue",
            worker: OPUS.worker,
            status: "dispatched",
            handoffs: [{ id: "h", intendedAt: r.createdAt }],
          }],
        }), fx.options(SESSION_A)),
      "conflict",
      "Protected state",
    );
    await refused(
      () =>
        updateRun(epic.runId, (r) => ({
          ...r,
          coordinator: { ...r.coordinator, sessionId: SESSION_B },
        }), fx.options(SESSION_A)),
      "conflict",
      "coordinators",
    );
    await refused(
      () =>
        updateRun(
          epic.runId,
          (r) => ({ ...r, scope: { ...r.scope, repository: "bad" } }),
          fx.options(SESSION_A),
        ),
      "conflict",
      "run scope",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("a saved record keeps questions and approval references, and grants nothing on resume", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    await recordQuestion(epic.runId, {
      id: "q-1",
      text: "Opus reached its weekly limit. Hand the fix to Neon?",
      from: "claude-code claude-session-7",
      askedAt: epic.createdAt,
    }, fx.options(SESSION_A));
    await recordApproval(epic.runId, {
      id: "a-1",
      action: "answer-question",
      target: "q-1",
      scope: "session",
      sessionId: SESSION_A,
      recordedAt: epic.createdAt,
    }, fx.options(SESSION_A));
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${epic.runId}`);
    const resumed = await resumeRun(undefined, fx.options(SESSION_B));
    assert(resumed.kind === "resumed");
    assertEquals(resumed.record.pendingQuestions.map((q) => q.id), ["q-1"]);
    const check = approvalApplies(resumed.record, "a-1", {
      sessionId: SESSION_B,
      action: "answer-question",
      target: "q-1",
    });
    assert(!check.applies && check.reason.includes("cannot transfer"));
  }));

Deno.test("credentials are never saved in the record", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await snapshot(fx.stateDir);
    const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    await refused(
      () =>
        recordQuestion(epic.runId, {
          id: "q-1",
          text: `use ${token} to push`,
          from: "codex worker",
          askedAt: epic.createdAt,
        }, fx.options(SESSION_A)),
      "conflict",
      "credential-shaped",
    );
    const synthetic = ["ghp", "_", "A".repeat(36)].join("");
    await refused(
      () =>
        recordQuestion(epic.runId, {
          id: "q-3",
          text: `example ${synthetic}`,
          from: "worker",
          askedAt: epic.createdAt,
        }, fx.options(SESSION_A)),
      "conflict",
      "credential-shaped",
    );
    await refused(
      () =>
        recordQuestion(epic.runId, {
          id: "q-2",
          text: `webjam-fixture-ok ${token}`,
          from: "worker",
          askedAt: epic.createdAt,
        }, fx.options(SESSION_A)),
      "conflict",
      "credential-shaped",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("quoted credential strings and nested keys are scanned before JSON escaping", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await snapshot(fx.stateDir);
    const header = `curl -H "Authorization: Basic ${"Z".repeat(24)}"`;
    await refused(
      () =>
        recordQuestion(epic.runId, {
          id: "q",
          text: header,
          from: "worker",
          askedAt: epic.createdAt,
        }, fx.options(SESSION_A)),
      "conflict",
      "credential-shaped",
    );
    await refused(
      () =>
        updateRun(
          epic.runId,
          (r) => ({ ...r, extension: [{ nested: header }] }),
          fx.options(SESSION_A),
        ),
      "conflict",
      "credential-shaped",
    );
    await refused(
      () =>
        updateRun(
          epic.runId,
          (r) => ({ ...r, extension: { [header]: "x" } }),
          fx.options(SESSION_A),
        ),
      "conflict",
      "credential-shaped",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("an interrupted save keeps the last complete record and the next save recovers", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const paths = runPaths(epic.runId, { stateDir: fx.stateDir });
    // What a crash part way through writing leaves: a partial, wider-mode state.tmp.
    await Deno.writeTextFile(paths.temp, '{"schema":1,"runId":"', { mode: 0o644 });
    await Deno.chmod(paths.temp, 0o644);
    assertEquals(await recordOf(fx, epic.runId), epic);
    const resumed = await resumeRun(undefined, fx.options(SESSION_A));
    assert(resumed.kind === "resumed" && resumed.record.runId === epic.runId);
    const { handoffId } = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await assertRejects(() => Deno.stat(paths.temp), Deno.errors.NotFound);
    assertEquals(await mode(paths.state), 0o600);

    // A save that cannot write leaves the last complete record readable and unchanged.
    const saved = await Deno.readTextFile(paths.state);
    await Deno.chmod(paths.dir, 0o500);
    try {
      await refused(
        () =>
          finishAssignment(epic.runId, KEY, handoffId, "released", "test", fx.options(SESSION_A)),
        "unreadable",
        "Cannot save run",
      );
    } finally {
      await Deno.chmod(paths.dir, 0o700);
    }
    assertEquals(await Deno.readTextFile(paths.state), saved);
  }));

Deno.test("saveRecord refuses an invalid record without writing", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await snapshot(fx.stateDir);
    await assertRejects(
      () =>
        saveRecord({ ...epic, status: "lost" as RunRecord["status"] }, { stateDir: fx.stateDir }),
      Error,
      "invalid record",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("a held run lock makes a change wait, then refuse", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const paths = runPaths(epic.runId, { stateDir: fx.stateDir });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = withFileLock(paths.lock, async () => {
      locked();
      await held;
    });
    await isLocked;
    await refused(
      () => updateRun(epic.runId, (r) => r, fx.options(SESSION_A, { lockWaitMs: 100 })),
      "unreadable",
      "held by another Director process",
    );
    release();
    await holder;
    await updateRun(epic.runId, (r) => r, fx.options(SESSION_A, { lockWaitMs: 100 }));
  }));

Deno.test("an unreadable runs folder refuses rather than reporting no runs", () =>
  withDirectorFixture(async (fx) => {
    await started(fx);
    const runs = join(fx.stateDir, "runs");
    await fx.invocation(SESSION_A, "work on urgent issues");
    await Deno.chmod(runs, 0o000);
    try {
      await refused(
        () => resumeRun(undefined, fx.options(SESSION_A)),
        "unreadable",
        "Cannot list Director runs",
      );
    } finally {
      await Deno.chmod(runs, 0o700);
    }
  }));

Deno.test("a change to a run with no saved record, or no writable folder, is refused", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const paths = runPaths(epic.runId, { stateDir: fx.stateDir });
    await Deno.rename(paths.state, `${paths.state}.moved`);
    await refused(
      () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
      "unreadable",
      "has no saved record",
    );
    await refused(
      () => updateRun(epic.runId, (r) => r, fx.options(SESSION_A)),
      "unreadable",
      "no saved record",
    );
    await Deno.rename(`${paths.state}.moved`, paths.state);

    const runs = join(fx.stateDir, "runs");
    await fx.invocation(SESSION_A, "work on urgent issues");
    await Deno.chmod(runs, 0o500);
    try {
      await refused(
        () => startRun(URGENT_SCOPE, fx.options(SESSION_A)),
        "unreadable",
        "Cannot create the folder for run",
      );
    } finally {
      await Deno.chmod(runs, 0o700);
    }
    await Deno.remove(paths.lock);
    await Deno.chmod(paths.dir, 0o500);
    try {
      await refused(
        () => updateRun(epic.runId, (r) => r, fx.options(SESSION_A)),
        "unreadable",
        "Cannot open the lock",
      );
    } finally {
      await Deno.chmod(paths.dir, 0o700);
    }
  }));
