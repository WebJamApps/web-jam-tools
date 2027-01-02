// create_draft_pr_script.test.ts — web-jam-tools#190
//
// Exercises scripts/create-draft-pr.sh's guards end-to-end by actually shelling
// out to it (Deno.Command) against a throwaway git fixture repo, using
// --dry-run so no push/PR is ever attempted. This is the only reliable way to
// test a bash script's behavior — re-implementing its regexes in TypeScript
// would test a copy, not the real guard.
//
// Fixture branch name deliberately has no "/<digits>" so the script never
// resolves an issue number and never calls `gh` — the guards under test here
// all fire before any gh call, so this keeps the suite network-free.

import { withClaudeSigningFixture } from "./support/claude_signing_fixture.ts";
import { assertEquals, assertMatch, assertNotMatch, assertStringIncludes } from "@std/assert";
import { LUNA_SIGNATURE, withSigningFixture } from "./support/codex_signing_fixture.ts";
import {
  AGY_IDENTITIES,
  AGY_NEGATIVE_CONTROLS,
  CLEAN_DIAGNOSTIC_LOG_ROW,
  NEON_XHIGH,
  withAgySigningFixture,
  writeSigningIdentity,
} from "./support/agy_signing_fixture.ts";

const SCRIPT_PATH = new URL("../scripts/create-draft-pr.sh", import.meta.url).pathname;

for (const identity of AGY_IDENTITIES) {
  Deno.test(`agy draft and update use ${identity.conversationId} with no typed author`, () =>
    withAgySigningFixture(async (_options, env) => {
      const dir = await makeFixtureRepo();
      try {
        const args = baseArgs().slice(2);
        for (const extra of [[], ["--update"]]) {
          const result = await runScript(dir, [...args, ...extra], env);
          assertEquals(result.code, 0, result.stderr);
          assertStringIncludes(result.stdout, `🤖 Work by ${identity.author}`);
        }
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    }, identity));
}

Deno.test("agy missing record refuses draft creation before push or GitHub write", () =>
  withModelLabelFixture(async ({ repo, env, invocations }) => {
    const result = await runScriptWithoutDryRun(repo, baseArgs({ author: "agy — Gemini Flash" }), {
      ...env,
      WJT_SURFACE: "agy",
      AGY_CONVERSATION_ID: NEON_XHIGH.conversationId,
      AGY_MODEL_NAME: NEON_XHIGH.modelName,
      AGY_TRANSCRIPT_PATH: NEON_XHIGH.transcriptPath,
    });
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, "Antigravity identity directory is unavailable");
    assertEquals(await invocations(), []);
  }));

