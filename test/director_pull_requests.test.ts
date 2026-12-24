import { assertEquals, assertRejects } from "@std/assert";
import { githubPullRequests } from "../src/director/pull_requests.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import type { CommandRunner } from "../src/shared/repos.ts";
import { refreshPullRequests } from "../src/director/pull_request_refresh.ts";

function row(number: number) {
  return {
    number,
    title: `PR ${number}`,
    state: "open",
    draft: number === 1,
    merged_at: null,
    user: { login: "worker" },
    head: { repo: { full_name: "fork/project" }, sha: "a".repeat(40) },
    base: { repo: { full_name: "WebJamApps/project" }, ref: "dev", sha: "b".repeat(40) },
  };
}

Deno.test("oldest-first sorting uses all GitHub pages and retries missing creation dates", async () => {
  const source = githubPullRequests((args) => {
    const payload = args[1].includes("?state=open")
      ? [[{ ...row(3), created_at: "2021-01-01T00:00:00Z" }], [
        { ...row(2), created_at: "2021-01-01T00:00:00Z" },
        row(1),
      ]]
      : args[1].includes("/pulls/1")
      ? { ...row(1), created_at: "2020-01-01T00:00:00Z" }
      : { sha: "b".repeat(40) };
    return Promise.resolve({ code: 0, stdout: JSON.stringify(payload), stderr: "" });
  });
  const tracked = await refreshPullRequests(source, "WebJamApps/project", [], "oldest-first");
  assertEquals(tracked.map((item) => item.pullRequest.number), [1, 2, 3]);
});

Deno.test("repository PR reads include all pages and distinguish closed from merged", async () => {
  const calls: string[][] = [];
  const runner: CommandRunner = (args) => {
    calls.push(args);
    return Promise.resolve({
      code: 0,
      stdout: JSON.stringify(
        args[1].includes("?") ? [[row(1)], [row(2)]] : {
          ...row(1),
          state: "closed",
          merged_at: null,
        },
      ),
      stderr: "",
    });
  };
  const source = githubPullRequests(runner);
  const open = await source.open("WebJamApps/project");
  assertEquals(open.map((pr) => [pr.number, pr.draft]), [[1, true], [2, false]]);
  assertEquals((await source.read("WebJamApps/project", 1)).state, "closed");
  assertEquals(calls[0].includes("--paginate"), true);
});

Deno.test("repository PR reads fail closed on incomplete or inconsistent evidence", async () => {
  for (
    const payload of [
      [],
      [[row(1), row(1)]],
      [[{ ...row(1), merged_at: undefined }]],
      [[{ ...row(1), state: "closed", merged_at: "" }]],
    ]
  ) {
    const source = githubPullRequests(() =>
      Promise.resolve({
        code: 0,
        stdout: JSON.stringify(payload),
        stderr: "",
      })
    );
    await assertRejects(() => source.open("WebJamApps/project"));
  }
  const failed = githubPullRequests(() => Promise.resolve({ code: 1, stdout: "", stderr: "" }));
  await assertRejects(() => failed.open("WebJamApps/project"));
  const badMerge = githubPullRequests(() =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify({ ...row(1), state: "closed", merged_at: "" }),
      stderr: "",
    })
  );
  await assertRejects(() => badMerge.read("WebJamApps/project", 1));
});

Deno.test("a missing source repository does not hide other PRs or a known closure", async () => {
  const restricted = { ...row(1), head: { repo: null, sha: "a".repeat(40) } };
  const source = githubPullRequests((args) =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify(
        args[1].includes("?") ? [[restricted, row(2)]] : {
          ...restricted,
          state: "closed",
          merged_at: null,
        },
      ),
      stderr: "",
    })
  );
  assertEquals((await source.open("WebJamApps/project")).map((pr) => pr.headRepository), [
    null,
    "fork/project",
  ]);
  assertEquals((await source.read("WebJamApps/project", 1)).state, "closed");
});

Deno.test("base tip is read separately and missing evidence fails closed", async () => {
  const calls: string[][] = [];
  const sha = "a".repeat(40);
  const source = githubPullRequests((args) => {
    calls.push(args);
    return Promise.resolve({ code: 0, stdout: JSON.stringify({ sha }), stderr: "" });
  });
  assertEquals(await source.baseTip("WebJamApps/project", "release/next"), sha);
  assertEquals(calls[0][1], "repos/WebJamApps/project/commits/release%2Fnext");
  const invalid = githubPullRequests(() =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify({ sha: "" }),
      stderr: "",
    })
  );
  await assertRejects(() => invalid.baseTip("WebJamApps/project", "dev"));
});

Deno.test("branch names that Git accepts pass both readers and the refresh unchanged", async () => {
  // Git trims nothing, so a branch can be named with Unicode spaces alone.
  const names = ["\u2003", "\u00a0", "feat/a\u00a0b", "@"];
  const named = (index: number) => ({
    ...row(index + 1),
    created_at: `2021-01-0${index + 1}T00:00:00Z`,
    head: { ...row(1).head, ref: names[index] },
    base: { ...row(1).base, ref: names[index] },
  });
  const tips: string[] = [];
  const source = githubPullRequests((args) => {
    if (args[1].includes("/commits/")) tips.push(args[1].split("/commits/")[1]);
    const payload = args[1].includes("?state=open")
      ? [names.map((_, index) => named(index))]
      : args[1].includes("/pulls/")
      ? named(Number(args[1].split("/pulls/")[1]) - 1)
      : { sha: "b".repeat(40) };
    return Promise.resolve({ code: 0, stdout: JSON.stringify(payload), stderr: "" });
  });
  const tracked = await refreshPullRequests(source, "WebJamApps/project", [], "oldest-first");
  assertEquals(
    tracked.map(({ pullRequest: pr }) => [pr.headBranch, pr.baseBranch]),
    names.map((name) => [name, name]),
  );
  assertEquals(tracked.map((item) => item.obstacle), names.map(() => undefined));
  assertEquals(tips, names.map(encodeURIComponent));
  for (const [index, name] of names.entries()) {
    assertEquals((await source.read("WebJamApps/project", index + 1)).headBranch, name);
  }
  const again = await refreshPullRequests(source, "WebJamApps/project", tracked, "oldest-first");
  assertEquals(again.length, names.length);
  const { items } = reviewQueue(tracked.map(({ pullRequest, baseTip }) => ({
    pullRequest,
    currentBaseTip: baseTip,
    activeAuthor: false,
    repairInProgress: false,
    repairAccess: "unknown" as const,
  })));
  // The queue gets past the names and stops only at the ancestry that this test leaves out.
  assertEquals(
    items.map((item) => item.reason),
    names.map(() => "Branch ancestry evidence is unreadable"),
  );
});
