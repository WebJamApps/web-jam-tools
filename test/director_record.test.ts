import { assert, assertEquals, assertFalse, assertRejects, assertThrows } from "@std/assert";
import {
  activeAssignment,
  addApprovalRef,
  addHandoffIntent,
  addOperationalBlocker,
  addPendingQuestion,
  type AllowanceReleaseRequest,
  type AllowanceRole,
  answerQuestion,
  approvalApplies,
  type ApprovalRef,
  assignmentAllowances,
  assignmentKey,
  beginContinuation,
  blocksAssignmentQuestion,
  blocksRunningWork,
  consumeApproval,
  endAssignment,
  type HandoffRequest,
  hasBlockingQuestion,
  isRunTrackedIssue,
  newRunRecord,
  type OperationalBlocker,
  operationalBlockersFor,
  parseRunRecord,
  recordHandoffOutcome,
  recordLaunchRefusal,
  recordNativeRead,
  recordPrFailedLaunchRecovery,
  RecordRuleError,
  releaseAllowanceShares,
  reportedTurn,
  reservationRoles,
  type RunRecord,
  supportedRepository,
  takeOver,
  unansweredQuestions,
  type WorkerRef,
} from "../src/director/record.ts";
import {
  publishRecord,
  readRun,
  runPaths,
  RunStoreError,
  saveRecord,
  serializeRecord,
} from "../src/director/store.ts";
import { ASTRA_AUTHOR, EPIC_SCOPE, SESSION_A, SESSION_B } from "./support/director_fixture.ts";
import {
  continuedRun,
  heldRun,
  NEON,
  OTHER_KEY,
  OTHER_RUN,
  replacedContinuation,
  reservation,
  TERRA,
} from "./support/director_reservation_fixture.ts";

const RUN_ID = "20261218T090000Z-0123abcd";
const NOW = "2026-12-18T09:00:00.000Z";
const LATER = "2026-12-18T09:05:00.000Z";
const KEY = "WebJamApps/web-jam-tools#2353";

const WORKERS: Record<string, WorkerRef> = {
  codex: { tool: "codex", model: "gpt-6.1-terra" },
  claude: { tool: "claude-code", model: "claude-opus-5-5", effort: "xhigh", ultracode: true },
  agy: { tool: "agy", model: "gemini-hydrogen", effort: "high" },
};

function fresh(): RunRecord {
  return newRunRecord({
    runId: RUN_ID,
    scope: EPIC_SCOPE,
    coordinator: { sessionId: SESSION_A, author: ASTRA_AUTHOR },
    now: NOW,
  });
}

function request(worker: WorkerRef = WORKERS.claude, number = 2353): HandoffRequest {
  return { repository: "WebJamApps/web-jam-tools", number, skill: "work-issue", worker };
}

function intended(worker: WorkerRef = WORKERS.claude): RunRecord {
  return addHandoffIntent(fresh(), request(worker), "handoff-1", NOW);
}

function rule(fn: () => unknown, includes: string): void {
  assertThrows(fn, RecordRuleError, includes);
}

Deno.test("an assignment-only checkout must name the issues it reserved", () => {
  const record = fresh();
  const claim = {
    id: crypto.randomUUID(),
    repository: EPIC_SCOPE.repository,
    number: 11,
    head: "a".repeat(40),
    baseBranch: "dev",
    baseTip: "b".repeat(40),
    status: "reserved",
    path: "/tmp/fix-pr-11",
    assignmentOnly: true,
  };
  const read = (fields: object) =>
    parseRunRecord({ ...record, repairCheckouts: [{ ...claim, ...fields }] }, RUN_ID);
  const linkedIssues = [KEY.toLowerCase()];
  assertEquals(read({ linkedIssues }).repairCheckouts?.[0].linkedIssues, linkedIssues);
  assertThrows(() => read({}), Error, "assignmentOnly");
  assertThrows(() => read({ assignmentOnly: "true", linkedIssues }), Error, "assignmentOnly");
  assertThrows(() => read({ linkedIssues: [] }), Error, "linkedIssues");
});

Deno.test("notice-aware runs fence older writers and never turn a worker stop into permission", () => {
  const blocked = recordHandoffOutcome(intended(), KEY, "handoff-1", {
    ...reportedTurn({ turn: "blocked", permissionBlocked: true }),
    sessionRef: "worker",
    reportedModel: WORKERS.claude.model,
    observedEffort: "xhigh",
  }, LATER);
  const notice = blocked.assignments[0].handoffs[0].notices![0];
  assertEquals(notice.turn, "handoff:handoff-1");
  assertEquals(notice.reason, "permission");
  assertEquals(unansweredQuestions(blocked), []);
  assertEquals(blocked.approvals, []);
  assertEquals(blocked.schema, 2);
  assertEquals(parseRunRecord(blocked, RUN_ID), blocked);
  assertThrows(() => parseRunRecord({ ...blocked, schema: 1 }, RUN_ID));
  rule(() => beginContinuation(blocked, KEY, "again", LATER), "inspection");
  rule(() => answerQuestion(blocked, notice.id, "yes", LATER), notice.id);
  rule(
    () =>
      addPendingQuestion(blocked, {
        id: notice.id,
        askedAt: LATER,
        text: "Really?",
        holds: "run",
        pullRequest: null,
        from: "worker",
      }),
    notice.id,
  );
  assertEquals(reportedTurn({ turn: "blocked", quota: {} }), { turnStatus: "blocked" });
});

Deno.test("a worker notice is saved on the attempt it names, not on the newest one", () => {
  const record = intended(), { handoffs } = record.assignments[0];
  handoffs.push({ ...structuredClone(handoffs[0]), id: "handoff-2" });
  const { handoffs: saved } = recordHandoffOutcome(record, KEY, "handoff-1", {
    ...reportedTurn({ turn: "blocked", permissionBlocked: true }),
    sessionRef: "worker",
    reportedModel: WORKERS.claude.model,
    observedEffort: "xhigh",
  }, LATER).assignments[0];
  assertEquals(saved.map(({ notices }) => notices?.map(({ turn }) => turn)), [
    ["handoff:handoff-1"],
    undefined,
  ]);
});

Deno.test("assignment tool and allowance survive recovery without moving an active worker", () => {
  const worker: WorkerRef = { tool: "agy", model: "claude-sonnet-5-5-high", effort: "high" };
  const saved = intended(worker);
  assertEquals(saved.assignments[0].allowance, "agy-claude-gpt");
  const recovered = takeOver(parseRunRecord(JSON.parse(JSON.stringify(saved)), RUN_ID), {
    sessionId: SESSION_B,
    author: ASTRA_AUTHOR,
  }, LATER);
  assertEquals(recovered.assignments[0].worker, worker);
  assertEquals(recovered.assignments[0].allowance, "agy-claude-gpt");
  assertEquals(recovered.assignments[0].status, "intended");
  const forged = structuredClone(recovered);
  forged.assignments[0].allowance = "agy-gemini";
  assertThrows(() => parseRunRecord(forged, RUN_ID));
});

Deno.test("issue and pull request assignments with the same number remain distinct", () => {
  const issue = request();
  const pr: HandoffRequest = {
    ...issue,
    targetKind: "pr",
    skill: "pr-review",
    pullRequest: { number: issue.number },
    prAction: {
      head: "a".repeat(40),
      baseBranch: "dev",
      baseTip: "b".repeat(40),
      promptDigest: "c".repeat(64),
      worktreeDigest: "d".repeat(64),
      action: "review",
      reviewer: "Astra",
      worktree: "/tmp/example",
    },
  };
  const record = addHandoffIntent(addHandoffIntent(fresh(), issue, "i", NOW), pr, "p", NOW);
  assertEquals(record.assignments.map((item) => item.key), [KEY, `pr:${KEY}`]);
  assertEquals(parseRunRecord(JSON.parse(JSON.stringify(record)), RUN_ID), record);
  const malformed = structuredClone(record);
  malformed.assignments[1].targetKind = "issue";
  assertThrows(() => parseRunRecord(malformed, RUN_ID));
});

Deno.test("a new run validates and starts with its coordinator at generation 1", () => {
  const record = fresh();
  assertEquals(record.status, "active");
  assertEquals(record.coordinator, {
    sessionId: SESSION_A,
    author: ASTRA_AUTHOR,
    since: NOW,
    generation: 1,
  });
  assertEquals(parseRunRecord(JSON.parse(JSON.stringify(record)), RUN_ID), record);
  rule(
    () =>
      newRunRecord({
        runId: RUN_ID,
        scope: { ...EPIC_SCOPE, repository: "web-jam-tools" },
        coordinator: { sessionId: SESSION_A, author: ASTRA_AUTHOR },
        now: NOW,
      }),
    "scope.repository",
  );
});

Deno.test("assignment keys keep the repository with the number", () => {
  assertEquals(assignmentKey("WebJamApps/JaMmusic", 12), "WebJamApps/JaMmusic#12");
  assertFalse(
    assignmentKey("WebJamApps/JaMmusic", 12) === assignmentKey("WebJamApps/web-jam-back", 12),
  );
  rule(() => assignmentKey("JaMmusic", 12), "Owner/Repo");
  rule(() => assignmentKey("WebJamApps/JaMmusic", 0), "positive");
});

Deno.test("recovery rejects inconsistent evidence and compares assignment identities without case", () => {
  const record = intended();
  assert(activeAssignment(record, KEY.toLowerCase()));
  rule(
    () =>
      addHandoffIntent(
        record,
        { ...request(), repository: "webjamapps/WEB-JAM-TOOLS" },
        "other",
        NOW,
      ),
    "already",
  );
  const uncertain = recordHandoffOutcome(record, KEY, "handoff-1", { sessionRef: "observed" }, NOW);
  assertEquals(uncertain.assignments[0].handoffs[0].outcome?.sessionRef, "observed");
  rule(
    () =>
      recordHandoffOutcome(
        record,
        KEY,
        "handoff-1",
        { notStarted: true, sessionRef: "observed" },
        NOW,
      ),
    "contradicts",
  );
  assertThrows(
    () => parseRunRecord({ ...record, status: "complete" }, RUN_ID),
    Error,
    "active assignments",
  );
  assertThrows(
    () =>
      parseRunRecord({
        ...record,
        assignments: [{ ...record.assignments[0], status: "dispatched" }],
      }, RUN_ID),
    Error,
    "evidence",
  );
  assertThrows(
    () =>
      parseRunRecord({
        ...record,
        pendingQuestions: [{ id: "q", text: "q", from: "worker", askedAt: NOW, answer: {} }],
      }, RUN_ID),
    Error,
    "answer.text",
  );
  const question = addPendingQuestion(
    record,
    {
      id: "q",
      text: "q",
      holds: "run",
      pullRequest: null,
      from: "worker",
      askedAt: NOW,
      answer: { text: "forged", answeredAt: NOW },
    } as never,
  );
  assertEquals(unansweredQuestions(question).length, 1);
  const force = {
    id: "f",
    action: "force-push",
    scope: "run",
    target: "branch",
    sessionId: SESSION_A,
    recordedAt: NOW,
  } as ApprovalRef;
  rule(() => addApprovalRef(record, force), "must agree");
  assertFalse(
    approvalApplies({ ...record, approvals: [force] }, "f", {
      action: "force-push",
      target: "branch",
      sessionId: SESSION_A,
    }).applies,
  );
});