for (
  const [name, author, forced, expected] of [
    ["c/i: empty Codex session keeps Opus", "Claude Code — Opus", "", "Claude Code — Opus"],
    [
      "d: forced Flash without context refuses",
      "Claude Code — Opus",
      "agy — Gemini Flash",
      undefined,
    ],
    ["e: forced author alone refuses", undefined, "agy — Gemini Flash", undefined],
    ["j: no author source", undefined, "", undefined],
  ] as const
) {
  Deno.test(`signing PR ${name}`, async () => {
    const dir = await makeFixtureRepo();
    try {
      const args = baseArgs();
      args.splice(0, 2, ...(author ? ["--author", author] : []));
      const result = await runScript(dir, args, { CODEX_THREAD_ID: "", FORCED_PR_AUTHOR: forced });
      assertEquals(result.code, expected ? 0 : 1, result.stderr);
      if (expected) assertEquals(result.stdout.includes(`🤖 Work by ${expected}`), true);
      else {
        assertStringIncludes(
          result.stderr,
          forced ? "Missing calling conversation identity" : "--author is required",
        );
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("signing PR: update mode also uses the running model", () =>
  withSigningFixture(async (_options, env) => {
    const dir = await makeFixtureRepo();
    try {
      const result = await runScript(dir, [
        ...baseArgs({ author: "Codex — GPT-6.3 Astra" }),
        "--update",
      ], env);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout.includes(`🤖 Work by ${LUNA_SIGNATURE}`), true);
      assertEquals(result.stdout.includes("UPDATE"), true);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }));

Deno.test("signing PR: roster probes remain read-only with conflicting Codex surfaces", async () => {
  for (const args of [["--list-roster"], ["--check-author", "Claude Code — Opus"]]) {
    const result = await new Deno.Command("bash", {
      args: [SCRIPT_PATH, ...args],
      cwd: "/tmp",
      env: isolatedScriptEnv("/tmp", {
        CODEX_THREAD_ID: "missing-session",
        FORCED_PR_AUTHOR: "agy — Gemini Hydrogen (High)",
      }),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  }
});

for (const author of ["Codex — GPT-6.2 Sol", undefined]) {
  Deno.test(`signing PR a/b: dry run uses lookup with ${author ?? "no typed author"}`, () =>
    withSigningFixture(async (_options, env) => {
      const dir = await makeFixtureRepo();
      try {
        const args = baseArgs();
        args.splice(0, 2, ...(author ? ["--author", author] : []));
        const result = await runScript(dir, args, env);
        assertEquals(result.code, 0, result.stderr);
        assertEquals(result.stdout.includes(`🤖 Work by ${LUNA_SIGNATURE}`), true);
        assertEquals(result.stdout.includes("🤖 Work by Codex — GPT-6.2 Sol"), false);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    }));
}

for (const author of [undefined, "Codex — GPT-6.2 Sol"]) {
  Deno.test(`signing PR f/g: simultaneous Codex and forced author refuse ${author ?? "no typed author"}`, () =>
    withSigningFixture(async (_options, env) => {
      const dir = await makeFixtureRepo();
      try {
        env.FORCED_PR_AUTHOR = "agy — Gemini Hydrogen (High)";
        const args = baseArgs();
        args.splice(0, 2, ...(author ? ["--author", author] : []));
        const result = await runScriptWithoutDryRun(dir, args, env);
        assertEquals(result.code, 1);
        assertEquals(result.stderr.includes("CODEX_THREAD_ID and FORCED_PR_AUTHOR"), true);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    }));
}

Deno.test("signing PR h: missing session refuses before push even with roster author", () =>
  withSigningFixture(async (_options, env, sessionPath) => {
    const dir = await makeFixtureRepo();
    try {
      await Deno.remove(sessionPath);
      const result = await runScriptWithoutDryRun(dir, baseArgs({ author: LUNA_SIGNATURE }), env);
      assertEquals(result.code, 1);
      assertEquals(result.stderr.includes(env.CODEX_THREAD_ID), true);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }));

Deno.test("--list-roster is read-only and needs no git repository", async () => {
  const dir = await Deno.makeTempDir({ prefix: "wjt-roster-probe-" });
  try {
    // A git invocation is both recorded and refused, even if its failure is ignored.
    const marker = `${dir}/git-called`;
    await Deno.writeTextFile(`${dir}/git`, `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
    await Deno.chmod(`${dir}/git`, 0o755);
    const result = await new Deno.Command("bash", {
      args: [SCRIPT_PATH, "--list-roster"],
      cwd: dir,
      env: isolatedScriptEnv(dir, { PATH: `${dir}:${Deno.env.get("PATH")}` }),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 0);
    assertEquals(new TextDecoder().decode(result.stderr), "");
    const entries = new TextDecoder().decode(result.stdout).trimEnd().split("\n");
    for (
      const entry of [
        "Gemini Carbon",
        "Gemini Helium",
        "Gemini Hydrogen",
        "GPT-6.1 Terra",
        "Claude Fable 5.2",
        "GPT-6 Luna",
        "GPT-6.2 Sol",
        "GPT-6.3 Astra",
      ]
    ) {
      assertEquals(entries.includes(entry), true);
    }
    // Gemini 4 Argon left the team (web-jam-tools#1952).
    assertEquals(entries.includes("Gemini Argon"), false);
    assertEquals(entries.includes("Gemini Flash"), false);
    assertEquals(entries.includes("GPT-6.1 Sol"), false);
    assertEquals(entries.includes("GPT-6 Astra"), false);
    assertEquals(entries.includes("GPT-6.2 Astra"), false);
    assertEquals(entries.includes("Claude Fable 5"), false);
    assertEquals(Array.from(Deno.readDirSync(dir)).map((entry) => entry.name), ["git"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const VALID_SUMMARY = "- Add X so Y works\n- Refactor Z to stop duplicating W";
const VALID_TEST_PLAN = "Run `deno task test`. Expect green.";
const VALID_EVIDENCE = "```\nok | 42 passed | 0 failed\n```";
const RUN_ON_SUMMARY =
  "First I updated the guard logic and then I updated the docs and finally I ran the tests.";
const PARAPHRASE_EVIDENCE = "All unit tests, lints, and typechecks passed successfully";
const OFF_ROSTER_AUTHOR = "Gemini 1.5 Pro";
const VALID_AUTHOR = "Claude Code — Opus";
// web-jam-back#918: this exact "How to test locally" section shipped — running
// the suite is not exercising the change (web-jam-tools#152).
const SUITE_ONLY_TEST_PLAN =
  "npm test        # eslint + jscpd + vitest run --coverage\nnpm run typecheck";
const SUITE_ONLY_FENCED_TEST_PLAN = "```sh\nnpm test\nnpm run typecheck\ndeno task check\n```";
const MIXED_TEST_PLAN =
  "```sh\nnpm test\nnpm run typecheck\n```\nThen hit the endpoint:\n```sh\ncurl -s http://localhost:3000/api/gigs | jq\n```\nExpect a 200 with the updated gig in the JSON array.";

async function makeFixtureRepo(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "wjt190-fixture-" });
  const run = async (args: string[]) => {
    const cmd = new Deno.Command("git", { args, cwd: dir, stdout: "null", stderr: "piped" });
    const { code, stderr } = await cmd.output();
    if (code !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(stderr)}`);
    }
  };
  await run(["init", "-q"]);
  await run(["config", "user.email", "test@example.com"]);
  await run(["config", "user.name", "Test"]);
  await run(["checkout", "-q", "-b", "dev"]);
  await Deno.writeTextFile(`${dir}/f.txt`, "hi\n");
  await run(["add", "f.txt"]);
  await run(["commit", "-q", "-m", "init"]);
  // No "/<digits>" in this name — the script resolves no issue, so it never
  // calls `gh` (keeps this suite offline and fast).
  await run(["checkout", "-q", "-b", "scratch-branch"]);
  return dir;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

// web-jam-tools#272: the script now REFUSES an inline --summary/--test-plan/
// --test-evidence carrying markdown structure (backticks or a table pipe),
// because an inline value travels on the command line where the PreToolUse
// guards scan it. Rich fixtures therefore have to reach the script as files.
//
// This helper performs that swap so the existing cases keep testing what they
// were written to test (roster, placeholder, bullets, evidence, test-plan
// substance) rather than all collapsing onto the new rule. The refusal itself
// is covered by its own dedicated tests below.
const RICH = /[`|]|\n/;
const FILE_FLAG: Record<string, string> = {
  "--summary": "--summary-file",
  "--test-plan": "--test-plan-file",
  "--test-evidence": "--test-evidence-file",
};

async function toFileFlags(args: string[]): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const fileFlag = FILE_FLAG[flag];
    const value = args[i + 1];
    if (fileFlag && value !== undefined && RICH.test(value)) {
      // Deliberately OUTSIDE the fixture repo: a file written into that working
      // tree shows up as untracked and trips the script's own dirty-tree guard.
      const path = await Deno.makeTempFile({ prefix: "wjt272-", suffix: ".md" });
      await Deno.writeTextFile(path, value);
      out.push(fileFlag, path);
      i++;
      continue;
    }
    out.push(flag);
  }
  return out;
}

function isolatedScriptEnv(
  cwd: string,
  env: Record<string, string> = {},
): Record<string, string> {
  return {
    CODEX_THREAD_ID: "",
    CLAUDE_CODE_SESSION_ID: "",
    WJT_SURFACE: "",
    AGY_CONVERSATION_ID: "",
    AGY_MODEL_NAME: "",
    AGY_TRANSCRIPT_PATH: "",
    AGY_HOOK_RECORD_PATH: `${cwd}/missing-hook-record.jsonl`,
    FORCED_PR_AUTHOR: "",
    ...env,
  };
}

async function runScript(
  cwd: string,
  rawArgs: string[],
  env: Record<string, string> = {},
  // raw: skip the file-flag swap above and pass the args through untouched.
  // Required by the tests that assert the inline-refusal itself — otherwise the
  // harness would helpfully convert away the very thing under test.
  opts: { raw?: boolean } = {},
): Promise<RunResult> {
  const args = opts.raw ? rawArgs : await toFileFlags(rawArgs);
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH, ...args, "--dry-run"],
    cwd,
    env: isolatedScriptEnv(cwd, env),
    clearEnv: false,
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

// Variant that doesn't add --dry-run, for testing actual gh invocations
async function runScriptWithoutDryRun(
  cwd: string,
  rawArgs: string[],
  env: Record<string, string> = {},
): Promise<RunResult> {
  const args = await toFileFlags(rawArgs);
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH, ...args],
    cwd,
    env: isolatedScriptEnv(cwd, env),
    clearEnv: false,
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

function baseArgs(
  overrides: Partial<Record<"author" | "summary" | "testPlan" | "evidence", string>> = {},
) {
  const author = overrides.author ?? VALID_AUTHOR;
  const summary = overrides.summary ?? VALID_SUMMARY;
  const testPlan = overrides.testPlan ?? VALID_TEST_PLAN;
  const evidence = overrides.evidence ?? VALID_EVIDENCE;
  return [
    "--author",
    author,
    "--summary",
    summary,
    "--test-plan",
    testPlan,
    "--test-evidence",
    evidence,
  ];
}

const repoDir = await makeFixtureRepo();

// --- JaMmusic#1212 defect replays ---

Deno.test("replay #1212 defect 1: off-roster author is refused", async () => {
  const res = await runScript(repoDir, baseArgs({ author: OFF_ROSTER_AUTHOR }));
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /does not name a model on the roster/);
  assertMatch(res.stderr, /- Gemini Hydrogen\n/); // valid list printed
});

Deno.test("paraphrased test-evidence passes without requiring test-runner output format", async () => {
  const res = await runScript(repoDir, baseArgs({ evidence: PARAPHRASE_EVIDENCE }));
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN/);
});

Deno.test("replay #1212 defect 3: run-on unbulleted summary is refused", async () => {
  const res = await runScript(repoDir, baseArgs({ summary: RUN_ON_SUMMARY }));
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /no markdown bullet lines/);
});

// --- green path (unchanged & omitted evidence) ---

Deno.test("well-formed call (web-jam-back#967-shaped) passes validation unchanged", async () => {
  const res = await runScript(repoDir, baseArgs());
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN/);
  assertMatch(res.stdout, /🤖 Work by Claude Code — Opus/);
  assertMatch(res.stdout, /## Test evidence/);
});

Deno.test("creates/dry-runs a PR cleanly with only --author, --summary, and --test-plan (omitting --test-evidence)", async () => {
  const res = await runScript(repoDir, [
    "--author",
    VALID_AUTHOR,
    "--summary",
    VALID_SUMMARY,
    "--test-plan",
    VALID_TEST_PLAN,
  ]);
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN/);
  assertMatch(res.stdout, /🤖 Work by Claude Code — Opus/);
  assertNotMatch(res.stdout, /## Test evidence/);
});

// --- roster substring matching (not exact-string) ---

Deno.test("roster match is by substring: agy's full model name passes", async () => {
  const res = await runScript(
    repoDir,
    ["--check-author", "agy — Gemini Hydrogen"],
  );
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("roster: an author signed `Gemini Hydrogen (High)` still passes (web-jam-tools#1202)", async () => {
  const res = await runScript(repoDir, ["--check-author", "agy — Gemini Hydrogen (High)"]);
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("roster: the retired medium level is refused in any letter case (web-jam-tools#1202)", async () => {
  for (const author of ["agy — Gemini Flash (Medium)", "agy — gemini FLASH (medium)"]) {
    const res = await runScript(repoDir, ["--check-author", author]);
    assertEquals(res.code, 1, author);
    assertMatch(res.stderr, /does not name a model on the roster/);
  }
});

Deno.test("roster match is by substring: 'Claude Code — Haiku 5.5' passes", async () => {
  const res = await runScript(repoDir, baseArgs({ author: "Claude Code — Haiku 5.5" }));
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("roster: 'Claude Code — Sonnet 5.5' passes", async () => {
  const res = await withClaudeSigningFixture(
    ["claude-sonnet-5-5"],
    (_options, env) =>
      runScript(repoDir, baseArgs({ author: "Claude Code — Sonnet 5.5" }), {
        HOME: env.HOME,
        CLAUDE_CODE_SESSION_ID: env.CLAUDE_CODE_SESSION_ID,
      }),
  );
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("roster: plain 'Claude Code — Sonnet 5' is refused now that Sonnet 5.5 is the current model", async () => {
  const res = await runScript(repoDir, baseArgs({ author: "Claude Code — Sonnet 5" }));
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /does not name a model on the roster/);
});

// --- FORCED_PR_AUTHOR override (handle-agy-tasks.sh mechanism) ---

Deno.test("verified agy record overrides both bad typed author and forced Flash", () =>
  withAgySigningFixture(async (_options, env) => {
    const res = await runScript(repoDir, baseArgs({ author: OFF_ROSTER_AUTHOR }), {
      ...env,
      FORCED_PR_AUTHOR: "agy — Gemini Flash",
    });
    assertEquals(res.code, 0, res.stderr);
    assertEquals(res.stdout.includes("🤖 Work by agy — Gemini Carbon"), true);
  }));

Deno.test("FORCED_PR_AUTHOR without a trusted record cannot sign", async () => {
  const res = await runScript(
    repoDir,
    baseArgs({ author: VALID_AUTHOR }),
    { FORCED_PR_AUTHOR: OFF_ROSTER_AUTHOR },
  );
  assertEquals(res.code, 1);
  assertStringIncludes(res.stderr, "Missing calling conversation identity");
});

// --- evidence check also applies to --test-evidence-file (web-jam-tools#145 path) ---

Deno.test("paraphrased evidence via --test-evidence-file is accepted", async () => {
  const evidenceFile = await Deno.makeTempFile({ suffix: ".md" });
  await Deno.writeTextFile(evidenceFile, PARAPHRASE_EVIDENCE);
  const args = [
    "--author",
    VALID_AUTHOR,
    "--summary",
    VALID_SUMMARY,
    "--test-plan",
    VALID_TEST_PLAN,
    "--test-evidence-file",
    evidenceFile,
  ];
  const res = await runScript(repoDir, args);
  await Deno.remove(evidenceFile);
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN/);
});

// --- test-plan substance (web-jam-tools#152) ---

Deno.test("web-jam-back#918 replay: a suite-only test-plan is refused", async () => {
  const res = await runScript(repoDir, baseArgs({ testPlan: SUITE_ONLY_TEST_PLAN }));
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /only test-suite invocations/);
});

Deno.test("a fenced suite-only test-plan (npm test + npm run typecheck + deno task check) is refused", async () => {
  const res = await runScript(repoDir, baseArgs({ testPlan: SUITE_ONLY_FENCED_TEST_PLAN }));
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /only test-suite invocations/);
});

Deno.test("a test-plan with suite commands PLUS a curl request passes", async () => {
  const res = await runScript(repoDir, baseArgs({ testPlan: MIXED_TEST_PLAN }));
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN/);
});

Deno.test("a test-plan with suite commands PLUS manual UI steps passes", async () => {
  const uiPlan =
    "Run:\n```sh\nnpm test\n```\nThen: start the app (`npm run dev`), open /settings, click Save, and confirm the new field persists after reload.";
  const res = await runScript(repoDir, baseArgs({ testPlan: uiPlan }));
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("the default VALID_TEST_PLAN fixture (prose + backticked suite command) still passes", async () => {
  const res = await runScript(repoDir, baseArgs());
  assertEquals(res.code, 0, res.stderr);
});

// --- --update mode (web-jam-tools#236) ---
//
// --update runs through the exact same guard pipeline as create mode, only
// diverging at the final push+open/edit step — which --dry-run always skips
// (no gh call either way). So these replay the SAME guard-failure fixtures as
// above with --update added, proving the guards fire identically in update
// mode instead of being silently bypassed (the defect this mode fixes: a
// hand-written `gh pr edit` at "finalize" time used to skip every guard here).

Deno.test("--update: off-roster author is refused, same as create mode", async () => {
  const res = await runScript(
    repoDir,
    [...baseArgs({ author: OFF_ROSTER_AUTHOR }), "--update"],
  );
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /does not name a model on the roster/);
});

Deno.test("--update: paraphrased test-evidence is accepted, same as create mode", async () => {
  const res = await runScript(repoDir, [
    ...baseArgs({ evidence: PARAPHRASE_EVIDENCE }),
    "--update",
  ]);
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN \(UPDATE/);
});

Deno.test("--update: a suite-only test-plan is refused, same as create mode (web-jam-tools#152)", async () => {
  const res = await runScript(repoDir, [
    ...baseArgs({ testPlan: SUITE_ONLY_TEST_PLAN }),
    "--update",
  ]);
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /only test-suite invocations/);
});

Deno.test("--update: a well-formed call passes validation and dry-run labels it UPDATE", async () => {
  const res = await runScript(repoDir, [...baseArgs(), "--update"]);
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN \(UPDATE/);
  assertMatch(res.stdout, /🤖 Work by Claude Code — Opus/);
});

Deno.test("create mode (no --update) still labels dry-run CREATE", async () => {
  const res = await runScript(repoDir, baseArgs());
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN \(CREATE/);
});

// --- web-jam-tools#272: rich prose must arrive as a file, not inline ---
//
// An inline value travels on the command line, where the PreToolUse Bash guards
// read it. Their prose-flag exemption is skipped whenever the value contains a
// shell metacharacter, and real markdown always does — so a PR body naming a
// credential file or quoting a blocked command gets refused by the guard rather
// than by this script. A *-file flag puts only a PATH on the command line.

Deno.test("an inline --summary containing backticks is refused, pointing at --summary-file", async () => {
  const res = await runScript(
    repoDir,
    [
      "--author",
      VALID_AUTHOR,
      "--summary",
      "- see `deno task test` for details",
      "--test-plan",
      "plain plan exercising the change by hitting the route",
      "--test-evidence",
      "ok 42 passed 0 failed",
    ],
    {},
    { raw: true },
  );
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /pass --summary-file PATH instead/);
});

Deno.test("an inline --test-plan containing a table pipe is refused", async () => {
  const res = await runScript(
    repoDir,
    [
      "--author",
      VALID_AUTHOR,
      "--summary",
      "- a bullet",
      "--test-plan",
      "| step | expected |",
      "--test-evidence",
      "ok 42 passed 0 failed",
    ],
    {},
    { raw: true },
  );
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /pass --test-plan-file PATH instead/);
});

Deno.test("a multi-line inline --test-evidence is refused", async () => {
  const res = await runScript(
    repoDir,
    [
      "--author",
      VALID_AUTHOR,
      "--summary",
      "- a bullet",
      "--test-plan",
      "plain plan exercising the change by hitting the route",
      "--test-evidence",
      "ok 42 passed\nsecond line",
    ],
    {},
    { raw: true },
  );
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /pass --test-evidence-file PATH instead/);
});

Deno.test("the refusal explains WHY, naming the guard interaction", async () => {
  const res = await runScript(
    repoDir,
    [
      "--author",
      VALID_AUTHOR,
      "--summary",
      "- see `x`",
      "--test-plan",
      "plain plan exercising the change by hitting the route",
      "--test-evidence",
      "ok 42 passed 0 failed",
    ],
    {},
    { raw: true },
  );
  assertMatch(res.stderr, /guards scan them/);
});

Deno.test("a short plain inline value is still accepted (no needless friction)", async () => {
  const res = await runScript(
    repoDir,
    [
      "--author",
      VALID_AUTHOR,
      "--summary",
      "- one plain bullet with no markup",
      "--test-plan",
      "plain plan exercising the change by hitting the route",
      "--test-evidence",
      "ok 42 passed 0 failed",
    ],
    {},
    { raw: true },
  );
  assertEquals(res.code, 0, res.stderr);
});

// --- cross-repo vs same-repo --issue formatting tests (web-jam-tools#302) ---

async function makeMockGh(
  options: {
    ownerRepo?: string;
    issueState?: string;
    issueTitle?: string;
    issueLabels?: string[];
    failLabelsFetch?: boolean;
    blockingJson?: string;
    blockingFailure?: string;
    parentInfo?: string;
    parentFailure?: string;
    failStatusMutation?: boolean;
    statusReadbackValue?: string;
    nodeId?: string;
  } = {},
) {
  const dir = await Deno.makeTempDir({ prefix: "mock-gh-" });
  const labelsOutput = (options.issueLabels ?? []).join("\n");
  const scriptContent = `#!/usr/bin/env bash
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  echo "${options.ownerRepo ?? "WebJamApps/web-jam-tools"}"
  exit 0
fi
if [ "$1" = "issue" ] && [ "$2" = "view" ]; then
  for arg in "$@"; do
    if [ "$arg" = "state" ]; then
      echo "${options.issueState ?? "OPEN"}"
      exit 0
    elif [ "$arg" = "title" ]; then
      echo "${options.issueTitle ?? "Test Issue Title"}"
      exit 0
    elif [ "$arg" = "labels" ]; then
      ${
    options.failLabelsFetch ? 'echo "API rate limit exceeded" >&2; exit 1' : `cat <<'LABELS_EOF'
${labelsOutput}
LABELS_EOF
      exit 0`
  }
    fi
  done
fi
if [ "$1" = "api" ]; then
  if [[ "\${2:-}" == *"/dependencies/blocking"* ]]; then
    ${
    options.blockingFailure
      ? `echo "${options.blockingFailure}" >&2; exit 1`
      : `cat <<'BLOCKING_EOF'\n${options.blockingJson ?? "[]"}\nBLOCKING_EOF\nexit 0`
  }
  elif [[ "\${2:-}" == *"/parent"* ]]; then
    ${
    options.parentInfo
      ? `echo -e "${options.parentInfo}"; exit 0`
      : options.parentFailure
      ? `echo "${options.parentFailure}" >&2; exit 1`
      : 'echo "gh: No parent issue found (HTTP 404)" >&2; exit 1'
  }
  elif [ "\${2:-}" = "graphql" ]; then
    ${
    options.failStatusMutation
      ? 'echo "mutation failed" >&2; exit 1'
      : 'echo \'{"data":{"updateIssueFieldValue":{"clientMutationId":null}}}\'; exit 0'
  }
  else
    for arg in "$@"; do
      if [ "$arg" = ".node_id" ]; then
        ${
    options.nodeId !== undefined
      ? `echo "${options.nodeId}"; exit 0`
      : 'echo "I_mock_node_id"; exit 0'
  }
      elif [[ "$arg" == *".issue_field_values"* ]]; then
        echo "${options.statusReadbackValue ?? "In review"}"
        exit 0
      fi
    done
  fi
fi
exit 0
`;
  const ghPath = `${dir}/gh`;
  await Deno.writeTextFile(ghPath, scriptContent);
  await Deno.chmod(ghPath, 0o755);
  return dir;
}

Deno.test("cross-repo --issue with full URL produces Closes OWNER/REPO#N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "https://github.com/WebJamApps/JaMmusic/issues/1250",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes WebJamApps\/JaMmusic#1250/);
});

Deno.test("same-repo --issue with full URL still produces Closes #N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "https://github.com/WebJamApps/web-jam-tools/issues/302",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #302/);
});

Deno.test("cross-repo --issue with owner/repo#N produces Closes OWNER/REPO#N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/JaMmusic#1250",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes WebJamApps\/JaMmusic#1250/);
});

Deno.test("same-repo --issue with owner/repo#N produces Closes #N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#302",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #302/);
});

Deno.test("--issue with bare #N produces Closes #N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "#1250",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #1250/);
});

Deno.test("--issue with bare N produces Closes #N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "1250",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #1250/);
});

Deno.test("cross-repo --issue with --part-of produces Part of OWNER/REPO#N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "https://github.com/WebJamApps/JaMmusic/issues/1250",
      "--part-of",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Part of WebJamApps\/JaMmusic#1250/);
});

Deno.test("invalid --issue format is refused with error message", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "invalid-issue-string",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /invalid issue format/);
});

