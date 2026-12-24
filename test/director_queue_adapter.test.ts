import { assert, assertEquals, assertRejects } from "@std/assert";
import { evidenceChanged, isBranchName } from "../src/director/branch_target.ts";
import { compareReadings, readDetails } from "../src/director/pr_reading.ts";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import type { RunRecord } from "../src/director/record.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("queue adapter reads bounded local commands and holds incomplete or conflicting evidence", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const pr = {
      repository: repo,
      number: 7,
      title: "Work",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      head,
      base,
      baseBranch: "dev",
    };
    const details = {
      number: 7,
      state: "OPEN",
      headRefOid: head,
      headRefName: "feature",
      headRepository: { nameWithOwner: repo },
      baseRefName: "dev",
      baseRefOid: base,
      mergeable: "MERGEABLE",
      reviews: [],
      comments: [],
      statusCheckRollup: [{
        __typename: "CheckRun",
        name: "build",
        status: "COMPLETED",
        conclusion: "SUCCESS",
      }],
    };
    const bin = `${root}/bin`;
    await Deno.mkdir(bin);
    await Deno.writeTextFile(`${root}/details`, JSON.stringify(details));
    await Deno.writeTextFile(
      `${root}/compare`,
      JSON.stringify({
        base_commit: { sha: base },
        merge_base_commit: { sha: base },
        status: "ahead",
      }),
    );
    await Deno.writeTextFile(
      `${root}/listing`,
      `worktree /tmp/unrelated\0HEAD ${"c".repeat(40)}\0branch refs/heads/dev\0\0`,
    );
    await Deno.writeTextFile(
      `${bin}/gh`,
      `#!/bin/sh
case "$1 $2" in
  'pr view') cat '${root}/details' ;;
  *'/compare/'*) cat '${root}/compare' ;;
  'api repos/WebJamApps/web-jam-tools') printf '%s' '{"permissions":{"push":true}}' ;;
  *) exit 1 ;;
esac
`,
    );
    await Deno.writeTextFile(
      `${bin}/git`,
      `#!/bin/sh
case "$1" in
  remote) printf '%s' 'https://github.com/${repo}.git' ;;
  worktree) cat '${root}/listing' ;;
  *) exit 1 ;;
esac
`,
    );
    await Deno.chmod(`${bin}/gh`, 0o700);
    await Deno.chmod(`${bin}/git`, 0o700);
    const directory = `${root}/WebJamApps/web-jam-tools`;
    await Deno.mkdir(directory, { recursive: true });
    const oldPath = Deno.env.get("PATH");
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    const record = { reviewReceipts: [] } as unknown as RunRecord;
    try {
      const inspect = () => githubQueueFacts(pr, base, record, root);
      const facts = await inspect();
      assertEquals(facts.activeAuthor, false);
      assertEquals(facts.review?.checks, "passed");
      assertEquals(facts.repairAccess, "allowed");
      // A renamed source branch is a change to read again, not unreadable evidence.
      const renamed = { ...pr, headBranch: "renamed" };
      const moved = await assertRejects(() => githubQueueFacts(renamed, base, record, root), Error);
      assert(evidenceChanged(moved));
      for (
        const [check, expected] of [
          [{ __typename: "CheckRun", name: "build", status: "IN_PROGRESS" }, "pending"],
          [
            { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "FAILURE" },
            "failed",
          ],
          [
            { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "OTHER" },
            "unknown",
          ],
          [
            { __typename: "StatusContext", context: "ci/circleci: build", state: "ERROR" },
            "failed",
          ],
          // One unreadable check leaves the outcome unknown, even beside a failure.
          [
            [{ __typename: "StatusContext", context: "ci/circleci: build", state: "ERROR" }, null],
            "unknown",
          ],
        ] as const
      ) {
        await Deno.writeTextFile(
          `${root}/details`,
          JSON.stringify({ ...details, statusCheckRollup: [check].flat() }),
        );
        assertEquals((await inspect()).review?.checks, expected);
      }
      await Deno.writeTextFile(`${root}/details`, JSON.stringify({ ...details, baseRefOid: head }));
      await assertRejects(inspect, Error, "changed");
      await Deno.writeTextFile(`${root}/details`, JSON.stringify(details));
      await Deno.writeTextFile(
        `${root}/compare`,
        JSON.stringify({
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          status: "diverged",
        }),
      );
      await assertRejects(inspect, Error, "inconsistent");
      await Deno.writeTextFile(`${root}/details`, "x".repeat(8 * 1024 * 1024 + 1));
      await assertRejects(inspect, Error, "too large");
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));

