/** Resolve review rungs from the single maintained tier design. */
import { join } from "@std/path";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { modelIdentity } from "./model_identity.ts";
import { availableReviewer } from "./launch_models.ts";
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

/**
 * Every rank a model may hold, from its named peers (tier-order design, "Sonnet and Helium on Rung
 * 4"). One label covers two Sonnet versions, so a family name that hides the version gives both.
 * Empty means no rank is known.
 */
export function modelRanks(value: string, ranks: ReviewRanks): number[] {
  const identity = modelIdentity(value);
  if (!identity) return [];
  const version = value.replace(/-high$/, "");
  const shared = Object.hasOwn(ranks, "helium") ? "helium" : "hydrogen";
  let peers = [identity];
  if (version === "claude-sonnet-5-5") peers = ["terra"];
  else if (version === "claude-sonnet-5-6") peers = [shared];
  else if (identity === "sonnet") peers = ["terra", shared];
  else if (version === "claude-opus-5-5") peers = ["sol"];
  const found = peers.map((peer) => ranks[peer]);
  return found.every(Number.isSafeInteger) ? found : [];
}

/** True when the reviewer ranks at least as high as the contributor whatever their versions are. */
function outranks(reviewer: string, contributor: string, ranks: ReviewRanks): boolean {
  const own = modelRanks(reviewer, ranks), others = modelRanks(contributor, ranks);
  return own.length > 0 && others.length > 0 && Math.max(...others) <= Math.min(...own);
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
  if (!availableReviewer(reviewer)) return false;
  return [worker, ...contributors].every((name) => outranks(reviewer, name, ranks));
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
