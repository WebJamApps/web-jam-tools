/** Merge fresh provider windows and direct operator reports without overriding exhaustion. */
import { readCodexCapacity } from "./codex_capacity.ts";
import { type Allowance, operatorCapacity } from "./operator_capacity.ts";
import { type Capacity, readAgyClaudeUsage, readAgyGeminiCapacity } from "./quota.ts";
import type { DirectorOptions } from "./run.ts";

export async function toolCapacity(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
  dependencies: {
    operator?: typeof operatorCapacity;
    provider?: (allowance: Allowance) => Promise<{ status: Capacity }>;
  } = {},
): Promise<Capacity> {
  const human = await (dependencies.operator ?? operatorCapacity)(runId, allowance, options);
  const provider = await (dependencies.provider ?? (async (name) => {
    if (name === "codex") return await readCodexCapacity(options);
    if (name === "agy-claude-gpt") return await readAgyClaudeUsage(options.now?.(), options.env);
    if (name === "agy-gemini") return await readAgyGeminiCapacity(options.now?.(), options.env);
    return { status: "unknown" as const };
  }))(allowance);
  if (human === "exhausted" || provider.status === "exhausted") return "exhausted";
  if (human === "unknown" || !["available", "unknown"].includes(provider.status)) return "unknown";
  return human === "available" || provider.status === "available" ? "available" : "unknown";
}
