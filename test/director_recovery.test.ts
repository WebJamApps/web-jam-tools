import { replayRepair } from "./support/director_delivery_fixture.ts";
import { offer } from "./fixtures/agent_messages.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  reconcileHeldAssignment,
  recoverIssueContinuation,
  resumeAndReconcile,
  type TrustedLaunchTrace,
} from "../src/director/recovery.ts";
import {
  hasRemoteActivitySinceAttempt,
  livePrRecoveryPlan,
} from "../src/director/recovery_plan.ts";
import {
  idleRepairCheckout,
  initRealRepairFixtureRepo,
  runRealGit,
} from "./support/director_repair_git.ts";
import { verifyRepairCheckout } from "../src/director/repair_checkout.ts";
import { localRecoverySource } from "../src/director/recovery_source.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { resumeAgy, resumeClaude } from "../src/director/dispatch.ts";
import { prepareExternalReceipt, verifyExternalReceipt } from "../src/director/external_receipt.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import {
  advanceRepairCheckout,
  associateVerifiedIssuePr,
  claimAssignment,
  claimContinuation,
  claimPullRequestAction,
  completePrRun,
  consumePrLaunch,
  recheckContinuation,
  recordAnswer,
  recordAssignmentProgress,
  recordContinuation,
  recordNativeContinuation,
  recordOutcome,
  recordPrLaunchRefusal,
  recordQuestion,
  refreshPullRequestRun,
  reserveRepairCheckout,
  resumeRun,
  startRun,
  transitionContinuationLaunch,
} from "../src/director/run.ts";
import { finishPrHandoff, launchPrHandoff, preparePrHandoff } from "../src/director/pr_handoff.ts";
import { captureReviewPost, saveReviewPost } from "../src/director/review_post.ts";
import { parseRunRecord, type WorkerRef } from "../src/director/record.ts";
import { directorCommand } from "../scripts/director.ts";
import { newRunId, readRun, runPaths, saveRecord } from "../src/director/store.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import { discoverFixture, discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  recordFixtureRefusal,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const repo = EPIC_SCOPE.repository;
const head = "b".repeat(40), base = "a".repeat(40);
Deno.test("recovery distinguishes earlier human feedback from signed review and uncertain activity", () => {
  const intendedAt = "2026-12-20T14:00:00.000Z";
  const review = {
    body: "Please fix the line",
    submittedAt: "2026-12-20T13:00:00.000Z",
    commit: { oid: head },
  };
  assertEquals(
    hasRemoteActivitySinceAttempt({ reviews: [review], comments: [] }, intendedAt, head),
    false,
  );
  assertEquals(
    hasRemoteActivitySinceAttempt(
      {
        reviews: [{
          ...review,
          body: "## PR Review Summary\n🤖 Reviewed by Codex — GPT-6.3 Astra",
        }],
        comments: [],
      },
      intendedAt,
      head,
    ),
    true,
  );
  for (
    const findings of [
      null,
      {},
      { reviews: [null], comments: [] },
      { reviews: [{ ...review, submittedAt: null }], comments: [] },
      { reviews: [], comments: [null] },
      { reviews: [], comments: [{ createdAt: "bad" }] },
      { reviews: [], comments: [{ createdAt: intendedAt }] },
    ]
  ) assertEquals(hasRemoteActivitySinceAttempt(findings, intendedAt, head), true);
  assertEquals(hasRemoteActivitySinceAttempt({ reviews: [], comments: [] }, "bad", head), true);
  assertEquals(
    hasRemoteActivitySinceAttempt(
      { reviews: [], comments: [{ submittedAt: "2026-12-20T13:00:00.000Z" }] },
      intendedAt,
      head,
    ),
    false,
  );
  assertEquals(
    hasRemoteActivitySinceAttempt(
      { reviews: [{ ...review, submittedAt: intendedAt }], comments: [] },
      intendedAt,
      head,
    ),
    true,
  );
  assertEquals(
    hasRemoteActivitySinceAttempt(
      { reviews: [{ ...review, commit: null }], comments: [] },
      intendedAt,
      head,
    ),
    true,
  );
});
function pr(number: number): PullRequest {
  return {
    repository: repo,
    number,
    title: `PR ${number}`,
    state: "open",
    draft: false,
    owner: "author",
    headRepository: repo,
    headBranch: "feature",
    head,
    base,
    baseBranch: "dev",
  };
}
const emptyQueue = { inspect: () => Promise.reject(new Error("unexpected PR")) };

Deno.test("production recovery plan releases only a stopped issue worker with fresh eligible work", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const initial = fixture.options(SESSION_A), run = await startRun(EPIC_SCOPE, initial);
    const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
    const claim = await claimAssignment(run.runId, {
      repository: repo,
      number: 2355,
      skill: "work-issue",
      worker,
    }, initial);
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      reportedModel: worker.model,
      sessionRef: "worker",
      observedEffort: worker.effort,
      turnStatus: "finished",
    }, initial);
    await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
      worktree: "/tmp/example",
      worktreeDigest: "a".repeat(64),
    }, initial);
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, `resume ${run.runId}`);
    const director = fixture.options(SESSION_B);
    const evidence = {
      places: 1,
      active: [],
      manual: [],
      choices: {},
      contributors: {},
      reviewerSlots: {},
    };
    await resumeAndReconcile(run.runId, {
      discover: discoverWithLabels(["Terra"]),
      plan: () => Promise.resolve(evidence),
      queue: emptyQueue,
      inspect: () => Promise.resolve({ worker: "running", worktree: "unchanged" }),
    }, director);
    let available = false, labels = ["Terra"], blocked = false;
    const options = {
      director,
      discover: async (scope: Parameters<typeof discoverFixture>[0]) => {
        const snapshot = await discoverWithLabels(labels)(scope);
        return blocked ? { ...snapshot, dependencyClear: [] } : snapshot;
      },
      readPlanEvidence: () => Promise.resolve(evidence),
      queueSource: emptyQueue,
      recoveryInspect: () =>
        Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const }),
      toolCapacity: () => Promise.resolve(available ? "available" as const : "exhausted" as const),
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      agyClaudeUsage: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, astra: 2 }),
    };
    const call = () => directorCommand(["reconcile-held", run.runId, claim.key], options);
    await assertRejects(call, Error, "remaining plan");
    available = true;
    labels = ["Opus"];
    await assertRejects(call, Error, "remaining plan");
    labels = ["Terra"];
    blocked = true;
    await assertRejects(call, Error, "remaining plan");
    blocked = false;
    await call();
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.recoveryHolds, []);
  }));

Deno.test("guarded recovery retires a legacy failed review after a verified base advance without replaying it", () =>
  withDirectorFixture(async (fixture) => {
    const now = new Date("2026-12-20T14:00:00.000Z"), advanced = "c".repeat(40);
    const number = 2330, digest = "d".repeat(64);
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A, { now: () => now });
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    let liveTip = base, liveHead = head, branchName = "dev", changedCheckout = false;
    let inspectWorker: "stopped" | "running" | "unknown" = "stopped";
    let ancestry: "verified" | "unrelated" | "second-read-fails" | "moves-source" = "verified",
      ancestryCalls = 0;
    let sourceBranch = "feature";
    let remoteReview = false, selectCalls = 0;
    let staleReview: "head" | "base" | "branch" | undefined;
    const currentPr = () => ({
      ...pr(number),
      head: liveHead,
      baseBranch: branchName,
      headBranch: sourceBranch,
    });
    const pullRequests = {
      open: () => Promise.resolve([currentPr()]),
      read: () => Promise.resolve(currentPr()),
      baseTip: () => Promise.resolve(liveTip),
    };
    const source = {
      pullRequests,
      baseAdvanced: (_repo: string, oldTip: string, newTip: string) => {
        ancestryCalls++;
        if (ancestry === "unrelated" || ancestry === "second-read-fails" && ancestryCalls === 2) {
          return Promise.reject(new Error("unverified ancestry"));
        }
        assertEquals([oldTip, newTip], [base, advanced]);
        if (ancestry === "moves-source" && ancestryCalls === 2) sourceBranch = "moved-feature";
        return Promise.resolve();
      },
      inspect: () =>
        Promise.resolve({
          pullRequest: currentPr(),
          currentBaseTip: liveTip,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: {
            head: liveHead,
            baseTip: liveTip,
            baseBranch: branchName,
            reportedBase: base,
            reportedBaseState: liveTip === base ? "current" as const : "ancestor" as const,
            state: liveTip === base ? "current" as const : "behind" as const,
          },
          version: { head: liveHead, baseTip: liveTip, state: "not-applicable" as const },
          review: {
            findings: {
              reviews: remoteReview
                ? [{
                  body: "## PR Review Summary\n🤖 Reviewed by Codex — GPT-6.3 Astra",
                  submittedAt: "2026-12-20T13:00:00.000Z",
                  commit: { oid: head },
                }]
                : [],
              comments: [],
            },
            head: staleReview === "head" ? "f".repeat(40) : liveHead,
            baseTip: staleReview === "base" ? base : liveTip,
            baseBranch: staleReview === "branch" ? "other" : branchName,
            reviewedHead: "",
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
      select: (
        _repo: string,
        _number: number,
        worker: WorkerRef,
        skill: "pr-review" | "fix-pr",
      ) => {
        selectCalls++;
        return Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model: worker.model,
          skill,
          action: "review" as const,
          reviewer: "Neon",
          reason: "independent",
        });
      },
      checkout: () => Promise.resolve(changedCheckout ? "e".repeat(64) : digest),
      stopped: () => Promise.resolve(true),
    };
    await refreshPullRequestRun(run.runId, pullRequests, options);
    const handoff = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number,
        skill: "pr-review",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        worktree: "/tmp/fix-pr-2330",
        instructions: "Review independently.",
      },
      source,
      options,
    );
    await recordOutcome(run.runId, handoff.key, handoff.handoffId, { notStarted: true }, options);
    const stored = await readRun(run.runId, options);
    assert("record" in stored);
    const failed = stored.record.assignments.at(-1)!;
    const previous = structuredClone(failed);
    previous.skill = "fix-pr";
    previous.status = "completed";
    previous.endedReason = "Verified PR action result";
    previous.worker.sessionRef = "prior-worker";
    previous.prAction!.action = "fix-implementer";
    previous.prAction!.launchConsumed = true;
    previous.handoffs[0].id = crypto.randomUUID();
    previous.handoffs[0].outcome = {
      status: "dispatched",
      recordedAt: now.toISOString(),
      reason: "verified",
      reportedModel: previous.worker.model,
      sessionRef: "prior-worker",
    };
    stored.record.assignments.unshift(previous);
    stored.record.recoveryHolds = [handoff.key.toLowerCase(), `pr:${repo.toLowerCase()}#99`];
    stored.record.repairCheckouts = [{
      id: crypto.randomUUID(),
      repository: repo,
      number,
      head,
      baseBranch: "dev",
      baseTip: base,
      path: "/tmp/fix-pr-2330",
      status: "consumed",
      digest,
    }];
    await saveRecord(stored.record, options);
    liveTip = advanced;
    const recover = () =>
      directorCommand(["reconcile-held", run.runId, handoff.key], {
        director: options,
        prHandoffSource: source,
        recoveryInspect: () =>
          Promise.resolve({
            worker: inspectWorker,
            worktree: changedCheckout ? "changed" as const : "unchanged" as const,
          }),
      });
    const stillHeld = async () => {
      const state = await readRun(run.runId, options);
      assert("record" in state);
      assert(state.record.recoveryHolds?.includes(handoff.key.toLowerCase()));
      assertEquals(state.record.prRecoveryDecisions?.length ?? 0, 0);
    };
    ancestry = "unrelated";
    await assertRejects(recover);
    await stillHeld();
    ancestry = "second-read-fails";
    ancestryCalls = 0;
    await assertRejects(recover, Error, "fresh PR recovery evidence changed");
    assertEquals(ancestryCalls, 2);
    await stillHeld();
    ancestry = "moves-source";
    ancestryCalls = 0;
    await assertRejects(recover, Error, "fresh PR recovery evidence changed");
    await stillHeld();
    sourceBranch = "feature";
    ancestry = "verified";
    remoteReview = true;
    await assertRejects(recover);
    await stillHeld();
    remoteReview = false;
    for (const stale of ["head", "base", "branch"] as const) {
      staleReview = stale;
      await assertRejects(recover);
      await stillHeld();
    }
    staleReview = undefined;
    inspectWorker = "running";
    await assertRejects(recover, Error, "still running");
    await stillHeld();
    inspectWorker = "stopped";
    changedCheckout = true;
    await assertRejects(recover);
    await stillHeld();
    changedCheckout = false;
    liveHead = "e".repeat(40);
    await assertRejects(recover);
    await stillHeld();
    liveHead = head;
    branchName = "release";
    await assertRejects(recover);
    await stillHeld();
    branchName = "dev";
    const priorSelections = selectCalls;
    await recover();
    const final = await readRun(run.runId, options);
    assert("record" in final);
    assertEquals(final.record.recoveryHolds, [`pr:${repo.toLowerCase()}#99`]);
    assertEquals(final.record.assignments.map((a) => a.status), ["completed", "failed"]);
    assertEquals(
      final.record.assignments[1].handoffs[0].outcome?.reason,
      "The worker never started",
    );
    assertEquals(final.record.prRecoveryDecisions?.[0].baseTip, base);
    assertEquals(
      (final.record.reviewQueue as { items: { action: string }[] }).items[0].action,
      "repair-base",
    );
    let launches = 0;
    await assertRejects(() =>
      launchPrHandoff(run.runId, handoff.key, handoff.handoffId, handoff.prompt, source, {
        director: options,
        launchAgy: () => {
          launches++;
          throw new Error("stale review must not start");
        },
      })
    );
    assertEquals(launches, 0);
    assertEquals(selectCalls, priorSelections);
  }));

Deno.test("bare resume attaches sources to the uniquely resolved PR run", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    await startRun({ kind: "prs", repository: repo, goal: "PRs" }, fixture.options(SESSION_A));
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, "resume");
    const result = await directorCommand(["resume"], {
      director: fixture.options(SESSION_B),
      pullRequests: {
        open: () => Promise.resolve([]),
        read: () => Promise.reject(new Error("unexpected")),
        baseTip: () => Promise.reject(new Error("unexpected")),
      },
    });
    assertEquals((result as { kind: string }).kind, "reconciled");
  }));

Deno.test("resume holds a running worker, refreshes the Epic plan, and refuses duplicate ownership", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const estimates = {
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9], "agy-claude-gpt": [0.9, 0.9], "agy-gemini": [0.9] }),
      allowanceMinimums: { codex: 0.1, "agy-claude-gpt": 0.1, "agy-gemini": 0.1 },
    };
    const oldOptions = fixture.options(SESSION_A, estimates);
    const run = await startRun(EPIC_SCOPE, oldOptions);
    await claimAssignment(run.runId, {
      repository: repo,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "agy", model: "claude-sonnet-5-5-high", effort: "high" },
    }, oldOptions);
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, `resume ${run.runId}`);
    const options = fixture.options(SESSION_B, estimates);
    const result = await resumeAndReconcile(run.runId, {
      discover: discoverFixture,
      plan: () =>
        Promise.resolve({
          places: 1,
          active: [],
          manual: [],
          choices: {},
          contributors: {},
          reviewerSlots: {},
        }),
      queue: emptyQueue,
      inspect: () =>
        Promise.resolve({ worker: "running", worktree: "none", extraPrivateData: "do-not-report" }),
    }, options);
    assertEquals(result.kind, "reconciled");
    if (result.kind !== "reconciled") throw new Error("missing recovery");
    assertEquals(result.assignments[0].worker, "running");
    assertEquals(JSON.stringify(result.assignments).includes("do-not-report"), false);
    assertEquals(result.record.recoveryHolds, [`${repo}#2355`.toLowerCase()]);
    assertEquals(result.record.assignments[0].allowance, "agy-claude-gpt");
    assertEquals(
      (result.record.plan as { items: Array<{ status: string }> }).items[0].status,
      "active",
    );
    await assertRejects(() =>
      claimAssignment(run.runId, {
        repository: repo,
        number: 2355,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
      }, options)
    );
    await assertRejects(() => claimContinuation(run.runId, `${repo}#2355`, options), Error, "held");
    await assertRejects(
      () =>
        reconcileHeldAssignment(run.runId, `${repo}#2355`, {
          inspect: () => Promise.resolve({ worker: "stopped", worktree: "none" }),
          checkPlan: () => Promise.resolve(true),
        }, options),
      Error,
      "uncertain",
    );
    await claimAssignment(run.runId, {
      repository: repo,
      number: 2356,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, options);
  }));

