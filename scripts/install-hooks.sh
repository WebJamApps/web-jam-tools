#!/usr/bin/env bash
# install-hooks.sh — install this repo's Claude Code, agy, and Codex hooks.
#
# 1. For every *.sh under <repo>/hooks/, symlink ~/.claude/hooks/<name> -> it.
#    Idempotent: already-correct symlinks are left alone. An existing REAL
#    file is backed up (never deleted) to ~/.claude/hooks/<name>.bak-<date>.
#
# 2. Idempotently merges the SessionStart hook(s) listed in
#    SESSION_START_HOOKS, the SessionEnd hook(s) listed in
#    SESSION_END_HOOKS, the Stop hook(s) listed in STOP_HOOKS, the SubagentStart
#    and SubagentStop hook(s) listed in SUBAGENT_START_HOOKS and
#    SUBAGENT_STOP_HOOKS (Claude Code only, web-jam-tools#708), the PreToolUse
#    hook(s) (any matcher) listed in PRE_TOOL_USE_HOOKS, and the
#    permissions.deny patterns in install-hooks-config.json into
#    ~/.claude/settings.json (only adding entries that aren't already there;
#    every other key — permissions.allow, permissions.ask, other hook events,
#    etc. — is left untouched).
#    settings.json is backed up to settings.json.bak-<date> immediately
#    before any write, and only if a write is actually happening.
#
#    Also symlinks scripts/statusline.sh into the same hooks destination
#    (alongside the *.sh hook symlinks, but not part of the hook-registration
#    loop — it is not a hook) and idempotently merges that STABLE installed
#    path into the "statusLine" key of ~/.claude/settings.json only — Claude
#    Code ONLY, never agy's hooks.json, since agy has no status-line surface
#    for this to install into (web-jam-tools#688, web-jam-tools#691).
#
#    Also installs the whole "autoMode" object from install-hooks-config.json into
#    ~/.claude/settings.json, replacing it when it differs; --check reports
#    drift. Its path-bearing entries are built from $HOME and this checkout's
#    parent directory at install time, so the object is correct for the
#    machine the installer runs on. Claude Code only.
#
#    Also installs the whole "skillOverrides" object (SKILL_OVERRIDES_JSON
#    below) into ~/.claude/settings.json, setting the 30 bundled Claude Code
#    skills to names only, replacing it when it differs; --check reports
#    drift. Claude Code only (web-jam-tools#1240).
#
# 3. Registers the REAPER startup check in Codex's own hooks.json, next to
#    its active config ($CODEX_HOME or $HOME/.codex). This Codex-only check
#    uses SessionStart source startup/resume; Claude/agy must not start it.
#    Existing Codex hooks and trust settings are preserved. Trust is managed
#    by Codex's /hooks UI, never bypassed or granted by this installer.
#
# Note: settings.json itself is intentionally NOT version-controlled in this
# public repo (it contains Josh's permission strings); it's backed up
# privately instead, alongside Claude Code memory (see
# scripts/backup-claude-memory.sh). SESSION_START_HOOKS / SESSION_END_HOOKS /
# PRE_TOOL_USE_HOOKS and the other arrays below define hook registrations.
# scripts/install-hooks-config.json defines the permission lists and autoMode.
# Re-run the installer after changing either source to apply managed settings.
#
# Usage: scripts/install-hooks.sh [--check] [--hooks-dir PATH] [--settings-path PATH] [--agy-hooks-path PATH] [--agy-settings-path PATH] [--codex-hooks-path PATH] [--bin-dir PATH] [--force]
#   --check                Compare the installed hooks, settings and permissions without installing.
#   --hooks-dir PATH       Symlink hooks into PATH instead of $HOME/.claude/hooks
#                           (also settable via CLAUDE_HOOKS_DIR). Mainly for testing
#                           the symlink step without touching the real hooks dir.
#                           REQUIRES --settings-path (or CLAUDE_SETTINGS_PATH) to
#                           also be passed — --hooks-dir only redirects where hook
#                           symlinks are created, never the settings-merge targets,
#                           so passing it alone would still merge into the REAL
#                           $HOME/.claude/settings.json and $HOME/.gemini/config/
#                           hooks.json; the script refuses that combination
#                           (web-jam-tools#721).
#   --settings-path PATH   Merge into PATH instead of $HOME/.claude/settings.json
#                           (also settable via CLAUDE_SETTINGS_PATH). Mainly for
#                           testing the merge without touching a real settings file.
#                           NOTE: --settings-path alone does NOT sandbox a run —
#                           it only redirects the settings merge. The symlink step
#                           still targets $HOME/.claude/hooks (or CLAUDE_HOOKS_DIR)
#                           unless --hooks-dir is ALSO passed (web-jam-tools#273).
#   --agy-hooks-path PATH  Merge agy hooks into PATH instead of $HOME/.gemini/config/hooks.json
#                           (also settable via AGY_HOOKS_PATH).
#   --agy-settings-path PATH Merge agy settings into PATH instead of $HOME/.gemini/antigravity-cli/settings.json
#                           (also settable via AGY_SETTINGS_PATH; web-jam-tools#1320).
#   --codex-hooks-path PATH Register the Codex startup check in PATH (also
#                           settable via CODEX_HOOKS_PATH). Defaults to
#                           $CODEX_HOME/hooks.json or $HOME/.codex/hooks.json;
#                           with --settings-path, defaults to codex-hooks.json
#                           alongside that isolated settings file.
#   --agents-md-path PATH  Merge rules pointer into PATH instead of $HOME/.agents/AGENTS.md
#                           (also settable via AGENTS_MD_PATH).
#   --bin-dir PATH         Symlink CLI scripts (agents, update-scripts) into PATH instead of
#                           $HOME/.local/bin
#                           (also settable via BIN_DIR; web-jam-tools#1174).
#   --force                 Required to link into the default hooks destination when
#                           this script is running from inside a git worktree (see
#                           the worktree guard below). Not needed with --hooks-dir.
set -euo pipefail

