import { assert, assertEquals, assertRejects } from "@std/assert";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { completePrRun, recordApproval, startRun, updateRun } from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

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
