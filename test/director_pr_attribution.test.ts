import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import {
  assessedPrContributors,
  assessedPrDetails,
  githubPrAttributionSource,
  signedClaudeModel,
} from "../src/director/pr_attribution.ts";
import { refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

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