unset CDPATH
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# SessionStart hooks this installer keeps registered in settings.json.
# Script names only (must exist under hooks/); the merge step below turns
# each into the literal command string "$HOME/.claude/hooks/<name>" (expanded
# by the shell that runs the hook, not by this installer — matches the style
# of the hooks already wired into settings.json).
SESSION_START_HOOKS=(notes-sync-reminder.sh backlog-groom-reminder.sh backup-refusal-reminder.sh hook-install-drift-reminder.sh permission-wildcard-drift-reminder.sh business-deadline-reminder.sh)

# SessionEnd hooks this installer keeps registered in settings.json (web-jam-tools#818).
# Same flat, no-matcher shape as SESSION_START_HOOKS and STOP_HOOKS — SessionEnd
# fires unconditionally at session termination.
SESSION_END_HOOKS=(prune-permission-allows-on-session-end.sh)

# Stop hooks this installer keeps registered in settings.json (web-jam-tools#290).
# Same flat, no-matcher shape as SESSION_START_HOOKS — Stop fires
# unconditionally at the end of a turn, same as SessionStart fires
# unconditionally at the start of a session.
#
# require-issue-citation-titles.sh (web-jam-tools#311) and
# require-clear-communication.sh (web-jam-tools#531) are BLOCKING (exit 2 on
# a violation).
STOP_HOOKS=(require-issue-citation-titles.sh require-clear-communication.sh)

# SubagentStart / SubagentStop hooks this installer keeps registered in settings.json
# (web-jam-tools#708). Same flat, no-matcher shape as STOP_HOOKS. Claude Code ONLY: they keep the
# running-subagent list that the PreToolUse cap on the `Agent` tool counts, and a helper agy or
# Codex starts is not an Anthropic-billed subagent, so agy's hooks.json never receives them.
SUBAGENT_START_HOOKS=(track-subagent-start.sh)
SUBAGENT_STOP_HOOKS=(track-subagent-stop.sh)

# UserPromptSubmit hooks this installer keeps registered in settings.json, and that
# install-codex registers in Codex's config.toml (web-jam-tools#1861). Same flat,
# no-matcher shape as STOP_HOOKS: it fires on every message Josh sends, before the
# model sees it. agy's equivalent is AGY_ONLY_PRE_INVOCATION_HOOKS below.
USER_PROMPT_SUBMIT_HOOKS=(block-personal-numbers-prompt.sh)

# Codex alone registers this handler in config.toml, never in Claude or agy.
CODEX_PERMISSION_REQUEST_HOOKS=(codex-permission-alert.sh)

