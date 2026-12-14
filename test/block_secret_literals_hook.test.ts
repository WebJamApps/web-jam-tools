// block_secret_literals_hook.test.ts — web-jam-tools#304
//
// Exercises hooks/block-secret-literals.sh end-to-end by shelling out to it
// (Deno.Command) with mocked PreToolUse JSON on stdin, the same shape Claude
// Code's hook runner feeds it.
//
// This hook closes the gap left by the two existing secret guards: approving
// a Bash command containing a literal secret (e.g. `export
// GEMINI_API_KEY="<key>"`) persists the ENTIRE command string, secret
// included, into permissions.allow in ~/.claude/settings.json — permanently
// and in plaintext. scan-output-for-secrets.sh (PostToolUse) never sees it
// because `export` prints nothing; block-secret-dumps.sh (PreToolUse) only
// blocks READING a known secret FILE, not a literal passed as an argument.
//
// Every credential string below is SYNTHETIC, assembled at runtime via string
// concatenation — never a complete credential-shaped literal at rest in this
// file — so this file itself is never mistaken for a leak by the existing
// PostToolUse output scanner or any secret-scanning CI step.

import { assertEquals } from "@std/assert";
import { urlQueryCases } from "./support/credential_url_cases.ts";
import { variedFakeBody } from "./support/varied_fake_value.ts";

