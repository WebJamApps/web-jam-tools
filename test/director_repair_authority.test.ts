import { assertEquals, assertThrows } from "@std/assert";
import {
  addHandoffIntent,
  addPendingQuestion,
  answerQuestion,
  newRunRecord,
  parseRunRecord,
  recordHandoffOutcome,
  setAssignmentProgress,
  setVerifiedRepairTarget,
  type VerifiedRepairTarget,
} from "../src/director/record.ts";
import {
  verifyBoundRepairTarget,
  verifyRepairAssignment,
} from "../src/director/repair_authority.ts";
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

Deno.test("repair authority enforces coordinator generation, recovery holds and started Claude/agy PR workers", () => {
  const baseRecord = newRunRecord({
    runId: "20261218T000000Z-12345678",
    scope: { kind: "prs", repository: target.repository, goal: "repair" },
    coordinator: { sessionId: identity.coordinatorSession, author: "Codex — GPT-6.3 Astra" },
    now,
  });
  const prAction = {
    head: "a".repeat(40),
    baseBranch: "dev",
    baseTip: "b".repeat(40),
    promptDigest: "c".repeat(64),
    worktreeDigest: "d".repeat(64),
    action: "fix-small" as const,
    reviewer: "Astra",
    worktree: "/tmp/fix-pr-123",
    launchConsumed: true as const,
  };
  for (
    const worker of [
      { tool: "claude-code" as const, model: "claude-opus-5-5", effort: "high", ultracode: false },
      { tool: "agy" as const, model: "gemini-4-hydrogen-high", effort: "high" },
    ]
  ) {
    const intended = addHandoffIntent(
      baseRecord,
      {
        repository: target.repository,
        number: 123,
        targetKind: "pr",
        skill: "fix-pr",
        pullRequest: { number: 123 },
        prAction,
        worker,
      },
      target.handoffId,
      now,
    );
    const prTarget = { ...target, assignmentKind: "pr" as const };
    const workerIdentity = {
      ...identity,
      coordinatorGeneration: 1,
      workerTool: worker.tool,
      workerSession: "worker-started",
    };
    // Before onStart observation, even allowStartedPrWorker must refuse.
    assertThrows(() =>
      verifyRepairAssignment(intended, prTarget, {
        ...workerIdentity,
        allowStartedPrWorker: true,
      })
    );
    const started = structuredClone(intended);
    started.assignments[0].handoffs[0].started = {
      sessionRef: "worker-started",
      reportedModel: worker.model,
    };
    // Push path (allowStartedPrWorker omitted/false) still requires dispatched.
    assertThrows(() => verifyRepairAssignment(started, prTarget, workerIdentity));
    // Pre-edit target resolution admits the observed started Claude/agy worker.
    verifyRepairAssignment(started, prTarget, { ...workerIdentity, allowStartedPrWorker: true });
    // Mismatched coordinator generation, pending recovery or recovery hold must refuse.
    assertThrows(() =>
      verifyRepairAssignment(started, prTarget, {
        ...workerIdentity,
        coordinatorGeneration: 2,
        allowStartedPrWorker: true,
      })
    );
    assertThrows(() =>
      verifyRepairAssignment(
        { ...started, recoveryPending: "aaaaaaaa-1111-4111-8111-111111111111" },
        prTarget,
        { ...workerIdentity, allowStartedPrWorker: true },
      )
    );
    assertThrows(() =>
      verifyRepairAssignment(
        { ...started, recoveryHolds: ["pr:WebJamApps/tools#123"] },
        prTarget,
        { ...workerIdentity, allowStartedPrWorker: true },
      )
    );
  }
  // A Codex worker arriving before observe-codex (status intended) is never admitted.
  const codexIntended = addHandoffIntent(
    baseRecord,
    {
      repository: target.repository,
      number: 123,
      targetKind: "pr",
      skill: "fix-pr",
      pullRequest: { number: 123 },
      prAction,
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    },
    target.handoffId,
    now,
  );
  codexIntended.assignments[0].handoffs[0].started = {
    sessionRef: "codex-unobserved",
    reportedModel: "gpt-6.1-terra",
  };
  const admit = (run: typeof codexIntended, allowStartedPrWorker = true) =>
    verifyRepairAssignment(run, { ...target, assignmentKind: "pr" }, {
      ...identity,
      coordinatorGeneration: 1,
      workerSession: "codex-unobserved",
      allowStartedPrWorker,
    });
  assertThrows(() => admit(codexIntended));
  // Under Claude Code, Director starts the worker itself, so its recorded start is an observation.
  const launched = structuredClone(codexIntended);
  launched.coordinator.tool = "claude-code";
  admit(launched);
  assertThrows(() => admit(launched, false));
  delete launched.assignments[0].handoffs[0].started;
  assertThrows(() => admit(launched));
});

