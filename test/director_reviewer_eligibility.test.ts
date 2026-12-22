import { assertEquals, assertThrows } from "@std/assert";
import { parseReviewRanks, reviewerEligible } from "../src/director/reviewer_eligibility.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";

import { INSTALLED_TIER_ORDER as installed } from "./support/model_label_cases.ts";

Deno.test("either installed shared name preserves rank and independent review during migration", () => {
  const labels = loadModelLabels();
  for (const name of ["Hydrogen", "Helium"]) {
    const ranks = parseReviewRanks(installed.replace("Hydrogen", name), labels);
    assertEquals(ranks.hydrogen, 3);
    assertEquals(ranks.helium, 3);
    for (const worker of ["Helium", "gemini-helium", "gemini-helium-high", "gemini-helium-xhigh"]) {
      assertEquals(reviewerEligible(worker, "Helium", [], ranks), false);
      assertEquals(reviewerEligible(worker, "Sonnet", [], ranks), false);
      assertEquals(reviewerEligible(worker, "Opus", [], ranks), true);
      assertEquals(reviewerEligible(worker, "Neon", ["gemini-4-neon-high"], ranks), false);
    }
    assertEquals(reviewerEligible("gemini-4-hydrogen-high", "Helium", [], ranks), true);
    assertEquals(reviewerEligible("Hydrogen", "Helium", ["gemini-helium"], ranks), false);
    assertEquals(reviewerEligible("gemini-helium-unknown", "Opus", [], ranks), false);
  }
});

Deno.test("only the shared name on rung four can bridge the two label lists", () => {
  const labels = loadModelLabels();
  for (
    const bad of [
      installed.replace(" = Carbon", ""),
      installed.replace("Hydrogen → ", ""),
      installed.replace("Hydrogen", "Other"),
      installed.replace("Hydrogen → Sol", "Sol → Hydrogen"),
      installed.replace("Hydrogen", "Hydrogen = Hydrogen"),
      installed.replace("Hydrogen", "Hydrogen → Helium"),
      installed.replace("Hydrogen", "Hydrogen = Helium"),
    ]
  ) assertThrows(() => parseReviewRanks(bad, labels));
});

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
  const document = installed;
  const ranks = parseReviewRanks(document, labels);
  assertEquals(reviewerEligible("claude-opus-5-5", "Astra", [], ranks), true);
  assertEquals(reviewerEligible("claude-opus-5-5", "Sonnet", [], ranks), false);
  assertEquals(reviewerEligible("claude-opus-5-6", "claude-opus-5-5", [], ranks), false);
  assertEquals(reviewerEligible("claude-sonnet-5-6", "Sonnet", [], ranks), false);
  assertEquals(reviewerEligible("claude-opus-5-6", "Astra", ["claude-opus-5-5"], ranks), true);
  assertEquals(reviewerEligible("claude-opus-5-6-extra", "Astra", [], ranks), false);
  assertEquals(reviewerEligible("gpt-6.1-terra", "Astra", ["gpt-6.3-astra"], ranks), false);
  assertEquals(reviewerEligible("gpt-6.1-terra", "Astra", ["unknown"], ranks), false);
  assertThrows(() => parseReviewRanks(document.replace(" = Carbon", ""), labels));
  assertThrows(() => parseReviewRanks(document + document, labels));
});
