// install_hooks_script.test.ts — web-jam-tools#273
//
// Exercises scripts/install-hooks.sh itself (the --hooks-dir override and the
// git-worktree refusal guard) — unlike install_hooks_merge.test.ts, which
// deliberately stays away from this script's symlink step because, before
// #273, there was no way to run it without repointing the live
// ~/.claude/hooks symlinks.
//
// Every invocation in this file is sandboxed so the real ~/.claude is never
// touched:
//   - the override test passes both --hooks-dir and --settings-path pointing
//     at temp dirs — exactly the shape web-jam-tools#273 asks for;
//   - the default-destination and worktree-refusal tests below exist to
//     exercise the NO-OVERRIDE code path (that's the whole point of both —
//     see acceptance criteria on #273), so they cannot also pass
//     --hooks-dir. Instead they redirect the subprocess's HOME env var to a
//     scratch directory, so "$HOME/.claude/hooks" never resolves to a real
//     path even though --hooks-dir is intentionally omitted. This is a
//     deliberate, disclosed deviation from "always pass both flags" — see
//     the PR description.
//   - the worktree-refusal test additionally builds a throwaway git repo +
//     linked worktree under a temp dir (never the real web-jam-tools
//     checkout) so the guard's git-worktree detection is exercised
//     deterministically, regardless of whether this suite happens to be run
//     from a worktree itself.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { variedFakeBody } from "./support/varied_fake_value.ts";
import { mapAgyToolName, matcherMatches } from "../hooks/lib/agy_hook_shim.ts";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const INSTALL_SCRIPT = `${REPO_ROOT}scripts/install-hooks.sh`;
const MERGE_SCRIPT = `${REPO_ROOT}scripts/merge-hooks-into-settings.ts`;
const MERGE_CODEX_SCRIPT = `${REPO_ROOT}scripts/merge-codex-reaper-hook.ts`;
const MERGE_AGENTS_MD_SCRIPT = `${REPO_ROOT}scripts/merge-agents-md-pointer.ts`;
const STATUS_LINE_SCRIPT = `${REPO_ROOT}scripts/statusline.sh`;
const AGENT_ALERT_SCRIPT = `${REPO_ROOT}scripts/agent-alert.sh`;
const AGY_PROMPT_WATCH_SCRIPT = `${REPO_ROOT}scripts/agy-prompt-watch.sh`;
const AGY_SKILL_RUN_SCRIPT = `${REPO_ROOT}scripts/agy-skill-run.sh`;
const HOOKS_SRC_DIR = `${REPO_ROOT}hooks`;
const SAFETY_RULES_SRC = `${REPO_ROOT}docs/safety-rules.md`;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(
  cmd: string,
  args: string[],
  env?: Record<string, string>,
  stdinText?: string,
): Promise<RunResult> {
  const command = new Deno.Command(cmd, {
    args,
    stdin: stdinText !== undefined ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
    // Never inherit real Codex config overrides into an installer fixture.
    env: {
      ...Deno.env.toObject(),
      CODEX_HOME: "",
      CODEX_HOOKS_PATH: "",
      PATH: `${Deno.execPath().slice(0, Deno.execPath().lastIndexOf("/"))}:/usr/bin:/bin`,
      ...env,
    },
  });

  if (stdinText !== undefined) {
    const child = command.spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdinText));
    await writer.close();
    const { code, stdout, stderr } = await child.output();
    return {
      code,
      stdout: new TextDecoder().decode(stdout),
      stderr: new TextDecoder().decode(stderr),
    };
  }
  const { code, stdout, stderr } = await command.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

function shHookNames(): string[] {
  return [...Deno.readDirSync(HOOKS_SRC_DIR)]
    .filter((e) => e.isFile && e.name.endsWith(".sh"))
    .map((e) => e.name)
    .sort();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

// --- --hooks-dir + --settings-path: writes nothing outside those paths ---

Deno.test("install-hooks.sh --hooks-dir + --settings-path writes only inside those paths", async () => {
  const hooksDir = await Deno.makeTempDir();
  const settingsDir = await Deno.makeTempDir();
  const settingsPath = `${settingsDir}/settings.json`;
  try {
    // Start with the old matcher on both surfaces to prove an upgrade replaces it.
    await Deno.writeTextFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: "Edit|Write",
            hooks: [{ type: "command", command: "$HOME/.claude/hooks/feature-branch-guard.sh" }],
          }],
        },
      }),
    );
    await Deno.writeTextFile(
      `${settingsDir}/hooks.json`,
      JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: ".*",
            hooks: [{
              type: "command",
              command: `$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${
                btoa("Edit|Write")
              } $HOME/.claude/hooks/feature-branch-guard.sh`,
            }],
          }],
        },
      }),
    );
    const res = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
    ]);
    assertEquals(res.code, 0, res.stdout + res.stderr);

    const linked = [...Deno.readDirSync(hooksDir)].map((e) => e.name).sort();
    // web-jam-tools#691: statusline.sh is symlinked into the same hooks
    // destination as the *.sh hooks (so it gets a stable installed path),
    // but it is NOT a hook and must never appear in shHookNames() (which
    // only lists hooks/*.sh) or be picked up by the hook-registration loops.
    assertEquals(
      linked,
      [
        ...shHookNames(),
        "agent-alert.sh",
        "agy-prompt-watch.sh",
        "agy-skill-run.sh",
        "statusline.sh",
      ].sort(),
    );
    for (const name of linked) {
      const info = await Deno.lstat(`${hooksDir}/${name}`);
      assert(info.isSymlink, `${name} should be a symlink`);
    }

    const settings = JSON.parse(await Deno.readTextFile(settingsPath));
    assertEquals(settings.modelSettings, { "claude-haiku-5-5": { effortLevel: "high" } });
    assert(settings.hooks.SessionStart.length > 0);
    assert(settings.hooks.SessionEnd.length > 0);
    assertEquals(
      settings.hooks.SessionEnd[0].hooks[0].command,
      "$HOME/.claude/hooks/prune-permission-allows-on-session-end.sh",
    );
    assert(settings.hooks.PreToolUse.length > 0);
    // web-jam-tools#308: DENY_RULES land in permissions.deny too.
    assert(Array.isArray(settings.permissions?.deny) && settings.permissions.deny.length > 0);
    assert(
      settings.permissions.deny.includes("Bash(git push --delete *)"),
      "expected the git push --delete deny pattern to be present",
    );

    // web-jam-tools#691: the registered statusLine command is the STABLE
    // installed path under the (sandboxed) hooks destination, never a
    // $REPO_DIR-relative working-tree path — and the file actually exists
    // there after the run.
    assertEquals(settings.statusLine, {
      type: "command",
      command: `${hooksDir}/statusline.sh`,
    });
    assert(
      await pathExists(`${hooksDir}/statusline.sh`),
      "expected statusline.sh to be installed at the stable hooksDir path",
    );

    // web-jam-tools#345: agy hooks.json is also created and populated
    const agyHooksPath = `${settingsDir}/hooks.json`;
    const agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
    assert(agyHooks.hooks.PreToolUse.length > 0, "expected PreToolUse in agy hooks.json");
    assert(agyHooks.hooks.PostToolUse.length > 0, "expected PostToolUse in agy hooks.json");
    assertEquals(agyHooks.hooks.Stop, [
      { type: "command", command: "$HOME/.claude/hooks/agent-alert.sh agy finished" },
    ]);
    // web-jam-tools#1212: agy-prompt-watch.sh is registered under matcher ".*"
    const preToolHooks = agyHooks.hooks.PreToolUse.flatMap(
      (e: { hooks?: Array<{ command?: string }> }) => e.hooks ?? [],
    );
    assert(
      preToolHooks.some(
        (h: { command?: string }) => h.command === "$HOME/.claude/hooks/agy-prompt-watch.sh",
      ),
      "expected $HOME/.claude/hooks/agy-prompt-watch.sh in agy PreToolUse hooks",
    );
    // web-jam-tools#1320: agy-skill-run-hook.sh is registered under matcher ".*" and is LAST
    assert(
      preToolHooks.some(
        (h: { command?: string }) => h.command === "$HOME/.claude/hooks/agy-skill-run-hook.sh",
      ),
      "expected $HOME/.claude/hooks/agy-skill-run-hook.sh in agy PreToolUse hooks",
    );
    assertEquals(
      preToolHooks[preToolHooks.length - 1]?.command,
      "$HOME/.claude/hooks/agy-skill-run-hook.sh",
      "expected agy-skill-run-hook.sh to be the last PreToolUse hook",
    );
    // web-jam-tools#691: agy never gets a statusLine surface.
    assertEquals(agyHooks.statusLine, undefined);
    // web-jam-tools#705: agy has no permission-mode concept at all
    // (docs/agy-hooks.md), so it never gets a permissions.defaultMode entry
    // either — this installer never passes --default-mode to the
    // $AGY_HOOKS_PATH invocation.
    assertEquals(agyHooks.permissions?.defaultMode, undefined);
    // web-jam-tools#1240: agy never gets a skillOverrides surface.
    assertEquals(agyHooks.skillOverrides, undefined);
    assertEquals(agyHooks.modelSettings, undefined);
    // web-jam-tools#1240, web-jam-tools#1416: settings.json gets the 30 bundled skills set to name-only from limits.json
    const limits = JSON.parse(
      await Deno.readTextFile(`${REPO_ROOT}src/session-load/limits.json`),
    );
    assertEquals(
      Object.keys(settings.skillOverrides).sort(),
      [...limits.bundledSkills.skills].sort(),
    );
    for (const [k, v] of Object.entries(settings.skillOverrides)) {
      assertEquals(v, "name-only", `expected skillOverride ${k} to be name-only`);
    }

    // web-jam-tools#1036: agy filters hooks.json entries by testing the
    // registered matcher against its OWN native tool names (e.g.
    // `run_command`, not `Bash`), so a matcher registered as a Claude-shaped
    // value (e.g. "Bash", "Edit|Write") never matches and agy silently never
    // calls the shim for that entry. Every agy-side PreToolUse/PostToolUse
    // entry must therefore be registered under matcher ".*" — this is the
    // one assertion that fails if scripts/install-hooks.sh's agy_shim_arg()
    // regresses to registering the real Claude-shaped matcher instead.
    for (const entry of agyHooks.hooks.PreToolUse) {
      assertEquals(
        entry.matcher,
        ".*",
        `expected every agy PreToolUse entry's registration matcher to be ".*", got ${
          JSON.stringify(entry.matcher)
        }`,
      );
    }
    for (const entry of agyHooks.hooks.PostToolUse) {
      assertEquals(
        entry.matcher,
        ".*",
        `expected every agy PostToolUse entry's registration matcher to be ".*", got ${
          JSON.stringify(entry.matcher)
        }`,
      );
    }

    // The REAL matcher must still reach the shim, base64-encoded, as its
    // second CLI argument — matcherMatches()/mapAgyToolName() in
    // hooks/lib/agy_hook_shim.ts still enforce it per-call, unchanged by
    // this fix. block-secret-literals.sh is registered on the Claude side
    // under matcher "Bash" (see PRE_TOOL_USE_HOOKS in install-hooks.sh); its
    // shim-wrapped agy command must carry that same matcher, base64-encoded.
    const allAgyPreToolUseCmds: string[] = agyHooks.hooks.PreToolUse.flatMap(
      (entry: { hooks: Array<{ command: string }> }) => entry.hooks.map((h) => h.command),
    );
    const featureEntries = settings.hooks.PreToolUse.flatMap(
      (entry: { matcher: string; hooks: Array<{ command: string }> }) =>
        entry.hooks.filter((h) => h.command.endsWith("/feature-branch-guard.sh"))
          .map(() => entry.matcher),
    );
    assertEquals(featureEntries, ["Bash|Edit|Write"]);
    assertEquals(
      allAgyPreToolUseCmds.filter((c) => c.endsWith("/feature-branch-guard.sh")),
      [`$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${
        btoa("Bash|Edit|Write")
      } $HOME/.claude/hooks/feature-branch-guard.sh`],
    );
    const check = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--check",
    ]);
    assertEquals(check.code, 0, check.stdout + check.stderr);
    const secretLiteralsCmd = allAgyPreToolUseCmds.find((c) =>
      c.includes("block-secret-literals.sh")
    );
    assert(
      secretLiteralsCmd,
      "expected an agy-side shim-wrapped entry for block-secret-literals.sh",
    );
    assert(
      secretLiteralsCmd!.includes(btoa("Bash")),
      `expected the block-secret-literals.sh agy entry to carry base64("Bash") (${
        btoa("Bash")
      }) as its real matcher, got: ${secretLiteralsCmd}`,
    );

    const canonicalEntries = settings.hooks.PreToolUse.flatMap(
      (entry: { matcher: string; hooks: Array<{ command: string }> }) =>
        entry.hooks.filter((h) => h.command.endsWith("/block-canonical-clone-change.sh"))
          .map(() => entry.matcher),
    );
    assertEquals(canonicalEntries, ["Bash"]);
    assertEquals(
      allAgyPreToolUseCmds.filter((c) => c.endsWith("/block-canonical-clone-change.sh")),
      [`$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${
        btoa("Bash")
      } $HOME/.claude/hooks/block-canonical-clone-change.sh`],
    );

    const questionEntries = settings.hooks.PreToolUse.flatMap(
      (entry: { matcher: string; hooks: Array<{ command: string }> }) =>
        entry.hooks.filter((h) => h.command.endsWith("/block-tool-after-question.sh"))
          .map(() => entry.matcher),
    );
    assertEquals(questionEntries, [".*"]);
    assertEquals(
      allAgyPreToolUseCmds.filter((c) => c.endsWith("/block-tool-after-question.sh")),
      [`$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${
        btoa(".*")
      } $HOME/.claude/hooks/block-tool-after-question.sh`],
    );

    const claudePreToolUseCommands: string[] = settings.hooks.PreToolUse.flatMap(
      (entry: { hooks: Array<{ command: string }> }) => entry.hooks.map((h) => h.command),
    );
    const codexGmailFence = "block-codex-gmail-write.sh";
    assertEquals(
      claudePreToolUseCommands.some((command) => command.includes(codexGmailFence)),
      false,
    );
    assertEquals(allAgyPreToolUseCmds.some((command) => command.includes(codexGmailFence)), false);
    assertEquals(
      allAgyPreToolUseCmds.filter((command) => command.endsWith("/block-agy-gmail-send-delete.sh"))
        .length,
      1,
    );
    assert(Deno.lstatSync(`${hooksDir}/${codexGmailFence}`).isSymlink);

    // web-jam-tools#1236: regenerate-memory-index.sh registered in PostToolUse
    const postToolEntries = settings.hooks.PostToolUse.flatMap(
      (entry: { matcher?: string; hooks?: Array<{ command?: string }> }) =>
        (entry.hooks ?? []).map((h) => ({ matcher: entry.matcher, command: h.command })),
    );
    const memoryIndexEntry = postToolEntries.find(
      (e: { command?: string }) => e.command === "$HOME/.claude/hooks/regenerate-memory-index.sh",
    );
    assert(
      memoryIndexEntry,
      "expected Claude Code settings.json to register regenerate-memory-index.sh in PostToolUse",
    );
    assertEquals(memoryIndexEntry.matcher, "Write|Edit");

    const allAgyPostToolUseCmds: string[] = agyHooks.hooks.PostToolUse.flatMap(
      (entry: { hooks: Array<{ command: string }> }) => entry.hooks.map((h) => h.command),
    );
    const memoryIndexAgyCmd = allAgyPostToolUseCmds.find((c) =>
      c.includes("regenerate-memory-index.sh")
    );
    assert(
      memoryIndexAgyCmd,
      "expected an agy-side shim-wrapped entry for regenerate-memory-index.sh",
    );
    assert(
      memoryIndexAgyCmd!.includes(btoa("Write|Edit")),
      `expected regenerate-memory-index.sh agy entry to carry base64("Write|Edit") (${
        btoa("Write|Edit")
      }), got: ${memoryIndexAgyCmd}`,
    );

    // Claude Code's own settings.json registrations (a completely separate
    // merge invocation, $SETTINGS_PATH not $AGY_HOOKS_PATH) must be
    // UNCHANGED by this fix — still keyed by the real, per-hook matcher,
    // never collapsed to ".*".
    const settingsPreToolUseMatchers: string[] = settings.hooks.PreToolUse.map(
      (entry: { matcher?: string }) => entry.matcher,
    );
    assert(
      settingsPreToolUseMatchers.includes("Bash"),
      `expected Claude Code settings.json to still register a "Bash"-matcher PreToolUse entry, got matchers: ${
        JSON.stringify(settingsPreToolUseMatchers)
      }`,
    );
    assert(
      !settingsPreToolUseMatchers.every((m) => m === ".*"),
      'expected Claude Code settings.json PreToolUse matchers to stay varied (not collapsed to ".*" like the agy side)',
    );
  } finally {
    await Deno.remove(hooksDir, { recursive: true });
    await Deno.remove(settingsDir, { recursive: true });
  }
});

