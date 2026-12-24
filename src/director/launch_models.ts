/** Current launch policy; historical model identity remains independently readable. */
import { ACTIVE_AGY_MODEL_FAMILIES } from "../../hooks/lib/check_agy_model.ts";

export const CURRENT_CLAUDE_LABELS: Readonly<Record<string, string>> = {
  "claude-haiku-5-5": "Haiku",
  "claude-sonnet-5-6": "Sonnet",
  "claude-opus-5-6": "Opus",
};

export function currentOpusReviewer(name: string): boolean {
  return name.toLowerCase() === "opus" || CURRENT_CLAUDE_LABELS[name] === "Opus";
}

/** The hold also applies when continuing previously recorded agy work. */
export function heldAgyClaude(model: string): boolean {
  return model.startsWith("claude-");
}

/** Codex models that "Models on hold" keeps out of new work; their past work stays recognized. */
export const HELD_CODEX_MODELS: ReadonlySet<string> = new Set(["gpt-6.2-sol"]);

export function supportedNewLaunch(tool: string, model: string): boolean {
  if (tool === "claude-code") return Object.hasOwn(CURRENT_CLAUDE_LABELS, model);
  if (tool === "agy") {
    return !heldAgyClaude(model) &&
      ACTIVE_AGY_MODEL_FAMILIES.some((family) =>
        !["Sonnet", "Opus"].includes(family.label) && model === `${family.slugStem}-high`
      );
  }
  return false;
}
