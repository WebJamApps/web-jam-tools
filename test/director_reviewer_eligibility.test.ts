import { assertEquals, assertThrows } from "@std/assert";
import { parseReviewRanks, reviewerEligible } from "../src/director/reviewer_eligibility.ts";

Deno.test("review eligibility follows the tier design and all contributors", () => {
  const labels = new Set([
    "Luna",
    "Haiku",
    "Terra",
    "Sonnet",
    "Hydrogen",
    "Sol",
    "Opus",
    "Astra",
    "Neon",
    "Carbon",
    "Fable",
  ]);
  const document =
    "## The tier order\n\n**Luna → Haiku → Terra = Sonnet → Hydrogen → Sol = Opus → Astra = Neon = Carbon → Fable**\n\n## Next\n";
  const ranks = parseReviewRanks(document, labels);
  assertEquals(reviewerEligible("claude-opus-5-5", "Astra", [], ranks), true);
  assertEquals(reviewerEligible("claude-opus-5-5", "Sonnet", [], ranks), false);
  assertEquals(reviewerEligible("gpt-6.1-terra", "Astra", ["gpt-6.3-astra"], ranks), false);
  assertEquals(reviewerEligible("gpt-6.1-terra", "Astra", ["unknown"], ranks), false);
  assertThrows(() => parseReviewRanks(document.replace(" = Carbon", ""), labels));
  assertThrows(() => parseReviewRanks(document + document, labels));
});
