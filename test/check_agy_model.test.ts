// Exact agy model allowlist and command regression cases.
import { assert, assertEquals } from "@std/assert";
import {
  AGY_MODEL_FAMILIES,
  agyModelLabel,
  ALLOWED_AGY_MODELS,
  ALLOWED_SESSION_SLUGS,
  checkAgyModel,
  DEFAULT_AGY_MODELS,
  deriveSessionSlugs,
  isAllowedAgyModel,
  isAllowedModelSlug,
} from "../hooks/lib/check_agy_model.ts";
import {
  AGY_COMMAND_TABLE,
  AGY_FLAG_CASES,
  LAUNCHER_SHELL_CASES,
} from "./support/agy_command_table.ts";
import {
  AGY_ACCEPTED_INPUTS,
  AGY_REJECTED_INPUTS,
  AGY_ROSTER_ENTRY_BY_LABEL,
} from "./support/agy_signing_fixture.ts";

const SCRIPT_PATH = new URL("../hooks/lib/check_agy_model.ts", import.meta.url).pathname;

Deno.test("session slugs are exact: no inferred version or helper variants", () => {
  assertEquals(ALLOWED_SESSION_SLUGS, [
    "gemini-helium-high",
    "gemini-4-hydrogen-high",
    "gemini-4-neon-high",
    "gemini-4-carbon-high",
    "claude-sonnet-5-5-high",
    "claude-opus-5-5-high",
  ]);
  assertEquals(deriveSessionSlugs([{ slug: "gemini-5-hydrogen-high", displayName: "future" }]), [
    "gemini-5-hydrogen-high",
  ]);
  for (
    const slug of [
      "gemini-3.7-flash-high",
      "gemini-3.7-flash-tiered",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-tiered",
      "gemini-3.9-flash-high",
      "gemini-4-flash-high",
      "gemini-4.0-flash-tiered",
      "gemini-3.8-flash-medium",
      "gemini-4-hydrogen-tiered",
      "gemini-5-hydrogen-high",
      "",
      "flash",
    ]
  ) {
    assertEquals(isAllowedModelSlug(slug), false, slug);
  }
});

