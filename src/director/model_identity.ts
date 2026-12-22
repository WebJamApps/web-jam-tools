/** Resolve a supported model slug or named label to its common review identity. */
import { AGY_MODEL_FAMILIES } from "../../hooks/lib/check_agy_model.ts";
import { CLAUDE_LABELS, CODEX_LABELS } from "./dispatch.ts";

const names = new Set([
  ...Object.values(CLAUDE_LABELS),
  ...Object.values(CODEX_LABELS),
  ...AGY_MODEL_FAMILIES.map((item) => item.label),
  "Helium",
  "Josh",
].map((item) => item.toLowerCase()));

/** Every name that can sign, review or be asked for. */
export const MODEL_NAMES: ReadonlySet<string> = names;

/** The exact Sonnet model that a signature names, because its two versions rank differently. */
export function signedSonnet(author: string): string | undefined {
  const version = /\bsonnet 5\.([56])\b/i.exec(author)?.[1];
  return version && `claude-sonnet-5-${version}`;
}

export function modelIdentity(value: string): string | undefined {
  // Recognize review contributors independently of the agy launch allowlist.
  if (/^gemini-helium(?:-(?:low|medium|high|xhigh))?$/.test(value)) return "helium";
  const named = CODEX_LABELS[value] ?? CLAUDE_LABELS[value] ??
    AGY_MODEL_FAMILIES.find((item) => value === `${item.slugStem}-high`)?.label;
  if (named) return named.toLowerCase();
  const lower = value.toLowerCase();
  return names.has(lower) ? lower : undefined;
}
