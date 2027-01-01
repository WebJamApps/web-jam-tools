import { reconcileAllowances } from "../src/director/automatic_release.ts";
import { assertEquals } from "@std/assert";
import { type ContinuationObservation, decideContinuation } from "../src/director/continuation.ts";
import {
  activeAssignment,
  addHandoffIntent,
  addPendingQuestion,
  answerQuestion,
  beginContinuation,
  newRunRecord,
  observeContinuation,
  parseRunRecord,
  recordContinuationRecovery,
  recordHandoffOutcome,
  releaseAllowanceShares,
  setAssignmentProgress,
} from "../src/director/record.ts";

Deno.test("paused workers continue only when authorized and identified", () => {
  const paused = {
    state: "paused" as const,
    sessionRef: "session-1",
    authorizedWorkRemains: true,
    madeProgress: true,
    previousPromptWithoutProgress: false,
  };
  assertEquals(decideContinuation(paused), { action: "continue", sessionRef: "session-1" });
  assertEquals(decideContinuation({ ...paused, sessionRef: " " }).action, "refuse");
  assertEquals(decideContinuation({ ...paused, authorizedWorkRemains: false }).action, "refuse");
  assertEquals(
    decideContinuation({ ...paused, madeProgress: false, previousPromptWithoutProgress: true })
      .action,
    "ask-obstacle",
  );
});

Deno.test("running, completed, blocked and unreadable evidence do not trigger a retry", () => {
  assertEquals(decideContinuation({ state: "running" }).action, "wait");
  assertEquals(decideContinuation({ state: "complete" }).action, "advance");
  assertEquals(
    decideContinuation({ state: "blocked", reason: "approval pending" }).action,
    "refuse",
  );
  assertEquals(decideContinuation({ state: "unknown", reason: "unreadable" }).action, "refuse");
});

Deno.test("malformed observations cannot authorize continuation", () => {
  for (
    const evidence of [
      { state: "paused", authorizedWorkRemains: true },
      { state: "paused", sessionRef: "s", authorizedWorkRemains: true },
      { state: "unrecognized" },
    ]
  ) {
    assertEquals(decideContinuation(evidence as ContinuationObservation).action, "refuse");
  }
});

