import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import type { ReviewEvidence } from "../src/director/review_decision.ts";
import { smallFixWorkers } from "../src/director/small_fix_assessment.ts";
import { refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("small-fix judgments require a current suggestions-only review", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const director = fixture.options(SESSION_A),
      repo = "WebJamApps/web-jam-tools",
      head = "a".repeat(40),
      base = "b".repeat(40);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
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
    const prs = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(base),
    };
    await refreshPullRequestRun(run.runId, prs, director);
    let body =
      "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### 🟡 Suggestions\n- 🟡 Improve wording.\n\n### Checklist Verification\n- **Tests**: 🟡 Minor change.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra";
    const review = () => ({
      findings: {
        reviews: [{ body, submittedAt: "2026-12-19T00:00:00Z", commit: { oid: head } }],
        comments: [],
      },
      head,
      baseTip: base,
      reviewedHead: head,
      reviewedBaseTip: base,
      reviewer: "Codex — GPT-6.3 Astra",
      independent: true,
      checks: "passed" as const,
      mergeable: "clean" as const,
    });
    let given: ReviewEvidence | undefined;
    const queueSource = {
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          review: given ?? review(),
        }),
    };
    const args = [run.runId, repo, "7"], options = { director, queueSource };
    const challenge = await directorCommand(["challenge-small-fix", ...args], options) as {
      digest: string;
    };
    await assertRejects(() =>
      directorCommand(["attest-small-fix", ...args], {
        ...options,
        assessmentInput: { digest: challenge.digest, small: true, workers: ["unknown"] },
      })
    );
    await directorCommand(["attest-small-fix", ...args], {
      ...options,
      assessmentInput: { digest: challenge.digest, small: true, workers: ["Luna"] },
    });
    assertEquals(await smallFixWorkers(run.runId, { repo, number: 7 }, review(), director), [
      "Luna",
    ]);
    // The same comments in another order keep the judgment, and a repeated one ends it.
    const comments = ["One", "Two"].map((body) => ({ body, createdAt: "2026-12-18T00:00:00Z" }));
    const { findings: { reviews } } = review();
    const withComments = (comments: unknown[]) => ({
      ...review(),
      findings: { reviews, comments },
    });
    given = withComments(comments);
    const again = await directorCommand(["challenge-small-fix", ...args], options) as {
      digest: string;
    };
    await directorCommand(["attest-small-fix", ...args], {
      ...options,
      assessmentInput: { digest: again.digest, small: true, workers: ["Luna"] },
    });
    const workers = (comments: unknown[]) =>
      smallFixWorkers(run.runId, { repo, number: 7 }, withComments(comments), director);
    assertEquals(await workers(comments.toReversed()), ["Luna"]);
    assertEquals(await workers([...comments, comments[0]]), []);
    given = undefined;
    body = body.replace("Improve wording", "Rewrite the behavior");
    assertEquals(await smallFixWorkers(run.runId, { repo, number: 7 }, review(), director), []);
  }));
