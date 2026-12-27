// diff.ts — web-jam-tools#263
//
// Computes GitHub label drift for /fix-labels by comparing
// skills/fix-labels/labels.yaml (the canonical schema) against each repo's
// actual `gh label list` output — replacing the eyeballed prose comparison
// that let real drift (miscolored labels reported as clean, a `blocked`
// that existed miscolored reported as "missing") survive a run that claimed
// success.
//
// `classifyRepoDrift` is a pure function: (schema, repo name, actual labels)
// -> classified drift list. No network, no `gh` — fully unit-testable. Only
// `main()` (and the `fetch*` helpers it calls) touches the network via `gh`.
//
// Run: deno task fix-labels:diff [--json]

import { parse as parseYaml } from "@std/yaml";

// --- Schema types (labels.yaml shape) ---

export interface CanonicalLabel {
  name: string;
  hex: string; // no leading '#'
  description?: string;
  /** A repoClasses key, or the literal pseudo-class "all" (frontend + other). */
  repos: string;
  /** Known misnamed variants that should be RENAMED to `name`, not deleted. */
  aliases?: string[];
  /**
   * Delete-protection only: never propose removing/deleting this label, in
   * any repo. Missing -> still propose create; wrong color -> still propose
   * recolor. Used for `Fable` (Josh, 2026-07-25).
   */
  neverDelete?: boolean;
  /**
   * Machine-readable marker: this label routes an issue to a model tier.
   * The single source of truth for "what is a model label" (web-jam-tools#265)
   * — hooks/require-model-label-on-issue-create.sh derives its valid-label
   * list by selecting entries where this is true, so there is no second
   * hardcoded copy of the nine names anywhere.
   */
  modelTier?: boolean;
  /**
   * Machine-readable marker: this label assigns human ownership separately
   * from AI model labels (`modelTier: true`). Selected into
   * skills/fix-labels/personnel-labels.json by `computePersonnelLabels`.
   */
  personnel?: boolean;
  /**
   * Transition marker: this label is being retired via `fix-labels:migrate`
   * after open issues move to its replacement. While `retiring: true`, generic
   * `fix-labels:diff` neither recreates it when absent nor proposes deleting,
   * recoloring, or renaming it while open assignments remain.
   */
  retiring?: boolean;
}

/** GitHub rejects label descriptions longer than 100 characters. */
export const MAX_LABEL_DESCRIPTION_LENGTH = 100;

/**
 * A canonical topic — formerly a `gig-outreach`-style label, now a
 * per-repo MILESTONE (web-jam-tools#300, design amendment on
 * web-jam-tools#287). `repos` is an explicit repo-name list (not a
 * `repoClasses` key) because the milestone set is small and doesn't track
 * the frontend/other split labels use.
 */
export interface CanonicalTopic {
  name: string;
  repos: string[];
}

export interface Schema {
  repoClasses: Record<string, string[]>;
  labels: CanonicalLabel[];
  /** repo name -> non-canonical label names that are never delete candidates. */
  keep: Record<string, string[]>;
  /** Canonical topic milestones — see src/fix-labels/milestone-diff.ts. */
  milestoneTopics: CanonicalTopic[];
}

export interface ActualLabel {
  name: string;
  color: string; // no leading '#', as `gh label list --json name,color` returns it
  description?: string;
}

// --- Drift types ---

export type DriftKind =
  | "missing"
  | "misnamed"
  | "miscolored"
  | "description-drift"
  | "wrong-repo"
  | "non-canonical";
export type DriftAction = "create" | "rename" | "recolor" | "redescribe" | "remove" | "delete";

export interface DriftItem {
  kind: DriftKind;
  action: DriftAction;
  /** Canonical name (create/rename/recolor/redescribe target) or existing name (remove/delete). */
  name: string;
  /** Canonical hex, when the action sets a color (create/rename/recolor/redescribe). */
  hex?: string;
  /** Canonical description (create/rename/recolor/redescribe target). */
  description?: string;
  /** Existing name being renamed away from (rename only). */
  fromName?: string;
  /** Existing color being replaced (rename/recolor only). */
  fromHex?: string;
  /** Existing description being replaced (redescribe only). */
  fromDescription?: string;
  /** Open-issue count carrying this label — attached only for remove/delete. */
  blastRadius?: number;
}

