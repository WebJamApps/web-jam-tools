import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { basename, join } from "@std/path";
import {
  buildWorkerEnv,
  discoverTestFiles,
  HEAVY_TEST_FILES,
  inspectSentinelFile,
  parseWorkerCount,
  partitionTestFiles,
  readWorkerOutput,
  runCoverageWorkers,
  SENTINEL_CONTENT,
  workerProgressReporter,
  WORKFLOW_SWITCH_TEST_LOG_PATH,
  WORKFLOW_SWITCH_TEST_PATH,
} from "../src/coverage-check/run.ts";

const REPO_ROOT = new URL("../", import.meta.url).pathname;

Deno.test("worker progress follows output without exposing contents or masking a stall", async () => {
  let time = 0;
  const messages: string[] = [];
  const progress = workerProgressReporter(() => messages.push("worker made progress"), () => time);
  const stream = new TransformStream<Uint8Array>();
  const writer = stream.writable.getWriter();
  const result = readWorkerOutput(stream.readable, progress);
  const bytes = new TextEncoder().encode("private € diagnostic");

  time = 29_999;
  await writer.write(bytes.slice(0, 9));
  assertEquals(messages, []);
  time = 30_000;
  await writer.write(bytes.slice(9, 10));
  assertEquals(messages, ["worker made progress"]);
  time = 120_000; // No bytes arrive: elapsed time alone must not generate output.
  await Promise.resolve();
  assertEquals(messages, ["worker made progress"]);
  await writer.write(new Uint8Array());
  assertEquals(messages, ["worker made progress"]);
  await writer.write(bytes.slice(10));
  assertEquals(messages, ["worker made progress", "worker made progress"]);
  await writer.close();
  assertEquals(await result, "private € diagnostic");
});

Deno.test("Case 1: partitionTestFiles balances all discovered test/ files across 4 workers with top 4 heavy files separate", async () => {
  const files = await discoverTestFiles(join(REPO_ROOT, "test"));
  assert(files.length > 100, `Expected >100 discovered test files, got ${files.length}`);

  const buckets = partitionTestFiles(files, 4);
  assertEquals(buckets.length, 4);
  for (const bucket of buckets) {
    assert(bucket.length > 0, "Each worker bucket must be non-empty");
  }

  const flattened = buckets.flat();
  assertEquals(flattened.length, files.length, "Zero dropped or duplicated files");
  assertEquals(new Set(flattened).size, files.length, "Every file appears exactly once");
  assertEquals([...flattened].sort(), [...files].sort());

  const topFour = HEAVY_TEST_FILES.slice(0, 4);
  const workerOfTopFour = topFour.map((name) =>
    buckets.findIndex((bucket) => bucket.some((file) => basename(file) === name))
  );
  for (let i = 0; i < topFour.length; i++) {
    assert(workerOfTopFour[i] >= 0, `Missing top heavy file ${topFour[i]}`);
  }
  assertEquals(
    new Set(workerOfTopFour).size,
    4,
    `Top 4 heavy files must land on 4 distinct workers, got ${JSON.stringify(workerOfTopFour)}`,
  );
});

Deno.test("discoverTestFiles skips hidden directories and non-test files", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(dir, ".claude/worktrees"), { recursive: true });
    await Deno.mkdir(join(dir, "nested"), { recursive: true });
    await Deno.writeTextFile(join(dir, "alpha.test.ts"), "");
    await Deno.writeTextFile(join(dir, "nested/beta_test.ts"), "");
    await Deno.writeTextFile(join(dir, "nested/helper.ts"), "");
    await Deno.writeTextFile(join(dir, ".claude/worktrees/ignored.test.ts"), "");

    const found = await discoverTestFiles(dir);
    assertEquals(found, [join(dir, "alpha.test.ts"), join(dir, "nested/beta_test.ts")]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Case 2: parseWorkerCount and runCoverageWorkers refuse invalid COVERAGE_WORKERS before running tests", async () => {
  for (const bad of ["0", "-2", "abc", ""]) {
    assertThrows(
      () => parseWorkerCount(bad),
      Error,
      "COVERAGE_WORKERS",
    );

    let executed = false;
    const errLines: string[] = [];
    const code = await runCoverageWorkers({
      env: { COVERAGE_WORKERS: bad },
      files: ["test/a.test.ts"],
      executeWorker: () => {
        executed = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
      stderr: (line) => errLines.push(line),
    });
    assertEquals(code, 1);
    assertEquals(executed, false, `Worker must not execute for COVERAGE_WORKERS=${bad}`);
    assertStringIncludes(errLines.join("\n"), "COVERAGE_WORKERS");
  }

  assertEquals(parseWorkerCount(undefined, 4), 4);
  assertEquals(parseWorkerCount(undefined, 16), 8);
  assertEquals(parseWorkerCount("3", 16), 3);
});

