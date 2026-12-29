// manifest.test.ts — web-jam-tools#233
//
// test/skills_validation.test.ts iterates skills/*/ dynamically and only
// asserts `length > 0`, so deleting a skill directory passes CI silently;
// hooks/ has no set-guard at all, so deleting or silently adding an
// unlisted hook script also passes CI silently. This test pins the exact
// expected set of both skill directories and hook scripts, and fails on
// ANY drift in either direction: a MISSING entry (accidental deletion) or
// an UNLISTED EXTRA (silent addition).
//
// The pinned lists below are the source of truth. If you deliberately add,
// rename, or remove a skill directory or hook script, update the matching
// list in THIS file as part of that change — that is the point of the
// guard, not an oversight to work around.

import { assert } from "@std/assert";
import {
  extractDirectCommandHookScripts,
  getGitTrackedModes,
} from "../hooks/lib/direct_hook_commands.ts";
import { readLocalInstallerContent } from "../hooks/lib/check_hook_install_drift.ts";

const SKILLS_DIR = new URL("../skills/", import.meta.url).pathname;
const HOOKS_DIR = new URL("../hooks/", import.meta.url).pathname;
const REPO_DIR = new URL("../", import.meta.url).pathname;

// Pinned set of skills/*/ directory names. Update deliberately.
const EXPECTED_SKILL_DIRS = [
  "accounting",
  "backlog-groom",
  "book-gig",
  // web-jam-tools#1271: sourced public organization reports for the three research uses.
  "business-research",
  "clc",
  "delegate",
  "design-issue",
  "director",
  "draft-pr",
  "drive-cleanup",
  "file-issue",
  "fix-labels",
  // web-jam-tools#1337: fix one pull request on the model set in the terminal, one push.
  "fix-pr",
  "handle-gmails",
  "memory-cleanup",
  "pr-review",
  "sheet-music",
  "venue-mining",
  "work-issue",
];