const ALL_REPOS_KEY = "all";

/** Resolve a label's `repos` field (a repoClasses key, or "all") to a repo name list. */
export function resolveRepos(schema: Schema, key: string): string[] {
  if (key === ALL_REPOS_KEY) {
    return [...schema.repoClasses.frontend, ...schema.repoClasses.other];
  }
  const list = schema.repoClasses[key];
  if (!list) {
    throw new Error(`labels.yaml: label references unknown repos class "${key}"`);
  }
  return list;
}

/** Every repo the schema covers (frontend + other), in schema-file order. */
export function allRepos(schema: Schema): string[] {
  return [...schema.repoClasses.frontend, ...schema.repoClasses.other];
}

/** Look up a canonical label entry by exact name. */
export function findCanonicalLabel(schema: Schema, name: string): CanonicalLabel | undefined {
  return schema.labels.find((label) => label.name === name);
}

/**
 * Pure diff: classify one repo's actual labels against the canonical schema.
 * No network calls — safe to unit test with hand-built fixtures.
 */
export function classifyRepoDrift(
  schema: Schema,
  repo: string,
  actual: ActualLabel[],
): DriftItem[] {
  const drift: DriftItem[] = [];
  const consumed = new Set<string>();
  const keepList = new Set(schema.keep[repo] ?? []);
  const actualByName = new Map(actual.map((l) => [l.name, l]));
  const neverDeleteNames = new Set(
    schema.labels.filter((l) => l.neverDelete).map((l) => l.name),
  );

  for (const label of schema.labels) {
    if (!resolveRepos(schema, label.repos).includes(repo)) continue; // not canonical here

    const exact = actualByName.get(label.name);
    if (label.retiring) {
      // Keep retiring labels out of generic create/recolor/delete actions until
      // the verified migration workflow deletes them after zero open issues remain.
      if (exact) consumed.add(exact.name);
      continue;
    }
    if (exact) {
      consumed.add(exact.name);
      if (exact.color.toUpperCase() !== label.hex.toUpperCase()) {
        drift.push({
          kind: "miscolored",
          action: "recolor",
          name: label.name,
          hex: label.hex,
          fromHex: exact.color,
          description: label.description,
        });
      }
      const actualDesc = exact.description ?? "";
      const canonicalDesc = label.description ?? "";
      if (actualDesc !== canonicalDesc) {
        drift.push({
          kind: "description-drift",
          action: "redescribe",
          name: label.name,
          hex: label.hex,
          description: canonicalDesc,
          fromDescription: actualDesc,
        });
      }
      continue;
    }

    const aliasMatch = (label.aliases ?? [])
      .map((alias) => actualByName.get(alias))
      .find((found) => found !== undefined);
    if (aliasMatch) {
      consumed.add(aliasMatch.name);
      drift.push({
        kind: "misnamed",
        action: "rename",
        name: label.name,
        hex: label.hex,
        description: label.description,
        fromName: aliasMatch.name,
        fromHex: aliasMatch.color,
      });
      continue;
    }

    drift.push({
      kind: "missing",
      action: "create",
      name: label.name,
      hex: label.hex,
      description: label.description,
    });
  }

  for (const actualLabel of actual) {
    if (consumed.has(actualLabel.name)) continue;
    if (neverDeleteNames.has(actualLabel.name)) continue; // e.g. Fable — never delete/remove
    if (keepList.has(actualLabel.name)) continue; // Josh-vetoed keeper for this repo

    const canonicalElsewhere = schema.labels.some((l) => l.name === actualLabel.name);
    if (canonicalElsewhere) {
      drift.push({ kind: "wrong-repo", action: "remove", name: actualLabel.name });
      continue;
    }

    drift.push({ kind: "non-canonical", action: "delete", name: actualLabel.name });
  }

  const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
  // Stable sort by name keeps each label's miscolored entry ahead of its description-drift entry
  // while making output independent of schema.labels / actual ordering.
  drift.sort((a, b) => cmp(a.name, b.name));

  return drift;
}

