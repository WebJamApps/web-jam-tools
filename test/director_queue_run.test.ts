import { assert, assertEquals, assertRejects } from "@std/assert";
import { BranchCheckError } from "../src/director/branch_target.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import type { RunRecord } from "../src/director/record.ts";
import type { SavedQueue } from "../src/director/review_queue.ts";
import {
  claimAssignment,
  completePrRun,
  recordApproval,
  recordAssignmentProgress,
  recordOutcome,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

const repo = "WebJamApps/web-jam-tools";
const sha = "a".repeat(40), head = "b".repeat(40);
function pr(number: number): PullRequest {
  return {
    repository: repo,
    number,
    title: `PR ${number}`,
    state: "open",
    draft: true,
    owner: "worker",
    headRepository: repo,
    head,
    base: sha,
    baseBranch: "dev",
  };
}

Deno.test("queue refresh discovers PRs, persists results and honors a recorded limit", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    let prs: PullRequest[] = [];
    const source = {
      pullRequests: {
        open: () => Promise.resolve(prs),
        read: (_repository: string, number: number) =>
          Promise.resolve({ ...pr(number), state: "closed" as const }),
        baseTip: () => Promise.resolve(sha),
      },
      inspect: (_repository: string, number: number) =>
        Promise.resolve({
          pullRequest: pr(number),
          currentBaseTip: sha,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: sha, state: "current" as const },
          version: { head, baseTip: sha, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            reviewedHead: head,
            baseTip: sha,
            reviewedBaseTip: sha,
            reviewer: "reviewer",
            independent: true,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
    };
    assertEquals((await refreshReviewQueue(run.runId, source, undefined, options)).items.length, 0);
    await assertRejects(
      () =>
        updateRun(run.runId, (record) => ({
          ...record,
          reviewQueue: { ...(record.reviewQueue as Record<string, unknown>), limit: null },
        }), options),
      Error,
      "Protected state",
    );
    prs = [pr(1)];
    assertEquals(
      (await refreshReviewQueue(run.runId, source, undefined, options)).items[0].action,
      "review",
    );
    await assertRejects(() => completePrRun(run.runId, source, options));
    await assertRejects(() => refreshReviewQueue(run.runId, source, null, options));
    await recordApproval(run.runId, {
      id: "limit",
      action: "queue-limit",
      target: "unlimited",
      scope: "run",
      sessionId: SESSION_A,
      recordedAt: "2026-12-18T09:00:00Z",
    }, options);
    await refreshReviewQueue(run.runId, source, null, options);
    prs = [];
    // The saved time is when the reads began, because a pull request can reopen while they run.
    let minute = 0;
    const began = Date.now();
    const result = await refreshReviewQueue(
      run.runId,
      {
        ...source,
        pullRequests: {
          ...source.pullRequests,
          open: () => {
            minute = 1;
            return source.pullRequests.open();
          },
        },
      },
      undefined,
      { ...options, now: () => new Date(began + minute * 60_000) },
    );
    assertEquals(result.items[0].action, "closed");
    assertEquals(result.uncertain, 0);
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    const queue = saved.record.reviewQueue as { limit: null; readAt: string; refreshedAt: string };
    assertEquals(queue.limit, null);
    assertEquals(
      [Date.parse(queue.readAt), Date.parse(queue.refreshedAt)],
      [began, began + 60_000],
    );
    await assertRejects(() =>
      completePrRun(run.runId, {
        ...source,
        pullRequests: {
          ...source.pullRequests,
          open: () => Promise.reject(new Error("offline")),
        },
      }, options)
    );
    assertEquals((await completePrRun(run.runId, source, options)).status, "complete");
  }));

Deno.test("an unauthorized nondefault saved limit cannot be reused", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    await saveRecord({ ...run, reviewQueue: { limit: null } }, options);
    const source = {
      pullRequests: {
        open: () => Promise.resolve([]),
        read: () => Promise.reject(new Error("unexpected")),
        baseTip: () => Promise.resolve(sha),
      },
      inspect: () => Promise.reject(new Error("unexpected")),
    };
    await assertRejects(
      () => refreshReviewQueue(run.runId, source, undefined, options),
      Error,
      "recorded decision",
    );
  }));

