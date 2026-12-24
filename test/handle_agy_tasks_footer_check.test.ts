// handle_agy_tasks_footer_check.test.ts — web-jam-tools#912
//
// scripts/handle-agy-tasks.sh hands create-draft-pr.sh an author and later checks the pull request's
// footer for that same author. Both must come from one lookup of the running model, or a run that
// did everything right is reported as a bypass.
//
// These tests exercise the REAL bash functions, extracted verbatim from
// scripts/handle-agy-tasks.sh and run under a stubbed `gh` (same
// shell-out-to-the-real-thing philosophy as
// test/handle_agy_tasks_marker_guard.test.ts — re-implementing the logic in
// TypeScript would test a copy, not the shipped guard). The roster half is
// checked against scripts/create-draft-pr.sh's own --check-author probe, so
// the roster is read from its single source of truth and never copied here.
//
// The `gh pr view` network call is the only part still not exercised — that
// remains impractical against real GitHub, exactly as the script's own
// comment says. It is also not where the defect lived.

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  AGY_ACCEPTED_INPUTS,
  AGY_REJECTED_INPUTS,
  AGY_ROSTER_ENTRY_BY_LABEL,
} from "./support/agy_signing_fixture.ts";

const SCRIPT_PATH = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
const CREATE_PR_PATH = new URL("../scripts/create-draft-pr.sh", import.meta.url).pathname;

const MODEL = "Gemini 4 Neon (XHigh)";
const AUTHOR = "agy — Gemini Neon";
const FOOTER = `🤖 Work by ${AUTHOR}`;
const SCRIPT_DIR_LINE = `SCRIPT_DIR="${SCRIPT_PATH.slice(0, SCRIPT_PATH.lastIndexOf("/"))}"`;

// `gh pr view <n> -R <repo> --json body -q .body` -> the body under test.
const FAKE_GH_SCRIPT = `#!/usr/bin/env bash
set -uo pipefail
if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "view" ]; then
  printf '%s' "\${TEST_PR_BODY:-}"
  exit 0
fi
echo "unstubbed gh invocation: $*" >&2
exit 1
`;

/**
 * Pull a shell function out of the real script by name, brace-matching on the
 * indentation of its own `name() {` line. Keeps the test bound to the shipped
 * source instead of a transcription of it.
 */
async function extractShellFunction(path: string, name: string): Promise<string> {
  const lines = (await Deno.readTextFile(path)).split("\n");
  const openRe = new RegExp(`^(\\s*)${name}\\(\\)\\s*\\{\\s*$`);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(openRe);
    if (!match) continue;
    const close = `${match[1]}}`;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j] === close) return lines.slice(i, j + 1).join("\n");
    }
    throw new Error(`unterminated function '${name}' in ${path}`);
  }
  throw new Error(`function '${name}' not found in ${path}`);
}

interface HarnessResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run `footer_present_for_model <pr> <model>` (plus pr_author_for_model, which
 * it calls) against a stubbed `gh` returning `body`.
 */