Deno.test("failed recovery leaves a durable hold and a retry can refresh a new PR and offline merge", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const oldOptions = fixture.options(SESSION_A);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, oldOptions);
    const source = {
      open: () => Promise.resolve([pr(1)]),
      read: () => Promise.reject(new Error("unexpected")),
      baseTip: () => Promise.resolve(base),
    };
    await refreshPullRequestRun(run.runId, source, oldOptions);
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, `resume ${run.runId}`);
    const options = fixture.options(SESSION_B);
    await assertRejects(() => resumeAndReconcile(run.runId, {}, options));
    let saved = await readRun(run.runId, options);
    assert("record" in saved);
    assert(typeof saved.record.recoveryPending === "string");
    await assertRejects(
      () =>
        claimAssignment(run.runId, {
          repository: repo,
          number: 5,
          skill: "work-issue",
          worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        }, options),
      Error,
      "reconciliation",
    );
    const current = {
      ...source,
      open: () => Promise.resolve([pr(2)]),
      read: () => Promise.resolve({ ...pr(1), state: "merged" as const }),
    };
    const result = await directorCommand(["resume", run.runId], {
      director: options,
      queueSource: {
        pullRequests: current,
        inspect: (_repo, number) =>
          Promise.resolve({
            pullRequest: pr(number),
            currentBaseTip: base,
            activeAuthor: true,
            repairInProgress: false,
            repairAccess: "allowed" as const,
          }),
      },
      recoveryInspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
    });
    assertEquals((result as { kind: string }).kind, "reconciled");
    saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals(saved.record.recoveryPending, undefined);
    assertEquals(
      saved.record.pullRequests?.map((item) => [item.pullRequest.number, item.pullRequest.state]),
      [[2, "open"], [1, "merged"]],
    );
  }));

Deno.test("unreconciled empty PR run cannot complete", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    await assertRejects(() =>
      directorCommand(["resume", run.runId], {
        director: options,
        pullRequests: {
          open: () => Promise.reject(new Error("unavailable")),
          read: () => Promise.reject(new Error("unexpected")),
          baseTip: () => Promise.reject(new Error("unexpected")),
        },
      })
    );
    await assertRejects(() =>
      completePrRun(run.runId, {
        pullRequests: {
          open: () => Promise.resolve([]),
          read: () => Promise.reject(new Error("unexpected")),
          baseTip: () => Promise.resolve(base),
        },
        inspect: () => Promise.reject(new Error("unexpected")),
      }, options)
    );
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals(saved.record.status, "active");
    assert(typeof saved.record.recoveryPending === "string");
  }));

Deno.test("resume holds a consumed PR launch until its uncertain outcome is verified", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const oldOptions = fixture.options(SESSION_A);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, oldOptions);
    const source = {
      open: () => Promise.resolve([pr(1)]),
      read: () => Promise.resolve(pr(1)),
      baseTip: () => Promise.resolve(base),
    };
    await refreshPullRequestRun(run.runId, source, oldOptions);
    const action = {
      head,
      baseBranch: "dev",
      baseTip: base,
      promptDigest: "c".repeat(64),
      worktreeDigest: "d".repeat(64),
      worktree: "/tmp/checkout",
      action: "fix-implementer" as const,
      reviewer: "Astra",
    };
    const handoff = crypto.randomUUID();
    const claim = await claimPullRequestAction(
      run.runId,
      {
        repository: repo,
        number: 1,
        targetKind: "pr",
        skill: "fix-pr",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        pullRequest: { number: 1 },
        prAction: action,
      },
      handoff,
      oldOptions,
    );
    await consumePrLaunch(
      run.runId,
      claim.key,
      handoff,
      "agy",
      "gemini-4-neon-high",
      action,
      oldOptions,
    );
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, `resume ${run.runId}`);
    const options = fixture.options(SESSION_B);
    const result = await resumeAndReconcile(run.runId, {
      queue: {
        pullRequests: source,
        inspect: () =>
          Promise.resolve({
            pullRequest: pr(1),
            currentBaseTip: base,
            activeAuthor: true,
            repairInProgress: false,
            repairAccess: "allowed",
          }),
      },
      inspect: () => Promise.resolve({ worker: "unknown", worktree: "changed" }),
    }, options);
    if (result.kind !== "reconciled") throw new Error("missing recovery");
    assertEquals(result.assignments[0].uncertainPush, true);
    await assertRejects(
      () =>
        reconcileHeldAssignment(run.runId, claim.key, {
          inspect: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
          checkPlan: () => Promise.resolve(true),
        }, options),
      Error,
      "uncertain",
    );
    await assertRejects(
      () =>
        consumePrLaunch(
          run.runId,
          claim.key,
          handoff,
          "agy",
          "gemini-4-neon-high",
          action,
          options,
        ),
      Error,
      "held",
    );
  }));

Deno.test("Recovery across two Directors preserves other run's finished repair and uncertain review untouched until explicit selection", () =>
  withDirectorFixture(async (fixture) => {
    const term1 = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/default:77:%1",
      tmuxSocket: "/tmp/tmux-1000/default",
      tmuxServerPid: 77,
      tmuxPane: "%1",
      tty: "/dev/pts/1",
    };
    const term2 = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/default:77:%2",
      tmuxSocket: "/tmp/tmux-1000/default",
      tmuxServerPid: 77,
      tmuxPane: "%2",
      tty: "/dev/pts/2",
    };
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, "work on the Director epic");
    const opts1 = fixture.options(SESSION_A, { readTerminalOrigin: () => Promise.resolve(term1) });
    const opts2 = fixture.options(SESSION_B, { readTerminalOrigin: () => Promise.resolve(term2) });

    const prRun = await startRun({ kind: "prs", repository: repo, goal: "PR queue" }, opts1);
    const pr1 = pr(51);
    const pr2 = pr(52);
    const prs = {
      open: () => Promise.resolve([pr1, pr2]),
      read: (_r: string, n: number) => Promise.resolve(n === 51 ? pr1 : pr2),
      baseTip: () => Promise.resolve(base),
    };
    await refreshPullRequestRun(prRun.runId, prs, opts1);
    // Finished repair awaiting publication in Terminal 1.
    const repairHandoff = crypto.randomUUID();
    const repairClaim = await claimPullRequestAction(
      prRun.runId,
      {
        repository: repo,
        number: 51,
        targetKind: "pr",
        skill: "fix-pr",
        worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
        pullRequest: { number: 51 },
        prAction: {
          head,
          baseBranch: "dev",
          baseTip: base,
          promptDigest: "c".repeat(64),
          worktree: "/tmp/fix-pr-51",
          worktreeDigest: "d".repeat(64),
          action: "repair-base",
          reviewer: "Astra",
        },
      },
      repairHandoff,
      opts1,
    );
    await recordOutcome(prRun.runId, repairClaim.key, repairClaim.handoffId, {
      reportedModel: "gemini-4-hydrogen-high",
      observedEffort: "high",
      sessionRef: "conv-repair-51",
      turnStatus: "finished",
    }, opts1);
    // Uncertain review in Terminal 1.
    const reviewHandoff = crypto.randomUUID();
    const reviewClaim = await claimPullRequestAction(
      prRun.runId,
      {
        repository: repo,
        number: 52,
        targetKind: "pr",
        skill: "pr-review",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        pullRequest: { number: 52 },
        prAction: {
          head,
          baseBranch: "dev",
          baseTip: base,
          promptDigest: "e".repeat(64),
          worktree: "/tmp/review-pr-52",
          worktreeDigest: "f".repeat(64),
          action: "review",
          reviewer: "Neon",
        },
      },
      reviewHandoff,
      opts1,
    );
    await recordOutcome(prRun.runId, reviewClaim.key, reviewClaim.handoffId, {
      exitCode: 1,
    }, opts1);

    // Start Epic in Terminal 2 and capture Terminal 1's state bytes before Epic restarts.
    const epicRun = await startRun(EPIC_SCOPE, opts2);
    const prStateBefore = await Deno.readTextFile(
      runPaths(prRun.runId, { stateDir: fixture.stateDir }).state,
    );

    // Restart Epic in a new session SESSION_C in Terminal 2.
    await fixture.session(SESSION_C);
    await fixture.invocation(SESSION_C, `resume ${epicRun.runId}`);
    const opts3 = fixture.options(SESSION_C, { readTerminalOrigin: () => Promise.resolve(term2) });
    const epicRecovered = await resumeAndReconcile(
      epicRun.runId,
      {
        discover: discoverFixture,
        plan: () =>
          Promise.resolve({
            places: 2,
            active: [],
            manual: [],
            contributors: {},
            choices: {},
            reviewerSlots: {},
          }),
        queue: { inspect: () => Promise.reject(new Error("no PRs in epic")) },
        inspect: () => Promise.resolve({ worker: "stopped", worktree: "none" }),
      },
      opts3,
    );
    assertEquals(epicRecovered.kind, "reconciled");
    if (epicRecovered.kind !== "reconciled") throw new Error("expected reconciled");
    assertEquals(epicRecovered.record.pendingQuestions.length, 0);
    assertEquals(epicRecovered.record.coordinatorAlerts ?? [], []);

    // Terminal 1's PR queue state file must be byte-for-byte untouched!
    const prStateAfter = await Deno.readTextFile(
      runPaths(prRun.runId, { stateDir: fixture.stateDir }).state,
    );
    assertEquals(prStateAfter, prStateBefore);

    // Explicitly select Terminal 1's PR queue -> normal transfer of control!
    await fixture.invocation(SESSION_C, `resume ${prRun.runId}`);
    const prTransferred = await resumeAndReconcile(
      prRun.runId,
      {
        queue: {
          pullRequests: prs,
          inspect: (_r, n) =>
            Promise.resolve({
              pullRequest: n === 51 ? pr1 : pr2,
              currentBaseTip: base,
              activeAuthor: true,
              repairInProgress: true,
              repairAccess: "unknown" as const,
            }),
        },
        inspect: (assignment) =>
          Promise.resolve(
            assignment.number === 51
              ? { worker: "stopped", worktree: "unchanged" }
              : { worker: "unknown", worktree: "unknown" },
          ),
      },
      opts3,
    );
    assertEquals(prTransferred.kind, "reconciled");
    if (prTransferred.kind !== "reconciled") throw new Error("expected reconciled");
    assertEquals(prTransferred.record.coordinator.sessionId, SESSION_C);
    assertEquals(prTransferred.record.coordinator.generation, 2);
    assertEquals(prTransferred.record.recoveryHolds, [reviewClaim.key.toLowerCase()]);
  }));

Deno.test("PR queue recovers a busy agy review launch once, preserves an unrelated hold, and posts one review", () =>
  withDirectorFixture(async (fixture) => {
    const t0 = new Date("2026-12-20T12:00:00.000Z");
    let clock = t0;
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const director = fixture.options(SESSION_A, {
      now: () => clock,
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9] }),
      allowanceMinimums: { "agy-gemini": 0.1 },
    });
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
    const pr1 = pr(1), pr2 = pr(2);
    const reviewBody =
      "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Tests**: ✅ Passed.\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon";
    const postedReviews: Array<{ body: string; submittedAt: string; commit: { oid: string } }> = [];
    let agyStarts = 0;
    let agyBusy = true;
    const pullRequests = {
      open: () => Promise.resolve([pr1, pr2]),
      read: (_r: string, n: number) => Promise.resolve(n === 1 ? pr1 : pr2),
      baseTip: () => Promise.resolve(base),
    };
    const prHandoffSource = {
      pullRequests,
      inspect: (_r: string, n: number) => {
        if (n === 2) {
          return Promise.resolve({
            pullRequest: pr2,
            currentBaseTip: base,
            activeAuthor: null,
            repairInProgress: null,
            repairAccess: "unknown" as const,
            obstacle: "Unrelated held PR is unreadable",
          });
        }
        return Promise.resolve({
          pullRequest: pr1,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: postedReviews, comments: [] },
            head,
            reviewedHead: postedReviews.length ? head : "",
            baseTip: base,
            reviewedBaseTip: postedReviews.length ? base : "",
            reviewer: postedReviews.length ? "agy — Gemini Neon" : "",
            independent: postedReviews.length ? true : null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        });
      },
      select: (_r: string, _n: number, worker: WorkerRef, skill: "pr-review" | "fix-pr") =>
        Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model: worker.model,
          skill,
          action: "review" as const,
          reviewer: "Neon",
          reason: "Independent reviewer",
        }),
      checkout: () => Promise.resolve("d".repeat(64)),
      stopped: () => Promise.resolve(!agyBusy),
      workerAuthor: () => Promise.resolve("agy — Gemini Neon"),
    };
    const model = "gemini-4-neon-high";
    const worker = { tool: "agy" as const, model, effort: "high" };
    // Create an unrelated held item (PR 2) via a consumed launch with missing response.
    const h2 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 2,
        skill: "pr-review",
        worker,
        worktree: "/tmp/pr-2",
        instructions: "Review PR 2.",
      },
      {
        ...prHandoffSource,
        inspect: () =>
          Promise.resolve({
            pullRequest: pr2,
            currentBaseTip: base,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: { head, baseTip: base, state: "current" as const },
            version: { head, baseTip: base, state: "not-applicable" as const },
            review: {
              findings: { reviews: [], comments: [] },
              head,
              reviewedHead: "",
              baseTip: base,
              reviewedBaseTip: "",
              reviewer: "",
              independent: null,
              checks: "passed" as const,
              mergeable: "clean" as const,
            },
          }),
      },
      director,
    );
    await consumePrLaunch(
      run.runId,
      h2.key,
      h2.handoffId,
      "agy",
      model,
      (await readRun(run.runId, director) as {
        record: import("../src/director/record.ts").RunRecord;
      })
        .record.assignments[0].prAction!,
      director,
    );
    await launchPrHandoff(
      run.runId,
      h2.key,
      h2.handoffId,
      h2.prompt,
      prHandoffSource,
      { director },
    ).catch(() => {});
    // Put PR 2 explicitly into recoveryHolds via resume.
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, `resume ${run.runId}`);
    const resumedDir = fixture.options(SESSION_B, {
      now: () => clock,
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9] }),
      allowanceMinimums: { "agy-gemini": 0.1 },
    });
    await resumeAndReconcile(run.runId, {
      queue: { pullRequests, inspect: prHandoffSource.inspect },
      inspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
    }, resumedDir);

    // Prepare and attempt PR 1 while agy is busy -> wrapper records pre-start refusal, 0 starts.
    const h1 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 1,
        skill: "pr-review",
        worker,
        worktree: fixture.root,
        instructions: "Review PR 1.",
      },
      prHandoffSource,
      resumedDir,
    );
    await directorCommand(["launch-pr", run.runId, h1.key, h1.handoffId, h1.prompt], {
      director: resumedDir,
      prHandoffSource,
      launchPrAgy: async () => {
        await recordPrLaunchRefusal(
          run.runId,
          h1.key,
          h1.handoffId,
          "agy",
          "An Antigravity process is already running",
          {
            ...resumedDir,
            inspectAllowanceWorker: () =>
              Promise.resolve({ worker: "running", worktree: "unknown" }),
          },
        );
        return { evidence: { exitCode: 1 }, turn: "unknown" as const };
      },
    });
    assertEquals(agyStarts, 0);

    // While agy is still busy (running), reconcile-held MUST refuse.
    const reconcile = () =>
      directorCommand(["reconcile-held", run.runId, h1.key], {
        director: resumedDir,
        prHandoffSource,
        recoveryInspect: () =>
          Promise.resolve({
            worker: agyBusy ? "running" as const : "stopped" as const,
            worktree: "unchanged" as const,
          }),
      });
    await assertRejects(reconcile, Error, "still running");

    agyBusy = false;
    // A stopped launcher releases just the review allowance. Pickup never repeats the launch.
    const pickup = () =>
      directorCommand(["observe-workers", run.runId], {
        director: resumedDir,
        recoveryInspect: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
      });
    await pickup();
    await pickup();
    const afterPickup = await readRun(run.runId, resumedDir);
    assert("record" in afterPickup);
    const refused = afterPickup.record.assignments.find((a) => a.key === h1.key)!;
    assertEquals(refused.handoffs.at(-1)?.allowanceReservation?.releases?.map((r) => r.basis), [
      "launch-refused",
    ]);
    assert(afterPickup.record.recoveryHolds?.includes(h1.key.toLowerCase()));
    assertEquals(agyStarts, 0);

    // Exactly one concurrent recovery clears PR 1's hold.
    clock = new Date("2026-12-20T12:01:00.000Z");
    const raced = await Promise.allSettled([reconcile(), reconcile()]);
    assertEquals(raced.filter((r) => r.status === "fulfilled").length, 1);
    assertEquals(raced.filter((r) => r.status === "rejected").length, 1);

    // Compare recorded outcomes and holds: PR 1 is failed & cleared, PR 2 stays held!
    let saved = await readRun(run.runId, resumedDir);
    assert("record" in saved);
    const attempt1 = saved.record.assignments.find((a) => a.handoffs[0].id === h1.handoffId)!;
    assertEquals(attempt1.status, "failed");
    assertEquals(attempt1.handoffs[0].outcome?.status, "failed");
    assertEquals(saved.record.prRecoveryDecisions?.length, 1);
    assertEquals(saved.record.prRecoveryDecisions?.[0].handoffId, h1.handoffId);
    assertEquals(saved.record.recoveryHolds, [h2.key.toLowerCase()]);

    // Unrelated PR 2 (consumed launch without refusal) still fails closed on reconcile-held.
    await assertRejects(
      () =>
        directorCommand(["reconcile-held", run.runId, h2.key], {
          director: resumedDir,
          prHandoffSource,
          recoveryInspect: () =>
            Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const }),
        }),
      Error,
      "consumed",
    );

    // Reassess and retry PR 1 once: race two prepare-pr calls -> at most one succeeds.
    const retryTarget = {
      repository: repo,
      number: 1,
      skill: "pr-review" as const,
      worker,
      worktree: fixture.root,
      instructions: "Review PR 1.",
    };
    const preparedRace = await Promise.allSettled([
      preparePrHandoff(run.runId, retryTarget, prHandoffSource, resumedDir),
      preparePrHandoff(run.runId, retryTarget, prHandoffSource, resumedDir),
    ]);
    const won = preparedRace.filter((r) => r.status === "fulfilled");
    assertEquals(won.length, 1);
    const h1Retry = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof preparePrHandoff>>>)
      .value;

    // Launch the single retry -> 1 actual agy start, 1 posted review.
    clock = new Date("2026-12-20T12:02:00.000Z");
    await directorCommand(
      ["launch-pr", run.runId, h1Retry.key, h1Retry.handoffId, h1Retry.prompt],
      {
        director: resumedDir,
        prHandoffSource,
        launchPrAgy: async (input) => {
          agyStarts++;
          const current = await readRun(run.runId, resumedDir);
          assert("record" in current);
          const action = current.record.assignments.find((a) =>
            a.handoffs[0].id === h1Retry.handoffId
          )!.prAction!;
          await consumePrLaunch(
            run.runId,
            h1Retry.key,
            h1Retry.handoffId,
            "agy",
            model,
            action,
            resumedDir,
          );
          await input.onStart?.({
            sessionRef: "agy-conv-1",
            model,
            cwd: fixture.root,
          });
          postedReviews.push({
            body: reviewBody,
            submittedAt: clock.toISOString(),
            commit: { oid: head },
          });
          return {
            evidence: {
              reportedModel: model,
              sessionRef: "agy-conv-1",
              observedEffort: "high",
              observedUltracode: "unknown" as const,
              exitCode: 0,
            },
            turn: "finished" as const,
            worktree: fixture.root,
          };
        },
      },
    );
    assertEquals(agyStarts, 1);
    const finished = await finishPrHandoff(
      run.runId,
      h1Retry.key,
      h1Retry.handoffId,
      prHandoffSource,
      resumedDir,
    );
    assertEquals(finished.status, "completed");
    saved = await readRun(run.runId, resumedDir);
    assert("record" in saved);
    assertEquals(postedReviews.length, 1);
    assertEquals(saved.record.reviewReceipts?.length, 1);
    assertEquals(saved.record.recoveryHolds, [h2.key.toLowerCase()]);
  }));