Deno.test(
  "symlinked hook scripts execute correctly via symlink paths (readlink -f resolution)",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      const res = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(res.code, 0, res.stdout + res.stderr);

      // Test execution of require-model-label-on-issue-create.sh via the symlinked path
      const labelHookSymlink = `${hooksDir}/require-model-label-on-issue-create.sh`;
      const passRes = await run(
        "bash",
        [labelHookSymlink],
        {},
        JSON.stringify({
          tool_input: {
            command:
              'gh issue create --repo WebJamApps/web-jam-tools --title "test" --body "standalone body text\n\n🤖 Authored by Claude Code — Opus" --type Task --label "Terra"',
          },
        }),
      );
      assertEquals(passRes.code, 0, passRes.stderr + passRes.stdout);

      const blockRes = await run(
        "bash",
        [labelHookSymlink],
        {},
        JSON.stringify({
          tool_input: {
            command:
              'gh issue create --repo WebJamApps/web-jam-tools --title "test" --body "test" --label bug',
          },
        }),
      );
      assertEquals(blockRes.code, 2, blockRes.stdout + blockRes.stderr);

      // Test execution of block-dangerous-git-deploy.sh via the symlinked path
      const deployHookSymlink = `${hooksDir}/block-dangerous-git-deploy.sh`;
      const deployBlockRes = await run(
        "bash",
        [deployHookSymlink],
        {},
        JSON.stringify({
          tool_input: {
            command: "git push origin :b",
          },
        }),
      );
      assertEquals(deployBlockRes.code, 2, deployBlockRes.stdout + deployBlockRes.stderr);
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

// --- require-model-label-on-issue-create.sh / require-approval-token-on-issue-write.sh
// register on the Bash matcher too, not just MCP (web-jam-tools#747, ACs 6 & 9) ---

Deno.test(
  "require-model-label-on-issue-create.sh and require-approval-token-on-issue-write.sh are registered on a matcher that also fires for Bash",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      const res = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(res.code, 0, res.stdout + res.stderr);

      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      const preToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> =
        settings.hooks.PreToolUse;

      const matcherFor = (scriptName: string): string => {
        const entry = preToolUse.find((e) =>
          e.hooks.some((h) => h.command.endsWith(`/${scriptName}`))
        );
        assert(entry, `expected a PreToolUse entry registering ${scriptName}`);
        return entry.matcher;
      };

      const modelLabelMatcher = matcherFor("require-model-label-on-issue-create.sh");
      assert(
        matcherMatches(modelLabelMatcher, "Bash"),
        `expected require-model-label-on-issue-create.sh's matcher (${modelLabelMatcher}) to also fire for Bash`,
      );
      assert(
        matcherMatches(modelLabelMatcher, "mcp__claude_ai_GitHub_MCP__issue_write"),
        `expected require-model-label-on-issue-create.sh's matcher (${modelLabelMatcher}) to still fire for mcp__*__issue_write`,
      );

      const approvalTokenMatcher = matcherFor("require-approval-token-on-issue-write.sh");
      assert(
        matcherMatches(approvalTokenMatcher, "Bash"),
        `expected require-approval-token-on-issue-write.sh's matcher (${approvalTokenMatcher}) to also fire for Bash`,
      );
      assert(
        matcherMatches(approvalTokenMatcher, "mcp__claude_ai_GitHub_MCP__issue_write"),
        `expected require-approval-token-on-issue-write.sh's matcher (${approvalTokenMatcher}) to still fire for mcp__*__issue_write`,
      );
      assert(
        matcherMatches(approvalTokenMatcher, "mcp__claude_ai_GitHub_MCP__sub_issue_write"),
        `expected require-approval-token-on-issue-write.sh's matcher (${approvalTokenMatcher}) to still fire for mcp__*__sub_issue_write`,
      );

      const citationMatcher = matcherFor("check-issue-citation-on-write.sh");
      assert(
        matcherMatches(citationMatcher, "Bash"),
        `expected check-issue-citation-on-write.sh's matcher (${citationMatcher}) to fire for Bash`,
      );
      assert(
        matcherMatches(citationMatcher, "mcp__claude_ai_GitHub_MCP__issue_write"),
        `expected check-issue-citation-on-write.sh's matcher (${citationMatcher}) to fire for mcp__*__issue_write`,
      );
      assert(
        matcherMatches(citationMatcher, "mcp__claude_ai_GitHub_MCP__pull_request_review_write"),
        `expected check-issue-citation-on-write.sh's matcher (${citationMatcher}) to fire for mcp__*__pull_request_review_write`,
      );
      assert(
        matcherMatches(citationMatcher, "mcp__claude_ai_GitHub_MCP__add_comment_to_pending_review"),
        `expected check-issue-citation-on-write.sh's matcher (${citationMatcher}) to fire for mcp__*__add_comment_to_pending_review`,
      );
      assert(
        matcherMatches(
          citationMatcher,
          "mcp__claude_ai_GitHub_MCP__add_reply_to_pull_request_comment",
        ),
        `expected check-issue-citation-on-write.sh's matcher (${citationMatcher}) to fire for mcp__*__add_reply_to_pull_request_comment`,
      );
      assert(
        matcherMatches(citationMatcher, "mcp__claude_ai_GitHub_MCP__update_issue_comment"),
        `expected check-issue-citation-on-write.sh's matcher (${citationMatcher}) to fire for mcp__*__update_issue_comment`,
      );
      assert(
        matcherMatches(citationMatcher, "mcp__claude_ai_GitHub_MCP__add_issue_comment"),
        `expected check-issue-citation-on-write.sh's matcher (${citationMatcher}) to fire for mcp__*__add_issue_comment`,
      );
      assert(
        matcherMatches(citationMatcher, "issue_write"),
        `expected check-issue-citation-on-write.sh's matcher (${citationMatcher}) to fire for bare issue_write`,
      );
      assert(
        !matcherMatches(citationMatcher, "mcp__claude_ai_GitHub_MCP__get_file_contents"),
        `expected check-issue-citation-on-write.sh's matcher (${citationMatcher}) to not fire for get_file_contents`,
      );
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

// --- CLAUDE_SETTINGS_PATH env override (web-jam-tools#308) ---

Deno.test(
  "CLAUDE_SETTINGS_PATH env var is honored for the deny-rule merge, same as --settings-path",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      const res = await run(
        "bash",
        [INSTALL_SCRIPT, "--hooks-dir", hooksDir],
        { CLAUDE_SETTINGS_PATH: settingsPath },
      );
      assertEquals(res.code, 0, res.stdout + res.stderr);

      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      assert(
        settings.permissions?.deny?.includes("Bash(git push --force *)"),
        "expected the git push --force deny pattern to be present via CLAUDE_SETTINGS_PATH",
      );

      // Re-run: idempotent, no duplicate entries.
      const second = await run(
        "bash",
        [INSTALL_SCRIPT, "--hooks-dir", hooksDir],
        { CLAUDE_SETTINGS_PATH: settingsPath },
      );
      assertEquals(second.code, 0, second.stdout + second.stderr);
      const settings2 = JSON.parse(await Deno.readTextFile(settingsPath));
      assertEquals(settings2.permissions.deny.length, settings.permissions.deny.length);
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test("AGY_HOOKS_PATH or --agy-hooks-path env var/flag is honored", async () => {
  const hooksDir = await Deno.makeTempDir();
  const settingsDir = await Deno.makeTempDir();
  const settingsPath = `${settingsDir}/settings.json`;
  const agyHooksPath = `${settingsDir}/custom_agy_hooks.json`;
  try {
    const res = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
    ]);
    assertEquals(res.code, 0, res.stdout + res.stderr);

    const agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
    assert(agyHooks.hooks.PreToolUse.length > 0);
    assert(agyHooks.hooks.PostToolUse.length > 0);
  } finally {
    await Deno.remove(hooksDir, { recursive: true });
    await Deno.remove(settingsDir, { recursive: true });
  }
});

// --- Default destination formula is unchanged ---

Deno.test("default invocation (no --hooks-dir) still targets $HOME/.claude/hooks", async () => {
  const home = await Deno.makeTempDir();
  const settingsDir = await Deno.makeTempDir();
  try {
    const res = await run(
      "bash",
      [
        INSTALL_SCRIPT,
        "--settings-path",
        `${settingsDir}/settings.json`,
        // --force bypasses the worktree guard (tested separately below) so
        // this test is deterministic whether or not this suite happens to
        // run from a worktree itself. HOME is redirected below so "the
        // default destination" this test exercises is never ~/.claude.
        "--force",
      ],
      { HOME: home },
    );
    assertEquals(res.code, 0, res.stdout + res.stderr);
    const hooksDir = `${home}/.claude/hooks`;
    assert(await pathExists(hooksDir), "expected hooks dir under $HOME/.claude/hooks");
    const linked = [...Deno.readDirSync(hooksDir)].map((e) => e.name).sort();
    // web-jam-tools#691: statusline.sh lands alongside the hooks at the
    // default destination too, but is not itself a hook.
    assertEquals(
      linked,
      [
        ...shHookNames(),
        "agent-alert.sh",
        "agy-prompt-watch.sh",
        "agy-skill-run.sh",
        "statusline.sh",
      ].sort(),
    );

    // web-jam-tools#721: a normal, unsandboxed-hooks-dir run must still
    // register statusLine exactly as before — pointed at the default
    // $HOME/.claude/hooks/statusline.sh destination, unaffected by this
    // issue's --hooks-dir guard (which never fires here since --hooks-dir
    // was not passed).
    const settings = JSON.parse(await Deno.readTextFile(`${settingsDir}/settings.json`));
    assertEquals(settings.statusLine, {
      type: "command",
      command: `${home}/.claude/hooks/statusline.sh`,
    });
  } finally {
    await Deno.remove(home, { recursive: true });
    await Deno.remove(settingsDir, { recursive: true });
  }
});

// --- Worktree refusal ---

async function withTempWorktree(
  fn: (worktreePath: string, mainRepoPath: string) => Promise<void>,
): Promise<void> {
  const base = await Deno.makeTempDir();
  const mainRepo = `${base}/primary/web-jam-tools`;
  const worktree = `${base}/review/wt`;
  await Deno.mkdir(mainRepo, { recursive: true });
  await Deno.mkdir(`${base}/review`, { recursive: true });
  await run("git", ["-C", mainRepo, "init", "-q", "-b", "main"]);
  await run("git", ["-C", mainRepo, "config", "user.email", "test@example.invalid"]);
  await run("git", ["-C", mainRepo, "config", "user.name", "Test"]);

  // Copy the real script + its merge helper + the real hooks/*.sh so the
  // SESSION_START_HOOKS/PRE_TOOL_USE_HOOKS existence checks (and, for the
  // tests that go all the way through, the actual merge step) succeed
  await Deno.copyFile(`${REPO_ROOT}deno.json`, `${mainRepo}/deno.json`);
  await Deno.mkdir(`${mainRepo}/scripts`, { recursive: true });
  await Deno.copyFile(INSTALL_SCRIPT, `${mainRepo}/scripts/install-hooks.sh`);
  for (
    const name of [
      "check-hooks.sh",
      "check-hook-runtime-deps.ts",
      "install-hooks-config.json",
    ]
  ) {
    await Deno.copyFile(`${REPO_ROOT}scripts/${name}`, `${mainRepo}/scripts/${name}`);
  }
  await Deno.copyFile(
    `${REPO_ROOT}scripts/agy-permissions.ts`,
    `${mainRepo}/scripts/agy-permissions.ts`,
  );
  await Deno.copyFile(
    `${REPO_ROOT}scripts/claude-settings.json`,
    `${mainRepo}/scripts/claude-settings.json`,
  );
  await Deno.chmod(`${mainRepo}/scripts/install-hooks.sh`, 0o755);
  await Deno.copyFile(MERGE_SCRIPT, `${mainRepo}/scripts/merge-hooks-into-settings.ts`);
  await Deno.copyFile(MERGE_CODEX_SCRIPT, `${mainRepo}/scripts/merge-codex-reaper-hook.ts`);
  await Deno.copyFile(MERGE_AGENTS_MD_SCRIPT, `${mainRepo}/scripts/merge-agents-md-pointer.ts`);
  // install-hooks.sh requires scripts/statusline.sh, scripts/agent-alert.sh, scripts/agy-prompt-watch.sh, and scripts/agy-skill-run.sh to exist (web-jam-tools#688, web-jam-tools#1176, web-jam-tools#1212, web-jam-tools#1320).
  await Deno.copyFile(STATUS_LINE_SCRIPT, `${mainRepo}/scripts/statusline.sh`);
  await Deno.chmod(`${mainRepo}/scripts/statusline.sh`, 0o755);
  await Deno.copyFile(AGENT_ALERT_SCRIPT, `${mainRepo}/scripts/agent-alert.sh`);
  await Deno.chmod(`${mainRepo}/scripts/agent-alert.sh`, 0o755);
  await Deno.copyFile(AGY_PROMPT_WATCH_SCRIPT, `${mainRepo}/scripts/agy-prompt-watch.sh`);
  await Deno.chmod(`${mainRepo}/scripts/agy-prompt-watch.sh`, 0o755);
  await Deno.copyFile(AGY_SKILL_RUN_SCRIPT, `${mainRepo}/scripts/agy-skill-run.sh`);
  await Deno.chmod(`${mainRepo}/scripts/agy-skill-run.sh`, 0o755);
  await Deno.copyFile(`${REPO_ROOT}scripts/agents.sh`, `${mainRepo}/scripts/agents.sh`);
  await Deno.chmod(`${mainRepo}/scripts/agents.sh`, 0o755);
  await Deno.copyFile(
    `${REPO_ROOT}scripts/update-scripts.sh`,
    `${mainRepo}/scripts/update-scripts.sh`,
  );
  await Deno.chmod(`${mainRepo}/scripts/update-scripts.sh`, 0o755);
  await Deno.mkdir(`${mainRepo}/git-hooks`, { recursive: true });
  for (const entry of Deno.readDirSync(`${REPO_ROOT}git-hooks`)) {
    if (entry.isFile) {
      await Deno.copyFile(
        `${REPO_ROOT}git-hooks/${entry.name}`,
        `${mainRepo}/git-hooks/${entry.name}`,
      );
      await Deno.chmod(`${mainRepo}/git-hooks/${entry.name}`, 0o755);
    }
  }
  await Deno.copyFile(
    `${REPO_ROOT}scripts/scan-settings-for-secrets.sh`,
    `${mainRepo}/scripts/scan-settings-for-secrets.sh`,
  );
  await Deno.chmod(`${mainRepo}/scripts/scan-settings-for-secrets.sh`, 0o755);
  await Deno.copyFile(
    `${REPO_ROOT}scripts/scan_settings_for_secrets.ts`,
    `${mainRepo}/scripts/scan_settings_for_secrets.ts`,
  );
  await Deno.mkdir(`${mainRepo}/src/session-load`, { recursive: true });
  await Deno.copyFile(
    `${REPO_ROOT}src/session-load/limits.json`,
    `${mainRepo}/src/session-load/limits.json`,
  );
  for (
    const sub of [
      "src/memory-index",
      "src/prune-local-permission-allows",
      "src/design-issue",
      "src/agent-message",
    ]
  ) {
    await Deno.mkdir(`${mainRepo}/${sub}`, { recursive: true });
    for (const entry of Deno.readDirSync(`${REPO_ROOT}${sub}`)) {
      if (entry.isFile) {
        await Deno.copyFile(`${REPO_ROOT}${sub}/${entry.name}`, `${mainRepo}/${sub}/${entry.name}`);
      }
    }
  }
  await Deno.mkdir(`${mainRepo}/docs`, { recursive: true });
  await Deno.copyFile(SAFETY_RULES_SRC, `${mainRepo}/docs/safety-rules.md`);
  await Deno.mkdir(`${mainRepo}/hooks/lib`, { recursive: true });
  for (const entry of Deno.readDirSync(`${HOOKS_SRC_DIR}/lib`)) {
    if (entry.isFile) {
      await Deno.copyFile(
        `${HOOKS_SRC_DIR}/lib/${entry.name}`,
        `${mainRepo}/hooks/lib/${entry.name}`,
      );
    }
  }
  for (const name of shHookNames()) {
    await Deno.copyFile(`${HOOKS_SRC_DIR}/${name}`, `${mainRepo}/hooks/${name}`);
    await Deno.chmod(`${mainRepo}/hooks/${name}`, 0o755);
  }

  await run("git", ["-C", mainRepo, "add", "-A"]);
  const commit = await run("git", ["-C", mainRepo, "commit", "-q", "-m", "init"]);
  assertEquals(commit.code, 0, commit.stderr);

  const add = await run("git", [
    "-C",
    mainRepo,
    "worktree",
    "add",
    "-q",
    "--detach",
    worktree,
    "HEAD",
  ]);
  assertEquals(add.code, 0, add.stderr);

  try {
    await fn(worktree, mainRepo);
  } finally {
    await run("git", ["-C", mainRepo, "worktree", "remove", "--force", worktree]);
    await Deno.remove(base, { recursive: true });
  }
}

Deno.test("refuses to link into the default destination from a git worktree without --force", async () => {
  await withTempWorktree(async (worktree) => {
    const home = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    try {
      const res = await run(
        "bash",
        [
          `${worktree}/scripts/install-hooks.sh`,
          "--settings-path",
          `${settingsDir}/settings.json`,
        ],
        { HOME: home },
      );
      assert(res.code !== 0, "expected the worktree guard to refuse");
      assert(res.stderr.includes("git worktree"), res.stderr);
      assert(res.stderr.includes("web-jam-tools#273"), res.stderr);
      assert(
        !(await pathExists(`${home}/.claude/hooks`)),
        "guard must refuse before creating anything under the default destination",
      );
      assert(
        !(await pathExists(`${settingsDir}/codex-hooks.json`)),
        "worktree guard must also refuse before writing the Codex registration",
      );
    } finally {
      await Deno.remove(home, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  });
});

Deno.test("Codex REAPER registration preserves existing hooks, quotes its path, and is idempotent", async () => {
  const sandbox = await Deno.makeTempDir();
  const hooksDir = `${sandbox}/hooks with 'apostrophe$literal`;
  const settingsPath = `${sandbox}/settings.json`;
  const codexPath = `${sandbox}/codex-hooks.json`;
  const installedHook = `${hooksDir}/codex-reaper-startup-check.sh`;
  const command = `WJT_SURFACE=codex '${installedHook.replaceAll("'", "'\\''")}'`;
  const original = {
    disableAllHooks: false,
    metadata: { preserve: true },
    hooks: {
      SessionStart: [{
        matcher: "startup",
        extra: "keep",
        hooks: [{ type: "command", command: "echo user-start", timeout: 12 }],
      }],
      PreToolUse: [{
        matcher: "Bash",
        hooks: [{ type: "command", command: "$HOME/.claude/hooks/user-guard.sh", async: true }],
      }],
      Stop: [],
    },
  };
  const base = [INSTALL_SCRIPT, "--hooks-dir", hooksDir, "--settings-path", settingsPath];
  try {
    const before = JSON.stringify(original, null, 2) + "\n";
    await Deno.writeTextFile(codexPath, before);
    // Retire the old, ineffective Claude registration while installing Codex's.
    await Deno.writeTextFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          SessionStart: [{
            hooks: [{
              type: "command",
              command: "$HOME/.claude/hooks/codex-reaper-startup-check.sh",
            }],
          }],
        },
      }),
    );
    const first = await run("bash", base);
    assertEquals(first.code, 0, first.stdout + first.stderr);
    const installed = JSON.parse(await Deno.readTextFile(codexPath));
    assertEquals(installed, {
      ...original,
      hooks: {
        ...original.hooks,
        SessionStart: [...original.hooks.SessionStart, {
          matcher: "startup|resume",
          hooks: [{ type: "command", command }],
        }],
      },
    });
    const backups = [...Deno.readDirSync(sandbox)]
      .filter((entry) => entry.name.startsWith("codex-hooks.json.bak-"));
    assertEquals(backups.length, 1, "existing Codex config must be backed up before write");
    assertEquals(await Deno.readTextFile(`${sandbox}/${backups[0].name}`), before);
    for (const path of [settingsPath, `${sandbox}/hooks.json`]) {
      assert(
        !(await Deno.readTextFile(path)).includes("codex-reaper-startup-check.sh"),
        "Claude and agy must not register this Codex-only SessionStart hook",
      );
    }
    const installedText = await Deno.readTextFile(codexPath);
    const second = await run("bash", base);
    assertEquals(second.code, 0, second.stdout + second.stderr);
    assertEquals(await Deno.readTextFile(codexPath), installedText);
    assertEquals(
      [...Deno.readDirSync(sandbox)].filter((entry) =>
        entry.name.startsWith("codex-hooks.json.bak-")
      ).length,
      1,
      "no-op install must not create another backup",
    );
    const check = await run("bash", [...base, "--check"]);
    assertEquals(check.code, 0, check.stdout + check.stderr);

    // Execute the registered command against a fixture script to verify path
    // quoting and the Codex surface assignment without launching REAPER.
    await Deno.remove(installedHook);
    await Deno.writeTextFile(installedHook, '#!/bin/sh\nprintf "%s" "$WJT_SURFACE"\n');
    await Deno.chmod(installedHook, 0o755);
    const invocation = await run("bash", ["-c", command]);
    assertEquals(invocation.code, 0, invocation.stderr);
    assertEquals(invocation.stdout, "codex");
  } finally {
    await Deno.remove(sandbox, { recursive: true });
  }
});

