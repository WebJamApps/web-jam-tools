import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { discover, type DiscoverySource } from "../src/director/discovery.ts";
import { refreshDirectorDiscovery } from "../src/director/discovery_seam.ts";
import { replanRun } from "../src/director/plan_run.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { liveRecoveryPlan } from "../src/director/recovery_plan.ts";
import { resumeAndReconcile } from "../src/director/recovery.ts";
import { type OperationalBlocker, parseRunRecord } from "../src/director/record.ts";
import {
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { urgentScopeFor } from "../src/director/urgent_selection.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("relabelled started work remains in the review queue and recovery checks its current lane", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const repo = "WebJamApps/web-jam-tools", key = `${repo}#1`;
    const url =
      `https://github.com/${repo}/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra`;
    await fx.invocation(SESSION_A, url);
    const options = fx.options(SESSION_A);
    const run = await startRun(urgentScopeFor(repo, "filtered", url), options);
    const issue = {
      ref: { repo, number: 1 },
      title: "Task",
      body: "",
      state: "open" as const,
      epic: false,
      priority: "Urgent",
      labels: ["Terra"],
    };
    const promoted = { ...issue, ref: { repo, number: 2 }, priority: "Low" };
    const source: DiscoverySource = {
      issue: (ref) => Promise.resolve(ref.number === 1 ? issue : promoted),
      openIssues: () => Promise.resolve([issue, promoted]),
      openEpics: () => Promise.resolve([]),
      children: () => Promise.resolve([]),
      blockers: () => Promise.resolve([]),
    };
    const producer = (scope: Parameters<typeof discover>[1]) =>
      discover(source, scope, () => Promise.resolve(true), () => Promise.resolve(true));
    await refreshDirectorDiscovery(run.runId, producer, options);
    const request = {
      repository: repo,
      number: 1,
      skill: "work-issue" as const,
      worker: { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" },
    };
    const claim = await claimAssignment(run.runId, request, options);
    await recordOutcome(run.runId, key, claim.handoffId, {
      reportedModel: request.worker.model,
      observedEffort: "high",
      sessionRef: "worker",
    }, options);
    await recordAssignmentProgress(
      run.runId,
      key,
      claim.handoffId,
      { pullRequest: { number: 22 } },
      options,
    );
    issue.labels = ["Sonnet"];
    const evidence = {
      places: 1,
      active: [],
      manual: [],
      contributors: {},
      choices: {},
      reviewerSlots: {},
    };
    assertEquals(await replanRun(run.runId, producer, evidence, options), []);
    const sha = "a".repeat(40);
    const queueSource = {
      inspect: () =>
        Promise.resolve({
          pullRequest: {
            repository: repo,
            number: 22,
            title: "PR",
            state: "open" as const,
            draft: true,
            owner: "worker",
            headRepository: repo,
            head: sha,
            base: sha,
            baseBranch: "dev",
          },
          activeAuthor: true,
          repairInProgress: false,
          repairAccess: "allowed" as const,
        }),
    };
    const queue = await refreshReviewQueue(
      run.runId,
      queueSource,
      undefined,
      options,
    );
    assertEquals(queue.items[0].number, 22);
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals(saved.record.issues.map((item) => item.key), [key]);
    const check = liveRecoveryPlan(
      run.runId,
      producer,
      () => Promise.resolve(evidence),
      queue,
      () => Promise.resolve("available"),
      options,
      undefined,
      () => Promise.resolve({ issue, clear: true }),
    );
    assertEquals(await check(saved.record, key), true);
    // A launch that never started needs its reserved pair again; a running worker goes on.
    issue.labels = ["Terra"];
    const pair = {
      worker: "gpt-6.1-terra",
      tool: "codex" as const,
      effort: "high",
      allowance: "codex" as const,
      reviewer: "Neon",
      eligible: true,
      reviewerEligible: true,
      workerAvailable: true,
      reviewerAvailable: true,
      minutes: 10,
      uncertain: false,
    };
    const reviewed = structuredClone(saved.record);
    reviewed.assignments[0].issueReviewer = "gemini-4-neon-high";
    const allowed = (change: Partial<typeof pair>) =>
      liveRecoveryPlan(
        run.runId,
        producer,
        () =>
          Promise.resolve({
            ...evidence,
            choices: { [key.toLowerCase()]: [{ ...pair, ...change }] },
          }),
        queue,
        () => Promise.resolve("available"),
        options,
      )(reviewed, key);
    assertEquals(await allowed({ reviewerAvailable: false }), true);
    reviewed.assignments[0].status = "intended";
    assertEquals(await allowed({}), true);
    assertEquals(await check(reviewed, key), false);
    for (
      const change of [
        { reviewerAvailable: false },
        { workerAvailable: false },
        { reviewerEligible: false },
        { reviewer: "Astra" },
        { effort: "low" },
      ]
    ) assertEquals(await allowed(change), false, JSON.stringify(change));
    issue.labels = ["Neon"];
    assertEquals(await check(saved.record, key), false);
    issue.labels = [];
    assertEquals(await check(saved.record, key), false);
    for (const field of ["url", "query", "label"] as const) {
      const corrupted = structuredClone(saved.record);
      if (corrupted.scope.kind !== "urgent" || !corrupted.scope.selection) {
        throw new Error("missing selection");
      }
      corrupted.scope.selection[field] = "tampered";
      assertThrows(() => parseRunRecord(corrupted, run.runId));
    }
    issue.labels = ["Sonnet"];
    promoted.priority = "Urgent";
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`);
    const resumed = await resumeAndReconcile(run.runId, {
      discover: producer,
      plan: () => Promise.resolve(evidence),
      queue: queueSource,
      inspect: () => Promise.resolve({ worker: "running", worktree: "none" }),
    }, fx.options(SESSION_B));
    assertEquals(resumed.kind, "reconciled");
    if (resumed.kind !== "reconciled") throw new Error("not reconciled");
    assertEquals(resumed.record.scope, run.scope);
    assertEquals(resumed.record.assignments[0].pullRequest?.number, 22);
    assertEquals(resumed.record.recoveryHolds, [key.toLowerCase()]);
    assertEquals(resumed.record.readyCandidates, [`${repo.toLowerCase()}#2`]);
  }));