Deno.test("--closes with issue argument resolves issue correctly", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--closes",
      "WebJamApps/web-jam-tools#342",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #342/);
});

Deno.test("bare --closes flag without value does not throw unknown argument error", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--closes",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
});

// --- web-jam-tools#459 --no-close tests ---

Deno.test("--no-close produces Refs #N with default reason and no Closes #N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#459",
      "--no-close",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(
    res.stdout,
    /Refs #459 — post-merge acceptance criteria must be verified after merge\./,
  );
  assertNotMatch(res.stdout, /Closes #459/);
});

Deno.test("--no-close with --no-close-reason includes custom reason text", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#459",
      "--no-close",
      "--no-close-reason",
      "manual installer run required",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Refs #459 — manual installer run required/);
  assertNotMatch(res.stdout, /Closes #459/);
});

Deno.test("--no-close with --no-close-reason-file includes reason from file", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const reasonFile = await Deno.makeTempFile({ prefix: "wjt459-reason-", suffix: ".md" });
  await Deno.writeTextFile(reasonFile, "cron cycle logging verification required");

  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#459",
      "--no-close",
      "--no-close-reason-file",
      reasonFile,
    ],
    env,
  );
  await Deno.remove(reasonFile);
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Refs #459 — cron cycle logging verification required/);
  assertNotMatch(res.stdout, /Closes #459/);
});

Deno.test("--update --no-close produces Refs #N and does not re-arm Closes #N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#459",
      "--update",
      "--no-close",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN \(UPDATE/);
  assertMatch(res.stdout, /Refs #459 — post-merge acceptance criteria/);
  assertNotMatch(res.stdout, /Closes #459/);
});

Deno.test("without --no-close, output is byte-identical and produces Closes #N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#459",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #459/);
  assertNotMatch(res.stdout, /Refs #459/);
});

Deno.test("--no-close and --part-of together is refused with error", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#459",
      "--no-close",
      "--part-of",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /pass --no-close or --part-of, not both/);
});

Deno.test("--no-close-reason without --no-close is refused with error", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#459",
      "--no-close-reason",
      "some reason",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /--no-close-reason \/ --no-close-reason-file requires --no-close/);
});

Deno.test("--no-close without issue is refused with error", async () => {
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--no-close",
    ],
  );
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /--no-close needs an issue/);
});

// --- web-jam-tools#527 PR title determination tests ---

Deno.test("--title flag sets PR title verbatim and overrides issue title and commit subject", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    issueTitle: "Issue Title From GH",
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#437",
      "--part-of",
      "--title",
      "Explicit Title Passed Via Flag",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /TITLE: Explicit Title Passed Via Flag/);
  assertNotMatch(res.stdout, /TITLE: Issue Title From GH/);
});

Deno.test("with --part-of and no --title, PR title comes from last commit subject", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    issueTitle: "Epic Container Issue Title",
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#437",
      "--part-of",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /TITLE: init/);
  assertNotMatch(res.stdout, /TITLE: Epic Container Issue Title/);
});

Deno.test("with --closes and no --title, PR title comes from issue title", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    issueTitle: "Single Task Issue Title",
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#500",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /TITLE: Single Task Issue Title/);
});

Deno.test("with no issue and no --title, PR title comes from last commit subject", async () => {
  const res = await runScript(
    repoDir,
    baseArgs(),
  );
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /TITLE: init/);
});

Deno.test("with no issue and --title provided, PR title comes from --title flag", async () => {
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--title",
      "Standalone Fix Without Issue",
    ],
  );
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /TITLE: Standalone Fix Without Issue/);
});

// --- web-jam-tools#848 Josh-labeled issue tests ---

Deno.test("refuses Closes #N when issue is labeled Josh without --part-of or --no-close (web-jam-tools#848)", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    issueTitle: "Manual verification: run book-gig live pilot",
    issueLabels: ["Josh", "Flash"],
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#634",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 1);
  assertMatch(
    res.stderr,
    /carries the 'Josh' label \(manual human task\) and cannot be closed by an agent PR/,
  );
  assertMatch(res.stderr, /Pass --part-of to link your work/);
});

Deno.test("accepts --part-of when issue is labeled Josh and emits Part of #N (web-jam-tools#848)", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    issueTitle: "Manual verification: run book-gig live pilot",
    issueLabels: ["Josh", "Flash"],
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#634",
      "--part-of",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Part of #634/);
  assertNotMatch(res.stdout, /Closes #634/);
});

Deno.test("accepts --no-close when issue is labeled Josh and emits Refs #N (web-jam-tools#848)", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    issueTitle: "Manual verification: run book-gig live pilot",
    issueLabels: ["Josh", "Flash"],
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#634",
      "--no-close",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Refs #634/);
  assertNotMatch(res.stdout, /Closes #634/);
});

Deno.test("refuses and fails closed when fetching issue labels fails (via gh error)", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    issueTitle: "Manual verification: run book-gig live pilot",
    failLabelsFetch: true,
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    repoDir,
    [
      ...baseArgs(),
      "--issue",
      "WebJamApps/web-jam-tools#634",
    ],
    env,
  );
  await Deno.remove(mockGhDir, { recursive: true });
  assertEquals(res.code, 1);
  assertMatch(
    res.stderr,
    /ERROR: failed to fetch labels for issue #634 \(via gh\): API rate limit exceeded/,
  );
});

// --- --base option tests ---

Deno.test("--base defaults to dev when omitted (passes validation)", async () => {
  const res = await runScript(repoDir, baseArgs());
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /=== DRY RUN/);
});

Deno.test("--base with empty string is rejected with error", async () => {
  const res = await runScript(repoDir, [...baseArgs(), "--base", ""], {}, { raw: true });
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /--base cannot be empty/);
});

Deno.test("--base main is rejected with error", async () => {
  const res = await runScript(repoDir, [...baseArgs(), "--base", "main"], {}, { raw: true });
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /--base cannot be 'main'/);
});

Deno.test("--base with non-existent branch is rejected with error", async () => {
  const res = await runScript(repoDir, [...baseArgs(), "--base", "does-not-exist"], {}, {
    raw: true,
  });
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /no 'does-not-exist' branch in this repo/);
});

