#!/usr/bin/env -S deno run --no-config
/**
 * Cross-checkout runtime dependency verifier for scripts/check-installed-hooks.sh.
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

const SH_REF_RE =
  /\$\{?(?:REPO_DIR|WJT_ROOT|REPO|SCRIPT_DIR|HOOK_DIR)\}?\/(?:\.\.\/)?((?:hooks|src|scripts|skills|docs|git-hooks)\/[A-Za-z0-9._/-]+\.(?:ts|js|mjs|sh|json|yaml|yml|txt|md)|deno\.json)\b/g;

// Match both literal `deno task ...` (bare or path-qualified) and configured
// Deno executable variables such as `"$DENO_BIN" task ...` or `${DENO} task ...`.
const TASK_RE =
  /(?:["']?(?:[^\s"'$(]*\/)?deno["']?|["']?\$\{?[A-Za-z0-9_]*[Dd][Ee][Nn][Oo][A-Za-z0-9_]*\}?["']?)\s+task(?:\s+(?:(?:--config|-c|--cwd)(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)|--?[A-Za-z0-9-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?))*\s+([A-Za-z0-9:_-]+)/g;

const TASK_FILE_RE =
  /(?:^|[\s"'])((?:hooks|src|scripts|skills)\/[A-Za-z0-9._/-]+\.(?:ts|js|mjs|sh|json|yaml|yml))/g;

const IMPORT_RE =
  /(?:(?:import|export)\s+(?:[^"']*?\s+from\s+)?|import\s*\(|new\s+URL\s*\(\s*)["'](\.\.?\/[^"']+)["']/g;

export interface DiscoverOptions {
  includeBin: boolean;
  includeGit: boolean;
}

export interface CompareResult {
  driftMessages: string[];
  errorMessages: string[];
  externalDeps: string[];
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

export function discoverRuntimeDependencies(
  root: string,
  options: DiscoverOptions,
): Set<string> {
  const rootReal = Deno.realPathSync(root);

  let denoTasks: Record<string, string> = {};
  const denoJsonReal = resolveCheckedFile(rootReal, "deno.json");
  if (denoJsonReal !== null) {
    const parsed = JSON.parse(Deno.readTextFileSync(denoJsonReal));
    if (parsed && typeof parsed.tasks === "object" && parsed.tasks !== null) {
      denoTasks = parsed.tasks;
    }
  }

  const seen = new Set<string>();
  const resolvedByRel = new Map<string, string>();
  const queue: string[] = [];

  const add = (rel: string): void => {
    const norm = normalizeRepoRelative(rel);
    if (!norm || seen.has(norm)) return;
    const real = resolveCheckedFile(rootReal, norm);
    if (real === null) return;
    seen.add(norm);
    resolvedByRel.set(norm, real);
    queue.push(norm);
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

  const addTask = (taskName: string, seenTasks: Set<string>): void => {
    if (seenTasks.has(taskName)) return;
    const taskCmd = denoTasks[taskName];
    if (typeof taskCmd !== "string") return;
    seenTasks.add(taskName);
    add("deno.json");
    for (const tm of taskCmd.matchAll(TASK_FILE_RE)) add(tm[1]);
    for (const nested of taskCmd.matchAll(TASK_RE)) addTask(nested[1], seenTasks);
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
      for (const line of text.split(/\r?\n/)) {
        if (/^\s*#/.test(line)) continue;
        for (const m of line.matchAll(SH_REF_RE)) add(m[1]);
        for (const m of line.matchAll(TASK_RE)) addTask(m[1], new Set());
      }
    }
  }

  return seen;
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

  const combined = new Set<string>([
    ...discoverRuntimeDependencies(reviewedRealRoot, options),
    ...discoverRuntimeDependencies(installedRealRoot, options),
  ]);

  const externalDeps = [...combined]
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

  return { driftMessages, errorMessages, externalDeps };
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
