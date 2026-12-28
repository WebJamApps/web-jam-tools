import { assert, assertEquals, assertRejects } from "@std/assert";
import { evidenceChanged } from "../src/director/branch_target.ts";
import { githubPrAttributionSource } from "../src/director/pr_attribution.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("PR attribution adapter verifies complete evidence and rejects changed refs", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const first = "c".repeat(40), ref = { repo, number: 7 };
    const pr = {
      number: 7,
      title: "Work",
      state: "open",
      draft: true,
      merged_at: null,
      user: { login: "author" },
      head: { sha: head, ref: "feature", repo: { full_name: repo } },
      base: { sha: base, ref: "dev", repo: { full_name: repo } },
    };
    const details = {
      number: 7,
      state: "OPEN",
      headRefName: "feature",
      headRefOid: head,
      headRepository: { nameWithOwner: repo },
      baseRefName: "dev",
      baseRefOid: base,
      body: "Work",
      commits: [{ oid: first }, { oid: head }],
      comments: [{ id: "IC_fixture", body: "Fix" }],
    };
    const compare = {
      base_commit: { sha: base },
      merge_base_commit: { sha: base },
      status: "ahead",
      total_commits: 2,
      commits: [{ sha: first }, { sha: head }],
    };
    const bin = `${root}/bin`;
    await Deno.mkdir(bin);
    await Deno.writeTextFile(`${root}/pr`, JSON.stringify(pr));
    await Deno.writeTextFile(`${root}/base`, JSON.stringify({ sha: base }));
    await Deno.writeTextFile(`${root}/details`, JSON.stringify(details));
    await Deno.writeTextFile(`${root}/compare`, JSON.stringify(compare));
    await Deno.writeTextFile(
      `${bin}/gh`,
      `#!/bin/sh
case "$1 $2" in
  'api repos/WebJamApps/web-jam-tools/pulls/7')
    if [ -f '${root}/change' ] && [ -f '${root}/seen' ]; then
      cat '${root}/changed-pr'
    else
      touch '${root}/seen'
      cat '${root}/pr'
    fi ;;
  'api repos/WebJamApps/web-jam-tools/commits/dev') cat '${root}/base' ;;
  *'/compare/'*) cat '${root}/compare' ;;
  'pr view') cat '${root}/details' ;;
  *) exit 1 ;;
esac
`,
    );
    await Deno.chmod(`${bin}/gh`, 0o700);
    const oldPath = Deno.env.get("PATH");
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    try {
      const source = githubPrAttributionSource({ requireMatchingRange: true });
      assertEquals(await source.read(ref), {
        ref,
        head,
        baseBranch: "dev",
        baseTip: base,
        body: "Work",
        commits: [first, head],
        comments: [{ id: "IC_fixture", body: "Fix" }],
      });
      assertEquals(await source.label("Codex — GPT-6.1 Terra"), "Terra");
      await assertRejects(() => source.label("untrusted author"), Error, "Invalid signed author");
      await assertRejects(() => source.label("Codex — Unknown Model"), Error, "not on the roster");
      for (
        const bad of [
          { ...details, baseRefOid: first },
          { ...details, headRefOid: first },
          { ...details, commits: [] },
          { ...details, commits: [{ oid: head }] },
          { ...details, commits: [{ oid: first }, { oid: first }] },
          { ...details, commits: [{ oid: "bad" }] },
          { ...details, comments: [{ id: "!", body: "Fix" }] },
          { ...details, comments: [details.comments[0], details.comments[0]] },
        ]
      ) {
        await Deno.writeTextFile(`${root}/details`, JSON.stringify(bad));
        await assertRejects(() => source.read(ref));
      }
      await Deno.writeTextFile(`${root}/details`, JSON.stringify(details));
      await Deno.writeTextFile(
        `${root}/changed-pr`,
        JSON.stringify({
          ...pr,
          head: { ...pr.head, sha: first },
        }),
      );
      await Deno.remove(`${root}/seen`);
      await Deno.writeTextFile(`${root}/change`, "enabled");
      await assertRejects(() => source.read(ref), Error, "refs changed");
      // The details name the branch that the first read left out, so a later rename shows.
      const { ref: _, ...nameless } = pr.head;
      await Deno.writeTextFile(`${root}/pr`, JSON.stringify({ ...pr, head: nameless }));
      await Deno.writeTextFile(
        `${root}/changed-pr`,
        JSON.stringify({ ...pr, head: { ...pr.head, ref: "renamed" } }),
      );
      await Deno.remove(`${root}/seen`);
      await assertRejects(() => source.read(ref), Error, "refs changed");
      await Deno.remove(`${root}/change`);
      await Deno.writeTextFile(
        `${root}/pr`,
        JSON.stringify({
          ...pr,
          head: { ...pr.head, repo: { full_name: "other/fork" } },
        }),
      );
      assert(!evidenceChanged(await assertRejects(() => source.read(ref), Error, "forked")));
      // Closing it, or moving it between the two reads, is a change that a new read resolves.
      await Deno.writeTextFile(`${root}/pr`, JSON.stringify({ ...pr, state: "closed" }));
      assert(evidenceChanged(await assertRejects(() => source.read(ref), Error, "closed")));
      await Deno.writeTextFile(`${root}/pr`, JSON.stringify(pr));
      for (
        const moved of [
          { headRefOid: first },
          { baseRefName: "main" },
          { state: "MERGED" },
          { baseRefOid: first },
        ]
      ) {
        await Deno.writeTextFile(`${root}/details`, JSON.stringify({ ...details, ...moved }));
        assert(evidenceChanged(await assertRejects(() => source.read(ref), Error, "changed")));
      }
      // Malformed data would be the same on every read, so it is not a change.
      for (
        const malformed of [
          { commits: [{ oid: first }] },
          { commits: [{ oid: head }, { oid: first }] },
          { commits: [{ oid: first }, { oid: first }, { oid: head }] },
          { commits: [{ oid: head }, { oid: head.toUpperCase() }] },
          { commits: [{ oid: head.toUpperCase() }, { oid: head }] },
          { headRefOid: head.toUpperCase() },
          { headRefOid: "bad" },
          { headRefName: "" },
          { state: "OTHER" },
        ]
      ) {
        await Deno.writeTextFile(`${root}/details`, JSON.stringify({ ...details, ...malformed }));
        assert(!evidenceChanged(await assertRejects(() => source.read(ref), Error)));
      }
      await Deno.writeTextFile(`${root}/details`, JSON.stringify(details));
      for (
        const commits of [
          [first, first, head],
          [head, first],
          [first],
          [head, head.toUpperCase()],
          [head.toUpperCase(), head],
        ]
      ) {
        await Deno.writeTextFile(
          `${root}/compare`,
          JSON.stringify({
            ...compare,
            total_commits: commits.length,
            commits: commits.map((sha) => ({ sha })),
          }),
        );
        const error = await assertRejects(() => source.read(ref), Error);
        // The commits compared are fixed, so no answer about them shows a move.
        assert(!evidenceChanged(error));
      }
      // The confirming read follows the same rule as the first one.
      await Deno.writeTextFile(`${root}/compare`, JSON.stringify(compare));
      const named = (ref: unknown, sha = head) => ({ ...pr, head: { ...pr.head, ref, sha } });
      await Deno.writeTextFile(`${root}/pr`, JSON.stringify(named("feature")));
      await Deno.writeTextFile(`${root}/change`, "enabled");
      for (
        const [again, changed] of [
          [named("feature..bad"), false],
          [named("feature.lock"), false],
          [named(undefined), false],
          [named("feature", head.toUpperCase()), false],
          [{ ...named("feature"), base: { ...pr.base, ref: "-bad" } }, false],
          [named("renamed"), true],
          [named("feature..bad", first), true],
          [{ ...named("feature"), base: { ...pr.base, ref: "main" } }, true],
          [{ ...named("feature"), title: "Retitled" }, true],
          // The confirming answer may be too malformed to use and still prove a change.
          [{ ...named("renamed"), title: null }, true],
          [{ ...named("feature", first), user: null }, true],
          [{ ...named("feature"), base: { ...pr.base, sha: first }, draft: "yes" }, true],
          [{ ...named("feature"), title: null }, false],
          [{ ...named("feature"), base: null }, false],
        ] as const
      ) {
        await Deno.writeTextFile(`${root}/changed-pr`, JSON.stringify(again));
        await Deno.remove(`${root}/seen`).catch(() => {});
        const error = await assertRejects(() => source.read(ref), Error);
        assertEquals(evidenceChanged(error), changed, JSON.stringify(again));
      }
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));
