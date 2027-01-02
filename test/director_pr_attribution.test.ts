import {
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { createHash } from "node:crypto";
import { directorCommand } from "../scripts/director.ts";
import { checkReviewForm } from "../scripts/gh-write/guard.ts";
import { DirectorRefusal } from "../src/director/identity.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import { statedRange } from "../src/director/review_range.ts";
import {
  assessedAwaitingReview,
  assessedPrContributors,
  assessedPrDetails,
  attestPrAttribution,
  awaitingReview,
  challengePrAttribution,
  githubPrAttributionSource,
  type PrAttributionFacts,
  type PrAttributionSource,
  type RepairDependencies,
  type RepairSequence,
  reviewScope,
  type ReviewScopeOptions,
  signedClaudeModel,
  verifyRepairs,
} from "../src/director/pr_attribution.ts";
import { githubRepairSource } from "../src/director/queue_github.ts";
import { refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { assignmentKey } from "../src/director/record.ts";
import { receiptPath } from "../src/director/repair_receipt.ts";
import { type listRuns, readRun, runPaths, saveRecord } from "../src/director/store.ts";
import { ClaudeSession, OPUS_MODEL } from "./support/claude_fixture.ts";
import {
  type DirectorFixture,
  FIXTURE_ROSTER,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import {
  rebase,
  REPAIR_AUTHORS,
  REPAIR_FOLDER,
  type RepairAuthor,
  repairFixture,
} from "./support/repair_fixture.ts";
import { codexDraftAuthor } from "./support/draft_fixture.ts";
import { disposableRepo, signedReview } from "./support/review_history_fixture.ts";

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

const REPO = "WebJamApps/web-jam-tools";
const ASTRA = "Codex — GPT-6.3 Astra", NEON = "agy — Gemini Neon", TERRA = "Codex — GPT-6.1 Terra";
const LABELS: Record<string, string> = { [ASTRA]: "Astra", [NEON]: "Neon", [TERRA]: "Terra" };
const label = (author: string) =>
  LABELS[author]
    ? Promise.resolve(LABELS[author])
    : Promise.reject(new Error("The signed author is not on the roster"));

type Repo = Awaited<ReturnType<typeof disposableRepo>>;
type Review = NonNullable<PrAttributionFacts["reviews"]>[number];

/** A review at a commit. The minute orders the reviews. */
const review = (commit: string, reviewer = ASTRA, minute = 1, start?: string): Review => ({
  id: `PRR_${minute}`,
  body: signedReview(reviewer, start ? [start.slice(0, 8), commit.slice(0, 8)] : undefined),
  submittedAt: `2026-12-28T09:0${minute}:00Z`,
  commit,
  edited: false,
});

/** A pull request made of these commits, each written as [commit, author]. */
const history = (
  repo: Repo,
  baseTip: string,
  commits: [string, string?][],
  reviews: Review[],
  options: Partial<ReviewScopeOptions> = {},
  facts: Partial<PrAttributionFacts> = {},
): [PrAttributionFacts, ReviewScopeOptions] => [
  {
    ref: { repo: REPO, number: 7 },
    head: commits.at(-1)![0],
    headBranch: "feature",
    baseBranch: "dev",
    baseTip,
    body: "Work",
    commits: commits.map(([commit]) => commit),
    comments: [],
    reviews,
    ...facts,
  },
  {
    commitAuthors: new Map(commits.flatMap(([commit, by]) => by ? [[commit, by]] : [])),
    label,
    compare: repo.compare,
    targetChangedAt: () => Promise.resolve(undefined),
    gitDir: repo.dir,
    ...options,
  },
];

const compare = async (...args: Parameters<typeof history>) =>
  await awaitingReview(...history(...args));

/** Require a review of the whole pull request, for this reason and by all of its authors. */
function assertFull(
  result: Awaited<ReturnType<typeof compare>>,
  code: string,
  commits: string[],
  authors = ["Neon", "Astra"],
  name = code,
) {
  assertEquals(
    [result.scope.mode, result.scope.fullReview?.code, result.scope.awaitingCommits],
    ["full", code, commits],
    name,
  );
  assertEquals([result.awaiting, result.scope.coveredCommits], [authors, []], name);
}

/** A and B were reviewed on the first target. The target then moved. */
async function rebasedRepo(root: string) {
  const repo = await disposableRepo(join(root, "repo"));
  const T1 = await repo.commit("base.txt", "base\n");
  await repo.branch("before", T1);
  const A = await repo.commit("tool.sh", "echo a\n");
  const B = await repo.commit("icon.bin", new Uint8Array([0x89, 0, 1]));
  await repo.branch("moved", T1);
  const T2 = await repo.commit("other.txt", "target moved\n");
  const replay = async (branch: string) => {
    await repo.branch(branch, T2);
    return [
      await repo.commit("tool.sh", "echo a\n"),
      await repo.commit("icon.bin", new Uint8Array([0x89, 0, 1])),
      await repo.commit("fix.txt", "fix\n"),
    ];
  };
  return { repo, T1, T2, A, B, replay };
}

Deno.test("an exact rebase leaves only the later changes to review", () =>
  withDirectorFixture(async ({ root }) => {
    const { repo, T2, A, B, replay } = await rebasedRepo(root);
    const [A2, B2, C] = await replay("exact");
    const before = await repo.git("for-each-ref");
    const objects = await repo.git("count-objects", "-v");
    const result = await compare(repo, T2, [[A2, "Neon"], [B2, "Neon"], [C, "Astra"]], [review(B)]);
    assertEquals(result, {
      scope: {
        mode: "rebased",
        head: C,
        headBranch: "feature",
        baseTip: T2,
        baseBranch: "dev",
        awaitingCommits: [C],
        coveredCommits: [A2, B2],
        startAfter: B2,
        priorReview: {
          id: "PRR_1",
          reviewer: ASTRA,
          submittedAt: "2026-12-28T09:01:00Z",
          commit: B,
        },
      },
      awaiting: ["Astra"],
      all: ["Neon", "Astra"],
    });
    // The check only reads the repository.
    assertEquals(await repo.git("for-each-ref"), before);
    assertEquals(await repo.git("count-objects", "-v"), objects);

    // When only the target moved, nothing awaits, and the whole history still names its authors.
    const moved = await compare(repo, T2, [[A2, "Neon"], [B2, "Neon"]], [review(B)]);
    assertEquals([moved.scope.mode, moved.scope.awaitingCommits], ["rebased", []]);
    assertEquals([moved.awaiting, moved.all], [[], ["Neon"]]);

    // Two rounds before the rebase still count separately. Neon cannot vouch for its own round.
    await repo.branch("round-two", B);
    const oldC = await repo.commit("fix.txt", "fix\n");
    await repo.branch("later", C);
    const D = await repo.commit("later.txt", "later\n");
    for (
      const [author, awaiting] of [["Astra", [D]], ["Neon", [A2, B2, C, D]]] as const
    ) {
      const rounds = await compare(
        repo,
        T2,
        [[A2, "Neon"], [B2, "Neon"], [C, author], [D, "Terra"]],
        [review(B), review(oldC, NEON, 2, B)],
      );
      assertEquals(rounds.scope.awaitingCommits, [...awaiting], author);
    }
    assertEquals(A === A2, false);
  }));

Deno.test({
  name: "the rebase check needs no more of the environment than the installed command may read",
  permissions: { env: ["HOME", "PATH"], read: true, run: ["git"], write: true },
  async fn() {
    const root = await Deno.makeTempDir();
    try {
      const { repo, T2, B, replay } = await rebasedRepo(root);
      const [A2, B2, C] = await replay("exact");
      const pr: [string, string][] = [[A2, "Neon"], [B2, "Neon"], [C, "Astra"]];
      const result = await compare(repo, T2, pr, [review(B)]);
      assertEquals(result.scope.awaitingCommits, [C]);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("an altered or incomplete rebase requires a review of the whole pull request", () =>
  withDirectorFixture(async ({ root }) => {
    const { repo, T1, T2, A, B, replay } = await rebasedRepo(root);
    const icon = new Uint8Array([0x89, 0, 1]);
    const check = async (code: string, commits: string[], target = T2, reviewed = B) => {
      const objects = await repo.git("count-objects", "-v");
      assertFull(
        await compare(
          repo,
          target,
          commits.map((commit, index) => [commit, index ? "Astra" : "Neon"]),
          [review(reviewed)],
        ),
        code,
        commits,
        commits.length > 1 ? undefined : ["Neon"],
      );
      assertEquals(await repo.git("count-objects", "-v"), objects, "the repository gains nothing");
    };
    const altered = async (
      name: string,
      steps: (() => Promise<string>)[],
      code = "replay-tree-mismatch",
      target = T2,
    ) => {
      await repo.branch(name, target);
      const commits: string[] = [];
      for (const step of steps) commits.push(await step());
      await check(code, commits, target);
    };
    const tool = () => repo.commit("tool.sh", "echo a\n"),
      binary = () => repo.commit("icon.bin", icon);
    await altered("mode", [() => repo.commit("tool.sh", "echo a\n", { mode: 0o755 }), binary]);
    await altered("text", [() => repo.commit("tool.sh", "echo b\n"), binary]);
    await altered("binary", [tool, () => repo.commit("icon.bin", new Uint8Array([0x89, 0, 2]))]);
    await altered("path", [() => repo.commit("tools.sh", "echo a\n"), binary]);
    await altered("reordered", [binary, tool]);
    await altered("dropped", [tool], "dropped-commit");
    await altered(
      "author",
      [() => repo.commit("tool.sh", "echo a\n", { author: "Other <other@example.com>" }), binary],
      "replay-author-mismatch",
    );
    await altered(
      "co-author",
      [
        () => repo.commit("tool.sh", "echo a\n", { trailer: "Co-authored-by: X <x@example.com>" }),
        binary,
      ],
      "replay-author-mismatch",
    );
    await repo.branch("conflicting-target", T1);
    const clash = await repo.commit("tool.sh", "echo target\n");
    await altered(
      "conflict",
      [() => repo.commit("tool.sh", "echo merged\n"), binary],
      "replay-conflict",
      clash,
    );

    const [A2, B2, C] = await replay("exact");
    await repo.branch("merged", A);
    await repo.git("merge", "-q", "--no-ff", "-m", "merge", T2);
    await check("non-linear-history", [A2, B2, C], T2, await repo.git("rev-parse", "HEAD"));

    // A local replacement must not make an altered commit look like the reviewed one.
    await repo.branch("replaced", T2);
    const fake = await repo.commit("tool.sh", "echo b\n");
    const top = await repo.commit("icon.bin", icon);
    await repo.git("replace", fake, A2);
    await repo.git("replace", top, B2);
    await check("replay-tree-mismatch", [fake, top]);

    // GitHub still knows these commits after this copy loses an object.
    const known = new Map<string, unknown>();
    for (const start of [B, B2]) known.set(start, await repo.compare(REPO, start, C));
    const lost = { compare: (_: string, start: string) => Promise.resolve(known.get(start)) };
    for (const object of [`${A}:tool.sh`, `${B}^{tree}`, B]) {
      const restore = await repo.removeObject(object);
      const result = await compare(
        repo,
        T2,
        [[A2, "Neon"], [B2, "Neon"], [C, "Astra"]],
        [review(B)],
        lost,
      );
      assertFull(result, "missing-git-object", [A2, B2, C], undefined, object);
      await restore();
    }
  }));

Deno.test("a review after one that cannot be placed counts only for the range that it states", () =>
  withDirectorFixture(async ({ root }) => {
    const { repo, T1, T2, A, B, replay } = await rebasedRepo(root);
    const [A2, B2, C] = await replay("exact");
    const pr: [string, string][] = [[A2, "Neon"], [B2, "Terra"], [C, "Astra"]];
    // GitHub still knows the old commit after this copy loses it.
    const known = new Map<string, unknown>();
    for (const start of [A, A2, B2]) known.set(start, await repo.compare(REPO, start, C));
    const lost = { compare: (_: string, start: string) => Promise.resolve(known.get(start)) };
    // Neon reviewed its own A. Astra then reviewed at B, after the rebase.
    const check = (start?: string, facts: Partial<PrAttributionFacts> = { mergeBase: T2 }) =>
      compare(repo, T2, pr, [review(A, NEON), review(B2, ASTRA, 2, start)], lost, facts);
    const all = [A2, B2, C], authors = ["Neon", "Terra", "Astra"];
    assertFull(await check(), "review-range-unproven", all, authors);
    assertFull(await check(A2), "prior-review-not-independent", all, authors);
    const restore = await repo.removeObject(A);
    assertFull(await check(), "missing-git-object", all, authors);
    // GitHub cannot compare T1 here, so nobody can say what a range from it holds.
    for (const start of [A2, T1, B]) {
      assertFull(await check(start), "missing-git-object", all, authors, start);
    }
    assertFull(await check(T2, {}), "missing-git-object", all, authors, "an unknown base");
    // Once a review read everything, only its reviewer can be the reason.
    const byAuthor = await compare(
      repo,
      T2,
      pr,
      [review(A, NEON), review(B2, TERRA, 2, T2)],
      lost,
      { mergeBase: T2 },
    );
    assertFull(byAuthor, "prior-review-not-independent", all, authors);
    const whole = await check(T2);
    assertEquals([whole.scope.awaitingCommits, whole.awaiting], [[C], ["Astra"]]);
    // A quoted range of another review proves nothing about this one.
    const quoting = review(B2, ASTRA, 2);
    quoting.body = signedReview(ASTRA, [T2.slice(0, 8), A.slice(0, 8)]);
    assertFull(
      await compare(repo, T2, pr, [review(A, NEON), quoting], lost, { mergeBase: T2 }),
      "missing-git-object",
      all,
      authors,
    );
    await restore();
  }));

Deno.test("a rebase needs one common base, a copy of this repository and GitHub's agreement", () =>
  withDirectorFixture(async ({ root }) => {
    const { repo, T1, T2, B, replay } = await rebasedRepo(root);
    const [A2, B2, C] = await replay("exact");
    const pr: [string, string][] = [[A2, "Neon"], [B2, "Neon"], [C, "Astra"]];
    const check = async (
      code: string,
      options: Partial<ReviewScopeOptions>,
      facts: Partial<PrAttributionFacts> = {},
    ) => assertFull(await compare(repo, T2, pr, [review(B)], options, facts), code, [A2, B2, C]);
    await check("git-objects-unavailable", { gitDir: undefined });
    await check("git-objects-unavailable", { gitDir: join(root, "missing") });
    await check("ambiguous-merge-base", {}, { mergeBase: T1 });
    await check("prefix-compare-unavailable", {
      compare: (name, start, head) =>
        start === B2 ? Promise.reject(new Error("404")) : repo.compare(name, start, head),
    });
    await check("prefix-compare-mismatch", {
      compare: (name, start, head) =>
        repo.compare(name, start === B2 ? A2 : start, head)
          .then((answer) =>
            start === B2
              ? { ...answer, base_commit: { sha: B2 }, merge_base_commit: { sha: B2 } }
              : answer
          ),
    });
    await repo.git("remote", "set-url", "--push", "origin", "https://github.com/other/fork.git");
    await check("git-objects-unavailable", {});
    await repo.git("remote", "set-url", "--push", "origin", `https://github.com/${REPO}.git`);
    // CircleCI has Git connect to GitHub another way. The copy is still of this repository.
    await repo.git("config", "url.ssh://git@github.com.insteadOf", "https://github.com");
    assertEquals((await compare(repo, T2, pr, [review(B)])).scope.awaitingCommits, [C]);

    // Each side merged the other, so two commits are equally good common bases.
    await repo.branch("left", T1);
    const left = await repo.commit("left.txt", "left\n");
    await repo.branch("right", T1);
    const right = await repo.commit("right.txt", "right\n");
    await repo.git("merge", "-q", "--no-ff", "-m", "right", left);
    const target = await repo.git("rev-parse", "HEAD");
    await repo.branch("crossed", left);
    await repo.git("merge", "-q", "--no-ff", "-m", "left", right);
    const crossed = await repo.commit("work.txt", "work\n");
    await repo.branch("fresh", target);
    const fresh = await repo.commit("work.txt", "work\n");
    assertFull(
      await compare(repo, target, [[fresh, "Neon"]], [review(crossed)]),
      "ambiguous-merge-base",
      [fresh],
      ["Neon"],
    );
  }));

Deno.test("a follow-up review covers what no earlier independent review has covered", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = await disposableRepo(join(root, "repo"));
    const T1 = await repo.commit("base.txt", "base\n");
    await repo.branch("work", T1);
    const [A, B, C, D] = [
      await repo.commit("a.txt", "a\n"),
      await repo.commit("b.txt", "b\n"),
      await repo.commit("c.txt", "c\n"),
      await repo.commit("d.txt", "d\n"),
    ];
    const cases: [string, [string, string][], Review[], string[], string[]][] = [
      ["one reviewed round", [[A, "Neon"], [B, "Neon"], [C, "Astra"]], [review(B)], [C], ["Astra"]],
      [
        "both reviewers added unreviewed work",
        [[A, "Neon"], [B, "Neon"], [C, "Neon"], [D, "Astra"]],
        [review(B)],
        [C, D],
        ["Neon", "Astra"],
      ],
      [
        "each reviewer covered the other's work",
        [[A, "Neon"], [B, "Neon"], [C, "Astra"], [D, "Terra"]],
        [review(B), review(C, NEON, 2, B)],
        [D],
        ["Terra"],
      ],
      [
        "the first review was by the author",
        [[A, "Neon"], [B, "Neon"], [C, "Astra"]],
        [review(B, NEON)],
        [A, B, C],
        ["Neon", "Astra"],
      ],
      [
        "a later independent review covers only its own round",
        [[A, "Neon"], [B, "Astra"], [C, "Terra"]],
        [review(A, NEON), review(B, TERRA, 2, A)],
        [A, B, C],
        ["Neon", "Astra", "Terra"],
      ],
      [
        "the second review was by an author of its round",
        [[A, "Neon"], [B, "Astra"], [C, "Neon"], [D, "Terra"]],
        [review(A), review(C, NEON, 2, A)],
        [A, B, C, D],
        ["Neon", "Astra", "Terra"],
      ],
      ["the head is already reviewed", [[A, "Neon"], [B, "Neon"]], [review(B)], [], []],
      ["no review yet", [[A, "Neon"]], [], [A], ["Neon"]],
    ];
    for (const [name, commits, reviews, awaitingCommits, awaiting] of cases) {
      const result = await compare(repo, T1, commits, reviews);
      assertEquals(result.scope.awaitingCommits, awaitingCommits, name);
      assertEquals(result.awaiting, awaiting, name);
      assertEquals(result.all, [...new Set(commits.map(([, by]) => by))], name);
    }

    // The target's own changes stay out. The merge that resolved them stays in.
    await repo.branch("target", T1);
    const T2 = await repo.commit("a.txt", "target\n");
    await repo.branch("merging", B);
    await repo.git("merge", "-q", "-X", "ours", "--no-ff", "-m", "merge", T2);
    const M = await repo.git("rev-parse", "HEAD");
    const merged = await compare(repo, T2, [[A, "Neon"], [B, "Neon"], [M, "Terra"]], [review(B)]);
    assertEquals([merged.scope.mode, merged.scope.awaitingCommits], ["ancestor", [M]]);
    assertEquals([merged.scope.startAfter, merged.awaiting], [B, ["Terra"]]);

    assertFull(
      await compare(repo, T1, [[A, "Neon"], [B, "Astra"]], [review(T1)]),
      "no-common-base",
      [A, B],
    );
  }));

/** Sentences after "3 commits." that refer back to them, and whether all three were read. */
const backRefs: [string, boolean][] = [
  ["Only 33% of them read.", false],
  ["Only 33% of them were read.", false],
  ["Only 1/3 of them read.", false],
  ["2/2 of these.", false],
  ["2/2 of those.", false],
  ["2/2 of them.", false],
  ["Two of these were read.", false],
  ["Most of them read.", false],
  ["100% of them read.", true],
  ["3/3 of these.", true],
  ["3/3 of those.", true],
  ["3/3 of them read.", true],
  ["12/12 tests passed.", true],
  ["Test coverage is 95%.", true],
  ["95% of the lines covered.", true],
];

Deno.test("a review gets credit only for the commits that it clearly says it read", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = await disposableRepo(join(root, "repo"));
    const T1 = await repo.commit("base.txt", "base\n");
    await repo.branch("work", T1);
    const commits = [
      await repo.commit("a.txt", "a\n"),
      await repo.commit("b.txt", "b\n"),
      await repo.commit("c.txt", "c\n"),
      await repo.commit("d.txt", "d\n"),
    ];
    const [A, B, C, D] = commits;
    const pr: [string, string][] = [[A, "Neon"], [B, "Opus"], [C, "Terra"], [D, "Neon"]];
    const authors = ["Neon", "Opus", "Terra"];
    const short = (commit: string) => commit.slice(0, 8);
    const check = (reviews: Review[], facts: Partial<PrAttributionFacts> = { mergeBase: T1 }) =>
      compare(repo, T1, pr, reviews, {}, facts);

    // The second review starts after B, so nobody has read B.
    const gap = review(C, ASTRA, 2, B);
    const gaps: [string, Review[]][] = [["with A covered", [review(A), gap]], ["alone", [gap]]];
    for (const [name, reviews] of gaps) {
      assertFull(await check(reviews), "prior-review-not-independent", commits, authors, name);
    }
    const contiguous = await check([review(A), review(C, ASTRA, 2, A)]);
    assertEquals([contiguous.scope.awaitingCommits, contiguous.awaiting], [[D], ["Neon"]]);
    // A later review can fill the gap.
    const filled = await check([review(A), gap, review(D, ASTRA, 3, A)]);
    assertEquals(filled.scope.awaitingCommits, []);

    // Neon reviewed its own A. Only Astra's claim to have read everything can cover it.
    const range = (start: string, end = C) =>
      `\`${short(start)}\` (exclusive) through \`${short(end)}\` (inclusive)`;
    const scoped = (scope: string, since = "") => {
      const item = review(C, ASTRA, 2);
      item.body = signedReview(ASTRA).replace(
        "- **Mergeability**: ✅ Clean.",
        (text) => `${text}\n- **Scope**: ✅ ${scope}`,
      ).replace(
        "### Checklist Verification",
        (text) => since ? `### Changes Since Last Review\n\n${since}\n\n${text}` : text,
      );
      assertEquals(checkReviewForm(item.body, "review"), { ok: true });
      return item;
    };
    const whole = range(T1), fits = "The files match the issue.";
    // The reviewer excludes B. A rebase, a count or a reason beside that gives B no credit.
    for (
      const [words, covered] of [
        ["the first commit is out of scope", false],
        ["the first commit is out of scope after the rebase", false],
        ["the earlier of the two commits is out of scope", false],
        ["because the branch moved, minus the last commit", false],
        ["minus the last commit with 2/2 tests passing", false],
        ["earlier commits retain their prior review", true],
        ["2/2 tests passing", true],
      ] as const
    ) {
      const claim = `Reviewed ${range(A)}, 2 commits, ${words}.`;
      for (const item of [scoped(claim), scoped(fits, `- ✅ ${claim}`)]) {
        const result = await check([review(A), item]);
        if (covered) assertEquals(result.scope.awaitingCommits, [D], item.body);
        else assertFull(result, "review-range-unproven", commits, authors, item.body);
      }
    }
    const crossedOut = (text: string) => [
      `~~${text}~~`,
      `~${text}~`,
      `**~~${text}~~**`,
      `<del>${text}</del>`,
      `<s>${text}</s>`,
      `<strike>${text}</strike>`,
    ];
    for (
      const item of [
        scoped(`Reviewed ${whole}.`),
        scoped(`First review of ${whole}. All files serve the issue.`),
        scoped(fits, `- ✅ Range: this review covers the whole pull request, ${whole}.`),
        scoped(fits, `- ✅ I reviewed all three commits from ${whole} because the branch moved.`),
        scoped(fits, `The branch was rebased, so I checked the full PR from ${whole}.`),
        scoped(fits, `Incremental review of ${whole}; earlier commits retain their prior review.`),
        scoped(fits, `- I reviewed the full PR from\n  ${whole}.\n- ✅ Fixed: nothing is skipped.`),
        scoped(fits, `The old trees match; this review covers ${whole} plus integration.`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n\n> Reviewed ${range(A, B)}.`),
        scoped(`Reviewed ${whole}.`, `- ✅ Reviewed ${whole}.`),
        // A fix, or another row, describes the code and its own check.
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ Fixed: the parser never read quotes.`),
        scoped(`Reviewed ${whole}.\n- **Test Plan**: ✅ I did not read the old logs.`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ Fixed: empty pages are skipped only once.`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ Fixed: ~~a missing test~~ the test is there.`),
        // Words about an earlier review, or Josh's request, do not describe this one.
        scoped(
          "The fix covers the items in the last review. Josh explicitly requested this review.",
          `- ✅ Reviewed ${whole}. Review \`6575547623\` still covers the earlier work.\n` +
            `- ✅ The branch was rebased after the review of \`${short(A)}\`.`,
        ),
        scoped(fits, `- ✅ Reviewed the three commits from ${whole}: a merge and one fix.`),
        // The right number of commits, and numbers of anything else.
        ...[
          ", 3 commits total.",
          ", three commits: one by Opus and two by Terra.",
          ". That is three commits.",
          ", covering one repair by Terra.",
          " because one commit was replaced.",
          ". Ran 15 tests in total.",
          ". One commit message has a typo.",
          // Formatting never changes the number.
          ", `3` commits total.",
          ", 3  commits\u00a0total.",
          ", `3 commits` total.",
          ", ``three`` [commits](https://example.com/c).",
          // Code that names no number of commits is not a count.
          ": the `commit` field and the `1` flag.",
          ". The `total` field is 1.",
          // All of the commits, and a share of something else.
          ", 3 of 3 commits reviewed.",
          ", 3/3 commits.",
          ", all three of the three commits.",
          ", `3 small fix commits` by Terra.",
          ", 3 commits, all reviewed.",
          ", 100% of the commits.",
          ", 3/3 of the commits reviewed.",
          ", 3 commits, 100% reviewed.",
          ...backRefs.filter(([, covered]) => covered).map(([tail]) => `, 3 commits. ${tail}`),
          ", tests: 12/14.",
          ": the `50%` width rule.",
          ". 12 of 14 tests passed.",
          ". Opus fixed 2 of 3 findings.",
          // Code and a tilde that crosses nothing out.
          ". `~~text~~` is code.",
          ". It took ~5 minutes for ~3 files.",
        ].map((tail) => scoped(fits, `- ✅ Reviewed ${whole}${tail}`)),
        // A hyphenated word and an issue's title do not narrow the review.
        scoped(
          `Commit \`${short(C)}\` is a read-only check for o/r#7 "Send only to an idle tab".`,
          `- ✅ Reviewed ${whole}.`,
        ),
        // Beside the range, extra checks and sentences about the code take nothing away.
        ...[
          "I rechecked the earlier fixes.",
          "Rechecked all five findings.",
          "Only the guard changed.",
          "Fixed: quotes. Skipped pages now count.",
          "Fixed: quotes. skipped_pages now count.",
          "Fixed: quotes. `_skipped_` stays literal in code.",
          "Fixed: left the index untouched.",
        ].map((extra) => scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ ${extra}`)),
        ...[
          "Only the guard changed.",
          "Only the review_range_guard changed.",
          "Reviewed all three commits.",
          `Reviewed all commits from \`${short(T1)}\` through \`${short(C)}\`.`,
        ].map((scope) => scoped(scope, `- ✅ Reviewed ${whole}.`)),
      ]
    ) {
      const result = await check([review(A, NEON), item]);
      assertEquals([result.scope.awaitingCommits, result.awaiting], [[D], ["Neon"]], item.body);
    }
    for (
      const item of [
        scoped(fits),
        // One commit contradicts a range of three, however it is written and wherever it stands.
        ...[
          ", 1 commit total.",
          ", one commit total.",
          ", a single commit.",
          ", 1 small fix commit by Terra.",
          ", one (1) commit.",
          ", a one-commit update.",
          ", the new commit.",
          ", 1 total.",
          ", total of 1.",
          ", a pair of commits.",
          ", eleven commits.",
          " because the base moved, 1 commit total.",
          ". 1 commit total.",
          ". That is one commit.",
          ". This range has one commit.",
          ".\n- 1 commit total.",
          ".\n- ✅ Commits reviewed: 1.",
          // Formatting never hides the number.
          ", `1` commit total.",
          ", 1  commit total.",
          ", 1\u00a0commit total.",
          ", 1&nbsp;commit total.",
          ", 1\tcommit total.",
          ", `1 commit` total.",
          ", `1` `commit` total.",
          ", ``1`` commit total.",
          ", **`1`** commit total.",
          ", 1 **`commit`** total.",
          ", <b>1</b> commit total.",
          ", <code>1</code> commit total.",
          ", [1](https://example.com/c) commit total.",
          ", 1 <!-- note --> commit total.",
          ", 1 `guard.ts` commit.",
          ", 1 (one) commit.",
          ", a one\u2011commit update.",
          ". That is `1` commit.",
          ". That  is  one  commit.",
          ".\n- ✅ Commits reviewed: `1`.",
          ".\n- ✅ `Commits reviewed: 1`.",
          ", `1 small fix commit` by Terra.",
          ", `1 small` fix commit.",
          ", 1 `small fix commit`.",
          ", `one small, tested fix commit`.",
          ", 1 small, tested fix commit.",
          // The size of the whole range never hides that only a part was read.
          ", 1 of 3 commits reviewed.",
          ", 1/3 commits.",
          ", 1 / 3 commits.",
          ", 1 of the 3 commits.",
          ", 1 out of 3 commits.",
          ", one of three commits.",
          ", `1 of 3 commits` reviewed.",
          ", `1` of `3` commits.",
          ", **1** of 3 commits.",
          ", commit 1 of 3.",
          ", the last of the 3 commits.",
          ", 1 commit reviewed out of 3.",
          ", 1 reviewed of 3 commits.",
          ", 3 commits, 1 reviewed.",
          ", 3 commits, of which one was reviewed.",
          ", 3 commits (1 of them reviewed).",
          ", 33% of the commits.",
          ", ⅓ of the commits.",
          ", ⅓ of the commits reviewed.",
          ", 1/3 of the commits reviewed.",
          ", 3 commits, 33% reviewed.",
          ", 3 commits, 2/2 reviewed.",
          ", 3 commits, 2/2 were reviewed.",
          ", 2/2 of the new commits reviewed.",
          ".\n- ✅ 2/2 of the new commits reviewed.",
          ".\n- ✅ 33% reviewed.",
          ", a third of the commits.",
          ". 1 of 3 commits reviewed.",
          ".\n- ✅ Commits reviewed: 1 of 3.",
          ".\n- ✅ Commits reviewed: 1/3.",
          ".\n- ✅ Commits reviewed: 1 small fix commit.",
          ".\n- ✅ 3 commits, 1 reviewed.",
          ".\n- ✅ Only 1 commit.",
          ".\n- ✅ 1 of 3.",
          ", 1 small, tested `commit`.",
          ", `33% of the commits`.",
        ].map((tail) => scoped(fits, `- ✅ Reviewed ${whole}${tail}`)),
        // A later sentence can refer back to the commits, in the changes or in the Scope row.
        ...backRefs.filter(([, covered]) => !covered).flatMap(([tail]) => [
          scoped(fits, `- ✅ Reviewed ${whole}, 3 commits. ${tail}`),
          scoped(`Reviewed ${whole}, 3 commits. ${tail}`),
        ]),
        scoped("1 commit total.", `- ✅ Reviewed ${whole}.`),
        scoped("1/3 of the commits reviewed.", `- ✅ Reviewed ${whole}.`),
        scoped(`Reviewed ${whole}.\n- **Architecture**: ✅ 1/3 of the commits reviewed.`),
        // A reviewer who crosses out a claim takes it back.
        ...crossedOut(`Reviewed ${whole}.`).flatMap((claim) => [
          scoped(fits, `- ✅ ${claim}`),
          scoped(claim),
          scoped(claim, `- ✅ Reviewed ${whole}.`),
        ]),
        scoped(fits, `- ✅ Reviewed ${whole}, ~~1 commit~~ 3 commits.`),
        scoped(fits, `<del>\n\n- ✅ Reviewed ${whole}.\n\n</del>`),
        scoped(fits, `- ✅ <del>Old note.\n- ✅ Reviewed ${whole}.\n- ✅ End.</del>`),
        scoped(`I did not review ${whole}.`),
        scoped(`It is wrong that I reviewed ${whole}.`),
        scoped(`I reviewed only the tests from ${whole}.`),
        scoped(`Reviewed ${whole}, except the tests.`),
        scoped(`Reviewed ${whole} was the plan.`),
        scoped(`I did not read the tests; I reviewed ${whole}.`),
        scoped(`Still to do. ${whole}.`),
        scoped(`Reviewed ${whole}. I did not read \`${short(B)}\`.`),
        scoped(`Only \`${short(C)}\` was reviewed.`, `- ✅ Reviewed ${whole}.`),
        scoped(`Only \`${short(C)}\` was reviewed.`, `> Reviewed ${whole}.`),
        // The limit can stand in a bullet or a row of its own.
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ I did not review \`${short(B)}\`.`),
        scoped(fits, `- ✅ Only \`${short(C)}\` was reviewed.\n- ✅ Reviewed ${whole}.`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ The tests were not checked.`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ Fixed: quotes. I did not read the tests.`),
        scoped(`Reviewed ${whole}.\n- **Architecture**: ✅ \`${short(B)}\` was not reviewed.`),
        scoped(`Reviewed ${whole}.\n- **Architecture**: ✅ I left out \`${short(B)}\`.`),
        // The order of the words does not matter, in a bullet or in the Scope row.
        ...[
          `I only reviewed \`${short(C)}\`.`,
          `I reviewed \`${short(C)}\` only.`,
          `I left out \`${short(B)}\`.`,
          `I left \`${short(B)}\` out.`,
          `\`${short(B)}\` awaits the next reviewer.`,
          "This review covers just the tests.",
          "Everything was reviewed except the tests.",
          // Reviewers often leave out the "I".
          "Only reviewed the tests.",
          "**Only reviewed the tests.**",
          "Reviewed the tests only.",
          "Mostly reviewed the tests.",
          "Only verified the tests.",
          "Skipped the tests.",
          "_Skipped the tests._",
          "_Skipped_ the tests.",
          "__Skipped__ the tests.",
          // New wording about this review never passes for silence.
          `Incremental review: \`${short(B)}\`..\`${short(C)}\`.`,
          "Incremental review from B through C.",
          "Review limited to the tests.",
          "Review  limited  to the tests.",
          "I reviewed the tests, other  than the last.",
          // The number of commits has to match.
          "Reviewed both commits.",
          "Reviewed all 2 commits.",
          // Emphasis can span sentences.
          "_Skipped the tests. All changes fit the issue._",
          "**All changes fit the issue. Skipped the tests.**",
          // A start or an end that is not a commit ID cannot be checked.
          `Reviewed all commits after \`HEAD~1\` through \`${short(C)}\`.`,
          "Left the tests out.",
          "The tests were skipped.",
          "The code fits; only read the tests.",
          // A plain claim to have read one part is no better.
          "Reviewed the tests.",
          "In this round I reviewed the tests.",
          "First review of the tests.",
          "Reviewed the changes to the tests.",
          "Reviewed all commits by Terra.",
        ].flatMap((limit) => [
          scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ ${limit}`),
          scoped(limit, `- ✅ Reviewed ${whole}.`),
        ]),
        scoped("Checked the tests.", `- ✅ Reviewed ${whole}.`),
        scoped(`Commits \`${short(B)}\` through \`${short(C)}\`.`, `- ✅ Reviewed ${whole}.`),
        scoped(fits, `- ✅ Reviewed the two commits from ${whole}.`),
        scoped(fits, `- ✅ Reviewed the commit from ${whole}.`),
        scoped(fits, `- ✅ Reviewed ${whole}, both commits.`),
        scoped("The tests were reviewed.", `- ✅ Reviewed ${whole}.`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ Fixed: quotes. Skipped the tests.`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ Fixed: quotes. _Skipped the tests._`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ **Fixed: quotes.** _Skipped_ the tests.`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ Fixed: quotes. _I did not read the tests._`),
        scoped(
          `Reviewed all commits after \`${short(B)}\` through \`${short(C)}\`.`,
          `- ✅ Reviewed ${whole}.`,
        ),
        scoped(`First review of the full change from \`${short(T1)}\` through \`${short(C)}\`.`),
        // A second Scope row is never ignored, whichever comes first.
        scoped(`Reviewed ${whole}.\n- **Scope**: ✅ Reviewed Terra's fix from ${whole}.`),
        scoped(`Reviewed Terra's fix from ${whole}.\n- **Scope**: ✅ Reviewed ${whole}.`),
        scoped(`Reviewed ${whole}.\n- **Scope check**: ✅ ${fits}`),
        scoped(`Reviewed ${whole}.\n- **Architecture**: ✅ Reviewed Terra's fix from ${whole}.`),
        // Two claims for the same range disagree about whose work was read.
        scoped(`Reviewed Opus's fix from ${whole}.`, `- ✅ Reviewed ${whole}.`),
        scoped(`Reviewed ${whole}.`, `- ✅ Reviewed Opus's fix from ${whole}.`),
        scoped(fits, `\`\`\`text\nReviewed ${whole}.\n\`\`\``),
        scoped(fits, `<!-- Reviewed ${whole}. -->`),
        scoped(fits, `- The form says "Reviewed ${whole}."`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- ✅ Reviewed ${range(B)}.`),
        scoped(fits, `- ✅ Reviewed ${whole}.\n- I did not review ${range(A)}.`),
        scoped(fits, `- ✅ Reviewed ${range(T1, B)}.`),
        scoped(fits, `- ✅ Reviewed Terra’s changes from ${whole}.`),
        scoped(fits, `- ✅ Reviewed ${range("0123456789abcdef")}.`),
        scoped(`Reviewed ${whole}.`.replaceAll("`", "")),
      ]
    ) {
      const result = await check([review(A, NEON), item]);
      assertFull(result, "review-range-unproven", commits, authors, item.body);
    }
    const named = await check([
      review(A),
      scoped(fits, `- ✅ Reviewed Opus’s fix from ${range(A)}.`),
    ]);
    assertFull(named, "review-range-unproven", commits, authors, "two authors in the range");
    const fixes: [string, string][] = [[A, "Neon"], [B, "Opus"], [C, "Opus"], [D, "Neon"]];
    for (const [author, awaiting] of [["Opus", [D]], ["Terra", commits]] as const) {
      const result = await compare(repo, T1, fixes, [
        review(A),
        scoped(
          `Reviewed ${author}'s fix from ${range(A)}.`,
          `- ✅ Reviewed Opus's fix from ${range(A)}.`,
        ),
      ]);
      assertEquals(result.scope.awaitingCommits, awaiting, author);
    }
    // An unknown name in the claim never matches an unknown author.
    const unknown = await reviewScope(
      ...history(repo, T1, [[A, "Neon"], [B, "Nobody"], [C, "Nobody"], [D, "Neon"]], [
        review(A),
        scoped(fits, `- ✅ Reviewed Nobody's fix from ${range(A)}.`),
      ]),
    );
    assertEquals(unknown.fullReview?.code, "review-range-unproven");

    // The first review read everything up to its commit, unless its own text says otherwise.
    const first = (item: Review) => ({ ...item, submittedAt: "2026-12-28T09:01:00Z" });
    for (
      const scope of [
        fits,
        "Only the guard changed.",
        "Reviewed all three commits.",
        "Reviewed all 3 commits.",
        "Josh explicitly authorized this review.",
        `Reviewed all three commits through \`${short(C)}\`.`,
        `Reviewed the full change at \`${short(C)}\`.`,
        `First review of the full change from \`${short(T1)}\` through \`${short(C)}\`.`,
        `Reviewed all commits after \`${short(T1)}\` through \`${short(C)}\`.`,
        "All commits were reviewed.",
        "_Reviewed all three commits. All changes fit the issue._",
        "_Only the review_range_guard changed. `_skipped_` stays literal in code._",
        `Reviewed all commits through \`${
          short(C)
        }\` because the branch moved after the last review.`,
        "Only the review_range_guard changed.",
        "Checked against the messaging design.",
        "Reviewed all three commits against the PR description and the messaging design.",
        "Limited to the label tool and its tests.",
        "A newer, verified request can add the order.",
      ]
    ) {
      const result = await check([first(scoped(scope))]);
      assertEquals([result.scope.awaitingCommits, result.awaiting], [[D], ["Neon"]], scope);
    }
    for (
      const item of [
        scoped(`I did not review \`${short(A)}\`.`),
        scoped("I only reviewed the tests."),
        scoped("I reviewed the tests only."),
        scoped("Reviewed the tests."),
        scoped("Reviewed everything except the tests."),
        scoped("Only reviewed the tests."),
        scoped("Skipped the tests."),
        scoped("_Skipped the tests._"),
        scoped("_Skipped_ the tests."),
        scoped("__Skipped__ the tests."),
        scoped(`_Skipped \`${short(B)}\`._`),
        scoped("_Skipped the tests. All changes fit the issue._"),
        scoped("__All changes fit the issue. Skipped the tests.__"),
        scoped("The tests were reviewed."),
        scoped("First review, covering the tests."),
        scoped("Reviewed the fix."),
        scoped("Focused on the tests."),
        scoped(`${fits}\n  - I only reviewed the tests.`),
        scoped(`Reviewed all commits through \`${short(B)}\`.`),
        scoped(`Reviewed all commits after \`${short(B)}\` through \`${short(C)}\`.`),
        scoped(`Reviewed all commits since \`${short(B)}\` up to \`${short(C)}\`.`),
        scoped(`Reviewed all commits from \`${short(B)}\` through \`${short(C)}\`.`),
        scoped(`Reviewed all commits after \`${short(A)}\` through \`${short(C)}\`.`),
        scoped(`All commits were reviewed after \`${short(B)}\` through \`${short(C)}\`.`),
        scoped(`Reviewed all commits after \`${short(C)}\`.`),
        scoped(`Reviewed all commits from \`0123456789abcdef\` through \`${short(C)}\`.`),
        // A start or an end that is not a commit ID cannot be checked, wherever it stands.
        ...["HEAD~1", "ABCDEF07", short(B).toUpperCase(), "v1.2"].flatMap((start) => [
          scoped(`Reviewed all commits after \`${start}\` through \`${short(C)}\`.`),
          scoped(`Reviewed all commits, after \`${start}\`, through \`${short(C)}\`.`),
          scoped(`Reviewed all commits through \`${short(C)}\`, starting after \`${start}\`.`),
          scoped(`After \`${start}\`, I reviewed all commits.`),
          scoped(`All commits were reviewed since \`${start}\`.`),
        ]),
        scoped(`Since the last review, I reviewed all commits through \`${short(C)}\`.`),
        scoped("Reviewed all commits through `HEAD~1`."),
        // A statement about the review that is not understood is never read as silence.
        ...[
          `Incremental review: \`${short(B)}\`..\`${short(C)}\`.`,
          `Incremental review: \`${short(B)}..${short(C)}\`.`,
          "Incremental review from B through C.",
          "Incremental pass from B through C.",
          "Review limited to the tests.",
          "This review was limited to the tests.",
          "Scope of this review: the tests.",
          `\`${short(B)}\`..\`${short(C)}\`.`,
          "`HEAD~1..HEAD`.",
          `Commits \`${short(B)}\` through \`${short(C)}\`.`,
          `Everything after \`${short(B)}\`.`,
          "Reviewed both commits.",
          "Reviewed all 2 commits.",
          "All four commits were reviewed.",
          "1 commit total.",
          "`1` commit total.",
          "1  commit total.",
          "1 of 3 commits reviewed.",
          "Reviewed 1/3 commits.",
          "1/3 of the commits reviewed.",
          "33% of the diff.",
          "`1 small fix commit` by Terra.",
          ...crossedOut("Reviewed all three commits."),
          "Coverage: B through C.",
          "Inspection of the tests.",
          // What follows a whole claim can take it back.
          "Reviewed all commits, 2 in total.",
          "Reviewed all changes: the tests.",
          "Reviewed everything; that is, the tests.",
          "Reviewed the full change against `HEAD~1`.",
          `Reviewed the full change against \`${short(B)}\`.`,
          "Reviewed all changes against the last reviewed commit.",
          "For the tests, I reviewed everything.",
          `Reviewed the two commits from ${whole}.`,
        ].map((scope) => scoped(scope)),
        // A longer label is still the Scope row.
        ...["Skipped the tests.", "Review limited to the tests."].map((scope) => {
          const item = scoped(scope);
          return { ...item, body: item.body.replace("**Scope**", "**Scope and criteria**") };
        }),
        scoped(fits, "- ✅ Earlier commits retain their prior review."),
      ]
    ) {
      const result = await check([first(item)]);
      assertFull(result, "review-range-unproven", commits, authors, item.body);
    }

    // The target was merged after the first review, so its start is now an older target commit.
    await repo.branch("target", T1);
    const T2 = await repo.commit("target.txt", "target\n");

    // An exact rebase changes none of this.
    await repo.branch("rebased", T2);
    const moved: [string, string][] = [];
    for (const [commit, author] of pr) {
      await repo.git("cherry-pick", commit);
      moved.push([await repo.git("rev-parse", "HEAD"), author]);
    }
    for (
      const [scope, covered] of [
        ["Reviewed all three commits.", true],
        ["Reviewed both commits.", false],
        [`Reviewed ${whole}, 3 commits total.`, true],
        [`Reviewed ${whole}, 1 commit total.`, false],
        [`Reviewed ${whole}, \`3\` commits total.`, true],
        [`Reviewed ${whole}, \`1\` commit total.`, false],
        [`Reviewed ${whole}, 1  commit total.`, false],
        [`Reviewed ${whole}, a single commit.`, false],
        [`Reviewed ${whole}, 3 of 3 commits reviewed.`, true],
        [`Reviewed ${whole}, 1 of 3 commits reviewed.`, false],
        [`Reviewed ${whole}, 1/3 commits.`, false],
        [`Reviewed ${whole}, 1/3 of the commits reviewed.`, false],
        [`Reviewed ${whole}, 3/3 of the commits reviewed.`, true],
        [`Reviewed ${whole}, 2/2 of the new commits reviewed.`, false],
        [`Reviewed ${whole}, 3/3 of the new commits reviewed.`, true],
        [`Reviewed ${whole}, 3 commits, 2/2 were reviewed.`, false],
        [`Reviewed ${whole}, 3 commits, 3/3 were reviewed.`, true],
        [`Reviewed ${whole}, 3 commits, 12/12 tests were reviewed.`, true],
        [`Reviewed ${whole}, 3 commits, 33% reviewed.`, false],
        [`Reviewed ${whole}, 3 commits, 100% reviewed.`, true],
        [`Reviewed ${whole}, \`1 small fix commit\` by Terra.`, false],
        [`~~Reviewed ${whole}.~~`, false],
        ...backRefs.map(([tail, covered]) =>
          [`Reviewed ${whole}, 3 commits. ${tail}`, covered] as const
        ),
        [`Incremental review: \`${short(B)}\`..\`${short(C)}\`.`, false],
      ] as const
    ) {
      const result = await compare(repo, T2, moved, [first(scoped(scope))], {}, { mergeBase: T2 });
      const ids = moved.map(([id]) => id);
      assertEquals(result.scope.awaitingCommits, covered ? ids.slice(3) : ids, scope);
    }
    // A follow-up that read two commits, and says so or takes one back, in either section.
    for (
      const [words, covered] of [
        ["I read 1 commit.", false],
        ["One commit still needs review.", false],
        ["One commit still needs an independent code review.", false],
        ["the last commit still requires an independent code review.", false],
        ["I'm unsure whether I reviewed both commits.", false],
        ["I can't confirm that I reviewed both commits.", false],
        ["I can’t confirm that I read both commits.", false],
        ["One commit was read.", false],
        ["The other is still pending.", false],
        ["I read both commits.", true],
        ["I reviewed both commits.", true],
        ["I read 2 commits.", true],
        ["I ran 1 test.", true],
      ] as const
    ) {
      const read = `Reviewed ${range(A)}, 2 commits`;
      const inside = words.replace(/\.$/, "");
      // Words about the commits count the same in a sentence of their own and beside the range.
      const claims = [
        `${read}. ${words}`,
        ...(words.includes("test") ? [] : [`${read} (${inside}).`, `${read}; ${inside}.`]),
      ];
      for (
        const item of claims.flatMap((claim) => [scoped(fits, `- ✅ ${claim}`), scoped(claim)])
      ) {
        const reviews = [review(A), item];
        const before = await check(reviews);
        const after = await compare(repo, T2, moved, reviews, {}, { mergeBase: T2 });
        for (
          const [result, ids] of [[before, commits], [
            after,
            moved.map(([id]) => id),
          ]] as const
        ) {
          if (covered) {
            assertEquals(
              [result.scope.awaitingCommits, result.awaiting],
              [[ids[3]], ["Neon"]],
              words,
            );
          } else assertFull(result, "review-range-unproven", [...ids], authors, item.body);
        }
      }
    }
    await repo.branch("merging", B);
    await repo.git("merge", "-q", "--no-ff", "-m", "merge", T2);
    const M = await repo.git("rev-parse", "HEAD");
    for (const [start, covered] of [[T1, true], [A, false]] as const) {
      const result = await compare(
        repo,
        T2,
        [[A, "Neon"], [B, "Neon"], [M, "Terra"]],
        [review(B, ASTRA, 1, start)],
        {},
        { mergeBase: T2 },
      );
      assertEquals(result.scope.awaitingCommits, covered ? [M] : [A, B, M], start);
    }
  }));

Deno.test("a share of the work is read the same way however it is written", () => {
  const [start, end] = ["b136bc66", "7817130e"];
  /** Whether a claim to have read three commits still stands with this text after it. */
  const credited = (tail: string) => {
    const body = signedReview(ASTRA).replace(
      "### Checklist Verification",
      (text) =>
        "### Changes Since Last Review\n\n" +
        `- ✅ Reviewed \`${start}\` (exclusive) through \`${end}\` (inclusive)${tail}\n\n${text}`,
    );
    const range = statedRange(body, end.padEnd(40, "0"));
    return typeof range === "object" && range.counts.every((count) => count === 3);
  };
  const parts = [
    ..."1/3|1 / 3|`1/3`|**1/3**|⅓|1⁄3|¹⁄₃|&frac13;|<sup>1</sup>/<sub>3</sub>|1/3rd".split("|"),
    ..."1 of 3|1 out of 3|1-of-3|one of three|one third|one-third|two-thirds|a third".split("|"),
    ..."33%|33.3%|33 %|33％|~33%|`33%`|33 percent|33 per cent|thirty-three percent".split("|"),
  ];
  const wholes = "3/3|³⁄₃|`3/3`|3 of 3|three of three|100%|100 percent".split("|");
  const places = [
    ", # of the commits.",
    ", # of the commits reviewed.",
    ", # of the commits were read.",
    ", 3 commits, # reviewed.",
    ", # of the new commits.",
    ", # of the new commits reviewed.",
    ", 3 commits, # were reviewed.",
    ", # of the range.",
    ", #.",
    ", 3 commits (#).",
    ".\n- ✅ # of the commits reviewed.",
    ".\n- ✅ # reviewed.",
    ".\n- ✅ Commits reviewed: #.",
  ];
  for (const place of places) {
    for (const part of parts) assertEquals(credited(place.replace("#", part)), false, part + place);
    for (const all of wholes) assertEquals(credited(place.replace("#", all)), true, all + place);
  }
  // The work can stand under other names, and a number of tests or findings is not a share of it.
  for (
    const [tail, covered] of [
      [", 1/3 of this pull request.", false],
      [", 1/3 of the test commits.", false],
      [", 1 of 3 small, tested commits.", false],
      [", 1/3 so far.", false],
      [", 33% review.", false],
      [". Tests ran on 1/3 of the commits.", false],
      [", 1/3 of the tests reviewed.", false],
      [", 2/2 of the commits.", false],
      [", 1 in 3 commits reviewed.", false],
      [", a few reviewed.", false],
      [". 12/14 tests passed.", true],
      [", 2/3 of the findings fixed.", true],
      [", with test coverage at 95%.", true],
      [": the 80% threshold holds.", true],
      [", one third-party fix among them.", true],
      [".\n- ✅ The bar fills 33% of the page.", true],
    ] as const
  ) assertEquals(credited(tail), covered, tail);
  // A complete share gives a total too, and three commits were read. Any words can stand between.
  for (
    const place of [
      ", # of the new commits reviewed.",
      ", # new commits reviewed.",
      ", # of the small, tested commits.",
      ", # of the test commits.",
      ", 3 commits, # were reviewed.",
      ", 3 commits, # have now been reviewed.",
      ", 3 commits, # fully reviewed.",
      ", 3 commits, # of them read.",
      ", 3 commits (#).",
      ", # of the range.",
      ", # of the changes were read.",
      ". # of them.",
      ". # of them were all read.",
      ". # of the new changes covered.",
      ", #.",
      ".\n- ✅ # of the new commits reviewed.",
      ".\n- ✅ Commits with tests: # reviewed.",
    ]
  ) {
    for (
      const [two, three] of [["2/2", "3/3"], ["2 of 2", "3 of 3"], ["two of two", "three of three"]]
    ) {
      assertEquals(credited(place.replace("#", two)), false, two + place);
      assertEquals(credited(place.replace("#", three)), true, three + place);
    }
  }
  for (
    const tail of [
      ", 3 commits, a third were carefully checked.",
      ". A third of them were all read.",
      ". Half of the remaining changes were covered.",
      ". Two thirds of the newly added changes covered.",
      ". 33% of the changes covered.",
      ". 2/2 of the small, tested changes covered.",
      ". All 2/2.",
    ]
  ) assertEquals(credited(tail), false, tail);
  // A sentence that leaves out the noun is about the commits named before it, in the same bullet or
  // the next one. The words around the share never change that.
  for (const before of [". ", ", 3 commits. ", ", 3 commits. All changes fit. ", ".\n- ✅ "]) {
    for (const lead of ["", "Only ", "So far, "]) {
      for (const noun of ["", " of them", " of these", " of those", " of the three"]) {
        for (const verb of [" read.", " got reviewed.", " were all checked.", " so far."]) {
          for (const part of ["33%", "1/3", "a third", "2/2", "two of three"]) {
            const tail = before + lead + part + noun + verb;
            assertEquals(credited(tail), false, tail);
          }
          for (const all of ["3/3", "100%", "three of three"]) {
            const tail = before + all + noun + verb;
            assertEquals(credited(tail), true, tail);
          }
        }
      }
    }
    for (
      const tail of [
        "Two of them.",
        "Only two read.",
        "Some of these were read.",
        "Not all of them read.",
        "The first of these was read.",
        "Only the guard read.",
        "33% of the files read.",
      ]
    ) assertEquals(credited(before + tail), false, before + tail);
    for (
      const tail of [
        "12 tests ran. 12/12 of them passed.",
        "Coverage rose to 95%.",
        "95% of the branches are covered by tests.",
        "Two of them change tests.",
        "Most of the tests are new.",
        "The new check refuses 1 of 70 scripts.",
        "The change is small (+10/-1).",
        "A missing link is found during the final read.",
      ]
    ) assertEquals(credited(before + tail), true, before + tail);
  }
  assertEquals(credited(", 3 commits. 33% covered."), false);
  // Another row can name the commits and then say how much of them was read.
  const row = (words: string) =>
    `.\n\n### Checklist Verification\n\n- **Architecture**: ✅ ${words}`;
  assertEquals(credited(row("It spans 3 commits. Only 33% of them read.")), false);
  assertEquals(credited(row("It spans 3 commits. All three of them were read.")), true);
  // A count of something else says nothing about how many commits were read.
  for (
    const tail of [
      ", 12/12 tests reviewed.",
      ", 12/12 of the new tests were reviewed.",
      ", 12/12 findings checked.",
      ", 3 commits, 5/5 files reviewed.",
      ", 5/5 of the changed files were read.",
      ", 40/40 lines covered.",
      ". 95% covered.",
      ". 95% of the lines covered.",
      ". Half of the tests were rewritten.",
      ", a third review of the same code.",
      ".\n- ✅ 12/12 tests reviewed.",
      ".\n- ✅ Tests: 12/12 reviewed.",
    ]
  ) assertEquals(credited(tail), true, tail);
});

Deno.test("only verified review evidence can shorten a review", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = await disposableRepo(join(root, "repo"));
    const T1 = await repo.commit("base.txt", "base\n");
    await repo.branch("work", T1);
    const A = await repo.commit("a.txt", "a\n"), B = await repo.commit("b.txt", "b\n");
    const pr: [string, string][] = [[A, "Neon"], [B, "Astra"]];
    const good = review(A), bodyDigest = await invocationDigest(good.body);
    const receipt = { reviewer: ASTRA, commit: A, baseTip: T1, baseBranch: "dev", bodyDigest };

    for (
      const [name, options] of Object.entries<Partial<ReviewScopeOptions>>({
        "a matching receipt": { receipts: [{ ...receipt, headBranch: "feature" }] },
        "a target chosen before the review": {
          targetChangedAt: () => Promise.resolve("2026-12-28T09:00:59Z"),
        },
      })
    ) assertEquals((await compare(repo, T1, pr, [good], options)).awaiting, ["Astra"], name);

    // An edited review counts only when a run recorded exactly the text that it has now.
    const edited = { ...good, edited: true };
    const kept = await compare(repo, T1, pr, [edited], { receipts: [receipt] });
    assertEquals(kept.awaiting, ["Astra"]);

    const unsigned = { ...good, body: good.body.replace(/🤖.*$/u, "") };
    const { bodyDigest: _digest, ...undigested } = receipt;
    for (
      const [code, reviews, options = {}, facts = {}] of [
        ["review-history-unavailable", undefined],
        ["review-history-incomplete", undefined, {}, {
          reviewsProblem: "review-history-incomplete",
        }],
        ["prior-review-invalid", [unsigned]],
        ["prior-review-invalid", [review(A, "Codex — GPT-9 Unknown")]],
        ["prior-review-invalid", [edited]],
        ["prior-review-invalid", [edited], { receipts: [undigested] }],
        ["prior-review-not-independent", [edited, review(B, TERRA, 2, A)]],
        ["prior-review-ambiguous", [good, { ...review(A, TERRA), id: "PRR_tie" }]],
        ["compare-unavailable", [good], { compare: () => Promise.reject(new Error("404")) }],
        ["compare-unavailable", [good], { compare: () => Promise.resolve({ status: "ahead" }) }],
        ["target-history-unavailable", [good], {
          targetChangedAt: () => Promise.reject(new Error("offline")),
        }],
        ["target-history-unavailable", [good], {
          targetChangedAt: () => Promise.resolve("yesterday"),
        }],
        ["branch-identity-mismatch", [good], {
          targetChangedAt: () => Promise.resolve("2026-12-28T09:01:00Z"),
        }],
        ["branch-identity-mismatch", [good], { receipts: [{ ...receipt, baseBranch: "main" }] }],
        ["branch-identity-mismatch", [good], { receipts: [{ ...receipt, headBranch: "other" }] }],
        ["receipt-mismatch", [good], { receipts: [{ ...receipt, reviewer: TERRA }] }],
        ["receipt-mismatch", [good], { receipts: [{ ...receipt, commit: B }] }],
        ["receipt-mismatch", [{ ...good, body: `${good.body}\n` }], { receipts: [receipt] }],
        ["receipt-mismatch", [good], { receipts: [receipt, { ...receipt, baseTip: B }] }],
      ] as [
        string,
        Review[] | undefined,
        Partial<ReviewScopeOptions>?,
        Partial<PrAttributionFacts>?,
      ][]
    ) {
      const result = await compare(repo, T1, pr, reviews as Review[], options, facts);
      assertFull(result, code, [A, B]);
    }

    // A failed read of an earlier round could hide work that nobody independent has covered.
    const hidden = await compare(repo, T1, [[A, "Neon"], [B, "Terra"]], [
      review(A, NEON),
      review(B, ASTRA, 2),
    ], {
      compare: (name, start, head) =>
        start === A ? Promise.reject(new Error("offline")) : repo.compare(name, start, head),
    });
    assertFull(hidden, "compare-unavailable", [A, B], ["Neon", "Terra"]);

    // A review from before the target changed earns no credit. A later whole review still counts.
    const changed = { targetChangedAt: () => Promise.resolve("2026-12-28T09:01:30Z") };
    const rounds = [review(A), review(B, NEON, 2, A)];
    assertFull(
      await compare(repo, T1, pr, rounds, changed),
      "prior-review-not-independent",
      [A, B],
    );
    await repo.branch("rewritten", T1);
    const early = await repo.commit("a.txt", "early\n");
    const later = (start?: string) =>
      compare(
        repo,
        T1,
        [[A, "Neon"], [B, "Neon"]],
        [review(early), review(B, ASTRA, 2, start)],
        changed,
        { mergeBase: T1 },
      );
    const whole = await later(T1);
    assertEquals([whole.scope.mode, whole.scope.awaitingCommits], ["ancestor", []]);
    assertFull(await later(), "replay-tree-mismatch", [A, B], ["Neon"]);

    // A review never proves its own independence, and neither does one posted after it.
    const second = review(B, NEON, 2), third = { ...review(B, TERRA, 3) };
    const checking = { commit: B, bodyDigest: await invocationDigest(second.body) };
    const own = await compare(repo, T1, pr, [good, second, third], {
      checking,
      receipts: [receipt, { reviewer: NEON, ...checking }],
    });
    assertEquals([own.scope.priorReview?.id, own.awaiting], ["PRR_1", ["Astra"]]);
    assertFull(
      await compare(repo, T1, pr, [good], { checking }),
      "checked-review-missing",
      [A, B],
    );
    assertFull(
      await compare(repo, T1, pr, [good], { checking: { commit: A, bodyDigest } }),
      "no-prior-review",
      [A, B],
    );

    // Unknown current refs and unknown authors refuse. A wider review cannot settle either.
    for (
      const facts of [
        { head: "HEAD" },
        { baseTip: "dev" },
        { commits: [] },
        { commits: [B, A] },
        { headBranch: undefined },
        { headBranch: "feature..bad" },
        { baseBranch: undefined },
        { baseBranch: "" },
      ]
    ) {
      await assertRejects(
        () => compare(repo, T1, pr, [good], {}, facts),
        Error,
        "current pull request refs",
      );
    }
    for (const [commits, unknown] of [[[[A, "Neon"], [B]], B], [[[A], [B, "Astra"]], A]] as const) {
      await assertRejects(
        () => compare(repo, T1, commits as unknown as [string, string?][], [good]),
        DirectorRefusal,
        unknown.slice(0, 8),
      );
    }
  }));

Deno.test("each surface finds the same remaining changes, and a posted review keeps the judgment", () =>
  withDirectorFixture(async (fixture) => {
    const { repo, T1, T2, B, replay } = await rebasedRepo(fixture.root);
    const [A2, B2, C] = await replay("exact");
    const ref = { repo: REPO, number: 7 }, first = review(B);
    let reviews = [first], headBranch = "feature";
    const facts = (): PrAttributionFacts => ({
      ref,
      head: C,
      headBranch,
      baseBranch: "dev",
      baseTip: T2,
      mergeBase: T2,
      body: `Work\n\n🤖 Work by ${NEON}`,
      commits: [A2, B2, C],
      comments: [{ id: "IC_fix", body: `Fix\n\n🤖 Fixed by ${ASTRA}` }],
      reviews,
    });
    const source: PrAttributionSource = {
      read: () => Promise.resolve(facts()),
      label,
      compare: repo.compare,
      targetChangedAt: () => Promise.resolve(undefined),
      gitDir: () => repo.dir,
    };
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const claude = new ClaudeSession(fixture, SESSION_B);
    await claude.start("prs web-jam-tools");
    // An Antigravity session has no Director run. It calls the comparison directly.
    const expected = await compare(
      repo,
      T2,
      [[A2, "Neon"], [B2, "Neon"], [C, "Astra"]],
      reviews,
      {},
      facts(),
    );
    assertEquals([expected.scope.mode, expected.awaiting], ["rebased", ["Astra"]]);

    for (
      const [surface, options] of Object.entries({
        codex: fixture.options(SESSION_A),
        claude: claude.options({ stateDir: join(fixture.root, "state-claude") }),
      })
    ) {
      reviews = [first];
      const { runId } = await startRun({ kind: "prs", repository: REPO, goal: "PRs" }, options);
      await trackPullRequest(runId, REPO, C, T2, options);
      const { digest, facts: shown } = await challengePrAttribution(runId, ref, options, source);
      assertEquals(Object.hasOwn(shown, "reviews"), false, "the challenge stays short");
      await attestPrAttribution(
        runId,
        ref,
        {
          digest,
          contributors: [
            { commit: A2, source: "body", model: "Neon" },
            { commit: B2, source: "body", model: "Neon" },
            { commit: C, source: "comment:IC_fix", model: "Astra" },
          ],
        },
        options,
        source,
      );
      const read = (checking?: Parameters<typeof assessedAwaitingReview>[4]) =>
        assessedAwaitingReview(runId, ref, options, source, checking);
      assertEquals(await read(), expected, surface);

      // Neon posts the next review. The judgment stands, and Neon's post cannot set its own range.
      const posted = review(C, NEON, 2, B2), bodyDigest = await invocationDigest(posted.body);
      reviews = [first, posted];
      assertEquals((await read()).scope.awaitingCommits, [], surface);
      assertEquals(await read({ commit: C, bodyDigest }), expected, surface);
      // Repairs, transfers and today's review rules still see everyone who contributed.
      const details = await assessedPrDetails(runId, ref, options, source);
      assertEquals(details.contributors, ["Neon", "Astra"], surface);

      // The run's own record of the first review has to agree with GitHub.
      const saved = await readRun(runId, options);
      if (!("record" in saved)) throw new Error("The run is missing");
      const post = {
        key: `pr:${REPO}#7`,
        handoffId: "first",
        sessionId: "reviewer",
        reviewer: ASTRA,
        head: B,
        baseBranch: "dev",
        baseTip: T1,
        bodyDigest: await invocationDigest(first.body),
        status: "posted" as const,
      };
      // The handoff that posted it names its source branch, which has to be the current one.
      const postedFrom = (headBranch: string) =>
        saveRecord({
          ...saved.record,
          reviewPosts: [post],
          assignments: [{
            key: post.key,
            repository: REPO,
            number: 7,
            targetKind: "pr",
            skill: "pr-review",
            worker: {
              tool: "codex",
              model: "gpt-6.3-astra",
              effort: "high",
              sessionRef: post.sessionId,
            },
            status: "completed",
            handoffs: [{
              id: post.handoffId,
              intendedAt: "2026-12-28T09:00:00Z",
              outcome: {
                status: "dispatched",
                recordedAt: "2026-12-28T09:01:00Z",
                reason: "Posted",
                reportedModel: "gpt-6.3-astra",
                sessionRef: post.sessionId,
              },
            }],
            pullRequest: { number: 7 },
            prAction: {
              head: B,
              headBranch,
              baseBranch: "dev",
              baseTip: T1,
              promptDigest: "f".repeat(64),
              worktree: "/tmp/pr-review-7",
              worktreeDigest: "e".repeat(64),
              action: "review",
              reviewer: "Astra",
            },
          }],
        }, options);
      await postedFrom("other");
      const moved = await read({ commit: C, bodyDigest });
      assertEquals(moved.scope.fullReview?.code, "branch-identity-mismatch", surface);
      await postedFrom("feature");
      assertEquals(await read({ commit: C, bodyDigest }), expected, surface);
      reviews = [{ ...first, body: signedReview(TERRA) }, posted];
      assertEquals((await read()).scope.fullReview?.code, "receipt-mismatch", surface);

      // The same commits on another source branch have to be judged again.
      headBranch = "renamed";
      await assertRejects(() => read(), Error, "PR attribution evidence changed", surface);
      headBranch = "feature";

      // A source that cannot read GitHub never shortens a review.
      const { compare: _compare, targetChangedAt: _changed, ...limited } = source;
      reviews = [first];
      const full = await assessedAwaitingReview(runId, ref, options, limited);
      assertEquals(full.scope.fullReview?.code, "target-history-unavailable", surface);
    }
  }));

Deno.test("words about unread commits count the same in every section", () => {
  const [start, end] = ["b136bc66", "7817130e"];
  const claim = `Reviewed \`${start}\` (exclusive) through \`${end}\` (inclusive), 3 commits.`;
  const body = (changes: string, scope = "All changes fit.", other = "It fits the design.") =>
    signedReview(ASTRA).replace(
      "### Checklist Verification",
      (text) => `### Changes Since Last Review\n\n${changes}\n\n${text}`,
    ).replace(
      "- **Mergeability**: ✅ Clean.",
      (text) => `${text}\n- **Scope**: ✅ ${scope}\n- **Architecture**: ✅ ${other}`,
    );
  const inside = (words: string) => words.replace(/\.$/, "");
  const beside = (text: string) => body(`- ✅ ${inside(claim)}${text}.`);
  const sections: Record<string, (words: string) => string> = {
    "in brackets after the range": (words) => beside(` (${inside(words)})`),
    "after a comma": (words) => beside(`, ${inside(words)}`),
    "after a semicolon": (words) => beside(`; ${inside(words)}`),
    "after a dash": (words) => beside(` — ${inside(words)}`),
    "the Scope row's own brackets": (words) =>
      body("- ✅ Nothing else.", `${inside(claim)} (${inside(words)}).`),
    "before the claim": (words) => body(`- ✅ ${inside(words)}; I r${claim.slice(1)}`),
    "after the range": (words) => body(`- ✅ ${claim} ${words}`),
    "a bullet of its own": (words) => body(`- ✅ ${claim}\n- ✅ ${words}`),
    "a fixed finding": (words) => body(`- ✅ ${claim}\n- ✅ Fixed: quotes. ${words}`),
    "the Scope row": (words) => body(`- ✅ ${claim}`, words),
    "the Scope row's own range": (words) => body("- ✅ Nothing else.", `${claim} ${words}`),
    "another row": (words) => body(`- ✅ ${claim}`, undefined, words),
  };
  const credited = (text: string) => {
    const range = statedRange(text, end.padEnd(40, "0"));
    return typeof range === "object" && range.counts.every((count) => count === 3);
  };
  const check = (expected: boolean, words: string[], names = Object.keys(sections)) => {
    for (const name of names) {
      for (const text of words) {
        assertEquals(credited(sections[name](text)), expected, `${name}: ${text}`);
      }
    }
  };
  const some = ["one commit", "1 commit", "the second commit", "Opus's commit", "the other commit"];
  const first = (text: string) => text[0].toUpperCase() + text.slice(1);
  for (const commits of some) {
    check(false, [
      `I read ${commits}.`,
      `Read ${commits}.`,
      `I looked at ${commits}.`,
      `I read ${commits} in this range.`,
      `I still need to read ${commits}.`,
      `I will review ${commits} tomorrow.`,
      `Still to review: ${commits}.`,
      `That leaves ${commits}.`,
      ...[
        "was read",
        "still needs review",
        "needs another look",
        "still needs an independent code review",
        "awaits a second model's security review",
        "has no independent code review",
        "is awaiting somebody else's approval",
        "awaits review",
        "is pending",
        "is left",
        "remains unread",
        "has yet to be read",
        "was skipped",
        "wasn't opened",
        "should still be reviewed",
        "is outside this review",
      ].map((state) => `${first(commits)} ${state}.`),
    ]);
  }
  check(false, [
    "Two commits still need review.",
    "Two commits are pending.",
    "I read two commits.",
    "One still needs review.",
    "Another needs review.",
    "I read the first.",
    "I read some of them.",
    "The last one awaits review.",
    "One still needs an independent code review.",
    "I read one commit since the earlier review.",
    "An independent code review of one commit is still needed.",
    "The review stopped before one commit.",
  ]);
  // A complete count inside a doubtful sentence proves nothing.
  const complete = [
    "I reviewed all three commits",
    "I read 3 commits",
    "all three commits were read",
  ];
  check(
    false,
    [
      "I can't confirm that #.",
      "I can’t confirm that #.",
      "I'm not sure that #.",
      "It is unclear whether #.",
      "I think #.",
      "Perhaps #.",
      "#, as far as I can tell.",
      "Nobody can say that #.",
      "Terra says #.",
    ].flatMap((text) => complete.map((words) => first(text.replace("#", words)))),
  );
  check(false, [
    "I partly read all three commits.",
    "I hardly read 3 commits.",
    "All three commits were never read.",
  ]);
  // Without the noun, other bullets and rows can mean their own tests or findings.
  check(false, ["The second is pending.", "I read one.", "Two are left.", "I read both."], [
    "in brackets after the range",
    "after a comma",
    "after a semicolon",
    "after a dash",
    "before the claim",
    "after the range",
    "a bullet of its own",
    "the Scope row",
  ]);
  // Beside the range, words about the reviewer have to say plainly that the commits were read.
  const besideRange = ["in brackets after the range", "after a comma", "after a semicolon"];
  check(false, [
    "I skimmed the last commit",
    "I trusted Opus on the second commit",
    "my notes on the last commit are missing",
    "I'm unsure about the last commit",
    "maybe",
    "TBC",
    "in part",
    "one of them is out of scope",
    "the last one got a quick glance",
    "minus the last commit",
    "Opus vouched for all three commits",
    "please read all three commits",
    "subject to a second review",
    "if I recall correctly",
    "the last commit is unverified",
  ], [...besideRange, "after a dash"]);
  check(true, [
    "one fix by Opus",
    "a merge of `dev` and two fixes by Terra",
    "because the rebase replaced the commit covered by review `6575361271`",
    "earlier commits retain their prior review",
    "the rebased Opus repairs",
    "covering two repairs by Claude Opus 5.6",
    "plus integration with current `origin/dev`",
    "I read all three commits",
    "I reviewed all three commits; earlier commits retain their prior review",
  ], besideRange);
  check(true, [
    "I read 3 commits.",
    "I read all three commits.",
    "I read all the commits.",
    "Three commits were read.",
    "I read 3 commits in this range.",
    "I reviewed all three commits.",
    "I have carefully read 3 commits.",
    "In this round, I read all three commits.",
  ]);
  // A rebase, an earlier review, a reason or a count never excuses an exclusion beside it.
  const leftOut = [
    "the first commit is out of scope",
    "the first commit is out of scope for me",
    "the first commit is out of scope for this review after the rebase",
    "the last commit is outside this review",
    "the first of them is out of scope",
    "minus the last commit",
    "the older commit is out of scope",
    "the earlier of the three commits is out of scope",
    "I read the second commit",
    "I took the last commit on trust",
  ];
  const alongside = [
    "",
    " after the rebase",
    " since the earlier review",
    " as in the previous review",
    " with 2/2 tests passing",
    ", with 2/2 tests passing",
    " and 100% of tests passing",
    " because the branch moved",
  ];
  check(
    false,
    leftOut.flatMap((words) => alongside.map((more) => first(`${words}${more}.`))),
    [...besideRange, "after a dash", "the Scope row's own brackets", "before the claim"],
  );
  check(
    false,
    leftOut.filter((words) => !words.includes("of them")).flatMap((words) =>
      alongside.map((more) => first(`${words}${more}.`))
    ),
    ["after the range", "a bullet of its own", "a fixed finding", "the Scope row", "another row"],
  );
  check(false, [
    "because the branch moved, minus the last commit",
    "because the branch moved, the first commit is out of scope",
    "because the rebase moved it and Terra has the first commit",
    "because the rebase left the first commit to Terra",
    "because Terra took the first commit",
    "because I read the first commit before the rebase",
    "after the rebase, minus the last commit",
    "the first commit was for Terra after the rebase",
    "2/2 tests passing on the first commit",
    "2/2 tests passing minus the last commit",
    "one fix by Opus minus Terra's commit",
    "earlier commits retain their prior review, minus the last commit",
    "earlier commits and the first one retain their prior review",
  ], [...besideRange, "after a dash"]);
  check(true, [
    "2/2 tests passing",
    "with 12/12 tests passed",
    "100% of tests passing",
    "3/3 commits reviewed",
    "after the rebase onto `dev`",
    "because the branch moved",
    "because the branch moved, with 2/2 tests passing",
    "because the branch was rebased onto `dev` after the `f6110d55` review",
    "because the rebase replaced `20b6d241`, the head covered by Astra’s December 28 review",
    "because two rebases replaced `dc97c99b`, the commit Neon approved",
    "earlier commits keep their previous review through Astra review `6586221150`",
    "earlier commits through `676a147b` retain their prior review",
  ], [...besideRange, "after a dash"]);
  // None of this says how much was read.
  check(true, [
    "I ran 1 test.",
    "One commit adds a guard.",
    "Neon wrote the first commit.",
    "Earlier commits retain their prior review.",
    "Earlier commits are outside it and keep their previous review.",
    "The rebase replaced the first commit, so its review no longer covers the head.",
    "All seven earlier commits replayed exactly.",
    "The last commit merges `dev`.",
    "“One commit still needs review” now requires full review.",
    "The previous examples now require full review.",
    "I checked that the guard does not delete files.",
    "Edited reviews require matching text, commit and signer evidence.",
    "Astra review `6583508560` covered Terra's commits.",
  ], ["after the range", "a bullet of its own"]);
  check(true, [
    "It is blocked because a draft is pending review.",
    "The suite passed at the PR head commit.",
    "First review, so it covers all three commits.",
    "All jobs passed (checked last, after the content).",
    "Two commits fall outside the issue.",
    "The rebase resolved it, leaving one clean commit.",
  ], ["another row"]);
});

type RepairFixture = Awaited<ReturnType<typeof repairFixture>>;

const verify = (fixture: RepairFixture, dependencies: RepairDependencies = {}) =>
  verifyRepairs(
    fixture.pr,
    fixture.from,
    {
      read: githubRepairSource(fixture.read).read,
      label: (author) =>
        author.endsWith("Nobody")
          ? Promise.reject(new Error("Not on the roster"))
          : Promise.resolve(author.split(" — ")[1]),
    },
    fixture.options,
    { runs: () => Promise.resolve([]), ...dependencies },
  );

/** The result in one line: every author and route, or the first check that failed and where. */
const verdict = (result: RepairSequence) =>
  result.verified
    ? result.repairs.map(({ author, route }) => `${author}, ${route}`)
    : `${result.gap.check} ${result.gap.kind} at ${
      result.gap.update?.after.slice(0, 8) ?? "no update"
    }: ${result.gap.reason}`;

const addsLine = (name: string) => ({ commit }: Pick<RepairFixture, "commit">) =>
  commit(name, `${name}\n`);

for (const [tool, newAuthor] of Object.entries(REPAIR_AUTHORS)) {
  Deno.test(`${tool}: every later repair is matched to its author, in order`, () =>
    withDirectorFixture(async (fx) => {
      const author = await newAuthor(fx), fixture = await repairFixture(fx, author);
      const { git, from } = fixture;
      const pushed = await fixture.publish("direct", addsLine("second.txt"));
      const moved = await fixture.publish("helper", async (repo) => {
        await rebase(repo);
        await repo.commit("third.txt", "third\n");
      });
      const again = await fixture.publish("retried comment", rebase);
      const before = await Promise.all([
        git("for-each-ref"),
        git("count-objects", "-v"),
        Deno.readTextFile(author.path),
      ]);

      const result = await verify(fixture);

      const own = `${author.signature}, guarded`;
      assertEquals(verdict(result), [own, own, own]);
      if (!result.verified) return;
      const [first, second, third] = result.repairs;
      assertEquals([result.from, result.head], [from, again.after]);
      assertEquals(
        result.repairs.map(({ before, after, kind, comment }) => [before, after, kind, comment]),
        [
          [from, pushed.after, "push", "IC_1"],
          [pushed.after, moved.after, "rewrite", "IC_2"],
          [moved.after, again.after, "rewrite", "IC_3"],
        ],
      );
      // Moved commits stay with the authors who wrote them. Only new ones belong to the repair.
      assertEquals([first.added, first.replayed], [[pushed.after], []]);
      assertEquals([second.added, second.replayed.length], [[moved.after], 3]);
      assertEquals(second.replayed.map(({ from }) => from).slice(1), [from, pushed.after]);
      assertEquals([third.added, third.replayed.length, third.adjusted], [[], 4, []]);
      assertMatch(third.evidence, new RegExp(SESSION_B));
      // Nothing that was read has changed.
      assertEquals(
        await Promise.all([
          git("for-each-ref"),
          git("count-objects", "-v"),
          Deno.readTextFile(author.path),
        ]),
        before,
      );
      // The same evidence gives the same digest, and a later comment gives another.
      const digest = async () => {
        const result = await verify(fixture);
        return result.verified && result.digest;
      };
      assertEquals(await digest(), result.digest);
      await fixture.trial(
        () => fixture.github.comments.push({ ...pushed.comment, id: "IC_9", body: "Thanks" }),
        async () => assertNotEquals(await digest(), result.digest),
      );
    }));

  Deno.test(`${tool}: one missing or conflicting fact about a push holds it`, () =>
    withDirectorFixture(async (fx) => {
      const author = await newAuthor(fx), fixture = await repairFixture(fx, author);
      const first = await fixture.publish("direct", addsLine("second.txt"));
      const second = await fixture.publish("helper", rebase);
      const third = await fixture.publish("retried comment", rebase);
      const { github } = fixture, own = `${author.signature}, guarded`;
      const [one, two, three] = [first, second, third].map(({ after }) => after.slice(0, 8));
      const near = ({ at }: { at: number }, output = "") => ({
        start: at * 1000 - 3_000,
        end: at * 1000 + 5_000,
        cwd: REPAIR_FOLDER,
        output,
      });
      const push = "deno task push --repo-dir " + REPAIR_FOLDER;
      const other = "feature/other";

      const trials: Array<[string, () => unknown, string]> = [
        [
          "the result names another commit",
          () => fixture.rewriteSession(`..${one}`, "..0123abcd"),
          `session missing at ${one}: no ${tool} session shows the command that pushed`,
        ],
        [
          "the result starts from another commit",
          () => fixture.rewriteSession(fixture.from.slice(0, 8) + "..", "0123abcd.."),
          `session missing at ${one}: no ${tool} session shows the command that pushed`,
        ],
        [
          "the result names another branch",
          () => fixture.rewriteSession(`HEAD -> ${fixture.pr.headBranch}`, `HEAD -> ${other}`),
          `session missing at ${one}: no ${tool} session shows the command that pushed`,
        ],
        [
          "the result names another repository",
          () =>
            fixture.rewriteSession(
              "To https://github.com/WebJamApps/web-jam-tools",
              "To https://github.com/WebJamApps/web-jam-back",
            ),
          `session missing at ${one}: no ${tool} session shows the command that pushed`,
        ],
        [
          "another push ran at the same time",
          () => author.ran(push, near(first)),
          `session conflict at ${one}: two commands in the session could both have pushed`,
        ],
        [
          "an unguarded push ran instead",
          () =>
            fixture.rewriteSession(
              /deno task --config \S+ push --repo-dir \/tmp\/fix-pr-7 --fix-comment \S+?(?=["\\])/,
              `git push origin HEAD:${fixture.pr.headBranch}`,
            ),
          `session conflict at ${one}: the session did not use only the guarded push`,
        ],
        [
          "the command that pushed failed",
          () => fixture.rewriteSession(...failure[tool]),
          `session conflict at ${one}: the command that pushed this commit did not succeed`,
        ],
        [
          "the terminal helper worked in another repository",
          () => fixture.rewriteSession("web-jam-tools worktree add", "web-jam-back worktree add"),
          `session conflict at ${two}: the session does not show which repository`,
        ],
        [
          "the terminal helper returned a failure",
          () => fixture.rewriteSession("push task exited 0", "push task exited 1"),
          `session conflict at ${two}: the session does not show that its push published`,
        ],
        [
          "the terminal helper worked on another pull request",
          () => fixture.rewriteSession("webjam-fix-pr-pane 7", "webjam-fix-pr-pane 8"),
          `session missing at ${two}: no ${tool} session shows the command that pushed`,
        ],
        [
          "the retried comment went to another pull request",
          () => fixture.rewriteSession("--pr 7 --body-file", "--pr 8 --body-file"),
          `session conflict at ${three}: the session does not show that it posted a fix comment`,
        ],
        [
          "the comment was posted at another time",
          () => github.comments[2].createdAt = new Date(third.at * 1000 + 90_000).toISOString(),
          `session conflict at ${three}: the session did not post the signed comment`,
        ],
        [
          "Git fetched the commit and has no push",
          async () => {
            const text = await Deno.readTextFile(fixture.reflog), rows = text.trimEnd().split("\n");
            rows[1] = rows[1].replace("update by push", "fetch origin: forced-update");
            await Deno.writeTextFile(fixture.reflog, rows.join("\n") + "\n");
          },
          `git-record missing at ${two}: Git on this computer fetched ${two}`,
        ],
        [
          "Git's push was at another time",
          () => github.activity[1].timestamp = new Date(second.at * 1000 - 65_000).toISOString(),
          `git-record conflict at ${two}: Git's time for this push does not match GitHub's`,
        ],
        [
          "only the signature names the author",
          () => Deno.writeTextFile(author.path, ""),
          `session missing at ${one}: no ${tool} session shows the command that pushed`,
        ],
        [
          "the signature names another model of the same tool",
          () => {
            const { [tool]: signed } = {
              Codex: "Codex — GPT-6.1 Terra",
              "Claude Code": "Claude Code — Sonnet 5.6",
              agy: "agy — Gemini Helium",
            } as Record<string, string>;
            github.comments[0].body = github.comments[0].body.replace(author.signature, signed);
          },
          `session conflict at ${one}: neither the session that pushed nor its helper`,
        ],
        [
          "the session is still working on the repair",
          () =>
            Deno.writeTextFile(author.path, unfinished[tool](`cd ${REPAIR_FOLDER} && deno test`), {
              append: true,
            }),
          `session conflict at ${one}: the session that pushed is still working on this repair`,
        ],
      ];
      assertEquals(verdict(await verify(fixture)), [own, own, own]);
      for (const [name, change, expected] of trials) {
        const found = await fixture.trial(change, async () => verdict(await verify(fixture)));
        assertStringIncludes(String(found), expected, name);
      }
      assertEquals(verdict(await verify(fixture)), [own, own, own], "every trial was undone");
    }));
}

/** How each tool records that the first command of a session failed. */
const failure: Record<string, [string, string]> = {
  Codex: ['"status":"completed","exit_code":0', '"status":"failed","exit_code":1'],
  "Claude Code": ['"tool_use_id":"toolu_past1",', '"tool_use_id":"toolu_past1","is_error":true,'],
  agy: ["exited with code 0", "exited with code 1"],
};

/** A command that has started and has no result yet, as each tool records it. */
const unfinished: Record<string, (command: string) => string> = {
  Codex: (input) =>
    JSON.stringify({
      type: "response_item",
      payload: { type: "custom_tool_call", call_id: "open", name: "exec", input },
    }) + "\n",
  "Claude Code": (command) =>
    JSON.stringify({
      type: "assistant",
      sessionId: SESSION_B,
      uuid: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      isSidechain: false,
      message: {
        role: "assistant",
        model: OPUS_MODEL,
        content: [{ type: "tool_use", id: "toolu_open", name: "Bash", input: { command } }],
      },
    }) + "\n",
  agy: (CommandLine) =>
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      step_index: 900,
      created_at: new Date().toISOString(),
      model: "gemini-4-neon-high",
      tool_calls: [{ name: "run_command", args: { CommandLine } }],
    }) + "\n",
};

/** A session's own fixture with one repair of each kind that a trial can change. */
const withRepairs = (
  test: (fixture: RepairFixture, fx: DirectorFixture, author: RepairAuthor) => Promise<void>,
  tool = "Codex",
) =>
  withDirectorFixture(async (fx) => {
    const author = await REPAIR_AUTHORS[tool](fx);
    await test(await repairFixture(fx, author), fx, author);
  });

Deno.test("one missing or conflicting fact on GitHub or this computer holds the update", () =>
  withRepairs(async (fixture, fx, author) => {
    const first = await fixture.publish("direct", addsLine("second.txt"));
    const second = await fixture.publish("direct", rebase);
    const { github, git, pr } = fixture, own = `${author.signature}, guarded`;
    const [one, two] = [first, second].map(({ after }) => after.slice(0, 8));
    const edit = (index: number, change: (body: string) => string) =>
      github.comments[index].body = change(github.comments[index].body);
    const path = fx.sessionPath(SESSION_C);
    const copySession = async (change: (text: string) => string) =>
      await Deno.writeTextFile(
        path,
        change((await Deno.readTextFile(author.path)).replaceAll(SESSION_B, SESSION_C)),
      );
    const trials: Array<[string, () => unknown, string | string[]]> = [
      [
        "an update is missing from the middle",
        () => github.activity.splice(1, 1),
        `history missing at no update: GitHub's branch history has no update from ${
          fixture.from.slice(0, 8)
        } to ${one}`,
      ],
      [
        "the newest update is missing",
        () => github.activity.shift(),
        `history missing at no update: GitHub's branch history ends at ${one}`,
      ],
      [
        "the saved commit was never on the branch",
        () => github.activity.pop(),
        "history missing at no update: GitHub's branch history does not hold",
      ],
      [
        "the branch was deleted and made again",
        () => github.activity[0].activity_type = "branch_creation",
        "history conflict at no update: the branch was not only pushed to",
      ],
      [
        "GitHub calls the rewrite an ordinary push",
        () => github.activity[0].activity_type = "push",
        `history conflict at ${two}: GitHub calls a rewritten branch an ordinary push`,
      ],
      [
        "nobody signed a comment",
        () => github.comments.shift(),
        `comment missing at ${one}: no signed fix comment names ${one}`,
      ],
      [
        "the comment names another commit",
        () => edit(0, (body) => body.replace(first.after, "0123456789".repeat(4))),
        `comment missing at ${one}: no signed fix comment names ${one}`,
      ],
      [
        "the comment is there twice",
        () => github.comments.push({ ...github.comments[1], id: "IC_again" }),
        `comment conflict at ${two}: two signed fix comments name ${two}`,
      ],
      [
        "the comment was edited",
        () => github.comments[0].includesCreatedEdit = true,
        `comment conflict at ${one}: the signed fix comment was edited`,
      ],
      [
        "a stranger wrote the comment",
        () => github.comments[0].authorAssociation = "NONE",
        `comment missing at ${one}: no signed fix comment names ${one}`,
      ],
      [
        "the comment came before the push",
        () => github.comments[1].createdAt = github.comments[0].createdAt,
        `comment conflict at ${two}: the signed fix comment is older than the push`,
      ],
      [
        "a unique short ID names the commit",
        () => edit(0, (body) => body.replace(first.after, first.after.slice(0, 9))),
        [own, own],
      ],
      [
        "the signature names no known model",
        () => edit(0, (body) => body.replace(author.signature, "Codex — Nobody")),
        `comment conflict at ${one}: the signature names no model on the author roster`,
      ],
      [
        "GitHub does not answer in time",
        () => github.respond = (asked) => asked.includes("/activity?") ? timeout : undefined,
        "github unreadable at no update: GitHub's evidence for this pull request cannot be read",
      ],
      [
        "the target branch cannot be read",
        () => github.respond = (asked) => asked.endsWith("/commits/dev") ? timeout : undefined,
        "target-branch unreadable at no update: the target branch cannot be compared",
      ],
      [
        "a session that names the repair cannot be read",
        () =>
          Deno.writeTextFile(author.path, `{"type":"item_completed" fix-pr/7\n`, { append: true }),
        `session unreadable at ${one}: a Codex session for this repair cannot be read`,
      ],
      [
        "two sessions show the same push",
        () => copySession((text) => text),
        `session conflict at ${one}: two sessions could both have pushed this commit`,
      ],
      [
        "another session ran a push that shows no result",
        () => copySession((text) => text.replaceAll(" -> ", " to ")),
        `session conflict at ${one}: `,
      ],
      [
        "the repair branch has a commit that was not published",
        async () => {
          const tree = await git("rev-parse", "HEAD^{tree}");
          await git("branch", "fix-pr/7", await git("commit-tree", tree, "-p", "HEAD", "-m", "x"));
        },
        "local-work conflict at no update: the local branch fix-pr/7 holds commits",
      ],
      [
        "the checkout has an unsaved change",
        () => Deno.writeTextFile(join(fixture.dir, "unsaved.txt"), "later\n"),
        `local-work conflict at no update: the checkout ${fixture.dir} holds unpublished work`,
      ],
      [
        "a commit of this repair is not on this computer",
        () => git("pack-refs", "--all").then(() => fixture.removeObject(first.after)).then(keep),
        "changes unreadable at no update: ",
      ],
    ];
    let restore: (() => Promise<void>) | undefined;
    function keep(undo: () => Promise<void>) {
      restore = undo;
    }
    assertEquals(verdict(await verify(fixture)), [own, own]);
    for (const [name, change, expected] of trials) {
      const found = await fixture.trial(change, async () => verdict(await verify(fixture)));
      await restore?.();
      restore = undefined;
      await Deno.remove(path).catch(() => {});
      await Deno.remove(join(fixture.dir, "unsaved.txt")).catch(() => {});
      if ((await git("branch", "--list", "fix-pr/7")) !== "") await git("branch", "-D", "fix-pr/7");
      if (Array.isArray(expected)) assertEquals(found, expected, name);
      else assertStringIncludes(String(found), expected, name);
    }
    assertEquals(verdict(await verify(fixture)), [own, own], "every trial was undone");

    // The pull request has to be the one that was saved, and the commit has to be on it.
    for (
      const changed of [
        { head: first.after },
        { headBranch: "feature/other" },
        { baseBranch: "main" },
        { headRepository: "WebJamApps/web-jam-back" },
      ]
    ) {
      const result = await verify({ ...fixture, pr: { ...pr, ...changed } });
      assertMatch(String(verdict(result)), /^github (?:conflict|changed) at no update/);
    }
    assertEquals(verdict(await verify({ ...fixture, from: second.after })), []);
    assertStringIncludes(
      String(verdict(await verify({ ...fixture, from: "0".repeat(40) }))),
      "history missing",
    );
  }));

const timeout = { code: 1, stdout: "" };

Deno.test("evidence that moves while it is read is read again, then held", () =>
  withRepairs(async (fixture, _fx, author) => {
    await fixture.publish("direct", addsLine("second.txt"));
    const { github } = fixture;
    const later = { ...github.comments[0], body: "Thanks", createdAt: new Date().toISOString() };
    let reads = 0;
    const arrivesOn = (...numbers: number[]) => () => {
      reads = 0;
      github.respond = (path) => {
        if (path === "pr view" && numbers.includes(++reads)) {
          github.comments.push({ ...later, id: `IC_later${reads}` });
        }
        return undefined;
      };
    };
    const check = async () => verdict(await verify(fixture));
    assertEquals(await fixture.trial(arrivesOn(2), check), [`${author.signature}, guarded`]);
    assertEquals(reads, 3, "one change is read again");
    assertEquals(
      await fixture.trial(arrivesOn(2, 3), check),
      "github changed at no update: the evidence changed while it was being read",
    );
  }));

for (const tool of Object.keys(REPAIR_AUTHORS)) {
  Deno.test(`${tool}: a repair that starts again between the two reads is held`, () =>
    withRepairs(async (fixture, _fx, author) => {
      await fixture.publish("direct", addsLine("second.txt"));
      const own = [`${author.signature}, guarded`];
      /** Do something while GitHub answers one of the reads. */
      const during = (read: number, change: () => void) => () => {
        let reads = 0;
        fixture.github.respond = (path) => {
          if (path === "pr view" && ++reads === read) change();
          return undefined;
        };
      };
      const check = async () => verdict(await verify(fixture));
      const resumes = () =>
        Deno.writeTextFileSync(author.path, unfinished[tool](`cd ${REPAIR_FOLDER} && deno test`), {
          append: true,
        });
      const held = /^session conflict at \w+: the session that pushed is still working/;
      for (const read of [1, 2]) {
        assertMatch(
          String(await fixture.trial(during(read, resumes), check)),
          held,
          `a session that resumes during read ${read}`,
        );
      }
      assertEquals(await check(), own, "the session is settled again");

      const claim = {
        key: assignmentKey(fixture.pr.repository, fixture.pr.number, "pr"),
        skill: "fix-pr",
        status: "dispatched",
        worker: { tool: "codex", model: "gpt-6.1-terra" },
        handoffs: [],
      };
      for (const first of [1, 2]) {
        let reads = 0;
        const runs = () =>
          Promise.resolve(
            (++reads < first
              ? []
              : [{ record: { runId: "run-1", assignments: [claim] } }]) as unknown as Awaited<
                ReturnType<typeof listRuns>
              >,
          );
        assertEquals(
          verdict(await verify(fixture, { runs })),
          "repair-result conflict at no update: a Director repair of this pull request is active",
          `a claim that appears by read ${first}`,
        );
      }
      assertEquals(await check(), own);
    }, tool));
}

for (const tool of Object.keys(REPAIR_AUTHORS)) {
  Deno.test(`${tool}: a session that the computer cut off holds no other session's repair`, () =>
    withRepairs(async (fixture, _fx, author) => {
      const { after } = await fixture.publish("direct", addsLine("second.txt"));
      const check = async () => verdict(await verify(fixture));
      // Another session that names this repair, such as an earlier one that never published it.
      const path = author.path.replaceAll(SESSION_B, SESSION_C);
      const open = unfinished[tool](`cd ${REPAIR_FOLDER} && deno test`)
        .replaceAll(SESSION_B, SESSION_C);
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeTextFile(path, open + "\0".repeat(3000));
      assertEquals(await check(), [`${author.signature}, guarded`]);
      // Damage before the last line can hide a command, so that still holds.
      await Deno.writeTextFile(path, open + "\0".repeat(3000) + "\n" + open);
      assertEquals(
        await check(),
        `session unreadable at ${
          after.slice(0, 8)
        }: a ${tool} session for this repair cannot be read`,
      );
    }, tool));
}

/** What the installed `director` command may read and run, from its own task. */
const installed = (flag: string) => {
  const task = (JSON.parse(Deno.readTextFileSync(new URL("../deno.json", import.meta.url))) as {
    tasks: Record<string, string>;
  }).tasks.director;
  const [, names] = new RegExp(`--allow-${flag}=([^ "]+)`).exec(task)!;
  return names.split(",");
};

for (const tool of Object.keys(REPAIR_AUTHORS)) {
  Deno.test({
    name: `${tool}: the repair check runs with the installed command's permissions`,
    permissions: { env: installed("env"), read: true, run: installed("run"), write: true },
    fn: () =>
      withRepairs(async (fixture, _fx, author) => {
        assertEquals(Deno.permissions.querySync({ name: "env" }).state === "granted", false);
        await fixture.publish("direct", addsLine("second.txt"));
        await fixture.publish("helper", rebase);
        const own = `${author.signature}, guarded`;
        assertEquals(verdict(await verify(fixture)), [own, own]);
      }, tool),
  });
}

Deno.test("a rewrite has to keep every earlier change", async (t) => {
  const line = (number: number, text: string) => async ({ commit, dir }: RepairFixture) => {
    const lines = (await Deno.readTextFile(join(dir, "shared.txt"))).split("\n");
    return await commit("shared.txt", lines.with(number - 1, text).join("\n"));
  };
  /** Rebase onto a target that changed the draft's own line, and settle it with these lines. */
  const conflict = (settled: string[]) => async (fixture: RepairFixture) => {
    const { git, dir } = fixture;
    await git("checkout", "-q", "dev");
    await line(5, "the target's own words")(fixture);
    await git("checkout", "-q", fixture.pr.headBranch);
    await git("rebase", "-q", "dev").catch(() => {});
    const text = await Deno.readTextFile(join(dir, "shared.txt"));
    await Deno.writeTextFile(
      join(dir, "shared.txt"),
      text.replace(/<{7}[^]*?>{7}[^\n]*\n/, settled.join("\n") + "\n"),
    );
    // Git dates a commit that settles a conflict anew, so its date no longer finds it.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await git("-c", "core.editor=true", "commit", "-q", "-a", "--allow-empty", "--no-edit");
    await git("-c", "core.editor=true", "rebase", "--continue");
  };
  const cases: Array<[
    string,
    (fixture: RepairFixture) => Promise<unknown>,
    { lost: true; from?: true } | { added?: number; replayed: number; adjusted?: number },
  ]> = [
    ["leaves out a commit", async ({ git, commit }) => {
      await git("reset", "-q", "--hard", "HEAD~1");
      await commit("fourth.txt", "fourth\n");
    }, { lost: true }],
    ["takes back part of a commit", async ({ git, dir }) => {
      await Deno.writeTextFile(
        join(dir, "shared.txt"),
        (await Deno.readTextFile(join(dir, "shared.txt"))).replace("a second place", "line 25"),
      );
      await git("commit", "-q", "-a", "--amend", "--no-edit");
    }, { lost: true }],
    ["takes back one of two lines next to each other", async ({ git, dir }) => {
      await Deno.writeTextFile(
        join(dir, "shared.txt"),
        (await Deno.readTextFile(join(dir, "shared.txt"))).replace("the line below", "line 16"),
      );
      await git("commit", "-q", "-a", "--amend", "--no-edit");
    }, { lost: true }],
    ["leaves out one of two new lines", async ({ git, dir }) => {
      await Deno.writeTextFile(
        join(dir, "shared.txt"),
        (await Deno.readTextFile(join(dir, "shared.txt"))).replace("one new line\n", ""),
      );
      await git("commit", "-q", "-a", "--amend", "--no-edit");
    }, { lost: true }],
    ["brings back a deleted line", async ({ git, dir }) => {
      await Deno.writeTextFile(
        join(dir, "shared.txt"),
        (await Deno.readTextFile(join(dir, "shared.txt"))).replace("line 9\n", "line 9\nline 10\n"),
      );
      await git("commit", "-q", "-a", "--amend", "--no-edit");
    }, { lost: true }],
    ["writes one line in place of two that it joins", async ({ git, dir }) => {
      await Deno.writeTextFile(
        join(dir, "shared.txt"),
        (await Deno.readTextFile(join(dir, "shared.txt")))
          .replace("one new line\nanother new line\n", "another new line, longer\n"),
      );
      await git("commit", "-q", "-a", "--amend", "--no-edit");
    }, { lost: true }],
    ["changes a moved commit further", async ({ git, dir }) => {
      await Deno.writeTextFile(
        join(dir, "shared.txt"),
        (await Deno.readTextFile(join(dir, "shared.txt"))).replace("a second place", "better"),
      );
      await git("commit", "-q", "-a", "--amend", "--no-edit");
    }, { replayed: 1, adjusted: 1 }],
    ["resolves a conflict with the target", conflict(["both of them"]), {
      replayed: 3,
      adjusted: 1,
    }],
    [
      "resolves a conflict with both sides",
      conflict(["the target's own words", "the finished draft"]),
      {
        replayed: 3,
        adjusted: 1,
      },
    ],
    ["settles a conflict with the target's side alone", conflict(["the target's own words"]), {
      lost: true,
      from: true,
    }],
    ["settles a conflict with the older text", conflict(["line 5"]), { lost: true, from: true }],
    ["rebases and leaves out a clean merge of the target", async (fixture) => {
      await fixture.git("reset", "-q", "--hard", "HEAD");
      await rebase(fixture);
      await fixture.commit("fourth.txt", "fourth\n");
    }, { added: 1, replayed: 3 }],
  ];
  // Each case has a repository of its own, so they can run side by side.
  await Promise.all(cases.map(([name, change, expected]) =>
    t.step({
      name,
      sanitizeOps: false,
      sanitizeResources: false,
      sanitizeExit: false,
      fn: () =>
        withRepairs(async (fixture, _fx, author) => {
          const { git } = fixture;
          const first = await fixture.publish("direct", async () => {
            if (name.includes("clean merge")) {
              await git("checkout", "-q", "dev");
              await fixture.commit("target.txt", "target\n");
              await git("checkout", "-q", fixture.pr.headBranch);
              await git("merge", "-q", "--no-ff", "--no-edit", "dev");
            }
            await line(15, "a first place")(fixture);
            await line(16, "the line below")(fixture);
            await line(20, "line 20\none new line\nanother new line")(fixture);
            await line(27, "a second place")(fixture);
            const text = await Deno.readTextFile(join(fixture.dir, "shared.txt"));
            await fixture.commit("shared.txt", text.replace("line 10\n", ""));
            await git("reset", "-q", "--soft", "HEAD~5");
            await git("commit", "-q", "-m", "Two places");
          });
          const second = await fixture.publish("direct", () => change(fixture));
          const result = await verify(fixture);
          if ("lost" in expected) {
            assertEquals(
              verdict(result),
              `changes conflict at ${second.after.slice(0, 8)}: ` +
                `the rewrite lost a change from commit ${
                  (expected.from ? fixture.from : first.after).slice(0, 8)
                }`,
            );
            return;
          }
          assertEquals(verdict(result), Array(2).fill(`${author.signature}, guarded`));
          if (!result.verified) return;
          const [, { kind, added, replayed, adjusted }] = result.repairs;
          assertEquals(
            [kind, added.length, replayed.length, adjusted.length],
            ["rewrite", expected.added ?? 0, expected.replayed, expected.adjusted ?? 0],
          );
        }),
    })
  ));
});

Deno.test("a short ID that two commits of the history share names neither", () =>
  withRepairs(async (fixture, _fx, author) => {
    const { git, dir } = fixture;
    // Commit objects that differ only in their message, until two begin with the same 7 digits.
    const [tree, parent] = [await git("rev-parse", "HEAD^{tree}"), await git("rev-parse", "HEAD")];
    const person = "Worker <worker@example.com> 1700000000 +0000";
    const seen = new Map<string, string>();
    let pair: string[] = [];
    for (let number = 0; !pair.length && number < 400_000; number++) {
      const body = `tree ${tree}\nparent ${parent}\nauthor ${person}\ncommitter ${person}\n\n` +
        `Repair ${number}\n`;
      const short = createHash("sha1").update(`commit ${body.length}\0${body}`).digest("hex")
        .slice(0, 7);
      const other = seen.get(short);
      if (other) pair = [other, body];
      seen.set(short, body);
    }
    const commits: string[] = [];
    for (const body of pair) {
      await Deno.writeTextFile(join(dir, ".git/repair"), body);
      commits.push(await git("hash-object", "-t", "commit", "-w", ".git/repair"));
    }
    assertEquals([commits.length, commits[0].slice(0, 7)], [2, commits[1].slice(0, 7)]);
    await fixture.publish("direct", () => git("reset", "-q", "--hard", commits[0]));
    await fixture.publish("direct", () => git("reset", "-q", "--hard", commits[1]));
    const own = `${author.signature}, guarded`;
    assertEquals(verdict(await verify(fixture)), [own, own]);
    const { github } = fixture, short = commits[0].slice(0, 7);
    const shorten = (index: number) => () =>
      github.comments[index].body = github.comments[index].body.replace(commits[index], short);
    const check = async () => String(verdict(await verify(fixture)));
    assertEquals(
      await fixture.trial(shorten(0), check),
      `comment conflict at ${
        commits[0].slice(0, 8)
      }: the short ID ${short} names more than one commit`,
    );
    // The later comment then names only the commit that it started from.
    assertMatch(await fixture.trial(shorten(1), check), /^comment conflict at /);
  }));

for (const tool of ["Codex", "Claude Code"]) {
  Deno.test(`${tool}: a fix signed for a helper needs that helper's own work on it`, () =>
    withRepairs(async (fixture, fx, author) => {
      const signature = tool === "Codex" ? "Codex — GPT-6.1 Terra" : "Claude Code — Sonnet 5.6";
      const model = tool === "Codex" ? "gpt-6.1-terra" : "claude-sonnet-5-6";
      const update = await fixture.publish("direct", addsLine("second.txt"), { signature });
      const held = `session conflict at ${update.after.slice(0, 8)}: ` +
        `neither the session that pushed nor its helper for this repair ran as ${signature}`;
      // The helper's commands are placed around the second in which Git wrote the commit.
      const start = Number(await fixture.git("log", "-1", "--format=%ct")) * 1000 - 300;
      const commit = `cd ${REPAIR_FOLDER} && git commit -q -a -m "Fix the findings"`;
      const loud = commit.replace(" -q", "");
      const helper = async (
        {
          parent = SESSION_B,
          command = commit,
          ran = model,
          at = start,
          failed = false,
          id = "",
          output = "",
        } = {},
      ): Promise<string> => {
        if (tool === "Claude Code") {
          const row = { sessionId: parent, isSidechain: true, parentUuid: null };
          const rows = [{
            ...row,
            type: "assistant",
            uuid: crypto.randomUUID(),
            timestamp: new Date(at).toISOString(),
            message: {
              role: "assistant",
              model: ran,
              content: [{ type: "tool_use", id: "toolu_help", name: "Bash", input: { command } }],
            },
          }, {
            ...row,
            type: "user",
            uuid: crypto.randomUUID(),
            timestamp: new Date(at + 900).toISOString(),
            toolUseResult: failed ? "Error: Exit code 1" : { stdout: output },
            message: {
              role: "user",
              content: [{
                type: "tool_result",
                tool_use_id: "toolu_help",
                content: failed ? `Exit code 1\n${output}` : "",
                ...(failed ? { is_error: true } : {}),
              }],
            },
          }];
          const folder = join(author.path.slice(0, -".jsonl".length), "subagents");
          await Deno.mkdir(folder, { recursive: true });
          const path = join(folder, `agent-a1${id}.jsonl`);
          await Deno.writeTextFile(path, rows.map((item) => JSON.stringify(item) + "\n").join(""));
          return path;
        }
        const spawn = { depth: 1, parent_thread_id: parent };
        const meta = { source: { subagent: { thread_spawn: spawn } } };
        const thread = id || SESSION_C, path = await fx.session(thread, { model: ran, meta });
        const item = {
          type: "CommandExecution",
          id: "help",
          command: ["/bin/bash", "-lc", command],
          status: failed ? "failed" : "completed",
          exit_code: failed ? 1 : 0,
          aggregated_output: output,
        };
        const turn = { turn_id: "turn-help" };
        const rows = [
          { type: "event_msg", payload: { type: "task_started", ...turn } },
          { type: "turn_context", payload: { ...turn, model: ran } },
          {
            type: "event_msg",
            payload: {
              type: "item_completed",
              ...turn,
              thread_id: thread,
              started_at_ms: at,
              completed_at_ms: at + 900,
              item,
            },
          },
          { type: "event_msg", payload: { type: "task_complete", ...turn } },
        ];
        await Deno.writeTextFile(path, rows.map((row) => JSON.stringify(row) + "\n").join(""), {
          append: true,
        });
        return path;
      };
      const check = async () => verdict(await verify(fixture));
      assertEquals(await check(), held, "no helper");
      const path = await helper();
      const result = await verify(fixture);
      assertEquals(verdict(result), [`${signature}, guarded`]);
      if (!result.verified) return;
      // The model that pushed is named apart from the one that made the fix.
      const publisher = tool === "Codex" ? author.signature : "Claude Code — Claude Opus";
      assertEquals(result.repairs[0].publisher, publisher);
      const stated = (name: string) => () =>
        fixture.github.comments[0].body = fixture.github.comments[0].body.replace(
          "🤖 Fixed by",
          `Published by: ${name}\n🤖 Fixed by`,
        );
      assertEquals(await fixture.trial(stated(author.signature), check), [`${signature}, guarded`]);
      assertEquals(
        await fixture.trial(stated(signature), check),
        `comment conflict at ${update.after.slice(0, 8)}: the fix comment names another publisher`,
      );

      const both = `session conflict at ${update.after.slice(0, 8)}: ` +
        "more than one session could have made this repair";
      assertEquals(
        await fixture.trial(() => author.ran(commit, { start, end: start + 900 }), check),
        both,
        "the session that pushed wrote commits too",
      );
      const other = await helper({ id: crypto.randomUUID() });
      assertEquals(await check(), both, "two helpers wrote commits at that time");
      await Deno.remove(other);
      const inFolder = (git: string) => `cd ${REPAIR_FOLDER} && git ${git}`;
      const unclear = await helper({
        id: crypto.randomUUID(),
        command: inFolder("rebase dev"),
        failed: true,
      });
      assertEquals(await check(), both, "another helper could have written the commit");
      await Deno.remove(unclear);
      assertEquals(await check(), [`${signature}, guarded`], "every trial was undone");

      const unrelated: Array<[string, Parameters<typeof helper>[0]]> = [
        ["a failed command that only reads", {
          command: `cd ${REPAIR_FOLDER} && git status`,
          failed: true,
        }],
        ["a finished command that only reads", { command: `cd ${REPAIR_FOLDER} && git status` }],
        ["tests in the repair folder", { command: `cd ${REPAIR_FOLDER} && deno test` }],
        ["a commit that failed", { failed: true }],
        ["a commit that was only tried out", { command: `${commit} --dry-run` }],
        ["an earlier commit in the same folder", { at: start - 3_600_000 }],
        ["a later commit in the same folder", { at: start + 60_000 }],
        ["a commit in another folder", { command: "cd /tmp/other && git commit -q -a -m Other" }],
        // Each of these can succeed or fail without writing a commit.
        ...[
          "rebase --show-current-patch",
          "rebase --show-cur",
          "rebase --abort",
          "rebase --quit",
          "rebase --edit-todo",
          "cherry-pick --abort",
          "cherry-pick --quit",
          "cherry-pick --no-commit feature",
          "cherry-pick -xn feature",
          "revert -n HEAD",
          "revert --abort",
          "merge --abort",
          "merge --squash feature",
          "merge --no-commit feature",
          "merge --ff-only dev",
          "am --show-current-patch=diff",
          "am --abort",
          "am --quit",
          "commit --long -m Fix",
          "commit -z -m Fix",
          "commit --short -m Fix file.txt",
        ].flatMap((git): Array<[string, Parameters<typeof helper>[0]]> =>
          [false, true].map((failed) => [`${git}, ${failed}`, { command: inFolder(git), failed }])
        ),
        ["a rebase that failed", { command: inFolder("rebase dev"), failed: true }],
        ["a rebase that stopped at its first commit", {
          command: inFolder("rebase dev"),
          failed: true,
          output: "Rebasing (1/2)\rerror: could not apply 1234567... first",
        }],
        ["a rebase with nothing to do", {
          command: inFolder("rebase dev"),
          output: "Current branch fix-pr/7 is up to date.",
        }],
        ["a merge with nothing to do", {
          command: inFolder("merge dev"),
          output: "Already up to date.",
        }],
        ["a merge that failed", { command: inFolder("merge dev"), failed: true }],
        ["a cherry-pick that failed", { command: inFolder("cherry-pick x y"), failed: true }],
        ["a patch that failed first", {
          command: inFolder("am one two"),
          failed: true,
          output: "Applying: one\nPatch failed at 0001 one",
        }],
        ["a commit whose failure was hidden", { command: `${commit} || true` }],
        ["a commit that Git named otherwise", {
          command: `${commit} | tail -1`,
          output: "[fix-pr/7 0000000] Fix the findings",
        }],
        ["a whole output that names the commit before the update", {
          command: loud,
          output: `[fix-pr/7 ${update.before.slice(0, 8)}] Fix the findings\n 1 file changed`,
        }],
        ["two commits that Git both named otherwise", {
          command: `${loud} && git commit -a -m Two`,
          output: "[fix-pr/7 0000000] Fix the findings\n[detached HEAD 1111111] Two",
        }],
        ["a quiet commit beside one that is not in the update", {
          command: `${commit} && git commit -a -m Two`,
          output: "[fix-pr/7 0000000] Two",
        }],
        ["a commit followed by a rebase with no named published commit", {
          command: `${loud} && git rebase dev`,
          output: "[fix-pr/7 0000000] Fix the findings\n" +
            "Successfully rebased and updated refs/heads/fix-pr/7.",
        }],
        ["a helper on another model", {
          ran: author.signature.includes("Codex") ? "gpt-6.2-sol" : OPUS_MODEL,
        }],
        ["another session's helper", { parent: SESSION_A }],
      ];
      for (const [name, how] of unrelated) {
        await Deno.remove(path);
        assertEquals(await helper(how), path);
        assertEquals(await check(), held, name);
      }

      // A command can write the commit and still fail afterwards, or hide its own status.
      const named = `[fix-pr/7 ${update.after.slice(0, 8)}] Fix the findings`;
      const shown: Array<[string, Parameters<typeof helper>[0]]> = [
        ["a commit that Git named", { command: loud, output: `${named}\n 1 file changed` }],
        ["a commit without any output", { command: loud }],
        ["a commit before tests that failed", {
          command: `${commit} && deno test`,
          failed: true,
          output: named,
        }],
        ["a commit with a shortened output", { command: `${commit} | tail -1`, output: named }],
        ["a cherry-pick that stopped later", {
          command: inFolder("cherry-pick x y"),
          failed: true,
          output: `${named}\nerror: could not apply 1234567... y`,
        }],
        ["a rebase that stopped later", {
          command: inFolder("rebase dev"),
          failed: true,
          output: "Rebasing (1/3)\rRebasing (2/3)\rerror: could not apply 1234567... second",
        }],
        ["a whole rebase before tests that failed", {
          command: `${inFolder("rebase dev")} && deno test`,
          failed: true,
          output: "Successfully rebased and updated refs/heads/fix-pr/7.",
        }],
        ["a merge commit", {
          command: `${inFolder("merge --no-ff feature")}; git status`,
          output: "Merge made by the 'ort' strategy.",
        }],
        ["a patch that stopped later", {
          command: inFolder("am one two"),
          failed: true,
          output: "Applying: one\nApplying: two\nPatch failed at 0002 two",
        }],
      ];
      for (const [name, how] of shown) {
        await Deno.remove(path);
        assertEquals(await helper(how), path);
        assertEquals(await check(), [`${signature}, guarded`], name);
      }
    }, tool));
}

const TERRA_WORKER = {
  session: SESSION_C,
  own: "gpt-6.1-terra",
  signature: TERRA,
};
const RUN = "20270101T120000Z-0a1b2c3d";
const OTHER_PUBLISHER = "the fix comment names another publisher";

/** Director's completed assignment of one update to the Terra worker. */
const savedRepair = ({ pr }: RepairFixture, before: string, after: string) => ({
  key: assignmentKey(pr.repository, pr.number, "pr"),
  skill: "fix-pr",
  targetKind: "pr",
  status: "completed",
  endedReason: "Verified PR action result",
  worktree: REPAIR_FOLDER,
  worker: { tool: "codex", model: TERRA_WORKER.own, sessionRef: SESSION_C },
  pullRequest: { number: pr.number, verifiedHead: after },
  prAction: { head: before, headBranch: pr.headBranch, baseBranch: "dev" },
  handoffs: [{
    id: "handoff-1",
    outcome: { status: "dispatched", sessionRef: SESSION_C },
    verifiedTarget: {
      head: before,
      branch: pr.headBranch,
      workerSession: SESSION_C,
      workerAuthor: TERRA_WORKER.signature,
    },
  }],
});

/** The saved runs of this computer, which hold one run. */
const savedRuns = (record: Record<string, unknown>): RepairDependencies => ({
  runs: () =>
    Promise.resolve(
      [{ record: { runId: RUN, previousCoordinators: [], ...record } }] as unknown as Awaited<
        ReturnType<typeof listRuns>
      >,
    ),
});

/** Add the line that names a publisher to one fix comment. */
const statePublisher = ({ github }: RepairFixture, index: number, name: string) => {
  const comment = github.comments[index];
  comment.body = comment.body.replace("🤖 Fixed by", `Published by: ${name}\n🤖 Fixed by`);
};

for (const tool of ["Codex", "Claude Code"]) {
  Deno.test(`${tool}: a repair that the coordinator pushed for its worker names both`, () =>
    withRepairs(async (fixture, fx, author) => {
      const { signature } = TERRA_WORKER, { pr } = fixture;
      await fx.session(SESSION_C, { model: TERRA_WORKER.own });
      const given = await fixture.publish("delegated", addsLine("second.txt"), { signature });
      const at = given.after.slice(0, 8), pushed = given.at * 1000;
      const command = `deno task push --repo-dir ${REPAIR_FOLDER} --director-run ${RUN} ` +
        `--assignment pr:${pr.repository}#${pr.number} --handoff handoff-1 ` +
        `--target ${pr.repository}#${pr.number} --expected-local ${given.after} ` +
        `--expected-remote ${given.before} --expected-base ${pr.base} ` +
        "--checks-file /tmp/checks.json --fix-comment /tmp/fix-7.md";
      const quiet = await Deno.readTextFile(author.path);
      const during = { start: pushed - 4_000, end: pushed + 6_000 };
      await author.ran(command, during);
      const assignments = [savedRepair(fixture, fixture.from, given.after)];
      const coordinator = {
        tool: tool === "Codex" ? "codex" : "claude-code",
        sessionId: SESSION_B,
        generation: 2,
      };
      const snapshot = {
        runId: RUN,
        coordinatorSession: SESSION_B,
        coordinatorGeneration: 2,
        assignmentKey: assignments[0].key,
        handoffId: "handoff-1",
        workerSession: SESSION_C,
        workerAuthor: signature,
        repository: pr.repository,
        pullRequest: pr.number,
        targetBranch: pr.headBranch,
        localCommit: given.after,
        remoteCommit: given.before,
        baseCommit: pr.base,
      };
      const commentDigest = await invocationDigest(given.comment.body);
      const receipt = { request: "{}", commentDigest, snapshot, status: "complete" };
      const path = receiptPath(RUN, "1", fixture.options);
      await Deno.mkdir(runPaths(RUN, fixture.options).dir, { recursive: true });
      const save = (value: unknown, file = path) =>
        Deno.writeTextFile(file, typeof value === "string" ? value : JSON.stringify(value));
      const check = async (record: Record<string, unknown> = { coordinator }) => {
        const result = await verify(fixture, savedRuns({ assignments, ...record }));
        return result.verified ? result.repairs.map((item) => item.publisher) : verdict(result);
      };
      const publisher = tool === "Codex" ? author.signature : "Claude Code — Claude Opus";
      await save(receipt);
      const result = await verify(fixture, savedRuns({ assignments, coordinator }));
      assertEquals(verdict(result), [`${signature}, delegated`]);
      assertEquals(await check(), [publisher]);

      for (const read of [1, 2]) {
        const trial = fixture.trial(() => {
          let reads = 0;
          fixture.github.respond = (path) => {
            if (path === "pr view" && ++reads === read) {
              Deno.writeTextFileSync(
                author.path,
                unfinished[tool](`cd ${REPAIR_FOLDER} && git rebase dev`),
                { append: true },
              );
            }
            return undefined;
          };
        }, check);
        assertEquals(
          await trial,
          `session conflict at ${at}: the session that pushed is still working on this repair`,
        );
      }

      for (
        const [name, expected] of [
          [author.signature, [publisher]],
          [publisher, [publisher]],
          [signature, `comment conflict at ${at}: ${OTHER_PUBLISHER}`],
          ["Unknown", `comment conflict at ${at}: ${OTHER_PUBLISHER}`],
        ] as Array<[string, string | string[]]>
      ) {
        const trial = fixture.trial(async () => {
          statePublisher(fixture, 0, name);
          const body = fixture.github.comments[0].body;
          await save({ ...receipt, commentDigest: await invocationDigest(body) });
        }, check);
        assertEquals(await trial, expected, name);
      }

      // The record holds the comment that this push was given, so no other comment matches it.
      for (
        const body of [`Another repair.\n${given.comment.body}`, given.comment.body.trim() + " "]
      ) {
        await save({ ...receipt, commentDigest: await invocationDigest(body) });
        assertEquals(
          await check(),
          `repair-result conflict at ${at}: ` +
            "Director's record of its push is for another fix comment",
        );
      }
      await save(receipt);
      assertEquals(await check(), [publisher]);

      // The run can have changed hands since this push.
      assertEquals(
        await check({
          coordinator: { tool: "codex", sessionId: SESSION_A, generation: 3 },
          previousCoordinators: [coordinator],
        }),
        [publisher],
      );
      const mismatch = `repair-result conflict at ${at}: ` +
        "Director's record of its push does not match this update";
      assertEquals(await check({ coordinator: { ...coordinator, generation: 3 } }), mismatch);
      for (
        const change of [
          { runId: "20270101T120000Z-00000000" },
          { assignmentKey: "pr:WebJamApps/web-jam-tools#8" },
          { handoffId: "handoff-0" },
          { workerSession: SESSION_A },
          { workerAuthor: author.signature },
          { repository: "WebJamApps/JaMmusic" },
          { pullRequest: 8 },
          { targetBranch: "feature/other" },
          { remoteCommit: pr.base },
          { coordinatorSession: SESSION_A },
        ]
      ) {
        await save({ ...receipt, snapshot: { ...snapshot, ...change } });
        assertEquals(await check(), mismatch, JSON.stringify(change));
      }
      const unreadable = `repair-result unreadable at ${at}: ` +
        "Director's record of a push cannot be read";
      const damaged = [
        "{",
        "null",
        { ...receipt, status: "done" },
        { ...receipt, commentDigest: undefined },
        { ...receipt, snapshot: { ...snapshot, handoffId: undefined } },
        { ...receipt, snapshot: { ...snapshot, pullRequest: "7" } },
      ];
      for (const value of damaged) {
        await save(value);
        assertEquals(await check(), unreadable, JSON.stringify(value));
      }
      await save({ ...receipt, status: "pending" });
      assertEquals(
        await check(),
        `repair-result conflict at ${at}: Director's push of this update is not settled`,
      );
      await save({ ...receipt, status: "posting" });
      assertEquals(await check(), [publisher]);
      const second = receiptPath(RUN, "2", fixture.options);
      await save(receipt, second);
      assertEquals(await check(), mismatch, "two records of one push");
      await Deno.remove(second);
      await Deno.remove(path);
      assertEquals(
        await check(),
        `session missing at ${at}: no Codex session shows the command that pushed ${at}`,
        "nothing shows who pushed",
      );

      // The coordinator's own session says which model it ran on at the time of the push.
      await save({ ...receipt, snapshot: { ...snapshot, coordinatorSession: SESSION_A } });
      assertEquals(
        await check({ coordinator: { ...coordinator, sessionId: SESSION_A } }),
        `session missing at ${at}: ` +
          "the record of the coordinator that pushed cannot be found or read",
      );
      await save(receipt);
      const model = tool === "Codex" ? "gpt-6.1-terra" : "claude-sonnet-5-6";
      const switched = tool === "Codex" ? signature : "Claude Code — Claude Sonnet 5.6";
      fixture.options.readRoster = () => Promise.resolve([...FIXTURE_ROSTER, "Claude Sonnet 5.6"]);
      const printed = (from: string, to: string) =>
        `To https://github.com/${pr.repository}.git\n` +
        `   ${from.slice(0, 8)}..${to.slice(0, 8)}  HEAD -> ${pr.headBranch}`;
      const unseen = `session missing at ${at}: ` +
        "the coordinator's session does not show which model pushed this commit";
      const other = command.replace("handoff-1", "handoff-2");
      const status = { start: pushed - 1_000, end: pushed - 500, model };
      type Ran = Parameters<typeof author.ran>;
      const sessions: Array<[string, Ran[], string | string[]]> = [
        ["a status read on another model during the push", [
          [command, during],
          ["git status", status],
        ], [publisher]],
        ["the same read in the second of the push", [
          [command, during],
          ["git status", { ...status, start: pushed, end: pushed + 500 }],
        ], [publisher]],
        ["a push of another handoff on another model", [
          [command, during],
          [other, { ...status, end: pushed + 500 }],
        ], [publisher]],
        ["another model before and after the push", [
          ["git status", { start: pushed - 60_000 }],
          [command, { ...during, model }],
          ["git status", { start: pushed + 60_000 }],
        ], [switched]],
        ["a push whose comment failed", [
          [command, { ...during, failed: true, output: printed(given.before, given.after) }],
        ], [publisher]],
        ["two models that both ran this push", [
          [command, during],
          [command, { ...status, end: pushed + 500 }],
        ], `session conflict at ${at}: two models could both have pushed this commit`],
        ["another model that ran this push and hid its result", [
          [command, during],
          [`${command} || true`, { ...status, end: pushed + 500 }],
        ], `session conflict at ${at}: two models could both have pushed this commit`],
        ["a status read alone", [["git status", { ...during, cwd: REPAIR_FOLDER }]], unseen],
        ["a push of another handoff alone", [[other, during]], unseen],
        ["a push of another commit", [
          [command.replace(given.after, given.before), during],
        ], unseen],
        ["a push of another target", [[
          command.replace(`--target ${pr.repository}#7`, `--target ${pr.repository}#8`),
          during,
        ]], unseen],
        [
          "a push without a target",
          [[command.replace(`--target ${pr.repository}#7 `, ""), during]],
          unseen,
        ],
        ["a push of another assignment", [[
          command.replace(
            `--assignment pr:${pr.repository}#7`,
            `--assignment pr:${pr.repository}#8`,
          ),
          during,
        ]], unseen],
        ["a push from another base", [[
          command.replace(`--expected-base ${pr.base}`, `--expected-base ${given.after}`),
          during,
        ]], unseen],
        ["a push from another worktree", [[
          command.replace(REPAIR_FOLDER, "/tmp/fix-pr-8"),
          during,
        ]], unseen],
        ["a normalized worktree path", [[
          command.replace(REPAIR_FOLDER, `${REPAIR_FOLDER}/.`),
          during,
        ]], [publisher]],
        ["a push that shows another commit", [
          [command, { ...during, output: printed(given.before, pr.base) }],
        ], unseen],
        ["a push that failed without a result", [[command, { ...during, failed: true }]], unseen],
        ["a push whose failure was hidden", [[`${command} || true`, during]], unseen],
        ["an earlier push", [[command, { start: pushed - 60_000 }]], unseen],
        ["a command that only names the push", [[`echo "${command}"`, during]], unseen],
      ];
      for (const [name, ran, expected] of sessions) {
        const trial = fixture.trial(async () => {
          await Deno.writeTextFile(author.path, quiet);
          for (const [text, how] of ran) await author.ran(text, how);
        }, check);
        assertEquals(await trial, expected, name);
      }
    }, tool));
}

Deno.test("a delegated repair needs its own saved result, and others stay with their session", () =>
  withRepairs(async (fixture, fx, author) => {
    const { pr } = fixture, { signature } = TERRA_WORKER;
    const worker = await codexDraftAuthor(fx, TERRA_WORKER);
    const own = await fixture.publish("direct", addsLine("second.txt"));
    const given = await fixture.publish("direct", addsLine("third.txt"), { by: worker });
    await Deno.mkdir(runPaths(RUN, fixture.options).dir, { recursive: true });
    const at = given.after.slice(0, 8);
    const assignment = () => savedRepair(fixture, own.after, given.after);
    type Saved = ReturnType<typeof assignment>;
    const check = async (change: (saved: Saved) => unknown = () => {}, copies = 1) => {
      const saved = assignment();
      change(saved);
      return await verify(fixture, savedRuns({ assignments: Array(copies).fill(saved) }));
    };
    const result = await check();
    assertEquals(verdict(result), [`${author.signature}, guarded`, `${signature}, delegated`]);
    if (!result.verified) return;
    assertEquals(result.repairs[1].publisher, signature);
    // Each author keeps only their own commit.
    assertEquals(result.repairs.map(({ added }) => added), [[own.after], [given.after]]);
    assertEquals(
      result.repairs[1].evidence,
      `${RUN} ${assignmentKey(pr.repository, pr.number, "pr")} handoff-1`,
    );

    const mismatch = `repair-result conflict at ${at}: the saved repair does not match this update`;
    const trials: Array<[string, (saved: Saved) => unknown, string]> = [
      ["no result", (saved) => saved.endedReason = "Stopped", mismatch],
      ["another start", (saved) => saved.prAction.head = fixture.from, mismatch],
      ["another branch", (saved) => saved.prAction.headBranch = "feature/other", mismatch],
      ["another target", (saved) => saved.prAction.baseBranch = "main", mismatch],
      ["a failed handoff", (saved) => saved.handoffs[0].outcome.status = "failed", mismatch],
      ["another worker", (saved) => saved.handoffs[0].outcome.sessionRef = SESSION_A, mismatch],
      [
        "the repair is still active",
        (saved) => saved.status = "dispatched",
        "repair-result conflict at no update: a Director repair of this pull request is active",
      ],
      [
        "another signed model",
        (saved) => saved.handoffs[0].verifiedTarget.workerAuthor = author.signature,
        `repair-result conflict at ${at}: the signed comment names another model's repair`,
      ],
      [
        "the worker's record shows another model",
        (saved) => saved.worker.model = "gpt-6.2-sol",
        `repair-result unreadable at ${at}: the repair worker's own record cannot be verified`,
      ],
      [
        "the result is for another commit",
        (saved) => saved.pullRequest.verifiedHead = own.before,
        `repair-result missing at ${at}: Director's own worker pushed without a saved result`,
      ],
    ];
    for (const [name, change, expected] of trials) {
      assertStringIncludes(String(verdict(await check(change))), expected, name);
    }
    assertEquals(
      verdict(await check(undefined, 2)),
      `repair-result conflict at ${at}: two saved repairs claim the same commit`,
    );
    // A worker's own push is not a repair that a session made for itself.
    assertStringIncludes(
      String(
        verdict(
          await check((saved) => {
            saved.pullRequest.verifiedHead = own.before;
            saved.worker.sessionRef = SESSION_B;
          }),
        ),
      ),
      `at ${own.after.slice(0, 8)}: Director's own worker pushed without a saved result`,
    );
    // The worker pushed, so only its own name can stand on the line for the publisher.
    for (
      const [name, expected] of [
        [signature, [`${author.signature}, guarded`, `${signature}, delegated`]],
        ["Claude Code — Opus 5.6", `comment conflict at ${at}: ${OTHER_PUBLISHER}`],
        ["Unknown", `comment conflict at ${at}: ${OTHER_PUBLISHER}`],
      ] as Array<[string, string | string[]]>
    ) {
      const trial = fixture.trial(() => statePublisher(fixture, 1, name), check);
      assertEquals(verdict(await trial), expected, name);
    }
    const record = await Deno.readTextFile(worker.path);
    await fx.session(SESSION_C, { model: TERRA_WORKER.own });
    assertEquals(
      verdict(await check()),
      `session missing at ${at}: no Codex session shows the command that pushed ${at}`,
    );
    await Deno.writeTextFile(worker.path, record);
    const unreadable = [{ runId: "run-1", unreadable: "damaged" }];
    assertEquals(
      verdict(await verify(fixture, { runs: () => Promise.resolve(unreadable) })),
      "repair-result unreadable at no update: a saved Director run cannot be read",
    );
  }));
