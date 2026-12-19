// test/check_agy_session_model.test.ts — web-jam-tools#1018
//
// Automated unit tests for hooks/lib/check_agy_session_model.ts.
// Exercises checkSessionModel() and stdin runner across all 3 outcomes:
// - Outcome 1: condition holds (every effort of Hydrogen, Neon, Carbon, Sonnet and Opus)
// - Outcome 2: condition does not hold (retired, unknown and orchestrator models denied with exit 2)
// - Outcome 3: cannot determine (missing, null, empty, or unparseable modelName fails open with exit 0)

import { assert, assertEquals } from "@std/assert";
import { AGY_EFFORTS, AGY_MODEL_FAMILIES } from "../hooks/lib/check_agy_model.ts";
import { checkSessionModel, MISSING_MODEL_NOTE } from "../hooks/lib/check_agy_session_model.ts";
import { AGY_ACCEPTED_INPUTS, AGY_REJECTED_INPUTS } from "./support/agy_signing_fixture.ts";

const SCRIPT_PATH = new URL("../hooks/lib/check_agy_session_model.ts", import.meta.url).pathname;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runSessionModelCli(
  input: string,
  env: Record<string, string> = {},
): Promise<RunResult> {
  const cmd = new Deno.Command("deno", {
    args: ["run", "--no-config", "--allow-read", "--allow-env", "--allow-write", SCRIPT_PATH],
    env: { WORKFLOW_SWITCH_PATH: "/dev/null", ...env },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

// --- Outcome 1: condition holds (every effort of an approved model) ---

// The design's operator and session cases ("The agy model guard"), shared with the signing tests.
for (const [input, label] of AGY_ACCEPTED_INPUTS) {
  Deno.test(`checkSessionModel: allows ${input} (${label}) with no note`, () => {
    assertEquals(checkSessionModel(input), { allowed: true });
  });
}

// --- Outcome 2: condition does not hold (denied models) ---

const REFUSED_SESSION_MODELS = [
  // An empty modelName is Outcome 3 (cannot determine), not a refusal.
  ...AGY_REJECTED_INPUTS.filter((input) => input !== ""),
  "gemini-3.6-flash-tiered",
  "gemini-3.8-flash-low",
  "gemini-3.1-pro",
  "claude-sonnet-4-6",
];

for (const slug of REFUSED_SESSION_MODELS) {
  Deno.test(`checkSessionModel: refuses ${JSON.stringify(slug)}`, () => {
    const result = checkSessionModel(slug);
    assertEquals(result.allowed, false, slug);
    assert(result.reason?.includes("is not an approved agy model"), result.reason);
  });
}

Deno.test("checkSessionModel: the refusal names every approved model and effort from the shared table", () => {
  const reason = checkSessionModel("gemini-4-argon-high").reason ?? "";
  for (const family of AGY_MODEL_FAMILIES) {
    assert(reason.includes(family.slugStem), family.slugStem);
  }
  for (const [effort] of AGY_EFFORTS) assert(reason.includes(`-${effort}`), effort);
  assert(reason.includes('"The agy model guard"'), reason);
  assert(!reason.includes("-high or "), "the refusal no longer lists High-only slugs");
});

// --- Outcome 3: cannot determine (fails open) ---

Deno.test("checkSessionModel: Outcome 3 - missing, null, or empty modelName fails open", () => {
  for (const model of [undefined, null, "", "   "]) {
    const result = checkSessionModel(model);
    assertEquals(result.allowed, true);
    assertEquals(result.reason, MISSING_MODEL_NOTE);
    assert(result.reason?.includes("could not determine modelName"));
    assert(!result.reason?.includes("high"), "the note names no effort");
  }
});

// --- CLI stdin execution tests for all three outcomes ---

Deno.test("CLI stdin Outcome 1: gemini-4-hydrogen-high exits 0 with no stderr", async () => {
  const res = await runSessionModelCli(JSON.stringify({ modelName: "gemini-4-hydrogen-high" }));
  assertEquals(res.code, 0);
  assertEquals(res.stderr, "");
});

for (const slug of ["gemini-4-carbon-high", "claude-opus-5-5-high"]) {
  Deno.test(`CLI stdin Outcome 1: ${slug} exits 0 with no stderr`, async () => {
    const res = await runSessionModelCli(JSON.stringify({ modelName: slug }));
    assertEquals(res.code, 0);
    assertEquals(res.stderr, "");
  });
}

Deno.test("CLI stdin Outcome 2: below-floor gemini-3.6-flash-tiered exits 2 with BLOCKED message", async () => {
  const res = await runSessionModelCli(JSON.stringify({ modelName: "gemini-3.6-flash-tiered" }));
  assertEquals(res.code, 2);
  assert(res.stderr.includes("BLOCKED (agy-model guard)"));
  assert(res.stderr.includes("gemini-4-hydrogen"));
});

Deno.test("CLI stdin Outcome 2: gemini-3.8-flash-low exits 2 with BLOCKED message", async () => {
  const res = await runSessionModelCli(JSON.stringify({ modelName: "gemini-3.8-flash-low" }));
  assertEquals(res.code, 2);
  assert(res.stderr.includes("BLOCKED (agy-model guard)"));
  assert(res.stderr.includes("gemini-4-hydrogen"));
});

Deno.test("CLI stdin Outcome 3: empty modelName or unparseable input exits 0", async () => {
  const emptyRes = await runSessionModelCli(JSON.stringify({ modelName: "" }));
  assertEquals(emptyRes.code, 0);

  const missingRes = await runSessionModelCli(JSON.stringify({}));
  assertEquals(missingRes.code, 0);

  const unparseableRes = await runSessionModelCli("not-json");
  assertEquals(unparseableRes.code, 0);
});

// --- Workflow switch tests (web-jam-tools#1046) ---

Deno.test("CLI stdin with unexpired workflow switch naming 'agy-model-guard' exits 0 and logs release", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "agy-model-guard", expires_at: future }),
    );

    const res = await runSessionModelCli(
      JSON.stringify({ modelName: "gemini-3.6-flash-tiered" }),
      { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
    );
    assertEquals(res.code, 0);
    assertEquals(res.stderr, "");

    const log = await Deno.readTextFile(logPath);
    assert(log.includes("released guard: agy-model-guard"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI stdin with unexpired workflow switch naming 'all workflow guards' exits 0 and logs release", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "all workflow guards", expires_at: future }),
    );

    const res = await runSessionModelCli(
      JSON.stringify({ modelName: "gemini-3.6-flash-tiered" }),
      { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
    );
    assertEquals(res.code, 0);

    const log = await Deno.readTextFile(logPath);
    assert(log.includes("released guard: agy-model-guard"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI stdin with expired workflow switch naming 'agy-model-guard' still exits 2 with BLOCKED message", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "agy-model-guard", expires_at: past }),
    );

    const res = await runSessionModelCli(
      JSON.stringify({ modelName: "gemini-3.6-flash-tiered" }),
      { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
    );
    assertEquals(res.code, 2);
    assert(res.stderr.includes("BLOCKED (agy-model guard)"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI stdin with workflow switch naming different guard still exits 2 with BLOCKED message", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "opus-delegation-gate", expires_at: future }),
    );

    const res = await runSessionModelCli(
      JSON.stringify({ modelName: "gemini-3.6-flash-tiered" }),
      { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
    );
    assertEquals(res.code, 2);
    assert(res.stderr.includes("BLOCKED (agy-model guard)"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI stdin with unparseable expiry still exits 2 with BLOCKED message", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "agy-model-guard", expires_at: "not-a-date" }),
    );

    const res = await runSessionModelCli(
      JSON.stringify({ modelName: "gemini-3.6-flash-tiered" }),
      { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
    );
    assertEquals(res.code, 2);
    assert(res.stderr.includes("BLOCKED (agy-model guard)"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI stdin with malformed JSON state file proceeds as absent and exits 2 with BLOCKED message", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    await Deno.writeTextFile(switchPath, "{ malformed json: true");

    const res = await runSessionModelCli(
      JSON.stringify({ modelName: "gemini-3.6-flash-tiered" }),
      { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
    );
    assertEquals(res.code, 2);
    assert(res.stderr.includes("BLOCKED (agy-model guard)"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- The operator changes effort mid-session (tier-order design, "Choosing reasoning effort") ---

async function withSwitchFile(
  contents: string | undefined,
  run: (env: Record<string, string>, logPath: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    const logPath = `${dir}/switch.log`;
    let switchPath = "/dev/null";
    if (contents !== undefined) {
      switchPath = `${dir}/switch.json`;
      await Deno.writeTextFile(switchPath, contents);
    }
    await run({ WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath }, logPath);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const EXPIRED_RELEASE = JSON.stringify({
  guard: "agy-model-guard",
  expires_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
});

for (
  const [name, contents] of [["no release", undefined], [
    "an expired release",
    EXPIRED_RELEASE,
  ]] as const
) {
  Deno.test(`CLI stdin: Neon High, then XHigh, then High again all pass with ${name}`, async () => {
    await withSwitchFile(contents, async (env, logPath) => {
      for (const modelName of ["gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-high"]) {
        const res = await runSessionModelCli(JSON.stringify({ modelName }), env);
        assertEquals(res.code, 0, `${modelName}: ${res.stderr}`);
        assertEquals(res.stderr, "", modelName);
        assertEquals(res.stdout, "", modelName);
      }
      // The decision never consulted the release: nothing was written to its log.
      await Deno.stat(logPath).then(
        () => assert(false, "the workflow switch log was written"),
        (err) => assert(err instanceof Deno.errors.NotFound),
      );
    });
  });

  Deno.test(`CLI stdin: a retired model is still refused with ${name}`, async () => {
    await withSwitchFile(contents, async (env) => {
      const res = await runSessionModelCli(
        JSON.stringify({ modelName: "gemini-4-argon-xhigh" }),
        env,
      );
      assertEquals(res.code, 2);
      assert(res.stderr.includes("BLOCKED (agy-model guard)"), res.stderr);
    });
  });
}
