import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import { DirectorRefusal } from "../src/director/identity.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import {
  assessedPrContributors,
  assessedPrDetails,
  attestPrAttribution,
  challengePrAttribution,
  comparePrReviewScope,
  ContributorJudgmentError,
  githubPrAttributionSource,
  type PrAttributionFacts,
  type PrAttributionSource,
  resolveAwaitingReview,
  signedClaudeModel,
} from "../src/director/pr_attribution.ts";
import { refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { AGY_IDENTITIES } from "./support/agy_signing_fixture.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

async function trackPullRequest(
  runId: string,
  repository: string,
  head: string,
  base: string,
  director: Parameters<typeof refreshPullRequestRun>[2],
) {
  const pr = {
    repository,
    number: 7,
    title: "Change",
    state: "open" as const,
    draft: false,
    owner: "author",
    headRepository: repository,
    head,
    base,
    baseBranch: "dev",
  };
  await refreshPullRequestRun(runId, {
    open: () => Promise.resolve([pr]),
    read: () => Promise.resolve(pr),
    baseTip: () => Promise.resolve(base),
  }, director);
}

Deno.test("every reviewed commit needs a current signed contributor judgment", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const director = fixture.options(SESSION_A), repo = "WebJamApps/web-jam-tools";
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
    const head = "a".repeat(40), base = "b".repeat(40), first = "c".repeat(40);
    await trackPullRequest(run.runId, repo, head, base, director);
    let reads = 0;
    const thanks = { id: "IC_another", body: "Thanks" };
    let fixBody = "Repair\n\n🤖 Fixed by agy — Gemini Neon";
    const source = {
      read: () =>
        Promise.resolve({
          ref: { repo, number: 7 },
          head,
          baseTip: base,
          body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
          commits: [first, head],
          // GitHub lists the same comments in another order each time.
          comments: ++reads % 2
            ? [{ id: "IC_example", body: fixBody }, thanks]
            : [thanks, { id: "IC_example", body: fixBody }],
        }),
      label: (author: string) => Promise.resolve(author.includes("Terra") ? "Terra" : "Neon"),
    };
    const args = [run.runId, repo, "7"], options = { director, prAttributionSource: source };
    const challenge = await directorCommand(["challenge-pr-authors", ...args], options) as {
      digest: string;
    };
    const contributors = [{ commit: first, source: "body", model: "Terra" }, {
      commit: head,
      source: "comment:IC_example",
      model: "Neon",
    }];
    await assertRejects(() =>
      directorCommand(["attest-pr-authors", ...args], {
        ...options,
        assessmentInput: { digest: challenge.digest, contributors: [contributors[0]] },
      })
    );
    await assertRejects(() =>
      directorCommand(["attest-pr-authors", ...args], {
        ...options,
        assessmentInput: {
          digest: challenge.digest,
          contributors: [contributors[0], { ...contributors[1], model: "Astra" }],
        },
      })
    );
    await directorCommand(["attest-pr-authors", ...args], {
      ...options,
      assessmentInput: { digest: challenge.digest, contributors },
    });
    assertEquals(await assessedPrContributors(run.runId, { repo, number: 7 }, director, source), [
      "Terra",
      "Neon",
    ]);
    assertEquals(await assessedPrContributors(run.runId, { repo, number: 7 }, director, source), [
      "Terra",
      "Neon",
    ]);
    fixBody = "Changed evidence\n\n🤖 Fixed by agy — Gemini Neon";
    await assertRejects(
      () => assessedPrContributors(run.runId, { repo, number: 7 }, director, source),
      Error,
      "changed",
    );
  }));

Deno.test("a signature gives the version its rank depends on", () => {
  for (
    const [author, model] of [
      ["Claude Code — Claude Sonnet 5.6", "claude-sonnet-5-6"],
      ["Claude Code — Sonnet 5.6 (High)", "claude-sonnet-5-6"],
      ["Claude Code — Claude Sonnet 5.6 (high)", "claude-sonnet-5-6"],
      ["Claude Code — Claude Sonnet 5.6  (High)", "claude-sonnet-5-6"],
      ["Claude Code — Sonnet 5.6 and Claude Sonnet 5.5", undefined],
      ["Claude Code — Claude Sonnet 5.5", "claude-sonnet-5-5"],
      ["agy — Claude Sonnet 5.5", "claude-sonnet-5-5-high"],
      ["Claude Code — Opus 5.6", "claude-opus-5-6"],
      ["Claude Code — Claude Opus", undefined],
      ["agy — Claude Sonnet 5.6", undefined],
      ["Claude Code — Claude Sonnet 5.60", undefined],
      ["Claude Code — Claude Haiku 5.5", undefined],
      ["Codex — GPT-6.1 Terra", undefined],
    ] as const
  ) assertEquals(signedClaudeModel(author), model, author);
});

Deno.test("work signed by a model that left the roster keeps its own identity", async () => {
  const source = githubPrAttributionSource();
  for (
    const [author, label] of [
      ["agy — Gemini Hydrogen", "Hydrogen"],
      ["agy — Gemini Hydrogen (High)", "Hydrogen"],
      ["agy — Gemini Helium", "Helium"],
      ["Codex — GPT-6.1 Sol", "Sol"],
      ["Codex — GPT-6.2 Astra", "Astra"],
      [["Claude Code — Claude Haiku", "4.5"].join(" "), "Haiku"],
      ["Claude Code — Claude Sonnet 5.5", "Sonnet"],
      // Every current spelling, and the Claude models that agy ran as well.
      ["Claude Code — Sonnet 5.5", "Sonnet"],
      ["Claude Code — Claude Sonnet 5.6  (high)", "Sonnet"],
      ["agy — Claude Sonnet 5.5", "Sonnet"],
      ["agy — Claude Opus", "Opus"],
      ["agy — Claude Opus 5.5", "Opus"],
      ["Claude Code — Opus", "Opus"],
      ["Claude Code — Opus 5.5", "Opus"],
      ["Claude Code — Claude Opus 5.6", "Opus"],
      ["Claude Code — Haiku 5.5", "Haiku"],
      ["agy — Gemini Neon", "Neon"],
      ["Codex — GPT-6.1 Terra", "Terra"],
      ["Codex — GPT-6.2 Sol", "Sol"],
      ["Codex — GPT-6.3 Astra (High)", "Astra"],
      ["Codex — GPT-6 Luna", "Luna"],
    ]
  ) assertEquals(await source.label(author), label, author);
  await assertRejects(() => source.label("agy — Gemini Unknown"), Error, "not on the roster");
  for (
    const mixed of [
      "Claude Code — Claude Opus 5.6 (formerly Sonnet 5.5)",
      "Claude Code — Claude Opus 5.6 Sonnet 5.5",
      "Claude Code — Sonnet 5.6 and Claude Sonnet 5.5",
      "Claude Code — Claude Opus 5.6, fixes by Sonnet 5.6",
      "Codex — GPT-6.3 Astra + GPT-6.1 Terra",
      "agy — Gemini Neon (High) Gemini Carbon",
      "Claude Code — Claude Opus (High) (High)",
      // Words that only contain a model's name.
      "Claude Code — Claude OpusHaiku 5.5",
      "Claude Code — NotOpus 5.6",
      "Claude Code — Claude Opus 5.6x",
      // Only an entry without a version takes one, and it takes one only.
      "Claude Code — Sonnet 5.6 5.5",
      "Claude Code — Claude Haiku 5.5 5.5",
      "Claude Code — Claude Opus 5.6 5.5",
      "agy — Gemini HeliumPlus",
      "agy — Super Gemini Neon",
      "Codex — GPT-6.1 Terra2",
      // Models that the signing tool does not run.
      "Codex — Claude Haiku 5.5",
      "Codex — Gemini Neon",
      "Claude Code — GPT-6.1 Terra",
      "Claude Code — Gemini Helium",
      "agy — Claude Haiku 5.5",
      "agy — Claude Sonnet 5.6",
      "agy — Claude Opus 5.6",
      "agy — GPT-6.3 Astra",
    ]
  ) await assertRejects(() => source.label(mixed), Error, "must name one model", mixed);
});