Deno.test("bound repair target rejects every single-field mismatch and conflicting pair across all dimensions", () => {
  const head = "a".repeat(40), reportedBase = "1".repeat(40), baseTip = "b".repeat(40);
  const run = newRunRecord({
    runId: "20261218T000000Z-12345678",
    scope: { kind: "prs", repository: target.repository, goal: "repair" },
    coordinator: { sessionId: identity.coordinatorSession, author: "Codex — GPT-6.3 Astra" },
    now,
  });
  const intended = addHandoffIntent(
    run,
    {
      repository: target.repository,
      number: 123,
      targetKind: "pr",
      skill: "fix-pr",
      pullRequest: { number: 123 },
      prAction: {
        head,
        baseBranch: "dev",
        baseTip,
        promptDigest: "c".repeat(64),
        worktreeDigest: "d".repeat(64),
        action: "fix-small",
        reviewer: "Astra",
        worktree: "/tmp/fix-pr-123",
      },
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    },
    target.handoffId,
    now,
  );
  const ready = recordHandoffOutcome(intended, "pr:WebJamApps/tools#123", target.handoffId, {
    reportedModel: "gpt-6.1-terra",
    sessionRef: identity.workerSession,
    observedEffort: "high",
  }, now);
  const prTarget = { ...target, assignmentKind: "pr" as const };
  const prIdentity = { ...identity, coordinatorGeneration: 1 };
  const bound: VerifiedRepairTarget = {
    runId: ready.runId,
    coordinatorSessionId: identity.coordinatorSession,
    coordinatorGeneration: 1,
    assignment: "pr:WebJamApps/tools#123",
    handoffId: target.handoffId,
    workerTool: "codex",
    workerModel: "gpt-6.1-terra",
    workerSession: identity.workerSession,
    workerAuthor: "Codex — GPT-6.1 Terra",
    repository: target.repository,
    number: 123,
    branch: "feature/fix",
    head,
    baseBranch: "dev",
    reportedBase,
    baseTip,
    worktree: "/tmp/fix-pr-123",
    checkoutBranch: "fix-pr/123",
    localHead: head,
    verifiedAt: now,
  };
  const live = {
    worktree: "/tmp/fix-pr-123",
    originRepository: target.repository,
    branch: "feature/fix",
    checkoutBranch: "fix-pr/123",
    pullRequest: 123,
    head,
    baseBranch: "dev",
    reportedBase,
    baseTip,
    localHead: head,
  };

  verifyBoundRepairTarget(ready, prTarget, prIdentity, bound, live);
  const named = structuredClone(ready);
  named.assignments[0].prAction!.headBranch = bound.branch;
  verifyBoundRepairTarget(named, prTarget, prIdentity, bound, live);
  named.assignments[0].prAction!.headBranch = "feature/renamed";
  assertThrows(
    () => verifyBoundRepairTarget(named, prTarget, prIdentity, bound, live),
    Error,
    "moved since the handoff",
  );

  // Persist verifiedTarget onto handoff and round-trip through parseRunRecord.
  const persisted = setVerifiedRepairTarget(
    ready,
    "pr:WebJamApps/tools#123",
    target.handoffId,
    bound,
  );
  assertEquals(
    parseRunRecord(JSON.parse(JSON.stringify(persisted)), persisted.runId).assignments[0]
      .handoffs[0].verifiedTarget,
    bound,
  );

  // Vary each of the 10 dimensions independently: every single mismatch must refuse.
  const singleMutations: Array<[string, Partial<VerifiedRepairTarget>, Partial<typeof live>]> = [
    ["run", { runId: "20261218T000000Z-99999999" }, {}],
    ["coordinator generation", { coordinatorGeneration: 2 }, {}],
    ["assignment", { assignment: "pr:WebJamApps/tools#124" }, {}],
    ["handoff", { handoffId: "other-handoff" }, {}],
    ["observed session", { workerSession: "other-worker" }, {}],
    ["checkout", { worktree: "/tmp/fix-pr-999" }, {}],
    ["origin", {}, { originRepository: "WebJamApps/other" }],
    ["branch", { branch: "feature/moved" }, {}],
    ["checkout branch", { checkoutBranch: "other-branch" }, {}],
    ["PR number", { number: 124 }, {}],
    ["head commit", { head: "9".repeat(40) }, {}],
    ["base tip commit", { baseTip: "8".repeat(40) }, {}],
    ["local HEAD commit", { localHead: "7".repeat(40) }, {}],
    ["reported base commit", { reportedBase: "6".repeat(40) }, {}],
  ];
  for (const [label, boundDiff, liveDiff] of singleMutations) {
    assertThrows(
      () =>
        verifyBoundRepairTarget(
          ready,
          prTarget,
          prIdentity,
          { ...bound, ...boundDiff },
          { ...live, ...liveDiff },
        ),
      Error,
      undefined,
      `Expected refusal for single mismatch: ${label}`,
    );
  }

  // Conflicting pairs across identifiers and live git/PR evidence.
  const pairMutations: Array<[string, Partial<VerifiedRepairTarget>, Partial<typeof live>]> = [
    [
      "stale generation + moved baseTip",
      { coordinatorGeneration: 2, baseTip: "8".repeat(40) },
      { baseTip: "8".repeat(40) },
    ],
    [
      "wrong handoff + wrong observed session",
      { handoffId: "other-handoff", workerSession: "other-worker" },
      {},
    ],
    [
      "wrong origin + wrong PR",
      { repository: "WebJamApps/other", number: 124 },
      { originRepository: "WebJamApps/other", pullRequest: 124 },
    ],
    [
      "wrong checkout + moved local HEAD",
      { worktree: "/tmp/other", localHead: "7".repeat(40) },
      { worktree: "/tmp/other", localHead: "7".repeat(40) },
    ],
    [
      "wrong run + wrong assignment",
      { runId: "20261218T000000Z-88888888", assignment: "WebJamApps/tools#123" },
      {},
    ],
    [
      "moved branch + moved head commit",
      { branch: "feature/other", head: "9".repeat(40) },
      { branch: "feature/other", head: "9".repeat(40) },
    ],
  ];
  for (const [label, boundDiff, liveDiff] of pairMutations) {
    assertThrows(
      () =>
        verifyBoundRepairTarget(
          ready,
          prTarget,
          prIdentity,
          { ...bound, ...boundDiff },
          { ...live, ...liveDiff },
        ),
      Error,
      undefined,
      `Expected refusal for conflicting pair: ${label}`,
    );
  }

  // Damaged verifiedTarget in saved record fails parseRunRecord (indeterminate fails closed).
  const damaged = structuredClone(persisted);
  damaged.assignments[0].handoffs[0].verifiedTarget!.head = "not-a-sha";
  assertThrows(() => parseRunRecord(damaged, damaged.runId));

  // Stale coordinator generation cannot overwrite a newer verifiedTarget.
  const gen2 = {
    ...persisted,
    coordinator: { ...persisted.coordinator, generation: 2 },
  };
  const gen2Saved = setVerifiedRepairTarget(gen2, "pr:WebJamApps/tools#123", target.handoffId, {
    ...bound,
    coordinatorGeneration: 2,
  });
  assertThrows(() =>
    setVerifiedRepairTarget(gen2Saved, "pr:WebJamApps/tools#123", target.handoffId, bound)
  );
});

