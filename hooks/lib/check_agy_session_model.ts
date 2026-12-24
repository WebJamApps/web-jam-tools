/**
 * Helper logic for hooks/agy-model-guard.sh (web-jam-tools#432 scope item 7).
 *
 * Reads a shim-normalized PreToolUse payload (hooks/lib/agy_hook_shim.ts)
 * from stdin and checks its `modelName` field — carried directly in agy's
 * own payload (finding 7, unlike Claude Code, which exposes no model field
 * to hooks at all) — against the shared table of approved agy models in
 * hooks/lib/check_agy_model.ts (tier-order design, "The agy model guard").
 *
 * Every effort of an approved model passes on every tool call, so the operator can change effort
 * at any time without losing tools (tier-order design, "Choosing reasoning effort"). The hook cannot
 * tell who chose the effort, so it never tries to. Effort grants nothing else: each other guard
 * still decides its own actions.
 *
 * Fail OPEN when `modelName` is missing/empty: an unparseable/absent field is let through with
 * additionalContext telling the agent to verify the session model.
 */
import { ACTIVE_AGY_MODEL_FAMILIES, AGY_EFFORTS, agyModelLabel } from "./check_agy_model.ts";
import { checkAndConsumeWorkflowSwitch, type SwitchCheckResult } from "./workflow_switch.ts";

export interface SessionModelResult {
  allowed: boolean;
  reason?: string;
}

export const MISSING_MODEL_NOTE =
  "could not determine modelName; proceeding. Verify the agy session uses an approved agy model before continuing.";

function joinWithOr(items: readonly string[]): string {
  return items.length < 2
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/** The approved models, named from the shared table so the message can never list a stale set. */
function approvedModelsText(): string {
  const stems = joinWithOr(ACTIVE_AGY_MODEL_FAMILIES.map((family) => family.slugStem));
  const efforts = joinWithOr(AGY_EFFORTS.map(([slug]) => `-${slug}`));
  return `${stems}, each followed by one effort suffix (${efforts})`;
}

export function checkSessionModel(
  modelName: string | undefined | null,
  switchChecker?: (guardName: string) => SwitchCheckResult,
): SessionModelResult {
  if (!modelName?.trim()) {
    return { allowed: true, reason: MISSING_MODEL_NOTE };
  }
  if (agyModelLabel(modelName) !== undefined) {
    return { allowed: true };
  }
  if (switchChecker) {
    const sw = switchChecker("agy-model-guard");
    if (sw.released) {
      return { allowed: true, reason: sw.reason };
    }
  }
  return {
    allowed: false,
    reason:
      `agy session model '${modelName}' is not an approved agy model. Approved: ${approvedModelsText()}. ` +
      `(design: tier-order design, "The agy model guard")`,
  };
}

async function readAllStdin(): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const buf = new Uint8Array(65536);
  while (true) {
    const n = await Deno.stdin.read(buf);
    if (n === null) break;
    text += decoder.decode(buf.subarray(0, n), { stream: true });
  }
  text += decoder.decode();
  return text;
}

if (import.meta.main) {
  let modelName: string | undefined;
  try {
    const rawInput = await readAllStdin();
    const parsed = JSON.parse(rawInput);
    modelName = typeof parsed?.modelName === "string" ? parsed.modelName : undefined;
  } catch {
    modelName = undefined;
  }
  const result = checkSessionModel(modelName, (guard) => checkAndConsumeWorkflowSwitch(guard));
  if (!result.allowed) {
    console.error(`BLOCKED (agy-model guard): ${result.reason}`);
    Deno.exit(2);
  }
  if (result.reason) {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: `agy-model guard: ${result.reason}`,
      },
    }));
  }
  Deno.exit(0);
}