async function runFooterCheck(
  body: string,
  model: string,
  forcedAuthor?: string,
): Promise<HarnessResult> {
  const binDir = await Deno.makeTempDir({ prefix: "wjt912-bin-" });
  await Deno.writeTextFile(`${binDir}/gh`, FAKE_GH_SCRIPT);
  await Deno.chmod(`${binDir}/gh`, 0o755);

  const harness = [
    "#!/usr/bin/env bash",
    "set -uo pipefail",
    'TARGET_REPO="TestRepo"',
    SCRIPT_DIR_LINE,
    await extractShellFunction(SCRIPT_PATH, "pr_author_for_model"),
    await extractShellFunction(SCRIPT_PATH, "footer_present_for_model"),
    'footer_present_for_model "$1" "$2"',
    "exit $?",
    "",
  ].join("\n");
  const harnessPath = `${binDir}/harness.sh`;
  await Deno.writeTextFile(harnessPath, harness);

  const env: Record<string, string> = {
    PATH: `${binDir}:${Deno.env.get("PATH") ?? ""}`,
    HOME: Deno.env.get("HOME") ?? "/tmp",
    DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
    TEST_PR_BODY: body,
  };
  if (forcedAuthor !== undefined) env.FORCED_PR_AUTHOR = forcedAuthor;

  const cmd = new Deno.Command("bash", {
    args: [harnessPath, "42", model],
    env,
    clearEnv: true,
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

/** Run `pr_author_for_model <model>`. The author is empty when the model is refused. */
async function derivedAuthor(model: string): Promise<{ code: number; author: string }> {
  const harness = [
    SCRIPT_DIR_LINE,
    await extractShellFunction(SCRIPT_PATH, "pr_author_for_model"),
    'pr_author_for_model "$1"',
  ].join("\n");
  const { code, stdout } = await new Deno.Command("bash", {
    args: ["-c", harness, "harness", model],
    stdout: "piped",
    stderr: "null",
  }).output();
  return { code, author: new TextDecoder().decode(stdout).trim() };
}

/** Ask the REAL create-draft-pr.sh whether it would accept this author. */
async function rosterAccepts(author: string): Promise<boolean> {
  const { code } = await new Deno.Command("bash", {
    args: [CREATE_PR_PATH, "--check-author", author],
    stdout: "null",
    stderr: "null",
  }).output();
  return code === 0;
}

// --- the author lookup -----------------------------------------------------

Deno.test("every effort of an approved model gives one author the roster accepts", async () => {
  for (const [model, label] of AGY_ACCEPTED_INPUTS) {
    const author = `agy — ${AGY_ROSTER_ENTRY_BY_LABEL[label]}`;
    assertEquals(await derivedAuthor(model), { code: 0, author }, model);
  }
  for (const entry of Object.values(AGY_ROSTER_ENTRY_BY_LABEL)) {
    assertEquals(await rosterAccepts(`agy — ${entry}`), true, entry);
  }
});

Deno.test("a retired, misspelled or bare roster name gives no author", async () => {
  for (const model of [...AGY_REJECTED_INPUTS, "Gemini Neon", "Claude Opus", ""]) {
    assertEquals(await derivedAuthor(model), { code: 1, author: "" }, JSON.stringify(model));
  }
});

// --- the footer check ------------------------------------------------------

Deno.test("footer check PASSES on a body create-draft-pr.sh composed for a versioned model", async () => {
  // The exact case that alarmed: model is the versioned display name, the PR
  // body carries the unversioned footer create-draft-pr.sh is able to write.
  const res = await runFooterCheck(
    `## Summary\n- did the thing\n\n${FOOTER}`,
    MODEL,
    AUTHOR,
  );
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("footer check tolerates trailing whitespace and newlines", async () => {
  const res = await runFooterCheck(
    `## Summary\n- did the thing\n\n${FOOTER}   \n\n`,
    MODEL,
  );
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("footer check still FAILS when the body has no attribution footer", async () => {
  // A `gh pr create` bypass — the whole reason the check exists. The fix must
  // not turn this into a no-op.
  const res = await runFooterCheck("## Summary\n- opened by hand\n", MODEL);
  assertEquals(res.code, 1, res.stderr);
});

Deno.test("footer check still FAILS on a plausible but hand-typed footer", async () => {
  const res = await runFooterCheck(
    "## Summary\n- opened by hand\n\n🤖 Work by agy\n",
    MODEL,
  );
  assertEquals(res.code, 1, res.stderr);
});

Deno.test("footer check still FAILS when the footer names a different model", async () => {
  const res = await runFooterCheck(
    "## Summary\n- did the thing\n\n🤖 Work by agy — Gemini Carbon",
    MODEL,
  );
  assertEquals(res.code, 1, res.stderr);
});

Deno.test("footer check still FAILS when the footer is not the last line", async () => {
  const res = await runFooterCheck(
    `## Summary\n- did the thing\n\n${FOOTER}\n\n## Extra section added later`,
    MODEL,
  );
  assertEquals(res.code, 1, res.stderr);
});

// --- diagnostic logging (acceptance criterion 1) ---------------------------

Deno.test("every footer check logs the model, expected footer and actual suffix — on PASS", async () => {
  const res = await runFooterCheck(
    `## Summary\n- did the thing\n\n${FOOTER}`,
    MODEL,
    AUTHOR,
  );
  assertStringIncludes(res.stderr, `model='${MODEL}'`);
  assertStringIncludes(res.stderr, `forced_author='${AUTHOR}'`);
  assertStringIncludes(res.stderr, `expected='${FOOTER}'`);
  assertStringIncludes(res.stderr, `actual_last_line='${FOOTER}'`);
  assertStringIncludes(res.stderr, "footer check: PASS");
});

Deno.test("every footer check logs the model, expected footer and actual suffix — on FAIL", async () => {
  const res = await runFooterCheck("## Summary\n- opened by hand", MODEL);
  assertStringIncludes(res.stderr, `model='${MODEL}'`);
  assertStringIncludes(res.stderr, "forced_author='<unset>'");
  assertStringIncludes(res.stderr, `expected='${FOOTER}'`);
  assertStringIncludes(res.stderr, "actual_last_line='- opened by hand'");
  assertStringIncludes(res.stderr, "footer check: FAIL");
});

// --- the forced author and the expected footer share one derivation --------

Deno.test("FORCED_PR_AUTHOR is derived, never the raw --model string", async () => {
  // The two must come from the same function; a regression that re-introduced
  // `export FORCED_PR_AUTHOR="agy — $m"` would put them back out of sync.
  const script = await Deno.readTextFile(SCRIPT_PATH);
  assertStringIncludes(script, 'FORCED_PR_AUTHOR="$(pr_author_for_model "$m")"');
  assertStringIncludes(script, 'expected="🤖 Work by $(pr_author_for_model "$model")"');
  if (/FORCED_PR_AUTHOR="agy — \$m"/.test(script)) {
    throw new Error("FORCED_PR_AUTHOR is being set from the raw model string again");
  }
});

Deno.test("create-draft-pr.sh --check-author is a read-only probe of the real roster", async () => {
  assertEquals(await rosterAccepts("Claude Code — Claude Opus"), true);
  assertEquals(await rosterAccepts("Claude Code — Some Model That Does Not Exist"), false);
});