Deno.test("allowOpenQuestionId permits only read-only matching of that single open question", () => {
  const local = "a".repeat(40), remote = "b".repeat(40), base = "c".repeat(40);
  const baseRecord = newRunRecord({
    runId: "20261227T000000Z-12345678",
    scope: { kind: "urgent", repository: "WebJamApps/JaMmusic", goal: "urgent" },
    coordinator: { sessionId: identity.coordinatorSession, author: "Codex — GPT-6.3 Astra" },
    now,
  });
  const ready = setAssignmentProgress(
    recordHandoffOutcome(
      addHandoffIntent(
        baseRecord,
        {
          repository: "WebJamApps/JaMmusic",
          number: 1576,
          skill: "fix-pr",
          worker: { tool: "codex", model: "gpt-6.1-terra" },
        },
        "handoff-1576",
        now,
      ),
      "WebJamApps/JaMmusic#1576",
      "handoff-1576",
      { reportedModel: "gpt-6.1-terra", sessionRef: identity.workerSession },
      now,
    ),
    "WebJamApps/JaMmusic#1576",
    "handoff-1576",
    { pullRequest: { number: 1576 } },
  );
  const repairTarget = {
    repository: "WebJamApps/JaMmusic",
    assignmentNumber: 1576,
    pullRequest: 1576,
    handoffId: "handoff-1576",
  };
  const withBound = addPendingQuestion(ready, {
    id: "q-fp",
    assignment: "WebJamApps/JaMmusic#1576",
    from: "coordinator",
    text: "Prepared force push",
    repairPush: {
      runId: ready.runId,
      coordinatorSessionId: identity.coordinatorSession,
      coordinatorGeneration: 1,
      assignment: "WebJamApps/JaMmusic#1576",
      handoffId: "handoff-1576",
      repository: "WebJamApps/JaMmusic",
      pullRequest: 1576,
      branch: "repair",
      localCommit: local,
      remoteCommit: remote,
      baseCommit: base,
    },
    askedAt: now,
  });
  // Round-trip validation of repairPush binding and rejection of damaged short SHAs.
  assertEquals(
    parseRunRecord(JSON.parse(JSON.stringify(withBound)), withBound.runId).pendingQuestions[0]
      .repairPush?.localCommit,
    local,
  );
  const shortSha = structuredClone(withBound);
  shortSha.pendingQuestions[0].repairPush!.localCommit = "88d1ae7e";
  assertThrows(() => parseRunRecord(shortSha, shortSha.runId));

  // Ordinary repair check (without allowOpenQuestionId) blocks while q-fp is open.
  assertThrows(
    () => verifyRepairAssignment(withBound, repairTarget, identity),
    Error,
    "original permission check",
  );
  // Read-only verification with allowOpenQuestionId passes only for q-fp itself.
  verifyRepairAssignment(withBound, repairTarget, { ...identity, allowOpenQuestionId: "q-fp" });
  assertThrows(
    () =>
      verifyRepairAssignment(withBound, repairTarget, {
        ...identity,
        allowOpenQuestionId: "other-id",
      }),
    Error,
    "original permission check",
  );

  // A question for the whole run or this pull request holds later work. This repair carries on.
  for (
    const later of [
      { holds: "run" as const, pullRequest: null },
      {
        holds: "pull-request" as const,
        pullRequest: { repository: "WebJamApps/JaMmusic", number: 1576 },
      },
    ]
  ) {
    const question = { id: "q-later", from: "coordinator", text: "Later work?", askedAt: now };
    verifyRepairAssignment(
      addPendingQuestion(withBound, { ...question, ...later }),
      repairTarget,
      { ...identity, allowOpenQuestionId: "q-fp" },
    );
  }

  // Another unanswered question on this assignment still blocks even with allowOpenQuestionId.
  const withSecond = addPendingQuestion(withBound, {
    id: "q-other",
    assignment: "WebJamApps/JaMmusic#1576",
    from: "coordinator",
    text: "Another decision about this repair?",
    askedAt: now,
  });
  assertThrows(
    () =>
      verifyRepairAssignment(withSecond, repairTarget, {
        ...identity,
        allowOpenQuestionId: "q-fp",
      }),
    Error,
    "original permission check",
  );
  // An unrelated pending question on a DIFFERENT assignment does not block this repair.
  const withOtherAssignment = structuredClone(withBound);
  withOtherAssignment.pendingQuestions.push({
    id: "q-other-assignment",
    assignment: "WebJamApps/JaMmusic#9999",
    from: "coordinator",
    text: "Other assignment decision?",
    askedAt: now,
  });
  verifyRepairAssignment(withOtherAssignment, repairTarget, {
    ...identity,
    allowOpenQuestionId: "q-fp",
  });

  // Once q-fp is answered, ordinary check passes unless another applicable question remains open.
  const answered = answerQuestion(withSecond, "q-fp", "force push WebJamApps/JaMmusic#1576", now);
  assertThrows(
    () => verifyRepairAssignment(answered, repairTarget, identity),
    Error,
    "original permission check",
  );
  const answeredOnly = answerQuestion(
    withOtherAssignment,
    "q-fp",
    "force push WebJamApps/JaMmusic#1576",
    now,
  );
  verifyRepairAssignment(answeredOnly, repairTarget, identity);
});
