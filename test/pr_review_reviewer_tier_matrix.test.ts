import { assertFalse, assertStringIncludes } from "@std/assert";

Deno.test("reviewer selection points to the tier design, without a stale local matrix", async () => {
  const text = (await Deno.readTextFile("skills/pr-review/SKILL.md")).replace(/\s+/g, " ");
  assertStringIncludes(text, "model-tier-order-design-2026-10-02.md");
  assertStringIncludes(text, "How the order is used");
  assertStringIncludes(text, "A direct named invocation by Josh authorizes the current reviewer");
  assertStringIncludes(text, "automatic reviewer");
  assertFalse(text.includes("Luna → Haiku → Flash → Sol = Astra = Sonnet → Opus"));
  assertFalse(text.includes("| Astra | Opus or Josh |"));
});