Deno.test("--check detects missing Codex startup registration without changing any file", async () => {
  const sandbox = await Deno.makeTempDir();
  const hooksDir = `${sandbox}/hooks`;
  const settingsPath = `${sandbox}/settings.json`;
  const codexPath = `${sandbox}/codex-hooks.json`;
  const base = [INSTALL_SCRIPT, "--hooks-dir", hooksDir, "--settings-path", settingsPath];
  try {
    const install = await run("bash", base);
    assertEquals(install.code, 0, install.stdout + install.stderr);
    const existing = { custom: "keep", hooks: { SessionStart: [], Stop: [] } };
    const original = JSON.stringify(existing) + "\n";
    await Deno.writeTextFile(codexPath, original);
    const namesBefore = [...Deno.readDirSync(sandbox)].map((entry) => entry.name).sort();
    const check = await run("bash", [...base, "--check"]);
    assertEquals(check.code, 1);
    assert(check.stderr.includes("missing Codex REAPER SessionStart hook"), check.stderr);
    assertEquals(await Deno.readTextFile(codexPath), original);
    assertEquals([...Deno.readDirSync(sandbox)].map((entry) => entry.name).sort(), namesBefore);

    await Deno.remove(codexPath);
    const missing = await run("bash", [...base, "--check"]);
    assertEquals(missing.code, 1);
    assert(!(await pathExists(codexPath)), "--check must not create a missing Codex hooks file");
  } finally {
    await Deno.remove(sandbox, { recursive: true });
  }
});

Deno.test("Codex path flag and environment override take precedence over isolated settings", async () => {
  const sandbox = await Deno.makeTempDir();
  const hooksDir = `${sandbox}/hooks`;
  const settingsPath = `${sandbox}/settings.json`;
  const envPath = `${sandbox}/custom-env/hooks.json`;
  const flagPath = `${sandbox}/custom-flag/hooks.json`;
  const base = [INSTALL_SCRIPT, "--hooks-dir", hooksDir, "--settings-path", settingsPath];
  try {
    const envInstall = await run("bash", base, { CODEX_HOOKS_PATH: envPath });
    assertEquals(envInstall.code, 0, envInstall.stdout + envInstall.stderr);
    assert(await pathExists(envPath));
    assert(!(await pathExists(`${sandbox}/codex-hooks.json`)));
    const envContents = await Deno.readTextFile(envPath);
    const flagInstall = await run("bash", [...base, "--codex-hooks-path", flagPath], {
      CODEX_HOOKS_PATH: envPath,
    });
    assertEquals(flagInstall.code, 0, flagInstall.stdout + flagInstall.stderr);
    assert(await pathExists(flagPath));
    assertEquals(await Deno.readTextFile(envPath), envContents);
  } finally {
    await Deno.remove(sandbox, { recursive: true });
  }
});

Deno.test("Codex default hooks path follows active CODEX_HOME and falls back to isolated HOME", async () => {
  const sandbox = await Deno.makeTempDir();
  const codexHome = `${sandbox}/active-codex`;
  // Explicit --force permits the real-destination code path in this worktree;
  // both HOME and CODEX_HOME point into the fixture and never user config.
  try {
    const custom = await run("bash", [INSTALL_SCRIPT, "--force"], {
      HOME: `${sandbox}/home-custom`,
      CODEX_HOME: codexHome,
    });
    assertEquals(custom.code, 0, custom.stdout + custom.stderr);
    assert(await pathExists(`${codexHome}/hooks.json`));
    assert(!(await pathExists(`${sandbox}/home-custom/.codex/hooks.json`)));
    const fallback = await run("bash", [INSTALL_SCRIPT, "--force"], {
      HOME: `${sandbox}/home-fallback`,
    });
    assertEquals(fallback.code, 0, fallback.stdout + fallback.stderr);
    assert(await pathExists(`${sandbox}/home-fallback/.codex/hooks.json`));
  } finally {
    await Deno.remove(sandbox, { recursive: true });
  }
});

Deno.test("Codex registration refuses malformed hooks JSON without replacing the original", async () => {
  const sandbox = await Deno.makeTempDir();
  const hooksDir = `${sandbox}/hooks`;
  const settingsPath = `${sandbox}/settings.json`;
  const codexPath = `${sandbox}/codex-hooks.json`;
  const base = [INSTALL_SCRIPT, "--hooks-dir", hooksDir, "--settings-path", settingsPath];
  try {
    for (const invalid of ["{", "[]", '{"hooks":[]}', '{"hooks":{"SessionStart":{}}}']) {
      await Deno.writeTextFile(codexPath, invalid);
      const result = await run("bash", base);
      assertEquals(result.code, 1, result.stdout + result.stderr);
      assert(result.stderr.includes("refusing to change"), result.stderr);
      assertEquals(await Deno.readTextFile(codexPath), invalid);
      assertEquals(
        [...Deno.readDirSync(sandbox)].filter((entry) =>
          entry.name.startsWith("codex-hooks.json.bak-")
        ).length,
        0,
      );
    }
  } finally {
    await Deno.remove(sandbox, { recursive: true });
  }
});

