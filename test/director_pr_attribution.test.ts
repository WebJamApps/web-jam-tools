import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { assessedPrContributors } from "../src/director/pr_attribution.ts";
import { refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("every reviewed commit needs a current signed contributor judgment", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const director = fixture.options(SESSION_A), repo = "WebJamApps/web-jam-tools";
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
    const head = "a".repeat(40), base = "b".repeat(40), first = "c".repeat(40);
    const pr = {
      repository: repo,
      number: 7,
      title: "Change",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      head,
      base,
      baseBranch: "dev",
    };
    await refreshPullRequestRun(run.runId, {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(base),
    }, director);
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
