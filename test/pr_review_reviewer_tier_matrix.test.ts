import { assertFalse, assertStringIncludes } from "@std/assert";

Deno.test("reviewer selection points to the tier design, without a stale local matrix", async () => {
  const text = (await Deno.readTextFile("skills/pr-review/SKILL.md")).replace(/\s+/g, " ");
  assertStringIncludes(text, "model-tier-order-design-2026-10-02.md");
  assertStringIncludes(text, "How the order is used");
  assertStringIncludes(text, "A direct named invocation by Josh authorizes the current reviewer");
  assertStringIncludes(
    text,
    "Direct means that Josh typed it in this session, not passed on by an agent or script. Any other request, one from Director included, is an automatic review.",
  );
  assertStringIncludes(text, "Follow the master designs for automatic reviewer selection");
  assertFalse(text.includes("Luna → Haiku → Flash → Sol = Astra = Sonnet → Opus"));
  assertFalse(text.includes("| Astra | Opus or Josh |"));
});

Deno.test("other documents take automatic reviewer selection from the tier design", async () => {
  for (const file of ["AGENTS.md", "docs/ai-team-playbook.md"]) {
    const text = (await Deno.readTextFile(file)).replace(/\s+/g, " ");
    assertStringIncludes(
      text,
      "Automatic reviewer selection follows “How the order is used”, item 3, in `~/Dropbox/web-jam-llms/Token_Savings/model-tier-order-design-2026-10-02.md`",
      file,
    );
    assertFalse(text.includes("Reviewer-tier pairing follows that order"), file);
    assertFalse(text.includes("This ordering governs automatic reviewer selection"), file);
  }
});

Deno.test("fix-pr takes the version rule from the review design", async () => {
  const text = (await Deno.readTextFile("skills/fix-pr/SKILL.md")).replace(/\s+/g, " ");
  assertStringIncludes(
    text,
    "under “The version check” in `~/Dropbox/web-jam-llms/Token_Savings/pr-review-self-posting-design-2026-08-22.md`",
  );
  assertFalse(text.includes("rule kept in `skills/pr-review/SKILL.md`"));
});