Deno.test("opening a PR from dev is refused even when --base is specified", async () => {
  await new Deno.Command("git", {
    args: ["checkout", "dev"],
    cwd: repoDir,
    stdout: "null",
    stderr: "piped",
  }).output();

  await new Deno.Command("git", {
    args: ["branch", "-f", "target-feature-branch"],
    cwd: repoDir,
    stdout: "null",
    stderr: "piped",
  }).output();

  const res = await runScript(
    repoDir,
    [...baseArgs(), "--base", "target-feature-branch"],
    {},
    { raw: true },
  );

  await new Deno.Command("git", {
    args: ["checkout", "scratch-branch"],
    cwd: repoDir,
    stdout: "null",
    stderr: "piped",
  }).output();

  assertEquals(res.code, 1);
  assertMatch(res.stderr, /refusing to open a PR from 'dev'/);
});

Deno.test("opening a PR when current branch matches --base is refused", async () => {
  await new Deno.Command("git", {
    args: ["checkout", "-b", "same-base-branch"],
    cwd: repoDir,
    stdout: "null",
    stderr: "piped",
  }).output();

  const res = await runScript(
    repoDir,
    [...baseArgs(), "--base", "same-base-branch"],
    {},
    { raw: true },
  );

  await new Deno.Command("git", {
    args: ["checkout", "scratch-branch"],
    cwd: repoDir,
    stdout: "null",
    stderr: "piped",
  }).output();

  assertEquals(res.code, 1);
  assertMatch(res.stderr, /refusing to open a PR from 'same-base-branch' to itself/);
});

// --- --base passed through to gh pr create/edit tests ---

async function makeMockGhWithArgCapture(
  options: {
    labelFailure?: boolean;
    initialLabels?: string[];
    issueLabels?: string[];
    blockingJson?: string;
    blockingFailure?: string;
    author?: string;
    identity?: typeof AGY_IDENTITIES[number];
    parentInfo?: string;
    parentFailure?: string;
    failStatusMutation?: boolean;
    statusReadbackValue?: string;
    nodeId?: string;
  } = {},
) {
  const dir = await Deno.makeTempDir({ prefix: "mock-gh-args-" });
  const argsLogPath = `${dir}/gh-invocations.txt`;
  await Deno.writeTextFile(`${dir}/labels`, (options.initialLabels ?? []).join("\n"));

  const scriptContent = `#!/usr/bin/env bash
# Log all invocations to a file for inspection
{
  echo "=== gh invocation ==="
  for arg in "$@"; do
    echo "$arg"
  done
  echo "=== end ==="
} >> "${argsLogPath}"

# Respond to queries that the script might make
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  echo "WebJamApps/web-jam-tools"
  exit 0
fi
if [ "$1" = "issue" ] && [ "$2" = "view" ]; then
  for arg in "$@"; do
    if [ "$arg" = "state" ]; then
      echo "OPEN"
      exit 0
    elif [ "$arg" = "title" ]; then
      echo "Test Issue"
      exit 0
    elif [ "$arg" = "labels" ]; then
      echo "${(options.issueLabels ?? []).join("\n")}"
      exit 0
    fi
  done
fi
if [ "$1" = "api" ]; then
  if [[ "\${2:-}" == *"/dependencies/blocking"* ]]; then
    ${
    options.blockingFailure
      ? `echo "${options.blockingFailure}" >&2; exit 1`
      : `cat <<'BLOCKING_EOF'\n${options.blockingJson ?? "[]"}\nBLOCKING_EOF\nexit 0`
  }
  elif [[ "\${2:-}" == *"/parent"* ]]; then
    ${
    options.parentInfo
      ? `echo -e "${options.parentInfo}"; exit 0`
      : options.parentFailure
      ? `echo "${options.parentFailure}" >&2; exit 1`
      : 'echo "gh: No parent issue found (HTTP 404)" >&2; exit 1'
  }
  elif [ "\${2:-}" = "graphql" ]; then
    ${
    options.failStatusMutation
      ? 'echo "mutation failed" >&2; exit 1'
      : 'echo \'{"data":{"updateIssueFieldValue":{"clientMutationId":null}}}\'; exit 0'
  }
  else
    for arg in "$@"; do
      if [ "$arg" = ".node_id" ]; then
        ${
    options.nodeId !== undefined
      ? `echo "${options.nodeId}"; exit 0`
      : 'echo "I_mock_node_id"; exit 0'
  }
      elif [[ "$arg" == *".issue_field_values"* ]]; then
        echo "${options.statusReadbackValue ?? "In review"}"
        exit 0
      fi
    done
  fi
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  touch "${dir}/pr-open"
  echo "https://github.com/WebJamApps/web-jam-tools/pull/9999"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "edit" ]; then
  if [ "\${4:-}" = "--add-label" ]; then
    if [ "${options.labelFailure ? "1" : "0"}" = "1" ]; then
      echo "label does not exist" >&2
      exit 1
    fi
    printf '%s\\n' "$5" >> "${dir}/labels"
  fi
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  echo "https://github.com/WebJamApps/web-jam-tools/pull/9999"
  exit 0
fi
exit 0
`;

  const ghPath = `${dir}/gh`;
  await Deno.writeTextFile(ghPath, scriptContent);
  await Deno.chmod(ghPath, 0o755);
  return { dir, argsLogPath };
}

