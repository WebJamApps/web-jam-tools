#!/usr/bin/env bash
# Compare the installed state using the expected configuration prepared by install-hooks.sh.
DRIFT=0
READ_FAILURE=0

compare_file_contents() {
  local label="$1"
  local installed="$2"
  local reviewed="$3"

  if [ ! -r "$installed" ] || [ ! -r "$reviewed" ]; then
    echo "error: cannot read $label for content comparison ($installed vs $reviewed)" >&2
    READ_FAILURE=1
    return
  fi
  local cmp_status=0
  cmp -s "$installed" "$reviewed" || cmp_status=$?
  if [ "$cmp_status" -eq 1 ]; then
    echo "drift: $label content at $installed differs from $reviewed" >&2
    DRIFT=1
  elif [ "$cmp_status" -ne 0 ]; then
    echo "error: failed to compare $label ($installed vs $reviewed, cmp exit $cmp_status)" >&2
    READ_FAILURE=1
  fi
}

check_linked_file() {
  local label="$1"
  local dest="$2"
  local expected_target="$3"
  local reviewed_src="$4"

  if [ ! -L "$dest" ]; then
    echo "drift: $label is not linked at $dest" >&2
    DRIFT=1
    return
  fi
  if [ ! -e "$dest" ]; then
    echo "drift: $label is not linked at $dest (broken symlink)" >&2
    DRIFT=1
    return
  fi
  local actual_real expected_real
  if ! actual_real="$(readlink -f "$dest" 2>/dev/null)" || ! expected_real="$(readlink -f "$expected_target" 2>/dev/null)"; then
    echo "error: cannot resolve symlink target for $label at $dest" >&2
    READ_FAILURE=1
    return
  fi
  if [ "$actual_real" != "$expected_real" ]; then
    echo "drift: $label is not linked at $dest (points to $actual_real, expected $expected_real)" >&2
    DRIFT=1
    return
  fi
  compare_file_contents "$label" "$dest" "$reviewed_src"
}