Deno.test("Case 3: non-zero worker failure preserves full stdout/stderr and exits 1", async () => {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const dir = await Deno.makeTempDir();
  try {
    const code = await runCoverageWorkers({
      env: { COVERAGE_WORKERS: "2", COVERAGE_NO_CHECK: "1" },
      covDir: dir,
      files: ["test/pass.test.ts", "test/fail.test.ts"],
      executeWorker: (args) => {
        assert(args.includes("--no-prompt"));
        assert(args.includes("--allow-sys=uid"));
        assert(args.includes("--no-check"));
        if (args.some((a) => a.includes("fail.test.ts"))) {
          return Promise.resolve({
            code: 1,
            stdout: "FAILING_TEST_NAME_DETAIL\nAssertionError: expected 1 to equal 2\n",
            stderr: "error: Test failed\n",
          });
        }
        return Promise.resolve({ code: 0, stdout: "ok | 1 passed\n", stderr: "" });
      },
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line),
    });

    assertEquals(code, 1);
    const allOut = outLines.join("\n");
    const allErr = errLines.join("\n");
    assertStringIncludes(allOut, "FAILING_TEST_NAME_DETAIL");
    assertStringIncludes(allOut, "AssertionError: expected 1 to equal 2");
    assertStringIncludes(allErr, "error: Test failed");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Case 4 & Case 9: sentinel modification fails closed with event+targetHookPath or unreadable row, omitting rawInput/toolCall", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const row = JSON.stringify({
      timestamp: "2026-12-05T12:59:15.413Z",
      event: "PreToolUse",
      matcher: "Bash",
      targetHookPath: "/home/circleci/project/hooks/block-secret-dumps.sh",
      rawInput: "SECRET_RAW_INPUT_MARKER",
      toolCall: { secretToolArg: "SECRET_TOOL_CALL_MARKER" },
    });

    const errLines: string[] = [];
    const code = await runCoverageWorkers({
      env: { COVERAGE_WORKERS: "3" },
      covDir: dir,
      files: ["test/w1.test.ts", "test/w2.test.ts", "test/w3.test.ts"],
      executeWorker: async (args, workerEnv) => {
        assert(!args.includes("--no-check"));
        const sentinel = workerEnv.AGY_HOOK_RECORD_PATH;
        if (args.some((a) => a.includes("w2.test.ts"))) {
          await Deno.writeTextFile(sentinel, `${SENTINEL_CONTENT}${row}\n`);
        } else if (args.some((a) => a.includes("w3.test.ts"))) {
          await Deno.writeTextFile(sentinel, `${SENTINEL_CONTENT}not json\n`);
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: (line) => errLines.push(line),
    });

    assertEquals(code, 1);
    const errText = errLines.join("\n");
    assertStringIncludes(
      errText,
      "[coverage] FAIL: worker 2 wrote to its sentinel record: PreToolUse /home/circleci/project/hooks/block-secret-dumps.sh",
    );
    assertStringIncludes(
      errText,
      "[coverage] FAIL: worker 3 wrote to its sentinel record: unreadable row",
    );
    assert(!errText.includes("SECRET_RAW_INPUT_MARKER"), "rawInput must never be printed");
    assert(!errText.includes("SECRET_TOOL_CALL_MARKER"), "toolCall must never be printed");

    const missingFailures = await inspectSentinelFile(join(dir, "missing.jsonl"), 1);
    assertEquals(missingFailures, [
      "[coverage] FAIL: worker 1 wrote to its sentinel record: unreadable row",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("buildWorkerEnv sets AGY_HOOK_RECORD_PATH sentinel and nonexistent workflow-switch paths", () => {
  const env = buildWorkerEnv(
    { PATH: "/usr/bin", AGY_HOOK_RECORD_PATH: "/tmp/live.jsonl" },
    "/tmp/w1/record.jsonl",
  );
  assertEquals(env.AGY_HOOK_RECORD_PATH, "/tmp/w1/record.jsonl");
  assertEquals(env.WORKFLOW_SWITCH_PATH, WORKFLOW_SWITCH_TEST_PATH);
  assertEquals(env.WORKFLOW_SWITCH_LOG_PATH, WORKFLOW_SWITCH_TEST_LOG_PATH);
  assertEquals(env.GIT_CONFIG_COUNT, "1");
  assertEquals(env.GIT_CONFIG_KEY_0, "core.hooksPath");
  assertEquals(env.GIT_CONFIG_VALUE_0, "/dev/null");
});

async function runCoverageScriptWithStubCoveragePct(
  linePct: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const work = await Deno.makeTempDir();
  const binDir = join(work, "bin");
  await Deno.mkdir(binDir, { recursive: true });
  await Deno.mkdir(join(work, "scripts"), { recursive: true });
  const scriptSrc = await Deno.readTextFile(join(REPO_ROOT, "scripts/coverage-check.sh"));
  await Deno.writeTextFile(join(work, "scripts/coverage-check.sh"), scriptSrc);

  const stubDeno = `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "run" ]; then
  mkdir -p cov_profile/worker-1
  exit 0
fi
if [ "\${1:-}" = "coverage" ]; then
  printf '| File | Branch %% | Func %% | Line %% |\\n'
  printf '| \\033[32mAll files\\033[0m | 89.7 | 97.8 | %s |\\n' '${linePct}'
  exit 0
fi
exit 1
`;
  const stubPath = join(binDir, "deno");
  await Deno.writeTextFile(stubPath, stubDeno);
  await Deno.chmod(stubPath, 0o755);

  try {
    const out = await new Deno.Command("bash", {
      args: ["scripts/coverage-check.sh"],
      cwd: work,
      clearEnv: true,
      env: {
        HOME: work,
        BASH_ENV: "",
        PATH: `${binDir}:${Deno.env.get("PATH") ?? "/usr/bin:/bin"}`,
        COVERAGE_THRESHOLD: "90",
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    return {
      code: out.code,
      stdout: decoder.decode(out.stdout),
      stderr: decoder.decode(out.stderr),
    };
  } finally {
    await Deno.remove(work, { recursive: true });
  }
}

Deno.test("Case 5 & Case 6: coverage-check.sh enforces 90% threshold on merged deno coverage output", async () => {
  const failRes = await runCoverageScriptWithStubCoveragePct("89.9");
  assertEquals(failRes.code, 1);
  assertStringIncludes(
    failRes.stderr,
    "[coverage] FAIL: all-files line coverage 89.9% < 90% threshold",
  );

  const passRes = await runCoverageScriptWithStubCoveragePct("91.0");
  assertEquals(passRes.code, 0, passRes.stderr);
  assertStringIncludes(
    passRes.stdout,
    "[coverage] OK: all-files line coverage 91.0% >= 90% threshold",
  );
});

Deno.test("runCoverageWorkers and inspectSentinelFile fail closed on sentinel .identities writes without leaking file contents", async () => {
  const dir = await Deno.makeTempDir();
  const secretMarker = "SECRET_IDENTITY_CONTENT_MARKER";
  try {
    const errLines: string[] = [];
    const code = await runCoverageWorkers({
      env: { COVERAGE_WORKERS: "2" },
      covDir: dir,
      files: ["test/id-file.test.ts", "test/id-empty.test.ts"],
      executeWorker: async (args, workerEnv) => {
        const identityDir = `${workerEnv.AGY_HOOK_RECORD_PATH}.identities`;
        await Deno.mkdir(identityDir, { recursive: true, mode: 0o700 });
        if (args.some((a) => a.includes("id-file.test.ts"))) {
          await Deno.writeTextFile(
            join(identityDir, "conv-secret.json"),
            JSON.stringify({ secret: secretMarker }),
            { mode: 0o600 },
          );
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: (line) => errLines.push(line),
    });

    assertEquals(code, 1);
    const errText = errLines.join("\n");
    assertStringIncludes(
      errText,
      "[coverage] FAIL: worker 1 wrote to its sentinel identity directory: empty directory created",
    );
    assertStringIncludes(
      errText,
      "[coverage] FAIL: worker 2 wrote to its sentinel identity directory: conv-secret.json",
    );
    assert(!errText.includes(secretMarker), "identity file contents must never be printed");

    const fileSentinel = join(dir, "direct-file.jsonl");
    await Deno.writeTextFile(fileSentinel, SENTINEL_CONTENT);
    await Deno.mkdir(`${fileSentinel}.identities`, { recursive: true, mode: 0o700 });
    await Deno.writeTextFile(
      join(`${fileSentinel}.identities`, "alpha.json"),
      JSON.stringify({ secret: secretMarker }),
      { mode: 0o600 },
    );
    assertEquals(await inspectSentinelFile(fileSentinel, 4), [
      "[coverage] FAIL: worker 4 wrote to its sentinel identity directory: alpha.json",
    ]);

    const emptySentinel = join(dir, "direct-empty.jsonl");
    await Deno.writeTextFile(emptySentinel, SENTINEL_CONTENT);
    await Deno.mkdir(`${emptySentinel}.identities`, { recursive: true, mode: 0o700 });
    assertEquals(await inspectSentinelFile(emptySentinel, 5), [
      "[coverage] FAIL: worker 5 wrote to its sentinel identity directory: empty directory created",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
