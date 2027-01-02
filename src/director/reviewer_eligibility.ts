/** Resolve review rungs from the single maintained tier design. */
import { join } from "@std/path";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { modelIdentity } from "./model_identity.ts";
import { availableReviewer } from "./launch_models.ts";
import type { PlanEvidence } from "./plan.ts";

export type ReviewRanks = Record<string, number>;

/** The published tier design, inside the home folder's installed tools checkout. */
export const TIER_DESIGN = "WebJamApps/web-jam-tools/publications/model-tier-order-1.32.0.md";

export function parseReviewRanks(document: string, labels: ReadonlySet<string>): ReviewRanks {
  const sections = [
    ...document.matchAll(/^## The tier order\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm),
  ];
  if (sections.length !== 1) throw new Error("The model tier order section is ambiguous");
  const section = sections[0][1];
  const rows = section?.match(/^\*\*([^\n]+→[^\n]+)\*\*$/gm) ?? [];
  if (rows.length !== 1) throw new Error("The model tier order is unreadable");
  const ranks: ReviewRanks = {};
  const rungs = rows[0].slice(2, -2).split("→");
  for (const [index, rung] of rungs.entries()) {
    for (const raw of rung.split("=")) {
      const name = raw.trim();
      if (!labels.has(name) || Object.hasOwn(ranks, name.toLowerCase())) {
        throw new Error("The model tier order is ambiguous");
      }
      ranks[name.toLowerCase()] = index;
    }
  }
  // Only the single installed name on rung four can supply its counterpart's rank. The line and
  // the label list switch separately, so a line naming a label the list lacks was refused above.
  // Hydrogen keeps its rank as a past contributor after its label is gone. Identities stay distinct.
  const shared = rungs[3]?.trim();
  if (shared === "Hydrogen" && !Object.hasOwn(ranks, "helium")) {
    if (labels.has("Helium")) ranks.helium = ranks.hydrogen;
  } else if (shared === "Helium" && !Object.hasOwn(ranks, "hydrogen")) {
    ranks.hydrogen = ranks.helium;
  } else {
    throw new Error("Expected one shared model on the fourth review rung");
  }
  if ([...labels].some((label) => !Object.hasOwn(ranks, label.toLowerCase()))) {
    throw new Error("The model tier order is incomplete");
  }
  // During the 5.6 rollout the machine line still groups Opus with Sol.
  // Accept the promotion only when the design explicitly places the current
  // Claude Code version on Astra's rung. Older documents retain their ranks.
  // Later subsections contain historical benchmark tables for earlier versions.
  const [roster] = section.split(/^### /m, 1);
  const opusRows = roster.split("\n").filter((line) => /^\|[^|]+\|\s*`Opus`\s*\|/.test(line));
  if (opusRows.length) {
    const [, rung, , model, tool] = opusRows[0].split("|").map((cell) => cell.trim());
    if (
      opusRows.length === 1 && model === "Claude Opus 5.5" &&
      ranks.opus === ranks.sol && rung === String(ranks.sol + 1)
    ) return ranks;
    if (
      opusRows.length !== 1 || tool !== "Claude Code" || model !== "Claude Opus 5.6" ||
      rung !== String(ranks.astra + 1) ||
      (ranks.opus !== ranks.sol && ranks.opus !== ranks.astra)
    ) {
      throw new Error("The Opus review tier is ambiguous");
    }
    ranks.opus = ranks.astra;
  }
  return ranks;
}

export async function readReviewRanks(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): Promise<ReviewRanks> {
  const home = env("HOME");
  if (!home) throw new Error("The model tier design is unavailable");
  const path = join(home, TIER_DESIGN);
  const stat = await Deno.stat(path);
  if (!stat.isFile || stat.size > 8 * 1024 * 1024) {
    throw new Error("The model tier design is unreadable");
  }
  return parseReviewRanks(await Deno.readTextFile(path), loadModelLabels());
}

/**
 * A model's review rung. Sonnet 5.6 shares Helium's and Sonnet 5.5 keeps the one written for the
 * Sonnet label. Opus 5.5 stays beside Sol, whichever rung the Opus label has now. Where the version is unknown, take the rung that cannot admit a wrong review: the
 * `highest` for a contributor and the `lowest` for a reviewer.
 */
export function reviewRank(
  model: string,
  ranks: ReviewRanks,
  unknown: "highest" | "lowest",
): number | undefined {
  const identity = modelIdentity(model);
  if (!identity) return undefined;
  if (/^claude-opus-5-5(-high)?$/.test(model)) return ranks.sol ?? ranks.opus;
  if (identity !== "sonnet" || model.startsWith("claude-sonnet-5-5")) return ranks[identity];
  const current = ranks.helium ?? ranks.hydrogen ?? ranks.sonnet;
  if (model === "claude-sonnet-5-6") return current;
  return Math[unknown === "highest" ? "max" : "min"](current, ranks.sonnet);
}

export function reviewerEligible(
  worker: string,
  reviewer: string,
  contributors: string[],
  ranks: ReviewRanks,
): boolean {
  const author = modelIdentity(worker), selected = modelIdentity(reviewer);
  if (!author || !selected || selected === author || !Array.isArray(contributors)) return false;
  const names = [worker, ...contributors];
  if (names.some((name) => !modelIdentity(name) || modelIdentity(name) === selected)) return false;
  if (selected === "josh") return true;
  if (!availableReviewer(reviewer)) return false;
  const reviewerRank = reviewRank(reviewer, ranks, "lowest");
  return Number.isSafeInteger(reviewerRank) &&
    names.every((name) => {
      const rank = reviewRank(name, ranks, "highest");
      return Number.isSafeInteger(rank) && rank! <= reviewerRank!;
    });
}

export function withReviewerEligibility(evidence: PlanEvidence, ranks: ReviewRanks): PlanEvidence {
  return {
    ...evidence,
    choices: Object.fromEntries(
      Object.entries(evidence.choices).map(([key, choices]) => [
        key,
        choices.map((choice) => ({
          ...choice,
          reviewerEligible: choice.reviewerEligible &&
            reviewerEligible(choice.worker, choice.reviewer, evidence.contributors[key], ranks),
        })),
      ]),
    ),
  };
}