Deno.test("an intended handoff is recorded before dispatch, for each tool", () => {
  for (const worker of Object.values(WORKERS)) {
    const record = intended(worker);
    const assignment = activeAssignment(record, KEY)!;
    assertEquals(assignment.status, "intended");
    assertEquals(assignment.worker, worker);
    assertEquals(assignment.handoffs, [{ id: "handoff-1", intendedAt: NOW }]);
  }
});

Deno.test("each tool's worker needs the settings 'Both surfaces' names", () => {
  const cases: Array<[WorkerRef, string]> = [
    [{ tool: "codex", model: "" }, "named model"],
    [{ tool: "claude-code", model: "claude-opus-5-5", ultracode: true }, "effort"],
    [{ tool: "claude-code", model: "claude-opus-5-5", effort: "xhigh" }, "Ultracode"],
    [{ tool: "agy", model: "gemini-hydrogen" }, "supported effort"],
    [
      { tool: "agy", model: "gemini-hydrogen", effort: "high", ultracode: true },
      "Only a Claude Code",
    ],
    [{ ...WORKERS.codex, sessionRef: "planned" }, "worker's result"],
    [{ tool: "cursor" as WorkerRef["tool"], model: "x" }, "Unknown worker tool"],
  ];
  for (const [worker, message] of cases) rule(() => intended(worker), message);
  rule(
    () =>
      addHandoffIntent(
        fresh(),
        { ...request(), skill: "deploy" as HandoffRequest["skill"] },
        "h",
        NOW,
      ),
    "Unknown skill",
  );
});

Deno.test("one active owner per assignment within a run", () => {
  const record = intended();
  rule(
    () => addHandoffIntent(record, request(WORKERS.agy), "handoff-2", LATER),
    "already intended",
  );
  const other = addHandoffIntent(record, request(WORKERS.agy, 2354), "handoff-2", LATER);
  assertEquals(other.assignments.length, 2);
  const released = endAssignment(record, KEY, "handoff-1", "released", "Josh reassigned it");
  const again = addHandoffIntent(released, request(WORKERS.agy), "handoff-2", LATER);
  assertEquals(activeAssignment(again, KEY)!.worker, WORKERS.agy);
  assertEquals(again.assignments.length, 2);
});

Deno.test("permitted outcome: the worker reports the assigned model and its session", () => {
  const record = recordHandoffOutcome(intended(), KEY, "handoff-1", {
    reportedModel: "claude-opus-5-5",
    observedEffort: "xhigh",
    observedUltracode: "unknown" as const,
    sessionRef: "claude-session-1",
    exitCode: 0,
  }, LATER);
  const assignment = activeAssignment(record, KEY)!;
  assertEquals(assignment.status, "dispatched");
  assertEquals(assignment.worker.sessionRef, "claude-session-1");
  assertEquals(assignment.handoffs[0].outcome?.status, "dispatched");
  assertEquals(assignment.handoffs[0].outcome?.exitCode, 0);
});

Deno.test("indeterminate outcome: an exit status alone, or a result missing model or session", () => {
  for (
    const [evidence, missing] of [
      [{ exitCode: 0 }, "model and session"],
      [{ exitCode: 0, sessionRef: "s-1" }, "no model"],
      [{ reportedModel: "claude-opus-5-5" }, "no session"],
      [{}, "model and session"],
    ] as const
  ) {
    const record = recordHandoffOutcome(intended(), KEY, "handoff-1", evidence, LATER);
    const assignment = activeAssignment(record, KEY)!;
    assertEquals(assignment.status, "uncertain");
    assert(assignment.handoffs[0].outcome!.reason.includes(missing));
    assertEquals(assignment.worker.sessionRef, undefined);
  }
});

Deno.test("denied outcome: a worker reporting another model holds the assignment for Josh", () => {
  const record = recordHandoffOutcome(intended(), KEY, "handoff-1", {
    reportedModel: "claude-sonnet-5-5",
    sessionRef: "claude-session-1",
  }, LATER);
  const assignment = activeAssignment(record, KEY)!;
  assertEquals(assignment.status, "identity-mismatch");
  assertEquals(assignment.worker.sessionRef, undefined);
  rule(
    () =>
      recordHandoffOutcome(record, KEY, "handoff-1", {
        reportedModel: "claude-opus-5-5",
        observedEffort: "xhigh",
        observedUltracode: "unknown" as const,
        sessionRef: "s",
      }, LATER),
    "already recorded identity-mismatch",
  );
  rule(() => addHandoffIntent(record, request(), "handoff-2", LATER), "already identity-mismatch");
  rule(() => endAssignment(record, KEY, "handoff-1", "completed", "done"), "only verified");
  assertFalse(
    activeAssignment(endAssignment(record, KEY, "handoff-1", "failed", "Josh said so"), KEY),
  );
});

Deno.test("an uncertain handoff is verified before it is replaced; other outcomes are final", () => {
  const uncertain = recordHandoffOutcome(intended(), KEY, "handoff-1", { exitCode: 0 }, LATER);
  rule(() => addHandoffIntent(uncertain, request(), "handoff-2", LATER), "verify that handoff");
  rule(() => endAssignment(uncertain, KEY, "handoff-1", "completed", "done"), "uncertain");
  const verified = recordHandoffOutcome(uncertain, KEY, "handoff-1", {
    reportedModel: "claude-opus-5-5",
    observedEffort: "xhigh",
    observedUltracode: "unknown" as const,
    sessionRef: "claude-session-1",
  }, LATER);
  assertEquals(activeAssignment(verified, KEY)!.status, "dispatched");
  rule(
    () => recordHandoffOutcome(verified, KEY, "handoff-1", { exitCode: 1 }, LATER),
    "already recorded dispatched",
  );
  rule(() => recordHandoffOutcome(verified, KEY, "handoff-9", {}, LATER), "does not belong");
  const done = endAssignment(verified, KEY, "handoff-1", "completed", "Merged");
  assertEquals(done.assignments[0].status, "completed");
  rule(() => recordHandoffOutcome(done, KEY, "handoff-1", {}, LATER), "no active assignment");
  rule(() => endAssignment(done, KEY, "handoff-1", "failed", "x"), "no active assignment");
  rule(() => endAssignment(verified, KEY, "handoff-1", "completed", ""), "needs a reason");
});

Deno.test("conflicting observed worker sessions refuse without losing the first session", () => {
  const uncertain = recordHandoffOutcome(
    intended(),
    KEY,
    "handoff-1",
    { sessionRef: "session-a" },
    NOW,
  );
  rule(() =>
    recordHandoffOutcome(uncertain, KEY, "handoff-1", {
      reportedModel: WORKERS.claude.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "session-b",
    }, LATER), "conflicts with the earlier observed session");
  assertEquals(activeAssignment(uncertain, KEY)?.handoffs[0].outcome?.sessionRef, "session-a");
  const verified = recordHandoffOutcome(uncertain, KEY, "handoff-1", {
    reportedModel: WORKERS.claude.model,
    observedEffort: "xhigh",
    observedUltracode: "unknown" as const,
    sessionRef: "session-a",
  }, LATER);
  assertEquals(activeAssignment(verified, KEY)?.worker.sessionRef, "session-a");
  assertEquals(activeAssignment(verified, KEY)?.status, "dispatched");
});

Deno.test("blank session reports cannot replace or invent worker evidence", () => {
  const initial = intended();
  const first = recordHandoffOutcome(initial, KEY, "handoff-1", { sessionRef: "session-a" }, NOW);
  for (const blank of ["", " ", "\t\n"]) {
    rule(
      () =>
        recordHandoffOutcome(initial, KEY, "handoff-1", {
          reportedModel: WORKERS.claude.model,
          observedEffort: "xhigh",
          observedUltracode: "unknown" as const,
          sessionRef: blank,
        }, LATER),
      "must not be blank",
    );
    rule(
      () =>
        recordHandoffOutcome(first, KEY, "handoff-1", {
          reportedModel: WORKERS.claude.model,
          observedEffort: "xhigh",
          observedUltracode: "unknown" as const,
          sessionRef: blank,
        }, LATER),
      "must not be blank",
    );
    assertEquals(activeAssignment(first, KEY)?.handoffs[0].outcome?.sessionRef, "session-a");
  }
  const missing = recordHandoffOutcome(first, KEY, "handoff-1", {
    reportedModel: WORKERS.claude.model,
    observedEffort: "xhigh",
    observedUltracode: "unknown" as const,
  }, LATER);
  assertEquals(activeAssignment(missing, KEY)?.status, "uncertain");
  assertEquals(activeAssignment(missing, KEY)?.handoffs[0].outcome?.sessionRef, "session-a");
  rule(
    () =>
      recordHandoffOutcome(missing, KEY, "handoff-1", {
        reportedModel: WORKERS.claude.model,
        observedEffort: "xhigh",
        observedUltracode: "unknown" as const,
        sessionRef: "session-b",
      }, LATER),
    "conflicts with the earlier observed session",
  );
  const confirmed = recordHandoffOutcome(missing, KEY, "handoff-1", {
    reportedModel: WORKERS.claude.model,
    observedEffort: "xhigh",
    observedUltracode: "unknown" as const,
    sessionRef: "session-a",
  }, LATER);
  assertEquals(activeAssignment(confirmed, KEY)?.worker.sessionRef, "session-a");
  assertEquals(activeAssignment(confirmed, KEY)?.status, "dispatched");
  for (const blank of ["", " \t"]) {
    const invalidOutcome = structuredClone(first);
    invalidOutcome.assignments[0].handoffs[0].outcome!.sessionRef = blank;
    assertThrows(() => parseRunRecord(invalidOutcome, RUN_ID), Error, "sessionRef");
    const invalidWorker = structuredClone(confirmed);
    invalidWorker.assignments[0].worker.sessionRef = blank;
    invalidWorker.assignments[0].handoffs[0].outcome!.sessionRef = blank;
    assertThrows(() => parseRunRecord(invalidWorker, RUN_ID), Error, "sessionRef");
  }
});