compare_directory_files() {
  local label="$1"
  local installed_dir="$2"
  local reviewed_dir="$3"
  local exec_mode="$4" # "always", "if-src-exec", or "none"

  if [ ! -d "$installed_dir" ]; then
    if [ -e "$installed_dir" ] || [ -L "$installed_dir" ]; then
      echo "error: $label directory $installed_dir is not a directory" >&2
      READ_FAILURE=1
    elif [ -d "$reviewed_dir" ]; then
      echo "drift: $label directory is missing at $installed_dir" >&2
      DRIFT=1
    fi
    return
  fi
  if [ ! -r "$installed_dir" ] || [ ! -x "$installed_dir" ]; then
    echo "error: cannot read $label directory $installed_dir" >&2
    READ_FAILURE=1
    return
  fi

  local src name installed reviewed
  if [ -d "$reviewed_dir" ]; then
    if [ ! -r "$reviewed_dir" ] || [ ! -x "$reviewed_dir" ]; then
      echo "error: cannot read $label directory $reviewed_dir" >&2
      READ_FAILURE=1
      return
    fi
    for src in "$reviewed_dir"/*; do
      [ -f "$src" ] || continue
      name="$(basename "$src")"
      installed="$installed_dir/$name"
      if [ ! -f "$installed" ]; then
        echo "drift: $label $name is missing at $installed" >&2
        DRIFT=1
        continue
      fi
      compare_file_contents "$label $name" "$installed" "$src"
      if [ "$exec_mode" = "always" ]; then
        if [ ! -x "$installed" ]; then
          echo "drift: $label $name at $installed is not executable" >&2
          DRIFT=1
        fi
        if [ ! -x "$src" ]; then
          echo "drift: $label $name at $src is not executable" >&2
          DRIFT=1
        fi
      elif [ "$exec_mode" = "if-src-exec" ]; then
        if [ -x "$src" ] && [ ! -x "$installed" ]; then
          echo "drift: $label $name at $installed is not executable" >&2
          DRIFT=1
        elif [ ! -x "$src" ] && [ -x "$installed" ]; then
          echo "drift: $label $name executable permission differs ($installed vs $src)" >&2
          DRIFT=1
        fi
      fi
    done
  fi

  for installed in "$installed_dir"/*; do
    [ -e "$installed" ] || [ -L "$installed" ] || continue
    [ -d "$installed" ] && continue
    name="$(basename "$installed")"
    reviewed="$reviewed_dir/$name"
    if [ ! -f "$reviewed" ]; then
      echo "drift: unexpected $label $name at $installed (not in $reviewed_dir)" >&2
      DRIFT=1
    fi
  done
}

record_check_status() {
  local status="$1"
  if [ "$status" -ge 2 ]; then
    READ_FAILURE=1
  elif [ "$status" -ne 0 ]; then
    DRIFT=1
  fi
}

for src in "$HOOKS_SRC"/*.sh; do
  [ -e "$src" ] || continue
  name="$(basename "$src")"
  dest="$HOOKS_DEST/$name"
  check_linked_file "hook script $name" "$dest" "$EXPECTED_HOOKS_SRC/$name" "$src"
done

# Compare runtime hook helpers and non-.sh hook data files executed from the
# primary checkout beside the symlinked wrappers (e.g. hooks/lib/*, hooks/*.yaml).
compare_directory_files "hook helper" "$EXPECTED_HOOKS_SRC/lib" "$HOOKS_SRC/lib" "if-src-exec"
for src in "$HOOKS_SRC"/*; do
  [ -f "$src" ] || continue
  name="$(basename "$src")"
  [[ "$name" == *.sh ]] && continue
  installed="$EXPECTED_HOOKS_SRC/$name"
  if [ ! -f "$installed" ]; then
    echo "drift: hook data file $name is missing at $installed" >&2
    DRIFT=1
  else
    compare_file_contents "hook data file $name" "$installed" "$src"
  fi
done
if [ -d "$EXPECTED_HOOKS_SRC" ]; then
  for installed in "$EXPECTED_HOOKS_SRC"/*; do
    [ -f "$installed" ] || continue
    name="$(basename "$installed")"
    [[ "$name" == *.sh ]] && continue
    if [ ! -f "$HOOKS_SRC/$name" ]; then
      echo "drift: unexpected hook data file $name at $installed (not in $HOOKS_SRC)" >&2
      DRIFT=1
    fi
  done
fi

# When verifying from a different checkout (e.g. a linked review worktree), also
# compare every repository-owned runtime dependency transitively referenced or
# imported by the installed hooks, git-hooks, and symlinked scripts.
expected_repo_real=""
reviewed_repo_real=""
if ! expected_repo_real="$(readlink -f "$EXPECTED_LINK_REPO_DIR" 2>/dev/null)" || ! reviewed_repo_real="$(readlink -f "$REPO_DIR" 2>/dev/null)"; then
  echo "error: cannot resolve checkout roots for runtime dependency comparison" >&2
  READ_FAILURE=1
elif [ "$expected_repo_real" != "$reviewed_repo_real" ]; then
  include_bin_roots=0
  if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$BIN_DIR_IS_DEFAULT" = "0" ]; then
    include_bin_roots=1
  fi
  include_git_roots=0
  if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$GIT_HOOKS_PATH_EXPLICIT" = "1" ]; then
    include_git_roots=1
  fi
  runtime_deps_status=0
  runtime_deps_list="$(deno eval --no-config '
    import * as path from "node:path";
    const [reviewedRoot, installedRoot, includeBin, includeGit] = Deno.args;
    const SH_REF_RE = /\$\{?(?:REPO_DIR|WJT_ROOT|REPO|SCRIPT_DIR|HOOK_DIR)\}?\/(?:\.\.\/)?((?:hooks|src|scripts|skills|docs|git-hooks)\/[A-Za-z0-9._\/-]+\.(?:ts|js|mjs|sh|json|yaml|yml|txt|md)|deno\.json)\b/g;
    const TASK_RE = /\bdeno\s+task(?:\s+(?:--config|-c|--cwd)(?:=|\s+)\S+)*\s+([A-Za-z0-9:_-]+)/g;
    const TASK_FILE_RE = /(?:^|[\s"'\''])((?:hooks|src|scripts|skills)\/[A-Za-z0-9._\/-]+\.(?:ts|js|mjs|sh|json|yaml|yml))/g;
    const IMPORT_RE = /(?:(?:import|export)\s+(?:[^"'\'']*?\s+from\s+)?|import\s*\(|new\s+URL\s*\(\s*)["'\''](\.\.?\/[^"'\'']+)["'\'']/g;

    function discover(root: string): Set<string> {
      let denoTasks: Record<string, string> = {};
      try {
        const parsed = JSON.parse(Deno.readTextFileSync(path.join(root, "deno.json")));
        if (parsed && typeof parsed.tasks === "object" && parsed.tasks !== null) {
          denoTasks = parsed.tasks;
        }
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
      const seen = new Set<string>();
      const queue: string[] = [];
      const add = (rel: string) => {
        const norm = path.posix.normalize(rel).replace(/^\.\//, "");
        if (!norm || norm.startsWith("..") || path.isAbsolute(norm) || seen.has(norm)) return;
        try {
          if (!Deno.statSync(path.join(root, norm)).isFile) return;
        } catch (err) {
          if (err instanceof Deno.errors.NotFound) return;
          throw err;
        }
        seen.add(norm);
        queue.push(norm);
      };
      const addDirFiles = (sub: string) => {
        try {
          for (const entry of Deno.readDirSync(path.join(root, sub))) {
            if (entry.isFile) add(`${sub}/${entry.name}`);
          }
        } catch (err) {
          if (!(err instanceof Deno.errors.NotFound)) throw err;
        }
      };
      addDirFiles("hooks");
      addDirFiles("hooks/lib");
      if (includeGit === "1") addDirFiles("git-hooks");
      for (const s of [
        "scripts/statusline.sh",
        "scripts/agent-alert.sh",
        "scripts/agy-prompt-watch.sh",
        "scripts/agy-skill-run.sh",
      ]) add(s);
      if (includeBin === "1") {
        add("scripts/agents.sh");
        add("scripts/update-scripts.sh");
      }
      while (queue.length > 0) {
        const rel = queue.shift()!;
        const text = Deno.readTextFileSync(path.join(root, rel));
        if (rel.endsWith(".ts") || rel.endsWith(".js") || rel.endsWith(".mjs")) {
          const dir = path.posix.dirname(rel);
          for (const m of text.matchAll(IMPORT_RE)) add(path.posix.join(dir, m[1]));
        } else if (rel.endsWith(".sh") || rel.startsWith("git-hooks/")) {
          for (const line of text.split(/\r?\n/)) {
            if (/^\s*#/.test(line)) continue;
            for (const m of line.matchAll(SH_REF_RE)) add(m[1]);
            for (const m of line.matchAll(TASK_RE)) {
              const taskCmd = denoTasks[m[1]];
              if (typeof taskCmd === "string") {
                add("deno.json");
                for (const tm of taskCmd.matchAll(TASK_FILE_RE)) add(tm[1]);
              }
            }
          }
        }
      }
      return seen;
    }

    try {
      const combined = new Set<string>([...discover(reviewedRoot), ...discover(installedRoot)]);
      const external = [...combined]
        .filter((f) => !f.startsWith("hooks/") && !f.startsWith("git-hooks/"))
        .sort();
      for (const rel of external) console.log(rel);
    } catch (err) {
      console.error(String(err));
      Deno.exit(2);
    }
  ' "$REPO_DIR" "$EXPECTED_LINK_REPO_DIR" "$include_bin_roots" "$include_git_roots" 2>/dev/null)" || runtime_deps_status=$?
  if [ "$runtime_deps_status" -ne 0 ]; then
    echo "error: failed to discover runtime hook dependencies between $EXPECTED_LINK_REPO_DIR and $REPO_DIR" >&2
    READ_FAILURE=1
  else
    while IFS= read -r rel_helper; do
      [ -n "$rel_helper" ] || continue
      installed="$EXPECTED_LINK_REPO_DIR/$rel_helper"
      reviewed="$REPO_DIR/$rel_helper"
      if [ -f "$reviewed" ] && [ ! -f "$installed" ]; then
        echo "drift: hook runtime dependency $rel_helper is missing at $installed" >&2
        DRIFT=1
      elif [ ! -f "$reviewed" ] && [ -f "$installed" ]; then
        echo "drift: unexpected hook runtime dependency $rel_helper at $installed (not in $REPO_DIR)" >&2
        DRIFT=1
      elif [ -f "$reviewed" ] && [ -f "$installed" ]; then
        compare_file_contents "hook runtime dependency $rel_helper" "$installed" "$reviewed"
        if { [ -x "$reviewed" ] && [ ! -x "$installed" ]; } || { [ ! -x "$reviewed" ] && [ -x "$installed" ]; }; then
          echo "drift: hook runtime dependency $rel_helper executable permission differs ($installed vs $reviewed)" >&2
          DRIFT=1
        fi
      fi
    done <<< "$runtime_deps_list"
  fi
fi

if [ -d "$HOOKS_DEST" ]; then
  for dest in "$HOOKS_DEST"/*; do
    [ -e "$dest" ] || [ -L "$dest" ] || continue
    if [ -L "$dest" ]; then
      name="$(basename "$dest")"
      link_target="$(readlink "$dest")"
      if [ ! -e "$dest" ] || { [ ! -e "$HOOKS_SRC/$name" ] && { [[ "$link_target" == *"$HOOKS_SRC"* ]] || [[ "$link_target" == *"$EXPECTED_HOOKS_SRC"* ]]; }; }; then
        echo "drift: orphaned symlink $name at $dest" >&2
        DRIFT=1
      fi
    fi
  done
fi

check_linked_file "status-line script" "$STATUS_LINE_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/statusline.sh" "$REPO_DIR/scripts/statusline.sh"
check_linked_file "agent-alert script" "$ALERT_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/agent-alert.sh" "$REPO_DIR/scripts/agent-alert.sh"
check_linked_file "agy-prompt-watch script" "$AGY_PROMPT_WATCH_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/agy-prompt-watch.sh" "$REPO_DIR/scripts/agy-prompt-watch.sh"
check_linked_file "agy-skill-run script" "$AGY_SKILL_RUN_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/agy-skill-run.sh" "$REPO_DIR/scripts/agy-skill-run.sh"

if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$BIN_DIR_IS_DEFAULT" = "0" ]; then
  AGENTS_DEST="$BIN_DIR/agents"
  check_linked_file "agents script" "$AGENTS_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/agents.sh" "$REPO_DIR/scripts/agents.sh"

  UPDATE_SCRIPTS_DEST="$BIN_DIR/update-scripts"
  check_linked_file "update-scripts script" "$UPDATE_SCRIPTS_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/update-scripts.sh" "$REPO_DIR/scripts/update-scripts.sh"
fi

settings_status=0
deno run --allow-read --allow-env "$REPO_DIR/scripts/merge-hooks-into-settings.ts" "$SETTINGS_PATH" "--check" "--" "${merge_session_start_args[@]}" "--stop" "${merge_stop_args[@]}" "--session-end" "${merge_session_end_args[@]}" "--subagent-start" "${merge_subagent_start_args[@]}" "--subagent-stop" "${merge_subagent_stop_args[@]}" "--user-prompt-submit" "${merge_user_prompt_submit_args[@]}" "--pre-tool-use" "${merge_pre_tool_use_args[@]}" "--post-tool-use" "${merge_post_tool_use_args[@]}" "--deny" "${merge_deny_args[@]}" "--ask" "${merge_ask_args[@]}" "--allow" "${merge_allow_args[@]}" "--status-line" "${merge_status_line_args[@]}" "--auto-mode" "${merge_auto_mode_args[@]}" "--skill-overrides" "${merge_skill_overrides_args[@]}" "--model-settings" "${merge_model_settings_args[@]}" || settings_status=$?
record_check_status "$settings_status"

agy_hooks_status=0
deno run --allow-read --allow-env "$REPO_DIR/scripts/merge-hooks-into-settings.ts" "$AGY_HOOKS_PATH" "--check" "--forbid-lifecycle-hooks" "--" "--stop" "${merge_agy_stop_args[@]}" "--pre-invocation" "${merge_agy_pre_invocation_args[@]}" "--pre-tool-use" "${merge_agy_pre_tool_use_args[@]}" "--post-tool-use" "${merge_agy_post_tool_use_args[@]}" || agy_hooks_status=$?
record_check_status "$agy_hooks_status"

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

agents_md_status=0
deno run --allow-read --allow-env "$REPO_DIR/scripts/merge-agents-md-pointer.ts" "$AGENTS_MD_PATH" "--check" || agents_md_status=$?
record_check_status "$agents_md_status"

codex_hooks_status=0
deno run --allow-read="$CODEX_HOOKS_PATH" "$REPO_DIR/scripts/merge-codex-reaper-hook.ts" "$CODEX_HOOKS_PATH" "$CODEX_REAPER_HOOK_DEST" --check || codex_hooks_status=$?
record_check_status "$codex_hooks_status"

# Check agy safety rules link (web-jam-tools#1415)
check_linked_file "agy safety rules file" "$AGY_SAFETY_RULES_PATH" "$EXPECTED_SAFETY_RULES_SRC" "$SAFETY_RULES_SRC"

# Check Codex safety rules link (web-jam-tools#1415)
check_linked_file "codex safety rules file" "$CODEX_SAFETY_RULES_PATH" "$EXPECTED_SAFETY_RULES_SRC" "$SAFETY_RULES_SRC"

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
  else
    compare_directory_files "git hook" "$CANONICAL_GIT_HOOKS" "$REPO_DIR/git-hooks" "always"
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
