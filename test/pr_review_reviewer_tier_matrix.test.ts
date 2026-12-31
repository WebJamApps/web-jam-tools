import { assertEquals, assertFalse, assertStringIncludes } from "@std/assert";

Deno.test("reviewer selection points to the tier design, without a stale local matrix", async () => {
  const text = (await Deno.readTextFile("skills/pr-review/SKILL.md")).replace(/\s+/g, " ");
  assertStringIncludes(text, "model-tier-order-1.32.0.md");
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
      "Automatic reviewer selection follows “How the order is used”, item 3, in `~/WebJamApps/web-jam-tools/publications/model-tier-order-1.32.0.md`",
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
    "under “The version check” in `~/WebJamApps/web-jam-tools/publications/pr-review-2.14.0.md`",
  );
  assertFalse(text.includes("rule kept in `skills/pr-review/SKILL.md`"));
});

Deno.test("reviewer assignment has one owner for the initial and repaired heads", async () => {
  const tier = "model-tier-order-1.32.0.md";
  const review = "pr-review-2.14.0.md";
  const order = await Deno.readTextFile("publications/" + tier);
  const workflow = await Deno.readTextFile("publications/" + review);
  const repair = await Deno.readTextFile("skills/fix-pr/design.md");
  const director = await Deno.readTextFile("skills/director/design.md");
  const route = tier + "#how-the-order-is-used";
  assertStringIncludes(order, "| Astra | Claude Opus 5.6 through `/pr-review` in Claude Code |");
  assertStringIncludes(order, "Second review after fixes");
  assertFalse(order.includes("triage table in the team playbook"));
  assertStringIncludes(order, "| The tier order text | [The tier order](#the-tier-order)");
  const fallback = order.split("#### Applying a quota fallback")[1].split("\n#")[0];
  assertStringIncludes(
    fallback,
    "../skills/fix-pr/design.md#protecting-the-reviewer-before-a-repair",
  );
  assertFalse(director.includes("](../../scripts/ci-failure-report.ts)"));
  assertFalse(director.includes("have the assigned worker publish"));
  for (const text of [workflow, repair, director]) {
    assertStringIncludes(text, route);
    assertFalse(text.includes("| Author | Default reviewer |"));
    assertFalse(text.includes("**Second review after fixes.**"));
  }
  assertStringIncludes(director, review + "#review-workflow");
  assertStringIncludes(repair, review + "#establishing-identity-and-authorship");
  assertStringIncludes(repair, "$fix-pr https://github.com/<owner>/<repo>/pull/<number>");
  const target = "#protecting-the-reviewer-before-a-repair";
  assertStringIncludes(director, "../fix-pr/design.md" + target);
  for (const skill of ["director", "fix-pr"]) {
    const entry = await Deno.readTextFile("skills/" + skill + "/SKILL.md");
    assertStringIncludes(entry, "design.md" + target);
    const design = await Deno.readTextFile("skills/" + skill + "/design.md");
    assertFalse(
      /~\/Downloads\/|\]\(\.\.\/\.\.\/hooks\/\)|\b(?:review|comment) .?\d{9,}\b/i.test(design),
    );
    assertFalse(
      /^>|^#+ .*\b(?:verbatim|decision record)\b|~\/Dropbox\/|\/home\/[^/]+\//im.test(design),
    );
  }
});

Deno.test("review matches signed repairs while Fix PR owns the signer and helper checks", async () => {
  const review = await Deno.readTextFile("publications/pr-review-2.14.0.md");
  const fix = await Deno.readTextFile("skills/fix-pr/design.md");
  const attribution = review.split("### Fix attribution")[1].split("\n### ")[0];
  assertStringIncludes(attribution, "../skills/fix-pr/design.md#the-comment");
  assertStringIncludes(attribution, "stop the review");
  assertFalse(attribution.includes("Fixed by"));
  assertStringIncludes(attribution, "fixer and the publisher");
  assertStringIncludes(fix, "Published by: Claude Code — <model>");
  assertStringIncludes(fix, "interim-v1");
  assertStringIncludes(fix, "helper-v2");
  assertStringIncludes(review, "Astra writes → Terra xhigh selected");
  const owners = fix.split("### Who publishes a delegated repair")[1].split("\n### ")[0];
  assertStringIncludes(owners, "Sonnet or Haiku in Claude Code");
  assertStringIncludes(owners, "Terra xhigh in Codex");
  assertStringIncludes(owners, "name another available independent reviewer");
  assertStringIncludes(fix, "the invoking process");
  assertStringIncludes(fix, "before any remote write or comment");
  assertStringIncludes(fix, "the helper is the publisher");
  assertFalse(fix.includes("Claude Code keeps its current push owner"));
  const delegate = await Deno.readTextFile("skills/delegate/SKILL.md");
  assertFalse(delegate.includes("migrating there from global"));
  assertEquals(delegate.split("model-tier-order-1.32.0.md").length, 2);
});