for (const flag of ["--allowed-slugs", "--default-models"]) {
  Deno.test("model CLI " + flag + " prints only the configured exact values", async () => {
    const result = await new Deno.Command("deno", {
      args: ["run", "--no-config", SCRIPT_PATH, flag],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    assertEquals(
      new TextDecoder().decode(result.stdout).trim(),
      flag === "--allowed-slugs"
        ? "gemini-helium-high or gemini-4-hydrogen-high or gemini-4-neon-high or gemini-4-carbon-high or claude-sonnet-5-5-high or claude-opus-5-5-high"
        : "Gemini 4 Hydrogen (High)",
    );
  });
}
Deno.test("default retry chain contains only Hydrogen while the model list names it", () => {
  assertEquals(DEFAULT_AGY_MODELS.map((model) => model.displayName), ["Gemini 4 Hydrogen (High)"]);
});

// --- The agy model guard (tier-order design 1.17.0): Carbon and Opus at high, Argon retired ---

Deno.test("ALLOWED_AGY_MODELS lists Helium, Hydrogen, Neon, Carbon, Sonnet and Opus high and nothing else", () => {
  assertEquals(ALLOWED_AGY_MODELS.map((m) => [m.slug, m.displayName]), [
    ["gemini-helium-high", "Gemini Helium (High)"],
    ["gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"],
    ["gemini-4-neon-high", "Gemini 4 Neon (High)"],
    ["gemini-4-carbon-high", "Gemini 4 Carbon (High)"],
    ["claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"],
    ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"],
  ]);
});

Deno.test("isAllowedModelSlug: Argon is retired in every form", () => {
  for (
    const slug of [
      "gemini-4-argon-high",
      "gemini-4-argon-medium",
      "gemini-4-argon-low",
      "gemini-pro-orchestrator-argon",
    ]
  ) {
    assert(!isAllowedModelSlug(slug), slug);
  }
});

Deno.test("isAllowedModelSlug: accepts Carbon and Opus at high only", () => {
  assert(isAllowedModelSlug("gemini-4-carbon-high"));
  assert(isAllowedModelSlug("claude-opus-5-5-high"));
  for (
    const slug of [
      "gemini-4-carbon-low",
      "gemini-4-carbon-medium",
      "gemini-pro-orchestrator",
      "claude-opus-5-5-low",
      "claude-opus-5-5-medium",
    ]
  ) {
    assert(!isAllowedModelSlug(slug), slug);
  }
});

Deno.test("default retry chain includes neither Carbon nor Opus", () => {
  for (const slug of ["gemini-4-carbon-high", "claude-opus-5-5-high"]) {
    assert(!DEFAULT_AGY_MODELS.some((m) => m.slug === slug), slug);
  }
});

Deno.test("isAllowedModelSlug: accepts Neon at high only", () => {
  assert(isAllowedModelSlug("gemini-4-neon-high"));
  assert(!isAllowedModelSlug("gemini-4-neon-low"));
  assert(!isAllowedModelSlug("gemini-4-neon-medium"));
  assert(!isAllowedModelSlug("gemini-4-neon-xhigh"));
  assert(!isAllowedModelSlug("gemini-4-neon-tiered"));
  assert(!isAllowedModelSlug("gemini-5-neon-high"));
});

Deno.test("checkAgyModel: Neon high is allowed by slug and display name; other efforts are refused", () => {
  assertEquals(checkAgyModel(`agy --model gemini-4-neon-high -p="x"`), "OK");
  assertEquals(checkAgyModel(`agy --model "Gemini 4 Neon (High)" -p="x"`), "OK");
  assertEquals(checkAgyModel(`AGY_MODELS='Gemini 4 Neon (High)' agy -p="x"`), "OK");
  for (
    const cmd of [
      `agy --model gemini-4-neon-low -p="x"`,
      `agy --model gemini-4-neon-medium -p="x"`,
      `agy --model gemini-4-neon-xhigh -p="x"`,
      `agy --model "Gemini 4 Neon (Low)" -p="x"`,
      `agy --model "Gemini 4 Neon (Medium)" -p="x"`,
      `agy --model "Gemini 4 Neon (XHigh)" -p="x"`,
    ]
  ) {
    assert(checkAgyModel(cmd).startsWith("BLOCK"), cmd);
  }
});

Deno.test("default retry chain does not include Neon", () => {
  assert(!DEFAULT_AGY_MODELS.some((m) => m.slug === "gemini-4-neon-high"));
});

const OK_COMMANDS = [
  `agy --model gemini-4-hydrogen-high -p="x"`,
  `agy --model "Gemini 4 Hydrogen (High)" -p="x"`,
  `AGY_MODELS='Gemini 4 Hydrogen (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
  `timeout 180 agy --model gemini-4-hydrogen-high -p="x"`,
  `agy --model claude-sonnet-5-5-high -p="x"`,
  `agy --model "Claude Sonnet 5.5 (High)" -p="x"`,
  `AGY_MODELS='Claude Sonnet 5.5 (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
  `timeout 180 agy --model claude-sonnet-5-5-high -p="x"`,
  `nohup agy --model "Claude Sonnet 5.5 (High)" -p="x"`,
  `time -p agy --model claude-sonnet-5-5-high -p=x`,
  `exec -a worker agy --model claude-sonnet-5-5-high -p=x`,
  `env AGY_MODELS=claude-sonnet-5-5-high timeout 180 agy -p=x`,
  `env AGY_MODELS=claude-sonnet-5-5-high bash -c "agy -p=x"`,
  `env AGY_MODELS=gemini-4-argon-low env AGY_MODELS=claude-sonnet-5-5-high agy`,
  `agy --model gemini-4-hydrogen-high -p="x"`,
  `agy -p="x"`,
  `AGY_MODELS='Gemini 4 Neon (High)|Gemini 4 Hydrogen (High)' agy -p="x"`,
  `bash -c 'agy --model "Gemini 4 Carbon (High)" -p="x"'`,
  // "The agy model guard" literal rows that allow Carbon and Opus.
  `agy --model gemini-4-carbon-high -p="x"`,
  `agy --model "Gemini 4 Carbon (High)" -p="x"`,
  `AGY_MODELS='Gemini 4 Carbon (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
  `timeout 180 agy --model=gemini-4-carbon-high -p="x"`,
  `agy --model claude-opus-5-5-high -p="x"`,
  `agy --model "Claude Opus 5.5 (High)" -p="x"`,
  `AGY_MODELS='Claude Opus 5.5 (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
  `timeout 180 agy --model=claude-opus-5-5-high -p="x"`,
  `echo "agy it's mentioned" > /dev/null`,
  `ls -la`,
];

for (const cmd of OK_COMMANDS) {
  Deno.test(`checkAgyModel: OK for ${cmd}`, () => {
    assertEquals(checkAgyModel(cmd), "OK");
  });
}

const REFUSED_COMMANDS = [
  `agy --model gemini-4-hydrogen-low -p="x"`,
  `agy --model gemini-4-hydrogen-medium -p="x"`,
  `agy --model gemini-4-hydrogen-xhigh -p="x"`,
  `agy --model "Gemini 4 Hydrogen (XHigh)" -p="x"`,
  `agy --model gemini-3.8-flash-high -p="x"`,
  `agy --model "Gemini 3.8 Flash (High)" -p="x"`,
  `agy --model gemini-3.8-flash-tiered -p="x"`,
  `AGY_MODELS='Gemini 3.8 Flash (High)' agy -p="x"`,
  `AGY_MODELS='Gemini 3.8 Flash (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
  `agy --model gemini-pro-orchestrator-g1-pro -p="x"`,
  `nohup agy --model gemini-3.8-flash-high -p="x"`,
  `agy --model claude-sonnet-5-5-low -p="x"`,
  `agy --model claude-sonnet-5-5-medium -p="x"`,
  `agy --model "Claude Sonnet 5.5 (Medium)" -p="x"`,
  `agy --model gpt-oss-120b-medium -p="x"`,
  `nice agy --model claude-sonnet-5-5-medium -p="x"`,
  `env FOO=1 agy --model claude-sonnet-5-5-low -p="x"`,
  `command agy --model claude-sonnet-5-5-low -p="x"`,
  `exec agy --model claude-sonnet-5-5-low -p="x"`,
  `time agy --model claude-sonnet-5-5-low -p="x"`,
  `sudo agy --model claude-sonnet-5-5-low -p="x"`,
  `bash -c 'agy --model claude-sonnet-5-5-low -p="x"'`,
  `sh -c "agy --model claude-sonnet-5-5-low -p=x"`,
  `/home/joshua/.local/bin/agy --model claude-sonnet-5-5-low -p="x"`,
  `time -p agy --model gemini-4-argon-low -p=x`,
  `exec -a worker agy --model gemini-4-argon-low -p=x`,
  `env AGY_MODELS=gemini-4-argon-low timeout 180 agy -p=x`,
  `env AGY_MODELS=gemini-4-argon-low bash -c "agy -p=x"`,
  `agy --model gemini-4-argon-medium -p="x"`,
  `agy --model gemini-4-argon-low -p="x"`,
  `agy --model "Gemini 4 Argon (Medium)" -p="x"`,
  `cd /tmp && timeout 180 agy --model gemini-4-argon-low -p="x"`,
  `nice agy --model gemini-3.8-flash-medium -p="x"`,
  `env FOO=1 agy --model gemini-4-argon-low -p="x"`,
  `command agy --model gemini-4-argon-low -p="x"`,
  `exec agy --model gemini-4-argon-low -p="x"`,
  `time agy --model gemini-4-argon-low -p="x"`,
  `sudo agy --model gemini-4-argon-low -p="x"`,
  `bash -c 'agy --model gemini-4-argon-low -p="x"'`,
  `sh -c "agy --model gemini-4-argon-low -p=x"`,
  `/home/joshua/.local/bin/agy --model gemini-4-argon-low -p="x"`,
  // Stacked wrappers, and wrappers around a shell payload.
  `sudo time nice agy --model gemini-4-argon-low -p="x"`,
  `timeout 5 bash -c 'nohup agy --model gemini-4-argon-low -p="x"'`,
  // AGY_MODELS on the agy command, or carried through env / a shell payload.
  `AGY_MODELS='Gemini 4 Argon (Medium)' agy -p="x"`,
  `env AGY_MODELS=claude-opus-4-6-thinking agy -p="x"`,
  `AGY_MODELS=claude-opus-4-6-thinking bash -c 'agy -p="x"'`,
  // "The agy model guard" literal rows that refuse Carbon and Opus below high, Orchestrator
  // (Carbon), and retired Argon in every form.
  `agy --model gemini-4-carbon-low -p="x"`,
  `agy --model gemini-4-carbon-medium -p="x"`,
  `agy --model "Gemini 4 Carbon (Medium)" -p="x"`,
  `agy --model gemini-pro-orchestrator -p="x"`,
  `agy --model "Orchestrator (Carbon)" -p="x"`,
  `agy --model claude-opus-5-5-low -p="x"`,
  `agy --model claude-opus-5-5-medium -p="x"`,
  `agy --model "Claude Opus 5.5 (Medium)" -p="x"`,
  `agy --model gemini-4-argon-high -p="x"`,
  `agy --model "Gemini 4 Argon (High)" -p="x"`,
  `AGY_MODELS='Gemini 4 Argon (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"`,
  `agy --model gemini-pro-orchestrator-argon -p="x"`,
  `agy --model "Orchestrator (Argon)" -p="x"`,
  `AGY_MODELS='Gemini 4 Argon (High)|Gemini 4 Hydrogen (High)' agy -p="x"`,
  `timeout 180 agy --model gemini-4-argon-high -p="x"`,
  `bash -c 'agy --model "Gemini 4 Argon (High)" -p="x"'`,
];

for (const cmd of REFUSED_COMMANDS) {
  Deno.test(`checkAgyModel: refuses ${cmd}`, () => {
    const result = checkAgyModel(cmd);
    assert(
      result !== "OK" && result.startsWith("BLOCK_"),
      `expected a BLOCK_ result, got ${result}`,
    );
  });
}

for (const [cmd, expected] of [...AGY_COMMAND_TABLE, ...AGY_FLAG_CASES, ...LAUNCHER_SHELL_CASES]) {
  Deno.test(`agent command table: ${expected} ${cmd}`, () => {
    assertEquals(checkAgyModel(cmd) === "OK" ? "allow" : "refuse", expected);
  });
}

Deno.test("a refused effort is reported as an effort, not as a model", () => {
  assertEquals(
    checkAgyModel("agy --model gemini-4-neon-high --effort xhigh -p x"),
    "BLOCK_EFFORT:xhigh",
  );
  assertEquals(checkAgyModel("agy --effort"), "BLOCK_EFFORT:(missing value)");
});

Deno.test("checkAgyModel: a command that mentions agy and cannot be parsed fails closed", () => {
  assert(checkAgyModel(`agy --model "gemini-4-hydrogen-high -p=x`).startsWith("BLOCK_PARSE:"));
  assert(checkAgyModel(`bash -c 'agy --model "gemini-4-hydrogen-high'`).startsWith("BLOCK_PARSE:"));
  // Wrappers nested beyond the shared recursion cap.
  let deep = `agy --model gemini-4-hydrogen-high`;
  for (let i = 0; i < 8; i++) deep = `bash -c '${deep.replaceAll("'", "'\\''")}'`;
  assert(checkAgyModel(deep).startsWith("BLOCK_PARSE:"));
});

Deno.test("checkAgyModel: an unparseable command that never mentions agy is not this guard's business", () => {
  assertEquals(checkAgyModel(`echo "it's unterminated`), "OK");
});

// --- web-jam-tools#1878: the model label lookup (tier-order design, "The agy model guard") ---

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function labelCli(...args: string[]) {
  const result = await new Deno.Command("deno", {
    args: ["run", "--no-config", SCRIPT_PATH, "--label", ...args],
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { code: result.code, stdout: decode(result.stdout).trim(), stderr: decode(result.stderr) };
}

Deno.test("the shared table holds the approved models, in the guard's order", () => {
  assertEquals(AGY_MODEL_FAMILIES.map(({ label }) => label), [
    "Helium",
    "Hydrogen",
    "Neon",
    "Carbon",
    "Sonnet",
    "Opus",
  ]);
  assertEquals(
    ALLOWED_AGY_MODELS.map(({ slug }) => agyModelLabel(slug)),
    AGY_MODEL_FAMILIES.map(({ label }) => label),
  );
});

for (const [input, label] of AGY_ACCEPTED_INPUTS) {
  Deno.test(`agyModelLabel names ${label} for ${input}`, () => {
    assertEquals(agyModelLabel(input), label);
  });
}

for (const input of AGY_REJECTED_INPUTS) {
  Deno.test(`agyModelLabel names no model for ${JSON.stringify(input)}`, () => {
    assertEquals(agyModelLabel(input), undefined);
  });
}

Deno.test("agyModelLabel keys exactly the roster aliases' own spellings and nothing else", () => {
  for (
    const alias of [
      "Gemini Neon",
      "Gemini Helium",
      "Gemini Hydrogen",
      "Claude Opus",
      "Neon",
      "neon",
    ]
  ) {
    assertEquals(agyModelLabel(alias), undefined, alias);
  }
});

Deno.test("recognising an effort grants no permission to run it", () => {
  assertEquals(agyModelLabel("gemini-4-neon-xhigh"), "Neon");
  assertEquals(isAllowedAgyModel("gemini-4-neon-xhigh"), false);
  assertEquals(isAllowedAgyModel("Gemini 4 Neon (XHigh)"), false);
  assertEquals(checkAgyModel("agy --model gemini-4-neon-xhigh -p x") === "OK", false);
});

Deno.test("model CLI --label prints the label of an exact slug or display name", async () => {
  for (const input of ["gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)", "claude-opus-5-5-low"]) {
    const result = await labelCli(input);
    assertEquals(result.code, 0, result.stderr);
    assertEquals(result.stdout, agyModelLabel(input));
  }
});

Deno.test("model CLI --label refuses an unknown, missing or extra value", async () => {
  for (const args of [["gemini-4-argon-high"], ["gemini-4-neon-xhigh-extra"], [], ["a", "b"]]) {
    const result = await labelCli(...args);
    assertEquals([result.code, result.stdout], [1, ""], args.join(" "));
    assert(result.stderr.includes("No approved agy model"), result.stderr);
  }
});

Deno.test("every lookup label signs with the roster entry whose PR label it is", async () => {
  const script = new URL("../scripts/create-draft-pr.sh", import.meta.url).pathname;
  for (const [label, entry] of Object.entries(AGY_ROSTER_ENTRY_BY_LABEL)) {
    const result = await new Deno.Command("bash", {
      args: [script, "--author-label", `agy — ${entry}`],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 0, decode(result.stderr));
    assertEquals(decode(result.stdout).trim(), label);
  }
});
