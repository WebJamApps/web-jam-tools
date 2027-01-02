import { assert, assertEquals, assertRejects } from "@std/assert";
import { evidenceChanged } from "../src/director/branch_target.ts";
import { awaitingReview, githubPrAttributionSource } from "../src/director/pr_attribution.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";
import { disposableRepo, signedReview } from "./support/review_history_fixture.ts";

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
        headBranch: "feature",
        baseBranch: "dev",
        baseTip: base,
        body: "Work",
        commits: [first, head],
        comments: [{ id: "IC_fixture", body: "Fix" }],
        mergeBase: base,
        reviewsProblem: "review-history-unavailable",
      });
      assertEquals(await source.label("Codex — GPT-6.1 Terra"), "Terra");
      await assertRejects(() => source.label("untrusted author"), Error, "Invalid signed author");
      await assertRejects(() => source.label("Codex — Unknown Model"), Error, "not on the roster");
      // Recovery requires the publication and comparison ranges to agree; ordinary attribution
      // can follow the refreshed comparison even when GitHub's publication list differs.
      await Deno.writeTextFile(
        `${root}/details`,
        JSON.stringify({ ...details, commits: [{ oid: head }] }),
      );
      await assertRejects(
        () => source.read(ref),
        Error,
        "The draft and target comparison disagree on the commit range",
      );
      assertEquals((await githubPrAttributionSource().read(ref)).commits, [first, head]);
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

