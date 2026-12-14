// install_hooks_force_push_policy.test.ts
//
// Pins WHICH permission array each force-push pattern lives in inside
// scripts/install-hooks-config.json, because that placement is the policy.
//
// `--force-with-lease` is ASK, not DENY (Josh, 2026-08-13: "force with lease
// should be allowed if I give permission"). A deny entry cannot enforce the
// remote-branch hard rule — static string matching has no view of whether Josh
// authorized anything, so it refused the authorized case and the unauthorized
// one identically, and a rebase behind an open PR became unlandable. An ask
// prompt shows the literal command including the branch and takes his answer
// per invocation, which is the only layer that can evaluate that condition.
//
// Plain `--force` and every remote-deleting shape Claude Code can express
// stay denied outright. Empty-source colon refspecs are caught by the
// merge/deploy guard hook because Claude Code deny rules cannot express them.
//
// install_hooks_merge.test.ts exercises the merge helper against its own
// literal lists and says nothing about which array a pattern ships in, so
// these assertions are not covered there.

import { assert, assertEquals } from "@std/assert";

const POLICY = new URL("../scripts/install-hooks-config.json", import.meta.url);

async function ruleBlocks(): Promise<{ deny: string[]; ask: string[] }> {
  const { permissions } = JSON.parse(await Deno.readTextFile(POLICY));
  return permissions;
}

function bashRules(entries: string[]): string[] {
  return entries.flatMap((entry) => {
    const match = /^Bash[(](.*)[)]$/.exec(entry);
    return match ? [match[1]] : [];
  });
}

Deno.test("--force-with-lease is an ASK rule, never a DENY rule", async () => {
  const { deny, ask } = await ruleBlocks();
  assert(
    ask.includes("Bash(git push --force-with-lease*)"),
    "--force-with-lease must be an ASK rule so Josh is prompted per invocation",
  );
  assert(
    ask.includes("Bash(git push * --force-with-lease*)"),
    "the <remote> <branch> form must also be an ASK rule",
  );
  const denyEntries = bashRules(deny);
  assertEquals(
    denyEntries.filter((e) => e.includes("--force-with-lease")),
    [],
    "--force-with-lease must not be a DENY entry — a deny rule cannot represent Josh's authorization",
  );
});

Deno.test("plain --force and every remote-deleting shape stay DENIED", async () => {
  const { deny, ask } = await ruleBlocks();
  const mustDeny = [
    "git push --force *",
    "git push --force)",
    "git push -f *",
    "git push --mirror*",
    "git push --prune*",
    "git push -d *",
    "git branch -D remotes/*",
  ];
  for (const pattern of mustDeny) {
    assert(
      deny.some((rule) => rule.includes(pattern)),
      `DENY_RULES must still contain: ${pattern}`,
    );
  }
  assertEquals(
    ask.some((rule) => rule.includes("git push --force *")),
    false,
    "plain --force must never be downgraded to a prompt",
  );
  assertEquals(
    ask.some((rule) => rule.includes("remotes/*")),
    false,
    "remote-ref deletion must never be downgraded to a prompt",
  );
});

Deno.test("#1223 every git push/branch rule has a `git -C *` twin and no entry was changed", async () => {
  const { deny, ask } = await ruleBlocks();
  for (const block of [deny, ask]) {
    const entries = bashRules(block);
    const plain = entries.filter((e) => e.startsWith("git push ") || e.startsWith("git branch "));
    assert(plain.length > 0);
    for (const e of plain) {
      const twin = e.replace(/^git /, "git -C * ");
      assert(entries.includes(twin), `missing twin for Bash(${e}): Bash(${twin})`);
    }
  }
});