Deno.test("queue inspection bounds concurrent reads and isolates errors", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    let active = 0, peak = 0;
    const source = {
      pullRequests: {
        open: () => Promise.resolve(Array.from({ length: 101 }, (_, index) => pr(index + 1))),
        read: () => Promise.reject(new Error("unexpected read")),
        baseTip: () => Promise.resolve(sha),
      },
      inspect: async (_repository: string, number: number) => {
        active++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active--;
        if (number === 1) throw new Error("unreadable");
        return {
          pullRequest: pr(number),
          currentBaseTip: sha,
          activeAuthor: true,
          repairInProgress: false,
          repairAccess: "allowed" as const,
        };
      },
    };
    const result = await refreshReviewQueue(run.runId, source, undefined, options);
    assertEquals(peak, 4);
    assertEquals(result.uncertain, 1);
    assertEquals(result.items.filter((item) => item.action === "active").length, 100);
  }));

Deno.test("a read that disagrees with the tracked refs lets no saved review settle the work", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    let at = "2026-12-24T13:00:00.000Z";
    const options = fixture.options(SESSION_A, { now: () => new Date(at) });
    const { runId } = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const [before, moved] = ["c".repeat(40), "d".repeat(40)];
    let listed = before, seen: string | undefined = before;
    const source = {
      pullRequests: {
        open: () => Promise.resolve([pr(71)]),
        read: () => Promise.resolve(pr(71)),
        baseTip: () => Promise.resolve(listed),
      },
      inspect: (_repository: string, number: number) =>
        seen === undefined ? Promise.reject(new Error("offline")) : Promise.resolve({
          pullRequest: pr(number),
          currentBaseTip: seen,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
        }),
    };
    /** What a repair that finished at noon still holds, next to a review of the earlier refs. */
    const held = async (time: string) => {
      at = `2026-12-24T${time}:00.000Z`;
      await refreshReviewQueue(runId, source, undefined, options);
      const saved = await readRun(runId, options);
      assert("record" in saved);
      const receipt = { repository: repo, number: 71, head, baseBranch: "dev", baseTip: before };
      const repair = {
        ...saved.record,
        runId: "repair",
        pullRequests: undefined,
        reviewQueue: undefined,
        reviewReceipts: [{ ...receipt, reviewer: "Astra" }],
        assignments: [{
          key: `pr:${repo}#71`,
          targetKind: "pr",
          repository: repo,
          number: 71,
          skill: "fix-pr",
          status: "completed",
          worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
          pullRequest: { number: 71 },
          handoffs: [{
            id: "repair",
            intendedAt: "2026-12-24T11:00:00.000Z",
            allowanceReservation: {
              allowances: ["codex"],
              minimums: { codex: 0.2 },
              reservedAt: "2026-12-24T11:00:00.000Z",
              releasedAt: "2026-12-24T12:00:00.000Z",
            },
          }],
        }],
      } as unknown as RunRecord;
      const { readings } = saved.record.reviewQueue as SavedQueue;
      return [readings!.length, activeAllowanceReservations([repair, saved.record]).minimums.codex];
    };
    assertEquals(await held("13:00"), [1, 0]);
    // The list still saw the earlier target, and the inspection after it a newer one.
    seen = moved;
    assertEquals(await held("14:00"), [1, 0.2]);
    seen = listed = moved;
    assertEquals(await held("15:00"), [1, 0.2]);
    // A failed inspection keeps the last one, next to what the newer list saw.
    seen = undefined;
    assertEquals(await held("16:00"), [1, 0.2]);
    seen = listed = before;
    assertEquals(await held("17:00"), [1, 0]);
  }));

