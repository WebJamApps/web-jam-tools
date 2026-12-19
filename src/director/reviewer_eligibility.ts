/** Resolve review rungs from the single maintained tier design. */
import { join } from "@std/path";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { modelIdentity } from "./model_identity.ts";
import type { PlanEvidence } from "./plan.ts";

export type ReviewRanks = Record<string, number>;

export function parseReviewRanks(document: string, labels: ReadonlySet<string>): ReviewRanks {
  const sections = [
    ...document.matchAll(/^## The tier order\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm),
  ];
  if (sections.length !== 1) throw new Error("The model tier order section is ambiguous");
  const section = sections[0][1];
  const rows = section?.match(/^\*\*([^\n]+→[^\n]+)\*\*$/gm) ?? [];
  if (rows.length !== 1) throw new Error("The model tier order is unreadable");
  const ranks: ReviewRanks = {};
  for (const [index, rung] of rows[0].slice(2, -2).split("→").entries()) {
    for (const raw of rung.split("=")) {
      const name = raw.trim();
      if (!labels.has(name) || Object.hasOwn(ranks, name.toLowerCase())) {
        throw new Error("The model tier order is ambiguous");
      }
      ranks[name.toLowerCase()] = index;
    }
  }
  if (Object.keys(ranks).length !== labels.size) {
    throw new Error("The model tier order is incomplete");
  }
  return ranks;
}

export async function readReviewRanks(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): Promise<ReviewRanks> {
  const home = env("HOME");
  if (!home) throw new Error("The model tier design is unavailable");
  const path = join(
    home,
    "Dropbox",
    "web-jam-llms",
    "Token_Savings",
    "model-tier-order-design-2026-10-02.md",
  );
  const stat = await Deno.stat(path);
  if (!stat.isFile || stat.size > 8 * 1024 * 1024) {
    throw new Error("The model tier design is unreadable");
  }
  return parseReviewRanks(await Deno.readTextFile(path), loadModelLabels());
}

export function reviewerEligible(
  worker: string,
  reviewer: string,
  contributors: string[],
  ranks: ReviewRanks,
): boolean {
  const author = modelIdentity(worker), selected = modelIdentity(reviewer);
  if (!author || !selected || selected === author || !Array.isArray(contributors)) return false;
  const names = [author, ...contributors.map(modelIdentity)];
  if (names.some((name) => !name || name === selected)) return false;
  if (selected === "josh") return true;
  const reviewerRank = ranks[selected];
  return Number.isSafeInteger(reviewerRank) &&
    names.every((name) =>
      name !== undefined && Number.isSafeInteger(ranks[name]) && ranks[name] <= reviewerRank
    );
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
