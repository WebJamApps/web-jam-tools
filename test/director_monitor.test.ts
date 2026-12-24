import { assertEquals, assertRejects } from "@std/assert";
import { monitorWait, observeWait } from "../src/director/monitor.ts";
import { githubPullRequests } from "../src/director/pull_requests.ts";
import { newRunRecord, type RunScope } from "../src/director/record.ts";
import type { CommandRunner } from "../src/shared/repos.ts";

const repo = "WebJamApps/example";
const head = "b".repeat(40), base = "a".repeat(40);
function raw(number = 1, state = "open", merged = false) {
  return {
    number,
    state,
    merged_at: merged ? "2026-12-18T12:00:00Z" : null,
    draft: false,
    title: `Pull ${number}`,
    user: { login: "author" },
    head: { sha: head, repo: { full_name: repo } },
    base: { sha: base, ref: "dev", repo: { full_name: repo } },
  };
}
function record(scope: RunScope) {
  return newRunRecord({
    runId: "20261218T120000Z-12345678",
    scope,
    coordinator: { sessionId: "session", author: "Codex — Astra" },
    now: "2026-12-18T12:00:00.000Z",
  });
}
function runner(read: (args: string[]) => unknown): CommandRunner {
  return (args) => Promise.resolve({ code: 0, stdout: JSON.stringify(read(args)), stderr: "" });
}
function clock() {
  let time = 0, sleeps = 0;
  return {
    now: () => time,
    sleep: (ms: number) => {
      time += ms;
      sleeps++;
      return Promise.resolve();
    },
    sleeps: () => sleeps,
  };
}

Deno.test("model-free monitor performs twelve five-minute polls on an unchanged PR queue", async () => {
  let lists = 0;
  const source = githubPullRequests(runner((args) => {
    if (args[1].includes("/pulls?")) {
      lists++;
      return [[raw()]];
    }
    if (args[1].includes("/commits/")) return { sha: base };
    throw new Error("unexpected read");
  }));
  const current = record({ kind: "prs", repository: repo, goal: "PRs" });
  current.pullRequests = [{ pullRequest: (await source.open(repo))[0], baseTip: base }];
  const timer = clock();
  assertEquals(await monitorWait(current, source, timer), "timeout");
  assertEquals(timer.sleeps(), 12);
  assertEquals(lists, 14); // fixture, initial comparison, twelve polls
});

Deno.test("a run saved before creation times were kept does not wake for them", async () => {
  const source = githubPullRequests(runner((args) => {
    const live = { ...raw(), created_at: "2020-01-01T00:00:00Z" };
    if (args[1].includes("/pulls?")) return [[live]];
    if (args[1].includes("/commits/")) return { sha: base };
    throw new Error("unexpected read");
  }));
  const current = record({ kind: "prs", repository: repo, goal: "PRs" });
  const { createdAt, ...older } = (await source.open(repo))[0];
  assertEquals(createdAt, "2020-01-01T00:00:00Z");
  current.pullRequests = [{ pullRequest: older, baseTip: base }];
  assertEquals((await observeWait(current, source)).changed, false);
});

Deno.test("a repository PR queue arrival wakes the monitor and failed reads refuse", async () => {
  let polls = 0;
  const source = githubPullRequests(runner((args) => {
    if (args[1].includes("/pulls?")) return [[raw(), ...(++polls > 1 ? [raw(2)] : [])]];
    if (args[1].includes("/commits/")) return { sha: base };
    throw new Error("unexpected read");
  }));
  const current = record({ kind: "prs", repository: repo, goal: "PRs" });
  // Build the saved queue through the same GitHub parser without consuming a monitor poll.
  const saved = githubPullRequests(runner(() => raw()));
  current.pullRequests = [{ pullRequest: await saved.read(repo, 1), baseTip: base }];
  assertEquals(await monitorWait(current, source, clock()), "changed");
  await assertRejects(() =>
    monitorWait(current, { ...source, open: () => Promise.reject(new Error("offline")) }, clock())
  );
});

