// web-jam-tools#2400: the one check that remembers a pull request's source branch for every step.
import { assertEquals, assertRejects } from "@std/assert";
import { evidenceChanged } from "../src/director/branch_target.ts";
import { ConfirmedSource } from "../src/director/confirmed_source.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";

const repository = "WebJamApps/web-jam-tools", UNREADABLE = [undefined, null, "", "a..b", 42];

Deno.test("only a readable saved name establishes the branch, and two different ones never do", () => {
  for (const unreadable of UNREADABLE) {
    const saved = new ConfirmedSource(unreadable, "feature", undefined, "feature");
    assertEquals([saved.branch, saved.conflicts], ["feature", false]);
    assertEquals(saved.confirms("feature"), true);
    // An answer never confirms a branch that it does not name, whether one is known or not.
    for (const source of [saved, new ConfirmedSource(unreadable)]) {
      const known = source.branch;
      assertEquals([source.confirms(unreadable), source.branch], [false, known]);
    }
  }
  assertEquals(new ConfirmedSource("feature").confirms("renamed"), false);
  const conflicting = new ConfirmedSource("feature", "renamed");
  assertEquals([conflicting.branch, conflicting.conflicts], [undefined, true]);
  for (const name of ["feature", "renamed", "other"]) {
    assertEquals(conflicting.confirms(name), false);
  }
});

Deno.test("the first readable answer names an unknown branch for every later one", () => {
  const source = new ConfirmedSource(undefined);
  assertEquals(source.confirms("a..b"), false);
  assertEquals(source.confirms("feature"), true);
  assertEquals([source.confirms("renamed"), source.branch], [false, "feature"]);
});

Deno.test("reading again for a missing branch keeps what the first answer showed", async () => {
  const pr: PullRequest = {
    repository,
    number: 7,
    title: "PR",
    state: "open",
    draft: false,
    owner: "author",
    headRepository: repository,
    headBranch: "feature",
    head: "a".repeat(40),
    base: "b".repeat(40),
    baseBranch: "dev",
  };
  const read = async (...answers: Partial<PullRequest>[]) => {
    let reads = 0;
    const result = await new ConfirmedSource("feature").read(
      {
        open: () => Promise.reject(new Error("unused")),
        read: () => Promise.resolve({ ...pr, ...answers[reads++] }),
        baseTip: () => Promise.reject(new Error("unused")),
      },
      repository,
      7,
    );
    assertEquals(reads, answers.length);
    return result;
  };
  // A readable name ends the reading, also when it is another one. The caller judges it.
  assertEquals((await read({ headBranch: "renamed" })).headBranch, "renamed");
  for (const headBranch of [undefined, "a..b"]) {
    assertEquals(await read({ headBranch }, {}), pr);
    // The title and the reported base may change without moving what is worked on.
    assertEquals(await read({ headBranch, title: "Old", base: "c".repeat(40) }, {}), pr);
    assertEquals((await read({ headBranch }, { headBranch })).headBranch, headBranch);
    for (
      const moved of [
        { head: "d".repeat(40) },
        { state: "closed" as const },
        { draft: true },
        { baseBranch: "main" },
        { headRepository: "other/project" },
        { headRepository: null },
        { number: 8 },
        { repository: "WebJamApps/other" },
      ]
    ) {
      const error = await assertRejects(
        () => read({ headBranch, ...moved }, {}),
        Error,
        "changed",
        JSON.stringify(moved),
      );
      // A new read can settle it, so the pull request is not blocked for good.
      assertEquals(evidenceChanged(error), true);
    }
  }
});
