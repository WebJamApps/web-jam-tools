import { assertEquals, assertThrows } from "@std/assert";
import {
  addHandoffIntent,
  newRunRecord,
  recordHandoffOutcome,
  setAssignmentProgress,
} from "../src/director/record.ts";
import { verifyRepairAssignment } from "../src/director/repair_authority.ts";
import { parseDirectorRepairArgs, repairTargetFromArgs } from "../src/director/repair_args.ts";

const now = "2026-12-18T00:00:00Z";
const identity = {
  coordinatorSession: "coordinator",
  coordinatorSkill: "director",
  workerTool: "codex" as const,
  workerSession: "worker",
};
const target = {
  repository: "WebJamApps/tools",
  assignmentNumber: 123,
  pullRequest: 123,
  handoffId: "handoff",
};

Deno.test("PR repair selectors distinguish an issue and require the exact PR", () => {
  const args = [
    "--director-run",
    "run",
    "--assignment",
    "pr:WebJamApps/tools#123",
    "--handoff",
    "handoff",
    "--target",
    "WebJamApps/tools#123",
    "--repo-dir",
    "/tmp/test",
  ];
  assertEquals(repairTargetFromArgs(parseDirectorRepairArgs(args)), {
    ...target,
    assignmentKind: "pr",
  });
  assertThrows(() => parseDirectorRepairArgs(args.with(7, "WebJamApps/tools#124")));
  assertThrows(() => parseDirectorRepairArgs(args.with(3, "pr:../tools#123")));
});

Deno.test("PR repair authority does not match an issue assignment of the same number", () => {
  const record = newRunRecord({
    runId: "20261218T000000Z-12345678",
    scope: { kind: "prs", repository: target.repository, goal: "repair" },
    coordinator: { sessionId: identity.coordinatorSession, author: "Codex — GPT-6.3 Astra" },
    now,
  });
  const intended = addHandoffIntent(
    record,
    {
      repository: target.repository,
      number: 123,
      targetKind: "pr",
      skill: "fix-pr",
      pullRequest: { number: 123 },
      prAction: {
        head: "a".repeat(40),
        baseBranch: "dev",
        baseTip: "b".repeat(40),
        promptDigest: "c".repeat(64),
        worktreeDigest: "d".repeat(64),
        action: "fix-small",
        reviewer: "Astra",
        worktree: "/tmp/example",
      },
      worker: { tool: "codex", model: "gpt-6.1-terra" },
    },
    target.handoffId,
    now,
  );
  const dispatched = recordHandoffOutcome(intended, "pr:WebJamApps/tools#123", target.handoffId, {
    reportedModel: "gpt-6.1-terra",
    sessionRef: identity.workerSession,
  }, now);
  const ready = setAssignmentProgress(dispatched, "pr:WebJamApps/tools#123", target.handoffId, {
    pullRequest: { number: 123 },
  });
  verifyRepairAssignment(ready, { ...target, assignmentKind: "pr" }, identity);
  assertThrows(() => verifyRepairAssignment(ready, target, identity));
  assertThrows(() =>
    verifyRepairAssignment(ready, { ...target, assignmentKind: "pr", pullRequest: 124 }, identity)
  );
});