Deno.test("a worker verified never to have started frees the assignment", () => {
  const record = recordHandoffOutcome(intended(), KEY, "handoff-1", { notStarted: true }, LATER);
  assertEquals(record.assignments[0].status, "failed");
  assertEquals(activeAssignment(record, KEY), undefined);
  assertEquals(addHandoffIntent(record, request(), "handoff-2", LATER).assignments.length, 2);
});

Deno.test("pending questions are kept until answered", () => {
  const asked = addPendingQuestion(intended(), {
    id: "q-1",
    text: "Hand the fix to Neon?",
    from: "claude-code claude-session-1",
    assignment: KEY,
    askedAt: NOW,
  });
  rule(
    () =>
      addPendingQuestion(asked, {
        id: "q-1",
        text: "again",
        assignment: KEY,
        from: "x",
        askedAt: NOW,
      }),
    "already recorded",
  );
  assertEquals(unansweredQuestions(asked).map((q) => q.id), ["q-1"]);
  const answered = answerQuestion(asked, "q-1", "Yes", LATER);
  assertEquals(unansweredQuestions(answered), []);
  rule(() => answerQuestion(answered, "q-1", "No", LATER), "already answered");
  rule(() => answerQuestion(asked, "q-9", "No", LATER), "No pending question");
});

Deno.test("a pull request question holds the issue worker that owns it, and only new work", () => {
  const record = recordHandoffOutcome(intended(), KEY, "handoff-1", {
    ...reportedTurn({ turn: "finished" }),
    sessionRef: "worker",
    reportedModel: WORKERS.claude.model,
    observedEffort: "xhigh",
    observedUltracode: "on",
  }, LATER);
  record.assignments[0].pullRequest = { number: 2600 };
  const { repository } = record.assignments[0];
  const ask = (number: number) =>
    addPendingQuestion(record, {
      id: "q",
      text: "Keep this pull request?",
      holds: "pull-request",
      pullRequest: { repository: repository.toLowerCase(), number },
      from: "coordinator",
      askedAt: LATER,
    });
  const asked = ask(2600), [question] = asked.pendingQuestions;
  // The saved name is spelled as the run spells it.
  assertEquals(question.pullRequest, { repository, number: 2600 });
  assertEquals(parseRunRecord(asked, RUN_ID), asked);
  assert(hasBlockingQuestion(asked, KEY));
  assert(hasBlockingQuestion(asked, `pr:${repository}#2600`));
  assertFalse(hasBlockingQuestion(asked, `pr:${repository}#2601`));
  assertFalse(blocksRunningWork(asked, KEY));
  rule(() => beginContinuation(asked, KEY, "again", LATER), "has a pending question");
  assert(beginContinuation(record, KEY, "again", LATER).assignments[0].continuation);
  rule(() => ask(2601), "not one of this run's pull requests");

  for (
    const damage of [
      { pullRequest: null },
      { pullRequest: undefined },
      { pullRequest: { repository: "web-jam-tools", number: 2600 } },
      { pullRequest: { repository, number: 0 } },
      { holds: "issue" },
      { assignment: KEY },
      { allowance: "codex" },
    ]
  ) {
    assertThrows(() =>
      parseRunRecord({ ...asked, pendingQuestions: [{ ...question, ...damage }] }, RUN_ID)
    );
  }
});

Deno.test("a saved approval applies only while it still covers the same action", () => {
  const base: Omit<ApprovalRef, "id" | "scope"> = {
    action: "lift-queue-limit",
    target: RUN_ID,
    sessionId: SESSION_A,
    recordedAt: NOW,
  };
  let record = fresh();
  record = addApprovalRef(record, { ...base, id: "run-1", scope: "run" });
  record = addApprovalRef(record, { ...base, id: "session-1", scope: "session" });
  record = addApprovalRef(record, {
    ...base,
    id: "push-1",
    scope: "force-push",
    action: "force-push",
    target: "WebJamApps/web-jam-tools PR 2400",
  });
  rule(() => addApprovalRef(record, { ...base, id: "run-1", scope: "run" }), "already recorded");
  const same = { sessionId: SESSION_A, action: "lift-queue-limit", target: RUN_ID };
  const resumed = { ...same, sessionId: SESSION_B };
  assertEquals(approvalApplies(record, "run-1", resumed), { applies: true });
  assertEquals(approvalApplies(record, "session-1", same), { applies: true });
  const transferred = approvalApplies(record, "session-1", resumed);
  assert(!transferred.applies && transferred.reason.includes("cannot transfer"));
  const push = approvalApplies(record, "push-1", {
    sessionId: SESSION_A,
    action: "force-push",
    target: "WebJamApps/web-jam-tools PR 2400",
  });
  assert(!push.applies && push.reason.includes("guarded push prompt"));
  const changed = approvalApplies(record, "run-1", { ...same, target: "another-run" });
  assert(!changed.applies && changed.reason.includes("not lift-queue-limit on another-run"));
  const missing = approvalApplies(record, "nope", same);
  assert(!missing.applies && missing.reason.includes("No approval"));
  const used = consumeApproval(record, "run-1", LATER);
  const consumed = approvalApplies(used, "run-1", same);
  assert(!consumed.applies && consumed.reason.includes("was used"));
  rule(() => consumeApproval(used, "run-1", LATER), "already used");
  rule(() => consumeApproval(used, "nope", LATER), "No approval");
});

Deno.test("a takeover raises the generation and keeps the earlier coordinator", () => {
  const paused = { ...fresh(), status: "paused" as const };
  const next = takeOver(paused, { sessionId: SESSION_B, author: ASTRA_AUTHOR }, LATER);
  assertEquals(next.coordinator, {
    sessionId: SESSION_B,
    author: ASTRA_AUTHOR,
    since: LATER,
    generation: 2,
  });
  assertEquals(next.previousCoordinators, [{ ...paused.coordinator, endedAt: LATER }]);
  assertEquals(next.status, "active");
  assertEquals(paused.coordinator.sessionId, SESSION_A);
});

Deno.test("an invalid record is unreadable, never partly trusted; later fields are kept", () => {
  const good = JSON.parse(JSON.stringify(intended())) as Record<string, unknown>;
  const withLater = { ...good, waitDeadline: LATER, alerts: [{ id: "a-1" }] };
  assertEquals(parseRunRecord(withLater, RUN_ID).waitDeadline, LATER);
  const assignment = (good.assignments as Record<string, unknown>[])[0];
  const read = {
    repository: "WebJamApps/web-jam-tools",
    number: 71,
    state: "closed",
    readAt: NOW,
    refreshedAt: LATER,
  };
  const broken: Array<[(record: Record<string, unknown>) => void, string]> = [
    [(r) => (r.schema = 2), "schema"],
    [(r) => (r.runId = "20261218T090000Z-ffffffff"), "runId"],
    [(r) => (r.status = "running"), "status"],
    [(r) => delete r.coordinator, "coordinator"],
    [(r) => (r.coordinator = { ...(r.coordinator as object), generation: 0 }), "generation"],
    [(r) => (r.scope = { kind: "epic", repository: "WebJamApps/x", goal: "g" }), "scope.epic"],
    [(r) => (r.assignments = [{ ...assignment, key: "WebJamApps/x#1" }]), "does not match"],
    [(r) => (r.assignments = [{ ...assignment, handoffs: [] }]), "intended handoff"],
    [(r) => (r.assignments = [{ ...assignment, status: "running" }]), "status"],
    [(r) => (r.assignments = [assignment, { ...assignment }]), "two active owners"],
    [(r) => (r.assignments = [{ ...assignment, worker: { tool: "codex" } }]), "worker.model"],
    [
      (r) => (r.assignments = [{ ...assignment, worker: { ...WORKERS.claude, ultracode: "yes" } }]),
      "ultracode",
    ],
    [
      (
        r,
      ) => (r.approvals = [{
        id: "a",
        action: "x",
        target: "y",
        scope: "forever",
        sessionId: SESSION_A,
      }]),
      "scope",
    ],
    [(r) => (r.pendingQuestions = [{ id: "q" }]), "pendingQuestions[0].text"],
    [(r) => (r.issues = [{ key: KEY, status: "open" }]), "issues[0].status"],
    [(r) => (r.dependencies = "none"), "dependencies"],
    [(r) => (r.decisions = [null]), "decisions[0]"],
    [(r) => (r.previousCoordinators = [{}]), "previousCoordinators[0]"],
    [(r) => (r.scope = "epic"), "scope: must be an object"],
    [(r) => (r.assignments = [{ ...assignment, worker: "claude" }]), "worker: must be an object"],
    [(r) => (r.assignments = [{ ...assignment, key: "web-jam-tools#2353" }]), "Owner/Repo#number"],
    [
      (
        r,
      ) => (r.assignments = [{
        ...assignment,
        handoffs: [{ id: "h", intendedAt: NOW, outcome: "done" }],
      }]),
      "outcome: must be an object",
    ],
    [
      (
        r,
      ) => (r.assignments = [{
        ...assignment,
        handoffs: [{
          id: "h",
          intendedAt: NOW,
          outcome: { status: "merged", recordedAt: NOW, reason: "r" },
        }],
      }]),
      "outcome.status",
    ],
    [(r) => (r.dependencies = [{ issue: KEY }]), "dependencies[0].blockedBy"],
    [(r) => (r.reviewQueue = { readings: "none" }), "reviewQueue.readings"],
    [(r) => (r.reviewQueue = { readings: [{ ...read, state: "unreadable" }] }), "readings.state"],
    [(r) => (r.reviewQueue = { readings: [{ ...read, state: undefined }] }), "readings.state"],
    [(r) => (r.reviewQueue = { readings: [{ ...read, number: 0 }] }), "readings.number"],
    [(r) => (r.reviewQueue = { readings: [{ ...read, repository: "x" }] }), "invalid or duplicate"],
    [(r) => (r.reviewQueue = { readings: [read, { ...read }] }), "invalid or duplicate"],
    [(r) => (r.reviewQueue = { readings: [{ ...read, head: "abc" }] }), "must be a commit"],
    [(r) => (r.reviewQueue = { readings: [{ ...read, readAt: "today" }] }), "read interval"],
    [
      (r) => (r.reviewQueue = { readings: [{ ...read, readAt: LATER, refreshedAt: NOW }] }),
      "read interval",
    ],
    ...["readAt", "refreshedAt"].map((name): typeof broken[number] => [
      (r) => (r.reviewQueue = { readings: [{ ...read, [name]: undefined }] }),
      "read interval",
    ]),
    // An open reading with refs needs both times too.
    ...["head", "baseBranch", "baseTip"].map((ref): typeof broken[number] => {
      const open = { ...read, state: "open", refreshedAt: undefined, [ref]: "a".repeat(40) };
      return [(r) => (r.reviewQueue = { readings: [open] }), "read interval"];
    }),
    [
      (r) => (r.assignments = [{ ...assignment, pullRequest: { number: 7, refreshedAt: NOW } }]),
      "pullRequest: must have a valid read interval",
    ],
  ];
  assertEquals(
    parseRunRecord({ ...good, reviewQueue: { readings: [read] } }, RUN_ID).reviewQueue,
    { readings: [read] },
  );
  for (const [damage, field] of broken) {
    const copy = structuredClone(good);
    damage(copy);
    assertThrows(() => parseRunRecord(copy, RUN_ID), Error, field);
  }
  assertThrows(() => parseRunRecord([], RUN_ID), Error, "record");
  const ended = { ...assignment, status: "released" };
  assertEquals(
    parseRunRecord({ ...good, assignments: [ended, assignment] }, RUN_ID).assignments.length,
    2,
  );
});