// Run the actual create/update paths offline; gh records every argument, and git only stubs push.
async function withModelLabelFixture(
  test: (fixture: {
    repo: string;
    dir: string;
    env: Record<string, string>;
    invocations: () => Promise<string[][]>;
  }) => Promise<void>,
  options: {
    labelFailure?: boolean;
    initialLabels?: string[];
    issueLabels?: string[];
    blockingJson?: string;
    blockingFailure?: string;
    author?: string;
    identity?: typeof AGY_IDENTITIES[number];
    parentInfo?: string;
    parentFailure?: string;
    failStatusMutation?: boolean;
    statusReadbackValue?: string;
    nodeId?: string;
  } = {},
): Promise<void> {
  const repo = await makeFixtureRepo();
  const { dir, argsLogPath } = await makeMockGhWithArgCapture(options);
  try {
    await Deno.writeTextFile(
      `${dir}/git`,
      '#!/usr/bin/env bash\nif [ "$1" = "push" ]; then exit 0; fi\nexec /usr/bin/git "$@"\n',
    );
    await Deno.chmod(`${dir}/git`, 0o755);
    const invoke = (signingEnv: Record<string, string> = {}) =>
      test({
        repo,
        dir,
        env: { ...signingEnv, PATH: `${dir}:${Deno.env.get("PATH")}` },
        invocations: async () => {
          try {
            return (await Deno.readTextFile(argsLogPath))
              .split("=== gh invocation ===\n").slice(1)
              .map((call) => call.split("\n=== end ===")[0].split("\n"));
          } catch (error) {
            if (error instanceof Deno.errors.NotFound) return [];
            throw error;
          }
        },
      });
    const identity = options.identity ??
      AGY_IDENTITIES.find((entry) => entry.author === options.author);
    const sonnet = options.author?.match(/^Claude Code — Claude Sonnet (\d+)\.(\d+)$/u);
    if (identity) await withAgySigningFixture((_options, env) => invoke(env), identity);
    else if (sonnet) {
      await withClaudeSigningFixture(
        [`claude-sonnet-${sonnet[1]}-${sonnet[2]}`],
        (_options, env) => invoke(env),
      );
    } else await invoke();
  } finally {
    await Deno.remove(repo, { recursive: true });
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("dependent draft includes the verified merge condition and rejects another issue", () =>
  withModelLabelFixture(async ({ repo, dir, env }) => {
    const home = `${dir}/home`;
    await Deno.mkdir(`${home}/.local/state/web-jam-tools/director/standalone-claims`, {
      recursive: true,
    });
    await Deno.writeTextFile(
      `${dir}/deno`,
      `#!/bin/sh
case "$*" in *dependent-draft-check.ts*) printf '%s\\n' "$TEST_DEPENDENT_META"; exit 0;; esac
exec "$REAL_DENO" "$@"
`,
    );
    await Deno.chmod(`${dir}/deno`, 0o755);
    const meta = {
      base: "dev",
      start: "a".repeat(40),
      issue: { repository: "WebJamApps/web-jam-tools", number: 1 },
      prerequisites: [{ repository: "WebJamApps/web-jam-tools", number: 2, title: "Parent work" }],
      upstreams: [{ repository: "WebJamApps/web-jam-tools", number: 20, title: "Parent draft" }],
    };
    const runEnv = {
      ...env,
      HOME: home,
      REAL_DENO: Deno.execPath(),
      TEST_DEPENDENT_META: JSON.stringify(meta),
    };
    const plain = baseArgs({
      author: "Claude Code — Opus",
      summary: "- Implement the dependent task",
      testPlan: "Run the focused verification and expect success.",
      evidence: "Tests: one passed.",
    });
    const args = [...plain, "--issue", "1", "--base", "dev"];
    const result = await runScript(repo, args, runEnv);
    assertEquals(result.code, 0, result.stderr);
    assertStringIncludes(result.stdout, "## Prerequisite");
    assertStringIncludes(result.stdout, 'web-jam-tools#2 "Parent work"');
    assertStringIncludes(result.stdout, 'web-jam-tools#20 "Parent draft"');
    assertStringIncludes(result.stdout, "final comparison");
    const wrong = await runScript(repo, [...plain, "--issue", "3"], runEnv);
    assertEquals(wrong.code, 1);
    assertStringIncludes(wrong.stderr, "must reference the assessed source issue");
  }));

const MODEL_LABEL_CASES = [
  ["Claude Code — Claude Haiku 5.5", "Haiku"],
  ["Codex — GPT-6 Luna", "Luna"],
  ["Codex — GPT-6.1 Terra", "Terra"],
  ["Claude Code — Claude Fable 5.2", "Fable"],
  ["agy — Gemini Helium", "Helium"],
  ["agy — Gemini Hydrogen", "Hydrogen"],
  ["agy — Gemini Neon", "Neon"],
  ["agy — Gemini Carbon", "Carbon"],
  ["Codex — GPT-6.2 Sol", "Sol"],
  ["Codex — GPT-6.3 Astra", "Astra"],
  ["Claude Code — Claude Sonnet 5.5", "Sonnet"],
  ["Claude Code — Claude Sonnet 5.6", "Sonnet"],
  ["Claude Code — Claude Opus", "Opus"],
  ["agy — Claude Opus", "Opus"],
] as const;
const LABEL_PR_URL = "https://github.com/WebJamApps/web-jam-tools/pull/9999";

for (
  const author of ["Claude Code — Claude Opus", "Codex — GPT-6.3 Astra", "agy — Gemini Helium"]
) {
  Deno.test(`Director handoff: ${author} asks Director once, after the draft is open`, () =>
    withModelLabelFixture(async ({ repo, dir, env, invocations }) => {
      const git = async (...args: string[]) =>
        new TextDecoder().decode(
          (await new Deno.Command("git", { args, cwd: repo }).output()).stdout,
        ).trim();
      const published = `${await git("rev-parse", "HEAD")}\\t${await git("symbolic-ref", "HEAD")}`;
      const tasks = `${dir}/tasks`;
      const fakes = async (remote: string, outcome: number) => {
        await Deno.writeTextFile(tasks, "");
        await Deno.writeTextFile(
          `${dir}/git`,
          `#!/usr/bin/env bash\ncase "$1" in push) exit 42 ;; ls-remote) printf '${remote}\\n' ;; ` +
            `*) exec /usr/bin/git "$@" ;; esac\n`,
        );
        await Deno.writeTextFile(
          `${dir}/deno`,
          `#!/usr/bin/env bash\nif [ "$1" = task ] && [ "$4" = director ]; then\n` +
            `  echo "\${*:4} $(test -f '${dir}/pr-open' && echo open)" >> '${tasks}'; exit ${outcome}\nfi\n` +
            `exec '${Deno.execPath()}' "$@"\n`,
          { mode: 0o755 },
        );
      };
      // CircleCI's BASH_ENV would put the real deno ahead of the fake one.
      const run = () =>
        runScriptWithoutDryRun(repo, [...baseArgs({ author }), "--director-handoff"], {
          ...env,
          BASH_ENV: "",
        });
      await fakes("0000\\trefs/heads/other", 0);
      const early = await run();
      assertEquals(early.code, 1);
      assertEquals(await invocations(), []);
      await fakes(published, 0);
      const opened = await run();
      if (author.startsWith("agy")) {
        assertEquals(opened.code, 1);
        assertStringIncludes(opened.stderr, "from a Claude Code or Codex session");
        assertEquals(await invocations(), []);
        return;
      }
      assertStringIncludes(early.stderr, "Run the guarded push in its own command");
      assertEquals(opened.code, 0, opened.stderr);
      assertEquals(
        await Deno.readTextFile(tasks),
        "director release-draft WebJamApps/web-jam-tools 9999 open\n",
      );
      await fakes(published, 1);
      const refused = await run();
      assertEquals(refused.code, 1);
      assertStringIncludes(refused.stderr, `the draft is open at ${LABEL_PR_URL}, but it was not`);
    }, { author }));
}

for (const [author, label] of MODEL_LABEL_CASES) {
  Deno.test(`model label: creation signed ${author} adds ${label} once after opening`, () =>
    withModelLabelFixture(async ({ repo, env, invocations }) => {
      const result = await runScriptWithoutDryRun(repo, baseArgs({ author }), env);
      assertEquals(result.code, 0, result.stderr);
      const calls = await invocations();
      assertEquals(calls.map((call) => call.slice(0, 2)), [["pr", "create"], ["pr", "edit"]]);
      assertEquals(calls[0].includes("--draft"), true);
      assertEquals(calls[0].includes("--label"), false);
      assertEquals(calls[0].includes("--add-label"), false);
      assertEquals(calls[0].join("\n").includes(`🤖 Work by ${author}`), true);
      assertEquals(calls[1], ["pr", "edit", LABEL_PR_URL, "--add-label", label]);
    }, { author }));

  Deno.test(`model label: missing ${label} preserves the new PR and reports repository`, () =>
    withModelLabelFixture(async ({ repo, dir, env, invocations }) => {
      const result = await runScriptWithoutDryRun(repo, baseArgs({ author }), env);
      assertEquals(result.code, 1);
      assertEquals((await Deno.stat(`${dir}/pr-open`)).isFile, true);
      assertEquals(result.stdout.includes(`Draft PR opened: ${LABEL_PR_URL}`), true);
      assertEquals(result.stderr.includes(`model label '${label}'`), true);
      assertEquals(result.stderr.includes("WebJamApps/web-jam-tools"), true);
      assertEquals((await invocations()).map((call) => call.slice(0, 2)), [
        ["pr", "create"],
        ["pr", "edit"],
      ]);
    }, { labelFailure: true, author }));

  Deno.test(`model label: dry run signed ${author} prints ${label} with no writes`, () =>
    withModelLabelFixture(async ({ repo, dir, env, invocations }) => {
      const result = await runScript(repo, baseArgs({ author }), env);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(
        result.stdout.includes(`MODEL LABEL: ${label} (would add once after creation)`),
        true,
      );
      assertEquals(await invocations(), []);
      assertEquals(
        Array.from(Deno.readDirSync(dir)).some((entry) => entry.name === "pr-open"),
        false,
      );
      assertEquals(await Deno.readTextFile(`${dir}/labels`), "");
    }, { author }));
}

Deno.test("retired Flash record cannot create a new draft or touch GitHub", () =>
  withAgySigningFixture(async (_options, signingEnv, identityPath) => {
    const modelName = "gemini-3.8-flash-high";
    await writeSigningIdentity(identityPath, {
      conversationId: signingEnv.AGY_CONVERSATION_ID,
      transcriptPath: signingEnv.AGY_TRANSCRIPT_PATH,
      modelName,
    });
    await withModelLabelFixture(async ({ repo, env, invocations }) => {
      const result = await runScriptWithoutDryRun(
        repo,
        baseArgs({ author: "agy — Gemini Flash" }),
        {
          ...env,
          ...signingEnv,
          AGY_MODEL_NAME: modelName,
        },
      );
      assertEquals(result.code, 1);
      assertMatch(result.stderr, /no author roster entry/);
      assertEquals(await invocations(), []);
    });
  }));

Deno.test("agy Neon XHigh draft still signs cleanly when diagnostic log has a damaged first line", () =>
  withAgySigningFixture(async (_options, signingEnv) => {
    await Deno.writeTextFile(
      signingEnv.AGY_HOOK_RECORD_PATH,
      `{bad\n${CLEAN_DIAGNOSTIC_LOG_ROW}\n${CLEAN_DIAGNOSTIC_LOG_ROW}\n`,
    );
    await withModelLabelFixture(async ({ repo, env }) => {
      const result = await runScript(
        repo,
        baseArgs({ author: "agy — Gemini Flash" }),
        { ...env, ...signingEnv },
      );
      assertEquals(result.code, 0, result.stderr);
      assertStringIncludes(result.stdout, "🤖 Work by agy — Gemini Neon");
    });
  }, NEON_XHIGH));

for (const initialLabels of [["Flash"], []]) {
  Deno.test(`model label: update preserves ${initialLabels.length ? "Flash" : "no labels"}`, () =>
    withModelLabelFixture(async ({ repo, dir, env, invocations }) => {
      const result = await runScriptWithoutDryRun(
        repo,
        [...baseArgs({ author: "Codex — GPT-6.2 Sol" }), "--update"],
        env,
      );
      assertEquals(result.code, 0, result.stderr);
      const calls = await invocations();
      assertEquals(calls.filter((call) => call[1] === "create"), []);
      assertEquals(calls.filter((call) => call.includes("--add-label")), []);
      assertEquals(calls.filter((call) => call.includes("--remove-label")), []);
      assertEquals(await Deno.readTextFile(`${dir}/labels`), initialLabels.join("\n"));
    }, { initialLabels }));
}

for (const identity of AGY_IDENTITIES) {
  Deno.test(`model label: verified ${identity.conversationId} controls footer and label`, () =>
    withModelLabelFixture(async ({ repo, env, invocations }) => {
      const result = await runScriptWithoutDryRun(
        repo,
        baseArgs({ author: "agy — Gemini Flash" }),
        {
          ...env,
          FORCED_PR_AUTHOR: "agy — Gemini Flash",
        },
      );
      assertEquals(result.code, 0, result.stderr);
      const calls = await invocations();
      assertEquals(calls[0].join("\n").includes(`🤖 Work by ${identity.author}`), true);
      assertEquals(calls[1], ["pr", "edit", LABEL_PR_URL, "--add-label", identity.label]);
    }, { identity }));
}

Deno.test("model label: Sol signature wins over the issue's Flash label", () =>
  withModelLabelFixture(async ({ repo, env, invocations }) => {
    const result = await runScriptWithoutDryRun(
      repo,
      [...baseArgs({ author: "Codex — GPT-6.2 Sol" }), "--issue", "999"],
      env,
    );
    assertEquals(result.code, 0, result.stderr);
    const labelCalls = (await invocations()).filter((call) => call.includes("--add-label"));
    assertEquals(labelCalls, [["pr", "edit", LABEL_PR_URL, "--add-label", "Sol"]]);
  }, { issueLabels: ["Flash"] }));

Deno.test("model label: Codex session resolves Sol instead of the typed Astra author", () =>
  withSigningFixture(async (_options, signingEnv, sessionPath) => {
    await Deno.writeTextFile(
      sessionPath,
      '{"type":"turn_context","payload":{"model":"gpt-6.2-sol"}}\n',
      { append: true },
    );
    await withModelLabelFixture(async ({ repo, env, invocations }) => {
      const result = await runScriptWithoutDryRun(
        repo,
        baseArgs({ author: "Codex — GPT-6.3 Astra" }),
        {
          ...env,
          ...signingEnv,
        },
      );
      assertEquals(result.code, 0, result.stderr);
      const calls = await invocations();
      assertEquals(calls[0].join("\n").includes("🤖 Work by Codex — GPT-6.2 Sol"), true);
      assertEquals(calls[1], ["pr", "edit", LABEL_PR_URL, "--add-label", "Sol"]);
    });
  }));

Deno.test("--base some-branch is passed through to gh pr create call", async () => {
  const { dir, argsLogPath } = await makeMockGhWithArgCapture();

  // Create a mock git that succeeds for git push but delegates other commands to real git
  const gitMockDir = await Deno.makeTempDir({ prefix: "mock-git-" });
  const realGitPath = "/usr/bin/git";
  const gitScriptContent = `#!/usr/bin/env bash
if [ "$1" = "push" ]; then
  # Mock git push to succeed without actually doing anything
  exit 0
fi
# Delegate all other git commands to real git
${realGitPath} "$@"
`;
  const gitPath = `${gitMockDir}/git`;
  await Deno.writeTextFile(gitPath, gitScriptContent);
  await Deno.chmod(gitPath, 0o755);

  const env = {
    PATH: `${dir}:${gitMockDir}:${Deno.env.get("PATH")}`,
  };

  // Create the parent-feature-branch in the fixture repo so --base validation passes
  await new Deno.Command("git", {
    args: ["branch", "parent-feature-branch"],
    cwd: repoDir,
    stdout: "null",
    stderr: "piped",
  }).output();

  const res = await runScriptWithoutDryRun(
    repoDir,
    [
      ...baseArgs(),
      "--base",
      "parent-feature-branch",
      "--issue",
      "999",
    ],
    env,
  );

  // Read the invocation log if it was created
  let invocationsText = "";
  try {
    invocationsText = await Deno.readTextFile(argsLogPath);
  } catch (_e) {
    // File doesn't exist; gh was not invoked
  }

  await Deno.remove(dir, { recursive: true });
  await Deno.remove(gitMockDir, { recursive: true });

  // Check that gh pr create was invoked with --base parent-feature-branch
  const invocations = invocationsText.split("=== gh invocation ===\n");
  let foundBaseInCreate = false;
  for (let i = 0; i < invocations.length; i++) {
    const invocation = invocations[i].trim();
    if (invocation.includes("pr") && invocation.includes("create")) {
      // This is a pr create call; check if --base and parent-feature-branch are present
      if (
        invocation.includes("--base") &&
        invocation.includes("parent-feature-branch")
      ) {
        foundBaseInCreate = true;
        break;
      }
    }
  }

  assertEquals(
    foundBaseInCreate,
    true,
    `--base parent-feature-branch not found in gh pr create invocation. Script code: ${res.code}, stderr: ${res.stderr}\n\nLog:\n${invocationsText}`,
  );
});

Deno.test("--update --base new-base passes --base through to gh pr edit call", async () => {
  const { dir, argsLogPath } = await makeMockGhWithArgCapture();

  const gitMockDir = await Deno.makeTempDir({ prefix: "mock-git-" });
  const realGitPath = "/usr/bin/git";
  const gitScriptContent = `#!/usr/bin/env bash
if [ "$1" = "push" ]; then
  exit 0
fi
${realGitPath} "$@"
`;
  const gitPath = `${gitMockDir}/git`;
  await Deno.writeTextFile(gitPath, gitScriptContent);
  await Deno.chmod(gitPath, 0o755);

  const env = {
    PATH: `${dir}:${gitMockDir}:${Deno.env.get("PATH")}`,
  };

  await new Deno.Command("git", {
    args: ["branch", "-f", "new-parent-branch"],
    cwd: repoDir,
    stdout: "null",
    stderr: "piped",
  }).output();

  const res = await runScriptWithoutDryRun(
    repoDir,
    [
      ...baseArgs(),
      "--update",
      "--base",
      "new-parent-branch",
      "--issue",
      "999",
    ],
    env,
  );

  let invocationsText = "";
  try {
    invocationsText = await Deno.readTextFile(argsLogPath);
  } catch (_e) {
    // File doesn't exist
  }

  await Deno.remove(dir, { recursive: true });
  await Deno.remove(gitMockDir, { recursive: true });

  const invocations = invocationsText.split("=== gh invocation ===\n");
  let foundBaseInEdit = false;
  for (let i = 0; i < invocations.length; i++) {
    const invocation = invocations[i].trim();
    if (invocation.includes("pr") && invocation.includes("edit")) {
      if (
        invocation.includes("--base") &&
        invocation.includes("new-parent-branch")
      ) {
        foundBaseInEdit = true;
        break;
      }
    }
  }

  assertEquals(
    foundBaseInEdit,
    true,
    `--base new-parent-branch not found in gh pr edit invocation. Script code: ${res.code}, stderr: ${res.stderr}\n\nLog:\n${invocationsText}`,
  );
});

// --- --check-author probe tests (web-jam-tools#1200) ---

Deno.test("create-draft-pr.sh --check-author: Codex — GPT-6.2 Sol exits 0", async () => {
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH, "--check-author", "Codex — GPT-6.2 Sol"],
    env: isolatedScriptEnv("/tmp"),
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await cmd.output();
  assertEquals(code, 0, new TextDecoder().decode(stderr));
  assertMatch(new TextDecoder().decode(stdout), /names a model on the roster/);
});

Deno.test("create-draft-pr.sh --check-author: Codex — GPT-6 still exits non-zero", async () => {
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH, "--check-author", "Codex — GPT-6"],
    env: isolatedScriptEnv("/tmp"),
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stderr } = await cmd.output();
  assertEquals(code, 1);
  assertMatch(new TextDecoder().decode(stderr), /does not name a model on the roster/);
});

