import { assert, assertEquals, assertRejects } from "@std/assert";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import type { RunRecord } from "../src/director/record.ts";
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
    let state: "open" | "closed" | "unreadable" = "open", baseTip = sha;
    const source = {
      inspect: (_repository: string, number: number) =>
        state === "unreadable" ? Promise.reject(new Error("offline")) : Promise.resolve({
          pullRequest: { ...pr(number), state },
          currentBaseTip: baseTip,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
        }),
    };
    /** What the finished work still holds after a refresh, next to what another run has saved. */
    const held = async (to: typeof state, hour: number, others: Partial<RunRecord> = {}) => {
      [state, at] = [to, `2026-12-24T${hour}:00:00.000Z`];
      await refreshReviewQueue(runId, source, undefined, options);
      const saved = await readRun(runId, options);
      assert("record" in saved);
      const other = { ...saved.record, runId: "other", assignments: [], reviewQueue: undefined };
      return activeAllowanceReservations([saved.record, { ...other, ...others }]).minimums.codex;
    };
    const closed: Partial<RunRecord> = {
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
    baseTip = "c".repeat(40);
    assertEquals(await held("open", 21, { reviewReceipts }), 0.2);
  }));
