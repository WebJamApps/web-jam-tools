/**
 * Helper logic for block-agy-non-flash-model.sh (web-jam-tools#382)
 */
import {
  MAX_WRAPPER_ITERATIONS,
  MAX_WRAPPER_RECURSION_DEPTH,
  resolveWrapperLayer,
  SHELL_INTERPRETER_NAMES,
  splitOnOperators,
  splitShellTokens,
  stripHeredocs,
} from "./normalize_command.ts";
import activeVocabulary from "../../skills/fix-labels/model-labels.json" with { type: "json" };

export interface AgyModelSpec {
  slug: string;
  displayName: string;
}

/** One approved agy model: its exact slug and display stems and the model label it signs with. */
export interface AgyModelFamily {
  slugStem: string;
  displayStem: string;
  label: string;
}

/**
 * Every agy model this repository can still name (tier-order design, "The agy model guard"). Its
 * label is the key into the author roster. Argon is retired. Being listed identifies a model in a
 * saved record; only the active families below may start work or sign it.
 */
export const AGY_MODEL_FAMILIES: readonly AgyModelFamily[] = [
  { slugStem: "gemini-helium", displayStem: "Gemini Helium", label: "Helium" },
  { slugStem: "gemini-4-hydrogen", displayStem: "Gemini 4 Hydrogen", label: "Hydrogen" },
  { slugStem: "gemini-4-neon", displayStem: "Gemini 4 Neon", label: "Neon" },
  { slugStem: "gemini-4-carbon", displayStem: "Gemini 4 Carbon", label: "Carbon" },
  { slugStem: "claude-sonnet-5-5", displayStem: "Claude Sonnet 5.5", label: "Sonnet" },
  { slugStem: "claude-opus-5-5", displayStem: "Claude Opus 5.5", label: "Opus" },
];

/**
 * The approved families: those whose label the generated model list still names. Helium replaces
 * Hydrogen when that list drops Hydrogen, so the guards, the launcher and signing all switch on the
 * same edit (tier-order design, "Replacing the Hydrogen label"). Until then both are recognized.
 */
export const ACTIVE_AGY_MODEL_FAMILIES: readonly AgyModelFamily[] = AGY_MODEL_FAMILIES.filter(
  (family) => activeVocabulary.modelLabels.includes(family.label),
);

/** The agy CLI's effort vocabulary: the slug suffix and the display suffix of each level. */
export const AGY_EFFORTS: readonly (readonly [slug: string, display: string])[] = [
  ["none", "None"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "XHigh"],
  ["max", "Max"],
];

function atEffort(
  family: AgyModelFamily,
  [slug, display]: readonly [string, string],
): AgyModelSpec {
  return { slug: `${family.slugStem}-${slug}`, displayName: `${family.displayStem} (${display})` };
}

const HIGH = AGY_EFFORTS.find(([slug]) => slug === "high")!;

/**
 * Every model an agent-written command may start: each approved family at high. Josh's own choice of
 * effort is not limited to this list (tier-order design, "Choosing reasoning effort").
 */
export const ALLOWED_AGY_MODELS: readonly AgyModelSpec[] = ACTIVE_AGY_MODEL_FAMILIES.map((
  family,
) => atEffort(family, HIGH));

/**
 * The one model agy dispatches on when nothing names one: Hydrogen while the model list names it,
 * then Helium. Selecting another model through AGY_MODELS or --model never adds it to this chain.
 */
export const DEFAULT_AGY_MODELS: readonly AgyModelSpec[] = ["Hydrogen", "Helium"]
  .flatMap((label) => ACTIVE_AGY_MODEL_FAMILIES.filter((family) => family.label === label))
  .slice(0, 1)
  .map((family) => atEffort(family, HIGH));

/**
 * The model label for an exact agy slug or display name: a whole stem from `families` followed by
 * exactly one effort suffix. A prefix, another version, an orchestrator, a different case or
 * trailing text names no model. Recognising an effort claims nothing about whether agy offers it,
 * and this lookup grants no permission to run. Pass AGY_MODEL_FAMILIES to read a saved record,
 * which may name a model that has since left the active list.
 */
export function agyModelLabel(
  value: string,
  families: readonly AgyModelFamily[] = ACTIVE_AGY_MODEL_FAMILIES,
): string | undefined {
  for (const family of families) {
    for (const effort of AGY_EFFORTS) {
      const spec = atEffort(family, effort);
      if (value === spec.slug || value === spec.displayName) return family.label;
    }
  }
  return undefined;
}

/**
 * Runtime sessions use exactly the listed slugs; no version or helper variants are inferred.
 */
export function deriveSessionSlugs(models: readonly AgyModelSpec[]): readonly string[] {
  return models.map((model) => model.slug);
}

export const ALLOWED_SESSION_SLUGS: readonly string[] = deriveSessionSlugs(ALLOWED_AGY_MODELS);