Deno.test("observed settings are recorded separately and conflicts or missing effort do not verify a Claude handoff", () => {
  const base = { reportedModel: "claude-opus-5-5", sessionRef: "settings-session" };
  const missing = recordHandoffOutcome(intended(), KEY, "handoff-1", {
    ...base,
    observedEffort: "unknown",
    observedUltracode: "unknown",
  }, LATER);
  assertEquals(activeAssignment(missing, KEY)?.status, "uncertain");
  assertEquals(activeAssignment(missing, KEY)?.handoffs[0].outcome?.observedEffort, "unknown");
  const wrong = recordHandoffOutcome(intended(), KEY, "handoff-1", {
    ...base,
    observedEffort: "high",
    observedUltracode: "unknown",
  }, LATER);
  assertEquals(activeAssignment(wrong, KEY)?.status, "identity-mismatch");
  const ok = recordHandoffOutcome(intended(), KEY, "handoff-1", {
    ...base,
    observedEffort: "xhigh",
    observedUltracode: "unknown",
  }, LATER);
  assertEquals(activeAssignment(ok, KEY)?.status, "dispatched");
  assertEquals(activeAssignment(ok, KEY)?.handoffs[0].outcome?.observedUltracode, "unknown");
  const offWorker = { ...WORKERS.claude, ultracode: false };
  const off = addHandoffIntent(fresh(), request(offWorker), "off", NOW);
  const conflict = recordHandoffOutcome(off, KEY, "off", {
    ...base,
    observedEffort: "xhigh",
    observedUltracode: "on",
  }, LATER);
  assertEquals(activeAssignment(conflict, KEY)?.status, "identity-mismatch");
});

Deno.test("allowance-scoped questions block dependent continuations without holding unrelated ones, while global approvals still hold all", () => {
  const codexKey = "WebJamApps/web-jam-tools#2401";
  const claudeKey = "WebJamApps/web-jam-tools#2402";
  const agyKey = "WebJamApps/web-jam-tools#2403";

  let record = fresh();
  record = addHandoffIntent(record, request(WORKERS.codex, 2401), "h-codex", NOW);
  record = recordHandoffOutcome(record, codexKey, "h-codex", {
    reportedModel: "gpt-6.1-terra",
    sessionRef: "codex-worker-1",
    turnStatus: "finished",
  }, LATER);
  record = addHandoffIntent(record, request(WORKERS.claude, 2402), "h-claude", NOW);
  record = recordHandoffOutcome(record, claudeKey, "h-claude", {
    reportedModel: "claude-opus-5-5",
    sessionRef: "claude-worker-1",
    observedEffort: "xhigh",
    observedUltracode: "on",
    turnStatus: "finished",
  }, LATER);
  record = addHandoffIntent(
    record,
    request({ tool: "agy", model: "gemini-4-neon-high", effort: "high" }, 2403),
    "h-agy",
    NOW,
  );
  record = recordHandoffOutcome(record, agyKey, "h-agy", {
    reportedModel: "gemini-4-neon-high",
    sessionRef: "agy-worker-1",
    observedEffort: "high",
    turnStatus: "finished",
  }, LATER);

  // Record an allowance-scoped capacity question for agy-gemini (no assignment field).
  const withAgyQuestion = addPendingQuestion(record, {
    id: "q-agy",
    text: "Capacity for agy-gemini could not be verified.",
    from: `codex ${SESSION_A}`,
    allowance: "agy-gemini",
    askedAt: LATER,
  });

  // Unrelated Codex and Claude Code continuations proceed.
  const continuedCodex = beginContinuation(withAgyQuestion, codexKey, "cont-codex", LATER);
  assertEquals(activeAssignment(continuedCodex, codexKey)?.continuation?.id, "cont-codex");
  const continuedClaude = beginContinuation(withAgyQuestion, claudeKey, "cont-claude", LATER);
  assertEquals(activeAssignment(continuedClaude, claudeKey)?.continuation?.id, "cont-claude");

  // Dependent Antigravity Neon continuation MUST still wait.
  rule(
    () => beginContinuation(withAgyQuestion, agyKey, "cont-agy", LATER),
    "has a pending question",
  );

  // A Codex allowance question blocks work relying on Codex (both Codex and Neon-reviewed-by-Astra).
  const withCodexQuestion = addPendingQuestion(record, {
    id: "q-codex",
    text: "Codex capacity could not be verified.",
    from: `codex ${SESSION_A}`,
    allowance: "codex",
    askedAt: LATER,
  });
  rule(
    () => beginContinuation(withCodexQuestion, codexKey, "cont-codex-2", LATER),
    "has a pending question",
  );
  rule(
    () => beginContinuation(withCodexQuestion, agyKey, "cont-agy-2", LATER),
    "has a pending question",
  );

  // A question for the whole run still blocks every continuation.
  const withGlobalQuestion = addPendingQuestion(record, {
    id: "q-global",
    text: "Approve run scope change?",
    holds: "run",
    pullRequest: null,
    from: `codex ${SESSION_A}`,
    askedAt: LATER,
  });
  rule(
    () => beginContinuation(withGlobalQuestion, codexKey, "cont-global", LATER),
    "has a pending question",
  );

  // Direct helper checks: PR review on Codex is not blocked by agy-gemini, while global approval blocks.
  const codexReviewAllowances = assignmentAllowances({
    skill: "pr-review",
    worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
  });
  assertEquals(codexReviewAllowances, ["codex"]);
  assertFalse(
    blocksAssignmentQuestion(
      withAgyQuestion.pendingQuestions[0],
      "pr:WebJamApps/web-jam-tools#9",
      codexReviewAllowances,
    ),
  );
  assert(
    blocksAssignmentQuestion(
      withGlobalQuestion.pendingQuestions[0],
      "pr:WebJamApps/web-jam-tools#9",
      codexReviewAllowances,
    ),
  );
});

