import { basename, join } from "@std/path";
import { identityDirForRecordPath } from "../../hooks/lib/agy_identity.ts";

/** Nonexistent workflow-switch sentinel paths matching deno.json whole-suite tasks. */
export const WORKFLOW_SWITCH_TEST_PATH = "/nonexistent/workflow-switch.json";
export const WORKFLOW_SWITCH_TEST_LOG_PATH = "/nonexistent/workflow-switch.log";

/** Exact content written to each worker's AGY_HOOK_RECORD_PATH sentinel before execution. */
export const SENTINEL_CONTENT = "sentinel\n";

/** Static LPT weight order for the heaviest integration suites (design: "Balanced multi-process coverage runner"). */
export const HEAVY_TEST_FILES: readonly string[] = [
  "push_task.test.ts",
  "install_hooks_script.test.ts",
  "create_draft_pr_script.test.ts",
  "block_private_folder_read_hook.test.ts",
  "codex_session_reader.test.ts",
  "install_hooks_agy_skill_run.test.ts",
  "ubuntu_health.test.ts",
  "block_secret_dumps_hook.test.ts",
  "feature_branch_guard_hook.test.ts",
  "block_personal_numbers_read_hook.test.ts",
  "agy_hook_shim_hook.test.ts",
  "agents_test.ts",
  "opus_delegation_gate_hook.test.ts",
  "require_model_label_on_issue_create_hook.test.ts",
  "block_irreversible_operations_hook.test.ts",
];

/** Result returned by a single worker process execution. */
export interface WorkerRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Injectable runner function for spawning one coverage worker process. */
export type WorkerExecutor = (
  args: string[],
  env: Record<string, string>,
) => Promise<WorkerRunResult>;

/** Options accepted by {@link runCoverageWorkers}. */
export interface CoverageRunOptions {
  env?: Record<string, string>;
  testRoot?: string;
  covDir?: string;
  files?: readonly string[];
  availableParallelism?: number;
  executeWorker?: WorkerExecutor;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function isTestFileName(name: string): boolean {
  return name.endsWith(".test.ts") || name.endsWith("_test.ts");
}

/**
 * Recursively discover `*.test.ts` and `*_test.ts` files under `testRoot`,
 * skipping hidden directories and returning deterministically sorted paths.
 */
export async function discoverTestFiles(testRoot = "test"): Promise<string[]> {
  const discovered: string[] = [];

  async function walk(dir: string): Promise<void> {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = `${dir}/${entry.name}`;
      if (entry.isDirectory) {
        if (entry.name === "node_modules" || entry.name === "cov_profile") continue;
        await walk(fullPath);
      } else if (entry.isFile && isTestFileName(entry.name)) {
        discovered.push(fullPath);
      }
    }
  }

  await walk(testRoot);
  return discovered.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Resolve worker count from `COVERAGE_WORKERS`, or default to `min(max(1, CPUs), 8)`.
 * Throws an error naming `COVERAGE_WORKERS` on non-positive-integer overrides.
 */
export function parseWorkerCount(raw?: string, availableParallelism?: number): number {
  if (raw === undefined) {
    const cpu = availableParallelism ?? navigator.hardwareConcurrency ?? 1;
    const clamped = Number.isFinite(cpu) ? Math.floor(cpu) : 1;
    return Math.min(Math.max(1, clamped), 8);
  }
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(
      `[coverage] ERROR: invalid COVERAGE_WORKERS=${
        JSON.stringify(raw)
      }; expected a positive integer`,
    );
  }
  return Number.parseInt(trimmed, 10);
}

/**
 * Partition `files` across up to `workerCount` OS workers using longest-processing-time-first
 * placement for `HEAVY_TEST_FILES` followed by round-robin interleaving for remaining files.
 */