Deno.test("issue-linked PR recovers a busy Claude Code launch without an issue plan and preserves unrelated issue holds", () =>
  withDirectorFixture(async (fixture) => {
    const t0 = new Date("2026-12-20T13:00:00.000Z");
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A, {
      now: () => t0,
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9] }),
      allowanceMinimums: { codex: 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, director);
    // Completed issue assignment linked to PR #77.
    const issueClaim = await claimAssignment(run.runId, {
      repository: repo,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, director);
    await recordOutcome(run.runId, issueClaim.key, issueClaim.handoffId, {
      reportedModel: "gpt-6.1-terra",
      sessionRef: "terra-worker",
      observedEffort: "high",
      turnStatus: "finished",
    }, director);
    const beforeLink = await readRun(run.runId, director);
    assert("record" in beforeLink);
    await associateVerifiedIssuePr(
      run.runId,
      beforeLink.record.assignments[0],
      issueClaim.handoffId,
      77,
      { head, readAt: t0.toISOString() },
      director,
      { baseBranch: "dev", reportedBase: base, baseTip: base },
    );
    // Unrelated held issue #2356 in the same Epic run.
    const unrelatedIssue = await claimAssignment(run.runId, {
      repository: repo,
      number: 2356,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, director);
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, `resume ${run.runId}`);
    const resumedDir = fixture.options(SESSION_B, { now: () => t0 });
    const pr77 = pr(77);
    const pullRequests = {
      open: () => Promise.resolve([pr77]),
      read: () => Promise.resolve(pr77),
      baseTip: () => Promise.resolve(base),
    };
    const prHandoffSource = {
      pullRequests,
      inspect: () =>
        Promise.resolve({
          pullRequest: pr77,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            reviewedHead: "",
            baseTip: base,
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
      select: (_r: string, _n: number, worker: WorkerRef, skill: "pr-review" | "fix-pr") =>
        Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model: worker.model,
          skill,
          action: "review" as const,
          reviewer: "Sonnet",
          reason: "Independent Claude reviewer",
        }),
      checkout: () => Promise.resolve("d".repeat(64)),
      stopped: () => Promise.resolve(true),
    };
    await resumeAndReconcile(run.runId, {
      discover: async (scope) => {
        const baseSnap = await discoverFixture(scope);
        const second = {
          ref: { repo, number: 2356 },
          title: "Unrelated held issue",
          body: "",
          state: "open" as const,
          labels: ["Terra"],
          epic: false,
          priority: null,
        };
        return {
          ...baseSnap,
          selected: [...baseSnap.selected, second],
          issues: [...baseSnap.issues, second],
          children: [...baseSnap.children, { parent: baseSnap.selected[0].ref, child: second.ref }],
          dependencyClear: [...baseSnap.dependencyClear, second],
        };
      },
      plan: () =>
        Promise.resolve({
          places: 1,
          active: [],
          manual: [],
          choices: {},
          contributors: {},
          reviewerSlots: {},
        }),
      queue: { pullRequests, inspect: prHandoffSource.inspect },
      inspect: () => Promise.resolve({ worker: "unknown", worktree: "none" }),
    }, resumedDir);

    const claudeWorker = {
      tool: "claude-code" as const,
      model: "claude-sonnet-5-6",
      effort: "high",
      ultracode: false,
    };
    const h77 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 77,
        skill: "pr-review",
        worker: claudeWorker,
        worktree: "/tmp/pr-77",
        instructions: "Review issue-linked PR.",
      },
      prHandoffSource,
      resumedDir,
    );
    let claudeStarts = 0;
    await directorCommand(["launch-pr", run.runId, h77.key, h77.handoffId, h77.prompt], {
      director: resumedDir,
      prHandoffSource,
      claudeBusy: () => Promise.resolve(true),
      launch: () => {
        claudeStarts++;
        return Promise.resolve({
          evidence: {
            reportedModel: claudeWorker.model,
            sessionRef: "claude-1",
            observedEffort: "high",
            observedUltracode: "unknown" as const,
          },
          turn: "finished" as const,
        });
      },
    });
    assertEquals(claudeStarts, 0);

    // Recover PR 77 WITHOUT supplying discover/readPlan (PR recovery uses live PR queue only).
    await directorCommand(["reconcile-held", run.runId, h77.key], {
      director: resumedDir,
      prHandoffSource,
      recoveryInspect: () =>
        Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const }),
    });
    const afterRecover = await readRun(run.runId, resumedDir);
    assert("record" in afterRecover);
    assertEquals(afterRecover.record.recoveryHolds, [unrelatedIssue.key.toLowerCase()]);
    assertEquals(afterRecover.record.prRecoveryDecisions?.length, 1);

    // Now retry once on Claude Code -> 1 actual start, dispatched!
    const h77Retry = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 77,
        skill: "pr-review",
        worker: claudeWorker,
        worktree: "/tmp/pr-77",
        instructions: "Review issue-linked PR.",
      },
      prHandoffSource,
      resumedDir,
    );
    await directorCommand(
      ["launch-pr", run.runId, h77Retry.key, h77Retry.handoffId, h77Retry.prompt],
      {
        director: resumedDir,
        prHandoffSource,
        claudeBusy: () => Promise.resolve(false),
        launch: () => {
          claudeStarts++;
          return Promise.resolve({
            evidence: {
              reportedModel: claudeWorker.model,
              sessionRef: "claude-1",
              observedEffort: "high",
              observedUltracode: "unknown" as const,
            },
            turn: "finished" as const,
          });
        },
      },
    );
    assertEquals(claudeStarts, 1);
  }));