Deno.test("a contributor judgment carries the signed Sonnet version and cannot contradict it", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const director = fixture.options(SESSION_A), repo = "WebJamApps/web-jam-tools";
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
    const head = "a".repeat(40), base = "b".repeat(40);
    await trackPullRequest(run.runId, repo, head, base, director);
    const args = [run.runId, repo, "7"], ref = { repo, number: 7 };
    for (
      const [author, model, ...others] of [
        ["Claude Code — Claude Sonnet 5.6", "claude-sonnet-5-6", "claude-sonnet-5-5"],
        ["Claude Code — Claude Sonnet 5.6 (high)", "claude-sonnet-5-6", "claude-sonnet-5-5"],
        ["Claude Code — Claude Sonnet 5.6  (High)", "claude-sonnet-5-6", "claude-sonnet-5-5"],
        ["agy — Claude Sonnet 5.5", "claude-sonnet-5-5-high", "claude-sonnet-5-5"],
        ["Claude Code — Claude Sonnet 5.5", "claude-sonnet-5-5", "claude-sonnet-5-5-high"],
        // No version can be read from this, so the family name is all a judgment can say.
        ["Claude Code — Claude Opus", "Opus", "claude-opus-5-5", "claude-opus-5-6"],
      ]
    ) {
      const body = `Work\n\n🤖 Work by ${author}`;
      const source = {
        read: () =>
          Promise.resolve({ ref, head, baseTip: base, body, commits: [head], comments: [] }),
        label: (signed: string) => githubPrAttributionSource().label(signed),
      };
      const options = { director, prAttributionSource: source };
      const { digest } = await directorCommand(["challenge-pr-authors", ...args], options) as {
        digest: string;
      };
      const attest = (name: string) =>
        directorCommand(["attest-pr-authors", ...args], {
          ...options,
          assessmentInput: {
            digest,
            contributors: [{ commit: head, source: "body", model: name }],
          },
        });
      for (const other of others) {
        await assertRejects(() => attest(other), Error, `must name ${model}`);
      }
      const family = author.includes("Opus") ? "Opus" : "Sonnet";
      for (const name of [family, model]) {
        await attest(name);
        const details = await assessedPrDetails(run.runId, ref, director, source);
        assertEquals([details.contributors, details.implementer], [[model], model], name);
      }
    }
  }));

const SCOPE_REPO = "WebJamApps/web-jam-tools";
const MOCK_LABELS: Readonly<Record<string, string>> = {
  "agy — Gemini Neon": "Neon",
  "Codex — GPT-6.3 Astra": "Astra",
  "Codex — GPT-6.2 Sol": "Sol",
  "Codex — GPT-6.1 Terra": "Terra",
  "Codex — GPT-6 Luna": "Luna",
  "Claude Code — Claude Opus 5.6": "Opus",
  "Claude Code — Claude Sonnet 5.6": "Sonnet",
};

function mockLabel(author: string): Promise<string> {
  const found = MOCK_LABELS[author];
  if (!found) return Promise.reject(new Error("The signed author is not on the roster"));
  return Promise.resolve(found);
}

