import { assert, assertEquals, assertRejects } from "@std/assert";
import { evidenceChanged } from "../src/director/branch_target.ts";
import { githubQueueFacts } from "../src/director/queue_github.ts";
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
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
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
          [{ __typename: "CheckRun", status: "IN_PROGRESS" }, "pending"],
          [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }, "failed"],
          [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "OTHER" }, "unknown"],
          [{ __typename: "StatusContext", state: "ERROR" }, "failed"],
        ] as const
      ) {
        await Deno.writeTextFile(
          `${root}/details`,
          JSON.stringify({ ...details, statusCheckRollup: [check] }),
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