Deno.test("repository queue observes closure, merge and reopening, and refuses unreadable disappearance", async () => {
  const savedSource = githubPullRequests(runner(() => raw()));
  const pullRequest = await savedSource.read(repo, 1);
  const current = record({ kind: "prs", repository: repo, goal: "PRs" });
  current.pullRequests = [{ pullRequest, baseTip: base }];
  for (const merged of [false, true]) {
    const source = githubPullRequests(
      runner((args) => args[1].includes("/pulls?") ? [[]] : raw(1, "closed", merged)),
    );
    assertEquals((await observeWait(current, source)).changed, true);
  }
  const missing = {
    ...savedSource,
    open: () => Promise.resolve([]),
    read: () => Promise.reject(new Error("offline")),
  };
  await assertRejects(() => observeWait(current, missing));
  current.pullRequests = [{ pullRequest: { ...pullRequest, state: "closed" } }];
  const reopened = {
    ...savedSource,
    open: () => Promise.resolve([pullRequest]),
    baseTip: () => Promise.resolve(base),
  };
  assertEquals((await observeWait(current, reopened)).changed, true);
});

Deno.test("the final 60-minute poll sees a merge before timing out", async () => {
  const current = record({ kind: "urgent", repository: repo, goal: "Urgent" });
  current.reviewQueue = {
    items: [{ repository: repo, number: 1, action: "ready", reason: "approved" }],
  };
  let reads = 0;
  const source = githubPullRequests(
    runner((args) =>
      args[1].includes("/commits/")
        ? { sha: base }
        : raw(1, ++reads === 13 ? "closed" : "open", reads === 13)
    ),
  );
  assertEquals(await monitorWait(current, source, clock()), "changed");
  assertEquals(reads, 13);
});

for (const kind of ["epic", "urgent"] as const) {
  Deno.test(`${kind} scope watches tracked cross-repository PRs for merges`, async () => {
    let reads = 0;
    const source = githubPullRequests(
      runner((args) =>
        args[1].includes("/commits/")
          ? { sha: base }
          : raw(1, ++reads > 2 ? "closed" : "open", reads > 2)
      ),
    );
    const scope: RunScope = kind === "epic"
      ? { kind, repository: repo, epic: 5, goal: "Epic" }
      : { kind, repository: repo, goal: "Urgent" };
    const current = record(scope);
    current.assignments.push({
      key: `${repo}#3`,
      repository: repo,
      number: 3,
      skill: "work-issue",
      worker: { tool: "agy", model: "Neon" },
      status: "completed",
      handoffs: [],
      pullRequest: { number: 1 },
    });
    assertEquals(await monitorWait(current, source, clock()), "changed");
    assertEquals(reads, 3);
    await assertRejects(() =>
      observeWait(current, { ...source, read: () => Promise.reject(new Error("offline")) })
    );
  });
}

Deno.test("saved queue targets are monitored and previously recorded merges do not wake it", async () => {
  const current = record({ kind: "urgent", repository: repo, goal: "Urgent" });
  current.reviewQueue = {
    items: [
      { repository: repo, number: 1, action: "closed", reason: "merged" },
      { repository: repo, number: 2, action: "ready", reason: "approved" },
    ],
  };
  const source = githubPullRequests(runner((args) => {
    if (args[1].includes("/commits/")) return { sha: base };
    const number = Number(args[1].split("/").at(-1));
    return raw(number, number === 1 ? "closed" : "open", number === 1);
  }));
  assertEquals((await observeWait(current, source)).changed, false);
  current.reviewQueue = {
    items: [
      { repository: repo, number: 2, action: "ready", reason: "approved" },
    ],
  };
  const merged = githubPullRequests(
    runner((args) => args[1].includes("/commits/") ? { sha: base } : raw(2, "closed", true)),
  );
  assertEquals((await observeWait(current, merged)).changed, true);
});

Deno.test("time consumed by GitHub reads counts toward the one-hour deadline", async () => {
  let now = 0, reads = 0;
  const current = record({ kind: "urgent", repository: repo, goal: "Urgent" });
  current.reviewQueue = {
    items: [
      { repository: repo, number: 1, action: "ready", reason: "approved" },
    ],
  };
  const source = githubPullRequests(runner((args) => {
    if (args[1].includes("/commits/")) return { sha: base };
    now += 4 * 60_000;
    reads++;
    return raw();
  }));
  const timer = {
    now: () => now,
    sleep: (ms: number) => {
      now += ms;
      return Promise.resolve();
    },
  };
  assertEquals(await monitorWait(current, source, timer), "timeout");
  assertEquals(now, 64 * 60_000);
  assertEquals(reads, 13);
});