Deno.test("PR recovery allows a previously failed launch with leftover hold and refuses denied or indeterminate cases", () =>
  withDirectorFixture(async (fixture) => {
    const t0 = new Date("2026-12-20T14:00:00.000Z");
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const director = fixture.options(SESSION_A, { now: () => t0 });
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
    let currentHead = head;
    let postedReviews: unknown[] = [];
    let eligible = true;
    let inspectFails = false;
    const livePr = (n: number) => ({ ...pr(n), head: currentHead });
    const pullRequests = {
      open: () => Promise.resolve([livePr(1), livePr(2), livePr(3)]),
      read: (_r: string, n: number) => Promise.resolve(livePr(n)),
      baseTip: () => Promise.resolve(base),
    };
    const prHandoffSource = {
      pullRequests,
      inspect: (_r: string, n: number) => {
        if (inspectFails) return Promise.reject(new Error("GitHub unavailable"));
        return Promise.resolve({
          pullRequest: livePr(n),
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head: currentHead, baseTip: base, state: "current" as const },
          version: { head: currentHead, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: n === 1 ? postedReviews : [], comments: [] },
            head: currentHead,
            reviewedHead: "",
            baseTip: base,
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        });
      },
      select: (_r: string, _n: number, worker: WorkerRef, skill: "pr-review" | "fix-pr") =>
        Promise.resolve({
          eligible,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model: worker.model,
          skill,
          action: "review" as const,
          reviewer: "Neon",
          reason: "Independent",
        }),
      checkout: () => Promise.resolve("d".repeat(64)),
      stopped: () => Promise.resolve(true),
    };
    const worker = { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" };

    // PR 1: Legacy failed launch, recorded before launchRefusal existed, with leftover hold.
    const h1 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 1,
        skill: "pr-review",
        worker,
        worktree: "/tmp/pr-1",
        instructions: "Review PR 1.",
      },
      prHandoffSource,
      director,
    );
    await recordOutcome(run.runId, h1.key, h1.handoffId, { notStarted: true }, director);
    const legacy = await readRun(run.runId, director);
    if (!("record" in legacy)) throw new Error("missing run");
    legacy.record.recoveryHolds = [h1.key.toLowerCase()];
    await saveRecord(legacy.record, director);

    const tryRecover1 = (
      inspect: () => Promise<
        {
          worker: "running" | "stopped" | "unknown";
          worktree: "unchanged" | "changed" | "unknown" | "none";
        }
      > = () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
    ) =>
      directorCommand(["reconcile-held", run.runId, h1.key], {
        director,
        prHandoffSource,
        recoveryInspect: inspect,
      });

    // Denied: changed head.
    currentHead = "e".repeat(40);
    await assertRejects(() => tryRecover1(), Error, "does not authorize");
    currentHead = head;

    // Denied: review already posted on GitHub for head.
    postedReviews = [{
      body: "## PR Review Summary\n**✅ Approved**\n\n🤖 Reviewed by agy — Gemini Neon",
      submittedAt: "2026-12-20T14:01:00.000Z",
      commit: { oid: head },
    }];
    await assertRejects(() => tryRecover1(), Error, "does not authorize");
    postedReviews = [];

    // Denied: no eligible independent reviewer / capacity unavailable.
    eligible = false;
    await assertRejects(() => tryRecover1(), Error, "does not authorize");
    eligible = true;

    // Indeterminate: unreadable GitHub inspect -> fails closed.
    inspectFails = true;
    await assertRejects(() => tryRecover1());
    inspectFails = false;

    // Indeterminate: unknown worker or changed checkout -> fails closed.
    await assertRejects(
      () => tryRecover1(() => Promise.resolve({ worker: "unknown", worktree: "unchanged" })),
      Error,
      "not safe",
    );
    await assertRejects(
      () => tryRecover1(() => Promise.resolve({ worker: "stopped", worktree: "changed" })),
      Error,
      "not safe",
    );

    // Denied: blocking pending question.
    await recordQuestion(run.runId, {
      id: "q-block-1",
      text: "Hold PR 1?",
      from: `codex ${SESSION_A}`,
      holds: "pull-request",
      pullRequest: { repository: "WebJamApps/web-jam-tools", number: 1 },
      askedAt: t0.toISOString(),
    }, director);
    await assertRejects(() => tryRecover1(), Error, "does not authorize");
    // Unblock via a fresh PR 3? Let's instead verify PR 2 (live dispatched worker) and PR 3 (permitted leftover hold)!

    // PR 2: Live dispatched worker -> denied (must reconnect and keep assignment).
    const h2 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 2,
        skill: "pr-review",
        worker,
        worktree: "/tmp/pr-2",
        instructions: "Review PR 2.",
      },
      prHandoffSource,
      director,
    );
    await recordOutcome(run.runId, h2.key, h2.handoffId, {
      reportedModel: worker.model,
      sessionRef: "live-agy-worker",
      observedEffort: "high",
      turnStatus: "finished",
    }, director);
    // Capture a review post on PR 2 to also verify posted-review guard.
    const body =
      "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Tests**: ✅ Passed.\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon";
    const capture = await captureReviewPost(
      run.runId,
      h2.handoffId,
      repo,
      2,
      head,
      body,
      director,
      pullRequests,
      () => Promise.resolve("agy — Gemini Neon"),
    );
    await saveReviewPost(
      capture,
      director,
      pullRequests,
      () => Promise.resolve("agy — Gemini Neon"),
    );
    // Put PR 2 in recoveryHolds via resume while worker is running.
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, `resume ${run.runId}`);
    const resumedDir = fixture.options(SESSION_B, { now: () => t0 });
    await resumeAndReconcile(run.runId, {
      queue: { pullRequests, inspect: prHandoffSource.inspect },
      inspect: () => Promise.resolve({ worker: "running", worktree: "unchanged" }),
    }, resumedDir);
    await assertRejects(
      () =>
        directorCommand(["reconcile-held", run.runId, h2.key], {
          director: resumedDir,
          prHandoffSource,
          recoveryInspect: () =>
            Promise.resolve({ worker: "running" as const, worktree: "unchanged" as const }),
        }),
      Error,
      "still running",
    );

    // PR 3: Permitted previously recorded failed launch with leftover hold -> clears ONLY PR 3!
    const h3 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 3,
        skill: "pr-review",
        worker,
        worktree: "/tmp/pr-3",
        instructions: "Review PR 3.",
      },
      prHandoffSource,
      resumedDir,
    );
    await recordPrLaunchRefusal(
      run.runId,
      h3.key,
      h3.handoffId,
      "agy",
      "An Antigravity process is already running",
      resumedDir,
    );
    await recordOutcome(run.runId, h3.key, h3.handoffId, { notStarted: true }, resumedDir);
    const beforeLegacyRecovery = await readRun(run.runId, resumedDir);
    if (!("record" in beforeLegacyRecovery)) throw new Error("missing run");
    delete beforeLegacyRecovery.record.assignments.find((a) => a.key === h3.key)!.handoffs.at(-1)!
      .launchRefusal;
    await saveRecord(beforeLegacyRecovery.record, resumedDir);

    // Reassess the legacy failure against a fresh queue. Each changed piece of
    // evidence must retain the hold without replaying the saved launch.
    const queue = reviewQueue([await prHandoffSource.inspect(repo, 3)]);
    const baseline = structuredClone(beforeLegacyRecovery.record);
    baseline.reviewQueue = queue;
    const plan = livePrRecoveryPlan(run.runId, prHandoffSource, queue, resumedDir);
    assertEquals(await plan(baseline, h3.key), true);
    const changedRecord = (change: (record: typeof baseline) => void) => {
      const result = structuredClone(baseline);
      change(result);
      return result;
    };
    const deniedRecords = [
      changedRecord((r) => r.reviewQueue = { items: [] }),
      changedRecord((r) => r.assignments = r.assignments.filter((a) => a.key !== h3.key)),
      changedRecord((r) =>
        r.assignments.find((a) => a.key === h3.key)!.prAction!.launchConsumed = true
      ),
      changedRecord((r) =>
        r.assignments.find((a) => a.key === h3.key)!.worker.sessionRef = "conflict"
      ),
      changedRecord((r) => r.pullRequests = []),
      changedRecord((r) =>
        r.pullRequests!.find((p) => p.pullRequest.number === 3)!.pullRequest.head = "e".repeat(40)
      ),
      changedRecord((r) =>
        r.reviewPosts!.push({
          key: h3.key,
          handoffId: h3.handoffId,
          sessionId: "other",
          reviewer: "Neon",
          head,
          baseTip: base,
          bodyDigest: "d".repeat(64),
          status: "posting",
        })
      ),
      changedRecord((r) =>
        r.reviewReceipts = [{ repository: repo, number: 3, head, baseTip: base, reviewer: "Neon" }]
      ),
    ];
    for (const record of deniedRecords) assertEquals(await plan(record, h3.key), false);

    // An issue-linked PR needs a completed issue owner; active or missing owners hold it.
    const issueLinked = structuredClone(baseline);
    issueLinked.scope = EPIC_SCOPE;
    const prAssignment = issueLinked.assignments.find((a) => a.key === h3.key)!;
    issueLinked.assignments.push({
      ...structuredClone(prAssignment),
      key: `${repo}#3`,
      targetKind: "issue",
      skill: "work-issue",
      status: "completed",
      prAction: undefined,
    });
    assertEquals(await plan(issueLinked, h3.key), true);
    issueLinked.assignments.at(-1)!.status = "dispatched";
    assertEquals(await plan(issueLinked, h3.key), false);
    issueLinked.assignments.pop();
    assertEquals(await plan(issueLinked, h3.key), false);

    const claimed = structuredClone(baseline);
    claimed.repairCheckouts = [{
      id: "reserved",
      repository: repo,
      number: 3,
      head,
      baseBranch: "dev",
      baseTip: base,
      path: "/tmp/reserved",
      status: "reserved",
    }];
    assertEquals(await plan(claimed, h3.key), false);
    claimed.repairCheckouts[0].status = "cancelled";
    assertEquals(await plan(claimed, h3.key), true);

    // Another run with a live assignment or checkout reservation is a separate owner.
    const other = structuredClone(baseline);
    other.runId = newRunId(t0);
    other.assignments = [structuredClone(prAssignment)];
    const otherAssignment = other.assignments[0];
    otherAssignment.status = "intended";
    delete otherAssignment.endedReason;
    delete otherAssignment.handoffs[0].outcome;
    other.recoveryHolds = [];
    other.reviewPosts = [];
    try {
      await saveRecord(other, resumedDir);
      assertEquals(await plan(baseline, h3.key), false);
      other.assignments = [];
      other.repairCheckouts = [{
        id: crypto.randomUUID(),
        repository: repo,
        number: 3,
        head,
        baseBranch: "dev",
        baseTip: base,
        path: "/tmp/fix-pr-3",
        status: "reserved",
      }];
      await saveRecord(other, resumedDir);
      assertEquals(await plan(baseline, h3.key), false);
      other.repairCheckouts[0].status = "cancelled";
      await saveRecord(other, resumedDir);
      assertEquals(await plan(baseline, h3.key), true);
    } finally {
      await Deno.remove(runPaths(other.runId, resumedDir).dir, { recursive: true });
    }

    const deniedSources = [
      {
        ...prHandoffSource,
        pullRequests: {
          ...pullRequests,
          read: () => Promise.resolve({ ...livePr(3), head: "e".repeat(40) }),
        },
      },
      {
        ...prHandoffSource,
        pullRequests: { ...pullRequests, baseTip: () => Promise.resolve("e".repeat(40)) },
      },
      { ...prHandoffSource, inspect: () => Promise.reject(new Error("unavailable")) },
      {
        ...prHandoffSource,
        inspect: async () => ({ ...await prHandoffSource.inspect(repo, 3), activeAuthor: true }),
      },
      { ...prHandoffSource, checkout: () => Promise.resolve("e".repeat(64)) },
      {
        ...prHandoffSource,
        select: async (...args: Parameters<typeof prHandoffSource.select>) => ({
          ...await prHandoffSource.select(...args),
          workerSettingsVerified: false,
        }),
      },
      {
        ...prHandoffSource,
        select: async (...args: Parameters<typeof prHandoffSource.select>) => ({
          ...await prHandoffSource.select(...args),
          reviewer: "Terra",
        }),
      },
    ];
    for (const source of deniedSources) {
      assertEquals(
        await livePrRecoveryPlan(run.runId, source, queue, resumedDir)(baseline, h3.key),
        false,
      );
    }
    let reads = 0;
    const moving = {
      ...prHandoffSource,
      pullRequests: {
        ...pullRequests,
        read: () =>
          Promise.resolve(++reads === 1 ? livePr(3) : { ...livePr(3), head: "e".repeat(40) }),
      },
    };
    assertEquals(
      await livePrRecoveryPlan(run.runId, moving, queue, resumedDir)(baseline, h3.key),
      false,
    );
    await directorCommand(["reconcile-held", run.runId, h3.key], {
      director: resumedDir,
      prHandoffSource,
      recoveryInspect: () =>
        Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const }),
    });
    const finalSaved = await readRun(run.runId, resumedDir);
    assert("record" in finalSaved);
    assertEquals(
      finalSaved.record.recoveryHolds?.includes(h3.key.toLowerCase()),
      false,
    );
    assert(finalSaved.record.recoveryHolds?.includes(h1.key.toLowerCase()));
    assert(finalSaved.record.recoveryHolds?.includes(h2.key.toLowerCase()));
    assertEquals(finalSaved.record.prRecoveryDecisions?.length, 1);
    assertEquals(finalSaved.record.prRecoveryDecisions?.[0].handoffId, h3.handoffId);
  }));

for (const tool of ["codex", "claude-code", "agy"] as const) {
  Deno.test(`pre-launch ${tool} repair reservation releases once when source changes and fails closed on denied cases`, () =>
    withDirectorFixture(async (fixture) => {
      const t0 = new Date("2026-12-21T16:00:00.000Z");
      await fixture.session(SESSION_A);
      await fixture.invocation(SESSION_A, "prs web-jam-tools");
      const director = fixture.options(SESSION_A, {
        now: () => t0,
        readAgyProcesses: () => Promise.resolve([]),
        readAllowanceBalances: () =>
          Promise.resolve({ codex: [0.9], "claude-code": [0.9], "agy-gemini": [0.9] }),
        allowanceMinimums: { codex: 0.1, "claude-code": 0.1, "agy-gemini": 0.1 },
      });
      const number = 1_000_000_000 + crypto.getRandomValues(new Uint32Array(1))[0];
      const path = `/tmp/fix-pr-${number}`;
      const root = await initRealRepairFixtureRepo(fixture.env(SESSION_A).HOME, repo);
      await runRealGit(root, ["commit", "--allow-empty", "-m", "reserved"]);
      const oldHead = await runRealGit(root, ["rev-parse", "HEAD"]);
      await Deno.mkdir(path);
      await using _cleanup = {
        [Symbol.asyncDispose]: () => Deno.remove(path, { recursive: true }),
      };
      await runRealGit(root, ["worktree", "add", "-b", `fix-pr/${number}`, path, oldHead]);
      const digest = await verifyRepairCheckout(repo, number, path, oldHead, director);
      const oldTip = "b".repeat(40), newTip = "c".repeat(40), newHead = "e".repeat(40);
      const older = { ...pr(number - 1), head: newHead, base: newTip, headBranch: "older" };
      const original = { ...pr(number), head: oldHead, base: oldTip, headBranch: "feature" };
      const advanced = { ...original, head: newHead, base: newTip };
      const newer = { ...pr(number + 1), head: newHead, base: newTip, headBranch: "newer" };
      let live = original;
      let liveTip = oldTip;
      const pullRequests = {
        open: () => Promise.resolve([older, live, newer]),
        read: (_r: string, n: number) =>
          Promise.resolve(n === older.number ? older : n === number ? live : newer),
        baseTip: () => Promise.resolve(liveTip),
      };
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
      await refreshPullRequestRun(run.runId, pullRequests, director);

      // Reserve checkout + prepare pre-launch fix-pr assignment for this tool.
      const checkoutId = crypto.randomUUID();
      await reserveRepairCheckout(run.runId, {
        id: checkoutId,
        repository: repo,
        number,
        head: oldHead,
        headBranch: original.headBranch,
        baseBranch: "dev",
        baseTip: oldTip,
        path,
        status: "reserved",
      }, director);
      await advanceRepairCheckout(run.runId, checkoutId, "reserved", "created", digest, director);
      const worker: WorkerRef = tool === "codex"
        ? { tool, model: "gpt-6.1-terra", effort: "high" }
        : tool === "claude-code"
        ? { tool, model: "claude-sonnet-5-6", effort: "high", ultracode: false }
        : { tool, model: "gemini-4-hydrogen-high", effort: "high" };
      const handoffId = crypto.randomUUID();
      const claim = await claimPullRequestAction(
        run.runId,
        {
          repository: repo,
          number,
          targetKind: "pr",
          pullRequest: { number },
          skill: "fix-pr",
          worker,
          prAction: {
            head: oldHead,
            baseBranch: "dev",
            baseTip: oldTip,
            promptDigest: "f".repeat(64),
            worktree: path,
            worktreeDigest: digest,
            action: "repair-base",
            reviewer: "Astra",
          },
        },
        handoffId,
        director,
      );
      const unrelatedHold = `pr:${repo.toLowerCase()}#99`;
      const held = await readRun(run.runId, director);
      assert("record" in held);
      held.record.recoveryHolds = [claim.key.toLowerCase(), unrelatedHold];
      await saveRecord(held.record, director);

      // Advance source branch on GitHub.
      live = advanced;
      liveTip = newTip;

      const tryReconcile = (
        opts: {
          dir?: typeof director;
          inspect?: () => Promise<{
            worker: "running" | "stopped" | "unknown";
            worktree: "unchanged" | "changed" | "unknown" | "none";
          }>;
          unusedCheck?: () => Promise<{ live: PullRequest; baseTip: string } | false>;
        } = {},
      ) =>
        reconcileHeldAssignment(
          run.runId,
          claim.key,
          {
            inspect: opts.inspect ??
              (() => Promise.resolve({ worker: "stopped", worktree: "unchanged" })),
            checkPlan: () => Promise.resolve(false),
            checkUnusedRepairRelease: opts.unusedCheck ??
              (() => Promise.resolve({ live, baseTip: liveTip })),
          },
          opts.dir ?? director,
        );

      // 1. Denied: possible launch (no pre-start refusal proof yet, and when launchConsumed is true).
      await assertRejects(() => tryReconcile(), Error, "refusal");
      const withConsumed = await readRun(run.runId, director);
      assert("record" in withConsumed);
      withConsumed.record.assignments[0].prAction!.launchConsumed = true;
      await saveRecord(withConsumed.record, director);
      await assertRejects(() => tryReconcile(), Error, "consumed");
      delete withConsumed.record.assignments[0].prAction!.launchConsumed;
      await saveRecord(withConsumed.record, director);

      // 2. Record tool-specific pre-start refusal (never launched), then re-attach recovery hold.
      const beforeRefusal = await readRun(run.runId, director);
      assert("record" in beforeRefusal);
      beforeRefusal.record.recoveryHolds = [unrelatedHold];
      await saveRecord(beforeRefusal.record, director);
      if (tool === "codex") {
        await recordOutcome(run.runId, claim.key, handoffId, { notStarted: true }, director);
      } else {
        await recordPrLaunchRefusal(
          run.runId,
          claim.key,
          handoffId,
          tool,
          `${tool} launcher refused before worker start`,
          director,
        );
      }
      const afterRefusal = await readRun(run.runId, director);
      assert("record" in afterRefusal);
      afterRefusal.record.recoveryHolds = [claim.key.toLowerCase(), unrelatedHold];
      await saveRecord(afterRefusal.record, director);

      if (tool === "codex") {
        const inspect = localRecoverySource(director);
        const attempt = afterRefusal.record.assignments[0];
        assertEquals((await inspect(attempt)).worker, "stopped");
        const missing = structuredClone(attempt);
        delete missing.handoffs[0].outcome;
        assertEquals((await inspect(missing)).worker, "unknown");
        const exited = structuredClone(attempt);
        exited.handoffs[0].outcome!.exitCode = 0;
        assertEquals((await inspect(exited)).worker, "unknown");
        const ambiguous = structuredClone(attempt);
        ambiguous.handoffs[0].outcome!.reason = "Unknown launch";
        assertEquals((await inspect(ambiguous)).worker, "unknown");
        const consumed = structuredClone(attempt);
        consumed.prAction!.launchConsumed = true;
        assertEquals((await inspect(consumed)).worker, "unknown");
        const started = structuredClone(attempt);
        started.handoffs[0].outcome!.sessionRef = SESSION_B;
        assertEquals((await inspect(started)).worker, "unknown");
      }

      // 3. Denied: changed worktree, running/unknown worker, unreadable remote response.
      await assertRejects(
        () =>
          tryReconcile({
            inspect: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
          }),
        Error,
        "not safe",
      );
      await assertRejects(
        () =>
          tryReconcile({
            inspect: () => Promise.resolve({ worker: "running", worktree: "unchanged" }),
          }),
        Error,
        "still running",
      );
      await assertRejects(
        () =>
          tryReconcile({
            inspect: () => Promise.resolve({ worker: "unknown", worktree: "unchanged" }),
          }),
        Error,
        "not safe",
      );
      await assertRejects(
        () => tryReconcile({ unusedCheck: () => Promise.resolve(false) }),
        Error,
        "does not authorize",
      );
      await assertRejects(
        () => tryReconcile({ unusedCheck: () => Promise.reject(new Error("remote unreadable")) }),
        Error,
        "remote unreadable",
      );

      // 4. Denied: pending review write (`reviewPosts` status: "posting") blocks release.
      const withWrite = await readRun(run.runId, director);
      assert("record" in withWrite);
      withWrite.record.reviewPosts = [{
        key: claim.key,
        handoffId: crypto.randomUUID(),
        sessionId: SESSION_A,
        reviewer: "Codex — GPT-6.3 Astra",
        head: newHead,
        baseBranch: "dev",
        baseTip: newTip,
        bodyDigest: "9".repeat(64),
        status: "posting",
      }];
      await saveRecord(withWrite.record, director);
      await assertRejects(() => tryReconcile(), Error, "outstanding write");
      // Remove the pending write so permitted path can run.
      delete withWrite.record.reviewPosts;
      await saveRecord(withWrite.record, director);

      // 5. Save-boundary interruption before rename keeps state and hold intact.
      let crashed = false;
      const crashDir = fixture.options(SESSION_A, {
        now: () => t0,
        beforeRename: () => {
          if (!crashed) {
            crashed = true;
            return Promise.reject(new Error("save interrupted"));
          }
          return Promise.resolve();
        },
      });
      await assertRejects(() => tryReconcile({ dir: crashDir }), Error, "save interrupted");
      const afterCrash = await readRun(run.runId, director);
      assert("record" in afterCrash);
      assertEquals(afterCrash.record.recoveryHolds, [claim.key.toLowerCase(), unrelatedHold]);
      assertEquals(afterCrash.record.prRecoveryDecisions ?? [], []);

      const observedStopped: Record<number, string | undefined> = {};
      const queueSource = githubQueueSource(
        run.runId,
        director,
        pullRequests,
        undefined,
        false,
        (itemPr, baseSha, _rec, _home, _run, _stoppedAuthor, _claimed, stoppedRepair) => {
          observedStopped[itemPr.number] = stoppedRepair;
          return Promise.resolve({
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: {
              head: itemPr.head,
              baseBranch: "dev",
              baseTip: baseSha,
              state: "current" as const,
            },
            version: {
              head: itemPr.head,
              baseBranch: "dev",
              baseTip: baseSha,
              state: "not-applicable" as const,
            },
            review: {
              findings: { reviews: [], comments: [] },
              head: itemPr.head,
              baseBranch: "dev",
              baseTip: baseSha,
              reviewedHead: "",
              reviewedBaseTip: "",
              reviewer: "",
              independent: null,
              checks: "passed" as const,
              mergeable: "clean" as const,
            },
          });
        },
        Deno.realPath,
        undefined,
        undefined,
        verifyRepairCheckout,
        undefined,
        idleRepairCheckout(repo, number, oldHead),
      );
      const installed = () =>
        directorCommand(["reconcile-held", run.runId, claim.key], {
          director,
          queueSource,
          pullRequests,
        });
      live = { ...advanced, headBranch: "different" };
      await assertRejects(installed, Error, "does not authorize");
      live = advanced;
      // 7. Permitted retry releases ONCE, records outcome on original attempt, preserves unrelated hold.
      await installed();
      const released = await readRun(run.runId, director);
      assert("record" in released);
      assertEquals(released.record.recoveryHolds, [unrelatedHold]);
      assertEquals(released.record.assignments[0].status, "failed");
      assertEquals(
        released.record.assignments[0].handoffs[0].outcome?.reason,
        "The worker never started",
      );
      assertEquals(released.record.prRecoveryDecisions?.length, 1);
      assertEquals(released.record.prRecoveryDecisions?.[0].decision, "unused-repair-released");
      assertEquals(released.record.prRecoveryDecisions?.[0].head, oldHead);
      assertEquals(released.record.prRecoveryDecisions?.[0].observedHead, newHead);
      assertEquals(released.record.prRecoveryDecisions?.[0].observedBaseTip, newTip);
      assertEquals(
        released.record.pullRequests?.map((item) => item.pullRequest.number),
        [older.number, number, newer.number],
      );

      // 8. Second reconcile fails cleanly (released exactly once).
      await assertRejects(() => tryReconcile(), Error, "no recovery hold");

      // 9. Queue reassessment after release verifies preserved checkout and returns PR to review in order.
      const queue = await refreshReviewQueue(run.runId, queueSource, undefined, director);
      assertEquals(observedStopped[number], path);
      assertEquals(
        queue.items.find((item) => item.number === number)?.action,
        "review",
      );
      assertEquals(
        [...queue.items].sort((a, b) => a.number - b.number).map((item) => [
          item.number,
          item.action,
        ]),
        [[older.number, "review"], [number, "review"], [newer.number, "review"]],
      );
    }));
}

