// test/check_agy_session_model.test.ts — web-jam-tools#1018
//
// Automated unit tests for hooks/lib/check_agy_session_model.ts.
// Exercises checkSessionModel() and stdin runner across all 3 outcomes:
// - Outcome 1: condition holds (Hydrogen, Neon, Carbon, Sonnet and Opus at high)
// - Outcome 2: condition does not hold (below-floor, flash-low, non-Flash models denied with exit 2)
// - Outcome 3: cannot determine (missing, null, empty, or unparseable modelName fails open with exit 0)

import { assert, assertEquals } from "@std/assert";
import { checkSessionModel } from "../hooks/lib/check_agy_session_model.ts";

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

// --- Outcome 1: condition holds (allowed high models) ---

for (
  const slug of [
    "gemini-4-hydrogen-high",
    "gemini-4-neon-high",
    "gemini-4-carbon-high",
    "claude-sonnet-5-5-high",
    "claude-opus-5-5-high",
  ]
) {
  Deno.test("checkSessionModel: allows exact high slug " + slug, () => {
    assertEquals(checkSessionModel(slug), { allowed: true });
  });
}
for (
  const slug of [
    // The design's session-checker refusal list ("The agy model guard", 1.17.0).
    "gemini-4-carbon-low",
    "gemini-4-carbon-medium",
    "gemini-pro-orchestrator",
    "gemini-4-argon-high",
    "gemini-4-argon-low",
    "gemini-4-argon-medium",
    "gemini-pro-orchestrator-argon",
    "gemini-4-neon-low",
    "gemini-4-neon-medium",
    "gemini-4-neon-xhigh",
    "gemini-pro-orchestrator-neon",
    "gemini-4-hydrogen-low",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-xhigh",
    "gemini-3.8-flash-high",
    "gemini-3.8-flash-tiered",
    "gemini-3.9-flash-high",
    "claude-sonnet-5-5-low",
    "claude-sonnet-5-5-medium",
    "claude-opus-5-5-low",
    "claude-opus-5-5-medium",
    "gemini-pro-orchestrator-g1-pro",
    "gpt-oss-120b-medium",
  ]
) {
  Deno.test("checkSessionModel: refuses " + slug, () => {
    assertEquals(checkSessionModel(slug).allowed, false, slug);
  });
}

// --- Outcome 2: condition does not hold (denied models) ---

Deno.test("checkSessionModel: Outcome 2 - below-floor, flash-low, and non-Flash slugs are denied", () => {
  const belowFloor = checkSessionModel("gemini-3.6-flash-tiered");
  assertEquals(belowFloor.allowed, false);
  assert(belowFloor.reason?.includes("is not an allowed agy model slug"));
  assert(belowFloor.reason?.includes("gemini-4-hydrogen-high"));

  const flashLow = checkSessionModel("gemini-3.8-flash-low");
  assertEquals(flashLow.allowed, false);
  assert(flashLow.reason?.includes("gemini-4-hydrogen-high"));

  const pro = checkSessionModel("gemini-3.1-pro");
  assertEquals(pro.allowed, false);

  const sonnet = checkSessionModel("claude-sonnet-4-6");
  assertEquals(sonnet.allowed, false);
});

// --- Outcome 3: cannot determine (fails open) ---

Deno.test("checkSessionModel: Outcome 3 - missing, null, or empty modelName fails open", () => {
  for (const model of [undefined, null, "", "   "]) {
    const result = checkSessionModel(model);
    assertEquals(result.allowed, true);
    assert(result.reason?.includes("could not determine modelName"));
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
  assert(res.stderr.includes("gemini-4-hydrogen-high"));
});

Deno.test("CLI stdin Outcome 2: gemini-3.8-flash-low exits 2 with BLOCKED message", async () => {
  const res = await runSessionModelCli(JSON.stringify({ modelName: "gemini-3.8-flash-low" }));
  assertEquals(res.code, 2);
  assert(res.stderr.includes("BLOCKED (agy-model guard)"));
  assert(res.stderr.includes("gemini-4-hydrogen-high"));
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

// --- Carbon and Opus at high, Argon retired (tier-order design 1.17.0, "The agy model guard") ---

Deno.test("checkSessionModel: Carbon, Opus, Sonnet and Hydrogen at high are allowed", () => {
  for (
    const slug of [
      "gemini-4-carbon-high",
      "claude-opus-5-5-high",
      "claude-sonnet-5-5-high",
      "gemini-4-hydrogen-high",
    ]
  ) {
    assertEquals(checkSessionModel(slug), { allowed: true }, slug);
  }
});

Deno.test("checkSessionModel: Neon at high is allowed; Neon low, medium and xhigh are denied", () => {
  assertEquals(checkSessionModel("gemini-4-neon-high"), { allowed: true });
  for (const slug of ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-xhigh"]) {
    const result = checkSessionModel(slug);
    assertEquals(result.allowed, false, slug);
    assert(result.reason?.includes("gemini-4-neon-high"), slug);
  }
});

Deno.test("CLI stdin: gemini-4-neon-high exits 0, neon low/medium/xhigh exit 2", async () => {
  const allowed = await runSessionModelCli(JSON.stringify({ modelName: "gemini-4-neon-high" }));
  assertEquals(allowed.code, 0);
  assertEquals(allowed.stderr, "");
  for (const slug of ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-xhigh"]) {
    const res = await runSessionModelCli(JSON.stringify({ modelName: slug }));
    assertEquals(res.code, 2, slug);
  }
});

const RETIRED_OR_BELOW_HIGH = [
  "gemini-4-argon-high",
  "gemini-4-argon-medium",
  "gemini-4-argon-low",
  "gemini-pro-orchestrator-argon",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-pro-orchestrator",
  "claude-opus-5-5-low",
  "claude-opus-5-5-medium",
  "claude-sonnet-5-5-medium",
  "claude-sonnet-5-5-low",
  "gpt-oss-120b-medium",
];

Deno.test("checkSessionModel: Argon in every form, and Carbon or Opus below high, are denied", () => {
  for (const slug of RETIRED_OR_BELOW_HIGH) {
    const result = checkSessionModel(slug);
    assertEquals(result.allowed, false, slug);
    assert(result.reason?.includes("gemini-4-carbon-high"), slug);
    assert(result.reason?.includes("claude-opus-5-5-high"), slug);
  }
});

Deno.test("CLI stdin: Carbon and Opus high exit 0; Argon and Carbon or Opus below high exit 2", async () => {
  for (const slug of ["gemini-4-carbon-high", "claude-opus-5-5-high", "claude-sonnet-5-5-high"]) {
    const allowed = await runSessionModelCli(JSON.stringify({ modelName: slug }));
    assertEquals(allowed.code, 0, slug);
    assertEquals(allowed.stderr, "", slug);
  }
  for (const slug of RETIRED_OR_BELOW_HIGH) {
    const res = await runSessionModelCli(JSON.stringify({ modelName: slug }));
    assertEquals(res.code, 2, slug);
    assert(res.stderr.includes("BLOCKED (agy-model guard)"), slug);
  }
});