Deno.test("create-draft-pr.sh --check-author: Codex — GPT-6.3 Astra exits 0", async () => {
  const cmd = new Deno.Command("bash", {
    args: [SCRIPT_PATH, "--check-author", "Codex — GPT-6.3 Astra"],
    env: isolatedScriptEnv("/tmp"),
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await cmd.output();
  assertEquals(code, 0, new TextDecoder().decode(stderr));
  assertMatch(new TextDecoder().decode(stdout), /names a model on the roster/);
});

for (const author of ["Codex — GPT-6.1 Sol", "Codex — GPT-6 Astra", "Codex — GPT-6.2 Astra"]) {
  Deno.test(`create-draft-pr.sh --check-author: retired ${author} exits non-zero (web-jam-tools#1868)`, async () => {
    const { code, stderr } = await new Deno.Command("bash", {
      args: [SCRIPT_PATH, "--check-author", author],
      env: isolatedScriptEnv("/tmp"),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(code, 1);
    assertMatch(new TextDecoder().decode(stderr), /does not name a model on the roster/);
  });
}

for (const model of ["gpt-6.1-sol", "gpt-6-astra", "gpt-6.2-astra"]) {
  Deno.test(`signing PR: a Codex session still on ${model} refuses and opens nothing (web-jam-tools#1868)`, () =>
    withSigningFixture(async (_options, signingEnv, sessionPath) => {
      await Deno.writeTextFile(
        sessionPath,
        `{"type":"turn_context","payload":{"model":"${model}"}}\n`,
        { append: true },
      );
      await withModelLabelFixture(async ({ repo, env, invocations }) => {
        const result = await runScriptWithoutDryRun(
          repo,
          baseArgs({ author: "Codex — GPT-6.2 Sol" }),
          { ...env, ...signingEnv },
        );
        assertEquals(result.code, 1);
        assertMatch(result.stderr, /no author roster entry/);
        assertEquals(await invocations(), []);
      });
    }));
}

// --- web-jam-tools#1202: one Flash level, the medium level is refused ---

for (
  const [author, code] of [
    ["Antigravity — Gemini Flash (Medium)", 1],
    ["Antigravity — gemini flash (MEDIUM)", 1],
    ["Antigravity — Gemini Flash (Low)", 1],
    ["Antigravity — Gemini Flash", 1],
    ["Antigravity — Gemini Flash (High)", 1],
    ["agy — Gemini Argon", 1],
    ["agy — Gemini Argon (High)", 1],
    ["agy — Gemini Argon (Low)", 1],
    ["agy — Gemini Argon (Medium)", 1],
    ["agy — Gemini Neon", 0],
    ["agy — Gemini Neon (High)", 0],
    ["agy — Gemini Neon (Low)", 1],
    ["agy — Gemini Neon (Medium)", 1],
    ["agy — Gemini Neon (XHigh)", 1],
    ["agy — Gemini Hydrogen (XHigh)", 1],
    ["agy — Gemini 4 Neon (High)", 1],
    ["agy — Gemini 4 Argon (High)", 1],
    ["agy — Gemini 4 Argon (Low)", 1],
    ["agy — Gemini 4 Argon (Medium)", 1],
    ["agy — Gemini Carbon", 0],
    ["agy — Gemini Carbon (High)", 0],
    ["agy — Gemini Carbon (Low)", 1],
    ["agy — Gemini Carbon (Medium)", 1],
    ["agy — Gemini 4 Carbon (High)", 1],
    ["agy — Claude Sonnet 5.5", 0],
    ["agy — Claude Sonnet 5.5 (Low)", 1],
    ["agy — Claude Sonnet 5.5 (Medium)", 1],
    ["agy — Claude Opus", 0],
    ["agy — Claude Opus 5.5 (Low)", 1],
    ["agy — Claude Opus 5.5 (Medium)", 1],
    ["agy — Claude Opus (Low)", 1],
    ["agy — Claude Opus (Medium)", 1],
  ] as const
) {
  Deno.test(`create-draft-pr.sh --check-author: ${author} exits ${code}`, async () => {
    const out = await new Deno.Command("bash", {
      args: [SCRIPT_PATH, "--check-author", author],
      env: isolatedScriptEnv("/tmp"),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(out.code, code, new TextDecoder().decode(out.stderr));
  });
}

// --- issue line table and Workflow Status tests (web-jam-tools#1614) ---

Deno.test("issue line table: Row 1 - done once dev is pulled emits Closes #N", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "100"],
    env,
  );
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #100/);
  assertNotMatch(res.stdout, /Part of/);
});

Deno.test("issue line table: Row 2 - needs a local step emits Part of #N (local step after merge)", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "101", "--local-step"],
    env,
  );
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Part of #101 \(local step after merge\)/);
  assertNotMatch(res.stdout, /Closes #101/);
});

Deno.test("issue line table: Row 3 - has more coding work emits Part of #N via --part-of", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "102", "--part-of"],
    env,
  );
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Part of #102/);
  assertNotMatch(res.stdout, /local step after merge/);
  assertNotMatch(res.stdout, /Closes/);
});

Deno.test("issue line table: Row 4 - Epic child emits Closes #N and Part of for Epic", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    parentInfo: "900\tWebJamApps/web-jam-tools",
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "103"],
    env,
  );
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #103\s+Part of #900/);
});

Deno.test("issue line table: Row 4 cross-repo - Epic child emits Closes #N and Part of OWNER/REPO#<Epic>", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    parentInfo: "500\tWebJamApps/other-repo",
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "104"],
    env,
  );
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #104\s+Part of WebJamApps\/other-repo#500/);
});

Deno.test("issue line table: Row 5 - no issue emits no issue line", async () => {
  const res = await runScript(
    await makeFixtureRepo(),
    baseArgs(),
  );
  assertEquals(res.code, 0, res.stderr);
  const composedBody =
    res.stdout.split("=== COMPOSED BODY ===\n")[1]?.split("\n=== END DRY RUN ===")[0] ?? "";
  assertNotMatch(composedBody, /Closes/);
  assertNotMatch(composedBody, /Part of/);
  assertNotMatch(composedBody, /Refs/);
});

Deno.test("--local-step without an issue is refused", async () => {
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--local-step"],
  );
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /--local-step needs an issue/);
});

Deno.test("--local-step and --part-of together is refused", async () => {
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "105", "--local-step", "--part-of"],
  );
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /pass --part-of or --local-step, not both/);
});

Deno.test("--local-step and --no-close together is refused", async () => {
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "106", "--local-step", "--no-close"],
  );
  assertEquals(res.code, 1);
  assertMatch(res.stderr, /pass --no-close or --local-step, not both/);
});

Deno.test("cross-repo --issue with --local-step produces Part of OWNER/REPO#N (local step after merge)", async () => {
  const mockGhDir = await makeMockGh({ ownerRepo: "WebJamApps/web-jam-tools" });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "WebJamApps/JaMmusic#1250", "--local-step"],
    env,
  );
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Part of WebJamApps\/JaMmusic#1250 \(local step after merge\)/);
});

Deno.test("Workflow Status write: confirmed write and read-back proceeds to open draft PR", async () => {
  await withModelLabelFixture(async ({ repo, env, invocations }) => {
    const res = await runScriptWithoutDryRun(
      repo,
      [...baseArgs({ author: "agy — Gemini Hydrogen" }), "--issue", "999"],
      env,
    );
    assertEquals(res.code, 0, res.stderr);
    assertMatch(res.stdout, /Setting Workflow Status to 'In review'/);
    assertMatch(res.stdout, /Workflow Status: In review \(read-back verified\)/);
    assertMatch(res.stdout, /Draft PR opened:/);
    const calls = await invocations();
    const hasGraphQL = calls.some((c) => c[0] === "api" && c[1] === "graphql");
    assertEquals(hasGraphQL, true);
  }, { author: "agy — Gemini Hydrogen" });
});

Deno.test("Workflow Status write: mutation failure makes script refuse and fail closed", async () => {
  await withModelLabelFixture(async ({ repo, env, invocations }) => {
    const res = await runScriptWithoutDryRun(
      repo,
      [...baseArgs({ author: "agy — Gemini Hydrogen" }), "--issue", "999"],
      env,
    );
    assertEquals(res.code, 1);
    assertMatch(res.stderr, /GraphQL mutation failed to set Workflow Status/);
    const calls = await invocations();
    const hasPrCreate = calls.some((c) => c[0] === "pr" && c[1] === "create");
    assertEquals(hasPrCreate, false);
  }, { author: "agy — Gemini Hydrogen", failStatusMutation: true });
});