function signedReview(
  reviewer: string,
  verdict: "✅ Approved" | "🛑 Changes Requested" = "🛑 Changes Requested",
  note = "Keep guard intact.",
): string {
  const mustFix = verdict === "🛑 Changes Requested"
    ? `### 🛑 Must Fix Items\n- 🛑 ${note}`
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

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const result = await new Deno.Command("git", {
    cwd,
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(result.stderr)}`,
    );
  }
  return new TextDecoder().decode(result.stdout).trim();
}

async function makeDisposableRepo(root: string, name = "repo") {
  const dir = join(root, name);
  await Deno.mkdir(dir, { recursive: true });
  await runGit(dir, "init", "-q", "-b", "dev");
  await runGit(dir, "config", "user.name", "Josh Sherman");
  await runGit(dir, "config", "user.email", "josh@example.com");
  const commitFile = async (
    file: string,
    content: string | Uint8Array,
    message: string,
    opts: { mode?: number; author?: string } = {},
  ) => {
    const path = join(dir, file);
    if (typeof content === "string") await Deno.writeTextFile(path, content);
    else await Deno.writeFile(path, content);
    if (opts.mode !== undefined) await Deno.chmod(path, opts.mode);
    await runGit(dir, "add", file);
    const args = ["commit", "-qm", message];
    if (opts.author) args.push("--author", opts.author);
    await runGit(dir, ...args);
    return await runGit(dir, "rev-parse", "HEAD");
  };
  const compare = async (_repo: string, base: string, head: string) => {
    const mergeBase = await runGit(dir, "merge-base", base, head);
    const aheadRaw = await runGit(dir, "rev-list", "--reverse", `${base}..${head}`);
    const behindRaw = await runGit(dir, "rev-list", "--reverse", `${head}..${base}`);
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
  };
  return { dir, commitFile, compare };
}

Deno.test("rebased replay narrows exact A->B to A'->B'->C and falls back on altered mode, binary, patch, order, drop, conflict, author, non-linear, and missing object", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = await makeDisposableRepo(root, "rebase-cases");
    const T1 = await repo.commitFile("base.txt", "line1\nline2\n", "base T1");

    // Original reviewed series A -> B on T1
    await runGit(repo.dir, "checkout", "-qb", "feature/orig");
    const A = await repo.commitFile("tool.sh", "#!/bin/sh\necho a\n", "commit A", { mode: 0o644 });
    const B = await repo.commitFile(
      "icon.bin",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      "commit B",
    );

    // Target dev advances T1 -> T2 (touching unrelated file)
    await runGit(repo.dir, "checkout", "-q", "dev");
    const T2 = await repo.commitFile("other.txt", "dev move\n", "dev T2");

    // 1. Exact replay A' -> B' -> C (plus two-fix Conversation identity A' -> B' -> C -> C2)
    await runGit(repo.dir, "checkout", "-qb", "feature/exact", T2);
    const Aprime = await repo.commitFile("tool.sh", "#!/bin/sh\necho a\n", "commit A (rebased)", {
      mode: 0o644,
    });
    const Bprime = await repo.commitFile(
      "icon.bin",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      "commit B (rebased)",
    );
    const C = await repo.commitFile("fix1.txt", "astra fix 1\n", "fix 1");
    const C2 = await repo.commitFile("fix2.txt", "astra fix 2\n", "fix 2");

    const astraReview = {
      id: "PRR_r1",
      body: signedReview("Codex — GPT-6.3 Astra"),
      submittedAt: "2026-12-28T09:00:00Z",
      commit: B,
      state: "COMMENTED",
    };
    const makeFacts = (head: string, commits: string[], baseTip = T2): PrAttributionFacts => ({
      ref: { repo: SCOPE_REPO, number: 2588 },
      head,
      headBranch: "feature/exact",
      baseBranch: "dev",
      base: baseTip,
      baseTip,
      mergeBase: baseTip,
      body: "Work\n\n🤖 Work by agy — Gemini Neon",
      commits,
      comments: [],
      reviews: [astraReview],
    });

    const exactOneFix = await resolveAwaitingReview(
      makeFacts(C, [Aprime, Bprime, C]),
      { [Aprime]: "Neon", [Bprime]: "Neon", [C]: "Astra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(exactOneFix.reviewScope.scope, "incremental");
    assertEquals(exactOneFix.reviewScope.mode, "rebased-replay");
    assertEquals(exactOneFix.reviewScope.matchedCommit, Bprime);
    assertEquals(exactOneFix.reviewScope.coveredCommits, [Aprime, Bprime]);
    assertEquals(exactOneFix.reviewScope.awaitingCommits, [C]);
    assertEquals(exactOneFix.contributors, ["Astra"]);
    assertEquals(exactOneFix.awaitingContributors, ["Astra"]);
    assertEquals(exactOneFix.allContributors, ["Neon", "Astra"]);

    // Conversation identity: two reviewed changes replay exactly; Astra adds two fixes -> Neon can review both.
    const exactTwoFixes = await resolveAwaitingReview(
      makeFacts(C2, [Aprime, Bprime, C, C2]),
      { [Aprime]: "Neon", [Bprime]: "Neon", [C]: "Astra", [C2]: "Astra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(exactTwoFixes.reviewScope.awaitingCommits, [C, C2]);
    assertEquals(exactTwoFixes.contributors, ["Astra"]);
    assertEquals(exactTwoFixes.allContributors, ["Neon", "Astra"]);

    // Only target moved (A' -> B', head === B'): unchanged prefix, no empty approval, still requires independent reviewer of Neon.
    const targetOnly = await resolveAwaitingReview(
      makeFacts(Bprime, [Aprime, Bprime]),
      { [Aprime]: "Neon", [Bprime]: "Neon" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(targetOnly.reviewScope.scope, "incremental");
    assertEquals(targetOnly.reviewScope.mode, "rebased-replay");
    assertEquals(targetOnly.reviewScope.unchangedSinceReview, true);
    assertEquals(targetOnly.reviewScope.matchedCommit, Bprime);
    assertEquals(targetOnly.reviewScope.awaitingCommits, []);
    assertEquals(targetOnly.awaitingContributors, []);
    assertEquals(targetOnly.contributors, ["Neon"]);
    assertEquals(targetOnly.allContributors, ["Neon"]);

    // 2. Alter file mode (0644 -> 0755) on A' -> full review
    await runGit(repo.dir, "checkout", "-qb", "feature/mode", T2);
    const Amode = await repo.commitFile("tool.sh", "#!/bin/sh\necho a\n", "commit A", {
      mode: 0o755,
    });
    const Bmode = await repo.commitFile(
      "icon.bin",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      "commit B",
    );
    const Cmode = await repo.commitFile("fix1.txt", "astra fix\n", "fix 1");
    const alteredMode = await resolveAwaitingReview(
      makeFacts(Cmode, [Amode, Bmode, Cmode]),
      { [Amode]: "Neon", [Bmode]: "Neon", [Cmode]: "Astra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(alteredMode.reviewScope.scope, "full");
    assertEquals(alteredMode.reviewScope.fallbackCode, "replay-tree-mismatch");
    assertEquals(alteredMode.reviewScope.awaitingCommits, [Amode, Bmode, Cmode]);
    assertEquals(alteredMode.contributors, ["Neon", "Astra"]);

    // 3. Alter binary byte on B' -> full review
    await runGit(repo.dir, "checkout", "-qb", "feature/bin", T2);
    const Abin = await repo.commitFile("tool.sh", "#!/bin/sh\necho a\n", "commit A", {
      mode: 0o644,
    });
    const Bbin = await repo.commitFile(
      "icon.bin",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]),
      "commit B",
    );
    const Cbin = await repo.commitFile("fix1.txt", "astra fix\n", "fix 1");
    const alteredBin = await comparePrReviewScope(makeFacts(Cbin, [Abin, Bbin, Cbin]), {
      label: mockLabel,
      compare: repo.compare,
      gitDir: repo.dir,
    });
    assertEquals(alteredBin.scope, "full");
    assertEquals(alteredBin.fallbackCode, "replay-tree-mismatch");

    // 4. Reorder commits (B' -> A' -> C) -> full review
    await runGit(repo.dir, "checkout", "-qb", "feature/reorder", T2);
    const Breord = await repo.commitFile(
      "icon.bin",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      "commit B",
    );
    const Areord = await repo.commitFile("tool.sh", "#!/bin/sh\necho a\n", "commit A", {
      mode: 0o644,
    });
    const Creord = await repo.commitFile("fix1.txt", "astra fix\n", "fix 1");
    const reordered = await resolveAwaitingReview(
      makeFacts(Creord, [Breord, Areord, Creord]),
      { [Breord]: "Neon", [Areord]: "Neon", [Creord]: "Astra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(reordered.reviewScope.scope, "full");
    assertEquals(reordered.reviewScope.fallbackCode, "replay-tree-mismatch");
    assertEquals(reordered.reviewScope.awaitingCommits, [Breord, Areord, Creord]);
    assertEquals(reordered.contributors, ["Neon", "Astra"]);

    // 5. Drop a commit (only A') -> full review
    const dropped = await comparePrReviewScope(makeFacts(Aprime, [Aprime]), {
      label: mockLabel,
      compare: repo.compare,
      gitDir: repo.dir,
    });
    assertEquals(dropped.scope, "full");
    assertEquals(dropped.fallbackCode, "dropped-commit");

    // 6. Author metadata changed during rebase -> full review
    await runGit(repo.dir, "checkout", "-qb", "feature/author", T2);
    const Aauth = await repo.commitFile("tool.sh", "#!/bin/sh\necho a\n", "commit A", {
      mode: 0o644,
      author: "Other Person <other@example.com>",
    });
    const Bauth = await repo.commitFile(
      "icon.bin",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      "commit B",
    );
    const alteredAuthor = await comparePrReviewScope(makeFacts(Bauth, [Aauth, Bauth]), {
      label: mockLabel,
      compare: repo.compare,
      gitDir: repo.dir,
    });
    assertEquals(alteredAuthor.scope, "full");
    assertEquals(alteredAuthor.fallbackCode, "replay-author-mismatch");

    // 7. Signed model authorship mismatch across rebase -> full review
    const modelMismatch = await comparePrReviewScope(makeFacts(C, [Aprime, Bprime, C]), {
      label: mockLabel,
      compare: repo.compare,
      gitDir: repo.dir,
      oldCommitAuthors: { [A]: "Neon", [B]: "Neon" },
      commitAuthors: { [Aprime]: "Sol", [Bprime]: "Neon", [C]: "Astra" },
    });
    assertEquals(modelMismatch.scope, "full");
    assertEquals(modelMismatch.fallbackCode, "replay-author-mismatch");

    // 8. Replay conflict (dev modified same line as A; resolved in A') -> full review
    await runGit(repo.dir, "checkout", "-qb", "dev-conflict", T1);
    const Tconflict = await repo.commitFile("tool.sh", "#!/bin/sh\necho dev\n", "dev conflict");
    await runGit(repo.dir, "checkout", "-qb", "feature/conflict", Tconflict);
    const Aconf = await repo.commitFile(
      "tool.sh",
      "#!/bin/sh\necho merged\n",
      "commit A resolved",
      {
        mode: 0o644,
      },
    );
    const Bconf = await repo.commitFile(
      "icon.bin",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      "commit B",
    );
    const conflicted = await comparePrReviewScope(
      makeFacts(Bconf, [Aconf, Bconf], Tconflict),
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(conflicted.scope, "full");
    assertEquals(conflicted.fallbackCode, "replay-conflict");

    // 9. Non-linear reviewed history (merge commit inside reviewed series) -> full review
    await runGit(repo.dir, "checkout", "-qb", "feature/side", T1);
    const Side = await repo.commitFile("side.txt", "side\n", "side");
    await runGit(repo.dir, "checkout", "-qb", "feature/merged-orig", A);
    await runGit(repo.dir, "merge", "--no-ff", "-qm", "merge side", Side);
    const Morig = await runGit(repo.dir, "rev-parse", "HEAD");
    const nonLinear = await comparePrReviewScope(
      {
        ...makeFacts(C, [Aprime, Bprime, C]),
        reviews: [{ ...astraReview, commit: Morig }],
      },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(nonLinear.scope, "full");
    assertEquals(nonLinear.fallbackCode, "non-linear-history");

    // 10. Remove a touched blob object from .git/objects -> missing-git-object -> full review
    const divergedBC = await repo.compare(SCOPE_REPO, B, C);
    const tailBprimeC = await repo.compare(SCOPE_REPO, Bprime, C);
    const cachedCompare = (_repo: string, base: string, head: string) =>
      Promise.resolve(base === B && head === C ? divergedBC : tailBprimeC);

    // Also verify altered text patch with identical commit title -> replay-tree-mismatch
    await runGit(repo.dir, "checkout", "-qb", "feature/text-edit", T2);
    const Atext = await repo.commitFile("tool.sh", "#!/bin/sh\necho altered\n", "commit A", {
      mode: 0o644,
    });
    const Btext = await repo.commitFile(
      "icon.bin",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      "commit B",
    );
    const alteredText = await comparePrReviewScope(makeFacts(Btext, [Atext, Btext]), {
      label: mockLabel,
      compare: repo.compare,
      gitDir: repo.dir,
    });
    assertEquals(alteredText.scope, "full");
    assertEquals(alteredText.fallbackCode, "replay-tree-mismatch");

    // Verify Co-authored-by trailer alteration across rebase -> replay-author-mismatch
    await runGit(repo.dir, "checkout", "-qb", "feature/trailer-orig", T1);
    const Atrail = await repo.commitFile(
      "trail.txt",
      "trail\n",
      "commit with trailer\n\nCo-authored-by: Neon <neon@example.com>",
    );
    await runGit(repo.dir, "checkout", "-qb", "feature/trailer-rebased", T2);
    const AtrailRebased = await repo.commitFile("trail.txt", "trail\n", "commit with trailer");
    const alteredTrailer = await comparePrReviewScope(
      {
        ...makeFacts(AtrailRebased, [AtrailRebased]),
        reviews: [{ ...astraReview, commit: Atrail }],
      },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(alteredTrailer.scope, "full");
    assertEquals(alteredTrailer.fallbackCode, "replay-author-mismatch");

    // Verify ambiguous criss-cross merge base -> ambiguous-merge-base
    await runGit(repo.dir, "checkout", "-qb", "cc-left", T1);
    const CcL1 = await repo.commitFile("cc_l.txt", "L1\n", "L1");
    await runGit(repo.dir, "checkout", "-qb", "cc-right", T1);
    const CcR1 = await repo.commitFile("cc_r.txt", "R1\n", "R1");
    await runGit(repo.dir, "checkout", "-q", "cc-left");
    await runGit(repo.dir, "merge", "--no-ff", "-qm", "merge R1 into L", CcR1);
    const CcL2 = await runGit(repo.dir, "rev-parse", "HEAD");
    await runGit(repo.dir, "checkout", "-q", "cc-right");
    await runGit(repo.dir, "merge", "--no-ff", "-qm", "merge L1 into R", CcL1);
    const CcR2 = await runGit(repo.dir, "rev-parse", "HEAD");
    await runGit(repo.dir, "checkout", "-qb", "cc-pr", CcL2);
    const CcPr = await repo.commitFile("cc_pr.txt", "pr\n", "pr commit");
    const crissCross = await comparePrReviewScope(
      {
        ...makeFacts(CcPr, [CcPr], CcR2),
        mergeBase: undefined,
        reviews: [{ ...astraReview, commit: CcL2 }],
      },
      {
        label: mockLabel,
        compare: () =>
          Promise.resolve({
            base_commit: { sha: CcL2 },
            merge_base_commit: { sha: CcL1 },
            status: "diverged",
          }),
        gitDir: repo.dir,
      },
    );
    assertEquals(crissCross.scope, "full");
    assertEquals(crissCross.fallbackCode, "ambiguous-merge-base");

    // Verify multi-round across rebase: Round 1 Astra at B, Astra fixes C0, rebased to A'->B'->C0',
    // Neon reviews C0', Terra adds D -> only D awaits review!
    await runGit(repo.dir, "checkout", "-qb", "feature/multi-orig", B);
    const C0 = await repo.commitFile("fix1.txt", "astra fix 1\n", "fix 1 orig");
    await runGit(repo.dir, "checkout", "-qb", "feature/multi-rebased", C);
    const Dterra = await repo.commitFile("terra.txt", "terra fix\n", "terra fix");
    const rebasedMultiRound = await resolveAwaitingReview(
      {
        ...makeFacts(Dterra, [Aprime, Bprime, C, Dterra]),
        reviews: [
          astraReview,
          {
            id: "PRR_r2",
            body: signedReview("agy — Gemini Neon", "✅ Approved"),
            submittedAt: "2026-12-28T10:00:00Z",
            commit: C,
            state: "COMMENTED",
          },
        ],
      },
      { [Aprime]: "Neon", [Bprime]: "Neon", [C]: "Astra", [Dterra]: "Terra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(rebasedMultiRound.reviewScope.scope, "incremental");
    assertEquals(rebasedMultiRound.reviewScope.mode, "ancestor");
    assertEquals(rebasedMultiRound.reviewScope.matchedCommit, C);
    assertEquals(rebasedMultiRound.reviewScope.awaitingCommits, [Dterra]);
    assertEquals(rebasedMultiRound.contributors, ["Terra"]);
    assertEquals(rebasedMultiRound.allContributors, ["Neon", "Astra", "Terra"]);
    assertEquals(typeof C0, "string");

    // Remove a touched blob object from .git/objects -> missing-git-object -> full review
    const blobOid = await runGit(repo.dir, "rev-parse", `${A}:tool.sh`);
    const blobPath = join(repo.dir, ".git", "objects", blobOid.slice(0, 2), blobOid.slice(2));
    await Deno.remove(blobPath);
    const missingBlob = await resolveAwaitingReview(
      makeFacts(C, [Aprime, Bprime, C]),
      { [Aprime]: "Neon", [Bprime]: "Neon", [C]: "Astra" },
      { label: mockLabel, compare: cachedCompare, gitDir: repo.dir },
    );
    assertEquals(missingBlob.reviewScope.scope, "full");
    assertEquals(missingBlob.reviewScope.fallbackCode, "missing-git-object");
    assertEquals(missingBlob.reviewScope.awaitingCommits, [Aprime, Bprime, C]);
    assertEquals(missingBlob.contributors, ["Neon", "Astra"]);

    // 11. Remove a commit object (B) from .git/objects while simulated GitHub still reports diverged -> missing-git-object
    const commitPath = join(repo.dir, ".git", "objects", B.slice(0, 2), B.slice(2));
    await Deno.remove(commitPath);
    const missingCommit = await comparePrReviewScope(makeFacts(C, [Aprime, Bprime, C]), {
      label: mockLabel,
      compare: cachedCompare,
      gitDir: repo.dir,
    });
    assertEquals(missingCommit.scope, "full");
    assertEquals(missingCommit.fallbackCode, "missing-git-object");
  }));

Deno.test("ancestor follow-up, merged target conflict resolution, Codex workers, multi-round reviews, and self-review guards", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = await makeDisposableRepo(root, "ancestor-cases");
    const T1 = await repo.commitFile("base.txt", "base\n", "base T1");

    // Tooling blocker: three reviewed commits + one fix
    await runGit(repo.dir, "checkout", "-qb", "feature/anc");
    const A = await repo.commitFile("f1.txt", "1\n", "A");
    const B = await repo.commitFile("f2.txt", "2\n", "B");
    const C = await repo.commitFile("f3.txt", "3\n", "C");
    const D = await repo.commitFile("f4.txt", "4\n", "D (Astra fix)");
    const E = await repo.commitFile("f5.txt", "5\n", "E (Terra fix)");

    const r1Astra = {
      id: "PRR_1",
      body: signedReview("Codex — GPT-6.3 Astra"),
      submittedAt: "2026-12-28T09:00:00Z",
      commit: C,
      state: "COMMENTED",
    };
    const r2Neon = {
      id: "PRR_2",
      body: signedReview("agy — Gemini Neon", "✅ Approved"),
      submittedAt: "2026-12-28T10:00:00Z",
      commit: D,
      state: "COMMENTED",
    };

    const baseFacts = (
      head: string,
      commits: string[],
      reviews: PrAttributionFacts["reviews"],
      baseTip = T1,
    ): PrAttributionFacts => ({
      ref: { repo: SCOPE_REPO, number: 2597 },
      head,
      headBranch: "feature/anc",
      baseBranch: "dev",
      base: baseTip,
      baseTip,
      body: "Work\n\n🤖 Work by agy — Gemini Neon",
      commits,
      comments: [],
      reviews,
    });

    // Tooling blocker (ancestor): A->B->C reviewed by Astra, then D by Astra -> Neon eligible for D
    const tooling = await resolveAwaitingReview(
      baseFacts(D, [A, B, C, D], [r1Astra]),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon", [D]: "Astra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(tooling.reviewScope.scope, "incremental");
    assertEquals(tooling.reviewScope.mode, "ancestor");
    assertEquals(tooling.reviewScope.matchedCommit, C);
    assertEquals(tooling.reviewScope.awaitingCommits, [D]);
    assertEquals(tooling.contributors, ["Astra"]);
    assertEquals(tooling.allContributors, ["Neon", "Astra"]);

    // Codex workers: both Neon and Astra contribute after the last review -> neither can review
    const codexWorkers = await resolveAwaitingReview(
      baseFacts(E, [A, B, C, D, E], [r1Astra]),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon", [D]: "Neon", [E]: "Astra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(codexWorkers.reviewScope.awaitingCommits, [D, E]);
    assertEquals(codexWorkers.contributors, ["Neon", "Astra"]);

    // Multi-round valid incremental chain: Astra covered [A,B,C], Neon covered [D], Terra adds E -> only E awaits!
    const multiRoundValid = await resolveAwaitingReview(
      baseFacts(E, [A, B, C, D, E], [r1Astra, r2Neon]),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon", [D]: "Astra", [E]: "Terra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(multiRoundValid.reviewScope.scope, "incremental");
    assertEquals(multiRoundValid.reviewScope.matchedCommit, D);
    assertEquals(multiRoundValid.reviewScope.awaitingCommits, [E]);
    assertEquals(multiRoundValid.contributors, ["Terra"]);
    assertEquals(multiRoundValid.allContributors, ["Neon", "Astra", "Terra"]);

    // Multi-round invalid: Neon contributed D after Astra's review at C, then Neon reviewed D -> NOT independent -> full review!
    const multiRoundSelf = await resolveAwaitingReview(
      baseFacts(E, [A, B, C, D, E], [r1Astra, r2Neon]),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon", [D]: "Neon", [E]: "Terra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(multiRoundSelf.reviewScope.scope, "full");
    assertEquals(multiRoundSelf.reviewScope.fallbackCode, "prior-review-not-independent");
    assertEquals(multiRoundSelf.contributors, ["Neon", "Terra"]);

    // Self-review on Round 1 (Neon reviewed its own A->B->C) -> full review!
    const round1Self = await resolveAwaitingReview(
      baseFacts(D, [A, B, C, D], [{
        id: "PRR_self",
        body: signedReview("agy — Gemini Neon"),
        submittedAt: "2026-12-28T09:00:00Z",
        commit: C,
        state: "COMMENTED",
      }]),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon", [D]: "Astra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(round1Self.reviewScope.scope, "full");
    assertEquals(round1Self.reviewScope.fallbackCode, "prior-review-not-independent");
    assertEquals(round1Self.contributors, ["Neon", "Astra"]);

    // Never let a review prove its own independence: excludeReview removes r2Neon so r1Astra is the boundary!
    const checkingR2 = await resolveAwaitingReview(
      baseFacts(D, [A, B, C, D], [r1Astra, r2Neon]),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon", [D]: "Astra" },
      {
        label: mockLabel,
        compare: repo.compare,
        gitDir: repo.dir,
        excludeReview: { id: "PRR_2" },
      },
    );
    assertEquals(checkingR2.reviewScope.scope, "incremental");
    assertEquals(checkingR2.reviewScope.priorReview?.id, "PRR_1");
    assertEquals(checkingR2.reviewScope.awaitingCommits, [D]);
    assertEquals(checkingR2.contributors, ["Astra"]);

    // Excluding the sole review leaves no preceding review -> full review!
    const checkingR1 = await resolveAwaitingReview(
      baseFacts(C, [A, B, C], [r1Astra]),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon" },
      {
        label: mockLabel,
        compare: repo.compare,
        gitDir: repo.dir,
        excludeReview: { id: "PRR_1" },
      },
    );
    assertEquals(checkingR1.reviewScope.scope, "full");
    assertEquals(checkingR1.reviewScope.fallbackCode, "no-prior-review");
    assertEquals(checkingR1.reviewScope.awaitingCommits, [A, B, C]);

    // Target merged into branch after review: exclude integrated target commits, include merge commit + fix.
    await runGit(repo.dir, "checkout", "-q", "dev");
    const T2 = await repo.commitFile("dev_only.txt", "target change\n", "dev T2");
    await runGit(repo.dir, "checkout", "-qb", "feature/with-merge", C);
    await runGit(repo.dir, "merge", "--no-ff", "-qm", "merge dev into PR", T2);
    const M = await runGit(repo.dir, "rev-parse", "HEAD");
    const FixAfterMerge = await repo.commitFile("after_merge.txt", "fix\n", "fix after merge");
    const mergedTarget = await resolveAwaitingReview(
      baseFacts(FixAfterMerge, [A, B, C, M, FixAfterMerge], [r1Astra], T2),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon", [M]: "Luna", [FixAfterMerge]: "Astra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(mergedTarget.reviewScope.scope, "incremental");
    assertEquals(mergedTarget.reviewScope.mode, "ancestor");
    assertEquals(mergedTarget.reviewScope.awaitingCommits, [M, FixAfterMerge]);
    assertEquals(mergedTarget.contributors, ["Luna", "Astra"]);

    // Local git ancestor path (without GitHub compare callback) works identically!
    const localOnly = await resolveAwaitingReview(
      baseFacts(D, [A, B, C, D], [r1Astra]),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon", [D]: "Astra" },
      { label: mockLabel, gitDir: repo.dir },
    );
    assertEquals(localOnly.reviewScope.scope, "incremental");
    assertEquals(localOnly.reviewScope.mode, "ancestor");
    assertEquals(localOnly.reviewScope.awaitingCommits, [D]);

    // Same head already reviewed (reviewedCommit === head) via GitHub compare and local git:
    // empty comparison supplies no approval; contributors stays ["Neon"] for independent recheck.
    for (const opts of [{ compare: repo.compare, gitDir: repo.dir }, { gitDir: repo.dir }]) {
      const sameHead = await resolveAwaitingReview(
        baseFacts(C, [A, B, C], [r1Astra]),
        { [A]: "Neon", [B]: "Neon", [C]: "Neon" },
        { label: mockLabel, ...opts },
      );
      assertEquals(sameHead.reviewScope.scope, "incremental");
      assertEquals(sameHead.reviewScope.mode, "ancestor");
      assertEquals(sameHead.reviewScope.unchangedSinceReview, true);
      assertEquals(sameHead.reviewScope.awaitingCommits, []);
      assertEquals(sameHead.contributors, ["Neon"]);
    }

    // Excluding a post by bodyDigest + commit + submittedAt also excludes its matching receipt.
    const r2Digest = await invocationDigest(r2Neon.body);
    const excludedWithReceipt = await resolveAwaitingReview(
      baseFacts(D, [A, B, C, D], [r1Astra, r2Neon]),
      { [A]: "Neon", [B]: "Neon", [C]: "Neon", [D]: "Astra" },
      {
        label: mockLabel,
        compare: repo.compare,
        gitDir: repo.dir,
        excludeReview: {
          bodyDigest: r2Digest,
          commit: D,
          submittedAt: r2Neon.submittedAt,
        },
        receipts: [
          { id: "PRR_1", reviewer: "Codex — GPT-6.3 Astra", commit: C },
          { reviewer: "agy — Gemini Neon", commit: D, bodyDigest: r2Digest },
        ],
      },
    );
    assertEquals(excludedWithReceipt.reviewScope.scope, "incremental");
    assertEquals(excludedWithReceipt.reviewScope.priorReview?.id, "PRR_1");
    assertEquals(excludedWithReceipt.contributors, ["Astra"]);

    // Empty excludeReview selector refuses rather than silently excluding nothing.
    await assertRejects(
      () =>
        comparePrReviewScope(baseFacts(D, [A, B, C, D], [r1Astra]), {
          label: mockLabel,
          compare: repo.compare,
          excludeReview: {},
        }),
      Error,
      "at least one field",
    );

    // Unavailable gitDir / neither compare nor gitDir / unreadable compare -> full review.
    const noSources = await comparePrReviewScope(baseFacts(D, [A, B, C, D], [r1Astra]), {
      label: mockLabel,
    });
    assertEquals(noSources.fallbackCode, "compare-unavailable");
    const badGitDir = await comparePrReviewScope(baseFacts(D, [A, B, C, D], [r1Astra]), {
      label: mockLabel,
      gitDir: join(root, "does-not-exist"),
    });
    assertEquals(badGitDir.fallbackCode, "git-objects-unavailable");
    const unreadableCmp = await comparePrReviewScope(baseFacts(D, [A, B, C, D], [r1Astra]), {
      label: mockLabel,
      compare: () => Promise.resolve({ bad: true }),
    });
    assertEquals(unreadableCmp.fallbackCode, "compare-unavailable");
    const truncatedAfter = await comparePrReviewScope(baseFacts(D, [A, B, C, D], [r1Astra]), {
      label: mockLabel,
      compare: () =>
        Promise.resolve({
          base_commit: { sha: C },
          merge_base_commit: { sha: C },
          status: "ahead",
          total_commits: 300,
          commits: [],
        }),
    });
    assertEquals(truncatedAfter.fallbackCode, "compare-unavailable");
    // Prior review on target base covers none of the PR commits -> no-common-base.
    const onBase = await comparePrReviewScope(
      baseFacts(D, [A, B, C, D], [{ ...r1Astra, commit: T1 }]),
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(onBase.fallbackCode, "no-common-base");
    // Missing gitDir for rebased history -> git-objects-unavailable.
    const divergedNoGit = await comparePrReviewScope(baseFacts(D, [A, B, C, D], [r1Astra]), {
      label: mockLabel,
      compare: () =>
        Promise.resolve({
          base_commit: { sha: C },
          merge_base_commit: { sha: T1 },
          status: "diverged",
        }),
    });
    assertEquals(divergedNoGit.fallbackCode, "git-objects-unavailable");
  }));

Deno.test("review boundary guards cover valid, invalid, and unavailable evidence plus unknown refs and unresolved authorship", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = await makeDisposableRepo(root, "guard-cases");
    const T1 = await repo.commitFile("base.txt", "base\n", "T1");
    await runGit(repo.dir, "checkout", "-qb", "feature/guards");
    const A = await repo.commitFile("a.txt", "a\n", "A");
    const B = await repo.commitFile("b.txt", "b\n", "B");

    const validBody = signedReview("Codex — GPT-6.3 Astra");
    const validDigest = await invocationDigest(validBody);
    const validReview = {
      id: "PRR_valid",
      body: validBody,
      submittedAt: "2026-12-28T09:00:00Z",
      commit: A,
      state: "COMMENTED",
    };

    const facts = (overrides: Partial<PrAttributionFacts> = {}): PrAttributionFacts => ({
      ref: { repo: SCOPE_REPO, number: 7 },
      head: B,
      headBranch: "feature/guards",
      baseBranch: "dev",
      base: T1,
      baseTip: T1,
      body: "Work\n\n🤖 Work by agy — Gemini Neon",
      commits: [A, B],
      comments: [
        {
          id: "IC_ci",
          body:
            "## PR Review Summary\n**🛑 Changes Requested**\n\n- 🛑 CI\n\n🤖 Reviewed by Codex — GPT-6.3 Astra",
        },
        { id: "IC_fix", body: `Fixed ${B.slice(0, 8)}\n\n🤖 Fixed by Codex — GPT-6.1 Terra` },
      ],
      reviews: [validReview],
      ...overrides,
    });

    // Valid: human reviews & fenced pseudo-reviews do not interfere; comments never establish a boundary.
    const onlyComments = await comparePrReviewScope(
      facts({
        reviews: [
          {
            id: "PRR_human",
            body: "Looks good!\n```md\n## PR Review Summary\n```\n",
            submittedAt: "2026-12-28T08:00:00Z",
            commit: A,
            state: "COMMENTED",
          },
        ],
      }),
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
    );
    assertEquals(onlyComments.scope, "full");
    assertEquals(onlyComments.fallbackCode, "no-prior-review");

    // Valid with matching recorded receipt
    const withReceipt = await comparePrReviewScope(facts(), {
      label: mockLabel,
      compare: repo.compare,
      gitDir: repo.dir,
      receipts: [{
        id: "PRR_valid",
        reviewer: "Codex — GPT-6.3 Astra",
        commit: A,
        submittedAt: "2026-12-28T09:00:00Z",
        bodyDigest: validDigest,
        body: validBody,
        baseBranch: "dev",
        headBranch: "feature/guards",
        baseTip: T1,
      }],
    });
    assertEquals(withReceipt.scope, "incremental");
    assertEquals(withReceipt.awaitingCommits, [B]);

    // Invalid evidence cases -> every one falls back to full review
    const invalidCases: Array<{
      name: string;
      facts: PrAttributionFacts;
      receipts?: Parameters<typeof comparePrReviewScope>[1]["receipts"];
      code: string;
    }> = [
      {
        name: "missing reviewer signature",
        facts: facts({
          reviews: [{
            ...validReview,
            body: "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None",
          }],
        }),
        code: "prior-review-invalid",
      },
      {
        name: "unrecognized roster reviewer",
        facts: facts({
          reviews: [{ ...validReview, body: signedReview("Codex — GPT-9 Unknown") }],
        }),
        code: "prior-review-invalid",
      },
      {
        name: "tied newest review timestamps",
        facts: facts({
          reviews: [
            validReview,
            { ...validReview, id: "PRR_tie", body: signedReview("Claude Code — Claude Opus 5.6") },
          ],
        }),
        code: "prior-review-ambiguous",
      },
      {
        name: "dismissed automated review",
        facts: facts({ reviews: [{ ...validReview, state: "DISMISSED" }] }),
        code: "no-prior-review",
      },
      {
        name: "edited review text disagrees with receipt digest",
        facts: facts({
          reviews: [{ ...validReview, body: signedReview("Codex — GPT-6.3 Astra", "✅ Approved") }],
        }),
        receipts: [{
          id: "PRR_valid",
          reviewer: "Codex — GPT-6.3 Astra",
          commit: A,
          submittedAt: "2026-12-28T09:00:00Z",
          bodyDigest: validDigest,
        }],
        code: "receipt-mismatch",
      },
      {
        name: "conflicting submission time vs receipt",
        facts: facts(),
        receipts: [{
          id: "PRR_valid",
          reviewer: "Codex — GPT-6.3 Astra",
          commit: A,
          submittedAt: "2026-12-28T09:05:00Z",
          bodyDigest: validDigest,
        }],
        code: "receipt-mismatch",
      },
      {
        name: "recorded review missing from GitHub",
        facts: facts(),
        receipts: [{
          id: "PRR_missing",
          reviewer: "Codex — GPT-6.3 Astra",
          commit: A,
          submittedAt: "2026-12-28T08:30:00Z",
        }],
        code: "receipt-mismatch",
      },
      {
        name: "branch identity changed vs receipt",
        facts: facts(),
        receipts: [{
          id: "PRR_valid",
          reviewer: "Codex — GPT-6.3 Astra",
          commit: A,
          baseBranch: "main",
        }],
        code: "branch-identity-mismatch",
      },
      {
        name: "review history unavailable",
        facts: facts({ reviews: undefined }),
        code: "review-history-unavailable",
      },
      {
        name: "review history truncated",
        facts: facts({ reviewsProblem: "Review history is truncated" }),
        code: "review-history-incomplete",
      },
    ];
    for (const tc of invalidCases) {
      const res = await comparePrReviewScope(tc.facts, {
        label: mockLabel,
        compare: repo.compare,
        gitDir: repo.dir,
        ...(tc.receipts ? { receipts: tc.receipts } : {}),
      });
      assertEquals(res.scope, "full", tc.name);
      assertEquals(res.fallbackCode, tc.code, tc.name);
      assertEquals(res.awaitingCommits, [A, B], tc.name);
    }

    // Unavailable GitHub compare -> full review
    const unavailableCompare = await comparePrReviewScope(facts(), {
      label: mockLabel,
      compare: () => Promise.reject(new Error("404")),
      gitDir: repo.dir,
    });
    assertEquals(unavailableCompare.scope, "full");
    assertEquals(unavailableCompare.fallbackCode, "compare-unavailable");

    // Unknown/malformed current refs refuse clearance (throw, never fall back).
    for (
      const bad of [
        facts({ head: "not-a-sha" }),
        facts({ baseTip: "not-a-sha" }),
        facts({ baseBranch: "bad..branch" }),
        facts({ headBranch: "-bad" }),
        facts({ commits: [] }),
        facts({ commits: [A] }),
      ]
    ) {
      await assertRejects(
        () => comparePrReviewScope(bad, { label: mockLabel, compare: repo.compare }),
        Error,
      );
    }

    // Unresolved authorship in awaitingCommits refuses clearance with DirectorRefusal.
    await assertRejects(
      () =>
        resolveAwaitingReview(
          facts(),
          { [A]: "Neon" },
          { label: mockLabel, compare: repo.compare, gitDir: repo.dir },
        ),
      DirectorRefusal,
      B.slice(0, 8),
    );
    await assertRejects(
      () =>
        resolveAwaitingReview(
          facts(),
          { [A]: "Neon", [B]: "Terra" },
          { label: mockLabel, compare: repo.compare, gitDir: repo.dir, unknownCommits: [B] },
        ),
      DirectorRefusal,
      B.slice(0, 8),
    );
  }));

