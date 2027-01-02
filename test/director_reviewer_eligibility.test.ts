import { assertEquals, assertThrows } from "@std/assert";
import {
  parseReviewRanks,
  reviewerEligible,
  reviewRank,
  TIER_DESIGN,
} from "../src/director/reviewer_eligibility.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";

import {
  INSTALLED_TIER_ORDER as installed,
  OPUS_56_ROW as row,
} from "./support/model_label_cases.ts";

Deno.test("the published tier design supplies usable ranks for original and repaired heads", async () => {
  const document = await Deno.readTextFile(TIER_DESIGN.replace("WebJamApps/web-jam-tools/", ""));
  const ranks = parseReviewRanks(document, loadModelLabels());
  assertEquals(reviewerEligible("Astra", "claude-opus-5-6", [], ranks), true);
  assertEquals(reviewerEligible("Astra", "Terra", [], ranks), false);
  assertEquals(reviewerEligible("Haiku", "Terra", ["Astra"], ranks), false);
  assertEquals(reviewerEligible("Astra", "Opus", ["Opus"], ranks), false);
  assertEquals(reviewerEligible("Haiku", "Sonnet", ["Sonnet"], ranks), false);
});

Deno.test("Opus 5.6 and Astra can review independent peers across both rollout orders", () => {
  const labels = loadModelLabels();
  for (const name of ["Hydrogen", "Helium"]) {
    const old = installed.replace("Hydrogen", name);
    assertEquals(reviewerEligible("Astra", "Opus", [], parseReviewRanks(old, labels)), false);
    const previous = old.replace("## Next", "| 5 | `Opus` | Claude Opus 5.5 | Claude Code |");
    assertEquals(parseReviewRanks(previous, labels), parseReviewRanks(old, labels));
    for (const order of [old, old.replace("Sol = Opus → Astra", "Sol → Opus = Astra")]) {
      const document = order.replace(
        "## Next",
        row + "\n### History\n| 5 | `Opus` | Claude Opus 5.5 | Claude Code or agy |",
      );
      const ranks = parseReviewRanks(document, labels);
      assertEquals(reviewerEligible("gpt-6.3-astra", "claude-opus-5-6", [], ranks), true);
      assertEquals(reviewerEligible("Opus", "Astra", [], ranks), true);
      assertEquals(reviewerEligible("Astra", "claude-opus-5-5", [], ranks), false);
      assertEquals(reviewerEligible("Astra", "Opus", ["claude-opus-5-5"], ranks), false);
      assertEquals(reviewerEligible("Astra", "Opus", ["unknown"], ranks), false);
      assertEquals(reviewerEligible("Astra", "Opus", ["Fable"], ranks), false);
      assertEquals(reviewerEligible("Astra", "Sol", [], ranks), false);
    }
  }
  for (
    const invalid of [
      row + "\n" + row,
      row.replace("6 | `Opus`", "7 | `Opus`"),
      row.replace("Claude Code", "agy"),
    ]
  ) {
    assertThrows(() => parseReviewRanks(installed.replace("## Next", invalid), labels));
  }
});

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