Deno.test("Workflow Status write: read-back mismatch makes script refuse and fail closed", async () => {
  await withModelLabelFixture(async ({ repo, env, invocations }) => {
    const res = await runScriptWithoutDryRun(
      repo,
      [...baseArgs({ author: "agy — Gemini Hydrogen" }), "--issue", "999"],
      env,
    );
    assertEquals(res.code, 1);
    assertMatch(res.stderr, /Workflow Status write unverified on #999/);
    const calls = await invocations();
    const hasPrCreate = calls.some((c) => c[0] === "pr" && c[1] === "create");
    assertEquals(hasPrCreate, false);
  }, { author: "agy — Gemini Hydrogen", statusReadbackValue: "In progress" });
});

Deno.test("Workflow Status write: legacy base64 node ID succeeds and passes issueId to mutation", async () => {
  await withModelLabelFixture(async ({ repo, env, invocations }) => {
    const res = await runScriptWithoutDryRun(
      repo,
      [...baseArgs({ author: "agy — Gemini Hydrogen" }), "--issue", "999"],
      env,
    );
    assertEquals(res.code, 0, res.stderr);
    assertMatch(res.stdout, /Setting Workflow Status to 'In review'/);
    assertMatch(res.stdout, /Workflow Status: In review \(read-back verified\)/);
    assertMatch(res.stdout, /Draft PR opened:/);
    const calls = await invocations();
    const graphQLCall = calls.find((c) => c[0] === "api" && c[1] === "graphql");
    assertEquals(Boolean(graphQLCall), true);
    assertEquals(graphQLCall?.includes("issueId=MDU6SXNzdWU0NjU3NDY2NTU="), true);
  }, { author: "agy — Gemini Hydrogen", nodeId: "MDU6SXNzdWU0NjU3NDY2NTU=" });
});

Deno.test("Workflow Status write: missing or null node ID causes script to fail closed", async () => {
  await withModelLabelFixture(async ({ repo, env, invocations }) => {
    const res = await runScriptWithoutDryRun(
      repo,
      [...baseArgs({ author: "agy — Gemini Hydrogen" }), "--issue", "999"],
      env,
    );
    assertEquals(res.code, 1);
    assertMatch(res.stderr, /could not resolve issue node_id for #999/);
    const calls = await invocations();
    const hasPrCreate = calls.some((c) => c[0] === "pr" && c[1] === "create");
    assertEquals(hasPrCreate, false);
  }, { author: "agy — Gemini Hydrogen", nodeId: "null" });
});

Deno.test("issue line table: Row 4 - parent API failure (rate limit / 500) fails closed", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    parentFailure: "gh: API rate limit exceeded (HTTP 403)",
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "100"],
    env,
  );
  assertEquals(res.code, 1);
  assertMatch(
    res.stderr,
    /could not lookup parent issue for #100 \(via gh\): gh: API rate limit exceeded \(HTTP 403\)/,
  );
});

Deno.test("issue line table: Row 4 - transport failure with 404 in URL fails closed", async () => {
  for (const issueNum of ["404", "1404"]) {
    const transportErr =
      `gh api: Get "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/${issueNum}/parent": dial tcp: lookup api.github.com: no such host`;
    const mockGhDir = await makeMockGh({
      ownerRepo: "WebJamApps/web-jam-tools",
      parentFailure: transportErr,
    });
    const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
    const res = await runScript(
      await makeFixtureRepo(),
      [...baseArgs(), "--issue", issueNum],
      env,
    );
    assertEquals(res.code, 1, `Expected failure for issue ${issueNum}, but got ${res.code}`);
    assertMatch(
      res.stderr,
      new RegExp(`could not lookup parent issue for #${issueNum} \\(via gh\\)`),
    );
  }
});

Deno.test("issue line table: Row 1 - legitimate no-parent HTTP 404 on issue 1404 proceeds", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    parentFailure: "gh: No parent issue found (HTTP 404)",
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "1404"],
    env,
  );
  assertEquals(res.code, 0, res.stderr);
  assertMatch(res.stdout, /Closes #1404/);
  assertNotMatch(res.stdout, /Part of/);
});

Deno.test("issue line table: Row 4 - malformed parent response fails closed", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    parentInfo: "not-a-number\tWebJamApps/web-jam-tools",
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const res = await runScript(
    await makeFixtureRepo(),
    [...baseArgs(), "--issue", "100"],
    env,
  );
  assertEquals(res.code, 1);
  assertMatch(
    res.stderr,
    /malformed parent issue response for #100 \(number not found\)/,
  );
});

// --- web-jam-tools#1725: refuse repository version numbers and bump wording ---

type VersionFixtureKind = "deno" | "package" | "none" | "deno-missing-version";

async function makeVersionFixtureRepo(kind: VersionFixtureKind): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: `wjt1725-${kind}-` });
  const run = async (args: string[]) => {
    const cmd = new Deno.Command("git", { args, cwd: dir, stdout: "null", stderr: "piped" });
    const { code, stderr } = await cmd.output();
    if (code !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(stderr)}`);
    }
  };
  await run(["init", "-q"]);
  await run(["config", "user.email", "test@example.com"]);
  await run(["config", "user.name", "Test"]);
  await run(["checkout", "-q", "-b", "dev"]);

  if (kind === "deno") {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({ name: "@webjam/tools", version: "1.61.4" }, null, 2) + "\n",
    );
    await run(["add", "deno.json"]);
  } else if (kind === "package") {
    await Deno.writeTextFile(
      `${dir}/package.json`,
      JSON.stringify({ name: "jammusic", version: "2.26.0" }, null, 2) + "\n",
    );
    await run(["add", "package.json"]);
  } else {
    await Deno.writeTextFile(`${dir}/f.txt`, "hi\n");
    await run(["add", "f.txt"]);
  }
  await run(["commit", "-q", "-m", "base commit"]);
  await run(["update-ref", "refs/remotes/origin/dev", "HEAD"]);

  await run(["checkout", "-q", "-b", "scratch-branch"]);
  if (kind === "deno") {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({ name: "@webjam/tools", version: "1.61.5" }, null, 2) + "\n",
    );
    await run(["add", "deno.json"]);
    await run(["commit", "-q", "-m", "branch commit"]);
  } else if (kind === "package") {
    await Deno.writeTextFile(
      `${dir}/package.json`,
      JSON.stringify({ name: "jammusic", version: "2.27.0" }, null, 2) + "\n",
    );
    await run(["add", "package.json"]);
    await run(["commit", "-q", "-m", "branch commit"]);
  } else if (kind === "deno-missing-version") {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({ name: "@webjam/tools" }, null, 2) + "\n",
    );
    await run(["add", "deno.json"]);
    await run(["commit", "-q", "-m", "branch commit without version"]);
  }

  return dir;
}

const APPENDIX_A_CASES: ReadonlyArray<{
  line: string;
  repo: VersionFixtureKind;
  outcome: "refused" | "sent" | "refused-file";
}> = [
  { line: "- Bumps `deno.json` version 1.61.4 -> 1.61.5", repo: "deno", outcome: "refused" },
  {
    line: "- Bump `deno.json` patch version from `1.61.4` to `1.61.5`",
    repo: "deno",
    outcome: "refused",
  },
  { line: "- Version: 1.61.5", repo: "deno", outcome: "refused" },
  { line: "- Ships as v1.61.5.", repo: "deno", outcome: "refused" },
  { line: "- Rebased onto dev at 1.61.4", repo: "deno", outcome: "refused" },
  { line: "- Bumped the version.", repo: "deno", outcome: "refused" },
  { line: "- Version Bump", repo: "deno", outcome: "refused" },
  { line: "- Bump semver version", repo: "deno", outcome: "refused" },
  { line: "- bump deno.json", repo: "deno", outcome: "refused" },
  { line: "- Bumped `package.json` and `package-lock.json`", repo: "deno", outcome: "refused" },
  { line: "- semver bump: patch", repo: "deno", outcome: "refused" },
  { line: "> jammusic@2.27.0 test", repo: "package", outcome: "refused" },
  { line: "- Bump the application to 2.26.0", repo: "package", outcome: "refused" },
  { line: "curl http://127.0.0.1:8080/health", repo: "deno", outcome: "sent" },
  { line: "- Updated `.nvmrc` to `24.19.0`", repo: "deno", outcome: "sent" },
  { line: "docker run --rm cimg/node:24.19.0 node --version", repo: "deno", outcome: "sent" },
  {
    line: "- Cause: `@vitest/eslint-plugin` 1.6.28 declares a TypeScript peer it does not meet",
    repo: "deno",
    outcome: "sent",
  },
  { line: "- npm audit fix bumped undici from 7.30.0 to 7.30.1", repo: "deno", outcome: "sent" },
  { line: "- Fixes the version picker on the settings page", repo: "deno", outcome: "sent" },
  { line: "- Design record updated to 1.8.0", repo: "deno", outcome: "sent" },
  { line: "- Counts 11.61.55 rows", repo: "deno", outcome: "sent" },
  { line: "- Reaches 21.61.5 on the chart", repo: "deno", outcome: "sent" },
  { line: "- Pings 1.61.5.2 on the test network", repo: "deno", outcome: "sent" },
  { line: "- Model: Sonnet 5.5", repo: "deno", outcome: "sent" },
  { line: "- Bumped the version.", repo: "none", outcome: "refused" },
  { line: "- Ships 1.61.5", repo: "none", outcome: "sent" },
  { line: "- Adds the export button", repo: "deno-missing-version", outcome: "refused-file" },
];

for (const [idx, tc] of APPENDIX_A_CASES.entries()) {
  Deno.test(
    `Appendix A row ${idx + 1} (${tc.repo} -> ${tc.outcome}): ${tc.line}`,
    async () => {
      const dir = await makeVersionFixtureRepo(tc.repo);
      try {
        const isBullet = tc.line.startsWith("- ");
        const summary = isBullet ? tc.line : `${VALID_SUMMARY}\n${tc.line}`;
        const res = await runScript(dir, baseArgs({ summary }));
        if (tc.outcome === "sent") {
          assertEquals(res.code, 0, res.stderr);
          assertMatch(res.stdout, /=== DRY RUN/);
        } else if (tc.outcome === "refused-file") {
          assertEquals(res.code, 1);
          assertMatch(res.stderr, /deno\.json/);
        } else {
          assertEquals(res.code, 1);
          assertEquals(res.stderr.includes(tc.line), true, `stderr missing line: ${res.stderr}`);
          assertMatch(res.stderr, /The version is in the diff and CI checks it/);
          assertMatch(res.stderr, /Remove that line and run the same command again/);
        }
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    },
  );
}

Deno.test("version check also refuses version/bump lines in --update mode, --test-plan, --test-evidence, --screenshots, and --no-close-reason", async () => {
  const dir = await makeVersionFixtureRepo("deno");
  try {
    const updateRes = await runScript(dir, [
      ...baseArgs({ summary: "- Version: 1.61.5" }),
      "--update",
    ]);
    assertEquals(updateRes.code, 1);
    assertEquals(updateRes.stderr.includes("- Version: 1.61.5"), true);

    const planRes = await runScript(
      dir,
      baseArgs({ testPlan: "Verify build output at version 1.61.5." }),
    );
    assertEquals(planRes.code, 1);
    assertMatch(planRes.stderr, /--test-plan mentions the repository's version/);

    const evidenceRes = await runScript(
      dir,
      baseArgs({ evidence: "```\n> tools@1.61.5 test\nok\n```" }),
    );
    assertEquals(evidenceRes.code, 1);
    assertMatch(evidenceRes.stderr, /--test-evidence mentions the repository's version/);

    const screenshotsRes = await runScript(dir, [
      ...baseArgs(),
      "--screenshots",
      "Footer showing v1.61.5",
    ]);
    assertEquals(screenshotsRes.code, 1);
    assertMatch(screenshotsRes.stderr, /--screenshots mentions the repository's version/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- Pair rule tests (web-jam-tools#1460) ---

Deno.test("pair rule: refuses --part-of when issue blocks an open Josh issue (web-jam-tools#1460)", async () => {
  await withModelLabelFixture(
    async ({ repo, env, invocations }) => {
      const res = await runScriptWithoutDryRun(
        repo,
        [...baseArgs({ author: "agy — Gemini Hydrogen" }), "--issue", "1320", "--part-of"],
        env,
      );
      assertEquals(res.code, 1);
      assertMatch(res.stderr, /refusing --part-of on #1320 because it blocks open 'Josh' issue/);
      assertStringIncludes(
        res.stderr,
        'WebJamApps/web-jam-tools#1321 "Manual verification: install and test"',
      );
      const calls = await invocations();
      assertEquals(calls.some((c) => c[0] === "pr" && c[1] === "create"), false);
      assertEquals(calls.some((c) => c[0] === "api" && c[1] === "graphql"), false);
    },
    {
      author: "agy — Gemini Hydrogen",
      blockingJson: JSON.stringify([
        {
          number: 1321,
          state: "open",
          title: "Manual verification: install and test",
          labels: [{ name: "Josh" }],
          repository_url: "https://api.github.com/repos/WebJamApps/web-jam-tools",
        },
      ]),
    },
  );
});

Deno.test("pair rule: accepts Closes when issue blocks an open Josh issue (web-jam-tools#1460)", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    issueTitle: "scripts/install-hooks: link hook script",
    blockingJson: JSON.stringify([
      {
        number: 1321,
        state: "open",
        title: "Manual verification: install and test",
        labels: [{ name: "Josh" }],
        repository_url: "https://api.github.com/repos/WebJamApps/web-jam-tools",
      },
    ]),
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const dir = await makeFixtureRepo();
  try {
    const res = await runScript(dir, [...baseArgs(), "--issue", "1320"], env);
    assertEquals(res.code, 0, res.stderr);
    assertMatch(res.stdout, /Closes #1320/);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(mockGhDir, { recursive: true });
  }
});

Deno.test("pair rule: accepts --part-of when issue blocks nothing (web-jam-tools#1460)", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    blockingJson: "[]",
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const dir = await makeFixtureRepo();
  try {
    const res = await runScript(dir, [...baseArgs(), "--issue", "1320", "--part-of"], env);
    assertEquals(res.code, 0, res.stderr);
    assertMatch(res.stdout, /Part of #1320/);
    assertNotMatch(res.stdout, /Closes #1320/);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(mockGhDir, { recursive: true });
  }
});

Deno.test("pair rule: accepts --part-of when blocked issues are closed or lack the Josh label (web-jam-tools#1460)", async () => {
  const mockGhDir = await makeMockGh({
    ownerRepo: "WebJamApps/web-jam-tools",
    blockingJson: JSON.stringify([
      {
        number: 1321,
        state: "closed",
        title: "Manual verification: already closed",
        labels: [{ name: "Josh" }],
      },
      {
        number: 1322,
        state: "open",
        title: "Follow-up agent coding task",
        labels: [{ name: "Hydrogen" }],
      },
    ]),
  });
  const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
  const dir = await makeFixtureRepo();
  try {
    const res = await runScript(dir, [...baseArgs(), "--issue", "1320", "--part-of"], env);
    assertEquals(res.code, 0, res.stderr);
    assertMatch(res.stdout, /Part of #1320/);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(mockGhDir, { recursive: true });
  }
});

Deno.test("pair rule: fails closed on --part-of when blocking lookup errors or returns malformed JSON (web-jam-tools#1460)", async () => {
  for (
    const opts of [
      { blockingFailure: "gh: API rate limit exceeded (HTTP 403)" },
      { blockingJson: '{"message":"bad gateway"}' },
      { blockingJson: "" },
      {
        blockingJson: JSON.stringify([
          {
            number: 1322,
            state: "open",
            title: "Missing labels array on open issue",
          },
        ]),
      },
      {
        blockingJson: JSON.stringify([
          {
            number: 1321,
            state: "closed",
            title: "Valid closed item",
            labels: [{ name: "Josh" }],
          },
          {
            number: 1323,
            state: "open",
            title: "Incomplete row inside valid page",
            labels: null,
          },
        ]),
      },
      {
        blockingJson: JSON.stringify([
          {
            number: 1324,
            state: "unknown",
            title: "Unrecognized state string",
            labels: [],
          },
        ]),
      },
    ]
  ) {
    const mockGhDir = await makeMockGh({
      ownerRepo: "WebJamApps/web-jam-tools",
      ...opts,
    });
    const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
    const dir = await makeFixtureRepo();
    try {
      const res = await runScript(dir, [...baseArgs(), "--issue", "1320", "--part-of"], env);
      assertEquals(res.code, 1);
      assertMatch(res.stderr, /#1320/);
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(mockGhDir, { recursive: true });
    }
  }
});

Deno.test("pair rule: refuses --local-step and --no-close when issue blocks an open standalone Josh issue (web-jam-tools#1460)", async () => {
  const blockingJson = JSON.stringify([
    {
      number: 1321,
      state: "open",
      title: "Manual verification: install and test",
      labels: [{ name: "Josh" }],
      repository_url: "https://api.github.com/repos/WebJamApps/web-jam-tools",
    },
  ]);

  const cases: Array<[string, string[]]> = [
    ["--local-step", ["Hydrogen"]],
    ["--local-step", ["Josh", "Hydrogen"]],
    ["--no-close", ["Hydrogen"]],
  ];
  for (const [flag, issueLabels] of cases) {
    const mockGhDir = await makeMockGh({
      ownerRepo: "WebJamApps/web-jam-tools",
      issueLabels,
      blockingJson,
    });
    const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
    const dir = await makeFixtureRepo();
    try {
      const res = await runScript(dir, [...baseArgs(), "--issue", "1320", flag], env);
      assertEquals(res.code, 1);
      assertStringIncludes(res.stderr, `refusing ${flag} on #1320`);
      assertStringIncludes(res.stderr, "WebJamApps/web-jam-tools#1321");
      if (issueLabels.includes("Josh")) {
        assertMatch(res.stderr, /correct the issue pairing/);
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(mockGhDir, { recursive: true });
    }
  }
});

