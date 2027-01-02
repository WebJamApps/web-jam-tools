import { assertEquals } from "@std/assert";
import { mergedIntoDev } from "../src/work-issue/reassess.ts";
import type { PrerequisitePull } from "../src/work-issue/prerequisite.ts";

Deno.test("merge recovery requires the original PR and an ancestral merge commit", async () => {
  const oldHead = "a".repeat(40), dev = "b".repeat(40), merge = "c".repeat(40);
  const pull: PrerequisitePull = {
    issue: { repo: "WebJamApps/example", number: 1 },
    repository: "WebJamApps/example",
    number: 2,
    title: "Prerequisite",
    state: "open",
    draft: true,
    owner: "owner",
    body: "Closes #1",
    headRepository: "WebJamApps/example",
    headBranch: "topic/parent",
    head: oldHead,
    baseBranch: "dev",
    base: "d".repeat(40),
    reviews: [],
    checks: [],
  };
  const row = {
    number: 2,
    state: "closed",
    merged: true,
    merged_at: "2027-01-02T10:00:00Z",
    merge_commit_sha: merge,
    user: { login: "owner" },
    head: { sha: oldHead, ref: "topic/parent", repo: { full_name: pull.repository } },
    base: { ref: "dev", repo: { full_name: pull.repository } },
  };
  const read = (value: unknown) => () =>
    Promise.resolve({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  const ancestor = (repo: string, first: string, second: string) =>
    Promise.resolve(repo === pull.repository && first === merge && second === dev);
  assertEquals(await mergedIntoDev(pull, dev, read(row), ancestor), true);
  assertEquals(await mergedIntoDev(pull, dev, read({ ...row, merged: false }), ancestor), false);
  assertEquals(
    await mergedIntoDev(pull, dev, read({ ...row, merge_commit_sha: null }), ancestor),
    false,
  );
  assertEquals(
    await mergedIntoDev(pull, dev, read({ ...row, head: { ...row.head, sha: dev } }), ancestor),
    false,
  );
  assertEquals(await mergedIntoDev(pull, dev, read(row), () => Promise.resolve(false)), false);
});