# PreToolUse hooks this installer keeps registered in settings.json, as
# "<matcher>::<script>" pairs (web-jam-tools#265 — generalized from a
# Bash-only array so a hook can be wired to ANY PreToolUse matcher, not just
# Bash). Multiple scripts may share a matcher — each becomes its own entry
# under that matcher's "hooks" array in settings.json. Script names must
# exist under hooks/; matchers are plain PreToolUse matcher strings (a
# literal tool name, an alternation like "Edit|Write", or a regex like
# "mcp__.*__issue_write").
PRE_TOOL_USE_HOOKS=(
  "Bash::semver-push-reminder.sh"
  "Bash::block-secret-dumps.sh"
  "Bash::block-secret-literals.sh"
  "Bash::block-dangerous-git-deploy.sh"
  "Bash::gh-api-guard.sh"
  "Bash|mcp__.*::block-irreversible-operations.sh"
  "Bash::fmt-push-guard.sh"
  "Bash::block-agy-non-flash-model.sh"
  "Bash|Edit|Write::block-human-only-credentials.sh"
  "Bash|Edit|Write::feature-branch-guard.sh"
  "mcp__gmail__.*::haiku-only-gmail-gate.sh"
  "Bash|mcp__.*__issue_write::require-model-label-on-issue-create.sh"
  "Write|Edit|NotebookEdit::block-out-of-tree-write.sh"
  "Bash|Write|Edit|NotebookEdit::opus-delegation-gate.sh"
  "Agent::cap-concurrent-subagents.sh"
  "Bash|mcp__.*__(issue_write|sub_issue_write)::require-approval-token-on-issue-write.sh"
  "Bash::block-raw-gh-write.sh"
  "Bash::block-canonical-clone-change.sh"
  "Bash::block-backend-mutation.sh"
  "Bash::block-private-folder-read.sh"
  "Bash|Read::block-personal-numbers-read.sh"
  "Bash|Edit|Write|NotebookEdit::block-production-media-change.sh"
  "Bash|(?:mcp__.*__)?(issue_write|pull_request_review_write|add_comment_to_pending_review|add_reply_to_pull_request_comment|update_issue_comment|add_issue_comment)::check-issue-citation-on-write.sh"
  ".*::block-tool-after-question.sh"
)

# Codex-only PreToolUse pairs. The shared installer links the scripts and
# install-codex reads these registrations for config.toml.
# shellcheck disable=SC2034
CODEX_ONLY_PRE_TOOL_USE_HOOKS=(
  "mcp__codex_apps__gmail_.*::block-codex-gmail-write.sh"
)

# PostToolUse hooks, same "<matcher>::<script>" shape (web-jam-tools#272).
# The PreToolUse guards are blocklists and can only stop leak shapes someone
# enumerated in advance; three credentials leaked in two days in three shapes
# nobody had. This scans tool OUTPUT for credential-shaped strings instead, so
# it does not depend on knowing how the value got printed.
POST_TOOL_USE_HOOKS=(
  "Bash::scan-output-for-secrets.sh"
  "Write|Edit::regenerate-memory-index.sh"
)

# agy-ONLY PreToolUse hooks (web-jam-tools#432) — never wired into Claude
# Code's settings.json, only into AGY_HOOKS_PATH (via the shim below). Both
# are surface-specific: Gmail safety adapts raw/prefixed local tool names,
# and the model guard consumes agy's `modelName` field.
AGY_ONLY_PRE_TOOL_USE_HOOKS=(
  "mcp__gmail__.*|send_email|draft_email|read_email|search_emails|modify_email|delete_email|list_email_labels|batch_modify_emails|batch_delete_emails|create_label|update_label|delete_label|get_or_create_label|create_filter|list_filters|get_filter|delete_filter|create_filter_from_template|download_attachment::block-agy-gmail-send-delete.sh"
  ".*::agy-model-guard.sh"
  # agy's file-read tools keep their own names through the shim; its shell tool
  # reaches the PRE_TOOL_USE_HOOKS entry as Bash (web-jam-tools#1860).
  "view_file|read_file::block-personal-numbers-read.sh"
)

