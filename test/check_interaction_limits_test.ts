// test/check_interaction_limits_test.ts — web-jam-tools#2075
//
// Covers all 12 literal cases in "Closed literal case list for `check_interaction_limits.ts`"
// from ~/Dropbox/web-jam-llms/Access_Controls/github-public-repo-spam-protection-design.md.

import { assert, assertEquals, assertFalse } from "@std/assert";
import {
  checkOrgInteractionLimits,
  evaluateInteractionLimits,
  RUNBOOK_PATH,
} from "../src/github-org/check_interaction_limits.ts";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const SCRIPT_PATH = `${REPO_ROOT}src/github-org/check_interaction_limits.ts`;
const FIXED_NOW = new Date("2026-12-07T12:00:00Z");

async function runSubprocess(envOverrides: Record<string, string>) {
  const syntheticToken = "synthetic_ghp_SECRET_CANARY_TOKEN_98765";
  const stubDir = await Deno.makeTempDir({ prefix: "check-limits-gh-stub-" });
  try {
    // Provide a stub `gh` on PATH so `--allow-run=gh` resolves cleanly in CI environments
    // without `gh` installed (preventing Deno's `Info Failed to resolve 'gh'` stderr notice)
    // and ensuring env-mocked subprocess tests never invoke the real `gh` CLI.
    const ghStub = `${stubDir}/gh`;
    await Deno.writeTextFile(
      ghStub,
      '#!/usr/bin/env bash\necho "unexpected gh invocation in mocked test" >&2\nexit 1\n',
    );
    await Deno.chmod(ghStub, 0o755);

    const existingPath = Deno.env.get("PATH") ?? "";
    const pathEnv = existingPath ? `${stubDir}:${existingPath}` : stubDir;
    const cmd = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-run=gh",
        "--allow-env=HOME,PATH,GH_TOKEN,GITHUB_TOKEN,GITHUB_ORG_LIMITS_TEST_JSON,GITHUB_ORG_LIMITS_MOCK_FAILURE,GITHUB_ORG_LIMITS_NOW",
        SCRIPT_PATH,
      ],
      env: {
        HOME: Deno.env.get("HOME") ?? "/tmp",
        PATH: pathEnv,
        GH_TOKEN: syntheticToken,
        GITHUB_TOKEN: syntheticToken,
        GITHUB_ORG_LIMITS_NOW: FIXED_NOW.toISOString(),
        ...envOverrides,
      },
      stdout: "piped",
      stderr: "piped",
    });
    const { code, stdout, stderr } = await cmd.output();
    const outStr = new TextDecoder().decode(stdout);
    const errStr = new TextDecoder().decode(stderr);

    assertFalse(outStr.includes(syntheticToken), "token must never appear in stdout");
    assertFalse(errStr.includes(syntheticToken), "token must never appear in stderr");

    return { code, outStr, errStr };
  } finally {
    await Deno.remove(stubDir, { recursive: true });
  }
}

Deno.test("Case 1: healthy collaborators_only far from expiry returns ok silently and exits 0", async () => {
  const payload =
    '{"limit":"collaborators_only","origin":"organization","expires_at":"2027-06-07T12:00:00Z"}';
  const warnings: string[] = [];
  const res = await checkOrgInteractionLimits({
    responseText: payload,
    now: FIXED_NOW,
    warn: (m) => warnings.push(m),
  });
  assertEquals(res.status, "ok");
  assertEquals(warnings.length, 0);

  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: payload });
  assertEquals(sub.code, 0);
  assertEquals(sub.outStr, "");
  assertEquals(sub.errStr, "");
});