Deno.test("PR launch refusals and failed-launch recovery decisions validate strictly and preserve unrelated holds", () => {
  const head = "a".repeat(40), base = "b".repeat(40);
  const prRequest: HandoffRequest = {
    repository: "WebJamApps/web-jam-tools",
    number: 42,
    targetKind: "pr",
    skill: "pr-review",
    worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    pullRequest: { number: 42 },
    prAction: {
      head,
      baseBranch: "dev",
      baseTip: base,
      promptDigest: "c".repeat(64),
      worktreeDigest: "d".repeat(64),
      worktree: "/tmp/pr-42",
      action: "review",
      reviewer: "Neon",
    },
  };
  const prKey = "pr:WebJamApps/web-jam-tools#42";
  const unrelatedKey = "pr:WebJamApps/web-jam-tools#99";
  const initial = addHandoffIntent(fresh(), prRequest, "h-pr-1", NOW);

  // Refusal must match tool, generation, and non-blank reason.
  rule(
    () =>
      recordLaunchRefusal(initial, prKey, "h-pr-1", {
        recordedAt: LATER,
        tool: "claude-code",
        reason: "busy",
        coordinatorGeneration: 1,
      }),
    "does not match",
  );
  rule(
    () =>
      recordLaunchRefusal(initial, prKey, "h-pr-1", {
        recordedAt: LATER,
        tool: "agy",
        reason: "   ",
        coordinatorGeneration: 1,
      }),
    "does not match",
  );
  const refused = recordLaunchRefusal(initial, prKey, "h-pr-1", {
    recordedAt: LATER,
    tool: "agy",
    reason: "An Antigravity process is already running",
    coordinatorGeneration: 1,
  });
  assertEquals(parseRunRecord(JSON.parse(JSON.stringify(refused)), RUN_ID), refused);
  // Corrupt persisted refusal and action metadata must never be accepted as proof.
  const corruptRefusals: Array<(r: RunRecord) => void> = [
    (r) => r.assignments[0].handoffs[0].launchRefusal!.recordedAt = "not-a-date",
    (r) => r.assignments[0].handoffs[0].launchRefusal!.tool = "claude-code",
    (r) => r.assignments[0].handoffs[0].launchRefusal!.reason = " ",
    (r) => r.assignments[0].handoffs[0].launchRefusal!.coordinatorGeneration = 0,
    (r) =>
      r.assignments[0].handoffs[0].outcome = {
        status: "dispatched",
        recordedAt: LATER,
        reason: "started",
        sessionRef: "worker",
      },
    (r) => r.assignments[0].prAction!.head = "bad-sha",
    (r) => r.assignments[0].prAction!.promptDigest = "bad-digest",
    (r) => r.assignments[0].prAction!.worktreeDigest = "bad-digest",
    (r) => r.assignments[0].prAction!.worktree = "relative/path",
    (r) => r.assignments[0].prAction!.action = "fix-small",
  ];
  for (const corrupt of corruptRefusals) {
    const record = structuredClone(refused);
    corrupt(record);
    assertThrows(() => parseRunRecord(record, RUN_ID));
  }
  const consumedBeforeRefusal = structuredClone(initial);
  consumedBeforeRefusal.assignments[0].prAction!.launchConsumed = true;
  rule(() =>
    recordLaunchRefusal(consumedBeforeRefusal, prKey, "h-pr-1", {
      recordedAt: LATER,
      tool: "agy",
      reason: "busy",
      coordinatorGeneration: 1,
    }), "no unconsumed");
  rule(() =>
    recordLaunchRefusal(initial, prKey, "wrong-handoff", {
      recordedAt: LATER,
      tool: "agy",
      reason: "busy",
      coordinatorGeneration: 1,
    }), "cannot record");
  rule(() =>
    recordLaunchRefusal(initial, prKey, "h-pr-1", {
      recordedAt: LATER,
      tool: "agy",
      reason: "busy",
      coordinatorGeneration: 2,
    }), "does not match");
  // Duplicate refusal on the same handoff is rejected.
  rule(
    () =>
      recordLaunchRefusal(refused, prKey, "h-pr-1", {
        recordedAt: LATER,
        tool: "agy",
        reason: "second refusal",
        coordinatorGeneration: 1,
      }),
    "cannot record",
  );
  // Observed worker execution contradicts a recorded launch refusal.
  rule(
    () =>
      recordHandoffOutcome(refused, prKey, "h-pr-1", {
        reportedModel: "gemini-4-neon-high",
        sessionRef: "agy-conv-1",
      }, LATER),
    "contradicts",
  );

  // Coexisting launchRefusal with launchConsumed or started is rejected by parseRunRecord.
  const consumedWithRefusal = structuredClone(refused);
  consumedWithRefusal.assignments[0].prAction!.launchConsumed = true;
  assertThrows(
    () => parseRunRecord(consumedWithRefusal, RUN_ID),
    Error,
    "cannot coexist",
  );
  const startedWithRefusal = structuredClone(refused);
  startedWithRefusal.assignments[0].handoffs[0].started = {
    sessionRef: "agy-conv-1",
    reportedModel: "gemini-4-neon-high",
  };
  assertThrows(
    () => parseRunRecord(startedWithRefusal, RUN_ID),
    Error,
    "cannot coexist",
  );

  // Atomic failed-launch recovery records failed status + decision and clears ONLY target hold.
  const held: RunRecord = {
    ...refused,
    recoveryHolds: [prKey.toLowerCase(), unrelatedKey.toLowerCase()],
  };
  const recovered = recordPrFailedLaunchRecovery(held, {
    key: prKey,
    handoffId: "h-pr-1",
    reason: "An Antigravity process is already running",
    now: LATER,
  });
  assertEquals(parseRunRecord(JSON.parse(JSON.stringify(recovered)), RUN_ID), recovered);
  assertEquals(recovered.assignments[0].status, "failed");
  assertEquals(recovered.assignments[0].handoffs[0].outcome?.status, "failed");
  assertEquals(recovered.recoveryHolds, [unrelatedKey.toLowerCase()]);
  assertEquals(recovered.prRecoveryDecisions?.length, 1);
  assertEquals(recovered.prRecoveryDecisions?.[0].decision, "failed-launch-cleared");
  assertEquals(recovered.prRecoveryDecisions?.[0].handoffId, "h-pr-1");
  rule(() =>
    recordPrFailedLaunchRecovery(recovered, {
      key: prKey,
      handoffId: "h-pr-1",
      reason: "busy",
      now: LATER,
    }), "no active recovery hold");
  rule(() =>
    recordPrFailedLaunchRecovery(held, {
      key: prKey,
      handoffId: "wrong-handoff",
      reason: "busy",
      now: LATER,
    }), "pre-start refusal proof");
  const duplicateDecision = { ...held, prRecoveryDecisions: recovered.prRecoveryDecisions };
  rule(() =>
    recordPrFailedLaunchRecovery(duplicateDecision, {
      key: prKey,
      handoffId: "h-pr-1",
      reason: "busy",
      now: LATER,
    }), "already recorded");

  // Leftover hold on an already-failed launch with durable launchRefusal also succeeds.
  const failedWithLeftoverHold: RunRecord = {
    ...recordHandoffOutcome(refused, prKey, "h-pr-1", { notStarted: true }, LATER),
    recoveryHolds: [prKey.toLowerCase(), unrelatedKey.toLowerCase()],
  };
  const clearedLeftover = recordPrFailedLaunchRecovery(failedWithLeftoverHold, {
    key: prKey,
    handoffId: "h-pr-1",
    reason: "An Antigravity process is already running",
    now: LATER,
  });
  assertEquals(clearedLeftover.recoveryHolds, [unrelatedKey.toLowerCase()]);
  assertEquals(clearedLeftover.prRecoveryDecisions?.length, 1);

  // Missing launchRefusal or existing reviewPosts cannot clear.
  const unrefusedHeld: RunRecord = {
    ...initial,
    recoveryHolds: [prKey.toLowerCase()],
  };
  rule(
    () =>
      recordPrFailedLaunchRecovery(unrefusedHeld, {
        key: prKey,
        handoffId: "h-pr-1",
        reason: "no refusal",
        now: LATER,
      }),
    "pre-start refusal proof",
  );
  const postedHeld: RunRecord = {
    ...held,
    reviewPosts: [{
      key: prKey,
      handoffId: "h-pr-1",
      sessionId: "agy-conv-1",
      reviewer: "agy — Gemini Neon",
      head,
      baseBranch: "dev",
      baseTip: base,
      bodyDigest: "e".repeat(64),
      status: "posted",
    }],
  };
  rule(
    () =>
      recordPrFailedLaunchRecovery(postedHeld, {
        key: prKey,
        handoffId: "h-pr-1",
        reason: "busy",
        now: LATER,
      }),
    "review post already exists",
  );
});

Deno.test("recordNativeRead stores only references and fingerprints once and rejects replay or stale owners", () => {
  const codexWorker: WorkerRef = { tool: "codex", model: "gpt-6.2-sol", effort: "high" };
  let record = intended(codexWorker);
  record = recordHandoffOutcome(
    record,
    KEY,
    "handoff-1",
    {
      reportedModel: "gpt-6.2-sol",
      sessionRef: SESSION_B,
      observedEffort: "high",
      turnStatus: "finished",
    },
    NOW,
  );
  record = beginContinuation(record, KEY, "cont-1", NOW, {
    allowanceReservation: { allowances: ["codex"], reservedAt: NOW },
  });
  const evidenceRecord = structuredClone(record);
  const continuation = evidenceRecord.assignments[0].continuation!;
  continuation.allowanceClaim = "claim-1";
  continuation.heldReservation = { allowances: ["codex"], reservedAt: NOW };
  evidenceRecord.assignments[0].previousContinuations = [structuredClone(continuation)];
  assertEquals(parseRunRecord(structuredClone(evidenceRecord), RUN_ID), evidenceRecord);
  for (const field of ["continuation", "previousContinuations"] as const) {
    const bad = structuredClone(evidenceRecord);
    const item = field === "continuation"
      ? bad.assignments[0].continuation!
      : bad.assignments[0].previousContinuations![0];
    (item as unknown as Record<string, unknown>).allowanceClaim = 42;
    assertThrows(() => parseRunRecord(bad, RUN_ID));
    (item as unknown as Record<string, unknown>).allowanceClaim = "claim-1";
    (item as unknown as Record<string, unknown>).heldReservation = { allowances: [] };
    assertThrows(() => parseRunRecord(bad, RUN_ID));
  }
  const native = {
    path: `/root/director_${"a".repeat(32)}`,
    coordinatorSessionId: SESSION_A,
    sessionId: SESSION_B,
    priorTurnId: "turn-1",
    worktreeDigest: "1".repeat(64),
    promptDigest: "2".repeat(64),
    noticeDigest: "3".repeat(64),
    repairRefsDigest: "4".repeat(64),
  };
  record.assignments[0].continuation!.native = structuredClone(native);
  record = parseRunRecord(record, RUN_ID);

  const readInput = {
    turnId: "turn-2",
    preparationRef: "exec-prep-1",
    preparationDigest: "5".repeat(64),
    followupCallId: "call_follow_1",
    followupMessageDigest: "6".repeat(64),
    promptDigest: native.promptDigest,
    noticeDigest: native.noticeDigest,
    worktreeDigest: native.worktreeDigest,
    repairRefsDigest: native.repairRefsDigest,
  };
  const withRead = recordNativeRead(record, KEY, "cont-1", readInput, LATER);
  assertEquals(withRead.assignments[0].continuation?.native?.read, {
    ...readInput,
    recordedAt: LATER,
  });
  assertEquals(
    parseRunRecord(JSON.parse(JSON.stringify(withRead)), RUN_ID),
    JSON.parse(JSON.stringify(withRead)),
  );

  // Replay is refused.
  rule(() => recordNativeRead(withRead, KEY, "cont-1", readInput, LATER), "already read");

  // Stale coordinator after takeover is refused.
  const takenOver = takeOver(record, { sessionId: SESSION_B, author: ASTRA_AUTHOR }, LATER);
  rule(() => recordNativeRead(takenOver, KEY, "cont-1", readInput, LATER), "stale coordinator");

  // Released reservation is refused.
  const released = structuredClone(record);
  released.assignments[0].continuation!.allowanceReservation!.releasedAt = LATER;
  rule(
    () => recordNativeRead(released, KEY, "cont-1", readInput, LATER),
    "no longer active",
  );

  // Schema rejects raw text fields, equal prompt/notice digests, same turnId, or digest mismatches.
  for (
    const mutate of [
      (copy: RunRecord) => {
        (copy.assignments[0].continuation!.native as Record<string, unknown>).prompt = "raw text";
      },
      (copy: RunRecord) => {
        (copy.assignments[0].continuation!.native!.read as unknown as Record<string, unknown>)
          .instructions = "raw text";
      },
      (copy: RunRecord) => {
        copy.assignments[0].continuation!.native!.noticeDigest = native.promptDigest;
      },
      (copy: RunRecord) => {
        copy.assignments[0].continuation!.native!.read!.turnId = native.priorTurnId;
      },
      (copy: RunRecord) => {
        copy.assignments[0].continuation!.native!.read!.followupMessageDigest = native.promptDigest;
      },
      (copy: RunRecord) => {
        copy.assignments[0].continuation!.native!.read!.promptDigest = "9".repeat(64);
      },
      (copy: RunRecord) => {
        copy.assignments[0].continuation!.native!.read!.preparationRef = "has space";
      },
      (copy: RunRecord) => {
        copy.assignments[0].continuation!.native!.read!.repairRefsDigest = undefined;
      },
    ]
  ) {
    const bad = structuredClone(withRead);
    mutate(bad);
    assertThrows(() => parseRunRecord(bad, RUN_ID));
  }
});

