// test/agy_skill_run_script.test.ts — web-jam-tools#1319
//
// Tests for scripts/agy-skill-run.sh:
// Verifies that the script executes commands via bash -c and preserves:
// 1. The working directory
// 2. The output (stdout and stderr)
// 3. The exit status

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { withAgyIdentityFixture } from "./support/agy_identity_fixture.ts";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const SCRIPT_PATH = `${REPO_ROOT}scripts/agy-skill-run.sh`;
const IDENTITY_MODULE_URL = new URL("../hooks/lib/agy_identity.ts", import.meta.url).href;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runScript(
  commandArg: string,
  cwd?: string,
): Promise<RunResult> {
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH, commandArg],
    cwd,
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await cmd.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

Deno.test("agy-skill-run.sh: fails with usage error when arguments count is not 1", async () => {
  const cmdNoArgs = new Deno.Command("bash", {
    args: [SCRIPT_PATH],
    stdout: "piped",
    stderr: "piped",
  });
  const resNoArgs = await cmdNoArgs.output();
  assertEquals(resNoArgs.code, 1);
  assertStringIncludes(new TextDecoder().decode(resNoArgs.stderr), "Usage:");

  const cmdMultiArgs = new Deno.Command("bash", {
    args: [SCRIPT_PATH, "echo 1", "echo 2"],
    stdout: "piped",
    stderr: "piped",
  });
  const resMultiArgs = await cmdMultiArgs.output();
  assertEquals(resMultiArgs.code, 1);
  assertStringIncludes(new TextDecoder().decode(resMultiArgs.stderr), "Usage:");
});

Deno.test("agy-skill-run.sh: keeps working directory, output, and exit status (manual verification check)", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-run-test-" });
  try {
    const res = await runScript(`pwd; echo "it's ok"; exit 3`, tmpDir);
    assertEquals(res.code, 3);
    assert(
      res.stdout.includes(tmpDir),
      `Expected stdout to contain ${tmpDir}, got: ${res.stdout}`,
    );
    assert(
      res.stdout.includes("it's ok"),
      `Expected stdout to contain "it's ok", got: ${res.stdout}`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("agy-skill-run.sh: keeps stdout and stderr streams", async () => {
  const res = await runScript(`echo "out message"; echo "err message" >&2; exit 0`);
  assertEquals(res.code, 0);
  assertStringIncludes(res.stdout, "out message");
  assertStringIncludes(res.stderr, "err message");
});

Deno.test("agy-skill-run.sh: propagates various exit codes faithfully", async () => {
  const res0 = await runScript("exit 0");
  assertEquals(res0.code, 0);

  const res1 = await runScript("exit 1");
  assertEquals(res1.code, 1);

  const res42 = await runScript("exit 42");
  assertEquals(res42.code, 42);

  const res127 = await runScript("non_existent_command_12345");
  assertEquals(res127.code, 127);
});

Deno.test("agy-skill-run.sh: handles multi-line commands with newlines", async () => {
  const multiline = `echo line1
echo line2
echo line3`;
  const res = await runScript(multiline);
  assertEquals(res.code, 0);
  assertEquals(res.stdout.trim(), "line1\nline2\nline3");
});

Deno.test("agy-skill-run.sh: handles complex pipes, redirects, and quotes", async () => {
  const cmd = `echo "it's a 'quoted' test" | tr "'" "_"`;
  const res = await runScript(cmd);
  assertEquals(res.code, 0);
  assertEquals(res.stdout.trim(), "it_s a _quoted_ test");
});

Deno.test("agy-skill-run.sh: exports identity flags to child environment", async () => {
  const cmd = new Deno.Command("bash", {
    args: [
      SCRIPT_PATH,
      "--conversation-id",
      "conv-alpha-123",
      "--model-name",
      "Gemini 4 Neon (XHigh)",
      "--transcript-path",
      "/tmp/alpha.jsonl",
      'echo "$AGY_CONVERSATION_ID|$AGY_MODEL_NAME|$AGY_TRANSCRIPT_PATH"',
    ],
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await cmd.output();
  assertEquals(code, 0);
  assertEquals(
    new TextDecoder().decode(stdout).trim(),
    "conv-alpha-123|Gemini 4 Neon (XHigh)|/tmp/alpha.jsonl",
  );
  assertEquals(new TextDecoder().decode(stderr), "");
});

Deno.test("agy-skill-run.sh: fails with usage error when identity flag is missing its value", async () => {
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH, "--conversation-id"],
    stdout: "piped",
    stderr: "piped",
  });
  const res = await cmd.output();
  assertEquals(res.code, 1);
  assertStringIncludes(new TextDecoder().decode(res.stderr), "Usage:");
});

Deno.test("agy-skill-run.sh: fails with usage error on unknown option", async () => {
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH, "--unknown-flag", "echo 1"],
    stdout: "piped",
    stderr: "piped",
  });
  const res = await cmd.output();
  assertEquals(res.code, 1);
  assertStringIncludes(new TextDecoder().decode(res.stderr), "Usage:");
});