Deno.test("issue continuation controls verify independent Codex, Claude Code and agy/Antigravity evidence", () =>
  withDirectorFixture(async (fixture) => {
    const t0 = new Date("2026-12-21T17:00:00.000Z");
    await fixture.session(SESSION_A);
    const home = fixture.env(SESSION_A).HOME;
    const hookLog = join(fixture.root, "agy-hooks.jsonl");
    fixture.env(SESSION_A).AGY_HOOK_RECORD_PATH = hookLog;
    const director = fixture.options(SESSION_A, {
      now: () => t0,
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9], "claude-code": [0.9], "agy-gemini": [0.9] }),
      allowanceMinimums: { codex: 0.1, "claude-code": 0.1, "agy-gemini": 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, director);
    const digestBefore = "1".repeat(64), digestAfter = "2".repeat(64);
    const claudeWorktree = join(fixture.root, "wt-claude");
    const agyWorktree = join(fixture.root, "wt-agy");
    const codexWorktree = join(fixture.root, "wt-codex");
    await Deno.mkdir(claudeWorktree, { recursive: true });
    await Deno.mkdir(agyWorktree, { recursive: true });
    await Deno.mkdir(codexWorktree, { recursive: true });

    // 1. Claude Code issue continuation control using existing Claude Code JSONL transcript evidence.
    const claudeSession = "claude-ctrl-session";
    const claudeProjectDir = join(home, ".claude", "projects", "work");
    await Deno.mkdir(claudeProjectDir, { recursive: true });
    const claudeTranscript = join(claudeProjectDir, `${claudeSession}.jsonl`);
    await Deno.writeTextFile(
      claudeTranscript,
      [
        JSON.stringify({
          type: "user",
          sessionId: claudeSession,
          uuid: "u-1",
          message: { role: "user", content: "Start issue 2355" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: claudeSession,
          uuid: "a-1",
          effort: "high",
          perTurnEffort: "high",
          message: {
            role: "assistant",
            model: "claude-sonnet-5-6",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Paused for continuation." }],
          },
        }),
      ].join("\n") + "\n",
    );
    const claudeClaim = await claimAssignment(run.runId, {
      repository: repo,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "claude-code", model: "claude-sonnet-5-6", effort: "high", ultracode: false },
    }, director);
    await recordOutcome(run.runId, claudeClaim.key, claudeClaim.handoffId, {
      reportedModel: "claude-sonnet-5-6",
      sessionRef: claudeSession,
      observedEffort: "high",
      observedUltracode: "off",
      turnStatus: "finished",
    }, director);
    await recordAssignmentProgress(run.runId, claudeClaim.key, claudeClaim.handoffId, {
      worktree: claudeWorktree,
      worktreeDigest: digestBefore,
    }, director);
    const claudePrompt = "Continue the Claude Code issue work.";
    const claudeReceipt = await prepareExternalReceipt(
      "claude-code",
      claudeSession,
      claudePrompt,
      (name) => fixture.env(SESSION_A)[name],
    );
    let claudeDigest = digestBefore;
    await resumeClaude(run.runId, claudeClaim.key, claudePrompt, {
      director,
      capacity: () => Promise.resolve("available"),
      isIdle: () => Promise.resolve(true),
      verifyWorktree: () => Promise.resolve(true),
      worktreeExists: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve(claudeDigest),
      launch: async () => {
        claudeDigest = digestAfter;
        await Deno.writeTextFile(
          claudeTranscript,
          [
            JSON.stringify({
              type: "user",
              sessionId: claudeSession,
              uuid: "u-2",
              message: { role: "user", content: claudePrompt },
            }),
            JSON.stringify({
              type: "assistant",
              sessionId: claudeSession,
              uuid: "a-2",
              effort: "high",
              perTurnEffort: "high",
              message: {
                role: "assistant",
                model: "claude-sonnet-5-6",
                stop_reason: "end_turn",
                content: [{ type: "text", text: "Completed issue continuation." }],
              },
            }),
          ].join("\n") + "\n",
          { append: true },
        );
        return {
          evidence: {
            reportedModel: "claude-sonnet-5-6",
            sessionRef: claudeSession,
            observedEffort: "high",
            observedUltracode: "off" as const,
          },
          turn: "finished" as const,
        };
      },
    });
    assertEquals(await verifyExternalReceipt("claude-code", claudeReceipt, claudePrompt), true);

    // 2. agy/Antigravity issue continuation control using existing Antigravity hook log & transcript.
    const agyConv = "agy-ctrl-conv";
    const agyTranscript = join(fixture.root, "agy-ctrl-transcript.jsonl");
    await Deno.writeTextFile(
      hookLog,
      JSON.stringify({
        conversationId: agyConv,
        modelName: "Gemini 4 Hydrogen (High)",
        cwd: agyWorktree,
        transcriptPath: agyTranscript,
      }) + "\n",
    );
    await Deno.writeTextFile(
      agyTranscript,
      [
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          step_index: 1,
          content: "Start issue 2356",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          status: "DONE",
          step_index: 2,
          content: "Paused for continuation.",
        }),
      ].join("\n") + "\n",
    );
    const agyClaim = await claimAssignment(run.runId, {
      repository: repo,
      number: 2356,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
    }, director);
    await recordOutcome(run.runId, agyClaim.key, agyClaim.handoffId, {
      reportedModel: "gemini-4-hydrogen-high",
      sessionRef: agyConv,
      observedEffort: "high",
      turnStatus: "finished",
    }, director);
    await recordAssignmentProgress(run.runId, agyClaim.key, agyClaim.handoffId, {
      worktree: agyWorktree,
      worktreeDigest: digestBefore,
    }, director);
    const agyPrompt = "Continue the Antigravity issue work.";
    const agyReceipt = await prepareExternalReceipt(
      "agy",
      agyConv,
      agyPrompt,
      (name) => fixture.env(SESSION_A)[name],
    );
    let agyDigest = digestBefore;
    await resumeAgy(run.runId, agyClaim.key, agyPrompt, {
      director,
      capacity: () => Promise.resolve("available"),
      isIdle: () => Promise.resolve(true),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve(agyDigest),
      launch: async () => {
        agyDigest = digestAfter;
        await Deno.writeTextFile(
          agyTranscript,
          [
            JSON.stringify({
              type: "USER_INPUT",
              source: "USER_EXPLICIT",
              step_index: 3,
              content: `<USER_REQUEST>\n${agyPrompt}\n</USER_REQUEST>`,
            }),
            JSON.stringify({
              type: "PLANNER_RESPONSE",
              source: "MODEL",
              status: "DONE",
              step_index: 4,
              content: "Completed Antigravity continuation.",
            }),
          ].join("\n") + "\n",
          { append: true },
        );
        return {
          evidence: {
            reportedModel: "gemini-4-hydrogen-high",
            sessionRef: agyConv,
            observedEffort: "high",
          },
          turn: "finished" as const,
          worktree: agyWorktree,
        };
      },
    });
    assertEquals(await verifyExternalReceipt("agy", agyReceipt, agyPrompt), true);

    // 3. Codex issue continuation control using existing native Codex rollout evidence.
    await fixture.session(SESSION_B, {
      model: "gpt-6.1-terra",
      meta: {
        source: {
          subagent: {
            thread_spawn: { parent_thread_id: SESSION_A, agent_path: "/root/terra" },
          },
        },
      },
    });
    const codexClaim = await claimAssignment(run.runId, {
      repository: repo,
      number: 2357,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, director);
    await recordOutcome(run.runId, codexClaim.key, codexClaim.handoffId, {
      reportedModel: "gpt-6.1-terra",
      sessionRef: SESSION_B,
      observedEffort: "high",
      turnStatus: "finished",
    }, director);
    await recordAssignmentProgress(run.runId, codexClaim.key, codexClaim.handoffId, {
      worktree: codexWorktree,
      worktreeDigest: digestBefore,
    }, director);
    const codexCont = await claimContinuation(run.runId, codexClaim.key, director);
    await recordContinuation(
      run.runId,
      codexClaim.key,
      codexCont.continuationId,
      {
        reportedModel: "gpt-6.1-terra",
        sessionRef: SESSION_B,
        observedEffort: "high",
        turnStatus: "finished",
      },
      true,
      true,
      undefined,
      undefined,
      director,
      { path: codexWorktree, digest: digestAfter },
    );

    // Verify all three independent tool continuation records are observed cleanly.
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    // An issue control must never manufacture a repair delivery or a recovery hold.
    for (const item of saved.record.assignments) {
      assertEquals(item.continuation?.native?.delivery, undefined);
      assertEquals(item.continuation?.native?.repairRefsDigest, undefined);
    }
    assertEquals(saved.record.recoveryReceiptHolds ?? [], []);
    assertEquals(
      saved.record.assignments.map((a) => [a.worker.tool, a.continuation?.outcome?.status]),
      [["claude-code", "observed"], ["agy", "observed"], ["codex", "observed"]],
    );

    // Once a native attempt exists, a worker identity and summary cannot bypass observation.
    const next = await claimContinuation(run.runId, codexClaim.key, director);
    const approval = await recheckContinuation(
      run.runId,
      codexClaim.key,
      next.continuationId,
      director,
    );
    const pending = await recordNativeContinuation(run.runId, codexClaim.key, next.continuationId, {
      coordinatorSessionId: SESSION_A,
      sessionId: SESSION_B,
      path: "/root/director_" + "b".repeat(32),
      priorTurnId: "prior",
      promptDigest: "c".repeat(64),
      noticeDigest: "e".repeat(64),
      worktreeDigest: digestAfter,
    }, {
      approval,
      checkout: async () => assert((await Deno.stat(codexWorktree)).isDirectory),
      worker: async () => assert((await Deno.stat(fixture.sessionPath(SESSION_B))).isFile),
    }, director);
    await assertRejects(
      () =>
        recordContinuation(
          run.runId,
          codexClaim.key,
          next.continuationId,
          {
            reportedModel: "gpt-6.1-terra",
            sessionRef: SESSION_B,
            observedEffort: "high",
            turnStatus: "finished",
          },
          true,
          true,
          undefined,
          undefined,
          director,
        ),
      Error,
      "native issue delivery",
    );
    const after = await readRun(run.runId, director);
    assert("record" in after);
    assertEquals(after.record, pending);
  }));