export function isAllowedModelSlug(slug: string): boolean {
  return ALLOWED_SESSION_SLUGS.includes(slug);
}

const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/**
 * agy's launch options that take a value, from `agy --help`. agy reads flags the Go way: one dash or
 * two, the value attached with `=` or as the next word. So the word after `-p` is always the prompt.
 */
const AGY_VALUE_OPTIONS = new Set([
  "add-dir",
  "agent",
  "conversation",
  "effort",
  "hub-port",
  "i",
  "input-format",
  "json-schema",
  "log-file",
  "mode",
  "model",
  "output-format",
  "p",
  "print",
  "print-timeout",
  "project",
  "prompt",
  "prompt-interactive",
  "r",
  "resume",
  "settings",
]);

/** Subcommands that start no model turn, so options after them are not launch options. */
const AGY_DIAGNOSTIC_SUBCOMMANDS = new Set([
  "agent",
  "agents",
  "changelog",
  "conversations",
  "help",
  "mcp",
  "models",
  "plugin",
  "plugins",
]);

/** True when `value` names an allowed model, as a session slug or as a display name. */
export function isAllowedAgyModel(value: string): boolean {
  return isAllowedModelSlug(value) || ALLOWED_AGY_MODELS.some((m) => m.displayName === value);
}

// Shell keywords and builtins that put another command in front of `agy` but that the shared
// wrapper resolver does not peel: `time`, `exec`, and the `!` negation.
const LEADING_KEYWORDS = new Set(["time", "exec", "!"]);

function peelKeyword(argv: string[], i: number, name: string): string[] {
  let j = i + 1;
  while (name !== "!" && j < argv.length && argv[j].startsWith("-")) {
    const option = argv[j++];
    if (option === "--") break;
    const takesValue = name === "exec"
      ? option === "-a"
      : ["-f", "--format", "-o", "--output"].includes(option);
    if (takesValue) {
      if (j >= argv.length) throw new ParseFailure("missing wrapper option value");
      j++;
    } else if (
      !(name === "exec"
        ? /^-[cl]+$/.test(option)
        : ["-p", "-v", "-a", "--portability", "--verbose", "--append", "--quiet"].includes(option))
    ) {
      throw new ParseFailure("unrecognized wrapper option");
    }
  }
  return argv.slice(j);
}

// Shell options that take the next word as their value.
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

/**
 * What a shell runs, for the forms resolveWrapperLayer leaves alone: `bash [options] script args`,
 * `source script args`, and a `-c` that follows or is bundled with other options (`bash -lc`).
 */
function resolveShellScript(
  argv: string[],
): { kind: "argv"; argv: string[] } | { kind: "nested"; command: string } | null {
  let i = 0;
  while (i < argv.length && ASSIGN_RE.test(argv[i])) i++;
  const name = argv[i]?.split("/").pop() ?? "";
  if (name === "source" || name === ".") {
    return { kind: "argv", argv: argv.slice(argv[i + 1] === "--" ? i + 2 : i + 1) };
  }
  if (!SHELL_INTERPRETER_NAMES.has(name)) return null;
  let j = i + 1;
  let commandString = false;
  for (; j < argv.length && /^[-+]./.test(argv[j]); j++) {
    if (argv[j] === "--") {
      j++;
      break;
    }
    if (/^-[A-Za-z]*c/.test(argv[j])) commandString = true;
    if (SHELL_VALUE_OPTIONS.has(argv[j]) || /^-[A-Za-z]+o$/.test(argv[j])) j++;
  }
  if (j >= argv.length) return null;
  return commandString
    ? { kind: "nested", command: argv[j] }
    : { kind: "argv", argv: argv.slice(j) };
}

/** The AGY_MODELS value a segment leaves set for later ones: `AGY_MODELS=x` or `export AGY_MODELS=x`. */
function persistentAgyModels(argv: string[]): string | null {
  const exporting = ["export", "declare", "typeset", "readonly"].includes(argv[0]);
  if (!exporting && !argv.every((word) => ASSIGN_RE.test(word))) return null;
  return argv.findLast((word) => word.startsWith("AGY_MODELS="))?.slice("AGY_MODELS=".length) ??
    null;
}

const AGY_WORD_RE = /(^|[^A-Za-z0-9_-])agy($|[^A-Za-z0-9_-])/;

// Returned when a command that mentions agy cannot be parsed, so the guard refuses (fails
// closed) rather than guess. A command that never mentions agy is not this guard's business.
function parseFailure(cmd: string, reason: string): string {
  return AGY_WORD_RE.test(cmd) ? "BLOCK_PARSE:" + reason : "OK";
}

class ParseFailure extends Error {}