/** Answer the adapter's reads from files in this directory. Any other read fails. */
async function withGithub(root: string, run: () => Promise<void>) {
  const bin = `${root}/bin`, oldPath = Deno.env.get("PATH");
  await Deno.mkdir(bin);
  await Deno.writeTextFile(
    `${bin}/gh`,
    `#!/bin/sh
case "$1 $2" in
  'api graphql') cat '${root}/target-changes' ;;
  'api repos/WebJamApps/web-jam-tools/pulls/7') cat '${root}/pr' ;;
  'api repos/WebJamApps/web-jam-tools/commits/dev') cat '${root}/base' ;;
  'api repos/WebJamApps/web-jam-tools/compare/'*) cat "${root}/\${2##*/}" ;;
  'pr view') cat '${root}/details' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
  try {
    await run();
  } finally {
    if (oldPath === undefined) Deno.env.delete("PATH");
    else Deno.env.set("PATH", oldPath);
  }
}

Deno.test("the GitHub adapter finds the changes that still await review after a rebase", () =>
  withDirectorFixture(({ root }) =>
    withGithub(root, async () => {
      const repo = "WebJamApps/web-jam-tools", ref = { repo, number: 7 };
      const astra = "Codex — GPT-6.3 Astra";
      const local = await disposableRepo(`${root}/WebJamApps/web-jam-tools`);
      const T1 = await local.commit("base.txt", "base\n");
      await local.branch("before", T1);
      await local.commit("a.txt", "a\n");
      const B = await local.commit("b.txt", "b\n");
      await local.branch("moved", T1);
      const T2 = await local.commit("target.txt", "moved\n");
      await local.branch("after", T2);
      const A2 = await local.commit("a.txt", "a\n"), B2 = await local.commit("b.txt", "b\n");
      const C = await local.commit("c.txt", "fix\n");
      const save = (name: string, value: unknown) =>
        Deno.writeTextFile(`${root}/${name}`, JSON.stringify(value));
      for (const start of [T2, B, B2]) {
        await save(`${start}...${C}`, await local.compare(repo, start, C));
      }
      await save("base", { sha: T2 });
      await save("pr", {
        number: 7,
        title: "Work",
        state: "open",
        draft: false,
        merged_at: null,
        user: { login: "author" },
        head: { sha: C, ref: "feature", repo: { full_name: repo } },
        base: { sha: T2, ref: "dev", repo: { full_name: repo } },
      });
      const review = {
        id: "PRR_1",
        body: signedReview(astra),
        submittedAt: "2026-12-28T09:01:00Z",
        state: "COMMENTED",
        authorAssociation: "MEMBER",
        includesCreatedEdit: false,
        commit: { oid: B },
      };
      const setReviews = (reviews: unknown) =>
        save("details", {
          number: 7,
          state: "OPEN",
          headRefName: "feature",
          headRefOid: C,
          headRepository: { nameWithOwner: repo },
          baseRefName: "dev",
          baseRefOid: T2,
          body: "Work",
          commits: [A2, B2, C].map((oid) => ({ oid })),
          comments: [{ id: "IC_ci", body: signedReview("agy — Gemini Neon") }],
          reviews,
        });
      const setTargetChanges = (nodes: unknown) =>
        save("target-changes", {
          data: { repository: { pullRequest: { timelineItems: { nodes } } } },
        });
      const source = githubPrAttributionSource({
        env: (name) => name === "HOME" ? root : undefined,
      });
      const check = async () => {
        const result = await awaitingReview(await source.read(ref), {
          commitAuthors: new Map([[A2, "Neon"], [B2, "Neon"], [C, "Astra"]]),
          label: source.label,
          compare: source.compare!,
          targetChangedAt: source.targetChangedAt!,
          gitDir: source.gitDir!(repo),
        });
        return result.scope.fullReview?.code ?? result.awaiting.join();
      };
      await setTargetChanges([]);
      await setReviews([review]);
      assertEquals(await check(), "Astra");

      // A comment, a member's other reviews and a stranger's copy neither set nor block the range.
      const later = { submittedAt: "2026-12-28T10:00:00Z", commit: { oid: C } };
      const ignored = [
        { ...review, ...later, id: "PRR_stranger", authorAssociation: "NONE" },
        { ...review, ...later, id: "PRR_past", authorAssociation: "CONTRIBUTOR" },
        { ...review, ...later, id: "PRR_dismissed", state: "DISMISSED" },
        { ...review, id: "PRR_draft", state: "PENDING", submittedAt: null },
        { ...review, ...later, id: "PRR_human", body: "Looks good" },
        { ...review, ...later, id: "PRR_quote", body: `\`\`\`\n${review.body}\n\`\`\`` },
        {
          ...review,
          ...later,
          id: "PRR_ci",
          body: `## PR Review Summary\n\n- 🛑 CI failed\n\n🤖 Reviewed by ${astra}`,
        },
      ];
      await setReviews([...ignored, review]);
      assertEquals(await check(), "Astra");
      await setReviews(ignored);
      assertEquals(await check(), "no-prior-review");

      for (
        const [code, reviews] of [
          ["review-history-unavailable", undefined],
          ["review-history-malformed", "none"],
          ["review-history-malformed", [null]],
          ["review-history-malformed", [{ ...review, body: null }]],
          ["review-history-malformed", [{ ...review, authorAssociation: undefined }]],
          ["review-history-malformed", [{ ...review, includesCreatedEdit: undefined }]],
          // No run recorded the original text, so the edit may have changed the signer.
          ["prior-review-invalid", [{ ...review, includesCreatedEdit: true }]],
          ["prior-review-invalid", [{
            ...review,
            body: `## PR Review Summary\n### Checklist Verification\n🤖 Reviewed by ${astra}`,
          }]],
          ["review-history-incomplete", Array(100).fill(ignored[0])],
          ["prior-review-invalid", [{ ...review, commit: null }]],
          ["prior-review-invalid", [{ ...review, submittedAt: "yesterday" }]],
          ["prior-review-invalid", [{ ...review, id: "" }]],
          ["prior-review-ambiguous", [review, { ...review, commit: { oid: C } }]],
        ] as const
      ) {
        await setReviews(reviews);
        assertEquals(await check(), code, JSON.stringify(reviews)?.slice(0, 80));
      }

      await setReviews([review]);
      await setTargetChanges([{ createdAt: "2026-12-28T09:30:00Z" }]);
      assertEquals(await check(), "branch-identity-mismatch");
      const early = { createdAt: "2026-12-28T08:00:00Z" };
      await setTargetChanges([early]);
      assertEquals(await check(), "Astra");
      for (const unclear of [[{}], [null], [early, early]]) {
        await setTargetChanges(unclear);
        assertEquals(await check(), "target-history-unavailable", JSON.stringify(unclear));
      }
      await setTargetChanges(null);
      assertEquals(await check(), "target-history-unavailable");
      await setTargetChanges([]);
      await Deno.remove(`${root}/${B}...${C}`);
      assertEquals(await check(), "compare-unavailable");
      assertEquals(githubPrAttributionSource({ env: () => undefined }).gitDir!(repo), undefined);
    })
  ));
