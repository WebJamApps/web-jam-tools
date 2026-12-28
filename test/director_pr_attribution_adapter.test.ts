import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { evidenceChanged } from "../src/director/branch_target.ts";
import {
  comparePrReviewScope,
  githubPrAttributionSource,
  resolveAwaitingReview,
} from "../src/director/pr_attribution.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    cwd,
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
  return new TextDecoder().decode(out.stdout).trim();
}

async function gitComparePayload(repoDir: string, base: string, head: string) {
  const mergeBase = await git(repoDir, "merge-base", base, head);
  const aheadRaw = await git(repoDir, "rev-list", "--reverse", `${base}..${head}`);
  const behindRaw = await git(repoDir, "rev-list", "--reverse", `${head}..${base}`);
  const commits = aheadRaw ? aheadRaw.split("\n").map((sha) => ({ sha })) : [];
  const behind = behindRaw ? behindRaw.split("\n").length : 0;
  const status = base === head
    ? "identical"
    : commits.length > 0 && behind === 0
    ? "ahead"
    : commits.length === 0 && behind > 0
    ? "behind"
    : "diverged";
  return {
    base_commit: { sha: base },
    merge_base_commit: { sha: mergeBase },
    status,
    total_commits: commits.length,
    commits,
  };
}

function reviewBody(verdict: "✅ Approved" | "🛑 Changes Requested", reviewer: string): string {
  const mustFix = verdict === "🛑 Changes Requested"
    ? "### 🛑 Must Fix Items\n- 🛑 Keep guard intact."
    : "### Must Fix Items\n✅ None";
  return [
    "## PR Review Summary",
    `**${verdict}**`,
    "",
    mustFix,
    "",
    "### Checklist Verification",
    "- **Mergeability**: ✅ Clean.",
    "",
    "### Suggestions",
    "✅ None",
    "",
    "### Nits",
    "✅ None",
    "",
    `🤖 Reviewed by ${reviewer}`,
  ].join("\n");
}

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
    const signedReview = reviewBody("🛑 Changes Requested", "Codex — GPT-6.3 Astra");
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
      reviews: [
        {
          id: "PRR_review1",
          body: signedReview,
          submittedAt: "2026-12-28T10:00:00Z",
          state: "COMMENTED",
          commit: { oid: first },
        },
        {
          id: "PRR_pending",
          body: "Draft notes",
          submittedAt: null,
          state: "PENDING",
          commit: { oid: head },
        },
      ],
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
        base,
        baseTip: base,
        mergeBase: base,
        body: "Work",
        commits: [first, head],
        comments: [{ id: "IC_fixture", body: "Fix" }],
        reviews: [{
          id: "PRR_review1",
          body: signedReview,
          submittedAt: "2026-12-28T10:00:00Z",
          commit: first,
          state: "COMMENTED",
        }],
      });
      assertEquals(await source.label("Codex — GPT-6.1 Terra"), "Terra");
      await assertRejects(() => source.label("untrusted author"), Error, "Invalid signed author");
      await assertRejects(() => source.label("Codex — Unknown Model"), Error, "not on the roster");

      // Missing, truncated, malformed, or duplicate reviews degrade to reviewsProblem (full-review fallback)
      // without breaking current ref verification.
      const { reviews: _omitted, ...noReviews } = details;
      await Deno.writeTextFile(`${root}/details`, JSON.stringify(noReviews));
      assertEquals((await source.read(ref)).reviewsProblem, "Review history is unavailable");

      for (
        const [reviews, expectedProblem] of [
          ["bad", "Review history is malformed"],
          [
            Array.from({ length: 100 }, (_, i) => ({
              id: `PRR_${i}`,
              body: "ok",
              submittedAt: "2026-12-28T10:00:00Z",
              state: "COMMENTED",
              commit: { oid: first },
            })),
            "Review history is truncated",
          ],
          [
            [
              {
                id: "PRR_dup",
                body: signedReview,
                submittedAt: "2026-12-28T10:00:00Z",
                state: "COMMENTED",
                commit: { oid: first },
              },
              {
                id: "PRR_dup",
                body: signedReview,
                submittedAt: "2026-12-28T10:05:00Z",
                state: "COMMENTED",
                commit: { oid: first },
              },
            ],
            "Review history has duplicate review IDs",
          ],
          [
            [{
              id: "PRR_missing_commit",
              body: signedReview,
              submittedAt: "2026-12-28T10:00:00Z",
              state: "COMMENTED",
              commit: null,
            }],
            "An automated review has missing or malformed metadata",
          ],
          [
            [{
              id: "PRR_pending_time",
              body: "Draft",
              submittedAt: "2026-12-28T10:00:00Z",
              state: "PENDING",
              commit: { oid: first },
            }],
            "Review history is malformed",
          ],
        ] as const
      ) {
        await Deno.writeTextFile(`${root}/details`, JSON.stringify({ ...details, reviews }));
        assertEquals((await source.read(ref)).reviewsProblem, expectedProblem);
      }

      await Deno.writeTextFile(`${root}/details`, JSON.stringify(details));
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