Deno.test("recordContinuationRecovery preserves original attempt, saved answers, and reserves one successor on refusal", async () => {
  const now = "2026-12-21T00:00:00.000Z";
  const key = "WebJamApps/web-jam-tools#2438";
  const handoffId = "11111111-1111-4111-8111-111111111111";
  let rec = newRunRecord({
    runId: "20261221T000000Z-12345678",
    scope: { kind: "epic", repository: "WebJamApps/web-jam-tools", epic: 2352, goal: "Epic" },
    coordinator: { sessionId: "sess-a", author: "Codex — GPT-6.3 Astra" },
    now,
  });
  rec = addHandoffIntent(
    rec,
    {
      repository: "WebJamApps/web-jam-tools",
      number: 2438,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    },
    handoffId,
    now,
  );
  rec = recordHandoffOutcome(
    rec,
    key,
    handoffId,
    {
      reportedModel: "gemini-4-neon-high",
      sessionRef: "conv-1",
      observedEffort: "high",
      turnStatus: "finished",
    },
    now,
  );
  rec = setAssignmentProgress(rec, key, handoffId, {
    worktree: "/tmp/agy-worktrees/wt-2438",
    worktreeDigest: "a".repeat(64),
  });
  rec = addPendingQuestion(rec, {
    id: "q-1",
    text: "Proceed?",
    from: "agy conv-1",
    assignment: key,
    askedAt: now,
  });
  rec = answerQuestion(rec, "q-1", "Yes, continue.", now);
  rec = beginContinuation(rec, key, "cont-1", now, {
    allowanceReservation: {
      allowances: ["agy-gemini", "codex"],
      reservedAt: now,
    },
  });
  rec = observeContinuation(rec, key, "cont-1", { exitCode: 1 }, false, undefined, now);

  const partiallyReleased = releaseAllowanceShares(rec, {
    runId: rec.runId,
    coordinatorSessionId: rec.coordinator.sessionId,
    coordinatorGeneration: rec.coordinator.generation,
    key,
    handoffId,
    continuationId: "cont-1",
    worker: rec.assignments[0].worker,
    worktree: rec.assignments[0].worktree,
    shares: [{ allowance: "agy-gemini", roles: ["worker"] }],
    basis: "operator-accepted",
    reason: "Worker share released",
    evidence: "receipt",
    authorization: "approved",
  }, now);
  const recoveredPartial = recordContinuationRecovery(partiallyReleased, {
    key,
    continuationId: "cont-1",
    decision: "refused-before-delivery",
    evidenceSource: "launcher-receipt",
    reason: "worker-busy",
    now,
  });
  parseRunRecord(recoveredPartial, recoveredPartial.runId);
  assertEquals(
    activeAssignment(recoveredPartial, key)?.continuation?.allowanceReservation?.releases?.length,
    1,
  );
  const observedInput = structuredClone(partiallyReleased);
  const observedId = "22222222-2222-4222-8222-222222222222";
  observedInput.assignments[0].continuation!.id = observedId;
  const observedPartial = recordContinuationRecovery(observedInput, {
    key,
    continuationId: observedId,
    decision: "message-arrived-finished",
    evidenceSource: "transcript",
    reason: "verified result",
    now,
    finished: {
      turnStatus: "finished",
      observableChange: true,
      observedEffort: "high",
      observedUltracode: "off",
      worktreeDigest: "a".repeat(64),
    },
  });
  parseRunRecord(observedPartial, observedPartial.runId);
  assertEquals(
    activeAssignment(observedPartial, key)?.continuation?.allowanceReservation?.releases?.length,
    1,
  );

  // Indeterminate holds without releasing reservation.
  const indet = recordContinuationRecovery(rec, {
    key,
    continuationId: "cont-1",
    decision: "indeterminate",
    evidenceSource: "insufficient",
    reason: "Missing refusal receipt",
    now,
  });
  assertEquals(indet.recoveryHolds, [key.toLowerCase()]);
  assertEquals(
    activeAssignment(indet, key)?.continuation?.allowanceReservation?.releasedAt,
    undefined,
  );

  // Refused before delivery archives original attempt with finding, releases old reservation,
  // preserves answered question, and reserves one successor.
  const retried = recordContinuationRecovery(rec, {
    key,
    continuationId: "cont-1",
    decision: "refused-before-delivery",
    evidenceSource: "launcher-receipt",
    reason: "worker-busy",
    now,
    clearHold: true,
    reserveSuccessor: {
      successorId: "cont-2",
      allowanceReservation: { allowances: ["agy-gemini", "codex"], reservedAt: now },
    },
  });
  const reconciled = await reconcileAllowances(retried, {
    inspectAllowanceWorker: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
    readExternalJobs: () => Promise.resolve([]),
    readTerminalOrigin: () => Promise.resolve(undefined),
  }, now);
  const assignment = activeAssignment(reconciled, key)!;
  assertEquals(assignment.continuation?.id, "cont-2");
  assertEquals(assignment.continuation?.predecessorId, "cont-1");
  assertEquals(assignment.previousContinuations?.length, 1);
  assertEquals(assignment.previousContinuations?.[0].id, "cont-1");
  assertEquals(assignment.previousContinuations?.[0].recovery?.decision, "refused-before-delivery");
  assertEquals(assignment.previousContinuations?.[0].recovery?.successorContinuationId, "cont-2");
  const decision = assignment.previousContinuations?.[0].allowanceReservation?.releases;
  assertEquals(decision?.map((r) => [r.allowance, r.basis, r.releasedAt]), [[
    "agy-gemini",
    "launch-refused",
    now,
  ]]);
  assertEquals(assignment.settledContinuations?.[0].allowanceReservation.releases, decision);
  assertEquals(assignment.continuation?.allowanceReservation?.releases, undefined);
  assertEquals(retried.pendingQuestions[0].answer?.text, "Yes, continue.");
  assertEquals(retried.continuationRecoveryDecisions?.length, 1);
});