const SPLIT = () => reservation({ "agy-gemini": 0.15, codex: 0.12 });
const held = () => heldRun(SPLIT());

function releaseRequest(overrides: Partial<AllowanceReleaseRequest> = {}): AllowanceReleaseRequest {
  return {
    runId: OTHER_RUN,
    coordinatorSessionId: SESSION_B,
    coordinatorGeneration: 1,
    key: OTHER_KEY,
    handoffId: "handoff-1",
    worker: NEON,
    shares: [{ allowance: "agy-gemini", roles: ["worker"], amount: 0.15 }],
    basis: "launch-refused",
    reason: "The launcher refused before it started a worker",
    evidence: "launch-receipt:1",
    ...overrides,
  };
}

Deno.test("releasing one share saves the decision, keeps the original evidence and leaves the rest", () => {
  const before = held();
  const after = releaseAllowanceShares(before, releaseRequest(), LATER);
  const saved = after.assignments[0].handoffs[0].allowanceReservation;
  assertEquals(saved, {
    ...SPLIT(),
    releases: [{
      allowance: "agy-gemini",
      roles: ["worker"],
      amount: 0.15,
      releasedAt: LATER,
      basis: "launch-refused",
      reason: "The launcher refused before it started a worker",
      evidence: "launch-receipt:1",
      decidedBy: { sessionId: SESSION_B, coordinatorGeneration: 1 },
    }],
  });
  // Only the reservation changes: the work stays with its owner and stays uncertain.
  const restored = structuredClone(after);
  delete restored.assignments[0].handoffs[0].allowanceReservation!.releases;
  assertEquals(restored, before);
  assertEquals(parseRunRecord(JSON.parse(JSON.stringify(after)), OTHER_RUN), after);
  rule(() => releaseAllowanceShares(after, releaseRequest(), LATER), "already released");
  const rest = releaseAllowanceShares(
    after,
    releaseRequest({ shares: [{ allowance: "codex", roles: ["reviewer"], amount: 0.12 }] }),
    LATER,
  );
  assertEquals(
    rest.assignments[0].handoffs[0].allowanceReservation?.releases?.map((item) => item.allowance),
    ["agy-gemini", "codex"],
  );
});

Deno.test("a release that does not match the current owner, attempt or amount changes nothing", () => {
  const share = { allowance: "agy-gemini" as const, roles: ["worker" as const], amount: 0.15 };
  const refused: Array<[string, Partial<AllowanceReleaseRequest>, string]> = [
    ["another run", { runId: RUN_ID }, "current coordinator"],
    ["another session", { coordinatorSessionId: SESSION_A }, "current coordinator"],
    ["an earlier generation", { coordinatorGeneration: 2 }, "current coordinator"],
    ["another assignment", { key: KEY }, "no longer holds"],
    ["a replaced handoff", { handoffId: "handoff-0" }, "no longer holds"],
    ["a missing continuation", { continuationId: "continuation-1" }, "continuation"],
    ["another model", { worker: { ...NEON, model: "gemini-4-hydrogen-high" } }, "worker"],
    ["another conversation", { worker: { ...NEON, sessionRef: "other" } }, "worker"],
    ["another checkout", { worktree: "/tmp/other" }, "worker"],
    ["no share", { shares: [] }, "selected share"],
    ["a repeated share", { shares: [share, share] }, "already released"],
    [
      "an unreserved share",
      { shares: [{ ...share, allowance: "claude-code" }] },
      "not reserved",
    ],
    ["another amount", { shares: [{ ...share, amount: 0.14 }] }, "amount differs"],
    ["an omitted amount", { shares: [{ allowance: "agy-gemini", roles: ["worker"] }] }, "amount"],
    ["the wrong role", { shares: [{ ...share, roles: ["reviewer"] }] }, "covers the worker"],
    ["a turn that never started", { basis: "turn-ended" }, "worker session"],
    ["no operator authorization", { basis: "operator-accepted" }, "authorization"],
    ["a borrowed authorization", { authorization: "approval:1" }, "authorization"],
    ["no reason", { reason: " " }, "reason"],
    ["no evidence", { evidence: "" }, "evidence"],
  ];
  for (const [name, change, message] of refused) {
    const before = held(), copy = structuredClone(before);
    assertThrows(
      () => releaseAllowanceShares(before, releaseRequest(change), LATER),
      RecordRuleError,
      message,
      name,
    );
    assertEquals(before, copy, name);
  }
  const taken = takeOver(held(), { sessionId: SESSION_A, author: ASTRA_AUTHOR }, LATER);
  rule(() => releaseAllowanceShares(taken, releaseRequest(), LATER), "current coordinator");
});

Deno.test("a worker and reviewer on one allowance are released together or not at all", () => {
  const shared = heldRun(reservation({ codex: 0.27 }), TERRA);
  const ask = (roles: AllowanceRole[]) =>
    releaseAllowanceShares(
      shared,
      releaseRequest({ worker: TERRA, shares: [{ allowance: "codex", roles, amount: 0.27 }] }),
      LATER,
    );
  rule(() => ask(["worker"]), "worker and reviewer");
  assertEquals(
    ask(["reviewer", "worker"]).assignments[0].handoffs[0].allowanceReservation?.releases?.[0]
      .roles,
    ["worker", "reviewer"],
  );
  // A direct review has no later reviewer to keep.
  const review = heldRun(reservation({ codex: 0.2 }), TERRA, "pr-review");
  assertEquals(
    reservationRoles(
      review,
      review.assignments[0],
      "handoff-1",
      reservation({ codex: 0.2 }),
      "codex",
    ),
    ["worker"],
  );
});

Deno.test("an original turn and its continuation are released separately", () => {
  const session = { ...NEON, sessionRef: "conversation-1" };
  const own = continuedRun(SPLIT(), reservation({ "agy-gemini": 0.1, codex: 0.05 }));
  rule(
    () =>
      releaseAllowanceShares(
        own,
        releaseRequest({ worker: session, basis: "turn-ended" }),
        LATER,
      ),
    "already released",
  );
  const after = releaseAllowanceShares(
    own,
    releaseRequest({
      worker: session,
      continuationId: "continuation-1",
      shares: [{ allowance: "agy-gemini", roles: ["worker"], amount: 0.1 }],
    }),
    LATER,
  );
  assertEquals(after.assignments[0].handoffs, own.assignments[0].handoffs);
  assertEquals(
    after.assignments[0].continuation?.allowanceReservation?.releases?.[0].amount,
    0.1,
  );
  // An older follow-up without its own reservation still spends the original's.
  const inherited = continuedRun(SPLIT(), undefined);
  delete inherited.assignments[0].handoffs[0].allowanceReservation!.releasedAt;
  rule(
    () =>
      releaseAllowanceShares(
        inherited,
        releaseRequest({ worker: session, basis: "turn-ended" }),
        LATER,
      ),
    "still depends",
  );
});

Deno.test("the next continuation keeps the replaced one's release evidence", () => {
  const saved = parseRunRecord(
    JSON.parse(JSON.stringify(replacedContinuation())),
    OTHER_RUN,
  );
  const assignment = saved.assignments[0];
  assertEquals(assignment.continuation?.id, "continuation-2");
  const [earlier] = assignment.settledContinuations!;
  assertEquals([earlier.id, earlier.attempted], ["continuation-1", false]);
  assertEquals(earlier.allowanceReservation.minimums, { "agy-gemini": 0.1, codex: 0.12 });
  assertEquals(
    earlier.allowanceReservation.releases?.map((item) => [item.allowance, item.amount]),
    [
      ["agy-gemini", 0.1],
    ],
  );
  // Its pending review can still be settled, by naming that continuation.
  const request = releaseRequest({
    worker: { ...NEON, sessionRef: "conversation-1" },
    continuationId: "continuation-1",
    shares: [{ allowance: "codex", roles: ["reviewer"], amount: 0.12 }],
  });
  const after = releaseAllowanceShares(saved, request, LATER);
  assertEquals(
    after.assignments[0].settledContinuations![0].allowanceReservation.releases?.length,
    2,
  );
  assertEquals(after.assignments[0].continuation, assignment.continuation);
  rule(
    () => releaseAllowanceShares(saved, { ...request, continuationId: "unknown" }, LATER),
    "current continuation",
  );
  for (
    const change of [
      { id: "continuation-2" },
      { attempted: "no" },
      { allowanceReservation: undefined },
    ]
  ) {
    const forged = structuredClone(saved);
    Object.assign(forged.assignments[0].settledContinuations![0], change);
    assertThrows(() => parseRunRecord(forged, OTHER_RUN), Error, "settledContinuations");
  }
});

Deno.test("a whole release needs a real time and cannot join separate releases", () => {
  const partly = releaseAllowanceShares(held(), releaseRequest(), LATER);
  for (
    const [run, releasedAt] of [[held(), "invalid"], [partly, "invalid"], [partly, LATER]] as const
  ) {
    const forged = structuredClone(run);
    forged.assignments[0].handoffs[0].allowanceReservation!.releasedAt = releasedAt;
    assertThrows(() => parseRunRecord(forged, OTHER_RUN), Error, "releasedAt");
  }
});

Deno.test("a released reservation cannot start, continue or be copied to another attempt", () => {
  const spent = releaseAllowanceShares(held(), releaseRequest(), LATER)
    .assignments[0].handoffs[0].allowanceReservation!;
  for (const used of [spent, { ...SPLIT(), releasedAt: LATER }]) {
    rule(() => heldRun(used), "fresh allowance reservation");
    rule(() => continuedRun(SPLIT(), used), "fresh allowance reservation");
  }
});

Deno.test("a later end keeps the share an earlier release left reserved", () => {
  const partly = releaseAllowanceShares(held(), releaseRequest(), LATER);
  const ended = recordHandoffOutcome(partly, OTHER_KEY, "handoff-1", {
    reportedModel: NEON.model,
    sessionRef: "conversation-1",
    turnStatus: "finished",
  }, LATER);
  const saved = ended.assignments[0].handoffs[0].allowanceReservation;
  assertEquals([saved?.releasedAt, saved?.releases?.length], [undefined, 1]);
});