Deno.test("--force allows linking into the default destination from a git worktree", async () => {
  await withTempWorktree(async (worktree) => {
    const home = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    try {
      const res = await run(
        "bash",
        [
          `${worktree}/scripts/install-hooks.sh`,
          "--settings-path",
          `${settingsDir}/settings.json`,
          "--force",
        ],
        { HOME: home },
      );
      assertEquals(res.code, 0, res.stdout + res.stderr);
      assert(await pathExists(`${home}/.claude/hooks`));
    } finally {
      await Deno.remove(home, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  });
});

Deno.test("--hooks-dir is exempt from the worktree guard (no --force needed)", async () => {
  await withTempWorktree(async (worktree) => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    try {
      const res = await run("bash", [
        `${worktree}/scripts/install-hooks.sh`,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        `${settingsDir}/settings.json`,
      ]);
      assertEquals(res.code, 0, res.stdout + res.stderr);
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  });
});

// --- Partial-sandbox guard: --hooks-dir alone must not touch live config
// (web-jam-tools#721) ---
//
// Before the fix, --hooks-dir only redirected where hook *symlinks* were
// created — it never redirected the settings-merge targets
// ($HOME/.claude/settings.json, $HOME/.gemini/config/hooks.json). A
// --hooks-dir-only run still merged into whatever settings.json/hooks.json
// it found under $HOME, including overwriting statusLine with a path into
// the temporary hooks directory. These tests redirect HOME to a throwaway
// dir seeded with realistic pre-existing config (never the real $HOME) and
// assert the run refuses outright, verifying BOTH surfaces independently
// rather than inferring one from the other.

const REALISTIC_SETTINGS_JSON = JSON.stringify(
  {
    statusLine: { type: "command", command: "/home/fakeuser/.claude/hooks/statusline.sh" },
    permissions: { deny: ["Bash(git push --force *)"] },
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
  },
  null,
  2,
);

const REALISTIC_AGY_HOOKS_JSON = JSON.stringify(
  {
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
      PostToolUse: [],
    },
  },
  null,
  2,
);

async function seedFakeHome(home: string): Promise<{ settingsPath: string; agyHooksPath: string }> {
  await Deno.mkdir(`${home}/.claude`, { recursive: true });
  await Deno.mkdir(`${home}/.gemini/config`, { recursive: true });
  const settingsPath = `${home}/.claude/settings.json`;
  const agyHooksPath = `${home}/.gemini/config/hooks.json`;
  await Deno.writeTextFile(settingsPath, REALISTIC_SETTINGS_JSON);
  await Deno.writeTextFile(agyHooksPath, REALISTIC_AGY_HOOKS_JSON);
  return { settingsPath, agyHooksPath };
}

Deno.test(
  "install-hooks.sh --hooks-dir without --settings-path refuses and leaves both live config files byte-identical",
  async () => {
    const home = await Deno.makeTempDir();
    const hooksDir = await Deno.makeTempDir();
    try {
      const { settingsPath, agyHooksPath } = await seedFakeHome(home);
      const settingsBefore = await Deno.readTextFile(settingsPath);
      const agyHooksBefore = await Deno.readTextFile(agyHooksPath);

      const res = await run(
        "bash",
        [INSTALL_SCRIPT, "--hooks-dir", hooksDir],
        { HOME: home },
      );

      assert(res.code !== 0, "expected --hooks-dir without --settings-path to be refused");
      assert(
        res.stderr.includes("--settings-path"),
        `expected the refusal to name --settings-path, got: ${res.stderr}`,
      );
      assert(res.stderr.includes("web-jam-tools#721"), res.stderr);

      // Claude Code surface: verified independently.
      const settingsAfter = await Deno.readTextFile(settingsPath);
      assertEquals(settingsAfter, settingsBefore, "settings.json must be byte-identical");

      // agy/Antigravity surface: verified independently, not inferred from
      // the Claude Code result above.
      const agyHooksAfter = await Deno.readTextFile(agyHooksPath);
      assertEquals(agyHooksAfter, agyHooksBefore, "agy hooks.json must be byte-identical");

      // Nothing should have been written under the (never-reached) hooks-dir
      // sandbox either — the guard fires before any write.
      const hooksDirContents = [...Deno.readDirSync(hooksDir)];
      assertEquals(hooksDirContents.length, 0, "expected --hooks-dir to remain empty");
    } finally {
      await Deno.remove(home, { recursive: true });
      await Deno.remove(hooksDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh CLAUDE_HOOKS_DIR without --settings-path refuses and leaves both live config files byte-identical",
  async () => {
    const home = await Deno.makeTempDir();
    const hooksDir = await Deno.makeTempDir();
    try {
      const { settingsPath, agyHooksPath } = await seedFakeHome(home);
      const settingsBefore = await Deno.readTextFile(settingsPath);
      const agyHooksBefore = await Deno.readTextFile(agyHooksPath);

      const res = await run(
        "bash",
        [INSTALL_SCRIPT],
        { HOME: home, CLAUDE_HOOKS_DIR: hooksDir },
      );

      assert(res.code !== 0, "expected CLAUDE_HOOKS_DIR without --settings-path to be refused");
      assert(
        res.stderr.includes("--settings-path"),
        `expected the refusal to name --settings-path, got: ${res.stderr}`,
      );

      const settingsAfter = await Deno.readTextFile(settingsPath);
      assertEquals(settingsAfter, settingsBefore, "settings.json must be byte-identical");

      const agyHooksAfter = await Deno.readTextFile(agyHooksPath);
      assertEquals(agyHooksAfter, agyHooksBefore, "agy hooks.json must be byte-identical");
    } finally {
      await Deno.remove(home, { recursive: true });
      await Deno.remove(hooksDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh --hooks-dir with --settings-path (fully sandboxed) is still accepted",
  async () => {
    const home = await Deno.makeTempDir();
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    try {
      const { settingsPath: liveSettingsPath, agyHooksPath: liveAgyHooksPath } = await seedFakeHome(
        home,
      );
      const liveSettingsBefore = await Deno.readTextFile(liveSettingsPath);
      const liveAgyHooksBefore = await Deno.readTextFile(liveAgyHooksPath);
      const settingsPath = `${settingsDir}/settings.json`;

      const res = await run(
        "bash",
        [INSTALL_SCRIPT, "--hooks-dir", hooksDir, "--settings-path", settingsPath],
        { HOME: home },
      );

      assertEquals(res.code, 0, res.stdout + res.stderr);
      // The fully-sandboxed run must still leave $HOME's live config alone.
      assertEquals(await Deno.readTextFile(liveSettingsPath), liveSettingsBefore);
      assertEquals(await Deno.readTextFile(liveAgyHooksPath), liveAgyHooksBefore);
    } finally {
      await Deno.remove(home, { recursive: true });
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

// --- --check mode and secret-scan gate (web-jam-tools#339) ---

function snapshotInstallation(directory: string): unknown {
  return [...Deno.readDirSync(directory)].sort((a, b) => a.name.localeCompare(b.name)).map(
    (entry) => {
      const file = `${directory}/${entry.name}`;
      const state = entry.isSymlink
        ? Deno.readLinkSync(file)
        : entry.isDirectory
        ? snapshotInstallation(file)
        : Deno.readFileSync(file);
      return [entry.name, Deno.lstatSync(file).mode, state];
    },
  );
}

Deno.test("install-hooks.sh --check preserves the fixture on agreement, drift and read failure", async () => {
  const directory = await Deno.makeTempDir();
  const hooksDir = `${directory}/hooks`;
  const settingsPath = `${directory}/settings.json`;
  const env = {
    HOME: directory,
    GIT_CONFIG_GLOBAL: `${directory}/gitconfig`,
    DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
  };
  const args = [
    INSTALL_SCRIPT,
    "--hooks-dir",
    hooksDir,
    "--settings-path",
    settingsPath,
    "--bin-dir",
    `${directory}/bin`,
    "--canonical-git-hooks-path",
    `${REPO_ROOT}git-hooks`,
  ];
  try {
    const claudeAlert = [{
      matcher: "permission_prompt",
      hooks: [{ type: "command", command: "$HOME/.claude/hooks/agent-alert.sh claude prompt" }],
    }];
    await Deno.writeTextFile(
      settingsPath,
      JSON.stringify({ hooks: { Notification: claudeAlert } }),
    );
    const installRes = await run("bash", args, env);
    assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

    const verify = async () => {
      const before = snapshotInstallation(directory);
      const result = await run("bash", [...args, "--check"], env);
      assertEquals(snapshotInstallation(directory), before);
      return result;
    };

    const matching = await verify();
    assertEquals(matching.code, 0, matching.stdout + matching.stderr);
    assertStringIncludes(matching.stdout, "check passed (no drift)");
    assertEquals(JSON.parse(await Deno.readTextFile(settingsPath)).hooks.Notification, claudeAlert);
    const agy = JSON.parse(await Deno.readTextFile(`${directory}/hooks.json`));
    assert(
      agy.hooks.PreToolUse.some((group: { hooks: { command: string }[] }) =>
        group.hooks.some((hook) => hook.command === "$HOME/.claude/hooks/agy-prompt-watch.sh")
      ),
    );

    const beforeStandalone = snapshotInstallation(directory);
    const standalone = await run("bash", [
      `${REPO_ROOT}scripts/check-hooks.sh`,
      ...args.slice(1),
    ], env);
    assertEquals(standalone.code, 0, standalone.stdout + standalone.stderr);
    assertStringIncludes(standalone.stdout, "check passed (no drift)");
    assertEquals(snapshotInstallation(directory), beforeStandalone);

    await Deno.remove(`${hooksDir}/semver-push-reminder.sh`);
    const drift = await verify();
    assertEquals(drift.code, 1, drift.stderr);
    assertStringIncludes(drift.stderr, "drift: hook script semver-push-reminder.sh");
    assertStringIncludes(drift.stderr, "error: drift detected");

    // Restore the hook link so each malformed-file check isolates read failure from drift.
    await Deno.symlink(
      `${HOOKS_SRC_DIR}/semver-push-reminder.sh`,
      `${hooksDir}/semver-push-reminder.sh`,
    );

    const agyHooksBackup = await Deno.readTextFile(`${directory}/hooks.json`);
    await Deno.writeTextFile(`${directory}/hooks.json`, "{");
    const malformedAgy = await verify();
    assertEquals(malformedAgy.code, 1, malformedAgy.stderr);
    assertStringIncludes(malformedAgy.stderr, "error: cannot parse agy hooks file");
    assertStringIncludes(malformedAgy.stderr, "error: could not verify hook installation");
    assert(
      !malformedAgy.stderr.includes("error: drift detected"),
      `malformed agy hooks must report read failure, not drift: ${malformedAgy.stderr}`,
    );
    await Deno.writeTextFile(`${directory}/hooks.json`, agyHooksBackup);

    const codexHooksBackup = await Deno.readTextFile(`${directory}/codex-hooks.json`);
    for (const invalidCodex of ["{", '{"hooks":[]}']) {
      await Deno.writeTextFile(`${directory}/codex-hooks.json`, invalidCodex);
      const malformedCodex = await verify();
      assertEquals(malformedCodex.code, 1, malformedCodex.stderr);
      assertStringIncludes(malformedCodex.stderr, "refusing to change");
      assertStringIncludes(malformedCodex.stderr, "error: could not verify hook installation");
      assert(
        !malformedCodex.stderr.includes("error: drift detected"),
        `malformed Codex hooks (${invalidCodex}) must report read failure, not drift: ${malformedCodex.stderr}`,
      );
    }
    await Deno.writeTextFile(`${directory}/codex-hooks.json`, codexHooksBackup);

    const settingsBackup = await Deno.readTextFile(settingsPath);
    for (const invalidSettings of ["{", "", "   \n"]) {
      await Deno.writeTextFile(settingsPath, invalidSettings);
      const malformedSettings = await verify();
      assertEquals(malformedSettings.code, 1, malformedSettings.stderr);
      assertStringIncludes(malformedSettings.stderr, "is not valid JSON");
      assertStringIncludes(malformedSettings.stderr, "error: could not verify hook installation");
      assert(
        !malformedSettings.stderr.includes("error: drift detected"),
        `malformed/empty settings.json (${
          JSON.stringify(invalidSettings)
        }) must report read failure, not drift: ${malformedSettings.stderr}`,
      );
    }
    // Distinguish a missing settings file (drift) from a present empty/invalid file (read failure).
    await Deno.remove(settingsPath);
    const missingSettings = await verify();
    assertEquals(missingSettings.code, 1, missingSettings.stderr);
    assertStringIncludes(missingSettings.stderr, "error: drift detected");
    assert(
      !missingSettings.stderr.includes("error: could not verify hook installation"),
      `missing settings.json must report drift, not read failure: ${missingSettings.stderr}`,
    );
    await Deno.writeTextFile(settingsPath, settingsBackup);

    // A cmp exit status of 2 (comparison error) must classify as READ_FAILURE, not DRIFT.
    const fakeCmpDir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(`${fakeCmpDir}/cmp`, "#!/usr/bin/env bash\nexit 2\n");
      await Deno.chmod(`${fakeCmpDir}/cmp`, 0o755);
      const beforeCmp = snapshotInstallation(directory);
      const cmpErr = await run("bash", [...args, "--check"], {
        ...env,
        PATH: `${fakeCmpDir}:${Deno.env.get("PATH") ?? ""}`,
      });
      assertEquals(snapshotInstallation(directory), beforeCmp);
      assertEquals(cmpErr.code, 1, cmpErr.stderr);
      assertStringIncludes(cmpErr.stderr, "error: failed to compare");
      assertStringIncludes(cmpErr.stderr, "error: could not verify hook installation");
      assert(
        !cmpErr.stderr.includes("error: drift detected"),
        `cmp exit 2 must report read failure, not drift: ${cmpErr.stderr}`,
      );
    } finally {
      await Deno.remove(fakeCmpDir, { recursive: true });
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("install-hooks.sh --check from a review worktree verifies primary-checkout links and reviewed content", async () => {
  await withTempWorktree(async (worktree, mainRepo) => {
    const home = await Deno.makeTempDir();
    const env = {
      HOME: home,
      GIT_CONFIG_GLOBAL: `${home}/gitconfig`,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
    };
    try {
      // Install from the primary checkout into the default live locations under HOME.
      const installRes = await run("bash", [`${mainRepo}/scripts/install-hooks.sh`], env);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      const gate = "opus-delegation-gate.sh";
      const installed = `${home}/.claude/hooks/${gate}`;
      assert((await Deno.lstat(installed)).isSymlink);
      assertEquals(await Deno.realPath(installed), `${mainRepo}/hooks/${gate}`);
      const agy = JSON.parse(await Deno.readTextFile(`${home}/.gemini/config/hooks.json`));
      const commands = agy.hooks.PreToolUse.flatMap(
        (entry: { matcher: string; hooks: { command: string }[] }) =>
          entry.hooks.filter((h) => h.command.endsWith("/" + gate))
            .map((h) => [entry.matcher, h.command]),
      );
      assertEquals(commands, [[
        ".*",
        `$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${
          btoa("Bash|Write|Edit|NotebookEdit")
        } $HOME/.claude/hooks/${gate}`,
      ]]);

      const verifyFromWorktree = async () => {
        const before = snapshotInstallation(home);
        const result = await run("bash", [`${worktree}/scripts/install-hooks.sh`, "--check"], env);
        assertEquals(snapshotInstallation(home), before);
        return result;
      };

      // Matching primary-checkout installation checked from a separate review worktree passes.
      const matching = await verifyFromWorktree();
      assertEquals(matching.code, 0, matching.stdout + matching.stderr);
      assertStringIncludes(matching.stdout, "check passed (no drift)");

      // Divergent content in the reviewed worktree reports drift even though symlinks target mainRepo.
      const reviewedHook = `${worktree}/hooks/semver-push-reminder.sh`;
      const originalHook = await Deno.readTextFile(reviewedHook);
      await Deno.writeTextFile(reviewedHook, `${originalHook}\n# review change\n`);
      const contentDrift = await verifyFromWorktree();
      assertEquals(contentDrift.code, 1, contentDrift.stdout + contentDrift.stderr);
      assertStringIncludes(
        contentDrift.stderr,
        "drift: hook script semver-push-reminder.sh content",
      );
      assertStringIncludes(contentDrift.stderr, "error: drift detected");
      await Deno.writeTextFile(reviewedHook, originalHook);

      for (const checkout of [mainRepo, worktree]) {
        const wrapper = `${checkout}/hooks/semver-push-reminder.sh`;
        await Deno.chmod(wrapper, 0o644);
        try {
          const modeDrift = await verifyFromWorktree();
          assertEquals(modeDrift.code, 1, modeDrift.stdout + modeDrift.stderr);
          assertStringIncludes(modeDrift.stderr, `${wrapper} is not executable`);
        } finally {
          await Deno.chmod(wrapper, 0o755);
        }
      }

      // A live symlink pointing at the throwaway worktree instead of the primary checkout reports drift.
      const installedHook = `${home}/.claude/hooks/semver-push-reminder.sh`;
      await Deno.remove(installedHook);
      await Deno.symlink(reviewedHook, installedHook);
      const wrongTarget = await verifyFromWorktree();
      assertEquals(wrongTarget.code, 1, wrongTarget.stdout + wrongTarget.stderr);
      assertStringIncludes(
        wrongTarget.stderr,
        "drift: hook script semver-push-reminder.sh is not linked at",
      );
      assertStringIncludes(wrongTarget.stderr, "error: drift detected");
      await Deno.remove(installedHook);
      await Deno.symlink(`${mainRepo}/hooks/semver-push-reminder.sh`, installedHook);

      // Helper-only change in hooks/lib/ (wrappers identical) reports drift across checkouts.
      const reviewedHelper = `${worktree}/hooks/lib/check_production_media_change.ts`;
      const originalHelper = await Deno.readTextFile(reviewedHelper);
      await Deno.writeTextFile(reviewedHelper, `${originalHelper}\n// review helper change\n`);
      const helperDrift = await verifyFromWorktree();
      assertEquals(helperDrift.code, 1, helperDrift.stdout + helperDrift.stderr);
      assertStringIncludes(
        helperDrift.stderr,
        "drift: hook helper check_production_media_change.ts content",
      );
      assertStringIncludes(helperDrift.stderr, "error: drift detected");
      await Deno.writeTextFile(reviewedHelper, originalHelper);

      const comparatorFixture = await Deno.makeTempDir();
      try {
        const outside = `${comparatorFixture}/external-helper.ts`;
        const marker = `${comparatorFixture}/comparison-attempted`;
        const cmp = `${comparatorFixture}/cmp`;
        await Deno.writeTextFile(outside, "export {};\n");
        await Deno.writeTextFile(
          cmp,
          [
            "#!/usr/bin/env bash",
            'for arg in "$@"; do',
            '  if [[ "$arg" == "$FIXTURE_LINK" || "$arg" == "$FIXTURE_OUTSIDE" ]]; then',
            '    touch "$FIXTURE_MARKER"',
            "    exit 2",
            "  fi",
            "done",
            'exec /usr/bin/cmp "$@"',
          ].join("\n"),
        );
        await Deno.chmod(cmp, 0o755);
        for (const checkout of [mainRepo, worktree]) {
          const link = `${checkout}/hooks/lib/check_production_media_change.ts`;
          await Deno.rename(link, `${link}.fixture-original`);
          try {
            await Deno.symlink(outside, link);
            const before = snapshotInstallation(home);
            const result = await run("bash", [`${checkout}/scripts/install-hooks.sh`, "--check"], {
              ...env,
              PATH: `${comparatorFixture}:${Deno.env.get("PATH") ?? ""}`,
              FIXTURE_LINK: link,
              FIXTURE_MARKER: marker,
              FIXTURE_OUTSIDE: outside,
            });
            assertEquals(result.code, 1, result.stdout + result.stderr);
            assertStringIncludes(result.stderr, "checkout boundary violation");
            assertStringIncludes(result.stderr, "error: could not verify hook installation");
            assertEquals(await pathExists(marker), false, "unsafe path reached cmp");
            assertEquals(snapshotInstallation(home), before);
          } finally {
            await Deno.remove(link);
            await Deno.rename(`${link}.fixture-original`, link);
          }
        }
      } finally {
        await Deno.remove(comparatorFixture, { recursive: true });
      }

      // External implementation-only changes outside hooks/lib — a direct hook entry point
      // (memory-index), a transitive import (prune.ts), and the pre-push configured-Deno task
      // entry point (design:check-copies -> src/design-issue/cli.ts) — all report drift.
      for (
        const relExternal of [
          "src/memory-index/cli.ts",
          "src/prune-local-permission-allows/prune.ts",
          "src/design-issue/cli.ts",
        ]
      ) {
        const reviewedExternal = `${worktree}/${relExternal}`;
        const originalExternal = await Deno.readTextFile(reviewedExternal);
        await Deno.writeTextFile(
          reviewedExternal,
          `${originalExternal}\n// review external runtime change\n`,
        );
        const externalDrift = await verifyFromWorktree();
        assertEquals(externalDrift.code, 1, externalDrift.stdout + externalDrift.stderr);
        assertStringIncludes(
          externalDrift.stderr,
          `drift: hook runtime dependency ${relExternal} content`,
        );
        assertStringIncludes(externalDrift.stderr, "error: drift detected");
        await Deno.writeTextFile(reviewedExternal, originalExternal);
      }

      // A symlink inside the reviewed checkout pointing outside the checkout root is refused
      // as a verification failure (READ_FAILURE) rather than read or classified as repo-owned.
      const outsideTarget = `${home}/outside-dependency.ts`;
      await Deno.writeTextFile(outsideTarget, "export const leaked = true;\n");
      const reviewedDesignCli = `${worktree}/src/design-issue/cli.ts`;
      const originalDesignCli = await Deno.readTextFile(reviewedDesignCli);
      await Deno.remove(reviewedDesignCli);
      await Deno.symlink(outsideTarget, reviewedDesignCli);
      const boundaryEscape = await verifyFromWorktree();
      assertEquals(boundaryEscape.code, 1, boundaryEscape.stdout + boundaryEscape.stderr);
      assertStringIncludes(boundaryEscape.stderr, "error: could not verify hook installation");
      assert(!boundaryEscape.stderr.includes("error: drift detected"), boundaryEscape.stderr);
      await Deno.remove(reviewedDesignCli);
      await Deno.writeTextFile(reviewedDesignCli, originalDesignCli);

      // Divergent git-hooks content in the reviewed worktree also reports drift.
      const reviewedGitHook = `${worktree}/git-hooks/pre-push`;
      const originalGitHook = await Deno.readTextFile(reviewedGitHook);
      await Deno.writeTextFile(reviewedGitHook, `${originalGitHook}\n# review git-hook change\n`);
      const gitHookDrift = await verifyFromWorktree();
      assertEquals(gitHookDrift.code, 1, gitHookDrift.stdout + gitHookDrift.stderr);
      assertStringIncludes(gitHookDrift.stderr, "drift: git hook pre-push content");
      assertStringIncludes(gitHookDrift.stderr, "error: drift detected");
      await Deno.writeTextFile(reviewedGitHook, originalGitHook);

      // Removing a git hook in the review worktree flags the still-active canonical hook as drift.
      const reviewedRefTx = `${worktree}/git-hooks/reference-transaction`;
      const originalRefTx = await Deno.readTextFile(reviewedRefTx);
      await Deno.remove(reviewedRefTx);
      const extraGitHookDrift = await verifyFromWorktree();
      assertEquals(extraGitHookDrift.code, 1, extraGitHookDrift.stdout + extraGitHookDrift.stderr);
      assertStringIncludes(
        extraGitHookDrift.stderr,
        "drift: unexpected git hook reference-transaction",
      );
      assertStringIncludes(extraGitHookDrift.stderr, "error: drift detected");
      await Deno.writeTextFile(reviewedRefTx, originalRefTx);
      await Deno.chmod(reviewedRefTx, 0o755);

      // A mode-only change making a reviewed git hook non-executable (0644) while the installed
      // canonical copy stays executable (0755) reports drift.
      await Deno.chmod(reviewedRefTx, 0o644);
      const reviewedNonExecDrift = await verifyFromWorktree();
      assertEquals(
        reviewedNonExecDrift.code,
        1,
        reviewedNonExecDrift.stdout + reviewedNonExecDrift.stderr,
      );
      assertStringIncludes(reviewedNonExecDrift.stderr, "drift: git hook reference-transaction at");
      assertStringIncludes(reviewedNonExecDrift.stderr, "is not executable");
      assertStringIncludes(reviewedNonExecDrift.stderr, "error: drift detected");
      await Deno.chmod(reviewedRefTx, 0o755);

      // A non-executable installed git hook with matching bytes reports drift.
      const installedPrePush = `${mainRepo}/git-hooks/pre-push`;
      await Deno.chmod(installedPrePush, 0o644);
      const nonExecDrift = await verifyFromWorktree();
      assertEquals(nonExecDrift.code, 1, nonExecDrift.stdout + nonExecDrift.stderr);
      assertStringIncludes(nonExecDrift.stderr, "drift: git hook pre-push at");
      assertStringIncludes(nonExecDrift.stderr, "is not executable");
      assertStringIncludes(nonExecDrift.stderr, "error: drift detected");
      await Deno.chmod(installedPrePush, 0o755);

      // Restoring the worktree returns to clean agreement.
      const restored = await verifyFromWorktree();
      assertEquals(restored.code, 0, restored.stdout + restored.stderr);
      assertStringIncludes(restored.stdout, "check passed (no drift)");
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  });
});

Deno.test("install-hooks.sh --check reports drift when a rule is removed from settings", async () => {
  const hooksDir = await Deno.makeTempDir();
  const settingsDir = await Deno.makeTempDir();
  const settingsPath = `${settingsDir}/settings.json`;
  try {
    const installRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
    ]);
    assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

    // Remove DENY_RULES from settings.json
    const settings = JSON.parse(await Deno.readTextFile(settingsPath));
    settings.permissions.deny = [];
    await Deno.writeTextFile(settingsPath, JSON.stringify(settings, null, 2));

    const checkRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--check",
    ]);
    assert(checkRes.code !== 0, "expected --check to fail when rule is missing");
    assert(checkRes.stderr.includes("missing permissions.deny rule"));
    assert(checkRes.stderr.includes("error: drift detected"));
  } finally {
    await Deno.remove(hooksDir, { recursive: true });
    await Deno.remove(settingsDir, { recursive: true });
  }
});

Deno.test("install-hooks.sh --check reports drift when a hook symlink is missing", async () => {
  const hooksDir = await Deno.makeTempDir();
  const settingsDir = await Deno.makeTempDir();
  const settingsPath = `${settingsDir}/settings.json`;
  try {
    const installRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
    ]);
    assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

    // Remove one hook symlink
    await Deno.remove(`${hooksDir}/semver-push-reminder.sh`);

    const checkRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--check",
    ]);
    assert(checkRes.code !== 0, "expected --check to fail when hook symlink is removed");
    assert(checkRes.stderr.includes("drift: hook script semver-push-reminder.sh is not linked"));
  } finally {
    await Deno.remove(hooksDir, { recursive: true });
    await Deno.remove(settingsDir, { recursive: true });
  }
});

Deno.test("install-hooks.sh secret-scan gate fails closed with synthetic JWT fixture", async () => {
  const hooksDir = await Deno.makeTempDir();
  const settingsDir = await Deno.makeTempDir();
  const settingsPath = `${settingsDir}/settings.json`;
  // Varied per-segment, not repeated — the credential detector's
  // synthetic-value heuristic would otherwise auto-suppress an 8+ run of
  // the same character, defeating this "must fail closed" fixture.
  const jwtSecret = "eyJ" + variedFakeBody(20, 70) + "." + variedFakeBody(20, 71) + "." +
    variedFakeBody(20, 72);
  try {
    await Deno.writeTextFile(
      settingsPath,
      JSON.stringify({
        permissions: {
          allow: [`Bash(export TOKEN="${jwtSecret}")`],
        },
      }),
    );

    const installRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
    ]);
    assert(installRes.code !== 0, "secret-scan gate must fail closed");
    assert(installRes.stderr.includes("CREDENTIAL-SHAPED LITERAL(S) FOUND"));
    assert(installRes.stderr.includes("JWT token"));
    assert(
      !installRes.stderr.includes(jwtSecret),
      "secret literal value must not be leaked in output",
    );
  } finally {
    await Deno.remove(hooksDir, { recursive: true });
    await Deno.remove(settingsDir, { recursive: true });
  }
});

async function symlinkExists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch {
    return false;
  }
}

// --- Orphaned symlink detection and --check drift (web-jam-tools#430) ---

Deno.test(
  "install-hooks.sh prunes orphaned/dangling symlinks whose target no longer exists",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      const firstInstall = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(firstInstall.code, 0, firstInstall.stdout + firstInstall.stderr);

      // Create an orphaned dangling symlink in hooksDir
      const danglingPath = `${hooksDir}/retired-hook.sh`;
      await Deno.symlink(`${HOOKS_SRC_DIR}/retired-hook.sh`, danglingPath);
      assert(await symlinkExists(danglingPath), "dangling symlink created");

      const secondInstall = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(secondInstall.code, 0, secondInstall.stdout + secondInstall.stderr);
      assert(
        secondInstall.stdout.includes("retired-hook.sh: pruned orphaned symlink"),
        secondInstall.stdout,
      );
      assert(!(await symlinkExists(danglingPath)), "dangling symlink must be removed");
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh --check reports drift on dangling symlinks and stale entries",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      // 1. Add dangling symlink
      const danglingPath = `${hooksDir}/dangling-check.sh`;
      await Deno.symlink(`${HOOKS_SRC_DIR}/dangling-check.sh`, danglingPath);

      // 2. Add stale/retired hook entry in settings.json
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      settings.hooks.SessionStart.push({
        hooks: [{ type: "command", command: "$HOME/.claude/hooks/retired-start.sh" }],
      });
      await Deno.writeTextFile(settingsPath, JSON.stringify(settings, null, 2));

      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assert(checkRes.code !== 0, "expected --check to fail when drift is present");
      assert(checkRes.stderr.includes("drift: orphaned symlink dangling-check.sh"));
      assert(checkRes.stderr.includes("has retired SessionStart hook"));
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh --check reports drift when SessionEnd entry is removed from settings.json",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      // Verify SessionEnd is present and check passes initially
      const checkInitial = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assertEquals(checkInitial.code, 0, checkInitial.stdout + checkInitial.stderr);

      // Remove SessionEnd entry from settings.json
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      delete settings.hooks.SessionEnd;
      await Deno.writeTextFile(settingsPath, JSON.stringify(settings, null, 2));

      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assert(checkRes.code !== 0, "expected --check to fail when SessionEnd is removed");
      assert(checkRes.stderr.includes("missing SessionEnd hook"));
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh merges rules pointer into AGENTS.md, preserves pre-existing content, and is idempotent",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    const agentsMdPath = `${settingsDir}/AGENTS.md`;

    try {
      const initialContent =
        `# Pre-existing Header\n\nPre-existing intro text.\n\n## Pre-existing Section\nItem A\nItem B\n`;
      await Deno.writeTextFile(agentsMdPath, initialContent);

      const firstRun = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agents-md-path",
        agentsMdPath,
      ]);
      assertEquals(firstRun.code, 0, firstRun.stdout + firstRun.stderr);

      const contentAfterFirst = await Deno.readTextFile(agentsMdPath);
      assert(contentAfterFirst.includes("## Cross-AI hard rules"), "expected rules pointer header");
      assert(contentAfterFirst.includes("docs/cross-ai-rules.md"), "expected pointer target file");
      assert(contentAfterFirst.includes("# Pre-existing Header"), "pre-existing header preserved");
      assert(contentAfterFirst.includes("Item A"), "pre-existing body text preserved");

      // Idempotency: run a second time
      const secondRun = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agents-md-path",
        agentsMdPath,
      ]);
      assertEquals(secondRun.code, 0, secondRun.stdout + secondRun.stderr);

      const contentAfterSecond = await Deno.readTextFile(agentsMdPath);
      const pointerOccurrences = contentAfterSecond.split("## Cross-AI hard rules").length - 1;
      assertEquals(pointerOccurrences, 1, "rules pointer must not be duplicated on second run");

      // Check mode passes
      const checkRun = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agents-md-path",
        agentsMdPath,
        "--check",
      ]);
      assertEquals(checkRun.code, 0, checkRun.stdout + checkRun.stderr);
      assert(checkRun.stdout.includes("check passed"));
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh --check reports drift when AGENTS.md rules pointer is missing or out-of-date",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    const agentsMdPath = `${settingsDir}/AGENTS.md`;

    try {
      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agents-md-path",
        agentsMdPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      // Strip out the pointer from AGENTS.md to simulate drift
      await Deno.writeTextFile(agentsMdPath, "# Just Some Content\n\nNo rules pointer here.\n");

      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agents-md-path",
        agentsMdPath,
        "--check",
      ]);
      assert(
        checkRes.code !== 0,
        "expected --check to fail when AGENTS.md rules pointer is missing",
      );
      assert(checkRes.stderr.includes("out-of-date rules pointer"));
      assert(checkRes.stderr.includes("error: drift detected"));
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