Deno.test("a branch name is valid exactly when Git accepts it", async () => {
  for (
    const [name, valid] of [
      ...["dev", "agy/2400-keep.the-oldest", "a@b", "é", "@", "a/@", "a/-b", "a.LOCK", "head"]
        .map((item) => [item, true] as const),
      ...["feat/a\u00a0b", "\u2003", "a\u0085b", "\u{1f600}"].map((item) => [item, true] as const),
      ...["", "/a", "a/", "a//b", "a..b", "a.lock", "a.lock/b", ".a", "a/.b", "a.", "a b", "HEAD"]
        .map((item) => [item, false] as const),
      ...["-bad", "-", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a@{b", "a\nb", "a\x7fb"]
        .map((item) => [item, false] as const),
    ]
  ) {
    const git = await new Deno.Command("git", {
      args: ["check-ref-format", "--branch", name],
      stdout: "null",
      stderr: "null",
    }).output();
    assertEquals([git.success, isBranchName(name)], [valid, valid], JSON.stringify(name));
  }
  assert(!isBranchName(undefined));
});

Deno.test("a second read counts as a change only when its values are readable", async () => {
  const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
  const pr = {
    repository: repo,
    number: 7,
    title: "Work",
    state: "open" as const,
    draft: false,
    owner: "author",
    headRepository: repo,
    headBranch: "feature",
    head,
    base,
    baseBranch: "dev",
  };
  const first = {
    number: 7,
    state: "OPEN",
    headRefOid: head,
    headRefName: "feature",
    headRepository: { nameWithOwner: repo },
    baseRefName: "dev",
    baseRefOid: base,
    mergeable: "MERGEABLE",
    reviews: [] as unknown,
    comments: [] as unknown,
    statusCheckRollup: [{
      __typename: "StatusContext",
      context: "ci/circleci: build",
      state: "SUCCESS",
    }] as unknown,
  };
  const inspect = (second: Partial<Record<keyof typeof first, unknown>>, name = "feature") => {
    let views = 0;
    const run: QueueRead = (command, args) => {
      const answer = command === "git"
        ? args[0] === "remote"
          ? `https://github.com/${repo}.git`
          : `worktree /tmp/unrelated\0HEAD ${"c".repeat(40)}\0branch refs/heads/dev\0\0`
        : args[0] === "pr"
        ? JSON.stringify({ ...first, headRefName: name, ...(views++ ? second : {}) })
        : args[1].includes("/compare/")
        ? JSON.stringify({
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          status: "ahead",
        })
        : JSON.stringify({ permissions: { push: true } });
      return Promise.resolve({ code: 0, stdout: answer });
    };
    const record = { reviewReceipts: [] } as unknown as RunRecord;
    return githubQueueFacts({ ...pr, headBranch: name }, base, record, "/tmp/home", run);
  };
  for (const name of ["feature", "@", "feat/a\u00a0b"]) {
    assertEquals((await inspect({}, name)).activeAuthor, false);
  }
  for (
    const [second, changed] of [
      [{ headRefName: "feature..bad" }, false],
      [{ headRefName: "feature.lock" }, false],
      [{ headRefName: "-bad" }, false],
      [{ baseRefName: "dev.lock" }, false],
      [{ headRefOid: "bad" }, false],
      [{ headRefOid: head.toUpperCase() }, false],
      [{ baseRefOid: "bad" }, false],
      [{ number: 8 }, false],
      [{ state: "OTHER" }, false],
      [{ headRepository: { nameWithOwner: "bad" } }, false],
      [{ reviews: null }, false],
      [{ comments: Array(100).fill({}) }, false],
      [{ mergeable: "OTHER" }, false],
      [{ statusCheckRollup: [{ __typename: "Other" }] }, false],
      [{
        statusCheckRollup: [{
          __typename: "StatusContext",
          context: "ci/circleci: build",
          state: "FAILURE",
        }, null],
      }, false],
      [{ reviews: [null] }, false],
      [{ reviews: [{ body: "Fine", submittedAt: "yesterday" }] }, false],
      [{ reviews: [{ body: "Fine", submittedAt: "1" }] }, false],
      [{ reviews: [{ body: "## PR Review Summary\nFine" }] }, false],
      [{ reviews: [{ body: "Fine", commit: { oid: "bad" } }] }, false],
      [{ comments: [{ body: 42 }] }, false],
      [{ headRepository: { nameWithOwner: "../.." } }, false],
      [{ headRepository: undefined }, false],
      [{ headRefName: "renamed" }, true],
      [{ headRefName: "feature..bad", headRefOid: base }, true],
      [{ baseRefName: "main" }, true],
      [{ state: "MERGED" }, true],
      [{ baseRefOid: head }, true],
      [{ headRepository: { nameWithOwner: "WebJamApps/renamed" } }, true],
      [{ headRepository: null }, true],
      [{ comments: [{ body: "New" }] }, false],
      [{ comments: [{ body: "New", createdAt: "2026-12-23T10:00:00Z" }] }, true],
      [{ mergeable: "CONFLICTING" }, true],
      [{ mergeable: "CONFLICTING", statusCheckRollup: [] }, true],
      [{ statusCheckRollup: [] }, true],
      [{ headRefName: "renamed", headRepository: undefined }, true],
      [{ headRefOid: base, headRepository: undefined }, true],
      [{ baseRefOid: head, statusCheckRollup: [null] }, true],
      [{
        statusCheckRollup: [{
          __typename: "StatusContext",
          context: "ci/circleci: build",
          state: "PENDING",
        }],
      }, true],
    ] as const
  ) {
    const error = await assertRejects(() => inspect(second), Error);
    assertEquals(evidenceChanged(error), changed, JSON.stringify(second));
  }
});

Deno.test("every readable change counts, whatever other field became unreadable", () => {
  const head = "a".repeat(40), base = "b".repeat(40), repo = "WebJamApps/web-jam-tools";
  const status = { __typename: "StatusContext", context: "ci/circleci: build", state: "SUCCESS" };
  const said = { body: "Fine", submittedAt: "2026-12-23T10:00:00Z", commit: { oid: head } };
  const first = {
    number: 7,
    state: "OPEN",
    headRefOid: head,
    headRefName: "feature",
    headRepository: { nameWithOwner: repo },
    baseRefName: "dev",
    baseRefOid: base,
    mergeable: "MERGEABLE",
    statusCheckRollup: [status],
    reviews: [said],
    comments: [{ body: "Note", createdAt: "2026-12-23T10:00:00Z" }],
  };
  // Each field with values that name something else, and values that name nothing.
  const cases: [string, unknown[], unknown[]][] = [
    ["state", ["CLOSED", "MERGED"], ["OTHER", 1]],
    ["headRefOid", ["c".repeat(40)], ["bad", "A".repeat(40)]],
    ["headRefName", ["renamed", "\u2003"], ["a..b", " "]],
    ["headRepository", [null, { nameWithOwner: "other/fork" }], [[], { nameWithOwner: "a/.." }]],
    ["baseRefName", ["main"], ["dev.lock"]],
    ["baseRefOid", ["c".repeat(40)], ["bad"]],
    ["mergeable", ["CONFLICTING", "UNKNOWN"], ["OTHER"]],
    ["statusCheckRollup", [[], [{ ...status, state: "PENDING" }]], [[status, null], [{}], "x"]],
    ["reviews", [[], [said, said]], [[said, null], [{ ...said, body: 1 }], Array(100).fill(said)]],
    [
      "comments",
      [[], [{ body: "New", createdAt: "2026-12-23T10:00:00Z" }]],
      [[{ body: 42 }], [{ body: "Note", createdAt: 1 }], [{ body: "Note" }]],
    ],
  ];
  const again = (second: Record<string, unknown>) =>
    compareReadings(readDetails(first), readDetails({ ...first, ...second }));
  const broken = cases.flatMap(([field, , bad]) => {
    const values = [...bad, undefined, ...(field === "headRepository" ? [] : [null])];
    return values.map((value) => [field, value] as const);
  });
  for (const [field, value] of broken) {
    const message = JSON.stringify({ [field]: value });
    assertEquals(again({ [field]: value }), "unreadable", message);
    // The first read may be the unreadable one.
    const reversed = compareReadings(readDetails({ ...first, [field]: value }), readDetails(first));
    assertEquals(reversed, "unreadable", message);
  }
  let combinations = 0;
  for (const [field, changes] of cases) {
    const expected = field === "baseRefOid" ? "base-changed" : "changed";
    for (const change of changes) {
      assertEquals(again({ [field]: change }), expected, field);
      for (const [other, value] of broken) {
        if (other === field) continue;
        const second = { [field]: change, [other]: value };
        assertEquals(again(second), expected, JSON.stringify(second));
        combinations++;
      }
    }
  }
  assert(combinations > 300);
  // The same values say the same thing in any key order, and another pull request says nothing.
  const reordered = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(reordered)
      : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reordered(v)]))
      : value;
  assertEquals(again(reordered(first) as Record<string, unknown>), "same");
  assertEquals(again({ number: 8, headRefName: "renamed" }), "unreadable");
});
