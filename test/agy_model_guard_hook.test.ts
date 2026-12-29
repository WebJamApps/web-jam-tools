// agy_model_guard_hook.test.ts — web-jam-tools#432 scope item 7
//
// Two layers: pure-logic unit tests on checkSessionModel(), and end-to-end
// tests driving REAL agy PreToolUse payloads (carrying `modelName`, per
// finding 7) through hooks/agy-hook-shim.sh + hooks/agy-model-guard.sh,
// asserting the shim's emitted verdict is agy's `decision:"deny"` form for
// a disallowed model, and `decision:"allow"` for an approved model at any effort.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { identityDirForRecordPath, verifyAgyIdentity } from "../hooks/lib/agy_identity.ts";
import { checkSessionModel } from "../hooks/lib/check_agy_session_model.ts";
import { matcherMatches } from "../hooks/lib/agy_hook_shim.ts";
import { AGY_ACCEPTED_INPUTS, AGY_REJECTED_INPUTS } from "./support/agy_signing_fixture.ts";
import { withAgyIdentityFixture } from "./support/agy_identity_fixture.ts";

const SHIM_PATH = new URL("../hooks/agy-hook-shim.sh", import.meta.url).pathname;
const GUARD_PATH = new URL("../hooks/agy-model-guard.sh", import.meta.url).pathname;
const DIRECT_HOOK_PATH = GUARD_PATH;

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