# agy-ONLY PreInvocation hooks (web-jam-tools#1861), merged into AGY_HOOKS_PATH as
# flat { type, command } entries (agy's own hook contract lists PreInvocation as
# flat, like Stop; a nested entry makes agy reject the whole hooks file). Each runs
# as "$HOME/.claude/hooks/<name> --surface agy", so the hook replies in agy's form.
AGY_ONLY_PRE_INVOCATION_HOOKS=(block-personal-numbers-prompt.sh)

# Verification exits here. Installation continues with the same expected settings.
# shellcheck source=scripts/check-hooks.sh
source "$REPO_DIR/scripts/check-hooks.sh"
STAMP="$(date +%Y%m%d-%H%M%S)"

probe_agy_permissions() {
  local target_settings="$1"
  local out=""
  out=$(read_agy_permissions "$target_settings" 2>/dev/null) || return 3

  if ! command -v agy >/dev/null 2>&1; then
    printf '%s\n' "$out"
    return 0
  fi

  if [ "$target_settings" = "$HOME/.gemini/antigravity-cli/settings.json" ]; then
    if ! out=$(agy -p "/permissions" 2>/dev/null); then
      return 1 # agy command failed
    fi
  else
    local tmp_h
    tmp_h=$(mktemp -d /tmp/agy-perm-check-XXXXXX) || return 1
    if ! mkdir -p "$tmp_h/.gemini/antigravity-cli"; then
      rm -rf "$tmp_h"
      return 1
    fi
    if [ -e "$target_settings" ]; then
      if ! cp "$target_settings" "$tmp_h/.gemini/antigravity-cli/settings.json"; then
        rm -rf "$tmp_h"
        return 1
      fi
    fi
    local status=0
    out=$(HOME="$tmp_h" agy -p "/permissions" 2>/dev/null) || status=$?
    rm -rf "$tmp_h"
    if [ "$status" -ne 0 ]; then
      return 1 # agy command failed
    fi
  fi
  printf '%s\n' "$out" | deno run --no-config "$REPO_DIR/scripts/agy-permissions.ts" parse-cli 2>/dev/null
}

# --- Worktree guard (web-jam-tools#273) ---
# A git worktree is never the checkout that the live ~/.claude/hooks should
# point at: worktrees are routinely thrown away (e.g. by agent sandboxes),
# and if the symlinks are left pointing into one that then gets deleted,
# every hook silently stops firing with no signal to Josh. So: refuse to
# link into the DEFAULT destination from inside a worktree unless --force is
# passed. An explicit --hooks-dir/CLAUDE_HOOKS_DIR override is exempt — it's
# never the live destination in the first place.
if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] && [ "$FORCE" != "1" ]; then
  if [ "$IS_WORKTREE" = "1" ]; then
    echo "error: $REPO_DIR is a git worktree, not the primary checkout." >&2
    echo "Refusing to link into the default hooks destination ($HOOKS_DEST) from a" >&2
    echo "worktree — worktrees get deleted, which would silently strand the live" >&2
    echo "symlinks (web-jam-tools#273). Pass --hooks-dir PATH to sandbox this run," >&2
    echo "or --force if you really mean to repoint the live hooks from here." >&2
    exit 1
  fi
fi

# Follow isolated settings overrides. Never recreate history in an existing directory.
MESSAGE_STATE="$(dirname "$SETTINGS_PATH")/state/agent-messages"
mkdir -p "$(dirname "$MESSAGE_STATE")"
deno run --no-config --allow-read="$MESSAGE_STATE" --allow-write="$MESSAGE_STATE" \
  "$REPO_DIR/src/agent-message/record.ts" "$MESSAGE_STATE"

mkdir -p "$HOOKS_DEST"

