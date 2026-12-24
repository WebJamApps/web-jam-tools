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
    headBranch: `feature-${number}`,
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

Deno.test("every readable creation date must agree, or a new direct read must confirm the list", async () => {
  const old = "2020-01-01T00:00:00Z", late = "2022-01-01T00:00:00Z", bad = "2021-02-30T00:00:00Z";
  const other = { ...pr(2), createdAt: "2021-01-01T00:00:00Z" };
  /** Refresh with one listed row, the direct answers in turn, and perhaps a saved date. */
  const order = async (
    listed: Partial<PullRequest>,
    direct: Partial<PullRequest>[],
    saved?: string,
  ) => {
    let reads = 0;
    const source = {
      open: () => Promise.resolve([other, { ...pr(1), ...listed }]),
      read: () =>
        reads < direct.length
          ? Promise.resolve({ ...pr(1), ...direct[reads++] })
          : Promise.reject(new Error("unexpected read")),
      baseTip: () => Promise.resolve(tip),
    };
    const previous = saved ? [{ pullRequest: { ...pr(1), createdAt: saved }, baseTip: tip }] : [];
    const result = await refreshPullRequests(source, repo, previous, "oldest-first");
    assertEquals(reads, direct.length);
    const { pullRequest } = result.find((item) => item.pullRequest.number === 1)!;
    assertEquals(
      [pullRequest.baseBranch, pullRequest.headBranch, pullRequest.createdAt],
      ["dev", "feature-1", listed.createdAt && listed.createdAt !== bad ? listed.createdAt : old],
    );
    return result.map((item) => item.pullRequest.number);
  };
  const noTarget = { baseBranch: "dev..bad" }, noSource = { headBranch: undefined };
  for (const unnamed of [noTarget, noSource]) {
    // The direct answer gives the missing name. It must not take away the date of the list.
    for (const createdAt of [undefined, bad, old]) {
      assertEquals(await order({ ...unnamed, createdAt: old }, [{ createdAt }]), [1, 2]);
    }
    assertEquals(await order({ ...unnamed, createdAt: bad }, [{ createdAt: old }]), [1, 2]);
    // Two different dates need a third answer, which has to agree with the list.
    const both = { ...unnamed, createdAt: old };
    assertEquals(await order(both, [{ createdAt: late }, { createdAt: old }]), [1, 2]);
    for (const createdAt of [late, bad, undefined]) {
      await assertRejects(
        () => order(both, [{ createdAt: late }, { createdAt }]),
        Error,
        `${repo}#1`,
      );
    }
  }
  assertEquals(await order({ createdAt: old }, [], old), [1, 2]);
  assertEquals(await order({ createdAt: old }, [{ createdAt: old }], late), [1, 2]);
  assertEquals(await order({ createdAt: late }, [{ createdAt: late }], old), [2, 1]);
  await assertRejects(
    () => order({ createdAt: late }, [{ createdAt: old }], old),
    Error,
    `${repo}#1`,
  );
  // A run without that order keeps the date of the list as well.
  const [kept] = await refreshPullRequests(
    {
      open: () => Promise.resolve([{ ...pr(1), ...noTarget, createdAt: old }]),
      read: () => Promise.resolve(pr(1)),
      baseTip: () => Promise.resolve(tip),
    },
    repo,
    [],
  );
  assertEquals([kept.pullRequest.baseBranch, kept.pullRequest.createdAt], ["dev", old]);
  // A list without a date needs a direct read, which has to agree with the saved date.
  for (const createdAt of [undefined, bad]) {
    assertEquals(await order({ createdAt }, [{ createdAt: old }], old), [1, 2]);
    for (const answer of [late, bad, undefined]) {
      await assertRejects(
        () => order({ createdAt }, [{ createdAt: answer }], old),
        Error,
        `${repo}#1`,
      );
    }
    // The read that gave the missing branch counts, and cannot confirm its own different date.
    const both = { ...noSource, createdAt };
    assertEquals(await order(both, [{ createdAt: old }], old), [1, 2]);
    assertEquals(await order(both, [{ createdAt: late }, { createdAt: old }], old), [1, 2]);
    await assertRejects(
      () => order(both, [{ createdAt: late }, { createdAt: late }], old),
      Error,
      `${repo}#1`,
    );
  }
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