Deno.test("Sonnet 5.6 ranks with Helium, Sonnet 5.5 with Terra, and an unclear version admits less", () => {
  const labels = loadModelLabels();
  for (const name of ["Hydrogen", "Helium"]) {
    const ranks = parseReviewRanks(installed.replace("Hydrogen", name), labels);
    const may = (author: string, reviewer: string) => reviewerEligible(author, reviewer, [], ranks);
    assertEquals(may("claude-sonnet-5-5", "gpt-6.1-terra"), true);
    assertEquals(may("claude-sonnet-5-6", "gpt-6.1-terra"), false);
    assertEquals(may("Sonnet", "gpt-6.1-terra"), false);
    assertEquals(may("Helium", "claude-sonnet-5-6"), true);
    assertEquals(may("Helium", "claude-sonnet-5-5"), false);
    assertEquals(may("Helium", "Sonnet"), false);
    assertEquals(may("gpt-6.1-terra", "Sonnet"), true);
  }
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

/** Every line and label list the two independent switches can leave installed. */
function rolloutStages() {
  const both = loadModelLabels();
  const after = new Set([...both].filter((label) => label !== "Hydrogen"));
  const helium = installed.replace("Hydrogen", "Helium");
  const stages: Array<[string, Set<string>]> = [[installed, both], [helium, both], [helium, after]];
  return stages.flatMap(([line, labels]) =>
    [line, line.replace("Sol = Opus → Astra", "Sol → Opus = Astra")].map((order) =>
      parseReviewRanks(order.replace("## Next", row), labels)
    )
  );
}

Deno.test("both orders of the two switches leave every model on the same side of Sol", () => {
  const [first, ...rest] = rolloutStages();
  for (const stage of rest) {
    for (const name of Object.keys(first)) {
      assertEquals(Math.sign(stage[name] - stage.sol), Math.sign(first[name] - first.sol), name);
    }
    assertEquals(stage.opus, stage.astra);
    assertEquals(stage.hydrogen, stage.helium);
  }
});

Deno.test("each Sonnet version takes its named peer's rank at every stage", () => {
  const terra = "gpt-6.1-terra", helium = "gemini-helium-high", haiku = "claude-haiku-5-5";
  const claude = "claude-sonnet-5-6", agy = "claude-sonnet-5-5-high";
  for (const stage of rolloutStages()) {
    assertEquals(reviewRank(claude, stage, "highest"), stage.helium);
    assertEquals(reviewRank(agy, stage, "highest"), stage.terra);
    assertEquals(reviewRank("claude-sonnet-5-5", stage, "highest"), stage.terra);
    assertEquals(reviewRank("claude-opus-5-5", stage, "highest"), stage.sol);
    assertEquals(reviewRank("claude-sonnet-5-60", stage, "highest"), undefined);
    for (
      const [worker, reviewer, expected] of [
        [claude, helium, true],
        [helium, claude, true],
        [claude, terra, false],
        [terra, claude, true],
        [agy, helium, true],
        [helium, agy, false],
        [agy, terra, true],
        [terra, agy, true],
        // Two versions of one named model never review each other.
        [claude, agy, false],
        [agy, claude, false],
        // A hidden version counts as the higher contributor and the lower reviewer.
        ["Sonnet", terra, false],
        ["Sonnet", helium, true],
        [helium, "Sonnet", false],
        [terra, "Sonnet", true],
        ["claude-sonnet-5-60", "Astra", false],
      ] as const
    ) {
      assertEquals(
        reviewerEligible(worker, reviewer, [], stage),
        expected,
        `${worker} ${reviewer}`,
      );
    }
    // One 5.6 commit raises the reviewer that everyday work would otherwise accept.
    assertEquals(reviewerEligible(haiku, terra, [agy], stage), true);
    assertEquals(reviewerEligible(haiku, terra, [claude], stage), false);
  }
});

Deno.test("every reviewer the design names is eligible at every stage", () => {
  const pairs: Record<string, string[]> = {
    "gpt-6-luna": ["Terra", "Sonnet"],
    "claude-haiku-5-5": ["Terra", "Sonnet"],
    "gpt-6.1-terra": ["Helium", "Sonnet"],
    "claude-sonnet-5-5-high": ["Helium", "Opus"],
    "claude-sonnet-5-6": ["Helium", "Opus"],
    "gemini-helium-high": ["Opus", "claude-sonnet-5-6"],
    "gemini-4-hydrogen-high": ["Astra", "Opus"],
    "gpt-6.2-sol": ["Astra", "Opus"],
    "claude-opus-5-5": ["Neon"],
    "claude-opus-5-6": ["Neon", "Josh"],
    "gpt-6.3-astra": ["Neon", "Josh"],
    "gemini-4-neon-high": ["Astra", "Josh"],
    "gemini-4-carbon-high": ["Astra", "Neon", "Josh"],
    "claude-fable-5-2": ["Josh"],
  };
  for (const stage of rolloutStages()) {
    for (const [author, reviewers] of Object.entries(pairs)) {
      for (const reviewer of reviewers) {
        assertEquals(reviewerEligible(author, reviewer, [], stage), true, `${author} ${reviewer}`);
      }
      assertEquals(reviewerEligible(author, "Sol", [], stage), false, `${author} by held Sol`);
    }
    assertEquals(reviewerEligible("claude-fable-5-2", "Astra", [], stage), false);
  }
});

Deno.test("a rank line and label list that do not match are refused", () => {
  const both = loadModelLabels();
  const without = (name: string) => new Set([...both].filter((label) => label !== name));
  assertThrows(() => parseReviewRanks(installed, without("Hydrogen")));
  assertThrows(() => parseReviewRanks(installed.replace("Hydrogen", "Helium"), without("Helium")));
  // The previous matching pair stays readable and gives Helium no rank it was not installed with.
  const previous = parseReviewRanks(installed, without("Helium"));
  assertEquals(previous.helium, undefined);
  assertEquals(reviewRank("claude-sonnet-5-6", previous, "highest"), previous.hydrogen);
});