/** Check every `model` and `effort` option of one agy launch. An agent may only ask for high. */
function checkLaunchOptions(args: string[]): string {
  for (let j = 0; j < args.length; j++) {
    if (args[j] === "--") break;
    const option = args[j].match(/^--?([^-=][^=]*)(?:=([\s\S]*))?$/);
    if (!option) {
      if (AGY_DIAGNOSTIC_SUBCOMMANDS.has(args[j])) break;
      continue;
    }
    const [, name, attached] = option;
    const value = attached ?? (AGY_VALUE_OPTIONS.has(name) ? args[++j] : undefined);
    if (name === "model" && (value === undefined || !isAllowedAgyModel(value))) {
      return "BLOCK_MODEL:" + (value ?? "(missing value)");
    }
    if (name === "effort" && value !== HIGH[0]) {
      return "BLOCK_EFFORT:" + (value ?? "(missing value)");
    }
  }
  return "OK";
}

function checkSegments(cmd: string, inheritedEnv: string | null, depth: number): string {
  if (depth > MAX_WRAPPER_RECURSION_DEPTH) throw new ParseFailure("wrappers nested too deeply");
  const { segments, unterminated } = splitOnOperators(stripHeredocs(cmd));
  if (unterminated) throw new ParseFailure("an unterminated quote");

  let persistentEnv = inheritedEnv;
  for (const segment of segments) {
    let argv = splitShellTokens(segment);
    persistentEnv = persistentAgyModels(argv) ?? persistentEnv;
    let envAgyModels = persistentEnv;
    let iterations = 0;
    let nested: string | null = null;

    while (true) {
      if (++iterations > MAX_WRAPPER_ITERATIONS) {
        throw new ParseFailure("wrappers nested too deeply");
      }
      let i = 0;
      while (i < argv.length) {
        const m = argv[i].match(ASSIGN_RE);
        if (!m) break;
        if (m[1] === "AGY_MODELS") envAgyModels = m[2];
        i++;
      }
      const name = argv[i]?.split("/").pop() ?? "";
      if (LEADING_KEYWORDS.has(name)) {
        argv = peelKeyword(argv, i, name);
        continue;
      }
      // Inspect assignments after EVERY layer; peeling the whole chain loses env's AGY_MODELS
      // before a later timeout or nested shell can inherit it.
      const resolved = resolveWrapperLayer(argv) ?? resolveShellScript(argv);
      if (resolved === null) break;
      if (resolved.kind === "nested") {
        nested = resolved.command;
        break;
      }
      argv = resolved.argv;
    }

    if (nested !== null) {
      const result = checkSegments(nested, envAgyModels, depth + 1);
      if (result !== "OK") return result;
      continue;
    }

    let i = 0;
    while (i < argv.length && ASSIGN_RE.test(argv[i])) i++;
    if (i >= argv.length) continue;
    const executable = argv[i].split("/").pop();
    if (executable !== "agy" && executable !== "handle-agy-tasks.sh") continue;
    const args = argv.slice(i + 1);

    if (envAgyModels !== null) {
      const values = envAgyModels.split("|").filter(Boolean);
      const bad = values.filter((v) => !isAllowedAgyModel(v));
      if (values.length === 0 || bad.length > 0) {
        return "BLOCK_ENV:" + envAgyModels;
      }
    }

    // The known launcher selects its chain through AGY_MODELS, not agy's --model flag.
    if (executable !== "agy") continue;

    const launch = checkLaunchOptions(args);
    if (launch !== "OK") return launch;
  }

  return "OK";
}

/**
 * Checks every command in `cmd` that runs agy, wherever it sits: first word, behind a prefix
 * wrapper (`timeout`, `nice`, `nohup`, `env`, `command`, `exec`, `time`, `sudo`, ...), after
 * `cd x &&`, or inside a `bash -c` / `sh -c` payload. Returns "OK", or a BLOCK_* code.
 * A command that mentions agy and cannot be parsed returns BLOCK_PARSE (fails closed).
 */
export function checkAgyModel(cmd: string): string {
  try {
    return checkSegments(cmd, null, 0);
  } catch (e) {
    return parseFailure(cmd, e instanceof ParseFailure ? e.message : "command could not be parsed");
  }
}

if (import.meta.main) {
  const arg = Deno.args[0] || "";
  if (arg === "--default-models") {
    console.log(DEFAULT_AGY_MODELS.map((m) => m.displayName).join("|"));
  } else if (arg === "--allowed-slugs") {
    console.log(ALLOWED_SESSION_SLUGS.join(" or "));
  } else if (arg === "--label") {
    // Read-only lookup for shell callers: prints the model label, or refuses with exit 1.
    const label = Deno.args.length === 2 ? agyModelLabel(Deno.args[1]) : undefined;
    if (label === undefined) {
      console.error(
        `No approved agy model is named ${JSON.stringify(Deno.args.slice(1).join(" "))}`,
      );
      Deno.exit(1);
    }
    console.log(label);
  } else {
    const cmd = Deno.env.get("CMD_FOR_PY") || arg;
    console.log(checkAgyModel(cmd));
  }
}