export function partitionTestFiles(files: readonly string[], workerCount: number): string[][] {
  if (!Number.isInteger(workerCount) || workerCount < 1) {
    throw new Error(
      `[coverage] ERROR: invalid COVERAGE_WORKERS=${workerCount}; expected a positive integer`,
    );
  }
  if (files.length === 0) return [];

  const actualWorkers = Math.min(workerCount, files.length);
  const buckets: string[][] = Array.from({ length: actualWorkers }, () => []);
  const loads = new Array<number>(actualWorkers).fill(0);

  const sortedFiles = [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const byBase = new Map<string, string[]>();
  for (const file of sortedFiles) {
    const base = basename(file);
    const group = byBase.get(base);
    if (group) group.push(file);
    else byBase.set(base, [file]);
  }

  const assigned = new Set<string>();
  const maxWeight = HEAVY_TEST_FILES.length;
  for (let rank = 0; rank < HEAVY_TEST_FILES.length; rank++) {
    const matches = byBase.get(HEAVY_TEST_FILES[rank]) ?? [];
    const weight = maxWeight - rank;
    for (const file of matches) {
      let target = 0;
      for (let w = 1; w < actualWorkers; w++) {
        if (loads[w] < loads[target]) target = w;
      }
      buckets[target].push(file);
      loads[target] += weight;
      assigned.add(file);
    }
  }

  let nextWorker = 0;
  for (const file of sortedFiles) {
    if (assigned.has(file)) continue;
    buckets[nextWorker].push(file);
    nextWorker = (nextWorker + 1) % actualWorkers;
  }

  return buckets;
}

/**
 * Build the isolated environment for one `coverage:check` worker process, pinning its own
 * `AGY_HOOK_RECORD_PATH` sentinel and nonexistent workflow-switch paths.
 */
export function buildWorkerEnv(
  baseEnv: Record<string, string>,
  sentinelPath: string,
): Record<string, string> {
  return {
    ...baseEnv,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    AGY_HOOK_RECORD_PATH: sentinelPath,
    WORKFLOW_SWITCH_PATH: WORKFLOW_SWITCH_TEST_PATH,
    WORKFLOW_SWITCH_LOG_PATH: WORKFLOW_SWITCH_TEST_LOG_PATH,
  };
}

async function inspectSentinelIdentityDir(
  sentinelPath: string,
  workerNum: number,
): Promise<string[]> {
  const identityDir = identityDirForRecordPath(sentinelPath);
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.lstat(identityDir);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    return [
      `[coverage] FAIL: worker ${workerNum} wrote to its sentinel identity directory: unreadable directory`,
    ];
  }

  if (!stat.isDirectory || stat.isSymlink) {
    return [
      `[coverage] FAIL: worker ${workerNum} wrote to its sentinel identity directory: unexpected entry`,
    ];
  }

  try {
    const names: string[] = [];
    for await (const entry of Deno.readDir(identityDir)) {
      names.push(entry.name);
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (names.length === 0) {
      return [
        `[coverage] FAIL: worker ${workerNum} wrote to its sentinel identity directory: empty directory created`,
      ];
    }
    return names.map((name) =>
      `[coverage] FAIL: worker ${workerNum} wrote to its sentinel identity directory: ${name}`
    );
  } catch {
    return [
      `[coverage] FAIL: worker ${workerNum} wrote to its sentinel identity directory: unreadable directory`,
    ];
  }
}

/**
 * Inspect a worker's sentinel record and adjacent `.identities` directory after execution and
 * return formatted failure lines if modified. Prints only `event` and `targetHookPath` for JSON
 * rows (or `unreadable row`) and identity entry filenames, never `rawInput`/`toolCall` or file contents.
 */
export async function inspectSentinelFile(
  sentinelPath: string,
  workerNum: number,
): Promise<string[]> {
  const identityFailures = await inspectSentinelIdentityDir(sentinelPath, workerNum);

  let content: string;
  try {
    content = await Deno.readTextFile(sentinelPath);
  } catch {
    return [
      `[coverage] FAIL: worker ${workerNum} wrote to its sentinel record: unreadable row`,
      ...identityFailures,
    ];
  }

  if (content === SENTINEL_CONTENT) return identityFailures;

  const tail = content.startsWith(SENTINEL_CONTENT)
    ? content.slice(SENTINEL_CONTENT.length)
    : content;
  const addedLines = tail.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (addedLines.length === 0) {
    return [
      `[coverage] FAIL: worker ${workerNum} wrote to its sentinel record: unreadable row`,
      ...identityFailures,
    ];
  }

  const failures: string[] = [];
  for (const line of addedLines) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown> | null;
      const event = parsed && typeof parsed === "object" ? parsed.event : undefined;
      const targetHookPath = parsed && typeof parsed === "object"
        ? parsed.targetHookPath
        : undefined;
      if (
        typeof event === "string" && event.length > 0 &&
        typeof targetHookPath === "string" && targetHookPath.length > 0
      ) {
        failures.push(
          `[coverage] FAIL: worker ${workerNum} wrote to its sentinel record: ${event} ${targetHookPath}`,
        );
      } else {
        failures.push(
          `[coverage] FAIL: worker ${workerNum} wrote to its sentinel record: unreadable row`,
        );
      }
    } catch {
      failures.push(
        `[coverage] FAIL: worker ${workerNum} wrote to its sentinel record: unreadable row`,
      );
    }
  }
  return [...failures, ...identityFailures];
}

