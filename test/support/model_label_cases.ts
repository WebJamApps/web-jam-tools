/** Machine-readable tier order installed before the Helium switch. */
export const INSTALLED_TIER_ORDER =
  "## The tier order\n\n**Luna → Haiku → Terra = Sonnet → Hydrogen → Sol = Opus → Astra = Neon = Carbon → Fable**\n\n## Next\n";

export const OPUS_56_ROW = "| 6 | `Opus` | Claude Opus 5.6 | Claude Code | high |";

/** Literal cases from "Model-label cases" in the tier-order design. */
export const MODEL_LABEL_NAMES = [
  "Astra",
  "Carbon",
  "Fable",
  "Haiku",
  "Helium",
  "Hydrogen",
  "Luna",
  "Neon",
  "Opus",
  "Sol",
  "Sonnet",
  "Terra",
];
export const ESCALATION_REASON = "Josh chose Fable for the open case list";
export const MODEL_LABEL_CASES: Array<{
  labels: string[];
  reason?: string;
  error?: string;
}> = [
  { labels: ["Terra"] },
  { labels: ["Sol"] },
  { labels: ["Sonnet"] },
  { labels: ["Argon"], error: "retired model label" },
  { labels: ["Hydrogen"] },
  { labels: ["Helium"] },
  { labels: ["Helium", "Hydrogen"], error: "forbidden model-label combination" },
  { labels: ["Helium", "Sol"], error: "forbidden model-label combination" },
  { labels: ["Terra", "Sonnet"] },
  { labels: ["Sonnet", "Terra"] },
  { labels: ["Sol", "Argon"], error: "retired model label" },
  { labels: ["Sol", "Hydrogen"], error: "forbidden model-label combination" },
  { labels: ["Argon", "Hydrogen"], error: "retired model label" },
  { labels: ["Sol", "Argon", "Hydrogen"], error: "retired model label" },
  { labels: ["Hydrogen", "Argon", "Sol"], error: "retired model label" },
  { labels: ["Sonnet", "Sonnet"] },
  { labels: ["Sonnet"], reason: "   " },
  { labels: ["Flash"], error: "retired model label" },
  { labels: ["Opus"] },
  { labels: ["Neon"] },
  { labels: ["Carbon"] },
  { labels: ["Carbon"], reason: "   " },
  { labels: ["Neon", "Carbon"], error: "forbidden model-label combination" },
  { labels: ["Sol", "Carbon"], error: "forbidden model-label combination" },
  { labels: ["Carbon", "Fable"], reason: "x" },
  { labels: ["Opus"], reason: "   " },
  { labels: ["Fable"], error: "Fable needs an escalation reason" },
  { labels: ["Fable"], reason: "x" },
  { labels: ["Opus", "Fable"], reason: "x" },
  { labels: ["Fable", "Opus"], error: "Fable needs an escalation reason" },
  { labels: ["Fable", "Sonnet"], reason: "x" },
  { labels: ["Fable", "Josh"], reason: "x" },
  { labels: ["fable"], reason: "x", error: "no model label" },
  { labels: ["Needs Design", "Opus"], reason: "closed case list is unavailable" },
  { labels: ["Sonnet", "Sol"], reason: "x", error: "forbidden model-label combination" },
  { labels: ["Terra", "Hydrogen"], reason: "x", error: "forbidden model-label combination" },
  { labels: ["Sol", "Opus"] },
  { labels: ["Astra", "Sol"], error: "forbidden model-label combination" },
  { labels: ["Astra", "Opus"], error: "forbidden model-label combination" },
  { labels: ["Hydrogen", "Astra"], reason: "x", error: "forbidden model-label combination" },
  { labels: ["Sonnet", "Sol", "Opus"], reason: "x", error: "forbidden model-label combination" },
  { labels: [], error: "no model label" },
  { labels: ["Josh"] },
  { labels: ["Sonnet / Sol"], error: "no model label" },
  { labels: ["sonnet"], error: "no model label" },
  { labels: ["Bogus"], error: "no model label" },
];