/**
 * Model-label names: schema entries carrying `modelTier: true`, sorted for a
 * deterministic order. The single computation, shared by
 * scripts/tasks/tests that need "what is a model label" — currently the
 * skills/fix-labels/model-labels.json generator (src/fix-labels/
 * generate-model-labels.ts) and its parity test
 * (test/fix_labels_model_labels_parity.test.ts). Not used by the hook
 * itself (hooks/require-model-label-on-issue-create.sh) — that script is
 * bash/python and reads the generated JSON sidecar, never this module or
 * labels.yaml directly (web-jam-tools#265 CI fix: the CircleCI image has no
 * PyYAML).
 */
export function computeModelLabels(schema: Schema): string[] {
  return schema.labels
    .filter((entry) => entry.modelTier === true)
    .map((entry) => entry.name)
    .sort();
}

/**
 * Personnel-label names: schema entries carrying `personnel: true`, sorted
 * for a deterministic order and kept strictly separate from `modelTier: true`.
 */
export function computePersonnelLabels(schema: Schema): string[] {
  return schema.labels
    .filter((entry) => entry.personnel === true)
    .map((entry) => entry.name)
    .sort();
}

// --- Schema loading ---

export async function loadSchema(path: string): Promise<Schema> {
  const text = await Deno.readTextFile(path);
  const parsed = parseYaml(text) as Schema;
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`${path}: did not parse to an object`);
  }
  if (!parsed.repoClasses?.frontend || !parsed.repoClasses?.other) {
    throw new Error(`${path}: missing repoClasses.frontend / repoClasses.other`);
  }
  if (!Array.isArray(parsed.labels) || parsed.labels.length === 0) {
    throw new Error(`${path}: missing or empty top-level "labels" array`);
  }
  if (!parsed.keep || typeof parsed.keep !== "object") {
    parsed.keep = {};
  }
  if (!Array.isArray(parsed.milestoneTopics)) {
    parsed.milestoneTopics = [];
  }
  const canonicalNames = new Set<string>();
  for (const { name } of parsed.labels) {
    if (canonicalNames.has(name)) throw new Error(`${path}: duplicate canonical label "${name}"`);
    canonicalNames.add(name);
  }
  for (const label of parsed.labels) {
    if (label.description && label.description.length > MAX_LABEL_DESCRIPTION_LENGTH) {
      throw new Error(
        `${path}: label "${label.name}" description exceeds ${MAX_LABEL_DESCRIPTION_LENGTH} characters (${label.description.length})`,
      );
    }
    if (label.modelTier && label.retiring) {
      throw new Error(
        `${path}: label "${label.name}" cannot set both modelTier: true and retiring: true`,
      );
    }
    if (label.modelTier && label.personnel) {
      throw new Error(
        `${path}: label "${label.name}" cannot set both modelTier: true and personnel: true`,
      );
    }
    if (label.personnel && label.retiring) {
      throw new Error(
        `${path}: label "${label.name}" cannot set both personnel: true and retiring: true`,
      );
    }
    for (const alias of label.aliases ?? []) {
      if (canonicalNames.has(alias)) {
        throw new Error(
          `${path}: label "${label.name}" alias "${alias}" collides with another canonical label (never rename an existing canonical label in place)`,
        );
      }
    }
  }
  return parsed;
}

// --- `gh` shell-outs (main() only — never called from the pure function) ---
//
// The actual `Deno.Command` invocation is INJECTED as a `CommandRunner`, so
// every caller below can be unit-tested with a fake runner — no network, no
// real `gh` binary required in tests (web-jam-tools#263 follow-up: CI's
// coverage gate flagged this half of the file as untested).

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (args: string[]) => Promise<CommandResult>;

/** The real runner: shells out to `gh` via `Deno.Command`. */
export const runGhCommand: CommandRunner = async (args: string[]) => {
  const cmd = new Deno.Command("gh", { args, stdout: "piped", stderr: "piped" });
  const { code, stdout, stderr } = await cmd.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
};

/** Shared by src/fix-labels/milestone-diff.ts — one `gh` shell-out wrapper, not two. */
export async function runGh(args: string[], runner: CommandRunner): Promise<string> {
  const { code, stdout, stderr } = await runner(args);
  if (code !== 0) {
    throw new Error(`gh ${args.join(" ")} failed (exit ${code}): ${stderr.trim()}`);
  }
  return stdout;
}