for (const flags of [[], ["--conversation-id", "this-call"]]) {
  Deno.test(`agy-skill-run.sh: partial identity flags never inherit a parent's evidence: ${flags}`, async () => {
    const result = await new Deno.Command("bash", {
      args: [
        SCRIPT_PATH,
        ...flags,
        'printf "%s|%s|%s" "${AGY_CONVERSATION_ID-unset}" "${AGY_MODEL_NAME-unset}" "${AGY_TRANSCRIPT_PATH-unset}"',
      ],
      env: {
        AGY_CONVERSATION_ID: "parent-call",
        AGY_MODEL_NAME: "gemini-3.8-flash-high",
        AGY_TRANSCRIPT_PATH: "/tmp/parent.jsonl",
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 0);
    assertEquals(
      new TextDecoder().decode(result.stdout),
      `${flags.length ? "this-call" : "unset"}|unset|unset`,
    );
    assertEquals(new TextDecoder().decode(result.stderr), "");
  });
}

Deno.test("agy-skill-run.sh: exported identity flags pass verifyAgyIdentity and partial/missing flags fail closed", async () => {
  await withAgyIdentityFixture(async (fx) => {
    const transcriptPath = `${fx.root}/conv-script.jsonl`;
    assert(
      (await fx.publish(
        {
          conversationId: "conv-script",
          modelName: "gemini-4-carbon-high",
          transcriptPath,
        },
        { now: () => new Date() },
      )).ok,
    );
    const verifyCmd =
      `deno eval --no-config --allow-read --allow-env 'import { verifyAgyIdentity } from ${
        JSON.stringify(IDENTITY_MODULE_URL)
      }; const r = await verifyAgyIdentity(); if (!r.ok) { console.error(r.reason); Deno.exit(1); }'`;
    const baseEnv = {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      HOME: fx.home,
      AGY_HOOK_RECORD_PATH: fx.recordPath,
      // Seed valid parent env vars that must be cleared when flags are missing or partial.
      AGY_CONVERSATION_ID: "conv-script",
      AGY_MODEL_NAME: "gemini-4-carbon-high",
      AGY_TRANSCRIPT_PATH: transcriptPath,
    };

    const okRes = await new Deno.Command("bash", {
      args: [
        SCRIPT_PATH,
        "--conversation-id",
        "conv-script",
        "--model-name",
        "gemini-4-carbon-high",
        "--transcript-path",
        transcriptPath,
        verifyCmd,
      ],
      env: { ...baseEnv, AGY_CONVERSATION_ID: "stale-parent", AGY_MODEL_NAME: "stale-model" },
      clearEnv: true,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(okRes.code, 0, new TextDecoder().decode(okRes.stderr));

    for (const flags of [[], ["--conversation-id", "conv-script"]]) {
      const failRes = await new Deno.Command("bash", {
        args: [SCRIPT_PATH, ...flags, verifyCmd],
        env: baseEnv,
        clearEnv: true,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(failRes.code, 1, `expected failure for flags ${JSON.stringify(flags)}`);
      assertStringIncludes(new TextDecoder().decode(failRes.stderr), "Missing");
    }
  });
});