Deno.test("Director attribution stores review scope, narrows awaiting authors while keeping full history, and invalidates stale or legacy records", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const director = fixture.options(SESSION_A);
    const repo = await makeDisposableRepo(fixture.root, "director-scope");
    const T1 = await repo.commitFile("base.txt", "base\n", "T1");
    await runGit(repo.dir, "checkout", "-qb", "feature/dir");
    await repo.commitFile("a.txt", "a\n", "A");
    const B = await repo.commitFile("b.txt", "b\n", "B");
    await runGit(repo.dir, "checkout", "-q", "dev");
    const T2 = await repo.commitFile("dev.txt", "dev\n", "T2");
    await runGit(repo.dir, "checkout", "-qb", "feature/dir-rebased", T2);
    const Aprime = await repo.commitFile("a.txt", "a\n", "A'");
    const Bprime = await repo.commitFile("b.txt", "b\n", "B'");
    const C = await repo.commitFile("c.txt", "c\n", "C");

    const run = await startRun({ kind: "prs", repository: SCOPE_REPO, goal: "PRs" }, director);
    await trackPullRequest(run.runId, SCOPE_REPO, C, T2, director);

    let reviewText = signedReview("Codex — GPT-6.3 Astra");
    const reviewDigest = await invocationDigest(reviewText);
    // Record the posted review in run state so receipt cross-check runs automatically.
    const saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("expected run record");
    await saveRecord({
      ...saved.record,
      reviewPosts: [{
        key: `pr:${SCOPE_REPO}#7`,
        handoffId: "h-round1",
        sessionId: "sess-astra",
        reviewer: "Codex — GPT-6.3 Astra",
        head: B,
        baseBranch: "dev",
        baseTip: T1,
        bodyDigest: reviewDigest,
        status: "posted",
      }],
    }, director);

    const ref = { repo: SCOPE_REPO, number: 7 };
    const source: PrAttributionSource = {
      read: () =>
        Promise.resolve({
          ref,
          head: C,
          headBranch: "feature/dir-rebased",
          baseBranch: "dev",
          base: T2,
          baseTip: T2,
          mergeBase: T2,
          body: "Implementation\n\n🤖 Work by agy — Gemini Neon",
          commits: [Aprime, Bprime, C],
          comments: [{
            id: "IC_fix1",
            body: `Applied fix in ${C.slice(0, 8)}\n\n🤖 Fixed by Codex — GPT-6.3 Astra`,
          }],
          reviews: [{
            id: "PRR_1",
            body: reviewText,
            submittedAt: "2026-12-28T09:00:00Z",
            commit: B,
            state: "COMMENTED",
          }],
        }),
      label: mockLabel,
      compare: repo.compare,
      gitDir: () => repo.dir,
      verifyOrigin: false,
    };

    const challenge = await challengePrAttribution(run.runId, ref, director, source);
    assertEquals(challenge.reviewScope.scope, "incremental");
    assertEquals(challenge.reviewScope.mode, "rebased-replay");
    assertEquals(challenge.reviewScope.matchedCommit, Bprime);
    assertEquals(challenge.reviewScope.awaitingCommits, [C]);

    await attestPrAttribution(
      run.runId,
      ref,
      {
        digest: challenge.digest,
        contributors: [
          { commit: Aprime, source: "body", model: "Neon" },
          { commit: Bprime, source: "body", model: "Neon" },
          { commit: C, source: "comment:IC_fix1", model: "Astra" },
        ],
      },
      director,
      source,
    );

    const details = await assessedPrDetails(run.runId, ref, director, source);
    // Scoped contributors contains only Astra (awaiting review), while allContributors keeps Neon + Astra!
    assertEquals(details.contributors, ["Astra"]);
    assertEquals(details.awaitingContributors, ["Astra"]);
    assertEquals(details.allContributors, ["Neon", "Astra"]);
    assertEquals(details.implementer, "Neon");
    assertEquals(details.reviewScope?.matchedCommit, Bprime);

    // Editing review text on GitHub invalidates digest and falls back to full review on fresh challenge!
    reviewText = signedReview("Codex — GPT-6.3 Astra", "✅ Approved");
    await assertRejects(
      () => assessedPrDetails(run.runId, ref, director, source),
      ContributorJudgmentError,
      "changed",
    );
    const editedChallenge = await challengePrAttribution(run.runId, ref, director, source);
    assertEquals(editedChallenge.reviewScope.scope, "full");
    assertEquals(editedChallenge.reviewScope.fallbackCode, "receipt-mismatch");

    // Restore original review text and simulate an older run record missing reviewScope -> requires fresh assessment!
    reviewText = signedReview("Codex — GPT-6.3 Astra");
    const withAttr = await readRun(run.runId, director);
    if (!("record" in withAttr)) throw new Error("expected run record");
    const legacyEntries = (withAttr.record.prAttributions as Array<Record<string, unknown>>).map(
      ({ reviewScope: _drop, awaitingContributors: _drop2, ...legacy }) => legacy,
    );
    await saveRecord({ ...withAttr.record, prAttributions: legacyEntries }, director);
    await assertRejects(
      () => assessedPrDetails(run.runId, ref, director, source),
      ContributorJudgmentError,
      "required",
    );
  }));