// --- Retracting a rule that moved between deny and ask (web-jam-tools#525) ---
//
// Reproduces the exact live scenario recorded on the issue: --force-with-lease
// moved from DENY_RULES to ASK_RULES (web-jam-tools#523), but a settings.json
// still carries it in permissions.deny from before that move — which silently
// overrode the new ASK_RULES classification, since deny wins when a pattern is
// in both arrays.

Deno.test(
  "installing over a settings.json with a stale deny copy of an ASK_RULES pattern removes the stale copy",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      // Seed exactly the pre-#525 broken state: the pattern present in BOTH
      // arrays, as install-hooks.sh actually left it on Josh's laptop.
      await Deno.writeTextFile(
        settingsPath,
        JSON.stringify({
          permissions: {
            deny: [
              "Bash(git push --force-with-lease*)",
              "Bash(git push * --force-with-lease*)",
            ],
            ask: [
              "Bash(git push --force-with-lease*)",
              "Bash(git push * --force-with-lease*)",
            ],
          },
        }),
      );

      const res = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(res.code, 0, res.stdout + res.stderr);
      assert(
        res.stdout.includes(
          "removed permissions.deny rule Bash(git push --force-with-lease*) (now owned by permissions.ask)",
        ),
        res.stdout,
      );
      assert(
        res.stdout.includes(
          "removed permissions.deny rule Bash(git push * --force-with-lease*) (now owned by permissions.ask)",
        ),
        res.stdout,
      );

      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      assert(
        !settings.permissions.deny.includes("Bash(git push --force-with-lease*)"),
        "stale deny copy should have been removed",
      );
      assert(
        !settings.permissions.deny.includes("Bash(git push * --force-with-lease*)"),
        "stale deny copy should have been removed",
      );
      assert(
        settings.permissions.ask.includes("Bash(git push --force-with-lease*)"),
        "the ask copy should remain",
      );
      // Plain --force and every other remote-deleting shape stay denied —
      // this fix only retracts a pattern the OTHER array now owns.
      assert(
        settings.permissions.deny.includes("Bash(git push --force *)"),
        "plain --force must remain denied",
      );

      // Re-run: idempotent, reports no further changes.
      const second = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(second.code, 0, second.stdout + second.stderr);
      assert(
        second.stdout.includes("already up to date (no-op)"),
        `expected no-op on second run, got: ${second.stdout}`,
      );
      assert(
        !second.stdout.includes("removed permissions.deny rule"),
        `expected no further removals on second run, got: ${second.stdout}`,
      );

      // --check now passes clean (the both-arrays drift is gone).
      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assertEquals(checkRes.code, 0, checkRes.stdout + checkRes.stderr);
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "--check reports drift when a DENY_RULES/ASK_RULES pattern is present in both permissions lists",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      // Hand-add a stale deny copy of an ASK_RULES-owned pattern to simulate
      // drift accumulating after a clean install.
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      settings.permissions.deny.push("Bash(git push --force-with-lease*)");
      await Deno.writeTextFile(settingsPath, JSON.stringify(settings));

      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assert(checkRes.code !== 0, "expected --check to fail on a both-arrays pattern");
      assert(
        checkRes.stderr.includes(
          "permissions.deny rule Bash(git push --force-with-lease*) is also in permissions.ask (stale copy)",
        ),
        checkRes.stderr,
      );
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

// --- --bin-dir symlink for scripts/agents.sh (web-jam-tools#1174) ---

Deno.test(
  "install-hooks.sh --bin-dir creates agents symlink and --check detects missing link",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const binDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--bin-dir",
        binDir,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      const agentsSymlink = `${binDir}/agents`;
      assert(await pathExists(agentsSymlink), "expected agents to be symlinked in binDir");
      const lstat = await Deno.lstat(agentsSymlink);
      assert(lstat.isSymlink, "expected agents to be a symlink");
      const target = await Deno.readLink(agentsSymlink);
      assert(
        target.endsWith("scripts/agents.sh"),
        `expected target to end with scripts/agents.sh, got ${target}`,
      );

      const updateScriptsSymlink = `${binDir}/update-scripts`;
      assert(
        await pathExists(updateScriptsSymlink),
        "expected update-scripts to be symlinked in binDir",
      );
      assert(
        (await Deno.lstat(updateScriptsSymlink)).isSymlink,
        "expected update-scripts to be a symlink",
      );
      const updateTarget = await Deno.readLink(updateScriptsSymlink);
      assert(
        updateTarget.endsWith("scripts/update-scripts.sh"),
        `expected target to end with scripts/update-scripts.sh, got ${updateTarget}`,
      );

      // Clean check passes
      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--bin-dir",
        binDir,
        "--check",
      ]);
      assertEquals(checkRes.code, 0, checkRes.stdout + checkRes.stderr);

      // Remove the symlink -> --check reports drift
      await Deno.remove(agentsSymlink);
      const checkDriftRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--bin-dir",
        binDir,
        "--check",
      ]);
      assert(
        checkDriftRes.code !== 0,
        "expected --check to report drift when agents symlink is missing",
      );
      assert(
        checkDriftRes.stderr.includes("drift: agents script is not linked at"),
        checkDriftRes.stderr,
      );

      // Remove update-scripts too -> --check also reports it
      await Deno.remove(updateScriptsSymlink);
      const checkDrift2Res = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--bin-dir",
        binDir,
        "--check",
      ]);
      assert(
        checkDrift2Res.stderr.includes("drift: update-scripts script is not linked at"),
        checkDrift2Res.stderr,
      );
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
      await Deno.remove(binDir, { recursive: true });
    }
  },
);

