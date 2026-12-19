import { assertEquals, assertRejects } from "@std/assert";
import { githubPullRequests } from "../src/director/pull_requests.ts";
import type { CommandRunner } from "../src/shared/repos.ts";

function row(number: number) {
  return {
    number,
    title: `PR ${number}`,
    state: "open",
    draft: number === 1,
    merged_at: null,
    user: { login: "worker" },
    head: { repo: { full_name: "fork/project" }, sha: "head" },
    base: { repo: { full_name: "WebJamApps/project" }, ref: "dev", sha: "base" },
  };
}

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
  for (const payload of [[], [[row(1), row(1)]], [[{ ...row(1), merged_at: undefined }]]]) {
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
});
