#!/usr/bin/env -S deno run --no-config
/**
 * Cross-checkout runtime dependency verifier for scripts/check-hooks.sh.
 *
 * Discovers repository-owned files transitively referenced or imported by the
 * installed hooks, git-hooks, and symlinked scripts across two checkouts
 * (reviewed vs primary/installed), enforces checkout boundaries before every
 * file read, and compares presence, bytes, and executable mode.
 *
 * Exit codes:
 *   0 — no drift
 *   1 — drift detected
 *   2 — read failure, parse failure, or checkout-boundary violation
 */

import * as path from "node:path";
import { stripHeredocs } from "../hooks/lib/normalize_command.ts";

// Match variable-prefixed file references in shell scripts, e.g.:
//   $REPO_DIR/scripts/update-all.sh, $WJT_ROOT/deno.json, $ROOT/.gitleaks.toml,
//   $SCRIPT_DIR/install-rustledger.sh, $SIGNING_SCRIPT_DIR/whoami.ts, $HOOK_DIR/../deno.json.
const SH_VAR_PATH_RE =
  /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?\/((?:\.\.\/)*[A-Za-z0-9._/-]+\.(?:ts|js|mjs|sh|json|yaml|yml|txt|md|toml))\b/g;

// Match shell assignments that compute a script's own directory (or parent) from BASH_SOURCE / $0.
const SH_DIRNAME_ASSIGN_RE =
  /^\s*(?:local\s+|readonly\s+|export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*\bdirname\b.*\$\{?(?:BASH_SOURCE|0)\b.*)$/;

// Match shell assignments that derive a directory from an existing directory variable via
// `cd "$VAR/.." && pwd` or `dirname "$VAR"`.
const SH_DERIVED_DIR_ASSIGN_RE =
  /^\s*(?:local\s+|readonly\s+|export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*(?:\bcd\b|\bdirname\b).*\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?.*)$/;

const REPO_ROOT_VARS = new Set(["REPO_DIR", "WJT_ROOT", "REPO", "ROOT"]);
const CALLER_DIR_VAR_RE = /(?:^|_)(?:SCRIPT_DIR|HOOK_DIR)$/;

// Match both literal `deno task ...` (bare or path-qualified) and configured
// Deno executable variables such as `"$DENO_BIN" task ...` or `${DENO} task ...`.
const TASK_RE =
  /(?:["']?(?:[^\s"'$(]*\/)?deno["']?|["']?\$\{?[A-Za-z0-9_]*[Dd][Ee][Nn][Oo][A-Za-z0-9_]*\}?["']?)\s+task(?:\s+(?:(?:--config|-c|--cwd)(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z0-9-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?))*\s+([A-Za-z0-9:_-]+)/g;

// Match `deno run` invocations that may auto-discover repo `deno.json` when no
// `--no-config` or explicit `--config` flag is passed.
const DENO_RUN_RE =
  /(?:^|[\s"'=(])(?:["']?(?:[^\s"'$(]*\/)?deno["']?|["']?\$\{?[A-Za-z0-9_]*[Dd][Ee][Nn][Oo][A-Za-z0-9_]*\}?["']?)\s+run\b/;

const TASK_FILE_RE =
  /(?:^|[\s"'])((?:hooks|src|scripts|skills|docs|git-hooks)\/[A-Za-z0-9._/-]+\.(?:ts|js|mjs|sh|json|yaml|yml|txt|md|toml))/g;

const IMPORT_RE =
  /(?:(?:import|export)\s+(?:[^"']*?\s+from\s+)?|import\s*\(|new\s+URL\s*\(\s*)["'](\.\.?\/[^"']+)["']/g;

// Top-level `deno.json` keys that affect how reachable tasks and Deno hooks execute.
// Unrelated tasks and non-runtime keys (`fmt`, `lint`, `test`, `version`, `$schema`, etc.)
// are excluded so editing them does not falsely report hook drift.
const DENO_EXEC_CONFIG_KEYS = [
  "imports",
  "scopes",
  "importMap",
  "compilerOptions",
  "nodeModulesDir",
  "unstable",
  "lock",
  "vendor",
  "patch",
  "links",
  "workspace",
  "permissions",
  "sloppyImports",
  "allowScripts",
] as const;

export interface DiscoverOptions {
  includeBin: boolean;
  includeGit: boolean;
}

export interface RuntimeDependencyGraph {
  files: Set<string>;
  denoTasks: Set<string>;
  usesDenoConfig: boolean;
}

export interface CompareResult {
  driftMessages: string[];
  errorMessages: string[];
  externalDeps: string[];
  reachableTasks: string[];
}

export class CheckoutBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutBoundaryError";
  }
}

function isInsideRoot(targetReal: string, rootReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
}

function normalizeRepoRelative(rel: string): string | null {
  const norm = path.posix.normalize(rel).replace(/^\.\//, "");
  if (!norm || norm === "." || norm.startsWith("..") || path.isAbsolute(norm)) {
    return null;
  }
  return norm;
}

/**
 * Resolve `rel` inside `rootReal` and verify the canonical realpath stays
 * within `rootReal` before callers inspect or read the file.
 *
 * Returns `null` when the path does not exist (NotFound) or is not a file.
 * Throws `CheckoutBoundaryError` when a symlink escapes `rootReal` or is broken.
 */
export function resolveCheckedFile(rootReal: string, rel: string): string | null {
  const norm = normalizeRepoRelative(rel);
  if (!norm) return null;
  const candidate = path.join(rootReal, norm);
  try {
    Deno.lstatSync(candidate);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }

  let real: string;
  try {
    real = Deno.realPathSync(candidate);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      throw new CheckoutBoundaryError(`broken symlink inside checkout: ${rel} (${candidate})`);
    }
    throw err;
  }

  if (!isInsideRoot(real, rootReal)) {
    throw new CheckoutBoundaryError(
      `checkout boundary violation: ${rel} resolves to ${real}, outside ${rootReal}`,
    );
  }

  const st = Deno.statSync(real);
  if (!st.isFile) return null;
  return real;
}

function resolveCheckedDir(rootReal: string, sub: string): string | null {
  const norm = normalizeRepoRelative(sub);
  if (!norm) return null;
  const candidate = path.join(rootReal, norm);
  try {
    Deno.lstatSync(candidate);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }

  let real: string;
  try {
    real = Deno.realPathSync(candidate);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      throw new CheckoutBoundaryError(
        `broken directory symlink inside checkout: ${sub} (${candidate})`,
      );
    }
    throw err;
  }

  if (!isInsideRoot(real, rootReal)) {
    throw new CheckoutBoundaryError(
      `checkout boundary violation: directory ${sub} resolves to ${real}, outside ${rootReal}`,
    );
  }

  const st = Deno.statSync(real);
  if (!st.isDirectory) return null;
  return real;
}

interface ParsedDenoConfig {
  raw: Record<string, unknown>;
  tasks: Record<string, unknown>;
}

function loadDenoConfig(rootReal: string): ParsedDenoConfig | null {
  const denoJsonReal = resolveCheckedFile(rootReal, "deno.json");
  if (denoJsonReal === null) return null;
  const parsed: unknown = JSON.parse(Deno.readTextFileSync(denoJsonReal));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid deno.json at ${denoJsonReal}: expected JSON object`);
  }
  const raw = parsed as Record<string, unknown>;
  let tasks: Record<string, unknown> = {};
  if (raw.tasks !== undefined) {
    if (raw.tasks === null || typeof raw.tasks !== "object" || Array.isArray(raw.tasks)) {
      throw new Error(`invalid deno.json at ${denoJsonReal}: tasks must be an object`);
    }
    tasks = raw.tasks as Record<string, unknown>;
  }
  return { raw, tasks };
}

function extractTaskExecutionParts(
  taskDef: unknown,
): { command?: string; dependencies: string[] } {
  if (typeof taskDef === "string") {
    return { command: taskDef, dependencies: [] };
  }
  if (taskDef !== null && typeof taskDef === "object" && !Array.isArray(taskDef)) {
    const obj = taskDef as Record<string, unknown>;
    const command = typeof obj.command === "string" ? obj.command : undefined;
    const dependencies = Array.isArray(obj.dependencies)
      ? obj.dependencies.filter((d): d is string => typeof d === "string")
      : [];
    return { command, dependencies };
  }
  return { dependencies: [] };
}

function normalizeTaskExecutionDef(taskDef: unknown): unknown {
  if (typeof taskDef === "string") return taskDef;
  if (taskDef !== null && typeof taskDef === "object" && !Array.isArray(taskDef)) {
    const copy: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(taskDef as Record<string, unknown>)) {
      if (key === "description") continue;
      copy[key] = val;
    }
    const keys = Object.keys(copy);
    if (
      typeof copy.command === "string" &&
      (keys.length === 1 ||
        (keys.length === 2 &&
          Array.isArray(copy.dependencies) &&
          copy.dependencies.length === 0))
    ) {
      return copy.command;
    }
    return copy;
  }
  return taskDef;
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = sortJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function walkUpFromDir(baseDir: string, steps: number): string | null {
  let current = baseDir;
  for (let i = 0; i < steps; i++) {
    if (current === "." || current === "") return null;
    current = path.posix.dirname(current);
  }
  return current;
}

function countParentSteps(expr: string, baseDirnameCount: number): number {
  const dirnameCalls = (expr.match(/\bdirname\b/g) ?? []).length;
  const extraDirnames = Math.max(0, dirnameCalls - baseDirnameCount);
  const dotDotSegments = (expr.match(/\/\.\.(?=["'\s;/)]|$)/g) ?? []).length;
  return extraDirnames + dotDotSegments;
}

export function discoverRuntimeDependencyGraph(
  root: string,
  options: DiscoverOptions,
): RuntimeDependencyGraph {
  const rootReal = Deno.realPathSync(root);

  let denoConfigLoaded = false;
  let denoConfig: ParsedDenoConfig | null = null;
  const getDenoConfig = (): ParsedDenoConfig | null => {
    if (!denoConfigLoaded) {
      denoConfigLoaded = true;
      denoConfig = loadDenoConfig(rootReal);
    }
    return denoConfig;
  };

  const seen = new Set<string>();
  const resolvedByRel = new Map<string, string>();
  const queue: string[] = [];
  const reachableTasks = new Set<string>();
  const expandedTasks = new Set<string>();
  let usesDenoConfig = false;

  const add = (rel: string): void => {
    const norm = normalizeRepoRelative(rel);
    if (!norm) return;
    if (norm === "deno.json") {
      markUsesDenoConfig();
      return;
    }
    if (seen.has(norm)) return;
    const real = resolveCheckedFile(rootReal, norm);
    if (real === null) return;
    seen.add(norm);
    resolvedByRel.set(norm, real);
    queue.push(norm);
  };

  const markUsesDenoConfig = (): void => {
    if (usesDenoConfig) return;
    usesDenoConfig = true;
    const cfg = getDenoConfig();
    if (cfg && typeof cfg.raw.importMap === "string") {
      add(cfg.raw.importMap);
    }
  };

  const addDirFiles = (sub: string): void => {
    const dirReal = resolveCheckedDir(rootReal, sub);
    if (dirReal === null) return;
    for (const entry of Deno.readDirSync(dirReal)) {
      if (entry.isFile || entry.isSymlink) {
        add(`${sub}/${entry.name}`);
      }
    }
  };

  const addTask = (taskName: string): void => {
    markUsesDenoConfig();
    reachableTasks.add(taskName);
    if (expandedTasks.has(taskName)) return;
    expandedTasks.add(taskName);
    const cfg = getDenoConfig();
    if (!cfg || !Object.prototype.hasOwnProperty.call(cfg.tasks, taskName)) return;
    const { command, dependencies } = extractTaskExecutionParts(cfg.tasks[taskName]);
    for (const dep of dependencies) addTask(dep);
    if (command) {
      for (const tm of command.matchAll(TASK_FILE_RE)) add(tm[1]);
      for (const nested of command.matchAll(TASK_RE)) addTask(nested[1]);
    }
  };

  addDirFiles("hooks");
  addDirFiles("hooks/lib");
  if (options.includeGit) addDirFiles("git-hooks");

  for (
    const s of [
      "scripts/statusline.sh",
      "scripts/agent-alert.sh",
      "scripts/agy-prompt-watch.sh",
      "scripts/agy-skill-run.sh",
    ]
  ) {
    add(s);
  }
  if (options.includeBin) {
    add("scripts/agents.sh");
    add("scripts/update-scripts.sh");
  }

  while (queue.length > 0) {
    const rel = queue.shift()!;
    const real = resolvedByRel.get(rel)!;
    const text = Deno.readTextFileSync(real);
    if (rel.endsWith(".ts") || rel.endsWith(".js") || rel.endsWith(".mjs")) {
      const dir = path.posix.dirname(rel);
      for (const m of text.matchAll(IMPORT_RE)) {
        add(path.posix.join(dir, m[1]));
      }
    } else if (rel.endsWith(".sh") || rel.startsWith("git-hooks/")) {
      const callerDir = path.posix.dirname(rel);
      const assignedDirVarBases = new Map<string, string | null>();
      const resolveDirVarBase = (varName: string): string | null => {
        if (assignedDirVarBases.has(varName)) {
          return assignedDirVarBases.get(varName)!;
        }
        if (REPO_ROOT_VARS.has(varName)) return ".";
        if (CALLER_DIR_VAR_RE.test(varName)) return callerDir;
        return null;
      };
      // Reuse the shared command normalizer so data heredocs (e.g. help text) are
      // stripped while interpreter-executed heredocs (`bash <<EOF`, `cat <<EOF | bash`,
      // `source /dev/stdin <<EOF`, etc.) remain in scope for dependency discovery.
      const scannedText = stripHeredocs(text.replace(/\r\n/g, "\n"));
      for (const line of scannedText.split("\n")) {
        if (/^\s*#/.test(line)) continue;
        const assign = line.match(SH_DIRNAME_ASSIGN_RE);
        if (assign) {
          const [, varName, expr] = assign;
          const steps = countParentSteps(expr, 1);
          assignedDirVarBases.set(varName, walkUpFromDir(callerDir, steps));
        } else {
          const derived = line.match(SH_DERIVED_DIR_ASSIGN_RE);
          if (derived) {
            const [, varName, expr, srcVar] = derived;
            const srcBase = resolveDirVarBase(srcVar);
            if (srcBase !== null) {
              const steps = countParentSteps(expr, 0);
              assignedDirVarBases.set(varName, walkUpFromDir(srcBase, steps));
            }
          }
        }
        for (const m of line.matchAll(SH_VAR_PATH_RE)) {
          const [, varName, refPath] = m;
          const baseDir = resolveDirVarBase(varName);
          if (baseDir === null) continue;
          const candidate = normalizeRepoRelative(
            baseDir === "." ? refPath : path.posix.join(baseDir, refPath),
          );
          if (candidate) add(candidate);
        }
        if (/^\s*(?:echo|printf|console\.(?:log|error|warn))\b/.test(line)) {
          continue;
        }
        if (
          DENO_RUN_RE.test(line) &&
          !/--no-config\b/.test(line) &&
          !/(?:^|\s)(?:--config|-c)(?:=|\s)/.test(line)
        ) {
          markUsesDenoConfig();
        }
        for (const m of line.matchAll(TASK_RE)) addTask(m[1]);
      }
    }
  }

  return { files: seen, denoTasks: reachableTasks, usesDenoConfig };
}

export function discoverRuntimeDependencies(
  root: string,
  options: DiscoverOptions,
): Set<string> {
  return discoverRuntimeDependencyGraph(root, options).files;
}

function compareDenoConfig(
  reviewedRealRoot: string,
  installedRealRoot: string,
  reviewedRoot: string,
  installedRoot: string,
  reachableTasks: string[],
  driftMessages: string[],
): void {
  const reviewedCfg = loadDenoConfig(reviewedRealRoot);
  const installedCfg = loadDenoConfig(installedRealRoot);
  const reviewedDisplay = path.join(reviewedRoot, "deno.json");
  const installedDisplay = path.join(installedRoot, "deno.json");

  if (reviewedCfg !== null && installedCfg === null) {
    driftMessages.push(
      `drift: hook runtime dependency deno.json is missing at ${installedDisplay}`,
    );
    return;
  }
  if (reviewedCfg === null && installedCfg !== null) {
    driftMessages.push(
      `drift: unexpected hook runtime dependency deno.json at ${installedDisplay} (not in ${reviewedRoot})`,
    );
    return;
  }
  if (reviewedCfg === null || installedCfg === null) {
    return;
  }

  for (const taskName of reachableTasks) {
    const hasReviewed = Object.prototype.hasOwnProperty.call(reviewedCfg.tasks, taskName);
    const hasInstalled = Object.prototype.hasOwnProperty.call(installedCfg.tasks, taskName);
    if (hasReviewed && !hasInstalled) {
      driftMessages.push(
        `drift: hook runtime dependency deno.json task "${taskName}" is missing at ${installedDisplay}`,
      );
    } else if (!hasReviewed && hasInstalled) {
      driftMessages.push(
        `drift: unexpected hook runtime dependency deno.json task "${taskName}" at ${installedDisplay} (not in ${reviewedDisplay})`,
      );
    } else if (hasReviewed && hasInstalled) {
      const reviewedNorm = canonicalJson(normalizeTaskExecutionDef(reviewedCfg.tasks[taskName]));
      const installedNorm = canonicalJson(normalizeTaskExecutionDef(installedCfg.tasks[taskName]));
      if (reviewedNorm !== installedNorm) {
        driftMessages.push(
          `drift: hook runtime dependency deno.json task "${taskName}" at ${installedDisplay} differs from ${reviewedDisplay}`,
        );
      }
    }
  }

  for (const key of DENO_EXEC_CONFIG_KEYS) {
    const hasReviewed = Object.prototype.hasOwnProperty.call(reviewedCfg.raw, key) &&
      reviewedCfg.raw[key] !== undefined;
    const hasInstalled = Object.prototype.hasOwnProperty.call(installedCfg.raw, key) &&
      installedCfg.raw[key] !== undefined;
    const reviewedVal = hasReviewed ? canonicalJson(reviewedCfg.raw[key]) : null;
    const installedVal = hasInstalled ? canonicalJson(installedCfg.raw[key]) : null;
    if (reviewedVal !== installedVal) {
      driftMessages.push(
        `drift: hook runtime dependency deno.json config "${key}" at ${installedDisplay} differs from ${reviewedDisplay}`,
      );
    }
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isExecutable(filePath: string): boolean {
  const mode = Deno.statSync(filePath).mode;
  return mode !== null && (mode & 0o111) !== 0;
}

export function compareHookRuntimeDependencies(
  reviewedRoot: string,
  installedRoot: string,
  options: DiscoverOptions,
): CompareResult {
  const driftMessages: string[] = [];
  const errorMessages: string[] = [];

  const reviewedRealRoot = Deno.realPathSync(reviewedRoot);
  const installedRealRoot = Deno.realPathSync(installedRoot);

  const reviewedGraph = discoverRuntimeDependencyGraph(reviewedRealRoot, options);
  const installedGraph = discoverRuntimeDependencyGraph(installedRealRoot, options);

  const combinedFiles = new Set<string>([
    ...reviewedGraph.files,
    ...installedGraph.files,
  ]);
  const reachableTasks = [
    ...new Set<string>([
      ...reviewedGraph.denoTasks,
      ...installedGraph.denoTasks,
    ]),
  ].sort();
  const usesDenoConfig = reviewedGraph.usesDenoConfig ||
    installedGraph.usesDenoConfig ||
    reachableTasks.length > 0;

  const externalDeps = [...combinedFiles]
    .filter((f) => !f.startsWith("hooks/") && !f.startsWith("git-hooks/"))
    .sort();

  for (const rel of externalDeps) {
    const reviewedReal = resolveCheckedFile(reviewedRealRoot, rel);
    const installedReal = resolveCheckedFile(installedRealRoot, rel);
    const reviewedDisplay = path.join(reviewedRoot, rel);
    const installedDisplay = path.join(installedRoot, rel);

    if (reviewedReal !== null && installedReal === null) {
      driftMessages.push(`drift: hook runtime dependency ${rel} is missing at ${installedDisplay}`);
    } else if (reviewedReal === null && installedReal !== null) {
      driftMessages.push(
        `drift: unexpected hook runtime dependency ${rel} at ${installedDisplay} (not in ${reviewedRoot})`,
      );
    } else if (reviewedReal !== null && installedReal !== null) {
      const installedBytes = Deno.readFileSync(installedReal);
      const reviewedBytes = Deno.readFileSync(reviewedReal);
      if (!bytesEqual(installedBytes, reviewedBytes)) {
        driftMessages.push(
          `drift: hook runtime dependency ${rel} content at ${installedDisplay} differs from ${reviewedDisplay}`,
        );
      }
      if (isExecutable(reviewedReal) !== isExecutable(installedReal)) {
        driftMessages.push(
          `drift: hook runtime dependency ${rel} executable permission differs (${installedDisplay} vs ${reviewedDisplay})`,
        );
      }
    }
  }

  if (usesDenoConfig) {
    compareDenoConfig(
      reviewedRealRoot,
      installedRealRoot,
      reviewedRoot,
      installedRoot,
      reachableTasks,
      driftMessages,
    );
  }

  return { driftMessages, errorMessages, externalDeps, reachableTasks };
}

if (import.meta.main) {
  const [reviewedRoot, installedRoot, includeBinArg, includeGitArg] = Deno.args;
  if (!reviewedRoot || !installedRoot) {
    console.error(
      "error: usage: check-hook-runtime-deps.ts <reviewed-root> <installed-root> <include-bin> <include-git>",
    );
    Deno.exit(2);
  }
  try {
    const result = compareHookRuntimeDependencies(reviewedRoot, installedRoot, {
      includeBin: includeBinArg === "1",
      includeGit: includeGitArg === "1",
    });
    for (const msg of result.driftMessages) console.error(msg);
    for (const msg of result.errorMessages) console.error(msg);
    if (result.errorMessages.length > 0) Deno.exit(2);
    if (result.driftMessages.length > 0) Deno.exit(1);
  } catch (err) {
    console.error(
      `error: failed to verify runtime hook dependencies between ${installedRoot} and ${reviewedRoot}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    Deno.exit(2);
  }
}