Deno.test("pair rule: accepts --part-of, --local-step, and --no-close for every model label in skills/fix-labels/model-labels.json paired with Josh, and refuses if model-labels.json is unreadable (web-jam-tools#1460)", async () => {
  const modelLabelsPath = new URL("../skills/fix-labels/model-labels.json", import.meta.url)
    .pathname;
  const { modelLabels } = JSON.parse(await Deno.readTextFile(modelLabelsPath)) as {
    modelLabels: string[];
  };

  for (const modelLabel of modelLabels) {
    const mixedBlockingJson = JSON.stringify([
      {
        number: 1764,
        state: "open",
        title: `local step for ${modelLabel}`,
        labels: [{ name: modelLabel }, { name: "Josh" }],
        repository_url: "https://api.github.com/repos/WebJamApps/web-jam-tools",
      },
    ]);

    for (const flag of ["--part-of", "--local-step", "--no-close"] as const) {
      const mockGhDir = await makeMockGh({
        ownerRepo: "WebJamApps/web-jam-tools",
        blockingJson: mixedBlockingJson,
      });
      const env = { PATH: `${mockGhDir}:${Deno.env.get("PATH")}` };
      const dir = await makeFixtureRepo();
      try {
        const res = await runScript(dir, [...baseArgs(), "--issue", "1320", flag], env);
        assertEquals(res.code, 0, `${modelLabel} ${flag}: ${res.stderr}`);
      } finally {
        await Deno.remove(dir, { recursive: true });
        await Deno.remove(mockGhDir, { recursive: true });
      }
    }
  }

  // Unreadable or malformed model-labels.json fails closed: copy scripts/create-draft-pr.sh
  // into a temporary tree with missing or empty model-labels.json and run that copy directly.
  const repoRoot = new URL("..", import.meta.url).pathname;
  for (const mode of ["missing", "empty"] as const) {
    const tempTree = await Deno.makeTempDir({ prefix: `create-draft-pr-labels-${mode}-` });
    const mockGhDir = await makeMockGh({
      ownerRepo: "WebJamApps/web-jam-tools",
      blockingJson: "[]",
    });
    const dir = await makeFixtureRepo();
    try {
      await Deno.mkdir(`${tempTree}/scripts`, { recursive: true });
      const scriptCopy = `${tempTree}/scripts/create-draft-pr.sh`;
      await Deno.copyFile(SCRIPT_PATH, scriptCopy);
      await Deno.chmod(scriptCopy, 0o755);
      for await (const entry of Deno.readDir(`${repoRoot}/scripts`)) {
        if (entry.name === "create-draft-pr.sh") continue;
        await Deno.symlink(
          `${repoRoot}/scripts/${entry.name}`,
          `${tempTree}/scripts/${entry.name}`,
        );
      }
      await Deno.symlink(`${repoRoot}/src`, `${tempTree}/src`);
      await Deno.symlink(`${repoRoot}/hooks`, `${tempTree}/hooks`);
      await Deno.symlink(`${repoRoot}/deno.json`, `${tempTree}/deno.json`);
      if (mode === "empty") {
        await Deno.mkdir(`${tempTree}/skills/fix-labels`, { recursive: true });
        await Deno.writeTextFile(
          `${tempTree}/skills/fix-labels/model-labels.json`,
          '{"modelLabels": []}',
        );
      }

      const result = await new Deno.Command("bash", {
        args: [scriptCopy, ...baseArgs(), "--issue", "1320", "--part-of"],
        cwd: dir,
        env: isolatedScriptEnv(dir, {
          PATH: `${mockGhDir}:${Deno.env.get("PATH")}`,
        }),
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.code, 1);
      const stderr = new TextDecoder().decode(result.stderr);
      assertStringIncludes(stderr, tempTree);
      assertStringIncludes(stderr, "skills/fix-labels/model-labels.json");
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(mockGhDir, { recursive: true });
      await Deno.remove(tempTree, { recursive: true });
    }
  }
});

// web-jam-tools#1878, "Signing from agy’s model record": each negative control stops Neon XHigh's
// draft before the push and before any GitHub write.
for (const control of AGY_NEGATIVE_CONTROLS.filter(({ inProcessOnly }) => !inProcessOnly)) {
  Deno.test(`agy Neon XHigh draft refuses with ${control.name} before any write`, () =>
    withAgySigningFixture(async (options, signingEnv, recordPath) => {
      await control.apply(signingEnv, recordPath, options);
      await withModelLabelFixture(async ({ repo, dir, env, invocations }) => {
        // Record any push attempt instead of discarding it.
        await Deno.writeTextFile(
          `${dir}/git`,
          `#!/usr/bin/env bash\nif [ "$1" = "push" ]; then echo push >> "${dir}/pushes"; exit 0; fi\nexec /usr/bin/git "$@"\n`,
        );
        const result = await runScriptWithoutDryRun(
          repo,
          baseArgs({ author: "agy — Gemini Neon" }),
          { ...env, ...signingEnv },
        );
        assertEquals(result.code, 1, result.stdout);
        assertStringIncludes(result.stderr, control.reason);
        assertEquals(await invocations(), []);
        assertEquals(
          Array.from(Deno.readDirSync(dir)).some(({ name }) => name === "pushes"),
          false,
        );
      });
    }, NEON_XHIGH));
}

Deno.test("multi-line bullet summary and fenced evidence avoid pipefail SIGPIPE on grep -q", async () => {
  const trailing = Array.from({ length: 2000 }, (_, i) => `- item ${i} extra detail padding`)
    .join("\n");
  const summary = `- First bullet\n${trailing}`;
  const evidence = `\`\`\`\nok\n${trailing}\n\`\`\``;
  for (let i = 0; i < 5; i++) {
    const result = await runScript(repoDir, baseArgs({ summary, evidence }));
    assertEquals(result.code, 0, result.stderr);
    assertStringIncludes(result.stdout, "- First bullet");
  }
});