// --- versioned autoMode section ---

Deno.test("install-hooks.sh installs the versioned autoMode, is idempotent, keeps other keys, and --check flags drift", async () => {
  const hooksDir = await Deno.makeTempDir();
  const settingsDir = await Deno.makeTempDir();
  const settingsPath = `${settingsDir}/settings.json`;
  const base = ["--hooks-dir", hooksDir, "--settings-path", settingsPath];
  try {
    await Deno.writeTextFile(settingsPath, JSON.stringify({ model: "opus" }));
    const first = await run("bash", [INSTALL_SCRIPT, ...base]);
    assertEquals(first.code, 0, first.stdout + first.stderr);
    const settings = JSON.parse(await Deno.readTextFile(settingsPath));
    assertEquals(settings.model, "opus");
    assertEquals(settings.autoMode.allow[0], "$defaults");
    assertEquals(settings.autoMode.soft_deny[0], "$defaults");
    assert(settings.autoMode.environment.some((e: string) => e.startsWith("**Trusted repo**")));
    assert(settings.autoMode.allow.some((e: string) => e.startsWith("Agent PR branches")));

    const second = await run("bash", [INSTALL_SCRIPT, ...base]);
    assertEquals(second.code, 0, second.stdout + second.stderr);
    assertEquals(JSON.parse(await Deno.readTextFile(settingsPath)), settings);
    assertEquals((await run("bash", [INSTALL_SCRIPT, ...base, "--check"])).code, 0);

    settings.autoMode.allow = ["$defaults"];
    await Deno.writeTextFile(settingsPath, JSON.stringify(settings));
    const check = await run("bash", [INSTALL_SCRIPT, ...base, "--check"]);
    assert(check.code !== 0, "expected --check to fail on autoMode drift");
    assert(check.stderr.includes("autoMode differs"));
    assert(
      check.stderr.includes('autoMode.allow: versioned entry missing: "Agent PR branches'),
      check.stderr,
    );
  } finally {
    await Deno.remove(hooksDir, { recursive: true });
    await Deno.remove(settingsDir, { recursive: true });
  }
});

// The object is replaced as a whole, so its path-bearing entries have to be
// true of the machine the installer runs on, not of one laptop.
Deno.test("install-hooks.sh builds the autoMode paths from HOME and the checkout's parent directory", async () => {
  const home = await Deno.makeTempDir();
  const hooksDir = await Deno.makeTempDir();
  const settingsDir = await Deno.makeTempDir();
  const settingsPath = `${settingsDir}/settings.json`;
  try {
    const res = await run(
      "bash",
      [INSTALL_SCRIPT, "--hooks-dir", hooksDir, "--settings-path", settingsPath],
      { HOME: home },
    );
    assertEquals(res.code, 0, res.stdout + res.stderr);
    const environment: string[] =
      JSON.parse(await Deno.readTextFile(settingsPath)).autoMode.environment;
    // REPO_ROOT ends with a slash; the repos directory is its parent.
    const reposDir = REPO_ROOT.replace(/\/[^/]+\/$/, "");
    assertEquals(
      environment.find((e) => e.startsWith("**Trusted repo**")),
      `**Trusted repo**: every git repo under ${reposDir}/ (GitHub org WebJamApps) and every worktree of them under /tmp/. Sessions start in ${home} and routinely work across these repos.`,
    );
    const visibility = environment.find((e) => e.startsWith("**Repository visibility**"));
    assert(visibility?.includes(`repo path ${home} has no remotes`), visibility);
    for (const entry of environment) {
      assert(!entry.includes("__HOME__") && !entry.includes("__REPOS_DIR__"), entry);
    }
  } finally {
    await Deno.remove(home, { recursive: true });
    await Deno.remove(hooksDir, { recursive: true });
    await Deno.remove(settingsDir, { recursive: true });
  }
});

// --- versioned skillOverrides section (web-jam-tools#1240) ---

Deno.test(
  "install-hooks.sh installs the versioned skillOverrides (30 entries name-only), is idempotent, keeps other keys, and --check flags drift",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    const agyHooksPath = `${settingsDir}/hooks.json`;
    const base = ["--hooks-dir", hooksDir, "--settings-path", settingsPath];
    try {
      await Deno.writeTextFile(settingsPath, JSON.stringify({ model: "opus" }));
      const first = await run("bash", [INSTALL_SCRIPT, ...base]);
      assertEquals(first.code, 0, first.stdout + first.stderr);
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      assertEquals(settings.model, "opus");
      assert(settings.skillOverrides && typeof settings.skillOverrides === "object");
      const limits = JSON.parse(
        await Deno.readTextFile(`${REPO_ROOT}src/session-load/limits.json`),
      );
      const keys = Object.keys(settings.skillOverrides).sort();
      assertEquals(keys, [...limits.bundledSkills.skills].sort());
      for (const key of keys) {
        assertEquals(settings.skillOverrides[key], "name-only");
      }
      // Verify both document skills and built-in skills are present
      assert(keys.includes("anthropic-skills:pdf"));
      assert(keys.includes("keybindings-help"));

      // agy surface: no skillOverrides written
      const agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
      assertEquals(agyHooks.skillOverrides, undefined);

      // Second run is idempotent (no-op)
      const second = await run("bash", [INSTALL_SCRIPT, ...base]);
      assertEquals(second.code, 0, second.stdout + second.stderr);
      assertEquals(JSON.parse(await Deno.readTextFile(settingsPath)), settings);
      assertEquals((await run("bash", [INSTALL_SCRIPT, ...base, "--check"])).code, 0);

      // Drift check when an entry is edited
      settings.skillOverrides["keybindings-help"] = "full";
      await Deno.writeTextFile(settingsPath, JSON.stringify(settings));
      const checkDiff = await run("bash", [INSTALL_SCRIPT, ...base, "--check"]);
      assert(checkDiff.code !== 0, "expected --check to fail on skillOverrides value drift");
      assert(checkDiff.stderr.includes("skillOverrides differs"), checkDiff.stderr);
      assert(
        checkDiff.stderr.includes("skillOverrides.keybindings-help: value differs"),
        checkDiff.stderr,
      );

      // Drift check when an entry is missing
      delete settings.skillOverrides["anthropic-skills:pdf"];
      await Deno.writeTextFile(settingsPath, JSON.stringify(settings));
      const checkMissing = await run("bash", [INSTALL_SCRIPT, ...base, "--check"]);
      assert(checkMissing.code !== 0, "expected --check to fail on missing skillOverrides entry");
      assert(
        checkMissing.stderr.includes("skillOverrides.anthropic-skills:pdf: key is missing"),
        checkMissing.stderr,
      );
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh refuses install when limits.json bundledSkills.skills is invalid or length mismatches totalCount",
  async () => {
    await withTempWorktree(async (worktreePath) => {
      const sandbox = await Deno.makeTempDir();
      const hooksDir = `${sandbox}/hooks`;
      const settingsPath = `${sandbox}/settings.json`;
      const base = [
        `${worktreePath}/scripts/install-hooks.sh`,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ];
      try {
        await Deno.writeTextFile(settingsPath, JSON.stringify({ model: "opus" }));
        const limitsPath = `${worktreePath}/src/session-load/limits.json`;
        const limits = JSON.parse(await Deno.readTextFile(limitsPath));
        limits.bundledSkills.skills.pop();
        await Deno.writeTextFile(limitsPath, JSON.stringify(limits));

        const res = await run("bash", base);
        assert(res.code !== 0, "expected install-hooks.sh to fail on invalid bundledSkills");
        assert(
          res.stderr.includes("expected bundledSkills.skills to be an array of length"),
          res.stderr,
        );
      } finally {
        await Deno.remove(sandbox, { recursive: true });
      }
    });
  },
);

Deno.test(
  "install-hooks.sh replaces old agy Stop entry with finished moment, and --check flags old entry as drift (web-jam-tools#1211)",
  async () => {
    const sandbox = await Deno.makeTempDir();
    const hooksDir = `${sandbox}/hooks`;
    const settingsPath = `${sandbox}/settings.json`;
    const agyHooksPath = `${sandbox}/hooks.json`;
    const base = [INSTALL_SCRIPT, "--hooks-dir", hooksDir, "--settings-path", settingsPath];
    try {
      // 1. Initial run installs clean config
      const initial = await run("bash", base);
      assertEquals(initial.code, 0, initial.stdout + initial.stderr);

      // Verify the new Stop entry was installed
      let agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
      assertEquals(agyHooks.hooks.Stop, [
        { type: "command", command: "$HOME/.claude/hooks/agent-alert.sh agy finished" },
      ]);

      // --check passes when up to date
      const checkClean = await run("bash", [...base, "--check"]);
      assertEquals(checkClean.code, 0, checkClean.stdout + checkClean.stderr);

      // 2. Simulate pre-existing / old Stop entry without finished moment
      agyHooks.hooks.Stop = [
        { type: "command", command: "$HOME/.claude/hooks/agent-alert.sh agy" },
      ];
      await Deno.writeTextFile(agyHooksPath, JSON.stringify(agyHooks, null, 2) + "\n");

      // 3. --check must report drift and fail
      const checkDrift = await run("bash", [...base, "--check"]);
      assertEquals(checkDrift.code, 1, "expected drift check to fail");
      assert(
        checkDrift.stderr.includes(
          "missing Stop hook $HOME/.claude/hooks/agent-alert.sh agy finished",
        ),
        `expected missing new Stop hook warning, got: ${checkDrift.stderr}`,
      );
      assert(
        checkDrift.stderr.includes("has retired Stop hook $HOME/.claude/hooks/agent-alert.sh agy"),
        `expected retired old Stop hook warning, got: ${checkDrift.stderr}`,
      );

      // 4. Running install-hooks.sh replaces the old entry with the new one
      const reInstall = await run("bash", base);
      assertEquals(reInstall.code, 0, reInstall.stdout + reInstall.stderr);

      agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
      assertEquals(agyHooks.hooks.Stop, [
        { type: "command", command: "$HOME/.claude/hooks/agent-alert.sh agy finished" },
      ]);

      // 5. --check passes again
      const checkAfter = await run("bash", [...base, "--check"]);
      assertEquals(checkAfter.code, 0, checkAfter.stdout + checkAfter.stderr);
    } finally {
      await Deno.remove(sandbox, { recursive: true });
    }
  },
);

// --- Part R MCP deny and ask rules (R-39, R-40, R-42, R-43, web-jam-tools#448) ---

Deno.test(
  "install-hooks.sh registers Part R deny and ask rules with control tests (web-jam-tools#448)",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      const res = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(res.code, 0, res.stdout + res.stderr);

      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      const deny: string[] = settings.permissions?.deny ?? [];
      const ask: string[] = settings.permissions?.ask ?? [];

      // R-39 & R-43 (D-30): local Google Drive deleteItem, addPermission, and updatePermission ask
      for (
        const driveAskTool of [
          "mcp__google-drive__deleteItem",
          "mcp__google-drive__addPermission",
          "mcp__google-drive__updatePermission",
        ]
      ) {
        assert(
          ask.includes(driveAskTool),
          `${driveAskTool} must be in permissions.ask`,
        );
        assert(
          !deny.includes(driveAskTool),
          `${driveAskTool} must not be denied`,
        );
      }
      // R-39 control tests: read/list operations are not in ask or deny
      for (
        const allowedTool of [
          "mcp__google-drive__listFolder",
          "mcp__google-drive__downloadFile",
          "mcp__google-drive__search",
        ]
      ) {
        assert(!ask.includes(allowedTool), `${allowedTool} must not be in permissions.ask`);
        assert(!deny.includes(allowedTool), `${allowedTool} must not be in permissions.deny`);
      }

      // R-40: mcp__gmail__send_email denied (irreversible send)
      assert(
        deny.includes("mcp__gmail__send_email"),
        "mcp__gmail__send_email must be in permissions.deny",
      );
      // R-40 control tests: drafting and reads remain permitted
      for (
        const permittedTool of [
          "mcp__gmail__draft_email",
          "mcp__gmail__read_email",
          "mcp__gmail__search_emails",
        ]
      ) {
        assert(
          !deny.includes(permittedTool),
          `${permittedTool} must not be in permissions.deny`,
        );
      }

      // R-42: Composio connection-management and remote execution denied
      const composioDenies = [
        "mcp__claude_ai_Composio__COMPOSIO_MANAGE_CONNECTIONS",
        "mcp__claude_ai_Composio__COMPOSIO_REMOTE_BASH_TOOL",
        "mcp__claude_ai_Composio__COMPOSIO_REMOTE_WORKBENCH",
      ];
      for (const tool of composioDenies) {
        assert(deny.includes(tool), `${tool} must be in permissions.deny`);
      }
      // R-42 control tests: safe Composio read/schema tools are not denied
      for (
        const permittedTool of [
          "mcp__claude_ai_Composio__COMPOSIO_SEARCH_TOOLS",
          "mcp__claude_ai_Composio__COMPOSIO_GET_TOOL_SCHEMAS",
          "mcp__claude_ai_Composio__COMPOSIO_WAIT_FOR_CONNECTIONS",
        ]
      ) {
        assert(
          !deny.includes(permittedTool),
          `${permittedTool} must not be in permissions.deny`,
        );
      }

      assert(
        deny.includes("mcp__claude_ai_Gmail__*"),
        "whole hosted Gmail connector must be denied",
      );
      assertEquals(deny.filter((rule) => rule.startsWith("mcp__claude_ai_Gmail__")), [
        "mcp__claude_ai_Gmail__*",
      ]);

      // R-43 (D-30): Hosted Google Drive connector write tools denied (local server is sanctioned laptop path)
      const hostedDriveWrites = [
        "mcp__claude_ai_Google_Drive__copy_file",
        "mcp__claude_ai_Google_Drive__create_file",
        "mcp__claude_ai_Google_Drive__share_file",
      ];
      for (const tool of hostedDriveWrites) {
        assert(deny.includes(tool), `hosted Drive write tool ${tool} must be in permissions.deny`);
      }
      // R-43 Drive control tests: hosted Drive reads are not denied
      for (
        const readTool of [
          "mcp__claude_ai_Google_Drive__get_file_metadata",
          "mcp__claude_ai_Google_Drive__get_file_permissions",
          "mcp__claude_ai_Google_Drive__list_recent_files",
          "mcp__claude_ai_Google_Drive__read_file_content",
          "mcp__claude_ai_Google_Drive__search_files",
          "mcp__claude_ai_Google_Drive__download_file_content",
        ]
      ) {
        assert(
          !deny.includes(readTool),
          `hosted Drive read tool ${readTool} must not be in permissions.deny`,
        );
      }
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh strips deleteItem, addPermission, updatePermission, and denied tools from permissions.allow (R-39, R-40, R-43, web-jam-tools#448)",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      // Pre-populate settings.json with Drive ask tools and send_email in permissions.allow
      const initialSettings = {
        permissions: {
          allow: [
            "mcp__google-drive__deleteItem",
            "mcp__google-drive__addPermission",
            "mcp__google-drive__updatePermission",
            "mcp__gmail__send_email",
            "mcp__google-drive__listFolder",
          ],
        },
      };
      await Deno.writeTextFile(settingsPath, JSON.stringify(initialSettings, null, 2));

      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);
      assert(
        installRes.stdout.includes(
          "removed permissions.allow rule mcp__google-drive__deleteItem (now owned by permissions.ask)",
        ),
        installRes.stdout,
      );
      assert(
        installRes.stdout.includes(
          "removed permissions.allow rule mcp__google-drive__addPermission (now owned by permissions.ask)",
        ),
        installRes.stdout,
      );
      assert(
        installRes.stdout.includes(
          "removed permissions.allow rule mcp__google-drive__updatePermission (now owned by permissions.ask)",
        ),
        installRes.stdout,
      );
      assert(
        installRes.stdout.includes(
          "removed permissions.allow rule mcp__gmail__send_email (now owned by permissions.deny)",
        ),
        installRes.stdout,
      );

      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      assert(
        !settings.permissions.allow.includes("mcp__google-drive__deleteItem"),
        "mcp__google-drive__deleteItem must be stripped from permissions.allow",
      );
      assert(
        !settings.permissions.allow.includes("mcp__google-drive__addPermission"),
        "mcp__google-drive__addPermission must be stripped from permissions.allow",
      );
      assert(
        !settings.permissions.allow.includes("mcp__google-drive__updatePermission"),
        "mcp__google-drive__updatePermission must be stripped from permissions.allow",
      );
      assert(
        !settings.permissions.allow.includes("mcp__gmail__send_email"),
        "mcp__gmail__send_email must be stripped from permissions.allow",
      );
      assert(
        settings.permissions.allow.includes("mcp__google-drive__listFolder"),
        "unowned allow rule mcp__google-drive__listFolder must survive",
      );
      assert(
        settings.permissions.ask.includes("mcp__google-drive__deleteItem"),
        "mcp__google-drive__deleteItem must be in permissions.ask",
      );
      assert(
        settings.permissions.ask.includes("mcp__google-drive__addPermission"),
        "mcp__google-drive__addPermission must be in permissions.ask",
      );
      assert(
        settings.permissions.ask.includes("mcp__google-drive__updatePermission"),
        "mcp__google-drive__updatePermission must be in permissions.ask",
      );
      assert(
        settings.permissions.deny.includes("mcp__gmail__send_email"),
        "mcp__gmail__send_email must be in permissions.deny",
      );

      // Verify --check passes cleanly
      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assertEquals(checkRes.code, 0, checkRes.stdout + checkRes.stderr);
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh --check reports drift and exits non-zero when permissions.allow contains Drive permission tools (R-43, web-jam-tools#448)",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      // First install cleanly into an empty settings file
      await Deno.writeTextFile(
        settingsPath,
        JSON.stringify({ permissions: { allow: [] } }, null, 2),
      );
      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      // Now contaminate permissions.allow with addPermission and updatePermission
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      settings.permissions.allow.push(
        "mcp__google-drive__addPermission",
        "mcp__google-drive__updatePermission",
      );
      await Deno.writeTextFile(settingsPath, JSON.stringify(settings, null, 2));

      // Run install-hooks.sh --check and verify it catches the stale allow rules
      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assertEquals(checkRes.code, 1, "check must exit 1 on drift");
      assert(
        checkRes.stderr.includes(
          "permissions.allow rule mcp__google-drive__addPermission is also in permissions.ask (stale copy)",
        ),
        checkRes.stderr,
      );
      assert(
        checkRes.stderr.includes(
          "permissions.allow rule mcp__google-drive__updatePermission is also in permissions.ask (stale copy)",
        ),
        checkRes.stderr,
      );
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

// --- web-jam-tools#1232: installer stops setting Claude Code defaultMode ---

Deno.test(
  "install-hooks.sh preserves permissions.defaultMode auto and --check reports no defaultMode drift",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      // Criterion 1: initial settings has permissions.defaultMode = "auto"
      await Deno.writeTextFile(
        settingsPath,
        JSON.stringify({ permissions: { defaultMode: "auto" } }, null, 2),
      );

      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      // Verify defaultMode is preserved as "auto"
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      assertEquals(settings.permissions?.defaultMode, "auto");

      // Criterion 4: --check prints no line about permissions.defaultMode and causes no drift error
      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assertEquals(checkRes.code, 0, checkRes.stdout + checkRes.stderr);
      assert(
        !checkRes.stdout.includes("defaultMode"),
        `check stdout must not mention defaultMode: ${checkRes.stdout}`,
      );
      assert(
        !checkRes.stderr.includes("defaultMode"),
        `check stderr must not mention defaultMode: ${checkRes.stderr}`,
      );
      assert(
        !checkRes.stderr.includes("drift detected"),
        `check must not detect drift: ${checkRes.stderr}`,
      );
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh preserves permissions.defaultMode acceptEdits and --check reports no defaultMode drift",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      // Criterion 2: initial settings has permissions.defaultMode = "acceptEdits"
      await Deno.writeTextFile(
        settingsPath,
        JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }, null, 2),
      );

      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      // Verify defaultMode is preserved as "acceptEdits"
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      assertEquals(settings.permissions?.defaultMode, "acceptEdits");

      // Criterion 4: --check prints no line about permissions.defaultMode and causes no drift error
      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assertEquals(checkRes.code, 0, checkRes.stdout + checkRes.stderr);
      assert(
        !checkRes.stdout.includes("defaultMode"),
        `check stdout must not mention defaultMode: ${checkRes.stdout}`,
      );
      assert(
        !checkRes.stderr.includes("defaultMode"),
        `check stderr must not mention defaultMode: ${checkRes.stderr}`,
      );
      assert(
        !checkRes.stderr.includes("drift detected"),
        `check must not detect drift: ${checkRes.stderr}`,
      );
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh preserves settings with no permissions.defaultMode key and --check reports no defaultMode drift",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    try {
      // Criterion 3: initial settings has no permissions.defaultMode key
      await Deno.writeTextFile(
        settingsPath,
        JSON.stringify({}, null, 2),
      );

      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      // Verify no permissions.defaultMode key was added
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      assertEquals(settings.permissions?.defaultMode, undefined);
      assert(
        !("defaultMode" in (settings.permissions ?? {})),
        "permissions object must not have defaultMode key",
      );

      // Criterion 4: --check prints no line about permissions.defaultMode and causes no drift error
      const checkRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--check",
      ]);
      assertEquals(checkRes.code, 0, checkRes.stdout + checkRes.stderr);
      assert(
        !checkRes.stdout.includes("defaultMode"),
        `check stdout must not mention defaultMode: ${checkRes.stdout}`,
      );
      assert(
        !checkRes.stderr.includes("defaultMode"),
        `check stderr must not mention defaultMode: ${checkRes.stderr}`,
      );
      assert(
        !checkRes.stderr.includes("drift detected"),
        `check must not detect drift: ${checkRes.stderr}`,
      );
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