Deno.test("Case 2: 14 days remaining returns warning naming expiry, 14 days remaining, and runbook", async () => {
  const payload =
    '{"limit":"collaborators_only","origin":"organization","expires_at":"2026-12-21T12:00:00Z"}';
  const res = evaluateInteractionLimits(payload, FIXED_NOW);
  assertEquals(res.status, "warning");
  assert(res.message?.includes("2026-12-21T12:00:00Z"));
  assert(res.message?.includes("14 days remaining"));
  assert(res.message?.includes(RUNBOOK_PATH));

  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: payload });
  assertEquals(sub.code, 0);
  assert(sub.errStr.includes("2026-12-21T12:00:00Z"), sub.errStr);
  assert(sub.errStr.includes("14 days remaining"), sub.errStr);
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 3: 1 day remaining returns warning using singular '1 day remaining' and runbook", async () => {
  const payload =
    '{"limit":"collaborators_only","origin":"organization","expires_at":"2026-12-08T12:00:00Z"}';
  const res = evaluateInteractionLimits(payload, FIXED_NOW);
  assertEquals(res.status, "warning");
  assert(res.message?.includes("1 day remaining"));
  assertFalse(res.message?.includes("1 days remaining") ?? false);
  assert(res.message?.includes(RUNBOOK_PATH));

  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: payload });
  assertEquals(sub.code, 0);
  assert(sub.errStr.includes("1 day remaining"), sub.errStr);
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 4: already expired returns warning naming expired date and runbook", async () => {
  const payload =
    '{"limit":"collaborators_only","origin":"organization","expires_at":"2026-12-06T12:00:00Z"}';
  const res = evaluateInteractionLimits(payload, FIXED_NOW);
  assertEquals(res.status, "warning");
  assert(res.message?.includes("expired on 2026-12-06T12:00:00Z"), res.message);
  assert(res.message?.includes(RUNBOOK_PATH));

  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: payload });
  assertEquals(sub.code, 0);
  assert(sub.errStr.includes("expired on 2026-12-06T12:00:00Z"), sub.errStr);
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 5: '{}' (no active limit) warns no limit is active and names runbook", async () => {
  assertEquals(evaluateInteractionLimits("{}", FIXED_NOW).status, "warning");
  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: "{}" });
  assertEquals(sub.code, 0);
  assert(sub.errStr.toLowerCase().includes("no github organization interaction limit is active"));
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 6: empty HTTP 200 body '' warns no limit is active and names runbook", async () => {
  assertEquals(evaluateInteractionLimits("", FIXED_NOW).status, "warning");
  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: "" });
  assertEquals(sub.code, 0);
  assert(sub.errStr.toLowerCase().includes("no github organization interaction limit is active"));
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 7: weaker limit 'existing_users' warns and names runbook", async () => {
  const payload =
    '{"limit":"existing_users","origin":"organization","expires_at":"2027-06-07T12:00:00Z"}';
  assertEquals(evaluateInteractionLimits(payload, FIXED_NOW).status, "warning");
  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: payload });
  assertEquals(sub.code, 0);
  assert(sub.errStr.includes("existing_users"), sub.errStr);
  assert(sub.errStr.includes("collaborators_only"), sub.errStr);
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 8: weaker limit 'contributors_only' warns and names runbook", async () => {
  const payload =
    '{"limit":"contributors_only","origin":"organization","expires_at":"2027-06-07T12:00:00Z"}';
  assertEquals(evaluateInteractionLimits(payload, FIXED_NOW).status, "warning");
  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: payload });
  assertEquals(sub.code, 0);
  assert(sub.errStr.includes("contributors_only"), sub.errStr);
  assert(sub.errStr.includes("collaborators_only"), sub.errStr);
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 9: unparseable expiry date warns naming 'not-a-date' and runbook", async () => {
  const payload =
    '{"limit":"collaborators_only","origin":"organization","expires_at":"not-a-date"}';
  assertEquals(evaluateInteractionLimits(payload, FIXED_NOW).status, "warning");
  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: payload });
  assertEquals(sub.code, 0);
  assert(sub.errStr.includes("not-a-date"), sub.errStr);
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 10: missing expires_at field warns missing expiry date and names runbook", async () => {
  const payload = '{"limit":"collaborators_only","origin":"organization"}';
  assertEquals(evaluateInteractionLimits(payload, FIXED_NOW).status, "warning");
  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: payload });
  assertEquals(sub.code, 0);
  assert(sub.errStr.toLowerCase().includes("missing expiry date"), sub.errStr);
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 11: malformed JSON 'not-json' returns error status, warns stderr, and exits 0", async () => {
  const warnings: string[] = [];
  const res = await checkOrgInteractionLimits({
    responseText: "not-json",
    now: FIXED_NOW,
    warn: (m) => warnings.push(m),
  });
  assertEquals(res.status, "error");
  assertEquals(warnings.length, 1);
  assert(warnings[0].toLowerCase().includes("could not parse"), warnings[0]);
  assert(warnings[0].includes(RUNBOOK_PATH), warnings[0]);

  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_TEST_JSON: "not-json" });
  assertEquals(sub.code, 0);
  assert(sub.errStr.toLowerCase().includes("could not parse"), sub.errStr);
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});

Deno.test("Case 12: non-zero gh exit or mock failure returns error, notes Organization Administration: Read, names runbook, exits 0", async () => {
  const warnings: string[] = [];
  const res = await checkOrgInteractionLimits({
    runCmd: () => Promise.resolve({ code: 1, stdout: "", stderr: "HTTP 403" }),
    now: FIXED_NOW,
    warn: (m) => warnings.push(m),
  });
  assertEquals(res.status, "error");
  assertEquals(warnings.length, 1);
  assert(warnings[0].toLowerCase().includes("could not check"), warnings[0]);
  assert(warnings[0].includes("Organization Administration: Read"), warnings[0]);
  assert(warnings[0].includes(RUNBOOK_PATH), warnings[0]);

  const sub = await runSubprocess({ GITHUB_ORG_LIMITS_MOCK_FAILURE: "1" });
  assertEquals(sub.code, 0);
  assert(sub.errStr.toLowerCase().includes("could not check"), sub.errStr);
  assert(sub.errStr.includes("Organization Administration: Read"), sub.errStr);
  assert(sub.errStr.includes(RUNBOOK_PATH), sub.errStr);
});