Deno.test("an unreadable release makes the whole record unreadable", () => {
  const valid = releaseAllowanceShares(
    held(),
    releaseRequest({ basis: "operator-accepted", authorization: "approval:1" }),
    LATER,
  );
  const changes: Array<(release: Record<string, unknown>) => void> = [
    (item) => item.allowance = "claude-code",
    (item) => item.amount = 0.1,
    (item) => delete item.amount,
    (item) => item.roles = [],
    (item) => item.roles = ["worker", "worker"],
    (item) => item.roles = ["owner"],
    (item) => item.releasedAt = "yesterday",
    (item) => item.basis = "guess",
    (item) => item.reason = " ",
    (item) => delete item.evidence,
    (item) => delete item.decidedBy,
    (item) => item.decidedBy = { sessionId: SESSION_B, coordinatorGeneration: 0 },
    (item) => delete item.authorization,
  ];
  for (const change of changes) {
    const forged = structuredClone(valid);
    change(
      forged.assignments[0].handoffs[0].allowanceReservation!.releases![0] as unknown as Record<
        string,
        unknown
      >,
    );
    assertThrows(() => parseRunRecord(forged, OTHER_RUN), Error, "releases", change.toString());
  }
  for (const releases of [[], {}, "all"]) {
    const forged = structuredClone(valid) as unknown as {
      assignments: Array<{ handoffs: Array<{ allowanceReservation: Record<string, unknown> }> }>;
    };
    forged.assignments[0].handoffs[0].allowanceReservation.releases = releases;
    assertThrows(() => parseRunRecord(forged, OTHER_RUN));
  }
});

Deno.test("operational blockers validate, survive takeover, reject private logs, and stay compatible with older records", () => {
  const affectedIssue = "WebJamApps/web-jam-back#11";
  const secondAffected = "WebJamApps/web-jam-back#12";
  const toolingIssue = "WebJamApps/web-jam-tools#17";
  const prKey = "pr:WebJamApps/web-jam-back#42";
  const head = "a".repeat(40);
  const baseTip = "b".repeat(40);
  const toolRevision = "1".repeat(40);

  // Older record from before this feature has no operationalBlockers field.
  const older = fresh();
  assertEquals(operationalBlockersFor(older), []);
  assertEquals(parseRunRecord(JSON.parse(JSON.stringify(older)), RUN_ID), older);
  assertEquals(supportedRepository("webjamapps/WEB-JAM-TOOLS"), "WebJamApps/web-jam-tools");
  assertEquals(supportedRepository("OtherOrg/web-jam-tools"), undefined);

  const tracked: RunRecord = {
    ...addHandoffIntent(
      older,
      {
        repository: "WebJamApps/web-jam-back",
        number: 42,
        targetKind: "pr",
        skill: "fix-pr",
        worker: WORKERS.codex,
        pullRequest: { number: 42 },
        prAction: {
          linkedIssues: [affectedIssue.toLowerCase()],
          head,
          baseBranch: "dev",
          baseTip,
          promptDigest: "c".repeat(64),
          worktreeDigest: "d".repeat(64),
          worktree: "/tmp/fix-pr-42",
          action: "repair-base",
          reviewer: "Astra",
        },
      },
      "handoff-repair-1",
      NOW,
    ),
    issues: [
      { key: affectedIssue, status: "outstanding" },
      { key: secondAffected, status: "outstanding" },
      { key: "WebJamApps/web-jam-back#13", status: "completed" },
    ],
    dependencies: [
      { issue: affectedIssue, blockedBy: "WebJamApps/web-jam-back#14" },
    ],
  };
  assert(isRunTrackedIssue(tracked, affectedIssue));
  assert(isRunTrackedIssue(tracked, "WebJamApps/web-jam-back#14"));
  assertFalse(isRunTrackedIssue(tracked, "WebJamApps/web-jam-back#13"));
  assertFalse(isRunTrackedIssue(tracked, "WebJamApps/web-jam-back#999"));
  // An assignment alone must NOT qualify when issues, selectedIssueRefs, and dependencies are empty.
  const assignmentOnly: RunRecord = {
    ...tracked,
    issues: [],
    selectedIssueRefs: undefined,
    dependencies: [],
  };
  assertFalse(isRunTrackedIssue(assignmentOnly, affectedIssue));

  const validBlocker: OperationalBlocker = {
    id: "ob-1",
    issue: affectedIssue,
    pullRequest: {
      repository: "WebJamApps/web-jam-back",
      number: 42,
      head,
      baseBranch: "dev",
      baseTip,
    },
    assignment: prKey,
    handoffId: "handoff-repair-1",
    operation: "repair",
    observation: {
      ref: "handoff:handoff-repair-1",
      check: "pr_worktree_progress.baseTip",
      target: "a",
      observedAt: NOW,
      digest: "2".repeat(64),
    },
    toolRevision,
    blockerIssue: toolingIssue,
    reason: "pr_worktree_progress requires the prior baseTip even when it is an ancestor of dev",
    judgmentDigest: "3".repeat(64),
    coordinatorSessionId: SESSION_A,
    coordinatorGeneration: 1,
    lastCheckedAt: LATER,
    nextStep: "follow-upstream",
  };

  const withBlocker = addOperationalBlocker(tracked, validBlocker);
  assertEquals(operationalBlockersFor(withBlocker), [validBlocker]);
  assertEquals(parseRunRecord(JSON.parse(JSON.stringify(withBlocker)), RUN_ID), withBlocker);

  // Two distinct affected tasks may share one upstream tooling issue with distinct observations.
  const { pullRequest: _pr, assignment: _asgn, handoffId: _hid, ...baseBlocker } = validBlocker;
  const sharedTooling = addOperationalBlocker(withBlocker, {
    ...baseBlocker,
    id: "ob-2",
    issue: secondAffected,
    observation: {
      ...baseBlocker.observation,
      ref: "handoff:handoff-repair-2",
      digest: "6".repeat(64),
    },
    judgmentDigest: "7".repeat(64),
  });
  assertEquals(operationalBlockersFor(sharedTooling).length, 2);

  // An independent failure (distinct check/observation) on the same issue is preserved.
  const independentFailure = addOperationalBlocker(sharedTooling, {
    ...baseBlocker,
    id: "ob-3",
    operation: "review",
    observation: {
      ...baseBlocker.observation,
      ref: "handoff:handoff-review-1",
      check: "review_post.guard",
      digest: "8".repeat(64),
    },
    blockerIssue: "WebJamApps/web-jam-tools#19",
    judgmentDigest: "9".repeat(64),
  });
  assertEquals(operationalBlockersFor(independentFailure).length, 3);

  // Generation 1 operational blockers remain valid after takeover to generation 2.
  const handedOff = takeOver(
    independentFailure,
    { sessionId: SESSION_B, author: ASTRA_AUTHOR },
    LATER,
  );
  assertEquals(parseRunRecord(JSON.parse(JSON.stringify(handedOff)), RUN_ID), handedOff);

  // Duplicate id, duplicate link, and contradictory second selection for the same evidence are refused.
  rule(() => addOperationalBlocker(withBlocker, validBlocker), "already recorded");
  rule(
    () => addOperationalBlocker(withBlocker, { ...validBlocker, id: "ob-dup" }),
    "already recorded",
  );
  rule(
    () =>
      addOperationalBlocker(withBlocker, {
        ...validBlocker,
        id: "ob-contradict-digest",
        blockerIssue: "WebJamApps/web-jam-tools#18",
      }),
    "already recorded",
  );
  rule(
    () =>
      addOperationalBlocker(withBlocker, {
        ...validBlocker,
        id: "ob-contradict-obs",
        blockerIssue: "WebJamApps/web-jam-tools#18",
        judgmentDigest: "f".repeat(64),
      }),
    "already recorded",
  );

  // Stale owner/generation, PR-list scope, untracked/completed issue, mismatched operation, and superseded handoff fail.
  rule(
    () => addOperationalBlocker(handedOff, { ...validBlocker, id: "ob-stale" }),
    "current run coordinator and generation",
  );
  rule(
    () =>
      addOperationalBlocker(
        newRunRecord({
          runId: RUN_ID,
          scope: { kind: "prs", repository: "WebJamApps/web-jam-back", goal: "PRs" },
          coordinator: { sessionId: SESSION_A, author: ASTRA_AUTHOR },
          now: NOW,
        }),
        validBlocker,
      ),
    "pull request list",
  );
  rule(
    () => addOperationalBlocker(tracked, { ...validBlocker, issue: "WebJamApps/web-jam-back#999" }),
    "not an active selection",
  );
  rule(
    () => addOperationalBlocker(tracked, { ...validBlocker, issue: "WebJamApps/web-jam-back#13" }),
    "not an active selection",
  );
  rule(
    () => addOperationalBlocker(tracked, { ...validBlocker, handoffId: "missing-handoff" }),
    "does not belong",
  );
  rule(
    () => addOperationalBlocker(tracked, { ...validBlocker, operation: "review" }),
    "does not match current step",
  );
  const completedTracked = structuredClone(tracked);
  completedTracked.assignments[0].status = "completed";
  rule(
    () => addOperationalBlocker(completedTracked, validBlocker),
    "no longer a current stopped attempt",
  );
  rule(
    () =>
      addOperationalBlocker(tracked, {
        ...validBlocker,
        assignment: undefined,
        handoffId: "handoff-repair-1",
      }),
    "requires its assignment",
  );

  // Tampered, raw-log-bearing, or reference-invalid persisted entries fail closed in parseRunRecord.
  const corruptions: Array<(copy: RunRecord) => void> = [
    (copy) => {
      (copy.operationalBlockers![0] as unknown as Record<string, unknown>).rawLog = "full stderr";
    },
    (copy) => {
      (copy.operationalBlockers![0] as unknown as Record<string, unknown>).workerMessage =
        "use issue 17";
    },
    (copy) => {
      (copy.operationalBlockers![0].observation as unknown as Record<string, unknown>).stdout =
        "dump";
    },
    (copy) => {
      (copy.operationalBlockers![0] as unknown as Record<string, unknown>).observation = null;
    },
    (copy) => {
      copy.operationalBlockers![0].reason = "line1\nline2";
    },
    (copy) => {
      copy.operationalBlockers![0].blockerIssue = "OtherOrg/web-jam-tools#17";
    },
    (copy) => {
      copy.operationalBlockers![0].blockerIssue = affectedIssue;
    },
    (copy) => {
      copy.operationalBlockers![0].issue = prKey;
    },
    (copy) => {
      copy.operationalBlockers![0].toolRevision = "not-a-sha";
    },
    (copy) => {
      copy.operationalBlockers![0].observation.digest = "short";
    },
    (copy) => {
      copy.operationalBlockers![0].judgmentDigest = "short";
    },
    (copy) => {
      copy.operationalBlockers![0].coordinatorGeneration = 2;
    },
    (copy) => {
      // Unknown coordinator session at current generation.
      copy.operationalBlockers![0].coordinatorSessionId = "unknown-session";
    },
    (copy) => {
      // Nonexistent handoff on reload.
      copy.operationalBlockers![0].handoffId = "nonexistent-handoff";
    },
    (copy) => {
      // Nonexistent assignment on reload.
      copy.operationalBlockers![0].assignment = "pr:WebJamApps/web-jam-back#999";
    },
    (copy) => {
      // Unrelated PR on reload (mismatched with assignment).
      copy.operationalBlockers![0].pullRequest = {
        repository: "WebJamApps/web-jam-back",
        number: 999,
      };
    },
    (copy) => {
      // Unrelated PR on reload when assignment is omitted.
      copy.operationalBlockers![0].assignment = undefined;
      copy.operationalBlockers![0].handoffId = undefined;
      copy.operationalBlockers![0].pullRequest = {
        repository: "WebJamApps/web-jam-back",
        number: 999,
      };
    },
    (copy) => {
      // Operation incompatible with referenced assignment skill on reload.
      copy.operationalBlockers![0].operation = "review";
    },
    (copy) => {
      // Contradictory active link reusing the same observation on reload.
      copy.operationalBlockers!.push({
        ...structuredClone(copy.operationalBlockers![0]),
        id: "ob-contradict-reload",
        blockerIssue: "WebJamApps/web-jam-tools#18",
        judgmentDigest: "e".repeat(64),
      });
    },
    (copy) => {
      // Affected issue not in run's current or historical issues.
      copy.operationalBlockers![0].assignment = undefined;
      copy.operationalBlockers![0].handoffId = undefined;
      copy.operationalBlockers![0].pullRequest = undefined;
      copy.operationalBlockers![0].issue = "WebJamApps/web-jam-back#888";
    },
    (copy) => {
      copy.operationalBlockers![0].lastCheckedAt = "2026-12-18T08:00:00.000Z";
    },
    (copy) => {
      copy.operationalBlockers![0].nextStep = "retired";
    },
    (copy) => {
      copy.operationalBlockers![0].returnOutcome = {
        status: "retired",
        checkedAt: LATER,
        toolRevision,
        reason: "fixed",
      };
    },
    (copy) => {
      copy.scope = { kind: "prs", repository: "WebJamApps/web-jam-back", goal: "PRs" };
    },
  ];
  for (const corrupt of corruptions) {
    const bad = structuredClone(withBlocker);
    corrupt(bad);
    assertThrows(() => parseRunRecord(bad, RUN_ID));
  }

  // Unknown coordinator session for a historical generation also fails reload after takeover.
  const badHistoricalCoord = structuredClone(handedOff);
  badHistoricalCoord.operationalBlockers![0].coordinatorSessionId = "forged-gen-1-session";
  assertThrows(() => parseRunRecord(badHistoricalCoord, RUN_ID));

  // Credential-shaped text inside operational blocker evidence is refused before saving.
  const secretBlocker = structuredClone(withBlocker);
  secretBlocker.operationalBlockers![0].reason = `token ghp_${"A".repeat(36)} leaked`;
  rule(() => serializeRecord(secretBlocker), "credential-shaped");
});