export async function fetchActualLabels(
  repo: string,
  runner: CommandRunner = runGhCommand,
): Promise<ActualLabel[]> {
  const out = await runGh([
    "label",
    "list",
    "--repo",
    `WebJamApps/${repo}`,
    "--json",
    "name,color,description",
    "--limit",
    "200",
  ], runner);
  const parsed = JSON.parse(out) as Array<{
    name: string;
    color: string;
    description?: string | null;
  }>;
  return parsed.map((l) => ({ name: l.name, color: l.color, description: l.description ?? "" }));
}

export async function fetchBlastRadius(
  repo: string,
  label: string,
  runner: CommandRunner = runGhCommand,
): Promise<number> {
  const out = await runGh([
    "issue",
    "list",
    "--repo",
    `WebJamApps/${repo}`,
    "--label",
    label,
    "--state",
    "open",
    "--limit",
    "1000",
    "--json",
    "number",
    "-q",
    "length",
  ], runner);
  const n = Number(out.trim());
  if (!Number.isFinite(n)) {
    throw new Error(`blast radius for "${label}" in ${repo}: unexpected gh output "${out.trim()}"`);
  }
  return n;
}

/** Attach blast radius (open-issue count) to every remove/delete drift item. */
export async function attachBlastRadius(
  repo: string,
  items: DriftItem[],
  runner: CommandRunner = runGhCommand,
): Promise<DriftItem[]> {
  const out: DriftItem[] = [];
  for (const item of items) {
    if (item.action === "remove" || item.action === "delete") {
      out.push({ ...item, blastRadius: await fetchBlastRadius(repo, item.name, runner) });
    } else {
      out.push(item);
    }
  }
  return out;
}

export async function scanRepo(
  schema: Schema,
  repo: string,
  runner: CommandRunner = runGhCommand,
): Promise<DriftItem[]> {
  const actual = await fetchActualLabels(repo, runner);
  const drift = classifyRepoDrift(schema, repo, actual);
  return await attachBlastRadius(repo, drift, runner);
}

// --- Report formatting ---

function formatDriftLine(item: DriftItem): string {
  switch (item.action) {
    case "create":
      return `- CREATE \`${item.name}\` (#${item.hex}) — missing`;
    case "rename":
      return `- RENAME \`${item.fromName}\` → \`${item.name}\` (color also updates to #${item.hex})`;
    case "recolor":
      return `- RECOLOR \`${item.name}\` #${item.fromHex} → #${item.hex} — miscolored`;
    case "redescribe":
      return `- REDESCRIBE \`${item.name}\` "${item.fromDescription}" → "${item.description}" — description drift`;
    case "remove":
      return `- REMOVE \`${item.name}\` — wrong-repo (not canonical for this repo) — ${item.blastRadius} open issues carry this label`;
    case "delete":
      return `- DELETE \`${item.name}\` — non-canonical — ${item.blastRadius} open issues carry this label`;
  }
}

export function formatReport(perRepo: Record<string, DriftItem[]>, now: Date = new Date()): string {
  const lines: string[] = [`## fix-labels report — ${now.toISOString()}`, ""];
  for (const [repo, items] of Object.entries(perRepo)) {
    lines.push(`### ${repo}`);
    if (items.length === 0) {
      lines.push("no changes");
    } else {
      for (const item of items) lines.push(formatDriftLine(item));
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

// --- main() ---

export const DEFAULT_SCHEMA_PATH =
  new URL("../../skills/fix-labels/labels.yaml", import.meta.url).pathname;

export async function main(
  args: string[] = Deno.args,
  runner: CommandRunner = runGhCommand,
  schemaPath: string = DEFAULT_SCHEMA_PATH,
): Promise<number> {
  const jsonOutput = args.includes("--json");

  let schema: Schema;
  try {
    schema = await loadSchema(schemaPath);
  } catch (err) {
    console.error(
      `fix-labels:diff: failed to load schema: ${err instanceof Error ? err.message : err}`,
    );
    return 1;
  }

  const perRepo: Record<string, DriftItem[]> = {};
  try {
    for (const repo of allRepos(schema)) {
      perRepo[repo] = await scanRepo(schema, repo, runner);
    }
  } catch (err) {
    console.error(`fix-labels:diff: scan failed: ${err instanceof Error ? err.message : err}`);
    return 1;
  }

  if (jsonOutput) {
    console.log(JSON.stringify(perRepo, null, 2));
  } else {
    console.log(formatReport(perRepo));
  }
  return 0;
}

if (import.meta.main) {
  Deno.exit(await main());
}
