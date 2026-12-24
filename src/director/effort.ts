/** Director effort selection; explicit operator settings are never silently changed. */
import { supportedNewLaunch } from "./launch_models.ts";
export type EffortContext = "ordinary" | "sensitive" | "repeated-defect" | "new-finding";
export type EffortChoice = { effort: string; reason: string } | { error: string };

export function chooseEffort(input: {
  context: EffortContext;
  supported: readonly string[];
  explicit?: string;
  supportedDefault?: string;
}): EffortChoice {
  if (
    !input ||
    !["ordinary", "sensitive", "repeated-defect", "new-finding"].includes(input.context) ||
    !Array.isArray(input.supported) || !input.supported.length ||
    input.supported.some((value) => typeof value !== "string" || !value)
  ) return { error: "Effort support is unreadable" };
  if (input.explicit !== undefined) {
    return input.supported.includes(input.explicit)
      ? { effort: input.explicit, reason: "Explicit operator selection" }
      : { error: "The requested effort is unsupported or unverified" };
  }
  const desired = input.context === "sensitive" || input.context === "repeated-defect"
    ? "xhigh"
    : "high";
  if (input.supported.includes(desired)) {
    return {
      effort: desired,
      reason: desired === "xhigh"
        ? "Sensitive work or a reproduced defect"
        : "Routine automatic selection",
    };
  }
  if (input.supportedDefault && input.supported.includes(input.supportedDefault)) {
    return {
      effort: input.supportedDefault,
      reason: `${desired} is unavailable; using the verified provider default`,
    };
  }
  return { error: `The automatic ${desired} choice and a supported default are unavailable` };
}

/** The local Codex model cache is the source for the current tool's supported levels. */
export async function codexEfforts(model: string, codexHome: string): Promise<string[]> {
  if (!supportedNewLaunch("codex", model)) throw new Error("Codex model is unavailable");
  const value: unknown = JSON.parse(await Deno.readTextFile(`${codexHome}/models_cache.json`));
  if (
    !value || typeof value !== "object" || !Array.isArray((value as { models?: unknown }).models)
  ) throw new Error("Codex model cache is unreadable");
  const matches = (value as { models: Array<Record<string, unknown>> }).models.filter((entry) =>
    entry && entry.slug === model
  );
  if (matches.length !== 1 || !Array.isArray(matches[0].supported_reasoning_levels)) {
    throw new Error("Codex model support is ambiguous");
  }
  const levels = matches[0].supported_reasoning_levels.map((item: unknown) =>
    item && typeof item === "object" ? (item as { effort?: unknown }).effort : undefined
  );
  if (!levels.length || levels.some((level: unknown) => typeof level !== "string" || !level)) {
    throw new Error("Codex effort support is unreadable");
  }
  return levels as string[];
}