async function defaultExecuteWorker(
  args: string[],
  env: Record<string, string>,
  progress: () => void,
): Promise<WorkerRunResult> {
  const child = new Deno.Command(Deno.execPath(), {
    args,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const [status, stdout, stderr] = await Promise.all([
    child.status,
    readWorkerOutput(child.stdout, progress),
    readWorkerOutput(child.stderr, progress),
  ]);
  return {
    code: status.code,
    stdout,
    stderr,
  };
}

/** Buffer diagnostics while signalling only actual output, never its contents. */
export async function readWorkerOutput(
  stream: ReadableStream<Uint8Array>,
  progress: () => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let output = "";
  for await (const bytes of stream) {
    if (bytes.length === 0) continue;
    output += decoder.decode(bytes, { stream: true });
    progress();
  }
  return output + decoder.decode();
}

/** Report worker output at most once per interval; no timer can hide a stalled worker. */
export function workerProgressReporter(
  report: () => void,
  now: () => number = Date.now,
): () => void {
  let lastReport = now();
  return () => {
    const current = now();
    if (current - lastReport >= 30_000) {
      lastReport = current;
      report();
    }
  };
}

/**
 * Run all discovered (or supplied) test files across balanced OS worker processes with per-worker
 * coverage profiles and sentinel isolation checks. Returns `0` on full pass, `1` on any failure.
 */
export async function runCoverageWorkers(options: CoverageRunOptions = {}): Promise<number> {
  const env = options.env ?? Deno.env.toObject();
  const out = options.stdout ?? ((line: string) => console.log(line));
  const err = options.stderr ?? ((line: string) => console.error(line));
  const covDir = options.covDir ?? "cov_profile";
  const noCheck = env.COVERAGE_NO_CHECK === "1";

  let workerCount: number;
  try {
    workerCount = parseWorkerCount(env.COVERAGE_WORKERS, options.availableParallelism);
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const files = options.files ?? await discoverTestFiles(options.testRoot ?? "test");
  const buckets = partitionTestFiles(files, workerCount);
  if (buckets.length === 0) {
    err("[coverage] ERROR: no test files discovered");
    return 1;
  }

  const sentinelDir = await Deno.makeTempDir({ prefix: "coverage-sentinels-" });
  try {
    const outcomes = await Promise.all(
      buckets.map(async (bucket, index) => {
        const workerNum = index + 1;
        const sentinelPath = join(sentinelDir, `worker-${workerNum}.jsonl`);
        await Deno.writeTextFile(sentinelPath, SENTINEL_CONTENT);
        const workerEnv = buildWorkerEnv(env, sentinelPath);
        const args = [
          "test",
          "--no-prompt",
          ...(noCheck ? ["--no-check"] : []),
          "--allow-env",
          "--allow-run",
          "--allow-read",
          "--allow-write",
          "--allow-sys=uid",
          `--coverage=${covDir}/worker-${workerNum}`,
          ...bucket,
        ];
        const startedAt = Date.now();
        const progress = workerProgressReporter(() =>
          out(`[coverage] worker ${workerNum}/${buckets.length} is producing test output`)
        );
        const result = options.executeWorker
          ? await options.executeWorker(args, workerEnv)
          : await defaultExecuteWorker(args, workerEnv, progress);
        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        const sentinelFailures = await inspectSentinelFile(sentinelPath, workerNum);
        const status = result.code === 0 && sentinelFailures.length === 0 ? "passed" : "failed";
        out(
          `[coverage] worker ${workerNum}/${buckets.length} ${status} (${bucket.length} files, ${elapsedSec}s)`,
        );
        return { workerNum, result, sentinelFailures };
      }),
    );

    let failed = false;
    for (const outcome of outcomes) {
      if (outcome.result.code !== 0) {
        failed = true;
        err(`[coverage] FAIL: worker ${outcome.workerNum} exited ${outcome.result.code}`);
        if (outcome.result.stdout) out(outcome.result.stdout);
        if (outcome.result.stderr) err(outcome.result.stderr);
      }
      for (const line of outcome.sentinelFailures) {
        failed = true;
        err(line);
      }
    }

    return failed ? 1 : 0;
  } finally {
    await Deno.remove(sentinelDir, { recursive: true }).catch(() => {});
  }
}

if (import.meta.main) {
  Deno.exit(await runCoverageWorkers());
}
