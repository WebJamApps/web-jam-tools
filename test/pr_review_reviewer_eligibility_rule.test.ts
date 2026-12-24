import { assert, assertFalse, assertStringIncludes } from "@std/assert";

const text = (await Deno.readTextFile("skills/pr-review/SKILL.md")).replace(/\s+/g, " ");

Deno.test("review eligibility uses the master design and fails closed before diff", () => {
  for (
    const required of [
      "pr-review-self-posting-design-2026-08-22.md",
      "model-tier-order-design-2026-10-02.md",
      "If any required file is unreadable, STOP",
      "A model must not review its own implementation or behavioral fixes",
      "ask Josh, and post nothing",
      "Check reviewer eligibility before reading the diff",
      "If an automated review already covers the current head, STOP",
      "Josh's explicit attribution",
    ]
  ) assertStringIncludes(text, required);
  assert(
    text.indexOf("Check reviewer eligibility before reading the diff") < text.indexOf("gh pr diff"),
  );
  assertFalse(text.includes("Stop if this session wrote or pushed any commit on the PR"));
});

Deno.test("re-review handles incremental ranges and rebases", () => {
  for (
    const required of [
      "after the latest automated review through the captured head",
      "not an ancestor of the head",
      "review the whole PR against its base",
      "Do not ask Josh merely because it was rebased",
      "compare/<last_review_sha>...<head_sha>",
      "--head-sha <HEAD_SHA>",
    ]
  ) assertStringIncludes(text, required);
});