async function runDirect(payload: unknown): Promise<Result> {
  const cmd = new Deno.Command("bash", {
    args: [DIRECT_HOOK_PATH],
    env: { WORKFLOW_SWITCH_PATH: "/dev/null" },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

async function runViaShim(
  payload: unknown,
  switchPath = "/dev/null",
  extraEnv: Record<string, string> = {},
): Promise<{ decision: string; reason?: string }> {
  const matcherB64 = btoa(".*");
  const cmd = new Deno.Command("bash", {
    args: [SHIM_PATH, "PreToolUse", matcherB64, GUARD_PATH],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env: {
      ...Deno.env.toObject(),
      AGY_HOOK_RECORD_PATH: "off",
      WORKFLOW_SWITCH_PATH: switchPath,
      ...extraEnv,
    },
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
  await writer.close();
  const { stdout } = await child.output();
  return JSON.parse(new TextDecoder().decode(stdout).trim());
}

// --- Unit tests: checkSessionModel() ---

Deno.test("checkSessionModel: Hydrogen high passes; retired Flash slugs fail", () => {
  assert(checkSessionModel("gemini-4-hydrogen-high").allowed);
  for (
    const slug of [
      "gemini-3.7-flash-high",
      "gemini-3.7-flash-tiered",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-tiered",
      "gemini-3.8-flash-medium",
    ]
  ) {
    assert(!checkSessionModel(slug).allowed, slug);
  }
});

Deno.test("checkSessionModel: Argon is retired and denied in every form", () => {
  for (
    const slug of [
      "gemini-4-argon-high",
      "gemini-4-argon-medium",
      "gemini-4-argon-low",
      "gemini-pro-orchestrator-argon",
    ]
  ) {
    assert(!checkSessionModel(slug).allowed, slug);
  }
});

Deno.test("checkSessionModel: Carbon and Opus pass at every effort; Orchestrator is denied", () => {
  for (const effort of ["low", "medium", "high", "xhigh"]) {
    assert(checkSessionModel(`gemini-4-carbon-${effort}`).allowed, effort);
    assert(checkSessionModel(`claude-opus-5-5-${effort}`).allowed, effort);
  }
  assert(!checkSessionModel("gemini-pro-orchestrator").allowed);
});

Deno.test("checkSessionModel: Neon passes at low, medium, high and xhigh", () => {
  for (const effort of ["low", "medium", "high", "xhigh"]) {
    assert(checkSessionModel(`gemini-4-neon-${effort}`).allowed, effort);
  }
});

Deno.test("checkSessionModel: below-floor and non-Flash slugs are denied", () => {
  assert(!checkSessionModel("gemini-3.6-flash-low").allowed);
  assert(!checkSessionModel("gemini-3.6-flash-tiered").allowed);
  assert(!checkSessionModel("claude-opus-4-6-thinking").allowed);
  assert(!checkSessionModel("gpt-oss-120b-medium").allowed);
});

Deno.test("checkSessionModel: missing/empty modelName fails OPEN (cost guard, not a leak guard)", () => {
  assert(checkSessionModel(undefined).allowed);
  assert(checkSessionModel(null).allowed);
  assert(checkSessionModel("").allowed);
});

// --- Direct hook invocation (Claude/shim-normalized shape: top-level modelName) ---

Deno.test("agy-model-guard.sh denies a disallowed modelName with exit 2", async () => {
  const res = await runDirect({ modelName: "gemini-3.6-flash-low" });
  assertEquals(res.code, 2);
  assert(res.stderr.includes("BLOCKED (agy-model guard)"), res.stderr);
});

Deno.test("agy-model-guard.sh allows an approved modelName", async () => {
  const res = await runDirect({ modelName: "gemini-4-hydrogen-high" });
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("agy-model-guard.sh allows Carbon and Opus at any effort and denies Argon in every form", async () => {
  for (
    const modelName of [
      "gemini-4-carbon-high",
      "claude-opus-5-5-high",
      "gemini-4-carbon-medium",
      "claude-opus-5-5-medium",
    ]
  ) {
    const ok = await runDirect({ modelName });
    assertEquals(ok.code, 0, `${modelName}: ${ok.stderr}`);
  }
  for (
    const modelName of [
      "gemini-4-argon-high",
      "gemini-4-argon-medium",
      "gemini-4-argon-low",
      "gemini-pro-orchestrator-argon",
    ]
  ) {
    const res = await runDirect({ modelName });
    assertEquals(res.code, 2, modelName);
    assert(res.stderr.includes("BLOCKED (agy-model guard)"), res.stderr);
  }
});

Deno.test("agy-model-guard.sh allows Neon at low, medium, high and xhigh", async () => {
  for (const effort of ["low", "medium", "high", "xhigh"]) {
    const res = await runDirect({ modelName: `gemini-4-neon-${effort}` });
    assertEquals(res.code, 0, `${effort}: ${res.stderr}`);
  }
});

Deno.test("agy-model-guard.sh denies gemini-3.8-flash-tiered", async () => {
  const res = await runDirect({ modelName: "gemini-3.8-flash-tiered" });
  assertEquals(res.code, 2, res.stderr);
});

Deno.test("agy-model-guard.sh allows with additionalContext when modelName is absent", async () => {
  const res = await runDirect({});
  assertEquals(res.code, 0, res.stderr);
  const output = JSON.parse(res.stdout).hookSpecificOutput;
  assertEquals(output.hookEventName, "PreToolUse");
  assertEquals(output.permissionDecision, undefined);
  assert(output.additionalContext.includes("could not determine modelName"));
  assert(output.additionalContext.includes("approved agy model"));
});

// --- End-to-end via the shim, real agy payload shape ---

Deno.test(
  "agy-native model guard: a disallowed modelName driven through the shim yields agy's decision:deny form",
  async () => {
    const verdict = await runViaShim({
      toolCall: { name: "run_command", args: { CommandLine: "ls" } },
      modelName: "claude-opus-4-6-thinking",
    });
    assertEquals(verdict.decision, "deny");
    assert(verdict.reason && verdict.reason.length > 0);
  },
);

Deno.test(
  "agy-native model guard: an approved modelName driven through the shim yields decision:allow",
  async () => {
    const verdict = await runViaShim({
      toolCall: { name: "run_command", args: { CommandLine: "ls" } },
      modelName: "gemini-4-hydrogen-high",
    });
    assertEquals(verdict.decision, "allow");
  },
);

Deno.test(
  "agy-native model guard: gemini-3.8-flash-tiered driven through the shim yields decision:deny",
  async () => {
    const verdict = await runViaShim({
      toolCall: { name: "run_command", args: { CommandLine: "ls" } },
      modelName: "gemini-3.8-flash-tiered",
    });
    assertEquals(verdict.decision, "deny");
  },
);

Deno.test(
  "agy-native model guard: fires on a non-Bash tool too (matcher is .*)",
  async () => {
    const verdict = await runViaShim({
      toolCall: { name: "send_email", args: {} },
      modelName: "gemini-3.6-flash-low",
    });
    assertEquals(verdict.decision, "deny");
  },
);

// Gmail matcher coverage only: model choice/cost dialogue belongs to handle-gmails,
// while this session guard permits Hydrogen, Neon, Carbon, Sonnet and Opus at any effort.

Deno.test(
  "haiku-only-gmail-gate.sh's matcher never matches agy's raw (unprefixed) Gmail tool names",
  () => {
    const matcher = "mcp__(gmail|claude_ai_Gmail)__.*";
    for (const raw of ["send_email", "delete_email", "search_emails", "read_email"]) {
      assert(!matcherMatches(matcher, raw), `expected "${raw}" not to match "${matcher}"`);
    }
  },
);

Deno.test("Sonnet at high, medium and low is allowed through the direct hook and agy shim", async () => {
  for (
    const [modelName, decision, code] of [
      ["claude-sonnet-5-5-high", "allow", 0],
      ["claude-sonnet-5-5-medium", "allow", 0],
      ["claude-sonnet-5-5-low", "allow", 0],
    ] as const
  ) {
    assertEquals((await runDirect({ modelName })).code, code, modelName);
    assertEquals(
      (await runViaShim({ toolCall: { name: "run_command", args: {} }, modelName })).decision,
      decision,
      modelName,
    );
  }
});

// --- The operator changes effort (tier-order design, "The agy model guard" and "Choosing reasoning
// effort"): every approved slug passes on a read and on a command, with no release and with an
// expired one, and the next call after a switch needs nothing else. ---

const ACCEPTED_SLUGS = AGY_ACCEPTED_INPUTS.map(([input]) => input).filter((input) =>
  !input.includes(" ")
);
const READ_CALL = { name: "read_file", args: { Path: "/tmp/notes.md" } };
const COMMAND_CALL = { name: "run_command", args: { CommandLine: "ls", Cwd: "/tmp" } };

async function withExpiredRelease(run: (switchPath: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({
        guard: "agy-model-guard",
        expires_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      }),
    );
    await run(switchPath);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

for (
  const [name, withRelease] of [
    ["no release", (run: (switchPath: string) => Promise<void>) => run("/dev/null")],
    ["an expired release", withExpiredRelease],
  ] as const
) {
  Deno.test(`shim: every approved slug is allowed on read_file and run_command with ${name}`, async () => {
    await withRelease(async (switchPath) => {
      const verdicts = await Promise.all(
        ACCEPTED_SLUGS.flatMap((modelName) =>
          [READ_CALL, COMMAND_CALL].map(async (toolCall) => ({
            modelName,
            tool: toolCall.name,
            verdict: await runViaShim({ toolCall, modelName }, switchPath),
          }))
        ),
      );
      for (const { modelName, tool, verdict } of verdicts) {
        assertEquals(verdict.decision, "allow", `${modelName} on ${tool}: ${verdict.reason}`);
      }
    });
  });

  Deno.test(`shim: switching Neon High to XHigh works on the very next read and command with ${name}`, async () => {
    await withRelease(async (switchPath) => {
      for (const modelName of ["gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-high"]) {
        for (const toolCall of [READ_CALL, COMMAND_CALL]) {
          const verdict = await runViaShim({ toolCall, modelName }, switchPath);
          assertEquals(verdict.decision, "allow", `${modelName} on ${toolCall.name}`);
        }
      }
    });
  });

  Deno.test(`shim: inputs naming no approved model are denied on read_file and run_command with ${name}`, async () => {
    await withRelease(async (switchPath) => {
      const verdicts = await Promise.all(
        AGY_REJECTED_INPUTS.filter((input) => input !== "").flatMap((modelName) =>
          [READ_CALL, COMMAND_CALL].map(async (toolCall) => ({
            modelName,
            tool: toolCall.name,
            verdict: await runViaShim({ toolCall, modelName }, switchPath),
          }))
        ),
      );
      for (const { modelName, tool, verdict } of verdicts) {
        assertEquals(verdict.decision, "deny", `${JSON.stringify(modelName)} on ${tool}`);
        assert(verdict.reason?.includes("is not an approved agy model"), verdict.reason);
      }
    });
  });
}

Deno.test("shim: a missing modelName still proceeds with a note on read_file and run_command", async () => {
  for (const toolCall of [READ_CALL, COMMAND_CALL]) {
    const verdict = await runViaShim({ toolCall });
    assertEquals(verdict.decision, "allow", toolCall.name);
    assert(verdict.reason?.includes("could not determine modelName"), verdict.reason);
  }
});

Deno.test("shim: model guard publishes identity on scratch recordPath, keeps verdicts independent of write failures, and writes nothing under default off", async () => {
  await withAgyIdentityFixture(async (fx) => {
    const transcriptPath = join(fx.root, "guard-conv.jsonl");
    const allowPayload = {
      toolCall: COMMAND_CALL,
      conversationId: "guard-conv",
      modelName: "gemini-4-carbon-high",
      transcriptPath,
    };

    // Default runViaShim uses AGY_HOOK_RECORD_PATH=off and writes nothing to HOME/.claude/state.
    const defaultVerdict = await runViaShim(allowPayload, "/dev/null", { HOME: fx.home });
    assertEquals(defaultVerdict.decision, "allow");
    await assertRejects(() => Deno.lstat(fx.identityDir), Deno.errors.NotFound);
    await assertRejects(
      () => Deno.lstat(join(fx.home, ".claude/state/agy-identities")),
      Deno.errors.NotFound,
    );

    // Scratch AGY_HOOK_RECORD_PATH publishes a verified private identity record.
    const recordedVerdict = await runViaShim(allowPayload, "/dev/null", {
      HOME: fx.home,
      AGY_HOOK_RECORD_PATH: fx.recordPath,
    });
    assertEquals(recordedVerdict.decision, "allow");
    const verified = await verifyAgyIdentity({
      recordPath: fx.recordPath,
      conversationId: "guard-conv",
      modelName: "gemini-4-carbon-high",
      transcriptPath,
      env: () => undefined,
    });
    assert(verified.ok, verified.ok ? "" : verified.reason);

    // Blocking identity directory creation with a regular file never alters allow/deny verdicts.
    const blockedRecord = join(fx.root, "blocked-record.jsonl");
    await Deno.writeTextFile(identityDirForRecordPath(blockedRecord), "not-a-directory");
    const allowBlocked = await runViaShim(allowPayload, "/dev/null", {
      HOME: fx.home,
      AGY_HOOK_RECORD_PATH: blockedRecord,
    });
    assertEquals(allowBlocked.decision, "allow");

    const denyBlocked = await runViaShim(
      { ...allowPayload, modelName: "gemini-3.6-flash-low" },
      "/dev/null",
      { HOME: fx.home, AGY_HOOK_RECORD_PATH: blockedRecord },
    );
    assertEquals(denyBlocked.decision, "deny");
    assert(denyBlocked.reason && denyBlocked.reason.length > 0);
  });
});