for (const owner of ["claude", "codex"] as const) {
  for (const provider of ["agy", "claude-code"] as const) {
    Deno.test(
      owner + " coordinator, " + provider +
        " uncertain choice between claim and start preserves refusal on recovery",
      () =>
        withDirectorFixture(async (fx) => {
          const f = await replayRepair(fx, owner, provider);
          const launch = f.launch(async () => {
            await f.deliver("1", "1");
          });
          if (provider === "agy") await launch;
          else await assertRejects(() => launch, Error, "Cannot tell who sent");
          assertEquals(f.starts(), 0);
          const active = await f.read();
          const reason = active.assignments[0].handoffs[0].launchRefusal?.reason;
          assert(reason?.includes("Cannot tell who sent"), reason);
          assertEquals(activeAllowanceReservations([f.priorRecord, active]).minimums.codex, 0.64);
          const recover = () =>
            reconcileHeldAssignment(f.run.runId, f.key, {
              inspect: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
              checkPlan: () => Promise.resolve(true),
            }, f.director);
          await assertRejects(recover, Error, "Cannot tell who sent");
          assertEquals(await f.read(), active);
          f.at(offer + 61000);
          await f.say("1", offer + 61000);
          await recover();
          await assertRejects(recover);
          await assertRejects(recover);
          const after = await f.read();
          assertEquals(after.assignments[0].handoffs[0].launchRefusal?.reason, reason);
          assertEquals(activeAllowanceReservations([f.priorRecord, after]).minimums.codex, 0.54);
          assertEquals(await f.read(f.priorRecord.runId), f.priorRecord);
          assertEquals(f.starts(), 0);
        }),
    );
  }
}
for (const tool of ["agy", "claude-code"] as const) {
  Deno.test(`${tool} issue continuation recovery handles pre-delivery refusal, delivery crash, completion crash, conflicts and competing recoveries`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const balances = {
        readAllowanceBalances: () =>
          Promise.resolve({ codex: [0.9], "agy-gemini": [0.9], "claude-code": [0.9] }),
        allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1, "claude-code": 0.1 },
      };
      const options = fx.options(SESSION_A, balances);
      const home = fx.env(SESSION_A).HOME;
      const worktree = join(fx.root, "wt-issue-2438");
      await Deno.mkdir(worktree, { recursive: true });
      await Deno.mkdir(join(home, ".claude", "projects", "proj"), { recursive: true });
      const session = `worker-${tool}-1`;
      const model = tool === "agy" ? "gemini-4-neon-high" : "claude-sonnet-5-6";
      const transcript = tool === "agy"
        ? join(fx.root, "agy-issue-transcript.jsonl")
        : join(home, ".claude", "projects", "proj", `${session}.jsonl`);
      const hookPath = join(fx.root, "agy-hooks.jsonl");
      const beforeDigest = "a".repeat(64);
      const afterDigest = "b".repeat(64);
      let currentDigest = beforeDigest;
      let workerIdle = true;
      let providerCalls = 0;

      const writePriorTranscript = async () => {
        const prior = tool === "agy"
          ? {
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            status: "DONE",
            step_index: 3,
            content: "Initial work done",
          }
          : {
            type: "assistant",
            sessionId: session,
            uuid: "turn-prior",
            message: { stop_reason: "end_turn" },
          };
        await Deno.writeTextFile(transcript, `${JSON.stringify(prior)}\n`);
        await Deno.writeTextFile(
          hookPath,
          `${
            JSON.stringify({
              conversationId: session,
              modelName: model,
              transcriptPath: transcript,
              cwd: worktree,
            })
          }\n`,
        );
        fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = hookPath;
      };

      const appendDelivered = async (prompt: string, finish: boolean) => {
        const user = tool === "agy"
          ? {
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            status: "DONE",
            step_index: 4,
            content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
          }
          : {
            type: "user",
            sessionId: session,
            message: { role: "user", content: prompt },
          };
        await Deno.writeTextFile(transcript, `${JSON.stringify(user)}\n`, { append: true });
        if (finish) {
          const end = tool === "agy"
            ? {
              type: "PLANNER_RESPONSE",
              source: "MODEL",
              status: "DONE",
              step_index: 5,
              content: "Continued work complete",
            }
            : {
              type: "assistant",
              sessionId: session,
              uuid: "turn-next",
              message: { stop_reason: "end_turn" },
            };
          await Deno.writeTextFile(transcript, `${JSON.stringify(end)}\n`, { append: true });
          currentDigest = afterDigest;
        }
      };

      const seedRun = async () => {
        currentDigest = beforeDigest;
        workerIdle = true;
        await writePriorTranscript();
        await fx.invocation(SESSION_A, "work on epic 2352");
        const run = await startRun(EPIC_SCOPE, options);
        const claim = await claimAssignment(run.runId, {
          repository: repo,
          number: 2438,
          skill: "work-issue",
          worker: tool === "agy"
            ? { tool: "agy", model, effort: "high" }
            : { tool: "claude-code", model, effort: "high", ultracode: false },
        }, options);
        await recordOutcome(run.runId, claim.key, claim.handoffId, {
          reportedModel: model,
          sessionRef: session,
          observedEffort: "high",
          observedUltracode: tool === "claude-code" ? "off" : "unknown",
          turnStatus: "finished",
        }, options);
        await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
          worktree,
          worktreeDigest: beforeDigest,
        }, options);
        const qId = crypto.randomUUID();
        const askedAt = new Date().toISOString();
        const qText = "Continue with tests?\n1. Yes\n2. No";
        await recordQuestion(run.runId, {
          id: qId,
          text: qText,
          from: `${tool} ${session}`,
          assignment: claim.key,
          askedAt,
        }, options);
        await fx.shown(SESSION_A, qText, new Date(Date.now() + 10));
        const replyId = await fx.human(SESSION_A, "1", new Date(Date.now() + 20));
        await recordAnswer(run.runId, qId, replyId, options);
        return { runId: run.runId, key: claim.key, qId };
      };

      const baseRecoveryOpts = () => ({
        director: options,
        checkPlan: () => Promise.resolve(true),
        checkRemoteWork: () => Promise.resolve("none" as const),
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(currentDigest),
        isIdle: () => Promise.resolve(workerIdle),
        verifySession: () => Promise.resolve(true),
        claudeSettings: () => Promise.resolve({ effort: "high", ultracode: "unknown" as const }),
      });

      // Scenario 1: Interrupt after delivery & completion (lost response) -> message-arrived-finished, 0 resends.
      {
        const { runId, key } = await seedRun();
        const prompt = "Finish unit tests";
        if (tool === "agy") {
          await resumeAgy(runId, key, prompt, {
            director: options,
            requireReceipt: true,
            capacity: () => Promise.resolve("available"),
            verifyWorktree: () => Promise.resolve(true),
            verifySession: () => Promise.resolve(true),
            isIdle: () => Promise.resolve(true),
            fingerprint: () => Promise.resolve(currentDigest),
            realPath: (p) => Promise.resolve(String(p)),
            launch: async (input) => {
              await transitionContinuationLaunch(
                runId,
                key,
                input.continuationId,
                { state: "delivering" },
                options,
              );
              await appendDelivered(input.prompt, true);
              throw new Error("simulated crash after completion");
            },
          });
        } else {
          await resumeClaude(runId, key, prompt, {
            director: options,
            requireReceipt: true,
            capacity: () => Promise.resolve("available"),
            verifyWorktree: () => Promise.resolve(true),
            verifySession: () => Promise.resolve(true),
            isIdle: () => Promise.resolve(true),
            worktreeExists: () => Promise.resolve(true),
            fingerprint: () => Promise.resolve(currentDigest),
            launch: async (turn) => {
              await appendDelivered(turn.prompt, true);
              throw new Error("simulated crash after completion");
            },
          });
        }
        const beforeRec = await readRun(runId, options);
        assert("record" in beforeRec);
        const contId = beforeRec.record.assignments[0].continuation!.id;
        assertEquals(beforeRec.record.assignments[0].continuation?.outcome?.status, "uncertain");
        // Remote divergence or unreadable remote holds finished recovery without finalizing or resending.
        for (const badRemote of ["changed", "unknown"] as const) {
          const heldRemote = await recoverIssueContinuation(runId, key, contId, {
            ...baseRecoveryOpts(),
            checkRemoteWork: () => Promise.resolve(badRemote),
            retryPrompt: "Must not resend",
          });
          assertEquals(heldRemote.kind, "indeterminate");
          const stillHeld = await readRun(runId, options);
          assert("record" in stillHeld);
          assertEquals(
            stillHeld.record.assignments[0].continuation?.outcome?.status,
            "uncertain",
          );
          assert(stillHeld.record.recoveryHolds?.includes(key.toLowerCase()));
        }
        // Also exercise the real defaultCheckRemoteWork probe (diverged remote branch + unreadable remote).
        if (tool === "agy") {
          const probeBin = join(fx.root, "finished-remote-bin");
          await Deno.mkdir(probeBin, { recursive: true });
          const origPath = Deno.env.get("PATH")!;
          const sha = "a".repeat(40);
          const setCmd = (name: string, body: string) =>
            Deno.writeTextFile(join(probeBin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
          try {
            Deno.env.set("PATH", probeBin + ":" + origPath);
            await setCmd("gh", "echo '[]'");
            // Diverged remote branch (remote head is not an ancestor of local head).
            await setCmd(
              "git",
              `case "$1" in
 branch) echo feature ;;
 rev-parse) echo ${sha} ;;
 ls-remote) printf '%s\\trefs/heads/feature\\n' '${"b".repeat(40)}' ;;
 --no-replace-objects) exit 1 ;;
 *) exit 2 ;;
esac`,
            );
            const divergedFinished = await recoverIssueContinuation(runId, key, contId, {
              ...baseRecoveryOpts(),
              checkRemoteWork: undefined,
              retryPrompt: "Must not resend",
            });
            assertEquals(divergedFinished.kind, "indeterminate");
            assert(
              divergedFinished.decision.reason.includes("Unexpected remote branch") ||
                divergedFinished.decision.reason.includes("unexpected remote branch"),
            );
            // Unreadable remote (ls-remote fails).
            await setCmd(
              "git",
              `case "$1" in
 branch) echo feature ;;
 rev-parse) echo ${sha} ;;
 ls-remote) exit 1 ;;
 *) exit 2 ;;
esac`,
            );
            const unreadableFinished = await recoverIssueContinuation(runId, key, contId, {
              ...baseRecoveryOpts(),
              checkRemoteWork: undefined,
              retryPrompt: "Must not resend",
            });
            assertEquals(unreadableFinished.kind, "indeterminate");
            assert(unreadableFinished.decision.reason.includes("could not be verified"));
          } finally {
            Deno.env.set("PATH", origPath);
          }
        }
        const recovered = await recoverIssueContinuation(runId, key, contId, {
          ...baseRecoveryOpts(),
          retryPrompt: "Must not resend",
        });
        assertEquals(recovered.kind, "message-arrived-finished");
        const afterRec = await readRun(runId, options);
        assert("record" in afterRec);
        assertEquals(afterRec.record.assignments[0].continuation?.outcome?.status, "observed");
        assertEquals(afterRec.record.assignments[0].worktreeDigest, afterDigest);
        assertEquals(providerCalls, 0);
        // Clean up active run by completing it before next scenario.
        afterRec.record.status = "complete";
        afterRec.record.assignments[0].status = "completed";
        await saveRecord(afterRec.record, options);
      }

      // Scenario 1b (agy): Reserved attempt (never transitioned to "delivering") must NOT be credited
      // with a separate matching turn in the same conversation.
      if (tool === "agy") {
        const { runId, key } = await seedRun();
        const prompt = "Continue";
        await resumeAgy(runId, key, prompt, {
          director: options,
          requireReceipt: true,
          capacity: () => Promise.resolve("available"),
          verifyWorktree: () => Promise.resolve(true),
          verifySession: () => Promise.resolve(true),
          isIdle: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve(currentDigest),
          realPath: (p) => Promise.resolve(String(p)),
          launch: async (input) => {
            // Simulate Director stopping while launch.state stays "reserved", and a separate
            // manual turn sending the same short prompt in the conversation.
            await appendDelivered(input.prompt, true);
            throw new Error("interrupted while reserved");
          },
        });
        const beforeRec = await readRun(runId, options);
        assert("record" in beforeRec);
        const contId = beforeRec.record.assignments[0].continuation!.id;
        assertEquals(beforeRec.record.assignments[0].continuation?.launch?.state, "reserved");
        const held = await recoverIssueContinuation(runId, key, contId, {
          ...baseRecoveryOpts(),
          retryPrompt: "Must not resend",
        });
        assertEquals(held.kind, "indeterminate");
        assert(held.decision.reason.includes("did not record delivery"));
        const afterRec = await readRun(runId, options);
        assert("record" in afterRec);
        assertEquals(afterRec.record.assignments[0].continuation?.outcome?.status, "uncertain");
        assert(afterRec.record.recoveryHolds?.includes(key.toLowerCase()));
        assertEquals(providerCalls, 0);
        afterRec.record.status = "complete";
        afterRec.record.assignments[0].status = "completed";
        await saveRecord(afterRec.record, options);
      }

      // Scenario 2: Interrupt after delivery (active turn vs incomplete stopped turn) -> never resends.
      {
        const { runId, key } = await seedRun();
        const prompt = "Continue implementation";
        if (tool === "agy") {
          await resumeAgy(runId, key, prompt, {
            director: options,
            requireReceipt: true,
            capacity: () => Promise.resolve("available"),
            verifyWorktree: () => Promise.resolve(true),
            verifySession: () => Promise.resolve(true),
            isIdle: () => Promise.resolve(true),
            fingerprint: () => Promise.resolve(currentDigest),
            realPath: (p) => Promise.resolve(String(p)),
            launch: async (input) => {
              await transitionContinuationLaunch(
                runId,
                key,
                input.continuationId,
                { state: "delivering" },
                options,
              );
              await appendDelivered(input.prompt, false);
              throw new Error("lost connection while worker running");
            },
          });
        } else {
          await resumeClaude(runId, key, prompt, {
            director: options,
            requireReceipt: true,
            capacity: () => Promise.resolve("available"),
            verifyWorktree: () => Promise.resolve(true),
            verifySession: () => Promise.resolve(true),
            isIdle: () => Promise.resolve(true),
            worktreeExists: () => Promise.resolve(true),
            fingerprint: () => Promise.resolve(currentDigest),
            launch: async (turn) => {
              await appendDelivered(turn.prompt, false);
              throw new Error("lost connection while worker running");
            },
          });
        }
        const saved = await readRun(runId, options);
        assert("record" in saved);
        const contId = saved.record.assignments[0].continuation!.id;
        // Failed session or checkout verification must stay indeterminate (never message-arrived-active).
        workerIdle = false;
        const badSession = await recoverIssueContinuation(runId, key, contId, {
          ...baseRecoveryOpts(),
          verifySession: () => Promise.resolve(false),
          retryPrompt: "Must not resend",
        });
        assertEquals(badSession.kind, "indeterminate");
        const badWorktree = await recoverIssueContinuation(runId, key, contId, {
          ...baseRecoveryOpts(),
          verifyWorktree: () => Promise.resolve(false),
          retryPrompt: "Must not resend",
        });
        assertEquals(badWorktree.kind, "indeterminate");
        if (tool === "agy") {
          // A different agy conversation using the same worktree must NOT report message-arrived-active.
          const otherBusy = await recoverIssueContinuation(runId, key, contId, {
            ...baseRecoveryOpts(),
            isIdle: undefined,
            director: fx.options(SESSION_A, {
              readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
              allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
              readAgyProcesses: () =>
                Promise.resolve([{ pid: 9999, cwd: worktree, conversationId: "other-conv" }]),
            }),
            retryPrompt: "Must not resend",
          });
          assertEquals(otherBusy.kind, "indeterminate");
          // A missing working directory for EITHER matching or different conversation ID stays indeterminate.
          for (const conv of [session, "other-conv"]) {
            const missingCwd = await recoverIssueContinuation(runId, key, contId, {
              ...baseRecoveryOpts(),
              isIdle: undefined,
              director: fx.options(SESSION_A, {
                readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
                allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
                readAgyProcesses: () => Promise.resolve([{ pid: 9997, conversationId: conv }]),
              }),
              retryPrompt: "Must not resend",
            });
            assertEquals(missingCwd.kind, "indeterminate");
          }
          // The verified original conversation running in the checkout reports message-arrived-active.
          const selfRunning = await recoverIssueContinuation(runId, key, contId, {
            ...baseRecoveryOpts(),
            isIdle: undefined,
            director: fx.options(SESSION_A, {
              readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
              allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
              readAgyProcesses: () =>
                Promise.resolve([{ pid: 9998, cwd: worktree, conversationId: session }]),
            }),
            retryPrompt: "Must not resend",
          });
          assertEquals(selfRunning.kind, "message-arrived-active");
        }
        // Worker still running -> message-arrived-active.
        workerIdle = false;
        const activeRes = await recoverIssueContinuation(runId, key, contId, {
          ...baseRecoveryOpts(),
          retryPrompt: "Must not resend",
        });
        assertEquals(activeRes.kind, "message-arrived-active");
        // Worker stopped mid-turn without terminal response -> message-arrived-incomplete.
        workerIdle = true;
        const incRes = await recoverIssueContinuation(runId, key, contId, {
          ...baseRecoveryOpts(),
          retryPrompt: "Must not resend",
        });
        assertEquals(incRes.kind, "message-arrived-incomplete");
        assertEquals(providerCalls, 0);
        const done = await readRun(runId, options);
        assert("record" in done);
        done.record.status = "complete";
        done.record.assignments[0].status = "completed";
        await saveRecord(done.record, options);
      }

      // Scenario 3: Interrupt after "delivering" with NO message in transcript -> indeterminate!
      {
        const { runId, key } = await seedRun();
        const prompt = "Continue after pause";
        if (tool === "agy") {
          await resumeAgy(runId, key, prompt, {
            director: options,
            requireReceipt: true,
            capacity: () => Promise.resolve("available"),
            verifyWorktree: () => Promise.resolve(true),
            verifySession: () => Promise.resolve(true),
            isIdle: () => Promise.resolve(true),
            fingerprint: () => Promise.resolve(currentDigest),
            realPath: (p) => Promise.resolve(String(p)),
            launch: async (input) => {
              await transitionContinuationLaunch(
                runId,
                key,
                input.continuationId,
                { state: "delivering" },
                options,
              );
              throw new Error("crashed right after delivering");
            },
          });
        } else {
          await resumeClaude(runId, key, prompt, {
            director: options,
            requireReceipt: true,
            capacity: () => Promise.resolve("available"),
            verifyWorktree: () => Promise.resolve(true),
            verifySession: () => Promise.resolve(true),
            isIdle: () => Promise.resolve(true),
            worktreeExists: () => Promise.resolve(true),
            fingerprint: () => Promise.resolve(currentDigest),
            launch: () => Promise.reject(new Error("crashed right after delivering")),
          });
        }
        const saved = await readRun(runId, options);
        assert("record" in saved);
        const contId = saved.record.assignments[0].continuation!.id;
        const res = await recoverIssueContinuation(runId, key, contId, {
          ...baseRecoveryOpts(),
          retryPrompt: "Must not resend",
        });
        assertEquals(res.kind, "indeterminate");
        const held = await readRun(runId, options);
        assert("record" in held);
        assert(held.record.recoveryHolds?.includes(key.toLowerCase()));
        assertEquals(providerCalls, 0);
        held.record.status = "complete";
        held.record.assignments[0].status = "completed";
        await saveRecord(held.record, options);
      }

      // Scenario 4 (agy): Launcher refused before provider entry + racing two recoveries -> 1 provider call, 0 edits, 0 pushes!
      if (tool === "agy") {
        const { runId, key } = await seedRun();
        const prompt = "Continue work";
        await resumeAgy(runId, key, prompt, {
          director: options,
          requireReceipt: true,
          capacity: () => Promise.resolve("available"),
          verifyWorktree: () => Promise.resolve(true),
          verifySession: () => Promise.resolve(true),
          isIdle: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve(currentDigest),
          realPath: (p) => Promise.resolve(String(p)),
          launch: async (input) => {
            await transitionContinuationLaunch(
              runId,
              key,
              input.continuationId,
              { state: "refused", refusalCode: "worker-busy", refusalReason: "Checkout was busy" },
              options,
            );
            return { evidence: { exitCode: 1 }, turn: "unknown" };
          },
        });
        const saved = await readRun(runId, options);
        assert("record" in saved);
        const contId = saved.record.assignments[0].continuation!.id;
        assertEquals(saved.record.assignments[0].continuation?.launch?.state, "refused");

        // A malformed launch receipt must not authorize any retry.
        for (
          const value of [
            { tool: "claude-code" },
            { state: "bad" },
            { worktree: "relative" },
            { updatedAt: "bad" },
            { launcherPid: 0 },
            { launcherStartTime: "bad" },
            { tokenDigest: "bad" },
            { refusalCode: "" },
          ]
        ) {
          const copy = structuredClone(saved.record);
          Object.assign(copy.assignments[0].continuation!.launch!, value);
          assertThrows(() => parseRunRecord(copy, runId));
        }
        for (
          const failure of [
            { isIdle: () => Promise.resolve(false) },
            { verifySession: () => Promise.resolve(false) },
            { fingerprint: () => Promise.resolve(afterDigest) },
            { checkRemoteWork: () => Promise.resolve("unknown" as const) },
          ]
        ) {
          const held = await recoverIssueContinuation(runId, key, contId, {
            ...baseRecoveryOpts(),
            ...failure,
          });
          assertEquals(held.kind, "indeterminate");
        }
        await assertRejects(
          () =>
            recoverIssueContinuation(runId, key, contId, {
              ...baseRecoveryOpts(),
              retryPrompt: "Retry",
              checkPlan: () => Promise.resolve(false),
            }),
          Error,
          "current plan",
        );
        // Exercise the production Git and GitHub probes against isolated commands only.
        const bin = join(fx.root, "probe-bin");
        await Deno.mkdir(bin);
        const path = Deno.env.get("PATH")!;
        const command = (name: string, body: string) =>
          Deno.writeTextFile(join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
        const sha = "a".repeat(40);
        const remote = (head: string) =>
          command(
            "git",
            `case "$1" in
 branch) echo feature ;;
 rev-parse) echo ${sha} ;;
 ls-remote) printf '%s\\trefs/heads/feature\\n' '${head}' ;;
 --no-replace-objects) test "$2 $3 $4 $5" = "merge-base --is-ancestor ${head} ${sha}" || exit 2; exit 1 ;;
 *) exit 2 ;;
esac`,
          );
        try {
          Deno.env.set("PATH", bin + ":" + path);
          await command("gh", "echo '[]'");
          await remote("b".repeat(40));
          const diverged = await recoverIssueContinuation(runId, key, contId, {
            ...baseRecoveryOpts(),
            checkRemoteWork: undefined,
          });
          assertEquals(diverged.kind, "indeterminate");
          assert(diverged.decision.reason.includes("Unexpected remote branch"));
          await remote(sha);
          for (const output of ["exit 1", "echo malformed", "echo '{}'", "echo '[{}]'"]) {
            await command("gh", output);
            const probe = await recoverIssueContinuation(runId, key, contId, {
              ...baseRecoveryOpts(),
              checkRemoteWork: undefined,
            });
            assertEquals(probe.kind, "indeterminate");
          }
          await command("gh", "echo '[]'");
          await assertRejects(
            () =>
              recoverIssueContinuation(runId, key, contId, {
                ...baseRecoveryOpts(),
                checkRemoteWork: undefined,
                retryPrompt: "Retry",
                checkPlan: undefined,
              }),
            Error,
            "current plan",
          );
        } finally {
          Deno.env.set("PATH", path);
        }
        // Conflict check: unexpected remote work blocks refusal recovery.
        const remoteConflict = await recoverIssueContinuation(runId, key, contId, {
          ...baseRecoveryOpts(),
          checkRemoteWork: () => Promise.resolve("changed"),
        });
        assertEquals(remoteConflict.kind, "indeterminate");

        // Unreadable worker location (missing cwd) for another conversation must NOT look idle or permit retry!
        if (tool === "agy") {
          for (const conv of [session, "other-conv"]) {
            const missingCwd = await recoverIssueContinuation(runId, key, contId, {
              ...baseRecoveryOpts(),
              isIdle: undefined,
              director: fx.options(SESSION_A, {
                readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
                allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
                readAgyProcesses: () => Promise.resolve([{ pid: 9996, conversationId: conv }]),
              }),
              retryPrompt: "Must not retry into unreadable checkout",
            });
            assertEquals(missingCwd.kind, "indeterminate");
          }
        }

        // Race two recoveries with --retry concurrently!
        const retryOpts = {
          ...baseRecoveryOpts(),
          retryPrompt: "Retry after verified refusal",
          agyDelivery: {
            requireReceipt: true,
            capacity: () => Promise.resolve("available" as const),
            verifyWorktree: () => Promise.resolve(true),
            verifySession: () => Promise.resolve(true),
            isIdle: () => Promise.resolve(true),
            fingerprint: () => Promise.resolve(currentDigest),
            realPath: (p: string | URL) => Promise.resolve(String(p)),
            launch: async (input: { prompt: string; session: string }) => {
              providerCalls++;
              await appendDelivered(input.prompt, true);
              return {
                evidence: { reportedModel: model, sessionRef: input.session, exitCode: 0 },
                turn: "finished" as const,
                worktree,
              };
            },
          },
        };
        const [first, second] = await Promise.all([
          recoverIssueContinuation(runId, key, contId, retryOpts),
          recoverIssueContinuation(runId, key, contId, retryOpts),
        ]);
        const kinds = [first.kind, second.kind].sort();
        assertEquals(kinds, ["already-recovered", "retried"]);
        assertEquals(providerCalls, 1);
        const winner = first.kind === "retried" ? first : second;
        const loser = first.kind === "already-recovered" ? first : second;
        assert(winner.kind === "retried" && loser.kind === "already-recovered");
        assertEquals(winner.successorContinuationId, loser.successorContinuationId);
        const afterRace = await readRun(runId, options);
        assert("record" in afterRace);
        const assignment = afterRace.record.assignments[0];
        assertEquals(assignment.previousContinuations?.length, 1);
        assertEquals(assignment.previousContinuations?.[0].id, contId);
        assertEquals(assignment.continuation?.id, winner.successorContinuationId);
        assertEquals(assignment.continuation?.predecessorId, contId);
        assertEquals(assignment.continuation?.outcome?.status, "observed");
        assertEquals(afterRace.record.pendingQuestions[0].answer?.text, "1");
      }
    }));
}

