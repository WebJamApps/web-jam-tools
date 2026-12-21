import { assertEquals, assertRejects } from "@std/assert";
import {
  refreshPullRequests,
  type TrackedPullRequest,
} from "../src/director/pull_request_refresh.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";

const repo = "WebJamApps/example";
const tip = "a".repeat(40);
function pr(number: number): PullRequest {
  return {
    repository: repo,
    number,
    title: `PR ${number}`,
    state: "open",
    draft: false,
    owner: "author",
    headRepository: repo,
    head: "b".repeat(40),
    base: "c".repeat(40),
    baseBranch: "dev",
  };
}

Deno.test("refresh keeps stable approval, discovers arrivals and invalidates moved heads and tips", async () => {
  const previous: TrackedPullRequest[] = [1, 2, 3].map((number) => ({
    pullRequest: pr(number),
    baseTip: tip,
    approval: { head: "b".repeat(40), baseTip: tip, reviewer: "reviewer" },
  }));
  const result = await refreshPullRequests(
    {
      open: () => Promise.resolve([pr(1), { ...pr(2), head: "d".repeat(40) }, pr(3), pr(4)]),
      read: () => {
        throw new Error("unexpected read");
      },
      baseTip: (_repo, branch) => Promise.resolve(branch === "dev" ? tip : "b".repeat(40)),
    },
    repo,
    previous,
  );
  assertEquals(!!result[0].approval, true);
  assertEquals(!!result[1].approval, false);
  assertEquals(result[3].pullRequest.number, 4);
  const moved = await refreshPullRequests(
    {
      open: () => Promise.resolve([pr(1)]),
      read: () => {
        throw new Error("unexpected read");
      },
      baseTip: () => Promise.resolve("b".repeat(40)),
    },
    repo,
    [previous[0]],
  );
  assertEquals(moved[0].approval, undefined);
});

Deno.test("disappeared PRs require a direct closure read; failures do not yield a refresh", async () => {
  const previous = [{ pullRequest: pr(1), baseTip: tip }];
  const source = {
    open: () => Promise.resolve([]),
    read: () => Promise.resolve({ ...pr(1), state: "closed" as const }),
    baseTip: () => Promise.resolve(tip),
  };
  assertEquals((await refreshPullRequests(source, repo, previous))[0].pullRequest.state, "closed");
  await assertRejects(() =>
    refreshPullRequests({ ...source, read: () => Promise.resolve(pr(1)) }, repo, previous)
  );
  await assertRejects(() =>
    refreshPullRequests(
      { ...source, open: () => Promise.reject(new Error("offline")) },
      repo,
      previous,
    )
  );
});

Deno.test("one base read per branch per refresh; an unreadable branch does not block others", async () => {
  const calls: string[] = [];
  const source = {
    open: () =>
      Promise.resolve([
        ...Array.from({ length: 101 }, (_, index) => pr(index + 1)),
        { ...pr(102), baseBranch: "other" },
      ]),
    read: () => {
      throw new Error("unexpected read");
    },
    baseTip: (_repo: string, branch: string) => {
      calls.push(branch);
      return branch === "other" ? Promise.reject(new Error("unavailable")) : Promise.resolve(tip);
    },
  };
  const tracked = await refreshPullRequests(source, repo, []);
  assertEquals(calls, ["dev", "other"]);
  assertEquals(tracked[0].baseTip, tip);
  assertEquals(tracked.at(-1)?.obstacle, "base-unreadable");
  await refreshPullRequests(source, repo, tracked);
  assertEquals(calls, ["dev", "other", "dev", "other"]);
});

Deno.test("oldest-first refresh resolves missing dates and preserves creation order across arrivals", async () => {
  const dates = ["2020-01-01T00:00:00Z", "2021-01-01T00:00:00Z", "2021-01-01T00:00:00Z"];
  let list = [3, 2, 1].map((n) => ({ ...pr(n), createdAt: dates[n - 1] }));
  list[2].createdAt = "invalid";
  const reads: number[] = [];
  const source = {
    open: () => Promise.resolve(list),
    read: (_repo: string, n: number) => {
      reads.push(n);
      return Promise.resolve({ ...pr(n), createdAt: dates[n - 1] });
    },
    baseTip: () => Promise.resolve(tip),
  };
  const first = await refreshPullRequests(source, repo, [], "oldest-first");
  assertEquals(first.map((item) => item.pullRequest.number), [1, 2, 3]);
  assertEquals(reads, [1]);
  list = [3, 2, 1].map((n) => ({ ...pr(n), createdAt: dates[n - 1] }));
  const second = await refreshPullRequests(source, repo, first, "oldest-first");
  assertEquals(second.map((item) => item.pullRequest.number), [1, 2, 3]);
  const legacy = await refreshPullRequests(source, repo, []);
  assertEquals(legacy.map((item) => item.pullRequest.number), [3, 2, 1]);
  await assertRejects(
    () =>
      refreshPullRequests(
        {
          ...source,
          open: () => Promise.resolve([{ ...pr(1), createdAt: "bad" }]),
          read: () => Promise.resolve({ ...pr(1), createdAt: "2021-02-30T00:00:00Z" }),
        },
        repo,
        [],
        "oldest-first",
      ),
    Error,
    `${repo}#1`,
  );
});

Deno.test("a reopened PR keeps its original place when new PRs arrive", async () => {
  const first = { ...pr(1), createdAt: "2019-01-01T00:00:00Z" };
  const newer = { ...pr(2), createdAt: "2021-01-01T00:00:00Z" };
  const prior: TrackedPullRequest[] = [{ pullRequest: { ...first, state: "closed" } }];
  const source = {
    open: () => Promise.resolve([newer, first]),
    read: () => Promise.reject(new Error("unexpected read")),
    baseTip: () => Promise.resolve(tip),
  };
  const refreshed = await refreshPullRequests(source, repo, prior, "oldest-first");
  assertEquals(refreshed.map((item) => item.pullRequest.number), [1, 2]);
  assertEquals(refreshed[0].pullRequest.state, "open");
  assertEquals(refreshed[0].approval, undefined);
});
