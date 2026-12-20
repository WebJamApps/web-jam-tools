import { assert, assertEquals, assertRejects } from "@std/assert";
import { reconcileHeldAssignment, resumeAndReconcile } from "../src/director/recovery.ts";
import {
  claimAssignment,
  claimContinuation,
  claimPullRequestAction,
  completePrRun,
  consumePrLaunch,
  recordAssignmentProgress,
  recordOutcome,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { directorCommand } from "../scripts/director.ts";
import { readRun, runPaths } from "../src/director/store.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import { discoverFixture, discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const repo = EPIC_SCOPE.repository;
const head = "b".repeat(40), base = "a".repeat(40);
function pr(number: number): PullRequest {
  return {
    repository: repo,
    number,
    title: `PR ${number}`,
    state: "open",
    draft: false,
    owner: "author",
    headRepository: repo,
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
        Promise.resolve({ codex: [0.9], "agy-claude-gpt": [0.9], "agy-gemini": [0.9] }),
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
    await fixture.invocation(SESSION_B, "work");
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