Deno.test("older issue continuation records accept only conclusive trusted launch traces and reject exit codes, absent processes, later reproductions or operator permission", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
    });
    const worktree = join(fx.root, "wt-legacy");
    await Deno.mkdir(worktree, { recursive: true });
    const transcript = join(fx.root, "legacy-transcript.jsonl");
    const hookPath = join(fx.root, "legacy-hooks.jsonl");
    const model = "gemini-4-neon-high";
    const session = "conv-legacy-1";
    const digest = "c".repeat(64);
    await Deno.writeTextFile(
      transcript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        step_index: 7,
        created_at: "2026-12-20T20:59:00Z",
        content: "Paused before interruption",
      }) + "\n",
    );
    await Deno.writeTextFile(
      hookPath,
      JSON.stringify({
        conversationId: session,
        modelName: model,
        transcriptPath: transcript,
        cwd: worktree,
      }) + "\n",
    );
    fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = hookPath;

    const run = await startRun(EPIC_SCOPE, options);
    const claim = await claimAssignment(run.runId, {
      repository: repo,
      number: 2438,
      skill: "work-issue",
      worker: { tool: "agy", model, effort: "high" },
    }, options);
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      reportedModel: model,
      sessionRef: session,
      observedEffort: "high",
      turnStatus: "finished",
    }, options);
    await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
      worktree,
      worktreeDigest: digest,
    }, options);

    // Simulate an older installation's state.json: uncertain continuation with NO launch receipt and NO external receipt.
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const intendedAt = "2026-12-20T21:00:00.000Z";
    const recordedAt = "2026-12-20T21:00:04.000Z";
    const contId = crypto.randomUUID();
    saved.record.assignments[0].continuation = {
      id: contId,
      intendedAt,
      coordinatorGeneration: 1,
      priorTurnStatus: "finished",
      priorPrompted: false,
      askObstacle: false,
      outcome: {
        status: "uncertain",
        recordedAt,
        reason: "Continuation outcome needs verification",
        attempted: true,
        observedEffort: "unknown",
        observedUltracode: "unknown",
      },
    };
    await saveRecord(saved.record, options);

    const common = {
      director: options,
      checkRemoteWork: () => Promise.resolve("none" as const),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve(digest),
      isIdle: () => Promise.resolve(true),
      verifySession: () => Promise.resolve(true),
      realPath: (p: string) => Promise.resolve(p),
    };

    // 1. No trace (exit code / quiet conversation / absent process alone) -> indeterminate!
    const noTrace = await recoverIssueContinuation(run.runId, claim.key, contId, common);
    assertEquals(noTrace.kind, "indeterminate");

    const validTrace: TrustedLaunchTrace = {
      schema: 1,
      source: "codex-rollout",
      complete: true,
      runId: run.runId,
      key: claim.key,
      continuationId: contId,
      coordinatorSessionId: SESSION_A,
      coordinatorGeneration: 1,
      workerTool: "agy",
      sessionRef: session,
      model,
      worktree,
      startedAt: "2026-12-20T21:00:01.000Z",
      stoppedAt: "2026-12-20T21:00:03.000Z",
      stoppedBeforeProvider: true,
      stoppedAtStage: "verifyCoordinator",
      reason: "The caller is not a direct Codex invocation",
      providerInvoked: false,
      priorTurn: "7",
    };

    // 2. Inconclusive traces MUST all remain indeterminate:
    const badTraces: unknown[] = [
      // Later reproduction run (10 minutes after original invocation)
      {
        ...validTrace,
        startedAt: "2026-12-20T21:10:00.000Z",
        stoppedAt: "2026-12-20T21:10:02.000Z",
      },
      // Incomplete trace
      { ...validTrace, complete: false },
      // Operator permission instead of trusted launch trace
      { ...validTrace, source: "operator-permission" },
      // Wrong continuation ID
      { ...validTrace, continuationId: "different-continuation" },
      // Wrong priorTurn compared to live transcript
      { ...validTrace, priorTurn: "6" },
    ];
    for (const trace of badTraces) {
      const res = await recoverIssueContinuation(run.runId, claim.key, contId, {
        ...common,
        trace,
      });
      assertEquals(res.kind, "indeterminate");
    }

    const unsupported = await recoverIssueContinuation(run.runId, claim.key, contId, {
      ...common,
      trace: validTrace,
    });
    assertEquals(unsupported.kind, "indeterminate");
    const path = fx.sessionPath(SESSION_A);
    const originalRollout = await Deno.readTextFile(path);
    for (
      const invalid of [
        {
          aggregated_output: '{"evidence":{"exitCode":1},"turn":"unknown"}',
          status: "completed",
          exit_code: 0,
        },
        { aggregated_output: "The caller is not a direct Codex invocation\nOther output" },
        {
          command: [
            "/bin/bash",
            "-lc",
            `deno task director resume-agy ${run.runId} ${claim.key} Continue; echo refused`,
          ],
        },
        { command: ["deno", "task", "director", "resume-agy", run.runId, "other", "Continue"] },
      ]
    ) {
      await recordFixtureRefusal(path, validTrace, invalid);
      const held = await recoverIssueContinuation(run.runId, claim.key, contId, {
        ...common,
        trace: validTrace,
      });
      assertEquals(held.kind, "indeterminate");
      await Deno.writeTextFile(path, originalRollout);
    }
    // A second invocation in the same window makes attribution ambiguous.
    await recordFixtureRefusal(path, validTrace);
    await recordFixtureRefusal(path, validTrace);
    const duplicate = await recoverIssueContinuation(run.runId, claim.key, contId, {
      ...common,
      trace: validTrace,
    });
    assertEquals(duplicate.kind, "indeterminate");
    await Deno.writeTextFile(path, originalRollout);
    await recordFixtureRefusal(path, validTrace);
    const originalText = await Deno.readTextFile(transcript);
    const advanced = [{
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      step_index: 8,
      content: "Next",
    }, {
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      step_index: 9,
      created_at: "2026-12-20T21:01:00Z",
      content: "Done",
    }];
    await Deno.writeTextFile(
      transcript,
      advanced.map((row) => JSON.stringify(row)).join("\n") + "\n",
      { append: true },
    );
    for (
      const trace of [validTrace, { ...validTrace, priorTurn: undefined }, {
        ...validTrace,
        priorTurn: "9",
      }]
    ) {
      const newer = await recoverIssueContinuation(run.runId, claim.key, contId, {
        ...common,
        trace,
      });
      assertEquals(newer.kind, "indeterminate");
    }
    await Deno.writeTextFile(transcript, originalText);
    // 3. Even a matching rollout entry cannot prove an older attempt stopped before delivery:
    // both "The caller is not a direct Codex invocation" (which can follow a delivered call when
    // the post-delivery caller check fails) and the swallowed wrapper error keep the attempt held.
    for (
      const trace of [
        validTrace,
        {
          ...validTrace,
          stoppedAtStage: "agy_resume_guard",
          reason: "ERROR: Director continuation evidence could not be verified.",
        },
      ]
    ) {
      const held = await recoverIssueContinuation(run.runId, claim.key, contId, {
        ...common,
        trace,
      });
      assertEquals(held.kind, "indeterminate");
      assertEquals(held.decision.evidenceSource, "insufficient");
      assert(held.decision.reason.includes("keeping on hold"));
    }
    const after = await readRun(run.runId, options);
    assert("record" in after);
    assertEquals(after.record.assignments[0].continuation?.outcome?.status, "uncertain");
    assertEquals(after.record.assignments[0].continuation?.outcome?.attempted, true);
    assertEquals(after.record.assignments[0].continuation?.recovery?.decision, "indeterminate");
  }));

