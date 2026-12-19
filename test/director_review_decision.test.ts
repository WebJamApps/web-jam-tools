import { assertEquals } from "@std/assert";
import { decideReview, type ReviewEvidence } from "../src/director/review_decision.ts";

function review(verdict: "approved" | "must" | "suggestion"): string {
  const must = verdict === "must";
  const suggestions = verdict === "suggestion";
  return `## PR Review Summary
**${must ? "🛑 Changes Requested" : "✅ Approved"}**

${must ? "### 🛑 Must Fix Items\n- 🛑 Fix bug" : "### Must Fix Items\n✅ None"}

${suggestions ? "### 🟡 Suggestions\n- 🟡 Remove debug" : "### Suggestions\n✅ None"}

### Checklist Verification
- **Mergeability**: ✅ Clean.

### Nits
✅ None

🤖 Reviewed by Codex — GPT-6.3 Astra`;
}

function evidence(verdict: "approved" | "must" | "suggestion"): ReviewEvidence {
  return {
    findings: {
      reviews: [{ body: review(verdict), submittedAt: "2026-12-18T09:00:00Z" }],
      comments: [],
    },
    head: "head",
    reviewedHead: "head",
    baseTip: "base",
    reviewedBaseTip: "base",
    reviewer: "Codex — GPT-6.3 Astra",
    independent: true,
    checks: "passed",
    mergeable: "clean",
  };
}

Deno.test("review routes must-fix, small suggestions, and clean approval", () => {
  assertEquals(decideReview(evidence("must")).kind, "fix-implementer");
  assertEquals(
    decideReview({ ...evidence("suggestion"), onlySmallSuggestions: true }).kind,
    "fix-small",
  );
  assertEquals(decideReview(evidence("suggestion")).kind, "fix-implementer");
  assertEquals(decideReview(evidence("approved")).kind, "ready");
});

Deno.test("unreadable evidence, changed refs and a contributor reviewer cannot approve", () => {
  const initial = evidence("approved");
  assertEquals(decideReview({ ...initial, findings: null }).kind, "blocked");
  assertEquals(decideReview({ ...initial, independent: false }).kind, "blocked");
  assertEquals(decideReview({ ...initial, reviewer: "other" }).kind, "blocked");
  assertEquals(decideReview({ ...initial, reviewedHead: "old" }).kind, "review");
  assertEquals(decideReview({ ...initial, reviewedBaseTip: "old" }).kind, "review");
  assertEquals(decideReview({ ...initial, checks: "unknown" }).kind, "blocked");
  assertEquals(decideReview({ ...initial, checks: "failed" }).kind, "fix-implementer");
  assertEquals(
    decideReview({
      ...initial,
      findings: {
        reviews: [{
          body: review("approved").replace("✅ None", "Unknown"),
          submittedAt: "2026-12-18T09:00:00Z",
        }],
        comments: [],
      },
    }).kind,
    "blocked",
  );
});