// --- Safety rules symlinks (web-jam-tools#1415) ---

Deno.test(
  "install-hooks.sh symlinks docs/safety-rules.md to agy and codex AGENTS.md, backs up pre-existing regular files, and is idempotent",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    const agyDir = `${settingsDir}/gemini`;
    const codexDir = `${settingsDir}/codex`;
    await Deno.mkdir(agyDir, { recursive: true });
    await Deno.mkdir(codexDir, { recursive: true });
    const agySafetyRulesPath = `${agyDir}/AGENTS.md`;
    const codexSafetyRulesPath = `${codexDir}/AGENTS.md`;

    try {
      // Pre-existing regular files should be backed up
      await Deno.writeTextFile(agySafetyRulesPath, "# Pre-existing agy rules\n");
      await Deno.writeTextFile(codexSafetyRulesPath, "# Pre-existing codex rules\n");

      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agy-safety-rules-path",
        agySafetyRulesPath,
        "--codex-safety-rules-path",
        codexSafetyRulesPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);
      assert(
        installRes.stdout.includes(
          "agy AGENTS.md: replaced existing file (backed up to AGENTS.md.bak-",
        ),
        `expected backup message for agy: ${installRes.stdout}`,
      );
      assert(
        installRes.stdout.includes(
          "codex AGENTS.md: replaced existing file (backed up to AGENTS.md.bak-",
        ),
        `expected backup message for codex: ${installRes.stdout}`,
      );

      // Verify backup files exist and contain pre-existing content
      const agyBackups = [...Deno.readDirSync(agyDir)].filter((e) =>
        e.name.startsWith("AGENTS.md.bak-")
      );
      assertEquals(agyBackups.length, 1);
      assertEquals(
        await Deno.readTextFile(`${agyDir}/${agyBackups[0].name}`),
        "# Pre-existing agy rules\n",
      );

      const codexBackups = [...Deno.readDirSync(codexDir)].filter((e) =>
        e.name.startsWith("AGENTS.md.bak-")
      );
      assertEquals(codexBackups.length, 1);
      assertEquals(
        await Deno.readTextFile(`${codexDir}/${codexBackups[0].name}`),
        "# Pre-existing codex rules\n",
      );

      // Verify symlinks point to docs/safety-rules.md
      const expectedRealTarget = await Deno.realPath(SAFETY_RULES_SRC);
      const agyLstat = await Deno.lstat(agySafetyRulesPath);
      assert(agyLstat.isSymlink, "expected agySafetyRulesPath to be a symlink");
      assertEquals(await Deno.realPath(agySafetyRulesPath), expectedRealTarget);

      const codexLstat = await Deno.lstat(codexSafetyRulesPath);
      assert(codexLstat.isSymlink, "expected codexSafetyRulesPath to be a symlink");
      assertEquals(await Deno.realPath(codexSafetyRulesPath), expectedRealTarget);

      // Idempotency: re-running does not replace symlink or create additional backups
      const secondRun = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agy-safety-rules-path",
        agySafetyRulesPath,
        "--codex-safety-rules-path",
        codexSafetyRulesPath,
      ]);
      assertEquals(secondRun.code, 0, secondRun.stdout + secondRun.stderr);
      assert(
        secondRun.stdout.includes("agy AGENTS.md: ok (symlink already present)"),
        `expected agy ok message: ${secondRun.stdout}`,
      );
      assert(
        secondRun.stdout.includes("codex AGENTS.md: ok (symlink already present)"),
        `expected codex ok message: ${secondRun.stdout}`,
      );
      const agyBackupsAfter = [...Deno.readDirSync(agyDir)].filter((e) =>
        e.name.startsWith("AGENTS.md.bak-")
      );
      assertEquals(agyBackupsAfter.length, 1);
      const codexBackupsAfter = [...Deno.readDirSync(codexDir)].filter((e) =>
        e.name.startsWith("AGENTS.md.bak-")
      );
      assertEquals(codexBackupsAfter.length, 1);
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh --check reports drift when agy or codex safety rules symlink is missing or drifted",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    const agySafetyRulesPath = `${settingsDir}/gemini-AGENTS.md`;
    const codexSafetyRulesPath = `${settingsDir}/codex-AGENTS.md`;

    try {
      const installRes = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agy-safety-rules-path",
        agySafetyRulesPath,
        "--codex-safety-rules-path",
        codexSafetyRulesPath,
      ]);
      assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

      // Clean check passes
      const cleanCheck = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agy-safety-rules-path",
        agySafetyRulesPath,
        "--codex-safety-rules-path",
        codexSafetyRulesPath,
        "--check",
      ]);
      assertEquals(cleanCheck.code, 0, cleanCheck.stdout + cleanCheck.stderr);
      assert(cleanCheck.stdout.includes("check passed (no drift)"));

      // Drift on agy: remove symlink and replace with regular file
      await Deno.remove(agySafetyRulesPath);
      await Deno.writeTextFile(agySafetyRulesPath, "# not a symlink\n");

      const agyDriftCheck = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agy-safety-rules-path",
        agySafetyRulesPath,
        "--codex-safety-rules-path",
        codexSafetyRulesPath,
        "--check",
      ]);
      assert(
        agyDriftCheck.code !== 0,
        "expected --check to fail when agy safety rules symlink is not a link",
      );
      assert(
        agyDriftCheck.stderr.includes("drift: agy safety rules file is not linked"),
        `expected agy drift message: ${agyDriftCheck.stderr}`,
      );
      assert(agyDriftCheck.stderr.includes("error: drift detected"));

      // Restore agy symlink and break codex symlink (remove completely)
      await Deno.remove(agySafetyRulesPath);
      await Deno.symlink(SAFETY_RULES_SRC, agySafetyRulesPath);
      await Deno.remove(codexSafetyRulesPath);

      const codexDriftCheck = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agy-safety-rules-path",
        agySafetyRulesPath,
        "--codex-safety-rules-path",
        codexSafetyRulesPath,
        "--check",
      ]);
      assert(
        codexDriftCheck.code !== 0,
        "expected --check to fail when codex safety rules symlink is missing",
      );
      assert(
        codexDriftCheck.stderr.includes("drift: codex safety rules file is not linked"),
        `expected codex drift message: ${codexDriftCheck.stderr}`,
      );
      assert(codexDriftCheck.stderr.includes("error: drift detected"));
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh with default destinations links docs/safety-rules.md to $HOME/.gemini/AGENTS.md and $HOME/.codex/AGENTS.md",
  async () => {
    const home = await Deno.makeTempDir();
    try {
      const res = await run(
        "bash",
        [
          INSTALL_SCRIPT,
          "--force",
        ],
        { HOME: home },
      );
      assertEquals(res.code, 0, res.stdout + res.stderr);

      const expectedRealTarget = await Deno.realPath(SAFETY_RULES_SRC);
      const agyRules = `${home}/.gemini/AGENTS.md`;
      const codexRules = `${home}/.codex/AGENTS.md`;

      assert(await pathExists(agyRules), "expected $HOME/.gemini/AGENTS.md to exist");
      const agyLstat = await Deno.lstat(agyRules);
      assert(agyLstat.isSymlink, "expected $HOME/.gemini/AGENTS.md to be a symlink");
      assertEquals(await Deno.realPath(agyRules), expectedRealTarget);

      assert(await pathExists(codexRules), "expected $HOME/.codex/AGENTS.md to exist");
      const codexLstat = await Deno.lstat(codexRules);
      assert(codexLstat.isSymlink, "expected $HOME/.codex/AGENTS.md to be a symlink");
      assertEquals(await Deno.realPath(codexRules), expectedRealTarget);

      // Claude Code settings.json must NOT contain safety-rules references
      const claudeSettings = `${home}/.claude/settings.json`;
      if (await pathExists(claudeSettings)) {
        const content = await Deno.readTextFile(claudeSettings);
        assert(
          !content.includes("safety-rules"),
          "Claude settings.json must not reference safety-rules",
        );
      }

      // Check mode passes against the installed HOME
      const checkRes = await run(
        "bash",
        [
          INSTALL_SCRIPT,
          "--force",
          "--check",
        ],
        { HOME: home },
      );
      assertEquals(checkRes.code, 0, checkRes.stdout + checkRes.stderr);
      assert(checkRes.stdout.includes("check passed (no drift)"));
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  },
);