Deno.test("GitHub review adapter connects to local Git object replay for rebased PRs and refuses tampered or missing history", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = "WebJamApps/web-jam-tools";
    const ref = { repo, number: 2588 };
    const repoDir = join(root, "WebJamApps", "web-jam-tools");
    await Deno.mkdir(repoDir, { recursive: true });
    await git(repoDir, "init", "-q", "-b", "dev");
    await git(repoDir, "config", "user.name", "Joshua Sherman");
    await git(repoDir, "config", "user.email", "josh@example.com");
    await git(repoDir, "remote", "add", "origin", `https://github.com/${repo}.git`);

    await Deno.writeTextFile(join(repoDir, "base.txt"), "v1\n");
    await git(repoDir, "add", "base.txt");
    await git(repoDir, "commit", "-qm", "base T1");
    const T1 = await git(repoDir, "rev-parse", "HEAD");

    // Original reviewed series: A -> B on top of T1
    await git(repoDir, "checkout", "-qb", "feature/rebased");
    await Deno.writeTextFile(join(repoDir, "a.txt"), "feature A\n");
    await git(repoDir, "add", "a.txt");
    await git(repoDir, "commit", "-qm", "commit A");

    await Deno.writeTextFile(join(repoDir, "b.sh"), "#!/bin/sh\necho B\n");
    await Deno.chmod(join(repoDir, "b.sh"), 0o644);
    await git(repoDir, "add", "b.sh");
    await git(repoDir, "commit", "-qm", "commit B");
    const B = await git(repoDir, "rev-parse", "HEAD");

    // Target dev advances T1 -> T2 (independent file)
    await git(repoDir, "checkout", "-q", "dev");
    await Deno.writeTextFile(join(repoDir, "dev.txt"), "target move\n");
    await git(repoDir, "add", "dev.txt");
    await git(repoDir, "commit", "-qm", "dev T2");
    const T2 = await git(repoDir, "rev-parse", "HEAD");

    // Exact replay A' -> B' -> C (Astra's fix) on top of T2
    await git(repoDir, "checkout", "-q", "feature/rebased");
    await git(repoDir, "rebase", "-q", "dev");
    const Bprime = await git(repoDir, "rev-parse", "HEAD");
    const Aprime = await git(repoDir, "rev-parse", "HEAD~1");

    await Deno.writeTextFile(join(repoDir, "c.txt"), "fix C\n");
    await git(repoDir, "add", "c.txt");
    await git(repoDir, "commit", "-qm", "fix C");
    const C = await git(repoDir, "rev-parse", "HEAD");

    // Verify the repository has not been mutated by reading objects later.
    const headBefore = await git(repoDir, "rev-parse", "HEAD");
    const branchBefore = await git(repoDir, "rev-parse", "--abbrev-ref", "HEAD");

    const priorReviewText = reviewBody("🛑 Changes Requested", "Codex — GPT-6.3 Astra");
    const priorReviewDigest = await invocationDigest(priorReviewText);

    const comparesDir = join(root, "compares");
    await Deno.mkdir(comparesDir, { recursive: true });
    const writeCompare = async (baseSha: string, headSha: string) => {
      await Deno.writeTextFile(
        join(comparesDir, `${baseSha}...${headSha}.json`),
        JSON.stringify(await gitComparePayload(repoDir, baseSha, headSha)),
      );
    };
    await writeCompare(T2, C);
    await writeCompare(B, C);
    await writeCompare(Bprime, C);

    await Deno.writeTextFile(
      join(root, "pr.json"),
      JSON.stringify({
        number: 2588,
        title: "Conversation identity",
        state: "open",
        draft: false,
        merged_at: null,
        user: { login: "author" },
        head: { sha: C, ref: "feature/rebased", repo: { full_name: repo } },
        base: { sha: T2, ref: "dev", repo: { full_name: repo } },
      }),
    );
    await Deno.writeTextFile(join(root, "base.json"), JSON.stringify({ sha: T2 }));
    await Deno.writeTextFile(
      join(root, "details.json"),
      JSON.stringify({
        number: 2588,
        state: "OPEN",
        headRefName: "feature/rebased",
        headRefOid: C,
        headRepository: { nameWithOwner: repo },
        baseRefName: "dev",
        baseRefOid: T2,
        body: "Initial implementation\n\n🤖 Work by agy — Gemini Neon",
        commits: [{ oid: Aprime }, { oid: Bprime }, { oid: C }],
        comments: [
          {
            id: "IC_ci",
            body:
              "## PR Review Summary\n**🛑 Changes Requested**\n\n- 🛑 CI red\n\n🤖 Reviewed by Codex — GPT-6.3 Astra",
          },
          { id: "IC_fix", body: `Fixed in ${C.slice(0, 8)}\n\n🤖 Fixed by Codex — GPT-6.3 Astra` },
        ],
        reviews: [
          {
            id: "PRR_round1",
            body: priorReviewText,
            submittedAt: "2026-12-28T09:00:00Z",
            state: "COMMENTED",
            commit: { oid: B },
          },
        ],
      }),
    );

    const bin = join(root, "bin");
    await Deno.mkdir(bin, { recursive: true });
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  'api repos/WebJamApps/web-jam-tools/pulls/2588') cat '${root}/pr.json' ;;
  'api repos/WebJamApps/web-jam-tools/commits/dev') cat '${root}/base.json' ;;
  'api repos/WebJamApps/web-jam-tools/compare/'*)
    range=\${2#repos/WebJamApps/web-jam-tools/compare/}
    if [ -f "${comparesDir}/\${range}.json" ]; then
      cat "${comparesDir}/\${range}.json"
    else
      exit 1
    fi ;;
  'pr view') cat '${root}/details.json' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );

    const oldPath = Deno.env.get("PATH");
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    try {
      // Connect via default ~/WebJamApps/<repo> lookup using simulated HOME = root.
      const source = githubPrAttributionSource({
        env: (k) => k === "HOME" ? root : Deno.env.get(k),
      });
      const facts = await source.read(ref);
      assertEquals(facts.commits, [Aprime, Bprime, C]);
      assertEquals(facts.mergeBase, T2);
      assertEquals(facts.reviews?.length, 1);

      const resolved = await resolveAwaitingReview(
        facts,
        { [Aprime]: "Neon", [Bprime]: "Neon", [C]: "Astra" },
        {
          label: source.label,
          compare: source.compare,
          gitDir: source.gitDir?.(repo),
          verifyOrigin: source.verifyOrigin,
          receipts: [{
            id: "PRR_round1",
            reviewer: "Codex — GPT-6.3 Astra",
            commit: B,
            submittedAt: "2026-12-28T09:00:00Z",
            bodyDigest: priorReviewDigest,
            baseBranch: "dev",
            baseTip: T1,
          }],
        },
      );
      assertEquals(resolved.reviewScope.scope, "incremental");
      assertEquals(resolved.reviewScope.mode, "rebased-replay");
      assertEquals(resolved.reviewScope.matchedCommit, Bprime);
      assertEquals(resolved.reviewScope.coveredCommits, [Aprime, Bprime]);
      assertEquals(resolved.reviewScope.awaitingCommits, [C]);
      assertEquals(resolved.reviewScope.unchangedSinceReview, false);
      assertEquals(resolved.reviewScope.priorReview?.id, "PRR_round1");
      assertEquals(resolved.reviewScope.priorReview?.commit, B);
      assertEquals(resolved.reviewScope.priorReview?.bodyDigest, priorReviewDigest);
      assertEquals(resolved.contributors, ["Astra"]);
      assertEquals(resolved.awaitingContributors, ["Astra"]);
      assertEquals(resolved.allContributors, ["Neon", "Astra"]);

      // Confirm read-only Git object access left repo HEAD and branch untouched.
      assertEquals(await git(repoDir, "rev-parse", "HEAD"), headBefore);
      assertEquals(await git(repoDir, "rev-parse", "--abbrev-ref", "HEAD"), branchBefore);

      // Missing prefix-to-head GitHub compare falls back to full review.
      await Deno.remove(join(comparesDir, `${Bprime}...${C}.json`));
      const missingTail = await comparePrReviewScope(facts, {
        label: source.label,
        compare: source.compare,
        gitDir: source.gitDir?.(repo),
        verifyOrigin: source.verifyOrigin,
      });
      assertEquals(missingTail.scope, "full");
      assertEquals(missingTail.fallbackCode, "prefix-compare-unavailable");
      assertEquals(missingTail.awaitingCommits, [Aprime, Bprime, C]);

      // Wrong origin on default ~/WebJamApps/<repo> lookup refuses to trust those objects.
      await writeCompare(Bprime, C);
      await git(repoDir, "remote", "set-url", "origin", "https://github.com/other/repo.git");
      const wrongOrigin = await comparePrReviewScope(facts, {
        label: source.label,
        compare: source.compare,
        gitDir: source.gitDir?.(repo),
        verifyOrigin: source.verifyOrigin,
      });
      assertEquals(wrongOrigin.scope, "full");
      assertEquals(wrongOrigin.fallbackCode, "git-objects-unavailable");
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));
