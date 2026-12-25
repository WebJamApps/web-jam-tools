/** Current launch policy; historical model identity remains independently readable. */
import { agyModelLabel, ALLOWED_AGY_MODELS } from "../../hooks/lib/check_agy_model.ts";

export const CURRENT_CLAUDE_LABELS: Readonly<Record<string, string>> = {
  "claude-haiku-5-5": "Haiku",
  "claude-sonnet-5-6": "Sonnet",
  "claude-opus-5-6": "Opus",
};

/** These two lookups include historical contributors. */
export const CLAUDE_LABELS: Readonly<Record<string, string>> = {
  ...CURRENT_CLAUDE_LABELS,
  "claude-sonnet-5-5": "Sonnet",
  "claude-opus-5-5": "Opus",
  "claude-fable-5-2": "Fable",
};
export const CODEX_LABELS: Readonly<Record<string, string>> = {
  "gpt-6-luna": "Luna",
  "gpt-6.1-terra": "Terra",
  "gpt-6.2-sol": "Sol",
  "gpt-6.3-astra": "Astra",
};

/** Apply holds only after the tool and model have been identified. */
function onHold(tool: string, label: string): boolean {
  return label === "Sol" || label === "Fable" || (tool === "agy" && label === "Opus");
}

/** Director starts and continuations require an exact current identifier on this tool. */
export function launchLabel(tool: string, model: string): string | undefined {
  let label: string | undefined;
  if (tool === "agy") {
    if (ALLOWED_AGY_MODELS.some((entry) => entry.slug === model)) label = agyModelLabel(model);
  } else if (tool === "claude-code" && Object.hasOwn(CURRENT_CLAUDE_LABELS, model)) {
    label = CURRENT_CLAUDE_LABELS[model];
  } else if (tool === "codex" && Object.hasOwn(CODEX_LABELS, model)) {
    label = CODEX_LABELS[model];
  }
  return label && !onHold(tool, label) ? label : undefined;
}

export function supportedNewLaunch(tool: string, model: string): boolean {
  return launchLabel(tool, model) !== undefined;
}

/**
 * Every model Director may pick by itself, for a review or a repair. Hydrogen is retired. Helium
 * takes its place once the active model list drops Hydrogen (tier-order design, "Replacing the
 * Hydrogen label"); until then only an explicit choice may name it.
 */
export function directorModels(
  agyModels: readonly string[] = ALLOWED_AGY_MODELS.map((model) => model.slug),
): ReadonlyArray<{ tool: "codex" | "claude-code" | "agy"; model: string }> {
  const switched = !agyModels.some((model) => agyModelLabel(model) === "Hydrogen");
  return [
    ...Object.keys(CODEX_LABELS).map((model) => ({ tool: "codex" as const, model })),
    ...Object.keys(CURRENT_CLAUDE_LABELS).map((model) => ({
      tool: "claude-code" as const,
      model,
    })),
    ...agyModels.map((model) => ({ tool: "agy" as const, model })),
  ].filter(({ tool, model }) => {
    const label = launchLabel(tool, model);
    return label !== undefined && label !== "Hydrogen" && (label !== "Helium" || switched);
  });
}

/** Setup receives a roster-verified author, including the unversioned Opus spelling. */
export function availableSetupAuthor(author: string, label: string): boolean {
  if (author.startsWith("agy — ")) return !onHold("agy", label);
  if (author.startsWith("Codex — ")) return !onHold("codex", label);
  // The signature check allows one "(High)" after the model, which is effort and not identity.
  const name = author.replace(/^Claude Code\s*—\s*(?:Claude )?/u, "").replace(/ \(High\)$/u, "");
  if (name === "Opus") return !onHold("claude-code", label);
  const slug = `claude-${name.toLowerCase().replace(/[ .]/g, "-")}`;
  return launchLabel("claude-code", slug) === label;
}

/** A reviewer may be named by the coordinator or identified by a tool-specific slug. */
export function availableReviewer(name: string): boolean {
  if (typeof name !== "string" || !name) return false;
  if (name.toLowerCase() === "josh") return true;
  const named = (label: string) => label.toLowerCase() === name.toLowerCase();
  return Object.entries(CODEX_LABELS).some(([slug, label]) =>
    (name === slug || named(label)) && supportedNewLaunch("codex", slug)
  ) ||
    Object.entries(CURRENT_CLAUDE_LABELS).some(([slug, label]) =>
      (name === slug || named(label)) && supportedNewLaunch("claude-code", slug)
    ) ||
    ALLOWED_AGY_MODELS.some(({ slug }) => {
      const label = launchLabel("agy", slug);
      return label && (slug === name || named(label));
    });
}

/**
 * The exact model behind a reviewer's name, which also settles its tool and version. A name that
 * several launchable models carry, such as "Sonnet", settles nothing and stays undefined.
 */
export function exactReviewer(name: string): string | undefined {
  const models = directorModels();
  if (models.some(({ model }) => model === name)) return name;
  const found = models.filter(({ tool, model }) =>
    launchLabel(tool, model)?.toLowerCase() === name.toLowerCase()
  );
  return found.length === 1 ? found[0].model : undefined;
}

/** Whether two names mean the same reviewer: the same exact model, or one name that settles none. */
export function sameReviewer(one: string, other: string): boolean {
  const settled = (name: string) => exactReviewer(name) ?? name.trim().toLowerCase();
  return settled(one) === settled(other);
}

/**
 * The general shell launcher also accepts the exact display spelling and any effort Josh chose
 * (tier-order design, "Choosing reasoning effort"). A hold covers every effort of its model.
 */
export function availableAgyLaunch(model: string): boolean {
  const label = agyModelLabel(model);
  return label !== undefined && !onHold("agy", label);
}

if (import.meta.main) {
  const [mode, ...models] = Deno.args;
  const allowed = mode === "--director"
    ? models.length === 1 && supportedNewLaunch("agy", models[0])
    : mode === "--agy" && models.length > 0 && models.every(availableAgyLaunch);
  if (!allowed) Deno.exit(1);
}
