// block_agy_non_flash_model_hook.test.ts — web-jam-tools#267
//
// Exercises hooks/block-agy-non-flash-model.sh end-to-end by actually
// shelling out to it (Deno.Command) with mocked PreToolUse JSON on stdin,
// the same shape Claude Code's hook runner feeds it — same pattern as
// test/block_secret_dumps_hook.test.ts (re-implementing the shell/python
// logic in TypeScript would test a copy, not the real guard).

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  AGY_COMMAND_TABLE,
  AGY_FLAG_CASES,
  LAUNCHER_SHELL_CASES,
} from "./support/agy_command_table.ts";

const SCRIPT_PATH = new URL("../hooks/block-agy-non-flash-model.sh", import.meta.url).pathname;

interface RunResult {
  code: number;
  stderr: string;
}

async function runHook(command: string): Promise<RunResult> {
  const input = JSON.stringify({ tool_input: { command } });
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();
  const { code, stderr } = await child.output();
  return { code, stderr: new TextDecoder().decode(stderr) };
}

function assertBlocked(stderr: string) {
  if (!stderr.includes("BLOCKED (agy-model guard)")) {
    throw new Error(`expected BLOCKED message in stderr, got: ${stderr}`);
  }
}

// --- the design's literal command table, through the installed entry point ---

Deno.test("the hook gives every agent command in the table its expected result", async () => {
  const cases = [...AGY_COMMAND_TABLE, ...AGY_FLAG_CASES, ...LAUNCHER_SHELL_CASES];
  const wrong: string[] = [];
  for (let i = 0; i < cases.length; i += 8) {
    await Promise.all(
      cases.slice(i, i + 8).map(async ([command, expected]) => {
        const { code, stderr } = await runHook(command);
        if (code !== (expected === "allow" ? 0 : 2)) {
          wrong.push(`${expected}: ${command} (exit ${code}) ${stderr}`);
        }
      }),
    );
  }
  assertEquals(wrong, []);
});

Deno.test("a refused effort names the effort and where Josh's own choice goes", async () => {
  const res = await runHook("agy --model gemini-4-neon-high --effort xhigh -p x");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
  assertStringIncludes(res.stderr, "agy --effort 'xhigh' is not high");
  assertStringIncludes(res.stderr, "in his own shell");
});

// --- allowed: bare agy, no --model ---

