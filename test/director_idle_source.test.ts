import { assert, assertEquals } from "@std/assert";
import { liveIdleEvidence } from "../src/director/idle_source.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import type { RunRecord } from "../src/director/record.ts";
import type { DiscoverySnapshot } from "../src/director/discovery_seam.ts";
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
    const issue = (number: number) => ({
      ref: { repo: repository, number },
      title: `Issue ${number}`,
      body: "",
      state: "open" as const,
      epic: false,
      priority: "Urgent",
      labels: ["Terra"],
    });
    const [a, b, c] = [issue(10), issue(11), issue(12)];
    let snapshot: DiscoverySnapshot = {
      selected: [a, b, c],
      issues: [a, b, c],
      children: [],
      dependencies: [{ issue: b.ref, blockedBy: a.ref }, { issue: c.ref, blockedBy: b.ref }],
      dependencyClear: [a],
      cycles: [],
      unverified: [],
      selectedComplete: false,
    };
    const urgent: RunRecord = {
      ...saved.record,
      scope: { kind: "urgent", repository, goal: "Urgent" },
      assignments: [{
        key: `${repository}#10`,
        repository,
        number: 10,
        skill: "work-issue",
        worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
        status: "completed",
        handoffs: [],
        pullRequest: { number: 1 },
      }],
    };
    const idle = liveIdleEvidence(source, () => Promise.resolve(snapshot));
    assertEquals(await idle(urgent), "only-merges");
    snapshot = { ...snapshot, dependencies: snapshot.dependencies.slice(0, 1) };
    assertEquals(await idle(urgent), "other-work");
    snapshot = {
      ...snapshot,
      dependencies: [{ issue: b.ref, blockedBy: a.ref }, { issue: c.ref, blockedBy: b.ref }],
      cycles: [[b.ref, c.ref]],
    };
    assertEquals(await idle(urgent), "other-work");
    snapshot = { ...snapshot, cycles: [], issues: [a, b, { ...c, labels: ["Josh"] }] };
    assertEquals(await idle(urgent), "other-work");
    snapshot = {
      ...snapshot,
      issues: [a, b, c],
      dependencies: [{ issue: b.ref, blockedBy: { repo: repository, number: 99 } }],
    };
    assertEquals(await idle(urgent), "unknown");
    assertEquals(
      await idle({ ...urgent, assignments: [{ ...urgent.assignments[0], status: "dispatched" }] }),
      "other-work",
    );
    listed = [];
    assertEquals(await liveIdleEvidence(source)(saved.record), "other-work");
    listed = [pr];
    pr = { ...pr, head: "c".repeat(40) };
    assertEquals(await liveIdleEvidence(source)(saved.record), "other-work");
  }));