Deno.test("implementation restriction refuses both Claude and agy, including prerequisite work", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const repo = "WebJamApps/web-jam-tools";
    const url =
      `https://github.com/${repo}/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra`;
    const input = `${url} use only Terra`;
    await fx.invocation(SESSION_A, input);
    const options = fx.options(SESSION_A);
    const run = await startRun(urgentScopeFor(repo, "filtered", input), options);
    for (
      const worker of [
        { tool: "claude-code" as const, model: "claude-opus-5-6", effort: "high" },
        { tool: "agy" as const, model: "gemini-neon-high", effort: "high" },
      ]
    ) {
      await assertRejects(
        () =>
          claimAssignment(run.runId, {
            repository: "WebJamApps/web-jam-back",
            number: 4,
            skill: "work-issue",
            worker,
          }, options),
        Error,
        "limited implementation",
      );
    }
  }));

// Task 1 waits on tooling task 3, which only a verified tool failure links to it. Task 2 is unrelated.
for (
  const { name, started, elsewhere, checked, allowed, relabelled } of [
    {
      name: "an unrelated task recovers while the tooling issue is started",
      started: [3, 2],
      checked: 2,
      allowed: true,
    },
    { name: "the started tooling issue recovers", started: [3], checked: 3, allowed: true },
    {
      name: "an unrelated task recovers while another run owns the tooling issue",
      started: [2],
      elsewhere: [3],
      checked: 2,
      allowed: true,
    },
    { name: "the task waiting on the tool stays held", started: [1], checked: 1, allowed: false },
    {
      name: "a task outside the filtered queue stays held by its tool failure",
      started: [1],
      checked: 1,
      allowed: false,
      relabelled: true,
    },
  ]
) {
  Deno.test(`restart recovery with a verified tool failure: ${name}`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const repo = "WebJamApps/web-jam-tools", key = (number: number) => `${repo}#${number}`;
      const request = relabelled
        ? `https://github.com/${repo}/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra`
        : "urgent issues web-jam-tools";
      await fx.invocation(SESSION_A, request);
      const options = fx.options(SESSION_A, {
        allowanceMinimums: { codex: 0.1 },
        readNativeListing: () => Promise.resolve({ "/root": "running" as const }),
        readAllowanceBalances: () => Promise.resolve({ codex: [0.9] }),
      });
      const run = await startRun(urgentScopeFor(repo, "tooling", request), options);
      const items = [1, 2, 3].map((number) => ({
        ref: { repo, number },
        title: `Task ${number}`,
        body: "",
        state: "open" as const,
        epic: false,
        priority: number === 3 ? "Low" : "Urgent",
        labels: ["Terra"],
      }));
      const source: DiscoverySource = {
        issue: (ref) => Promise.resolve(items[ref.number - 1]),
        openIssues: () => Promise.resolve(items),
        openEpics: () => Promise.resolve([]),
        children: () => Promise.resolve([]),
        blockers: () => Promise.resolve([]),
      };
      const producer = (scope: Parameters<typeof discover>[1]) =>
        discover(source, scope, () => Promise.resolve(true), () => Promise.resolve(true));
      const start = async (number: number) => {
        if (!started.includes(number)) return;
        const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
        const claim = await claimAssignment(
          run.runId,
          { repository: repo, number, skill: "work-issue", worker },
          options,
        );
        await recordOutcome(run.runId, key(number), claim.handoffId, {
          reportedModel: worker.model,
          observedEffort: "high",
          sessionRef: `worker-${number}`,
        }, options);
      };
      await refreshDirectorDiscovery(run.runId, producer, options);
      await start(1);
      await start(2);

      const loaded = await readRun(run.runId, options);
      assert("record" in loaded);
      const now = "2026-12-31T05:00:00Z";
      const blocker: OperationalBlocker = {
        id: "ob-1",
        issue: key(1),
        operation: "issue",
        observation: {
          ref: "check:ob-1",
          check: "pr_worktree_progress.baseTip",
          target: key(1),
          observedAt: now,
          digest: "1".repeat(64),
        },
        toolRevision: "a".repeat(40),
        blockerIssue: key(3),
        reason: "task waits on a tooling fix",
        judgmentDigest: "2".repeat(64),
        coordinatorSessionId: SESSION_A,
        coordinatorGeneration: 1,
        lastCheckedAt: now,
        nextStep: "follow-upstream",
      };
      loaded.record.operationalBlockers = [blocker];
      await saveRecord(loaded.record, options);
      await refreshDirectorDiscovery(run.runId, producer, options);
      await start(3);
      // The task leaves the filtered queue, so only the tracked-work read still sees it.
      if (relabelled) items[0].priority = "Low";

      const queue = await refreshReviewQueue(
        run.runId,
        { inspect: () => Promise.reject(new Error("no pull request is linked")) },
        undefined,
        options,
      );
      const saved = await readRun(run.runId, options);
      assert("record" in saved);
      const check = liveRecoveryPlan(
        run.runId,
        producer,
        () =>
          Promise.resolve({
            places: 1,
            active: (elsewhere ?? []).map((number) => key(number).toLowerCase()),
            manual: [],
            contributors: {},
            choices: {},
            reviewerSlots: {},
          }),
        queue,
        () => Promise.resolve("available"),
        options,
        undefined,
        () => Promise.resolve({ issue: items[0], clear: true }),
      );
      assertEquals(await check(saved.record, key(checked)), allowed);
    }));
}
