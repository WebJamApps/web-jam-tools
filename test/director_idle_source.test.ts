import { assert, assertEquals } from "@std/assert";
import { liveIdleEvidence } from "../src/director/idle_source.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("merge-only waiting independently rereads the entire PR list and current refs", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const options = fx.options(SESSION_A), repository = "WebJamApps/web-jam-tools";
    const head = "a".repeat(40), base = "b".repeat(40);
    let pr = {
      repository,
      number: 1,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      head,
      base,
      baseBranch: "dev",
    };
    let listed = [pr];
    const source = {
      pullRequests: {
        open: () => Promise.resolve(listed),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      },
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            head,
            reviewedHead: head,
            baseTip: base,
            reviewedBaseTip: base,
            independent: true,
            reviewer: "Codex — GPT-6.3 Astra",
            checks: "passed" as const,
            mergeable: "clean" as const,
            findings: {
              comments: [],
              reviews: [{
                submittedAt: "2026-12-18T09:00:00Z",
                body:
                  "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra",
              }],
            },
          },
        }),
    };
    const run = await startRun({ kind: "prs", repository, goal: "PRs" }, options);
    await refreshReviewQueue(run.runId, source, undefined, options);
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals(await liveIdleEvidence(source)(saved.record), "only-merges");
    listed = [];
    assertEquals(await liveIdleEvidence(source)(saved.record), "other-work");
    listed = [pr];
    pr = { ...pr, head: "c".repeat(40) };
    assertEquals(await liveIdleEvidence(source)(saved.record), "other-work");
  }));
