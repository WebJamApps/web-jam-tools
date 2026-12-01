#!/usr/bin/env bash
# Compare the installed state using the expected configuration prepared by install-hooks.sh.
DRIFT=0
READ_FAILURE=0
for src in "$HOOKS_SRC"/*.sh; do
  [ -e "$src" ] || continue
  name="$(basename "$src")"
  dest="$HOOKS_DEST/$name"
  if [ ! -L "$dest" ] || [ "$(readlink -f "$dest")" != "$(readlink -f "$src")" ]; then
    echo "drift: hook script $name is not linked at $dest" >&2
    DRIFT=1
  fi
done

if [ -d "$HOOKS_DEST" ]; then
  for dest in "$HOOKS_DEST"/*; do
    [ -e "$dest" ] || [ -L "$dest" ] || continue
    if [ -L "$dest" ]; then
      name="$(basename "$dest")"
      if [ ! -e "$dest" ] || { [ ! -e "$HOOKS_SRC/$name" ] && [[ "$(readlink "$dest")" == *"$HOOKS_SRC"* ]]; }; then
        echo "drift: orphaned symlink $name at $dest" >&2
        DRIFT=1
      fi
    fi
  done
fi

if [ ! -L "$STATUS_LINE_DEST" ] || [ "$(readlink -f "$STATUS_LINE_DEST")" != "$(readlink -f "$REPO_DIR/scripts/statusline.sh")" ]; then
  echo "drift: status-line script is not linked at $STATUS_LINE_DEST" >&2
  DRIFT=1
fi

if [ ! -L "$ALERT_DEST" ] || [ "$(readlink -f "$ALERT_DEST")" != "$(readlink -f "$REPO_DIR/scripts/agent-alert.sh")" ]; then
  echo "drift: agent-alert script is not linked at $ALERT_DEST" >&2
  DRIFT=1
fi

if [ ! -L "$AGY_PROMPT_WATCH_DEST" ] || [ "$(readlink -f "$AGY_PROMPT_WATCH_DEST")" != "$(readlink -f "$REPO_DIR/scripts/agy-prompt-watch.sh")" ]; then
  echo "drift: agy-prompt-watch script is not linked at $AGY_PROMPT_WATCH_DEST" >&2
  DRIFT=1
fi

if [ ! -L "$AGY_SKILL_RUN_DEST" ] || [ "$(readlink -f "$AGY_SKILL_RUN_DEST")" != "$(readlink -f "$REPO_DIR/scripts/agy-skill-run.sh")" ]; then
  echo "drift: agy-skill-run script is not linked at $AGY_SKILL_RUN_DEST" >&2
  DRIFT=1
fi

if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$BIN_DIR_IS_DEFAULT" = "0" ]; then
  AGENTS_DEST="$BIN_DIR/agents"
  if [ ! -L "$AGENTS_DEST" ] || [ "$(readlink -f "$AGENTS_DEST")" != "$(readlink -f "$REPO_DIR/scripts/agents.sh")" ]; then
    echo "drift: agents script is not linked at $AGENTS_DEST" >&2
    DRIFT=1
  fi

  UPDATE_SCRIPTS_DEST="$BIN_DIR/update-scripts"
  if [ ! -L "$UPDATE_SCRIPTS_DEST" ] || [ "$(readlink -f "$UPDATE_SCRIPTS_DEST")" != "$(readlink -f "$REPO_DIR/scripts/update-scripts.sh")" ]; then
    echo "drift: update-scripts script is not linked at $UPDATE_SCRIPTS_DEST" >&2
    DRIFT=1
  fi
fi

if ! deno run --allow-read --allow-env "$REPO_DIR/scripts/merge-hooks-into-settings.ts" "$SETTINGS_PATH" "--check" "--" "${merge_session_start_args[@]}" "--stop" "${merge_stop_args[@]}" "--session-end" "${merge_session_end_args[@]}" "--subagent-start" "${merge_subagent_start_args[@]}" "--subagent-stop" "${merge_subagent_stop_args[@]}" "--user-prompt-submit" "${merge_user_prompt_submit_args[@]}" "--pre-tool-use" "${merge_pre_tool_use_args[@]}" "--post-tool-use" "${merge_post_tool_use_args[@]}" "--deny" "${merge_deny_args[@]}" "--ask" "${merge_ask_args[@]}" "--allow" "${merge_allow_args[@]}" "--status-line" "${merge_status_line_args[@]}" "--auto-mode" "${merge_auto_mode_args[@]}" "--skill-overrides" "${merge_skill_overrides_args[@]}" "--model-settings" "${merge_model_settings_args[@]}"; then
  DRIFT=1
fi

if ! deno run --allow-read --allow-env "$REPO_DIR/scripts/merge-hooks-into-settings.ts" "$AGY_HOOKS_PATH" "--check" "--forbid-lifecycle-hooks" "--" "--stop" "${merge_agy_stop_args[@]}" "--pre-invocation" "${merge_agy_pre_invocation_args[@]}" "--pre-tool-use" "${merge_agy_pre_tool_use_args[@]}" "--post-tool-use" "${merge_agy_post_tool_use_args[@]}"; then
  DRIFT=1
fi

# Check that agy-skill-run hook is registered last in agy hooks file (web-jam-tools#1320)
if [ -e "$AGY_HOOKS_PATH" ]; then
  hook_order_status=0
  hook_order_msg=$(deno eval --no-config '
    let data;
    try {
      data = JSON.parse(await Deno.readTextFile(Deno.args[0]));
    } catch {
      console.log("cannot_parse");
      Deno.exit(2);
    }
    const pre = data?.hooks?.PreToolUse;
    if (!Array.isArray(pre) || pre.length === 0) {
      console.log("missing");
      Deno.exit(1);
    }
    const allHooks = [];
    for (const item of pre) {
      for (const h of item.hooks || []) {
        if (h && typeof h.command === "string") {
          allHooks.push(h.command);
        }
      }
    }
    const target = "$HOME/.claude/hooks/agy-skill-run-hook.sh";
    const registrations = pre.filter((entry) => entry.hooks?.some((h) => h?.command === target));
    if (registrations.length && (registrations.length !== 1 || registrations[0].matcher !== ".*")) {
      console.log("not_last");
      Deno.exit(1);
    }
    const lastHook = allHooks[allHooks.length - 1];
    if (lastHook !== target) {
      if (allHooks.includes(target)) {
        console.log("not_last");
      } else {
        console.log("missing");
      }
      Deno.exit(1);
    }
    console.log("ok");
  ' "$AGY_HOOKS_PATH" 2>/dev/null) || hook_order_status=$?

  if [ "$hook_order_status" -eq 2 ] || [ "$hook_order_msg" = "cannot_parse" ]; then
    echo "error: cannot parse agy hooks file $AGY_HOOKS_PATH" >&2
    READ_FAILURE=1
  elif [ "$hook_order_msg" = "missing" ]; then
    echo "drift: agy-skill-run hook is missing from agy hooks file $AGY_HOOKS_PATH" >&2
    DRIFT=1
  elif [ "$hook_order_status" -ne 0 ] || [ "$hook_order_msg" = "not_last" ]; then
    echo "drift: agy-skill-run hook is not last in agy hooks file $AGY_HOOKS_PATH" >&2
    DRIFT=1
  fi
else
  echo "drift: agy hooks file $AGY_HOOKS_PATH does not exist" >&2
  DRIFT=1
fi

# Check agy allow-list entry (web-jam-tools#1320)
agy_perm_out=""
agy_perm_status=0
agy_perm_out=$(read_agy_permissions "$AGY_SETTINGS_PATH") || agy_perm_status=$?

if [ "$agy_perm_status" -ne 0 ]; then
  echo "error: cannot read agy permissions (cannot tell: agy -p \"/permissions\" failed or unreadable)" >&2
  READ_FAILURE=1
else
  if ! printf '%s\n' "$agy_perm_out" | grep -Fx "$AGY_SKILL_RUN_ALLOW_ENTRY" >/dev/null 2>&1; then
    echo "drift: agy allow-list entry $AGY_SKILL_RUN_ALLOW_ENTRY is missing" >&2
    DRIFT=1
  fi
fi

if ! deno run --allow-read --allow-env "$REPO_DIR/scripts/merge-agents-md-pointer.ts" "$AGENTS_MD_PATH" "--check"; then
  DRIFT=1
fi

if ! deno run --allow-read="$CODEX_HOOKS_PATH" "$REPO_DIR/scripts/merge-codex-reaper-hook.ts" "$CODEX_HOOKS_PATH" "$CODEX_REAPER_HOOK_DEST" --check; then
  DRIFT=1
fi

# Check agy safety rules link (web-jam-tools#1415)
if [ ! -L "$AGY_SAFETY_RULES_PATH" ] || [ "$(readlink -f "$AGY_SAFETY_RULES_PATH")" != "$(readlink -f "$SAFETY_RULES_SRC")" ]; then
  echo "drift: agy safety rules file is not linked at $AGY_SAFETY_RULES_PATH" >&2
  DRIFT=1
fi

# Check Codex safety rules link (web-jam-tools#1415)
if [ ! -L "$CODEX_SAFETY_RULES_PATH" ] || [ "$(readlink -f "$CODEX_SAFETY_RULES_PATH")" != "$(readlink -f "$SAFETY_RULES_SRC")" ]; then
  echo "drift: codex safety rules file is not linked at $CODEX_SAFETY_RULES_PATH" >&2
  DRIFT=1
fi

# Check git config --global core.hooksPath (web-jam-tools#1404)
if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$GIT_HOOKS_PATH_EXPLICIT" = "1" ]; then
  git_config_status=0
  current_hooks_path="$(git config --global --get core.hooksPath)" || git_config_status=$?
  if [ "$git_config_status" -gt 1 ]; then
    echo "error: cannot read git config --global core.hooksPath" >&2
    READ_FAILURE=1
  elif [ -z "$current_hooks_path" ]; then
    echo "drift: git config --global core.hooksPath is unset" >&2
    DRIFT=1
  elif [ "$(readlink -f "$current_hooks_path" 2>/dev/null || echo "$current_hooks_path")" != "$(readlink -f "$CANONICAL_GIT_HOOKS" 2>/dev/null || echo "$CANONICAL_GIT_HOOKS")" ]; then
    echo "drift: git config --global core.hooksPath ($current_hooks_path) does not point to $CANONICAL_GIT_HOOKS" >&2
    DRIFT=1
  fi
fi

if [ "$READ_FAILURE" -ne 0 ]; then
  echo "error: could not verify hook installation" >&2
  return 1
fi
if [ "$DRIFT" -ne 0 ]; then
  echo "error: drift detected" >&2
  return 1
fi
echo "install-hooks: check passed (no drift)"