Deno.test(
  "scripts/install-hooks.sh does not install retired memory-cleanup-reminder hook",
  async () => {
    const home = await Deno.makeTempDir();
    try {
      const res = await run(
        "bash",
        [
          INSTALL_SCRIPT,
          "--force",
        ],
        { HOME: home },
      );
      assertEquals(res.code, 0, res.stdout + res.stderr);

      const claudeSettings = `${home}/.claude/settings.json`;
      assert(await pathExists(claudeSettings), "settings.json should exist");
      const content = await Deno.readTextFile(claudeSettings);
      assert(
        !content.includes("memory-cleanup-reminder"),
        "settings.json must not reference memory-cleanup-reminder",
      );

      const hookFile = `${home}/.claude/hooks/memory-cleanup-reminder.sh`;
      assert(
        !(await pathExists(hookFile)),
        "memory-cleanup-reminder.sh symlink should not be created",
      );
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh sets git config --global core.hooksPath to the canonical clone's git-hooks directory, handles drift check, and leaves agent hooks untouched",
  async () => {
    const home = await Deno.makeTempDir();
    try {
      // 1. Install with redirected temp HOME
      const res = await run(
        "bash",
        [
          INSTALL_SCRIPT,
          "--force",
        ],
        { HOME: home },
      );
      assertEquals(res.code, 0, res.stdout + res.stderr);

      // Verify core.hooksPath was set in temp HOME's git config
      const gitHooksPathRes = await run(
        "git",
        ["config", "--global", "--get", "core.hooksPath"],
        { HOME: home },
      );
      assertEquals(
        gitHooksPathRes.code,
        0,
        `Failed to get core.hooksPath: ${gitHooksPathRes.stderr}`,
      );
      const setHooksPath = gitHooksPathRes.stdout.trim();
      const expectedHooksPath = await Deno.realPath(`${REPO_ROOT}git-hooks`);
      assertEquals(await Deno.realPath(setHooksPath), expectedHooksPath);

      // Verify Claude ~/.claude/hooks does NOT contain pre-push
      const claudePrePush = `${home}/.claude/hooks/pre-push`;
      assert(
        !(await pathExists(claudePrePush)),
        "pre-push must not be symlinked into ~/.claude/hooks",
      );

      // Verify agy and codex hooks do not register pre-push
      const agyHooksFile = `${home}/.gemini/config/hooks.json`;
      if (await pathExists(agyHooksFile)) {
        const agyContent = await Deno.readTextFile(agyHooksFile);
        assert(!agyContent.includes("pre-push"), "agy hooks.json must not register pre-push");
      }
      const codexHooksFile = `${home}/.codex/hooks.json`;
      if (await pathExists(codexHooksFile)) {
        const codexContent = await Deno.readTextFile(codexHooksFile);
        assert(!codexContent.includes("pre-push"), "codex hooks.json must not register pre-push");
      }

      // 2. Drift check passes when correctly set
      const checkClean = await run(
        "bash",
        [
          INSTALL_SCRIPT,
          "--force",
          "--check",
        ],
        { HOME: home },
      );
      assertEquals(checkClean.code, 0, checkClean.stdout + checkClean.stderr);
      assert(checkClean.stdout.includes("check passed (no drift)"));

      // 3. Drift check fails when core.hooksPath is unset
      await run(
        "git",
        ["config", "--global", "--unset", "core.hooksPath"],
        { HOME: home },
      );
      const checkUnset = await run(
        "bash",
        [
          INSTALL_SCRIPT,
          "--force",
          "--check",
        ],
        { HOME: home },
      );
      assert(checkUnset.code !== 0, "Drift check must fail when core.hooksPath is unset");
      assert(
        checkUnset.stderr.includes("drift: git config --global core.hooksPath is unset"),
        checkUnset.stderr,
      );

      // 4. Drift check fails when core.hooksPath points elsewhere
      await run(
        "git",
        ["config", "--global", "core.hooksPath", "/tmp/unrelated-hooks"],
        { HOME: home },
      );
      const checkWrong = await run(
        "bash",
        [
          INSTALL_SCRIPT,
          "--force",
          "--check",
        ],
        { HOME: home },
      );
      assert(checkWrong.code !== 0, "Drift check must fail when core.hooksPath points elsewhere");
      assert(
        checkWrong.stderr.includes("does not point to"),
        checkWrong.stderr,
      );
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  },
);

Deno.test(
  "install-hooks.sh registers block-production-media-change.sh on Claude Code and agy and writes the 10 joshandmariamusic Edit deny rules (web-jam-tools#1580)",
  async () => {
    const home = await Deno.makeTempDir();
    try {
      const hooksDir = `${home}/.claude/hooks`;
      const settingsPath = `${home}/.claude/settings.json`;
      const agyHooksPath = `${home}/.gemini/config/hooks.json`;
      const res = await run(
        "bash",
        [
          INSTALL_SCRIPT,
          "--hooks-dir",
          hooksDir,
          "--settings-path",
          settingsPath,
          "--agy-hooks-path",
          agyHooksPath,
        ],
        { HOME: home },
      );
      assertEquals(res.code, 0, res.stdout + res.stderr);

      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      const preToolGroups = settings?.hooks?.PreToolUse ?? [];
      const hasClaudeHook = preToolGroups.some(
        (g: { matcher?: string; hooks?: { command?: string }[] }) =>
          g.matcher === "Bash|Edit|Write|NotebookEdit" &&
          g.hooks?.some((h) =>
            h.command === "$HOME/.claude/hooks/block-production-media-change.sh"
          ),
      );
      assert(
        hasClaudeHook,
        "Expected Claude Code PreToolUse to include block-production-media-change.sh",
      );

      const denyList: string[] = settings?.permissions?.deny ?? [];
      for (const ext of ["mp3", "wav", "m4a", "mp4", "mov", "jpg", "jpeg", "png", "webp", "gif"]) {
        const pattern = `Edit(//home/joshua/Dropbox/joshandmariamusic/**/*.${ext})`;
        assert(denyList.includes(pattern), `Missing deny rule: ${pattern}`);
      }

      const agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
      const agyPreToolGroups = agyHooks?.hooks?.PreToolUse ?? [];
      const expectedB64 = btoa("Bash|Edit|Write|NotebookEdit|AgyUntranslated");
      const expectedAgyCmd =
        `$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${expectedB64} $HOME/.claude/hooks/block-production-media-change.sh`;
      const hasAgyHook = agyPreToolGroups.some(
        (g: { matcher?: string; hooks?: { command?: string }[] }) =>
          g.matcher === ".*" && g.hooks?.some((h) => h.command === expectedAgyCmd),
      );
      assert(hasAgyHook, `Expected agy hooks.json to contain '${expectedAgyCmd}'`);
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  },
);

for (
  const tool of [
    "mcp__claude_ai_Gmail__search_threads",
    "mcp__claude_ai_Gmail__get_thread",
    "mcp__claude_ai_Gmail__trash_message",
    "mcp__claude_ai_Gmail__update_message_labels",
    "mcp__claude_ai_Gmail__delete_draft",
    "mcp__claude_ai_Gmail__a_tool_added_later",
    "mcp__gmail__search_emails",
    "mcp__gmail__read_email",
    "mcp__claude_ai_Google_Drive__search_files",
    "mcp__codex_apps__gmail_search_emails",
  ]
) {
  Deno.test(`hosted Gmail installer deny case: ${tool}`, async () => {
    const dir = await Deno.makeTempDir();
    try {
      const settings = `${dir}/settings.json`;
      await Deno.writeTextFile(
        settings,
        JSON.stringify({
          permissions: { deny: ["mcp__claude_ai_Gmail__reply", "mcp__other__do_not_touch"] },
        }),
      );
      await Deno.writeTextFile(
        `${dir}/agy.json`,
        JSON.stringify({
          hooks: {
            PreToolUse: [{
              matcher: ".*",
              hooks: [{
                type: "command",
                command:
                  "$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse bWNwX19nbWFpbF9fLio= $HOME/.claude/hooks/haiku-only-gmail-gate.sh",
              }],
            }],
          },
        }),
      );
      const args = [
        INSTALL_SCRIPT,
        "--hooks-dir",
        `${dir}/hooks`,
        "--settings-path",
        settings,
        "--agy-hooks-path",
        `${dir}/agy.json`,
      ];
      const result = await run("bash", args, { HOME: dir });
      assertEquals(result.code, 0, result.stdout + result.stderr);
      const data = JSON.parse(await Deno.readTextFile(settings));
      const deny = data.permissions.deny as string[];
      assertEquals(deny.filter((rule) => rule.startsWith("mcp__claude_ai_Gmail__")), [
        "mcp__claude_ai_Gmail__*",
      ]);
      assert(deny.includes("mcp__other__do_not_touch"));
      // Claude's documented bare-name server wildcard matches all tools of that connector.
      assertEquals(
        deny.some((rule) => rule.endsWith("*") && tool.startsWith(rule.slice(0, -1))),
        tool.startsWith("mcp__claude_ai_Gmail__"),
      );
      assert(!deny.includes(tool));
      const hooks = data.hooks.PreToolUse as Array<
        { matcher: string; hooks: Array<{ command: string }> }
      >;
      assertEquals(
        hooks.filter((entry) =>
          entry.hooks.some((hook) => hook.command.endsWith("haiku-only-gmail-gate.sh"))
        ).map((entry) => entry.matcher),
        ["mcp__gmail__.*"],
      );
      assert(!(await Deno.readTextFile(`${dir}/agy.json`)).includes("haiku-only-gmail-gate.sh"));
      const check = await run("bash", [...args, "--check"], { HOME: dir });
      assertEquals(check.code, 0, check.stdout + check.stderr);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("install-hooks.sh registers the subagent cap on Claude Code alone and --check flags drift (web-jam-tools#708)", async () => {
  const hooksDir = await Deno.makeTempDir();
  const settingsDir = await Deno.makeTempDir();
  const settingsPath = `${settingsDir}/settings.json`;
  const capHooks = [
    "cap-concurrent-subagents.sh",
    "track-subagent-start.sh",
    "track-subagent-stop.sh",
  ];
  const commandsOf = (entries: { hooks: { command: string }[] }[]) =>
    entries.flatMap((e) => e.hooks.map((h) => h.command));
  try {
    const install = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
    ]);
    assertEquals(install.code, 0, install.stdout + install.stderr);

    const settings = JSON.parse(await Deno.readTextFile(settingsPath));
    const cap = settings.hooks.PreToolUse.find((e: { hooks: { command: string }[] }) =>
      commandsOf([e]).includes("$HOME/.claude/hooks/cap-concurrent-subagents.sh")
    );
    assertEquals(cap?.matcher, "Agent");
    assertEquals(commandsOf(settings.hooks.SubagentStart), [
      "$HOME/.claude/hooks/track-subagent-start.sh",
    ]);
    assertEquals(commandsOf(settings.hooks.SubagentStop), [
      "$HOME/.claude/hooks/track-subagent-stop.sh",
    ]);
    for (const name of capHooks) {
      assert(await symlinkExists(`${hooksDir}/${name}`), `${name} should be linked`);
    }

    // Claude Code alone: nothing reaches agy's hooks.json or Codex's hooks file.
    for (const other of [`${settingsDir}/hooks.json`, `${settingsDir}/codex-hooks.json`]) {
      if (!await pathExists(other)) continue;
      const text = await Deno.readTextFile(other);
      for (
        const needle of [
          "cap-concurrent-subagents",
          "track-subagent",
          "SubagentStart",
          "SubagentStop",
        ]
      ) {
        assert(!text.includes(needle), `${other} must not mention ${needle}`);
      }
    }

    const clean = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--check",
    ]);
    assertEquals(clean.code, 0, clean.stdout + clean.stderr);

    delete settings.hooks.SubagentStop;
    await Deno.writeTextFile(settingsPath, JSON.stringify(settings));
    const drift = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--check",
    ]);
    assert(drift.code !== 0, "--check should fail without the SubagentStop hook");
    assertStringIncludes(
      drift.stdout + drift.stderr,
      "missing SubagentStop hook $HOME/.claude/hooks/track-subagent-stop.sh",
    );
  } finally {
    await Deno.remove(hooksDir, { recursive: true });
    await Deno.remove(settingsDir, { recursive: true });
  }
});

// --- Personal information read guard and financial-private deny rules (web-jam-tools#1860) ---

Deno.test(
  "install-hooks.sh registers block-personal-numbers-read.sh on Bash|Read and on agy view_file|read_file, and denies financial-private",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    const agyHooksPath = `${settingsDir}/agy-hooks.json`;
    try {
      const res = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agy-hooks-path",
        agyHooksPath,
        "--codex-hooks-path",
        `${settingsDir}/codex-hooks.json`,
      ]);
      assertEquals(res.code, 0, res.stdout + res.stderr);

      // The installed hook resolves into this repository's hooks/.
      assertEquals(
        await Deno.realPath(`${hooksDir}/block-personal-numbers-read.sh`),
        await Deno.realPath(`${HOOKS_SRC_DIR}/block-personal-numbers-read.sh`),
      );

      // Claude Code: one PreToolUse registration, matcher Bash|Read.
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      const matchers = settings.hooks.PreToolUse.flatMap(
        (entry: { matcher: string; hooks: Array<{ command: string }> }) =>
          entry.hooks
            .filter((h) => h.command === "$HOME/.claude/hooks/block-personal-numbers-read.sh")
            .map(() => entry.matcher),
      );
      assertEquals(matchers, ["Bash|Read"]);

      // "Where the originals live": both deny rules for the financial originals.
      assert(
        settings.permissions.deny.includes("Read(//home/joshua/Dropbox/financial-private/**)"),
      );
      assert(
        settings.permissions.deny.includes("Edit(//home/joshua/Dropbox/financial-private/**)"),
      );

      // agy: shim registrations reaching run_command (as Bash), view_file and read_file.
      const agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
      const agyCommands: string[] = agyHooks.hooks.PreToolUse.flatMap(
        (entry: { hooks: Array<{ command: string }> }) => entry.hooks.map((h) => h.command),
      ).filter((c: string) => c.endsWith("/block-personal-numbers-read.sh"));
      assertEquals(
        agyCommands.sort(),
        [
          `$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${
            btoa("Bash|Read")
          } $HOME/.claude/hooks/block-personal-numbers-read.sh`,
          `$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${
            btoa("view_file|read_file")
          } $HOME/.claude/hooks/block-personal-numbers-read.sh`,
        ].sort(),
      );
      // The shim maps agy's run_command to Bash; view_file and read_file keep their own names.
      assert(matcherMatches("Bash|Read", "Bash"));
      assert(matcherMatches("view_file|read_file", "view_file"));
      assert(matcherMatches("view_file|read_file", "read_file"));
      assertEquals(mapAgyToolName("read_file"), "read_file");

      const check = await run("bash", [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agy-hooks-path",
        agyHooksPath,
        "--codex-hooks-path",
        `${settingsDir}/codex-hooks.json`,
        "--check",
      ]);
      assertEquals(check.code, 0, check.stdout + check.stderr);
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

// --- Personal information prompt check (web-jam-tools#1861) ---

Deno.test(
  "install-hooks.sh registers block-personal-numbers-prompt.sh under UserPromptSubmit for Claude Code and as a flat agy PreInvocation entry",
  async () => {
    const hooksDir = await Deno.makeTempDir();
    const settingsDir = await Deno.makeTempDir();
    const settingsPath = `${settingsDir}/settings.json`;
    const agyHooksPath = `${settingsDir}/agy-hooks.json`;
    const args = [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--codex-hooks-path",
      `${settingsDir}/codex-hooks.json`,
    ];
    try {
      const res = await run("bash", args);
      assertEquals(res.code, 0, res.stdout + res.stderr);

      // The installed hook resolves into this repository's hooks/.
      assertEquals(
        await Deno.realPath(`${hooksDir}/block-personal-numbers-prompt.sh`),
        await Deno.realPath(`${HOOKS_SRC_DIR}/block-personal-numbers-prompt.sh`),
      );

      // Claude Code: one UserPromptSubmit registration, and no agy PreInvocation key.
      const settings = JSON.parse(await Deno.readTextFile(settingsPath));
      assertEquals(settings.hooks.UserPromptSubmit, [
        {
          hooks: [{
            type: "command",
            command: "$HOME/.claude/hooks/block-personal-numbers-prompt.sh",
          }],
        },
      ]);
      assertEquals(settings.hooks.PreInvocation, undefined);

      // agy: one flat PreInvocation entry (agy rejects the whole file for a nested one), and no
      // UserPromptSubmit key.
      const agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
      assertEquals(agyHooks.hooks.PreInvocation, [
        {
          type: "command",
          command: "$HOME/.claude/hooks/block-personal-numbers-prompt.sh --surface agy",
        },
      ]);
      assertEquals(agyHooks.hooks.UserPromptSubmit, undefined);

      // A second run adds nothing, and --check reports no drift.
      const again = await run("bash", args);
      assertEquals(again.code, 0, again.stdout + again.stderr);
      assertEquals(
        JSON.parse(await Deno.readTextFile(agyHooksPath)).hooks.PreInvocation.length,
        1,
      );
      assertEquals(
        JSON.parse(await Deno.readTextFile(settingsPath)).hooks.UserPromptSubmit.length,
        1,
      );
      const check = await run("bash", [...args, "--check"]);
      assertEquals(check.code, 0, check.stdout + check.stderr);
    } finally {
      await Deno.remove(hooksDir, { recursive: true });
      await Deno.remove(settingsDir, { recursive: true });
    }
  },
);

Deno.test("install creates private message evidence once and refuses lost or damaged history", async () => {
  const home = await Deno.makeTempDir();
  const dir = home + "/.claude/state/agent-messages";
  const path = dir + "/sent.jsonl";
  const install = () =>
    run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      home + "/.claude/hooks",
      "--settings-path",
      home + "/.claude/settings.json",
    ], { HOME: home });
  try {
    const before = Date.now();
    const result = await install();
    assertEquals(result.code, 0, result.stderr);
    const original = await Deno.readTextFile(path);
    assert(JSON.parse(original).coverageStart >= before);
    for (
      const [name, mode] of [[dir, 0o700], [path, 0o600], [dir + "/sent.lock", 0o600]] as const
    ) {
      assertEquals((await Deno.stat(name)).mode! & 0o777, mode);
    }
    assertEquals((await install()).code, 0);
    assertEquals(await Deno.readTextFile(path), original);
    for (const damage of ["", original + "{}\n", "wrong", null]) {
      if (damage === null) await Deno.remove(path);
      else await Deno.writeTextFile(path, damage);
      const refused = await install();
      assert(refused.code !== 0);
      assertStringIncludes(refused.stderr, path);
      if (damage === null) assert(!await pathExists(path));
      else assertEquals(await Deno.readTextFile(path), damage);
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