for src in "$HOOKS_SRC"/*.sh; do
  [ -e "$src" ] || continue
  name="$(basename "$src")"
  dest="$HOOKS_DEST/$name"

  # Already the correct symlink → nothing to do.
  if [ -L "$dest" ] && [ "$(readlink -f "$dest")" = "$(readlink -f "$src")" ]; then
    echo "$name: ok (already linked)"
    continue
  fi

  if [ -e "$dest" ] || [ -L "$dest" ]; then
    mv "$dest" "$dest.bak-$STAMP"
    ln -s "$src" "$dest"
    echo "$name: linked (previous version backed up to $name.bak-$STAMP)"
  else
    ln -s "$src" "$dest"
    echo "$name: linked (new)"
  fi
done

if [ -d "$HOOKS_DEST" ]; then
  for dest in "$HOOKS_DEST"/*; do
    [ -e "$dest" ] || [ -L "$dest" ] || continue
    if [ -L "$dest" ]; then
      name="$(basename "$dest")"
      if [ ! -e "$dest" ] || { [ ! -e "$HOOKS_SRC/$name" ] && [[ "$(readlink "$dest")" == *"$HOOKS_SRC"* ]]; }; then
        rm -f "$dest"
        echo "$name: pruned orphaned symlink"
      fi
    fi
  done
fi

# --- Status-line script symlink (web-jam-tools#688, web-jam-tools#691) ---
# scripts/statusline.sh is not a hook — it deliberately stays out of
# HOOKS_SRC/the hook-registration loops above (PreToolUse/PostToolUse/
# SessionStart/Stop never see it) — but it gets the same stable,
# checkout-independent installed location under $HOOKS_DEST so the
# "statusLine" command merged into settings.json below (STATUS_LINE_COMMAND)
# survives the repo moving or a branch checkout lacking the file, the same
# guarantee the *.sh hooks already have.
if [ -L "$STATUS_LINE_DEST" ] && [ "$(readlink -f "$STATUS_LINE_DEST")" = "$(readlink -f "$REPO_DIR/scripts/statusline.sh")" ]; then
  echo "statusline.sh: ok (already linked)"
elif [ -e "$STATUS_LINE_DEST" ] || [ -L "$STATUS_LINE_DEST" ]; then
  mv "$STATUS_LINE_DEST" "$STATUS_LINE_DEST.bak-$STAMP"
  ln -s "$REPO_DIR/scripts/statusline.sh" "$STATUS_LINE_DEST"
  echo "statusline.sh: linked (previous version backed up to statusline.sh.bak-$STAMP)"
else
  ln -s "$REPO_DIR/scripts/statusline.sh" "$STATUS_LINE_DEST"
  echo "statusline.sh: linked (new)"
fi

# --- Agent-alert script symlink (web-jam-tools#1176) ---
if [ -L "$ALERT_DEST" ] && [ "$(readlink -f "$ALERT_DEST")" = "$(readlink -f "$REPO_DIR/scripts/agent-alert.sh")" ]; then
  echo "agent-alert.sh: ok (already linked)"
elif [ -e "$ALERT_DEST" ] || [ -L "$ALERT_DEST" ]; then
  mv "$ALERT_DEST" "$ALERT_DEST.bak-$STAMP"
  ln -s "$REPO_DIR/scripts/agent-alert.sh" "$ALERT_DEST"
  echo "agent-alert.sh: linked (previous version backed up to agent-alert.sh.bak-$STAMP)"
else
  ln -s "$REPO_DIR/scripts/agent-alert.sh" "$ALERT_DEST"
  echo "agent-alert.sh: linked (new)"
fi

# --- agy-prompt-watch script symlink (web-jam-tools#1212) ---
if [ -L "$AGY_PROMPT_WATCH_DEST" ] && [ "$(readlink -f "$AGY_PROMPT_WATCH_DEST")" = "$(readlink -f "$REPO_DIR/scripts/agy-prompt-watch.sh")" ]; then
  echo "agy-prompt-watch.sh: ok (already linked)"
elif [ -e "$AGY_PROMPT_WATCH_DEST" ] || [ -L "$AGY_PROMPT_WATCH_DEST" ]; then
  mv "$AGY_PROMPT_WATCH_DEST" "$AGY_PROMPT_WATCH_DEST.bak-$STAMP"
  ln -s "$REPO_DIR/scripts/agy-prompt-watch.sh" "$AGY_PROMPT_WATCH_DEST"
  echo "agy-prompt-watch.sh: linked (previous version backed up to agy-prompt-watch.sh.bak-$STAMP)"
else
  ln -s "$REPO_DIR/scripts/agy-prompt-watch.sh" "$AGY_PROMPT_WATCH_DEST"
  echo "agy-prompt-watch.sh: linked (new)"
fi

# --- agy-skill-run script symlink (web-jam-tools#1319, web-jam-tools#1320) ---
if [ -L "$AGY_SKILL_RUN_DEST" ] && [ "$(readlink -f "$AGY_SKILL_RUN_DEST")" = "$(readlink -f "$REPO_DIR/scripts/agy-skill-run.sh")" ]; then
  echo "agy-skill-run.sh: ok (already linked)"
elif [ -e "$AGY_SKILL_RUN_DEST" ] || [ -L "$AGY_SKILL_RUN_DEST" ]; then
  mv "$AGY_SKILL_RUN_DEST" "$AGY_SKILL_RUN_DEST.bak-$STAMP"
  ln -s "$REPO_DIR/scripts/agy-skill-run.sh" "$AGY_SKILL_RUN_DEST"
  echo "agy-skill-run.sh: linked (previous version backed up to agy-skill-run.sh.bak-$STAMP)"
else
  ln -s "$REPO_DIR/scripts/agy-skill-run.sh" "$AGY_SKILL_RUN_DEST"
  echo "agy-skill-run.sh: linked (new)"
fi

# --- CLI tools symlink (~/.local/bin/agents, web-jam-tools#1174) ---
# Symlinks scripts/agents.sh into $BIN_DIR/agents (~/.local/bin/agents by default)
# and scripts/update-scripts.sh into $BIN_DIR/update-scripts.
# Only linked when targeting the real default destination (HOOKS_DEST_IS_DEFAULT=1)
# or when an explicit --bin-dir/BIN_DIR override is provided, keeping sandboxed
# hook tests from touching the real ~/.local/bin.
if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$BIN_DIR_IS_DEFAULT" = "0" ]; then
  mkdir -p "$BIN_DIR"
  AGENTS_DEST="$BIN_DIR/agents"
  if [ -L "$AGENTS_DEST" ] && [ "$(readlink -f "$AGENTS_DEST")" = "$(readlink -f "$REPO_DIR/scripts/agents.sh")" ]; then
    echo "agents: ok (already linked)"
  elif [ -e "$AGENTS_DEST" ] || [ -L "$AGENTS_DEST" ]; then
    mv "$AGENTS_DEST" "$AGENTS_DEST.bak-$STAMP"
    ln -s "$REPO_DIR/scripts/agents.sh" "$AGENTS_DEST"
    echo "agents: linked (previous version backed up to agents.bak-$STAMP)"
  else
    ln -s "$REPO_DIR/scripts/agents.sh" "$AGENTS_DEST"
    echo "agents: linked (new)"
  fi

  UPDATE_SCRIPTS_DEST="$BIN_DIR/update-scripts"
  if [ -L "$UPDATE_SCRIPTS_DEST" ] && [ "$(readlink -f "$UPDATE_SCRIPTS_DEST")" = "$(readlink -f "$REPO_DIR/scripts/update-scripts.sh")" ]; then
    echo "update-scripts: ok (already linked)"
  elif [ -e "$UPDATE_SCRIPTS_DEST" ] || [ -L "$UPDATE_SCRIPTS_DEST" ]; then
    mv "$UPDATE_SCRIPTS_DEST" "$UPDATE_SCRIPTS_DEST.bak-$STAMP"
    ln -s "$REPO_DIR/scripts/update-scripts.sh" "$UPDATE_SCRIPTS_DEST"
    echo "update-scripts: linked (previous version backed up to update-scripts.bak-$STAMP)"
  else
    ln -s "$REPO_DIR/scripts/update-scripts.sh" "$UPDATE_SCRIPTS_DEST"
    echo "update-scripts: linked (new)"
  fi
fi

# The merge logic itself lives in its own file (web-jam-tools#265) so it can
# also be unit-tested in isolation against fixture JSON, independent of the
# symlink step above (see test/install_hooks_merge.test.ts). This installer
# as a whole — including the symlink step — is exercised end to end, always
# sandboxed via --hooks-dir/--settings-path or a redirected $HOME, in
# test/install_hooks_script.test.ts (web-jam-tools#273).

deno run --allow-read --allow-write --allow-env "$REPO_DIR/scripts/merge-hooks-into-settings.ts" "$SETTINGS_PATH" "--" "${merge_session_start_args[@]}" "--stop" "${merge_stop_args[@]}" "--session-end" "${merge_session_end_args[@]}" "--subagent-start" "${merge_subagent_start_args[@]}" "--subagent-stop" "${merge_subagent_stop_args[@]}" "--user-prompt-submit" "${merge_user_prompt_submit_args[@]}" "--pre-tool-use" "${merge_pre_tool_use_args[@]}" "--post-tool-use" "${merge_post_tool_use_args[@]}" "--deny" "${merge_deny_args[@]}" "--ask" "${merge_ask_args[@]}" "--allow" "${merge_allow_args[@]}" "--status-line" "${merge_status_line_args[@]}" "--auto-mode" "${merge_auto_mode_args[@]}" "--skill-overrides" "${merge_skill_overrides_args[@]}" "--model-settings" "${merge_model_settings_args[@]}"

deno run --allow-read --allow-write --allow-env "$REPO_DIR/scripts/merge-hooks-into-settings.ts" "$AGY_HOOKS_PATH" "--forbid-lifecycle-hooks" "--" "--stop" "${merge_agy_stop_args[@]}" "--pre-invocation" "${merge_agy_pre_invocation_args[@]}" "--pre-tool-use" "${merge_agy_pre_tool_use_args[@]}" "--post-tool-use" "${merge_agy_post_tool_use_args[@]}"

# Ensure agy-skill-run hook is registered last in agy hooks file (web-jam-tools#1320)
deno eval --no-config '
  let data;
  try {
    data = JSON.parse(await Deno.readTextFile(Deno.args[0]));
  } catch (err) {
    console.error("error: cannot parse agy hooks file", Deno.args[0], err);
    Deno.exit(1);
  }
  if (!data.hooks) data.hooks = {};
  if (!Array.isArray(data.hooks.PreToolUse)) data.hooks.PreToolUse = [];
  const pre = data.hooks.PreToolUse;
  const target = "$HOME/.claude/hooks/agy-skill-run-hook.sh";
  for (const item of pre) {
    if (Array.isArray(item.hooks)) {
      item.hooks = item.hooks.filter((h) => h?.command !== target);
    }
  }
  data.hooks.PreToolUse = pre.filter((entry) => !Array.isArray(entry.hooks) || entry.hooks.length > 0);
  data.hooks.PreToolUse.push({ matcher: ".*", hooks: [{ type: "command", command: target }] });
  await Deno.writeTextFile(Deno.args[0], JSON.stringify(data, null, 2) + "\n");
' "$AGY_HOOKS_PATH"

# Validate saved and CLI evidence before backing up or changing agy permissions.
agy_check_perms=""
agy_saved_perms=""
if ! agy_saved_perms=$(read_agy_permissions "$AGY_SETTINGS_PATH"); then
  echo "error: cannot read agy permissions from $AGY_SETTINGS_PATH" >&2
  exit 1
fi
if ! agy_check_perms=$(probe_agy_permissions "$AGY_SETTINGS_PATH"); then
  echo "error: cannot read agy permissions (cannot tell: agy -p \"/permissions\" failed or unreadable)" >&2
  exit 1
fi

missing_agy_entries=()
for entry in "${AGY_MANAGED_ALLOW_ENTRIES[@]}"; do
  saved=0
  probed=0
  jq -e --arg entry "$entry" 'index($entry) != null' <<< "$agy_saved_perms" >/dev/null && saved=1
  jq -e --arg entry "$entry" 'index($entry) != null' <<< "$agy_check_perms" >/dev/null && probed=1
  if [ "$saved" -ne "$probed" ]; then
    echo "error: agy permission probe disagrees with saved settings for $entry" >&2
    exit 1
  fi
  if [ "$saved" -eq 0 ]; then missing_agy_entries+=("$entry"); fi
done
if [ "${#missing_agy_entries[@]}" -gt 0 ]; then
  if [ -e "$AGY_SETTINGS_PATH" ]; then
    agy_backup=$(mktemp "$AGY_SETTINGS_PATH.bak-$STAMP-XXXXXX")
    if ! cp "$AGY_SETTINGS_PATH" "$agy_backup"; then
      rm -f "$agy_backup"
      echo "error: cannot back up agy permissions" >&2
      exit 1
    fi
  fi
  deno run --no-config --allow-read="$AGY_SETTINGS_PATH" --allow-write="$(dirname "$AGY_SETTINGS_PATH")" "$REPO_DIR/scripts/agy-permissions.ts" add-allow "$AGY_SETTINGS_PATH" "${missing_agy_entries[@]}"
else
  echo "agy settings.json: ok (allow-list entry already present)"
fi

deno run --allow-read --allow-write --allow-env "$REPO_DIR/scripts/merge-agents-md-pointer.ts" "$AGENTS_MD_PATH"

# The worktree guard above has run before this or any other installer write.
deno run --allow-read="$CODEX_HOOKS_PATH" --allow-write="$(dirname "$CODEX_HOOKS_PATH")" "$REPO_DIR/scripts/merge-codex-reaper-hook.ts" "$CODEX_HOOKS_PATH" "$CODEX_REAPER_HOOK_DEST"

# --- Safety rules file symlinks (web-jam-tools#1415) ---
# Link docs/safety-rules.md into agy's and Codex's global rules locations:
# ~/.gemini/AGENTS.md and ~/.codex/AGENTS.md.
mkdir -p "$(dirname "$AGY_SAFETY_RULES_PATH")"
if [ -L "$AGY_SAFETY_RULES_PATH" ] && [ "$(readlink -f "$AGY_SAFETY_RULES_PATH")" = "$(readlink -f "$SAFETY_RULES_SRC")" ]; then
  echo "agy AGENTS.md: ok (symlink already present)"
elif [ -e "$AGY_SAFETY_RULES_PATH" ] || [ -L "$AGY_SAFETY_RULES_PATH" ]; then
  mv "$AGY_SAFETY_RULES_PATH" "$AGY_SAFETY_RULES_PATH.bak-$STAMP"
  ln -s "$SAFETY_RULES_SRC" "$AGY_SAFETY_RULES_PATH"
  echo "agy AGENTS.md: replaced existing file (backed up to $(basename "$AGY_SAFETY_RULES_PATH").bak-$STAMP)"
else
  ln -s "$SAFETY_RULES_SRC" "$AGY_SAFETY_RULES_PATH"
  echo "agy AGENTS.md: created symlink"
fi

mkdir -p "$(dirname "$CODEX_SAFETY_RULES_PATH")"
if [ -L "$CODEX_SAFETY_RULES_PATH" ] && [ "$(readlink -f "$CODEX_SAFETY_RULES_PATH")" = "$(readlink -f "$SAFETY_RULES_SRC")" ]; then
  echo "codex AGENTS.md: ok (symlink already present)"
elif [ -e "$CODEX_SAFETY_RULES_PATH" ] || [ -L "$CODEX_SAFETY_RULES_PATH" ]; then
  mv "$CODEX_SAFETY_RULES_PATH" "$CODEX_SAFETY_RULES_PATH.bak-$STAMP"
  ln -s "$SAFETY_RULES_SRC" "$CODEX_SAFETY_RULES_PATH"
  echo "codex AGENTS.md: replaced existing file (backed up to $(basename "$CODEX_SAFETY_RULES_PATH").bak-$STAMP)"
else
  ln -s "$SAFETY_RULES_SRC" "$CODEX_SAFETY_RULES_PATH"
  echo "codex AGENTS.md: created symlink"
fi

# --- Global core.hooksPath setting (web-jam-tools#1404) ---
# Sets git config --global core.hooksPath to the canonical clone's git-hooks directory.
if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$GIT_HOOKS_PATH_EXPLICIT" = "1" ]; then
  mkdir -p "$CANONICAL_GIT_HOOKS"
  if [ -f "$CANONICAL_GIT_HOOKS/pre-push" ]; then
    chmod +x "$CANONICAL_GIT_HOOKS/pre-push"
  fi
  current_hooks_path="$(git config --global --get core.hooksPath 2>/dev/null || true)"
  if [ -n "$current_hooks_path" ] && [ "$(readlink -f "$current_hooks_path" 2>/dev/null || echo "$current_hooks_path")" = "$(readlink -f "$CANONICAL_GIT_HOOKS" 2>/dev/null || echo "$CANONICAL_GIT_HOOKS")" ]; then
    echo "core.hooksPath: ok (already set to $CANONICAL_GIT_HOOKS)"
  else
    git config --global core.hooksPath "$CANONICAL_GIT_HOOKS"
    echo "core.hooksPath: set to $CANONICAL_GIT_HOOKS"
  fi
fi