Deno.test("repair authority binds the coordinator, exact PR, handoff and verified worker", () => {
  const record = newRunRecord({
    runId: "20261218T000000Z-12345678",
    scope: { kind: "urgent", repository: target.repository, goal: "repair" },
    coordinator: { sessionId: identity.coordinatorSession, author: "Codex — GPT-6.3 Astra" },
    now,
  });
  const intended = addHandoffIntent(
    record,
    {
      repository: target.repository,
      number: 123,
      skill: "fix-pr",
      worker: { tool: "codex", model: "gpt-6.1-terra" },
    },
    target.handoffId,
    now,
  );
  const dispatched = recordHandoffOutcome(intended, "WebJamApps/tools#123", target.handoffId, {
    reportedModel: "gpt-6.1-terra",
    sessionRef: identity.workerSession,
  }, now);
  const ready = setAssignmentProgress(dispatched, "WebJamApps/tools#123", target.handoffId, {
    pullRequest: { number: 123 },
  });
  verifyRepairAssignment(ready, target, identity);
  for (
    const bad of [
      { ...identity, coordinatorSession: "other" },
      { ...identity, coordinatorSkill: "fix-pr" },
      { ...identity, workerSession: "other" },
      { ...identity, workerTool: "agy" as const },
    ]
  ) {
    assertThrows(() => verifyRepairAssignment(ready, target, bad));
  }
  for (
    const bad of [{ ...target, repository: "WebJamApps/other" }, { ...target, pullRequest: 124 }, {
      ...target,
      handoffId: "other",
    }]
  ) {
    assertThrows(() => verifyRepairAssignment(ready, bad, identity));
  }
  assertThrows(() => verifyRepairAssignment(intended, target, identity));
  assertThrows(() => verifyRepairAssignment(dispatched, target, identity));
  assertThrows(() => verifyRepairAssignment({ ...ready, status: "paused" }, target, identity));

  const current = ready.assignments[0];
  for (const continuation of [{}, { outcome: { status: "uncertain" } }, null]) {
    assertThrows(() =>
      verifyRepairAssignment(
        {
          ...ready,
          assignments: [{ ...current, continuation } as typeof current],
        },
        target,
        identity,
      )
    );
  }
  verifyRepairAssignment(
    {
      ...ready,
      assignments: [
        { ...current, continuation: { outcome: { status: "observed" } } } as typeof current,
      ],
    },
    target,
    identity,
  );
  const transfer = {
    id: "transfer",
    assignment: current.key,
    previousHandoffId: "old",
    nextHandoffId: target.handoffId,
    previousSession: "old-session",
    originalModel: "model",
    previousLabel: "Opus" as const,
    workerLabel: "Terra" as const,
    worktree: "/tmp/worktree",
    pullRequest: 123,
    localBranch: "fix-pr/123",
    branchHead: "a".repeat(40),
    baseCommit: "b".repeat(40),
    worktreeDigest: "b".repeat(64),
    findingsDigest: "c".repeat(64),
    checksDigest: "d".repeat(64),
    pullRequestDigest: "f".repeat(64),
    reviewer: "reviewer",
    metadataDigest: "e".repeat(64),
    capacitySourceRef: "human-message",
    capacityObservedAt: now,
    capacityValidUntil: now,
    recordedAt: now,
  };
  for (const status of ["intended", "verified", "launching"] as const) {
    assertThrows(() =>
      verifyRepairAssignment(
        {
          ...ready,
          transferIntents: [{ ...transfer, status }],
        },
        target,
        identity,
      )
    );
  }
  assertThrows(() =>
    verifyRepairAssignment(
      {
        ...ready,
        transferIntents: [{ ...transfer, status: "completed", nextHandoffId: "old" }],
      },
      target,
      identity,
    )
  );
  verifyRepairAssignment(
    {
      ...ready,
      transferIntents: [{ ...transfer, status: "completed" }],
    },
    target,
    identity,
  );

  // The same repair can continue with a new verified worker after a completed transfer;
  // the former handoff and session must not regain authority.
  const replacement = {
    ...current,
    worker: { ...current.worker, sessionRef: "replacement" },
    handoffs: [{
      ...current.handoffs[0],
      id: "next",
      outcome: { ...current.handoffs[0].outcome!, sessionRef: "replacement" },
    }],
  };
  const transferred = {
    ...ready,
    assignments: [{ ...current, status: "released" as const }, replacement],
    transferIntents: [{
      ...transfer,
      previousHandoffId: target.handoffId,
      previousSession: identity.workerSession,
      nextHandoffId: "next",
      status: "completed" as const,
    }],
  };
  const nextTarget = { ...target, handoffId: "next" };
  const nextIdentity = { ...identity, workerSession: "replacement" };
  verifyRepairAssignment(transferred, nextTarget, nextIdentity);
  assertThrows(() => verifyRepairAssignment(transferred, target, identity));
  assertThrows(() => verifyRepairAssignment(transferred, nextTarget, identity));
});