// Pinned set of hooks/*.sh filenames. Update deliberately.
const EXPECTED_HOOK_SCRIPTS = [
  // The translation shim (web-jam-tools#432) — registered by
  // scripts/install-hooks.sh once per (matcher, hook) pair on the agy
  // surface only. Normalizes agy's payload, enforces the matcher itself,
  // runs the target hook unmodified, and translates its verdict into agy's
  // own decision:"deny" veto form.
  "agy-hook-shim.sh",
  // agy-native in-session model guard (web-jam-tools#432 scope item 7) —
  // denies a non-Flash model chosen mid-session via agy's `modelName`
  // payload field, agy-only (Claude Code carries no such field).
  "agy-model-guard.sh",
  // PreToolUse hook (web-jam-tools#1319) — rewrites run_command terminal commands
  // into calls of scripts/agy-skill-run.sh when a skill run is open.
  "agy-skill-run-hook.sh",
  "backlog-groom-reminder.sh",
  "backup-refusal-reminder.sh",
  // SessionStart reminder (web-jam-tools#1690) — reminds of Web Jam LLC
  // deadlines due within 30 days.
  "business-deadline-reminder.sh",
  // Unconditional send/delete fence for Gmail on the agy surface
  // (web-jam-tools#432 scope item 3) — agy-only.
  "block-agy-gmail-send-delete.sh",
  // Codex-only hosted Gmail safety adapter.
  "block-codex-gmail-write.sh",
  "block-agy-non-flash-model.sh",
  // PreToolUse guard (web-jam-tools#1021) — prevents unauthorized HTTP mutations
  // against the production backend and enforces venue-mining skill boundaries.
  "block-backend-mutation.sh",
  // PreToolUse guard (web-jam-tools#1819) — refuses a git command that changes
  // the web-jam-tools canonical clone's checkout or history on Claude Code and Codex.
  "block-canonical-clone-change.sh",
  "block-dangerous-git-deploy.sh",
  "block-human-only-credentials.sh",
  "block-irreversible-operations.sh",
  // PreToolUse guard (web-jam-tools#511) — denies Write/Edit/NotebookEdit
  // to paths outside the repository working tree.
  "block-out-of-tree-write.sh",
  // PreToolUse guard (web-jam-tools#1141) — refuses shell command naming any
  // of the 16 private Dropbox folders.
  "block-private-folder-read.sh",
  // PreToolUse guard (web-jam-tools#1860) — refuses an agent read of a file
  // holding a Social Security, card, routing or bank account number.
  "block-personal-numbers-read.sh",
  // UserPromptSubmit / agy PreInvocation check (web-jam-tools#1861) — refuses a
  // typed message holding one of those numbers before the model sees it.
  "block-personal-numbers-prompt.sh",
  // PreToolUse guard (web-jam-tools#1580) — refuses changing existing production
  // media or removing/moving lead-sheet documents in ~/Dropbox/joshandmariamusic.
  "block-production-media-change.sh",
  // PreToolUse guard (web-jam-tools#685) — denies the four raw `gh` write
  // verbs (gh pr review/comment, gh issue comment/edit) so a dispatched
  // reviewing subagent can only reach them through the guarded
  // scripts/gh-write/* `deno task` commands.
  "block-raw-gh-write.sh",
  "block-secret-dumps.sh",
  // PreToolUse guard (web-jam-tools#304) — blocks a Bash command that
  // carries a credential-shaped LITERAL, before it can be approved and
  // persisted verbatim into permissions.allow.
  "block-secret-literals.sh",
  // PreToolUse workflow guard (web-jam-tools#1892) — refuses tool calls
  // emitted after an unanswered prose question in the current turn across agy,
  // Codex, and Claude Code.
  "block-tool-after-question.sh",
  "codex-permission-alert.sh",
  // PreToolUse hook on the `Agent` tool (web-jam-tools#708) — at most two
  // Anthropic-billed subagents run at once; a third launch is refused and queued,
  // and an agent-selected or fork-inherited Fable launch is refused. Claude Code only.
  "cap-concurrent-subagents.sh",
  // PreToolUse guard (web-jam-tools#1056) — checks issue citations in bodies
  // written to GitHub via CLI and MCP.
  "check-issue-citation-on-write.sh",
  // Codex-only SessionStart check — Codex owns REAPER startup policy.
  "codex-reaper-startup-check.sh",
  "feature-branch-guard.sh",
  "fmt-push-guard.sh",
  "gh-api-guard.sh",
  "haiku-only-gmail-gate.sh",
  // SessionStart reminder (web-jam-tools#664) — reports when installed hooks
  // are behind origin/dev, registered at a dead path, or unregistered.
  "hook-install-drift-reminder.sh",
  "notes-sync-reminder.sh",
  // PreToolUse gate (web-jam-tools#641) — refuses repository code writes
  // attempted directly by an Opus main session without explicit grant.
  "opus-delegation-gate.sh",
  // SessionStart reminder (web-jam-tools#784) — reports when settings.local.json
  // contains over-broad allow rules with non-trailing wildcards.
  "permission-wildcard-drift-reminder.sh",
  // SessionEnd hook (web-jam-tools#818) — prunes offending permission allow rules
  // on session end so a live session's flush cannot re-clobber them.
  "prune-permission-allows-on-session-end.sh",
  // PostToolUse hook (web-jam-tools#1236) — regenerates MEMORY.md on writes into
  // the memory folder.
  "regenerate-memory-index.sh",
  // Stop hook (web-jam-tools#531) — BLOCKING: rejects a message with more
  // than one open question, a question that isn't the last thing in the
  // message, or a safety-critical finding buried outside the final section.
  "require-clear-communication.sh",
  // Stop hook (web-jam-tools#311) — BLOCKING: rejects a message that cites
  // an issue/PR without its title (repo#number "title").
  "require-issue-citation-titles.sh",
  "require-model-label-on-issue-create.sh",
  // PreToolUse guard (web-jam-tools#502) — reads the plan-gate approval
  // token and ALLOWs an issue_write/sub_issue_write call Josh already
  // approved, or DENYs one he did not, instead of prompting either way.
  "require-approval-token-on-issue-write.sh",
  // PostToolUse output scanner (web-jam-tools#272) — the first non-PreToolUse
  // guard here, and the only one that inspects output rather than commands.
  "scan-output-for-secrets.sh",
  "semver-push-reminder.sh",
  // SubagentStart and SubagentStop hooks (web-jam-tools#708) — keep the
  // running-subagent list the cap counts. Claude Code only.
  "track-subagent-start.sh",
  "track-subagent-stop.sh",
];

function listSkillDirs(): string[] {
  const dirs: string[] = [];
  for (const entry of Deno.readDirSync(SKILLS_DIR)) {
    if (entry.isDirectory) dirs.push(entry.name);
  }
  return dirs;
}

function listHookScripts(): string[] {
  const files: string[] = [];
  for (const entry of Deno.readDirSync(HOOKS_DIR)) {
    if (entry.isFile && entry.name.endsWith(".sh")) files.push(entry.name);
  }
  return files;
}

/**
 * Assert that `actual` and `expected` contain exactly the same names
 * (order-independent). On mismatch, reports missing (present in expected,
 * absent in actual — i.e. accidentally deleted) and unexpected (present in
 * actual, absent in expected — i.e. silently added but not pinned) names
 * separately, plus a reminder to update the manifest deliberately.
 */
