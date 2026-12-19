/** Resolve a supported model slug or named label to its common review identity. */
import { AGY_MODEL_FAMILIES } from "../../hooks/lib/check_agy_model.ts";
import { CLAUDE_LABELS, CODEX_LABELS } from "./dispatch.ts";

const names = new Set([
  ...Object.values(CLAUDE_LABELS),
  ...Object.values(CODEX_LABELS),
  ...AGY_MODEL_FAMILIES.map((item) => item.label),
  "Josh",
].map((item) => item.toLowerCase()));

export function modelIdentity(value: string): string | undefined {
  const named = CODEX_LABELS[value] ?? CLAUDE_LABELS[value] ??
    AGY_MODEL_FAMILIES.find((item) => value === `${item.slugStem}-high`)?.label;
  if (named) return named.toLowerCase();
  const lower = value.toLowerCase();
  return names.has(lower) ? lower : undefined;
}