Deno.test("older attempt stays on hold when the provider ran once and the post-delivery caller check failed", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const model = "gemini-4-neon-high";
    const session = "22222222-2222-4222-8222-222222222222";
    const worktree = join(fx.root, "wt-post-delivery-caller-fail");
    await Deno.mkdir(worktree, { recursive: true });
    const transcript = join(fx.root, "quiet-transcript.jsonl");
    await Deno.writeTextFile(
      transcript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        step_index: 7,
        created_at: "2026-12-20T20:55:00Z",
        content: "Earlier stopped turn",
      }) + "\n",
    );
    const digest = "a".repeat(64);
    const options = fx.options(SESSION_A, {
      now: () => new Date("2026-12-20T21:00:00.000Z"),
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9], codex: [0.9] }),
      allowanceMinimums: { "agy-gemini": 0.1, codex: 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, options);
    const claim = await claimAssignment(run.runId, {
      repository: "WebJamApps/web-jam-tools",
      number: 2438,
      skill: "work-issue",
      worker: { tool: "agy", model, effort: "high" },
    }, options);
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      reportedModel: model,
      sessionRef: session,
      observedEffort: "high",
      turnStatus: "finished",
    }, options);
    await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
      worktree,
      worktreeDigest: digest,
    }, options);

    // Provider ran once, transcript stayed quiet, then the post-delivery caller check failed
    // with "The caller is not a direct Codex invocation", leaving an older uncertain attempt.
    let providerCalls = 0;
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const contId = crypto.randomUUID();
    providerCalls += 1;
    saved.record.assignments[0].continuation = {
      id: contId,
      intendedAt: "2026-12-20T21:00:00.000Z",
      coordinatorGeneration: 1,
      priorTurnStatus: "finished",
      priorPrompted: false,
      askObstacle: false,
      outcome: {
        status: "uncertain",
        recordedAt: "2026-12-20T21:00:04.000Z",
        reason: "The caller is not a direct Codex invocation",
        attempted: true,
        observedEffort: "unknown",
        observedUltracode: "unknown",
      },
    };
    await saveRecord(saved.record, options);

    const trace: TrustedLaunchTrace = {
      schema: 1,
      source: "codex-rollout",
      complete: true,
      runId: run.runId,
      key: claim.key,
      continuationId: contId,
      coordinatorSessionId: SESSION_A,
      coordinatorGeneration: 1,
      workerTool: "agy",
      sessionRef: session,
      model,
      worktree,
      startedAt: "2026-12-20T21:00:01.000Z",
      stoppedAt: "2026-12-20T21:00:03.000Z",
      stoppedBeforeProvider: true,
      stoppedAtStage: "verifyCoordinator",
      reason: "The caller is not a direct Codex invocation",
      providerInvoked: false,
      priorTurn: "7",
    };
    await recordFixtureRefusal(fx.sessionPath(SESSION_A), trace);

    const res = await recoverIssueContinuation(run.runId, claim.key, contId, {
      director: options,
      trace,
      checkRemoteWork: () => Promise.resolve("none"),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve(digest),
      isIdle: () => Promise.resolve(true),
      verifySession: () => Promise.resolve(true),
      realPath: (p: string) => Promise.resolve(p),
    });
    assertEquals(providerCalls, 1);
    assertEquals(res.kind, "indeterminate");
    assertEquals(res.decision.evidenceSource, "insufficient");
    assert(res.decision.reason.includes("keeping on hold"));
    const after = await readRun(run.runId, options);
    assert("record" in after);
    assertEquals(after.record.assignments[0].continuation?.outcome?.status, "uncertain");
    assertEquals(after.record.assignments[0].continuation?.recovery?.decision, "indeterminate");
  }));

Deno.test("saved PR recovery requires a unique OPEN PR with expected head, target branch, target tip, and live remote branch on both finished and refusal paths", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
    });
    const worktree = join(fx.root, "wt-saved-pr");
    await Deno.mkdir(worktree, { recursive: true });
    const transcript = join(fx.root, "saved-pr-transcript.jsonl");
    const hookPath = join(fx.root, "saved-pr-hooks.jsonl");
    const model = "gemini-4-neon-high";
    const session = "conv-saved-pr";
    const beforeDigest = "d".repeat(64);
    const afterDigest = "e".repeat(64);
    const sha = "a".repeat(40);
    const otherSha = "b".repeat(40);
    const baseSha = "c".repeat(40);
    const movedBaseSha = "f".repeat(40);
    await Deno.writeTextFile(
      hookPath,
      JSON.stringify({
        conversationId: session,
        modelName: model,
        transcriptPath: transcript,
        cwd: worktree,
      }) + "\n",
    );
    fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = hookPath;

    const bin = join(fx.root, "saved-pr-bin");
    await Deno.mkdir(bin, { recursive: true });
    const savedPath = Deno.env.get("PATH")!;
    const writeStub = (name: string, body: string) =>
      Deno.writeTextFile(join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    const setRemote = (
      remoteLine: string,
      targets: { dev?: string | "FAIL"; main?: string | "FAIL" } = {
        dev: `${baseSha}\trefs/heads/dev`,
        main: `${baseSha}\trefs/heads/main`,
      },
    ) => {
      const targetBranchAction = (val: string | "FAIL" | undefined) => {
        if (val === "FAIL") return "exit 1";
        return val ? `printf '%s\\n' '${val}'` : ":";
      };
      return writeStub(
        "git",
        `case "$1" in
 branch) echo feature ;;
 rev-parse) echo ${sha} ;;
 ls-remote)
   case "$3" in
     refs/heads/feature) ${remoteLine ? `printf '%s\\n' '${remoteLine}'` : ":"} ;;
     refs/heads/dev) ${targetBranchAction(targets.dev)} ;;
     refs/heads/main) ${targetBranchAction(targets.main)} ;;
     *) : ;;
   esac
   ;;
 --no-replace-objects) exit 0 ;;
 *) exit 2 ;;
esac`,
      );
    };

    try {
      Deno.env.set("PATH", bin + ":" + savedPath);
      for (const pathKind of ["finished", "refusal"] as const) {
        await fx.invocation(SESSION_A, "epic 2352");
        const run = await startRun(EPIC_SCOPE, options);
        const claim = await claimAssignment(run.runId, {
          repository: repo,
          number: 2438,
          skill: "work-issue",
          worker: { tool: "agy", model, effort: "high" },
        }, options);
        await recordOutcome(run.runId, claim.key, claim.handoffId, {
          reportedModel: model,
          sessionRef: session,
          observedEffort: "high",
          turnStatus: "finished",
        }, options);
        await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
          worktree,
          worktreeDigest: beforeDigest,
        }, options);

        const priorLine = JSON.stringify({
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          status: "DONE",
          step_index: 2,
          content: "Prior pause",
        }) + "\n";
        const prompt = "Continue saved PR work";
        await Deno.writeTextFile(transcript, priorLine);
        const prefixDigest = await invocationDigest(priorLine);
        if (pathKind === "finished") {
          await Deno.writeTextFile(
            transcript,
            priorLine +
              JSON.stringify({
                type: "USER_INPUT",
                source: "USER_EXPLICIT",
                status: "DONE",
                step_index: 3,
                content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
              }) + "\n" +
              JSON.stringify({
                type: "PLANNER_RESPONSE",
                source: "MODEL",
                status: "DONE",
                step_index: 4,
                content: "Done locally",
              }) + "\n",
          );
        }

        const saved = await readRun(run.runId, options);
        assert("record" in saved);
        const contId = crypto.randomUUID();
        const promptDigest = await invocationDigest(prompt);
        const savedPullRequest = {
          number: 42,
          verifiedHead: sha,
          baseBranch: "dev",
          reportedBase: baseSha,
          baseTip: baseSha,
        };
        saved.record.recoveryHolds = [claim.key.toLowerCase()];
        saved.record.assignments[0].pullRequest = { ...savedPullRequest };
        saved.record.assignments[0].continuation = {
          id: contId,
          intendedAt: "2026-12-27T01:00:00.000Z",
          coordinatorGeneration: 1,
          priorTurnStatus: "finished",
          priorPrompted: false,
          askObstacle: false,
          external: {
            coordinatorSessionId: SESSION_A,
            sessionId: session,
            transcriptPath: transcript,
            priorTurn: "2",
            prefixLength: priorLine.length,
            prefixDigest,
            promptDigest,
            worktreeDigest: beforeDigest,
          },
          launch: pathKind === "finished"
            ? {
              tool: "agy",
              state: "delivering",
              worktree,
              worktreeDigest: beforeDigest,
              promptDigest,
              updatedAt: "2026-12-27T01:00:01.000Z",
            }
            : {
              tool: "agy",
              state: "refused",
              refusalCode: "wrapper-refused",
              refusalReason: "Refused before provider",
              worktree,
              worktreeDigest: beforeDigest,
              promptDigest,
              updatedAt: "2026-12-27T01:00:01.000Z",
            },
          outcome: {
            status: "uncertain",
            recordedAt: "2026-12-27T01:00:02.000Z",
            reason: "Interrupted",
            attempted: true,
            observedEffort: "unknown",
            observedUltracode: "unknown",
          },
        };
        await saveRecord(saved.record, options);

        const recoveryOpts = {
          director: options,
          verifyWorktree: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve(pathKind === "finished" ? afterDigest : beforeDigest),
          isIdle: () => Promise.resolve(true),
          verifySession: () => Promise.resolve(true),
          realPath: (p: string) => Promise.resolve(p),
        };
        let providerCalls = 0;
        const indeterminateOpts = pathKind === "refusal"
          ? {
            ...recoveryOpts,
            retryPrompt: "Retry after refusal",
            checkPlan: () => Promise.resolve(true),
            agyDelivery: {
              launch: () => {
                providerCalls++;
                return Promise.reject(new Error("Unexpected provider call"));
              },
            },
          }
          : recoveryOpts;
        const assertIndeterminateHeld = async () => {
          const res = await recoverIssueContinuation(
            run.runId,
            claim.key,
            contId,
            indeterminateOpts,
          );
          assertEquals(res.kind, "indeterminate");
          const held = await readRun(run.runId, options);
          assert("record" in held);
          assertEquals(held.record.recoveryHolds, [claim.key.toLowerCase()]);
          const cont = held.record.assignments[0].continuation;
          assertEquals(cont?.id, contId);
          assertEquals(cont?.outcome?.status, "uncertain");
          assertEquals(cont?.recovery?.decision, "indeterminate");
          assertEquals(cont?.recovery?.successorContinuationId, undefined);
          assertEquals(providerCalls, 0);
        };
        const validPr = {
          number: 42,
          state: "OPEN",
          headRefOid: sha,
          headRefName: "feature",
          baseRefName: "dev",
          baseRefOid: baseSha,
        };

        await setRemote(`${sha}\trefs/heads/feature`);
        await writeStub("gh", `printf '%s\\n' '${JSON.stringify([validPr])}'`);
        const initial = await readRun(run.runId, options);
        assert("record" in initial);
        const original = structuredClone(initial.record.assignments[0].continuation!);
        for (
          const conflict of [
            "prompt",
            "worker",
            "coordinator",
            "generation",
            "checkout",
            "launch digest",
            "receipt digest",
            "released reservation",
            "released share",
          ] as const
        ) {
          const savedConflict = await readRun(run.runId, options);
          assert("record" in savedConflict);
          const cont = structuredClone(original);
          switch (conflict) {
            case "prompt":
              cont.launch!.promptDigest = await invocationDigest("A different instruction");
              break;
            case "worker":
              cont.external!.sessionId = "another-conversation";
              break;
            case "coordinator":
              cont.external!.coordinatorSessionId = SESSION_B;
              break;
            case "generation":
              cont.coordinatorGeneration = 2;
              break;
            case "checkout":
              cont.launch!.worktree = join(fx.root, "different-checkout");
              break;
            case "launch digest":
              cont.launch!.worktreeDigest = afterDigest;
              break;
            case "receipt digest":
              cont.external!.worktreeDigest = afterDigest;
              break;
            case "released reservation":
              cont.allowanceReservation = {
                allowances: ["agy-gemini"],
                reservedAt: "2026-12-27T01:00:00.000Z",
                releasedAt: "2026-12-27T01:00:01.000Z",
              };
              break;
            case "released share":
              cont.allowanceReservation = {
                allowances: ["agy-gemini", "codex"],
                reservedAt: "2026-12-27T01:00:00.000Z",
                releases: [{
                  allowance: "agy-gemini",
                  roles: ["worker"],
                  releasedAt: "2026-12-27T01:00:01.000Z",
                  basis: "operator-accepted",
                  reason: "released",
                  evidence: "receipt",
                  authorization: "approved",
                  decidedBy: { sessionId: SESSION_A, coordinatorGeneration: 1 },
                }],
              };
              break;
          }
          savedConflict.record.assignments[0].continuation = cont;
          await saveRecord(savedConflict.record, options);
          await assertIndeterminateHeld();
        }
        const restoredEvidence = await readRun(run.runId, options);
        assert("record" in restoredEvidence);
        restoredEvidence.record.assignments[0].continuation = original;
        await saveRecord(restoredEvidence.record, options);

        // Deleted remote branch must stay indeterminate even if gh lists the saved PR.
        await setRemote("");
        await writeStub("gh", `printf '%s\\n' '${JSON.stringify([validPr])}'`);
        await assertIndeterminateHeld();

        // Live remote branch, but missing, closed, merged, wrong-head, wrong-branch, non-unique,
        // same-SHA retargeted, wrong-base-oid, or unreadable-target PRs stay indeterminate.
        await setRemote(`${sha}\trefs/heads/feature`);
        for (
          const badPrs of [
            [],
            [{ ...validPr, state: "CLOSED" }],
            [{ ...validPr, state: "MERGED" }],
            [{ ...validPr, headRefOid: otherSha }],
            [{ ...validPr, headRefName: "other" }],
            // Same-SHA retarget: live PR moved from dev to main at the exact same base commit.
            [{ ...validPr, baseRefName: "main", baseRefOid: baseSha }],
            // Reported PR base SHA moved even if target branch name still matches.
            [{ ...validPr, baseRefOid: movedBaseSha }],
            // Unreadable live target metadata.
            [{ number: 42, state: "OPEN", headRefOid: sha, headRefName: "feature" }],
            [
              validPr,
              { ...validPr, number: 43 },
            ],
          ]
        ) {
          await writeStub("gh", `printf '%s\\n' '${JSON.stringify(badPrs)}'`);
          await assertIndeterminateHeld();
        }

        // Moved live target branch tip (even while PR metadata baseRefOid still lags at baseSha)
        // and unreadable/missing live target branch tip stay indeterminate with original hold and no successor.
        await writeStub("gh", `printf '%s\\n' '${JSON.stringify([validPr])}'`);
        for (
          const badTarget of [
            { dev: `${movedBaseSha}\trefs/heads/dev` },
            { dev: "" },
            { dev: "FAIL" as const },
          ]
        ) {
          await setRemote(`${sha}\trefs/heads/feature`, badTarget);
          await assertIndeterminateHeld();
        }

        // Missing saved target evidence fails closed until reassessed.
        await setRemote(`${sha}\trefs/heads/feature`);
        const missingTarget = await readRun(run.runId, options);
        assert("record" in missingTarget);
        missingTarget.record.assignments[0].pullRequest = { number: 42, verifiedHead: sha };
        await saveRecord(missingTarget.record, options);
        await assertIndeterminateHeld();

        // Restore saved target evidence: exact unique OPEN PR with matching head, target branch,
        // target tip, and live remote branch succeeds and clears the hold.
        const restored = await readRun(run.runId, options);
        assert("record" in restored);
        restored.record.assignments[0].pullRequest = { ...savedPullRequest };
        await saveRecord(restored.record, options);
        await writeStub("gh", `printf '%s\\n' '${JSON.stringify([validPr])}'`);
        await fx.session(SESSION_B);
        await fx.invocation(SESSION_B, `resume ${run.runId}`);
        fx.env(SESSION_B).AGY_HOOK_RECORD_PATH = hookPath;
        const newOwner = fx.options(SESSION_B, {
          readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
          allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
        });
        await resumeRun(run.runId, newOwner);
        const ok = await recoverIssueContinuation(run.runId, claim.key, contId, {
          ...recoveryOpts,
          director: newOwner,
        });
        assertEquals(
          ok.kind,
          pathKind === "finished" ? "message-arrived-finished" : "refused-before-delivery",
          ok.decision.reason,
        );
        const done = await readRun(run.runId, options);
        assert("record" in done);
        assertEquals(done.record.recoveryHolds, []);
        done.record.status = "complete";
        done.record.assignments[0].status = "completed";
        await saveRecord(done.record, options);
      }
    } finally {
      Deno.env.set("PATH", savedPath);
    }
  }));