function assertExactSet(actual: string[], expected: string[], label: string) {
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);

  const missing = expected.filter((name) => !actualSet.has(name));
  const unexpected = actual.filter((name) => !expectedSet.has(name));

  assert(
    missing.length === 0 && unexpected.length === 0,
    `${label} drifted from the pinned manifest in test/manifest.test.ts.\n` +
      `  missing (expected but not found — check for accidental deletion): ${
        missing.length ? missing.join(", ") : "(none)"
      }\n` +
      `  unexpected (found but not pinned — check for silent/unlisted addition): ${
        unexpected.length ? unexpected.join(", ") : "(none)"
      }\n` +
      `  If this change is intentional, update the pinned list in test/manifest.test.ts DELIBERATELY.`,
  );
}

Deno.test("skills/ directory set exactly matches the pinned manifest", () => {
  assertExactSet(listSkillDirs(), EXPECTED_SKILL_DIRS, "skills/*/ directories");
});

Deno.test("hooks/*.sh file set exactly matches the pinned manifest", () => {
  assertExactSet(listHookScripts(), EXPECTED_HOOK_SCRIPTS, "hooks/*.sh files");
});

// web-jam-tools#285 — a hook could ship with no behaviour test and the gate
// stayed green (hooks/block-dangerous-git-deploy.sh ran unguarded for six
// weeks with zero tests). This asserts every hooks/*.sh has a corresponding
// test/<hook_name_underscored>_hook.test.ts, the convention the five hooks
// tested before #285 already follow. Hooks are enumerated dynamically via
// listHookScripts() (not a hardcoded list) so this assertion needs no edit
// when a hook is added/removed elsewhere — it only cares that whatever is on
// disk right now has a matching test file.

function expectedTestFileFor(hookScript: string): string {
  const base = hookScript.replace(/\.sh$/, "").replace(/-/g, "_");
  return `${base}_hook.test.ts`;
}

function testFileExists(name: string): boolean {
  try {
    Deno.statSync(new URL(`./${name}`, import.meta.url));
    return true;
  } catch {
    return false;
  }
}

Deno.test("every hooks/*.sh has a corresponding behaviour test", () => {
  const missing = listHookScripts()
    .map((hook) => ({ hook, testFile: expectedTestFileFor(hook) }))
    .filter(({ testFile }) => !testFileExists(testFile))
    .map(({ hook, testFile }) => `  hooks/${hook} -> expected test/${testFile} (missing)`);

  assert(
    missing.length === 0,
    "Every hooks/*.sh needs a behaviour test named test/<hook_name_underscored>_hook.test.ts " +
      "(web-jam-tools#285 — a hook shipped with no test and the gate stayed green).\n" +
      missing.join("\n") +
      "\n  See test/block_agy_non_flash_model_hook.test.ts for the established pattern.",
  );
});

// web-jam-tools#683 — a hook script registered as a direct command (in Claude Code
// settings.json or agy hooks.json) requires the executable bit (100755) in git.
// When checked out or symlinked into live hook paths (~/.claude/hooks/), a 100644
// mode causes tool execution to fail with permission denied (exit 126).
// Scripts invoked via `bash <path>` (e.g. agy targets) or Deno modules (hooks/lib/*.ts)
// do not require 100755 and remain 100644.

Deno.test(
  "every hook script registered as a direct command is tracked 100755 in git",
  async () => {
    const installerContent = readLocalInstallerContent(REPO_DIR);
    const directHookScripts = extractDirectCommandHookScripts(installerContent);
    // Codex's dedicated registration uses a stable path and WJT_SURFACE env
    // assignment, outside the Claude/agy arrays parsed by that helper.
    directHookScripts.add("codex-reaper-startup-check.sh");
    directHookScripts.add("block-codex-gmail-write.sh");
    const trackedModes = await getGitTrackedModes(REPO_DIR);

    const nonExecutable: string[] = [];
    for (const hookName of directHookScripts) {
      const mode = trackedModes.get(hookName);
      if (mode !== "100755") {
        nonExecutable.push(
          `  hooks/${hookName} is tracked as ${mode ?? "untracked"} in git (expected 100755)`,
        );
      }
    }

    assert(
      nonExecutable.length === 0,
      "Every hook script registered as a direct command (in Claude Code settings.json " +
        "or agy hooks.json) must be tracked as executable (100755) in git (web-jam-tools#683).\n" +
        nonExecutable.join("\n") +
        "\n  Run `git update-index --chmod=+x <file>` to fix.",
    );
  },
);