Deno.test("bare agy (no --model) is allowed", async () => {
  const res = await runHook("agy");
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("agy -i 'prompt' with no --model is allowed", async () => {
  const res = await runHook(`agy -i "do the thing"`);
  assertEquals(res.code, 0, res.stderr);
});

for (
  const slug of [
    "gemini-3.7-flash-high",
    "gemini-3.7-flash-tiered",
    "gemini-3.8-flash-high",
    "gemini-3.8-flash-tiered",
    "gemini-4.0-flash-high",
    "gemini-4.0-flash-tiered",
    "gemini-3.8-flash-medium",
  ]
) {
  Deno.test("shell guard refuses retired Flash slug " + slug, async () => {
    const res = await runHook("agy --model=" + slug);
    assertEquals(res.code, 2, res.stderr);
    assertBlocked(res.stderr);
  });
}
for (
  const command of [
    "agy --model gemini-4-hydrogen-high",
    "agy --model=gemini-4-hydrogen-high -i hi",
    'agy --model "Gemini 4 Hydrogen (High)"',
    "AGY_MODELS=gemini-4-hydrogen-high agy",
  ]
) {
  Deno.test("shell guard allows " + command, async () => {
    const res = await runHook(command);
    assertEquals(res.code, 0, res.stderr);
  });
}

// --- blocked: models below the 3.7 floor and non-Flash slugs ---

Deno.test("agy --model gemini-3.6-flash-medium is blocked (below 3.7 floor)", async () => {
  const res = await runHook("agy --model gemini-3.6-flash-medium");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gemini-3.6-flash-high is blocked (below 3.7 floor)", async () => {
  const res = await runHook("agy --model gemini-3.6-flash-high");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gemini-3.6-flash-tiered is blocked (below 3.7 floor)", async () => {
  const res = await runHook("agy --model gemini-3.6-flash-tiered");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gemini-3.6-flash-low is blocked", async () => {
  const res = await runHook("agy --model gemini-3.6-flash-low");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gemini-3.7-flash-low is blocked (non-medium/high tier, 3.7 floor)", async () => {
  const res = await runHook("agy --model gemini-3.7-flash-low"); // 3.7 floor
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model claude-sonnet-4-6 is blocked", async () => {
  const res = await runHook("agy --model claude-sonnet-4-6");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model claude-opus-4-6-thinking is blocked", async () => {
  const res = await runHook("agy --model claude-opus-4-6-thinking");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gpt-oss-120b-medium is blocked", async () => {
  const res = await runHook("agy --model gpt-oss-120b-medium");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gemini-3.1-pro-high is blocked", async () => {
  const res = await runHook("agy --model gemini-3.1-pro-high");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gemini-3.1-pro-low is blocked", async () => {
  const res = await runHook("agy --model gemini-3.1-pro-low");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gemini-3.5-flash-high is blocked (old Flash generation)", async () => {
  const res = await runHook("agy --model gemini-3.5-flash-high");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gemini-3.5-flash-medium is blocked (old Flash generation)", async () => {
  const res = await runHook("agy --model gemini-3.5-flash-medium");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("agy --model gemini-3.5-flash-low is blocked (old Flash generation)", async () => {
  const res = await runHook("agy --model gemini-3.5-flash-low");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("block message names permitted slugs", async () => {
  const res = await runHook("agy --model claude-sonnet-4-6");
  assertEquals(res.code, 2);
  for (
    const slug of [
      "gemini-4-hydrogen-high",
      "gemini-4-neon-high",
      "gemini-4-carbon-high",
      "claude-sonnet-5-5-high",
      "claude-opus-5-5-high",
    ]
  ) {
    if (!res.stderr.includes(slug)) {
      throw new Error(`expected block message to name ${slug}, got: ${res.stderr}`);
    }
  }
  assertEquals(res.stderr.includes("flash-medium"), false, res.stderr);
  assertEquals(res.stderr.includes("argon"), false, res.stderr);
});

// --- Carbon and Opus at high, Argon retired, and agy behind another command
// (tier-order design 1.17.0, "The agy model guard") ---

Deno.test("Carbon and Opus at high are allowed, by slug and by display name", async () => {
  for (
    const cmd of [
      `agy --model gemini-4-carbon-high -p="x"`,
      `agy --model "Gemini 4 Carbon (High)" -p="x"`,
      `AGY_MODELS='Gemini 4 Carbon (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
      `timeout 180 agy --model=gemini-4-carbon-high -p="x"`,
      `agy --model claude-opus-5-5-high -p="x"`,
      `agy --model "Claude Opus 5.5 (High)" -p="x"`,
      `AGY_MODELS='Claude Opus 5.5 (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
      `timeout 180 agy --model=claude-opus-5-5-high -p="x"`,
    ]
  ) {
    const res = await runHook(cmd);
    assertEquals(res.code, 0, `${cmd}: ${res.stderr}`);
  }
});

Deno.test("Argon in every form, Carbon or Opus below high, and Orchestrator (Carbon) are blocked", async () => {
  for (
    const cmd of [
      `agy --model gemini-4-argon-high -p="x"`,
      `agy --model "Gemini 4 Argon (High)" -p="x"`,
      `AGY_MODELS='Gemini 4 Argon (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
      `agy --model gemini-4-argon-medium -p="x"`,
      `agy --model gemini-4-argon-low -p="x"`,
      `agy --model "Gemini 4 Argon (Medium)" -p="x"`,
      `agy --model gemini-pro-orchestrator-argon -p="x"`,
      `agy --model "Orchestrator (Argon)" -p="x"`,
      `agy --model gemini-4-carbon-low -p="x"`,
      `agy --model gemini-4-carbon-medium -p="x"`,
      `agy --model "Gemini 4 Carbon (Medium)" -p="x"`,
      `agy --model gemini-pro-orchestrator -p="x"`,
      `agy --model "Orchestrator (Carbon)" -p="x"`,
      `agy --model claude-opus-5-5-low -p="x"`,
      `agy --model claude-opus-5-5-medium -p="x"`,
      `agy --model "Claude Opus 5.5 (Medium)" -p="x"`,
    ]
  ) {
    const res = await runHook(cmd);
    assertEquals(res.code, 2, cmd);
    assertBlocked(res.stderr);
  }
});

Deno.test("agy behind a wrapper or a shell payload is checked, whatever the wrapper", async () => {
  for (
    const cmd of [
      `timeout 180 agy --model "Claude Opus 5.5 (Medium)" -p="x"`,
      `cd /tmp && timeout 180 agy --model gemini-4-argon-low -p="x"`,
      `nice agy --model gemini-3.8-flash-medium -p="x"`,
      `nohup agy --model "Claude Sonnet 5.5 (Medium)" -p="x"`,
      `env FOO=1 agy --model gemini-4-argon-low -p="x"`,
      `command agy --model gemini-4-argon-low -p="x"`,
      `exec agy --model gemini-4-argon-low -p="x"`,
      `time agy --model gemini-4-argon-low -p="x"`,
      `sudo agy --model gemini-4-argon-low -p="x"`,
      `bash -c 'agy --model gemini-4-argon-low -p="x"'`,
      `sh -c "agy --model gemini-4-argon-low -p=x"`,
      `/home/joshua/.local/bin/agy --model gemini-4-argon-low -p="x"`,
    ]
  ) {
    const res = await runHook(cmd);
    assertEquals(res.code, 2, cmd);
    assertBlocked(res.stderr);
  }
});

Deno.test("agy behind a wrapper with an allowed model is allowed", async () => {
  const res = await runHook(`timeout 180 agy --model gemini-4-carbon-high -p="x"`);
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("Neon at high is allowed behind a wrapper, by slug and by display name", async () => {
  for (
    const cmd of [
      `timeout 180 agy --model=gemini-4-neon-high -p="x"`,
      `agy --model "Gemini 4 Neon (High)" -p="x"`,
    ]
  ) {
    const res = await runHook(cmd);
    assertEquals(res.code, 0, `${cmd}: ${res.stderr}`);
  }
});

Deno.test("Neon at any other effort, and the orchestrator Neon names, are blocked", async () => {
  for (
    const cmd of [
      `agy --model gemini-4-neon-low -p="x"`,
      `agy --model gemini-4-neon-medium -p="x"`,
      `agy --model gemini-4-neon-xhigh -p="x"`,
      `agy --model gemini-pro-orchestrator-neon -p="x"`,
      `agy --model "Orchestrator (Neon)" -p="x"`,
    ]
  ) {
    const res = await runHook(cmd);
    assertEquals(res.code, 2, cmd);
    assertBlocked(res.stderr);
  }
});

Deno.test("a command that runs agy but cannot be parsed is refused (fails closed)", async () => {
  const res = await runHook(`agy --model "gemini-3.8-flash-high -p=x`);
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
  assertEquals(res.stderr.includes("could not be parsed"), true, res.stderr);
});

Deno.test("an unparseable command that never mentions agy still passes through", async () => {
  const res = await runHook(`echo "it's unterminated`);
  assertEquals(res.code, 0, res.stderr);
});

// --- blocked: AGY_MODELS= env prefix bypassing --model ---

Deno.test("AGY_MODELS=claude-opus-4-6-thinking agy is blocked", async () => {
  const res = await runHook("AGY_MODELS=claude-opus-4-6-thinking agy");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("AGY_MODELS='gemini-3.5-flash-high' agy -i x is blocked (old Flash generation)", async () => {
  const res = await runHook(`AGY_MODELS='gemini-3.5-flash-high' agy -i x`);
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("AGY_MODELS='gemini-3.6-flash-high' agy is blocked (below 3.7 floor)", async () => {
  const res = await runHook(`AGY_MODELS='gemini-3.6-flash-high' agy`);
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("AGY_MODELS with one good and one bad slug (pipe-separated) is blocked", async () => {
  const res = await runHook("AGY_MODELS='gemini-3.8-flash-medium|claude-sonnet-4-6' agy");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

// --- allowed: AGY_MODELS= env prefix naming only permitted slugs ---

Deno.test("AGY_MODELS=gemini-3.8-flash-high agy is blocked", async () => {
  const res = await runHook("AGY_MODELS=gemini-3.8-flash-high agy");
  assertEquals(res.code, 2, res.stderr);
});

Deno.test("AGY_MODELS naming the retired medium slug is blocked, alone or beside high (web-jam-tools#1202)", async () => {
  for (
    const value of [
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-high|gemini-3.8-flash-medium",
    ]
  ) {
    const res = await runHook(`AGY_MODELS='${value}' agy`);
    assertEquals(res.code, 2, value);
    assertBlocked(res.stderr);
  }
});

// --- known launcher model chains and unrelated commands ---

Deno.test(
  "handle-agy-tasks.sh invocation is untouched (not a literal agy command)",
  async () => {
    const res = await runHook("handle-agy-tasks.sh --headless Repo#123");
    assertEquals(res.code, 0, res.stderr);
  },
);

Deno.test(
  "AGY_MODELS prefix on the known launcher is checked before it starts agy",
  async () => {
    const res = await runHook(
      "AGY_MODELS='claude-opus-4-6-thinking' ~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --headless Repo#123",
    );
    assertEquals(res.code, 2, res.stderr);
    assertBlocked(res.stderr);
  },
);

Deno.test("a command with no agy reference at all passes through untouched", async () => {
  const res = await runHook("ls -la src/");
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("agy invoked via a path ending in /agy is still recognized", async () => {
  const res = await runHook("$HOME/.local/bin/agy --model claude-sonnet-4-6");
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

// --- Outcome 3: cannot be determined -> proceeds (fails open) ---

Deno.test("Outcome 3: missing command field proceeds (fails open)", async () => {
  const input = JSON.stringify({ tool_input: {} });
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();
  const { code, stderr } = await child.output();
  assertEquals(code, 0, new TextDecoder().decode(stderr));
});

Deno.test("Outcome 3: unparseable / empty JSON payload proceeds (fails open)", async () => {
  const input = JSON.stringify({});
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();
  const { code, stderr } = await child.output();
  assertEquals(code, 0, new TextDecoder().decode(stderr));
});

Deno.test("Outcome 3: unparseable non-JSON input proceeds (fails open)", async () => {
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode("this is not valid json"));
  await writer.close();
  const { code, stderr } = await child.output();
  assertEquals(code, 0, new TextDecoder().decode(stderr));
});

Deno.test("Outcome 3: failed helper subprocess proceeds (fails open)", async () => {
  // Run with PATH pointing to a dir with a broken deno binary to simulate helper failure
  const tempDir = await Deno.makeTempDir({ prefix: "broken-deno-" });
  try {
    const fakeDeno = `${tempDir}/deno`;
    await Deno.writeTextFile(fakeDeno, "#!/usr/bin/env bash\nexit 1\n");
    await Deno.chmod(fakeDeno, 0o755);

    const input = JSON.stringify({
      tool_input: { command: "agy --model claude-opus-4-6-thinking" },
    });
    const cmd = new Deno.Command("bash", {
      args: [SCRIPT_PATH],
      env: {
        PATH: `${tempDir}:${Deno.env.get("PATH") ?? ""}`,
        BASH_ENV: "",
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    });
    const child = cmd.spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
    const { code, stderr } = await child.output();
    assertEquals(code, 0, new TextDecoder().decode(stderr));
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("Sonnet high and reviewed wrapper bypasses are enforced by the shell hook", async () => {
  for (
    const [cmd, code] of [
      [`agy --model "Claude Sonnet 5.5 (High)" -p=x`, 0],
      [`nohup agy --model "Claude Sonnet 5.5 (High)" -p=x`, 0],
      [`time -p agy --model claude-sonnet-5-5-high -p=x`, 0],
      [`exec -a worker agy --model claude-sonnet-5-5-high -p=x`, 0],
      [`env AGY_MODELS=claude-sonnet-5-5-high timeout 180 agy -p=x`, 0],
      [`env AGY_MODELS=claude-sonnet-5-5-high bash -c "agy -p=x"`, 0],
      [`agy --model claude-sonnet-5-5-medium -p=x`, 2],
      [`time -p agy --model gemini-4-argon-low -p=x`, 2],
      [`exec -a worker agy --model gemini-4-argon-low -p=x`, 2],
      [`env AGY_MODELS=gemini-4-argon-low timeout 180 agy -p=x`, 2],
      [`env AGY_MODELS=gemini-4-argon-low bash -c "agy -p=x"`, 2],
      [`time --unrecognized agy --model claude-sonnet-5-5-high`, 2],
    ] as const
  ) {
    const res = await runHook(cmd);
    assertEquals(res.code, code, `${cmd}: ${res.stderr}`);
    if (code === 2) assertBlocked(res.stderr);
  }
});