Deno.test("a failed queue read keeps the last verified state of a pull request and its refs", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    let at = "2026-12-24T11:00:00.000Z";
    const options = fixture.options(SESSION_A, {
      now: () => new Date(at),
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9] }),
      allowanceMinimums: { codex: 0.2 },
    });
    const { runId } = await startRun(EPIC_SCOPE, options);
    const { key, handoffId } = await claimAssignment(runId, {
      repository: repo,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, options);
    await recordOutcome(runId, key, handoffId, {
      reportedModel: "gpt-6.1-terra",
      sessionRef: "terra",
      observedEffort: "high",
      turnStatus: "finished",
    }, options);
    await recordAssignmentProgress(runId, key, handoffId, { pullRequest: { number: 71 } }, options);
    let state: "open" | "closed" | "unreadable" | "moving" | "retargeted" = "open";
    let baseTip = sha;
    const source = {
      inspect: (_repository: string, number: number) =>
        state === "unreadable"
          ? Promise.reject(new Error("offline"))
          : state === "moving"
          ? Promise.reject(new BranchCheckError("prRefsChanged"))
          : state === "retargeted"
          ? Promise.reject(new BranchCheckError("repairCheckoutBaseChanged"))
          : Promise.resolve({
            pullRequest: { ...pr(number), state },
            currentBaseTip: baseTip,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
          }),
    };
    /** What the finished work still holds after a refresh, next to what another run has saved. */
    const held = async (
      to: typeof state,
      hour: number | string,
      others: Partial<RunRecord> = {},
    ) => {
      [state, at] = [to, `2026-12-24T${`${hour}`.padEnd(5, ":00")}:00.000Z`];
      await refreshReviewQueue(runId, source, undefined, options);
      const saved = await readRun(runId, options);
      assert("record" in saved);
      const other = { ...saved.record, runId: "other", assignments: [], reviewQueue: undefined };
      return activeAllowanceReservations([saved.record, { ...other, ...others }]).minimums.codex;
    };
    const closed: Partial<RunRecord> = {
      updatedAt: "2026-12-24T23:00:00.000Z",
      pullRequests: [{ pullRequest: { ...pr(71), state: "closed" } }],
      pullRequestsReadAt: "2026-12-24T13:00:00.000Z",
      pullRequestsRefreshedAt: "2026-12-24T13:00:00.000Z",
    };
    assertEquals(await held("open", 12, closed), 0);
    assertEquals(await held("open", 14, closed), 0.2);
    // The failed read does not bring the older closure back.
    assertEquals(await held("unreadable", 15, closed), 0.2);
    assertEquals(await held("closed", 16, closed), 0);
    assertEquals(await held("unreadable", 17, closed), 0);
    // Reopened, reviewed by another run, and then `dev` moves on.
    const reviewReceipts = [{
      repository: repo,
      number: 71,
      head,
      baseBranch: "dev",
      baseTip: sha,
      reviewer: "Astra",
    }];
    assertEquals(await held("open", 18), 0.2);
    assertEquals(await held("open", 19, { reviewReceipts }), 0);
    assertEquals(await held("unreadable", 20, { reviewReceipts }), 0);
    // So does the checkout of a repair, when its target moved after the list was read.
    assertEquals(await held("retargeted", "20:20", { reviewReceipts }), 0.2);
    assertEquals(await held("open", "20:40", { reviewReceipts }), 0);
    // Reads that contradict each other show that the refs moved, so the last ones no longer count.
    assertEquals(await held("moving", 21, { reviewReceipts }), 0.2);
    assertEquals(await held("unreadable", 22, { reviewReceipts }), 0.2);
    baseTip = "c".repeat(40);
    assertEquals(await held("open", 23, { reviewReceipts }), 0.2);
  }));

Deno.test("a queue saved before readings were kept never stops a refresh or proves a closure", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const { runId } = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const source = {
      pullRequests: {
        open: () => Promise.resolve([pr(71), pr(72), pr(73)]),
        read: (_repository: string, number: number) => Promise.resolve(pr(number)),
        baseTip: () => Promise.resolve(sha),
      },
      inspect: (_repository: string, number: number) =>
        number !== 72 ? Promise.reject(new Error("offline")) : Promise.resolve({
          pullRequest: pr(number),
          currentBaseTip: sha,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
        }),
    };
    await refreshReviewQueue(runId, source, undefined, options);
    const before = await readRun(runId, options);
    assert("record" in before);
    // That release saved the end of its refresh and what it found, and nothing else.
    const refreshedAt = before.record.updatedAt;
    const item = (number: number, action: string, reason: string) => ({
      repository: repo,
      number,
      url: `https://github.com/${repo}/pull/${number}`,
      action,
      reason,
    });
    const items = [
      item(71, "closed", "closed"),
      item(72, "review", "ready"),
      item(73, "blocked", ""),
    ];
    const { readings: _readings, readAt: _readAt, ...queue } = before.record
      .reviewQueue as SavedQueue;
    before.record.reviewQueue = { ...queue, items, refreshedAt };
    await saveRecord(before.record, options);
    await refreshReviewQueue(runId, source, undefined, options);
    const after = await readRun(runId, options);
    assert("record" in after);
    const { readings } = after.record.reviewQueue as SavedQueue;
    const kept = readings!.map(({ number, state, head, readAt, refreshedAt }) => [
      number,
      state,
      head,
      !!readAt,
      refreshedAt,
    ]);
    assertEquals(kept.filter(([number]) => number !== 72), [
      [71, "open", undefined, false, refreshedAt],
      [73, "open", undefined, false, refreshedAt],
    ]);
    assertEquals(kept.find(([number]) => number === 72)?.slice(0, 4), [72, "open", head, true]);
  }));
