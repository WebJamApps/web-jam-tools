import { assertEquals } from "@std/assert";
import { type QueueItemEvidence, reviewQueue } from "../src/director/review_queue.ts";

function item(number: number): QueueItemEvidence {
  const head = "a".repeat(40), base = "b".repeat(40);
  return {
    pullRequest: {
      repository: "WebJamApps/example",
      number,
      title: `PR ${number}`,
      state: "open",
      draft: false,
      owner: "author",
      headRepository: "WebJamApps/example",
      head,
      base,
      baseBranch: "dev",
    },
    currentBaseTip: base,
    activeAuthor: false,
    repairInProgress: false,
    repairAccess: "allowed",
    branch: { head, baseTip: base, state: "current" },
    version: { head, baseTip: base, state: "not-applicable" },
    review: {
      head,
      reviewedHead: head,
      baseTip: base,
      reviewedBaseTip: base,
      independent: true,
      reviewer: "Codex — GPT-6.3 Astra",
      checks: "passed",
      mergeable: "clean",
      findings: {
        reviews: [{
          submittedAt: "2026-12-18T09:00:00Z",
          body:
            "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra",
        }],
        comments: [],
      },
    },
  };
}

Deno.test("four approvals pause new work while fifth approval and repairs remain visible", () => {
  const first = [1, 2, 3, 4].map(item);
  assertEquals(reviewQueue(first).mayAssignNewIssues, false);
  const fifth = reviewQueue([...first, item(5)]);
  assertEquals(fifth.ready, 5);
  assertEquals(reviewQueue(first, null).mayAssignNewIssues, true);
  const movedTip = "c".repeat(40);
  const changed = {
    ...first[0],
    currentBaseTip: movedTip,
    branch: {
      head: first[0].pullRequest.head,
      baseBranch: "dev",
      baseTip: movedTip,
      reportedBase: first[0].pullRequest.base,
      reportedBaseState: "ancestor" as const,
      state: "behind" as const,
    },
    version: {
      head: first[0].pullRequest.head,
      baseBranch: "dev",
      baseTip: movedTip,
      state: "not-applicable" as const,
    },
  };
  const afterMerge = reviewQueue([changed, ...first.slice(1)]);
  assertEquals(afterMerge.items[0].action, "repair-base");
  assertEquals(afterMerge.ready, 3);
  assertEquals(afterMerge.mayAssignNewIssues, true);
});

Deno.test("unknown evidence and active drafts stay out of the ready count", () => {
  const draft = item(1);
  draft.pullRequest.draft = true;
  draft.activeAuthor = true;
  const unknown = { ...item(2), currentBaseTip: undefined };
  const changed = item(3);
  changed.review = { ...changed.review!, reviewedHead: "d".repeat(40) };
  const decisions = reviewQueue([draft, unknown, changed]);
  assertEquals(decisions.items.map((row) => row.action), ["active", "blocked", "review"]);
  assertEquals(decisions.ready, 0);
});

Deno.test("an approved feature-target draft waits without occupying a ready slot", () => {
  const dependent = item(1);
  dependent.pullRequest.draft = true;
  dependent.pullRequest.baseBranch = "topic/parent";
  const result = reviewQueue([dependent], 1);
  assertEquals(result.ready, 0);
  assertEquals(result.uncertain, 0);
  assertEquals(result.mayAssignNewIssues, true);
  assertEquals(result.items[0].action, "blocked");
  assertEquals(
    result.items[0].reason,
    "The target topic/parent must land and the final comparison needs review",
  );
  const promotion = item(2);
  promotion.pullRequest.baseBranch = "main";
  assertEquals(reviewQueue([promotion]).ready, 1);
  const retargeted = { ...item(3), dependentCondition: "waiting" as const };
  const afterRetarget = reviewQueue([retargeted], 1);
  assertEquals(afterRetarget.ready, 0);
  assertEquals(afterRetarget.mayAssignNewIssues, true);
  const unreadable = reviewQueue([{ ...retargeted, dependentCondition: "unknown" }], 1);
  assertEquals(unreadable.ready, 0);
  assertEquals(unreadable.mayAssignNewIssues, false);
  const reconciled = item(4);
  assertEquals(reviewQueue([reconciled]).ready, 1);
  reconciled.review = { ...reconciled.review!, reviewedBaseTip: "f".repeat(40) };
  assertEquals(reviewQueue([reconciled]).ready, 0);
});

Deno.test("a conflict needs repair while a restricted fork is held", () => {
  const conflicting = item(1);
  conflicting.review = { ...conflicting.review!, mergeable: "conflicting" };
  const restricted = item(2);
  const movedTip = "c".repeat(40);
  restricted.currentBaseTip = movedTip;
  restricted.branch = {
    head: restricted.pullRequest.head,
    baseBranch: "dev",
    baseTip: movedTip,
    reportedBase: restricted.pullRequest.base,
    reportedBaseState: "ancestor",
    state: "behind",
  };
  restricted.version = {
    head: restricted.pullRequest.head,
    baseBranch: "dev",
    baseTip: movedTip,
    state: "not-applicable",
  };
  restricted.repairAccess = "denied";
  assertEquals(reviewQueue([conflicting, restricted]).items.map((row) => row.action), [
    "repair-base",
    "blocked",
  ]);
});

Deno.test("unknown evidence cannot allow a fifth issue assignment", () => {
  const unknown = { ...item(4), currentBaseTip: undefined };
  const result = reviewQueue([item(1), item(2), item(3), unknown]);
  assertEquals(result.ready, 3);
  assertEquals(result.mayAssignNewIssues, false);
});

Deno.test("approved idle drafts count toward the limit while an active author retains the draft", () => {
  const drafts = [1, 2, 3, 4].map(item).map((entry) => ({
    ...entry,
    pullRequest: { ...entry.pullRequest, draft: true },
  }));
  const queue = reviewQueue(drafts);
  assertEquals(queue.ready, 4);
  assertEquals(queue.mayAssignNewIssues, false);
  drafts[0].activeAuthor = true;
  assertEquals(reviewQueue(drafts).items[0].action, "active");
});

Deno.test("equal base metadata does not hide a behind branch or required version bump", () => {
  const behind = item(1);
  behind.branch = { ...behind.branch!, state: "behind" };
  const version = item(2);
  version.version = { ...version.version!, state: "needs-bump" };
  const unknown = item(3);
  unknown.branch = { ...unknown.branch!, state: "unknown" };
  const stale = item(4);
  stale.version = { ...stale.version!, head: "d".repeat(40) };
  const active = item(5);
  active.activeAuthor = true;
  active.branch = { ...active.branch!, state: "behind" };
  assertEquals(
    reviewQueue([behind, version, unknown, stale, active]).items.map((row) => row.action),
    [
      "repair-base",
      "repair-base",
      "blocked",
      "blocked",
      "active",
    ],
  );
});