Deno.test("older pre-feature records reload cleanly and interrupted operational-blocker saves keep the prior complete record", async () => {
  const dir = await Deno.makeTempDir({ prefix: "director-ob-store-" });
  try {
    const storeOptions = { stateDir: dir };
    const preFeature: RunRecord = {
      ...fresh(),
      issues: [{ key: "WebJamApps/web-jam-back#11", status: "outstanding" }],
    };
    await publishRecord(preFeature, storeOptions);

    // Reloading a pre-feature record without `operationalBlockers` succeeds with zero links.
    const reloadedOld = await readRun(RUN_ID, storeOptions);
    assert("record" in reloadedOld);
    assertEquals("operationalBlockers" in reloadedOld.record, false);
    assertEquals(operationalBlockersFor(reloadedOld.record), []);

    // Add a verified operational blocker and simulate an interrupted save before rename.
    const updated = addOperationalBlocker(reloadedOld.record, {
      id: "ob-interrupted",
      issue: "WebJamApps/web-jam-back#11",
      operation: "repair",
      observation: {
        ref: "handoff:h-1",
        check: "pr_worktree_progress.baseTip",
        target: "a",
        observedAt: NOW,
        digest: "4".repeat(64),
      },
      toolRevision: "1".repeat(40),
      blockerIssue: "WebJamApps/web-jam-tools#17",
      reason: "Tool check rejects ancestor baseTip",
      judgmentDigest: "5".repeat(64),
      coordinatorSessionId: SESSION_A,
      coordinatorGeneration: 1,
      lastCheckedAt: LATER,
      nextStep: "follow-upstream",
    });

    await assertRejects(
      () =>
        saveRecord(updated, {
          ...storeOptions,
          beforeRename: () => Promise.reject(new Error("simulated power loss")),
        }),
      RunStoreError,
      "simulated power loss",
    );
    // Partial/unrenamed `state.tmp` is ignored; `state.json` still holds the intact older record.
    const paths = runPaths(RUN_ID, storeOptions);
    assert((await Deno.stat(paths.temp)).isFile);
    const afterInterrupt = await readRun(RUN_ID, storeOptions);
    assert("record" in afterInterrupt);
    assertEquals(afterInterrupt.record, preFeature);
    assertEquals(operationalBlockersFor(afterInterrupt.record), []);

    // Completing the save atomically replaces `state.json` and survives reload.
    await saveRecord(updated, storeOptions);
    await assertRejects(() => Deno.stat(paths.temp), Deno.errors.NotFound);
    const afterSave = await readRun(RUN_ID, storeOptions);
    assert("record" in afterSave);
    assertEquals(operationalBlockersFor(afterSave.record), updated.operationalBlockers);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("record validation accepts agy as CoordinatorTool on coordinator, question reply and approval", () => {
  const base = newRunRecord({
    runId: "20261231T100000Z-agycoord",
    scope: {
      kind: "epic",
      repository: "WebJamApps/web-jam-tools",
      epic: 2575,
      goal: "Neon Director",
    },
    coordinator: {
      tool: "agy",
      sessionId: "conv-neon-1",
      author: "agy — Gemini Neon",
      invocation: { messageId: "0", timestamp: NOW, digest: "a".repeat(64) },
    },
    now: NOW,
  });
  const withReplyAndApproval: RunRecord = {
    ...base,
    pendingQuestions: [{
      id: "q-1",
      text: "Proceed?",
      holds: "run",
      pullRequest: null,
      from: "coordinator",
      askedAt: NOW,
      answer: {
        text: "yes",
        answeredAt: LATER,
        reply: { tool: "agy", sessionId: "conv-neon-1", messageId: "2", timestamp: LATER },
      },
    }],
    approvals: [{
      id: "a-1",
      action: "expand-urgent-epic",
      target: "webjamapps/web-jam-tools#2575",
      scope: "run",
      tool: "agy",
      sessionId: "conv-neon-1",
      recordedAt: LATER,
    }],
  };
  const parsed = parseRunRecord(withReplyAndApproval, base.runId);
  assertEquals(parsed.coordinator.tool, "agy");
  assertEquals(parsed.pendingQuestions[0].answer?.reply?.tool, "agy");
  assertEquals(parsed.approvals[0].tool, "agy");
  const bad = structuredClone(withReplyAndApproval) as unknown as {
    coordinator: { tool: string };
  };
  bad.coordinator.tool = "unknown-tool";
  assertThrows(() => parseRunRecord(bad, base.runId), Error, "coordinator.tool");
});

Deno.test("answerQuestion scopes duplicate reply detection to (tool, sessionId, messageId)", () => {
  const T1 = "2026-12-31T10:01:00.000Z";
  const T2 = "2026-12-31T10:02:00.000Z";
  const T3 = "2026-12-31T10:03:00.000Z";
  let rec = newRunRecord({
    runId: "20261231T100000Z-agyreply",
    scope: {
      kind: "epic",
      repository: "WebJamApps/web-jam-tools",
      epic: 2575,
      goal: "Neon Director",
    },
    coordinator: {
      tool: "agy",
      sessionId: "conv-A",
      author: "agy — Gemini Neon",
      invocation: { messageId: "0", timestamp: NOW, digest: "a".repeat(64) },
    },
    now: NOW,
  });
  rec = addPendingQuestion(rec, {
    id: "q-1",
    text: "First question?",
    holds: "run",
    pullRequest: null,
    from: "coordinator",
    askedAt: NOW,
  });
  rec = addPendingQuestion(rec, {
    id: "q-2",
    text: "Second question?",
    holds: "run",
    pullRequest: null,
    from: "coordinator",
    askedAt: T1,
  });
  rec = addPendingQuestion(rec, {
    id: "q-3",
    text: "Third question?",
    holds: "run",
    pullRequest: null,
    from: "coordinator",
    askedAt: T2,
  });
  // Conversation A answers q-1 at step 2.
  rec = answerQuestion(rec, "q-1", "yes", T1, {
    tool: "agy",
    sessionId: "conv-A",
    messageId: "2",
    timestamp: T1,
  });
  // After takeover to conversation B, step 2 of conv-B is a distinct reply and answers q-2 cleanly.
  rec = answerQuestion(rec, "q-2", "yes", T2, {
    tool: "agy",
    sessionId: "conv-B",
    messageId: "2",
    timestamp: T2,
  });
  assertEquals(rec.pendingQuestions[0].answer?.reply?.sessionId, "conv-A");
  assertEquals(rec.pendingQuestions[1].answer?.reply?.sessionId, "conv-B");
  // Reusing step 2 of conv-A (same tool, session, and messageId) to answer q-3 is still refused.
  assertThrows(
    () =>
      answerQuestion(rec, "q-3", "yes", T3, {
        tool: "agy",
        sessionId: "conv-A",
        messageId: "2",
        timestamp: T3,
      }),
    RecordRuleError,
    "already answered another question",
  );
  // Same sessionId and messageId on a different tool is distinct.
  rec = answerQuestion(rec, "q-3", "yes", T3, {
    tool: "codex",
    sessionId: "conv-A",
    messageId: "2",
    timestamp: T3,
  });
  assertEquals(rec.pendingQuestions[2].answer?.reply?.tool, "codex");
});