Deno.test("shared review comparison gives the same scope and authors across Claude Code, Codex, and simulated agy sessions", () =>
  withDirectorFixture(async (fixture) => {
    const repo = await makeDisposableRepo(fixture.root, "both-surfaces");
    await repo.commitFile("base.txt", "v1\n", "base T1");
    await runGit(repo.dir, "checkout", "-qb", "feature/parity");
    await repo.commitFile("a.txt", "a\n", "A");
    const B = await repo.commitFile("b.txt", "b\n", "B");
    await runGit(repo.dir, "checkout", "-q", "dev");
    const T2 = await repo.commitFile("dev.txt", "v2\n", "dev T2");
    await runGit(repo.dir, "checkout", "-qb", "feature/parity-rebased", T2);
    const Aprime = await repo.commitFile("a.txt", "a\n", "A'");
    const Bprime = await repo.commitFile("b.txt", "b\n", "B'");
    const C = await repo.commitFile("c.txt", "c\n", "C");

    const ref = { repo: SCOPE_REPO, number: 7 };
    const neonIdentity = AGY_IDENTITIES.find((entry) => entry.author === "agy — Gemini Neon")!;
    const prFacts: PrAttributionFacts = {
      ref,
      head: C,
      headBranch: "feature/parity-rebased",
      baseBranch: "dev",
      base: T2,
      baseTip: T2,
      mergeBase: T2,
      body: `Work\n\n🤖 Work by ${neonIdentity.author}`,
      commits: [Aprime, Bprime, C],
      comments: [{
        id: "IC_fix",
        body: `Fix ${C.slice(0, 8)}\n\n🤖 Fixed by Codex — GPT-6.3 Astra`,
      }],
      reviews: [{
        id: "PRR_shared",
        body: signedReview("Codex — GPT-6.3 Astra"),
        submittedAt: "2026-12-28T09:00:00Z",
        commit: B,
        state: "COMMENTED",
      }],
    };
    const source: PrAttributionSource = {
      read: () => Promise.resolve(prFacts),
      label: mockLabel,
      compare: repo.compare,
      gitDir: () => repo.dir,
      verifyOrigin: false,
    };

    // 1. Codex surface (direct Director attribution)
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const codexOptions = fixture.options(SESSION_A);
    const codexRun = await startRun(
      { kind: "prs", repository: SCOPE_REPO, goal: "PRs" },
      codexOptions,
    );
    await trackPullRequest(codexRun.runId, SCOPE_REPO, C, T2, codexOptions);
    const codexChallenge = await challengePrAttribution(codexRun.runId, ref, codexOptions, source);
    await attestPrAttribution(
      codexRun.runId,
      ref,
      {
        digest: codexChallenge.digest,
        contributors: [
          { commit: Aprime, source: "body", model: neonIdentity.label },
          { commit: Bprime, source: "body", model: neonIdentity.label },
          { commit: C, source: "comment:IC_fix", model: "Astra" },
        ],
      },
      codexOptions,
      source,
    );
    const codexResult = await assessedPrDetails(codexRun.runId, ref, codexOptions, source);

    // 2. Claude Code surface (direct Director attribution)
    const claude = new ClaudeSession(fixture, SESSION_B);
    await claude.start("prs web-jam-tools");
    const claudeOptions = claude.options({ stateDir: join(fixture.root, "state-claude") });
    const claudeRun = await startRun(
      { kind: "prs", repository: SCOPE_REPO, goal: "PRs" },
      claudeOptions,
    );
    await trackPullRequest(claudeRun.runId, SCOPE_REPO, C, T2, claudeOptions);
    const claudeChallenge = await challengePrAttribution(
      claudeRun.runId,
      ref,
      claudeOptions,
      source,
    );
    await attestPrAttribution(
      claudeRun.runId,
      ref,
      {
        digest: claudeChallenge.digest,
        contributors: [
          { commit: Aprime, source: "body", model: neonIdentity.label },
          { commit: Bprime, source: "body", model: neonIdentity.label },
          { commit: C, source: "comment:IC_fix", model: "Astra" },
        ],
      },
      claudeOptions,
      source,
    );
    const claudeResult = await assessedPrDetails(claudeRun.runId, ref, claudeOptions, source);

    // 3. Simulated agy/Antigravity session using the same shared comparison directly
    const agyResult = await resolveAwaitingReview(
      prFacts,
      { [Aprime]: neonIdentity.label, [Bprime]: neonIdentity.label, [C]: "Astra" },
      { label: mockLabel, compare: repo.compare, gitDir: repo.dir, verifyOrigin: false },
    );

    assertEquals(codexResult.reviewScope, claudeResult.reviewScope);
    assertEquals(codexResult.reviewScope, agyResult.reviewScope);
    assertEquals(codexResult.contributors, ["Astra"]);
    assertEquals(claudeResult.contributors, ["Astra"]);
    assertEquals(agyResult.contributors, ["Astra"]);
    assertEquals(codexResult.allContributors, ["Neon", "Astra"]);
    assertEquals(claudeResult.allContributors, ["Neon", "Astra"]);
    assertEquals(agyResult.allContributors, ["Neon", "Astra"]);
  }));