const SCRIPT_PATH = new URL("../hooks/block-secret-literals.sh", import.meta.url).pathname;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runHook(command: string, surface = "claude"): Promise<RunResult> {
  const input = JSON.stringify(
    surface === "agy"
      ? { toolCall: { name: "run_command", args: { CommandLine: command } } }
      : { tool_name: "Bash", tool_input: { command } },
  );
  const shim = new URL("../hooks/agy-hook-shim.sh", import.meta.url).pathname;
  const cmd = new Deno.Command("bash", {
    args: surface === "agy" ? [shim, "PreToolUse", btoa("Bash"), SCRIPT_PATH] : [SCRIPT_PATH],
    env: { WJT_SURFACE: surface, AGY_HOOK_RECORD_PATH: "off" },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  const decoder = new TextDecoder();
  return { code, stdout: decoder.decode(stdout), stderr: decoder.decode(stderr) };
}

function assertBlocked(stderr: string) {
  if (!stderr.includes("BLOCKED (secret-literal guard)")) {
    throw new Error(`expected BLOCKED message in stderr, got: ${stderr}`);
  }
  if (!stderr.includes("~/.bashrc")) {
    throw new Error(`expected the bashrc alternative to be named, got: ${stderr}`);
  }
}

// Fake values assembled at runtime so no complete credential-shaped literal
// sits in the repo. Bodies are VARIED (test/support/varied_fake_value.ts),
// not repeated characters — hooks/lib/detect_credential_literal.ts's
// synthetic-value heuristic would otherwise auto-suppress an 8+ run of the
// same character, defeating these "must be blocked" fixtures.
const FAKE = {
  google: "AIza" + variedFakeBody(35, 20),
  github: "ghp_" + variedFakeBody(36, 21),
  githubPat: "github_pat_" + variedFakeBody(22, 22),
  openai: "sk-" + variedFakeBody(32, 23),
  slack: "xoxb-" + variedFakeBody(12, 24),
  anthropic: "sk-ant-" + variedFakeBody(24, 25),
};

Deno.test("a clean command over 200 KB passes the secret-literal hook", async () => {
  const result = await runHook(`echo ${"a".repeat(205_000)}`);
  assertEquals(result.code, 0);
  assertEquals(result.stderr, "");
});

Deno.test("a synthetic token at the end of a command over 200 KB is blocked and not echoed", async () => {
  const result = await runHook(`echo ${"a".repeat(205_000)} ${FAKE.github}`);
  assertEquals(result.code, 2);
  assertEquals(result.stderr.includes("GitHub token"), true);
  assertEquals(result.stderr.includes(FAKE.github), false);
});

// --- the actual 2026-07-29 incident: export of a literal API key ---

Deno.test('export GEMINI_API_KEY="<literal>" is blocked (the actual 2026-07-29 incident)', async () => {
  const res = await runHook(`export GEMINI_API_KEY="${FAKE.google}"`);
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("export of an unquoted Google API key literal is blocked", async () => {
  const res = await runHook(`export GEMINI_API_KEY=${FAKE.google}`);
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

// --- vendor-specific credential shapes, anywhere in the command ---

Deno.test("a GitHub token literal anywhere in the command is blocked", async () => {
  const res = await runHook(`curl -H "Authorization: token ${FAKE.github}" https://api.github.com`); // webjam-fixture-ok
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("a GitHub fine-grained PAT literal is blocked", async () => {
  const res = await runHook(`export GH_TOKEN=${FAKE.githubPat}`);
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("an Anthropic API key literal is blocked", async () => {
  const res = await runHook(`export ANTHROPIC_API_KEY="${FAKE.anthropic}"`);
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("an OpenAI-style key literal is blocked", async () => {
  const res = await runHook(`export OPENAI_API_KEY="${FAKE.openai}"`);
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("a Slack token literal is blocked", async () => {
  const res = await runHook(`export SLACK_TOKEN="${FAKE.slack}"`);
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

// --- generic shape: export of a credential-named var with ANY literal RHS ---

Deno.test("export of a *_SECRET var with a plain-word literal is blocked (generic shape)", async () => {
  const res = await runHook(`export DB_PASSWORD=hunter2`); // webjam-fixture-ok
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

Deno.test("export of a *_TOKEN var with a quoted plain literal is blocked (generic shape)", async () => {
  const res = await runHook(`export SOME_TOKEN="not-a-real-shape-but-still-a-literal"`); // webjam-fixture-ok
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
});

// --- must NOT regress: ordinary exports of variable references / empty values ---

Deno.test("export FOO=$BAR is allowed (variable reference, not a literal)", async () => {
  const res = await runHook("export FOO=$BAR");
  assertEquals(res.code, 0, res.stderr);
});

Deno.test('export FOO="$BAR" is allowed (quoted variable reference)', async () => {
  const res = await runHook('export FOO="$BAR"');
  assertEquals(res.code, 0, res.stderr);
});

Deno.test('export FOO="" is allowed (empty value)', async () => {
  const res = await runHook('export FOO=""');
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("export of a non-credential-named variable with a literal is allowed", async () => {
  const res = await runHook("export NODE_ENV=production");
  assertEquals(res.code, 0, res.stderr);
});

// --- must NOT regress: a credential-NAMED var set from another variable ---

Deno.test(
  "export GEMINI_API_KEY=$SOME_VAR is allowed (credential-named var, but a variable reference)",
  async () => {
    const res = await runHook("export GEMINI_API_KEY=$SOME_VAR");
    assertEquals(res.code, 0, res.stderr);
  },
);

Deno.test(
  'export GEMINI_API_KEY="$SOME_VAR" is allowed (quoted variable reference)',
  async () => {
    const res = await runHook('export GEMINI_API_KEY="$SOME_VAR"');
    assertEquals(res.code, 0, res.stderr);
  },
);

Deno.test('export GEMINI_API_KEY="" is allowed (empty value, credential-named var)', async () => {
  const res = await runHook('export GEMINI_API_KEY=""');
  assertEquals(res.code, 0, res.stderr);
});

// --- unrelated commands pass through untouched ---

Deno.test("a command with no credential-shaped literal is allowed", async () => {
  const res = await runHook("ls -la src/");
  assertEquals(res.code, 0, res.stderr);
});

Deno.test("a git sha is not mistaken for a credential", async () => {
  const res = await runHook("git show 2992da92f1b0c4e8a7d6b5c4e3f2a1b0c9d8e7f6");
  assertEquals(res.code, 0, res.stderr);
});

// --- URL-embedded token and placeholder tests (web-jam-tools#434) ---

Deno.test("a curl command carrying a URL query token literal is blocked with safe alternative message", async () => {
  const res = await runHook(
    `curl "https://circleci.com/api/v1.1/project/github/foo/bar/123?token=${FAKE.google}"`,
  );
  assertEquals(res.code, 2);
  assertBlocked(res.stderr);
  if (!res.stderr.includes('don\'t "always allow" URLs carrying embedded credentials')) {
    throw new Error(`expected URL safe alternative message in stderr, got: ${res.stderr}`);
  }
});

Deno.test("a curl command carrying a placeholder query token (e.g. token=<token> or token=...) is allowed", async () => {
  const res1 = await runHook('curl "https://example.com/api?token=<token>"');
  assertEquals(res1.code, 0, res1.stderr);

  const res2 = await runHook('curl "https://example.com/api?token=..."');
  assertEquals(res2.code, 0, res2.stderr);

  const res3 = await runHook('curl "https://example.com/api?token=YOUR_TOKEN_HERE"');
  assertEquals(res3.code, 0, res3.stderr);
});

Deno.test("PreToolUse checks URL query placeholders and literals on all three surfaces", async (t) => {
  for (const surface of ["claude", "agy", "codex"]) {
    for (const [label, input, expected] of urlQueryCases) {
      await t.step(surface + " " + label, async () => {
        const result = await runHook("echo " + input, surface);
        const blocked = expected !== null;
        let diagnostic = result.stderr;
        if (surface === "agy") {
          assertEquals(result.code, 0);
          const reply = JSON.parse(result.stdout);
          assertEquals(reply.decision, blocked ? "deny" : "allow");
          diagnostic = reply.reason ?? "";
        } else {
          assertEquals(result.code, blocked ? 2 : 0);
        }
        assertEquals(expected === null ? diagnostic === "" : diagnostic.includes(expected), true);
        assertEquals((result.stdout + result.stderr).includes(input), false);
      });
    }
  }
});

// Literal rows from "The output scanner's header pattern" in the secret-guards design.
const shortHeaderFlag = "-H";
const exampleHeaderValue = variedFakeBody(20, 41);
const longHeaderFlag = "--header";
const helpFlag = "-h";

const headerCases = [
  [
    "authorization bearer",
    "curl " + shortHeaderFlag + ' "Authorization: Bearer ' + exampleHeaderValue +
    '" https://api.example.com/v1/items',
    true,
  ],
  [
    "API key",
    "curl " + longHeaderFlag + ' "X-Api-Key: ' + exampleHeaderValue +
    '" https://api.example.com/v1/items',
    true,
  ],
  [
    "lowercase API key",
    "curl " + longHeaderFlag + ' "x-api-key: ' + exampleHeaderValue +
    '" https://api.example.com/v1/items',
    true,
  ],
  [
    "proxy basic authorization",
    "curl " + shortHeaderFlag + ' "Proxy-Authorization: Basic ' + exampleHeaderValue +
    '" https://api.example.com/v1/items',
    true,
  ],
  [
    "custom API key scheme",
    "curl " + shortHeaderFlag + ' "X-Custom-Header: ApiKey ' + exampleHeaderValue +
    '" https://api.example.com/v1/items',
    true,
  ],
  [
    "GitHub authorization token",
    "gh api " + shortHeaderFlag + ' "Authorization: token ' + exampleHeaderValue +
    '" repos/WebJamApps/web-jam-tools',
    true,
  ],
  [
    "GitHub API version",
    "gh api " + shortHeaderFlag +
    ' "X-GitHub-Api-Version: 2026-03-10" repos/WebJamApps/web-jam-tools/issues/1702',
    false,
  ],
  [
    "piped GitHub API version request",
    "gh api -i " + shortHeaderFlag +
    " \"X-GitHub-Api-Version: 2026-03-10\" repos/WebJamApps/web-jam-tools/issues/1702 | grep -i '^HTTP'",
    false,
  ],
  [
    "GitHub Accept header",
    "gh api " + shortHeaderFlag +
    ' "Accept: application/vnd.github+json" repos/WebJamApps/web-jam-tools/issues',
    false,
  ],
  [
    "API version in a heredoc",
    "cat >> notes.md <<'EOF'\n- refused: a gh api call with " + shortHeaderFlag +
    ' "X-GitHub-Api-Version: 2026-03-10"\nEOF',
    false,
  ],
  ["CLI help", "deno task create-issue " + helpFlag, false],
  [
    "grep filename flag",
    "grep " + shortHeaderFlag + ' "permissions-allow-entries" notes.md',
    false,
  ],
  ["header split across lines", "curl " + helpFlag + "\nAuthorization-header-explainer", false],
  [
    "CORS preflight with origin",
    "curl -s -o /dev/null -D - -X OPTIONS https://www.web-jam.com/inquiry " + shortHeaderFlag +
    ' "Origin: https://web-jam.com" ' + shortHeaderFlag + ' "Access-Control-Request-Method: POST"',
    false,
  ],
  [
    "CORS preflight method",
    "curl -s -X OPTIONS https://www.web-jam.com/inquiry " + shortHeaderFlag +
    ' "Access-Control-Request-Method: POST"',
    false,
  ],
  [
    "language preference",
    "curl " + shortHeaderFlag + ' "Accept-Language: en-US" https://example.com',
    false,
  ],
  [
    "requested-with header",
    "curl " + shortHeaderFlag + ' "X-Requested-With: XMLHttpRequest" https://example.com',
    false,
  ],
  [
    "user agent",
    "curl " + shortHeaderFlag + ' "User-Agent: WebJamBot-HealthCheck" https://example.com',
    false,
  ],
  [
    "request ID",
    "curl " + shortHeaderFlag + ' "X-Request-Id: req-2026-11-21-001" https://example.com',
    false,
  ],
  [
    "cache control",
    "curl " + shortHeaderFlag + ' "Cache-Control: no-cache-must-revalidate" https://example.com',
    false,
  ],
  [
    "idempotency key",
    "curl " + shortHeaderFlag +
    ' "Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000" https://example.com',
    false,
  ],
  [
    "CORS credentials boolean",
    "curl " + shortHeaderFlag + ' "Access-Control-Allow-Credentials: true" https://example.com',
    false,
  ],
  [
    "cache setting",
    "curl " + shortHeaderFlag + ' "X-Bypass-Cache: enabled-always" https://example.com',
    false,
  ],
  [
    "authorization variable",
    "curl " + shortHeaderFlag + ' "Authorization: Bearer $TOKEN" https://example.com',
    false,
  ],
  [
    "braced authorization variable",
    "curl " + shortHeaderFlag + ' "Authorization: Bearer ${GH_TOKEN}" https://example.com',
    false,
  ],
  [
    "API key variable",
    "curl " + shortHeaderFlag + ' "X-Api-Key: $API_KEY" https://example.com',
    false,
  ],
  [
    "authorization placeholder",
    "curl " + shortHeaderFlag + ' "Authorization: Bearer <token>" https://example.com',
    false,
  ],
] as const;

for (const [name, input, blocked] of headerCases) {
  Deno.test(`header pattern: ${name}`, async () => {
    const result = await runHook(input);
    assertEquals(result.code, blocked ? 2 : 0);
    if (blocked) assertBlocked(result.stderr);
  });
}
