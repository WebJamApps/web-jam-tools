#!/usr/bin/env bash
# Run directly to verify, or source from install-hooks.sh to prepare its settings.
set -euo pipefail

unset CDPATH
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# A file may be read only after its canonical path is checked against its owner.
checkout_path() {
  local root="$1" requested="$2" resolved
  if ! resolved="$(readlink -e -- "$requested")"; then
    echo "error: cannot resolve checkout path $requested" >&2
    return 1
  fi
  case "$resolved" in
    "$root"|"$root"/*) printf '%s\n' "$resolved" ;;
    *)
      echo "error: checkout boundary violation: $requested resolves outside $root" >&2
      return 1
      ;;
  esac
}

reviewed_repo_real="$(readlink -e -- "$REPO_DIR")"

# The installer declares these arrays in Bash for its existing hook readers.
# Standalone verification reads the same literal registrations as data.
read_registration_array() {
  local name="$1" installer_path
  installer_path="$(checkout_path "$reviewed_repo_real" "$REPO_DIR/scripts/install-hooks.sh")" || return 1
  awk -v name="$name" '
    $0 == name "=(" { multiple = 1; next }
    multiple && $0 == ")" { found = 1; exit }
    multiple && /^[[:space:]]*($|#)/ { next }
    multiple && /^[[:space:]]*"[^"]+"[[:space:]]*$/ {
      sub(/^[[:space:]]*"/, "")
      sub(/"[[:space:]]*$/, "")
      print
      next
    }
    multiple { invalid = 1; exit }
    index($0, name "=(") == 1 && /[)]$/ {
      body = substr($0, length(name) + 3, length($0) - length(name) - 3)
      count = split(body, values)
      for (i = 1; i <= count; i++) {
        if (values[i] !~ /^[a-z0-9-]+[.]sh$/) { invalid = 1; exit }
        print values[i]
      }
      found = 1
      exit
    }
    END { if (!found || invalid) exit 1 }
  ' "$installer_path"
}

CHECK_MODE=0
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  CHECK_MODE=1
  for name in SESSION_START_HOOKS SESSION_END_HOOKS STOP_HOOKS SUBAGENT_START_HOOKS \
    SUBAGENT_STOP_HOOKS USER_PROMPT_SUBMIT_HOOKS CODEX_PERMISSION_REQUEST_HOOKS PRE_TOOL_USE_HOOKS CODEX_ONLY_PRE_TOOL_USE_HOOKS \
    POST_TOOL_USE_HOOKS AGY_ONLY_PRE_TOOL_USE_HOOKS AGY_ONLY_PRE_INVOCATION_HOOKS; do
    if ! registrations="$(read_registration_array "$name")"; then
      echo "error: cannot read $name from $REPO_DIR/scripts/install-hooks.sh" >&2
      exit 1
    fi
    mapfile -t "$name" < <(printf '%s' "$registrations")
  done
fi

HOOKS_SRC="$REPO_DIR/hooks"

CANONICAL_GIT_HOOKS="$REPO_DIR/git-hooks"
GIT_HOOKS_PATH_EXPLICIT=0

SETTINGS_PATH_EXPLICIT=0
if [ -n "${CLAUDE_SETTINGS_PATH:-}" ]; then
  SETTINGS_PATH="$CLAUDE_SETTINGS_PATH"
  SETTINGS_PATH_EXPLICIT=1
else
  SETTINGS_PATH="$HOME/.claude/settings.json"
fi

AGY_HOOKS_PATH_EXPLICIT=0
if [ -n "${AGY_HOOKS_PATH:-}" ]; then
  AGY_HOOKS_PATH="$AGY_HOOKS_PATH"
  AGY_HOOKS_PATH_EXPLICIT=1
else
  AGY_HOOKS_PATH="$HOME/.gemini/config/hooks.json"
fi

AGY_SETTINGS_PATH_EXPLICIT=0
if [ -n "${AGY_SETTINGS_PATH:-}" ]; then
  AGY_SETTINGS_PATH="$AGY_SETTINGS_PATH"
  AGY_SETTINGS_PATH_EXPLICIT=1
else
  AGY_SETTINGS_PATH="$HOME/.gemini/antigravity-cli/settings.json"
fi

CODEX_HOOKS_PATH_EXPLICIT=0
if [ -n "${CODEX_HOOKS_PATH:-}" ]; then
  CODEX_HOOKS_PATH_EXPLICIT=1
else
  CODEX_HOOKS_PATH="${CODEX_HOME:-$HOME/.codex}/hooks.json"
fi

AGENTS_MD_PATH_EXPLICIT=0
if [ -n "${AGENTS_MD_PATH:-}" ]; then
  AGENTS_MD_PATH="$AGENTS_MD_PATH"
  AGENTS_MD_PATH_EXPLICIT=1
else
  AGENTS_MD_PATH="$HOME/.agents/AGENTS.md"
fi

AGY_SAFETY_RULES_PATH_EXPLICIT=0
if [ -n "${AGY_SAFETY_RULES_PATH:-}" ]; then
  AGY_SAFETY_RULES_PATH="$AGY_SAFETY_RULES_PATH"
  AGY_SAFETY_RULES_PATH_EXPLICIT=1
else
  AGY_SAFETY_RULES_PATH="$HOME/.gemini/AGENTS.md"
fi

CODEX_SAFETY_RULES_PATH_EXPLICIT=0
if [ -n "${CODEX_SAFETY_RULES_PATH:-}" ]; then
  CODEX_SAFETY_RULES_PATH="$CODEX_SAFETY_RULES_PATH"
  CODEX_SAFETY_RULES_PATH_EXPLICIT=1
else
  CODEX_SAFETY_RULES_PATH="${CODEX_HOME:-$HOME/.codex}/AGENTS.md"
fi

SAFETY_RULES_SRC="$REPO_DIR/docs/safety-rules.md"

# HOOKS_DEST_IS_DEFAULT tracks whether HOOKS_DEST is still the real, live
# destination (as opposed to a caller-supplied override via --hooks-dir or
# CLAUDE_HOOKS_DIR). The worktree guard below only fires when it's still "1" —
# an explicit override is never touched by the guard, default or not
# (web-jam-tools#273).
if [ -n "${CLAUDE_HOOKS_DIR:-}" ]; then
  HOOKS_DEST="$CLAUDE_HOOKS_DIR"
  HOOKS_DEST_IS_DEFAULT=0
else
  HOOKS_DEST="$HOME/.claude/hooks"
  HOOKS_DEST_IS_DEFAULT=1
fi
FORCE=0

# BIN_DIR_IS_DEFAULT tracks whether BIN_DIR is still the real default destination
# ($HOME/.local/bin) or overridden via --bin-dir / BIN_DIR (web-jam-tools#1174).
BIN_DIR_IS_DEFAULT=1
if [ -n "${BIN_DIR:-}" ]; then
  BIN_DIR="$BIN_DIR"
  BIN_DIR_IS_DEFAULT=0
else
  BIN_DIR="$HOME/.local/bin"
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --check)
      CHECK_MODE=1
      shift
      ;;
    --hooks-dir)
      HOOKS_DEST="$2"
      HOOKS_DEST_IS_DEFAULT=0
      shift 2
      ;;
    --settings-path)
      SETTINGS_PATH="$2"
      SETTINGS_PATH_EXPLICIT=1
      shift 2
      ;;
    --agy-hooks-path)
      AGY_HOOKS_PATH="$2"
      AGY_HOOKS_PATH_EXPLICIT=1
      shift 2
      ;;
    --agy-settings-path)
      AGY_SETTINGS_PATH="$2"
      AGY_SETTINGS_PATH_EXPLICIT=1
      shift 2
      ;;
    --codex-hooks-path)
      CODEX_HOOKS_PATH="$2"
      CODEX_HOOKS_PATH_EXPLICIT=1
      shift 2
      ;;
    --agents-md-path)
      AGENTS_MD_PATH="$2"
      AGENTS_MD_PATH_EXPLICIT=1
      shift 2
      ;;
    --agy-safety-rules-path)
      AGY_SAFETY_RULES_PATH="$2"
      AGY_SAFETY_RULES_PATH_EXPLICIT=1
      shift 2
      ;;
    --codex-safety-rules-path)
      CODEX_SAFETY_RULES_PATH="$2"
      CODEX_SAFETY_RULES_PATH_EXPLICIT=1
      shift 2
      ;;
    --bin-dir)
      BIN_DIR="$2"
      BIN_DIR_IS_DEFAULT=0
      shift 2
      ;;
    --canonical-git-hooks-path)
      CANONICAL_GIT_HOOKS="$2"
      GIT_HOOKS_PATH_EXPLICIT=1
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

# --- Partial-sandbox guard (web-jam-tools#721) ---
# --hooks-dir/CLAUDE_HOOKS_DIR only ever redirected where hook *symlinks* are
# created (HOOKS_DEST) — it never redirected the settings-merge targets
# (SETTINGS_PATH, and transitively AGY_HOOKS_PATH/AGENTS_MD_PATH, both
# derived from SETTINGS_PATH above). A caller who passed --hooks-dir alone,
# believing that flag sandboxes "the test run," still had this installer
# merge into the REAL $HOME/.claude/settings.json and $HOME/.gemini/config/
# hooks.json — in particular overwriting the live statusLine command with a
# path into the temporary hooks directory. That happened for real during
# work on a different issue (see #721's reproduction).
#
# Refuse the combination instead of silently deriving a second sandboxed
# path, matching the existing worktree guard below: name the exact flag the
# caller needs to pass, and fail BEFORE any write, not after.
if [ "$HOOKS_DEST_IS_DEFAULT" = "0" ] && [ "$SETTINGS_PATH_EXPLICIT" = "0" ]; then
  echo "error: --hooks-dir (or CLAUDE_HOOKS_DIR) was given without --settings-path." >&2
  echo "--hooks-dir only sandboxes where hook symlinks are created — it does NOT" >&2
  echo "sandbox the settings-merge targets (\$HOME/.claude/settings.json," >&2
  echo "\$HOME/.gemini/config/hooks.json), so this combination would still merge" >&2
  echo "into your REAL live settings, including overwriting the live statusLine" >&2
  echo "command with a path into the temporary hooks directory (web-jam-tools#721)." >&2
  echo "Pass --settings-path PATH (or CLAUDE_SETTINGS_PATH) too to fully sandbox" >&2
  echo "this run." >&2
  exit 1
fi

if [ "$AGY_HOOKS_PATH_EXPLICIT" = "0" ] && [ "$SETTINGS_PATH_EXPLICIT" = "1" ]; then
  AGY_HOOKS_PATH="$(dirname "$SETTINGS_PATH")/hooks.json"
fi

if [ "$AGY_SETTINGS_PATH_EXPLICIT" = "0" ] && [ "$SETTINGS_PATH_EXPLICIT" = "1" ]; then
  AGY_SETTINGS_PATH="$(dirname "$SETTINGS_PATH")/antigravity-cli-settings.json"
fi

if [ "$CODEX_HOOKS_PATH_EXPLICIT" = "0" ] && [ "$SETTINGS_PATH_EXPLICIT" = "1" ]; then
  CODEX_HOOKS_PATH="$(dirname "$SETTINGS_PATH")/codex-hooks.json"
fi

if [ "$AGENTS_MD_PATH_EXPLICIT" = "0" ] && [ "$SETTINGS_PATH_EXPLICIT" = "1" ]; then
  AGENTS_MD_PATH="$(dirname "$SETTINGS_PATH")/AGENTS.md"
fi

if [ "$AGY_SAFETY_RULES_PATH_EXPLICIT" = "0" ] && [ "$SETTINGS_PATH_EXPLICIT" = "1" ]; then
  AGY_SAFETY_RULES_PATH="$(dirname "$SETTINGS_PATH")/gemini-AGENTS.md"
fi

if [ "$CODEX_SAFETY_RULES_PATH_EXPLICIT" = "0" ] && [ "$SETTINGS_PATH_EXPLICIT" = "1" ]; then
  CODEX_SAFETY_RULES_PATH="$(dirname "$SETTINGS_PATH")/codex-AGENTS.md"
fi

[ -d "$HOOKS_SRC" ] || { echo "error: $HOOKS_SRC not found" >&2; exit 1; }
[ -e "$SAFETY_RULES_SRC" ] || { echo "error: $SAFETY_RULES_SRC not found" >&2; exit 1; }

# --- Worktree / canonical primary checkout resolution ---
# Live installations always symlink into the primary checkout (enforced by the
# worktree guard below). When --check runs from a review worktree against the
# default destination, verify symlinks and machine-local paths against that
# primary checkout while comparing file contents with this reviewed checkout.
GIT_DIR="$(git -C "$REPO_DIR" rev-parse --path-format=absolute --git-dir 2>/dev/null || true)"
GIT_COMMON_DIR="$(git -C "$REPO_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
IS_WORKTREE=0
PRIMARY_REPO_DIR="$REPO_DIR"
if [ -n "$GIT_DIR" ] && [ -n "$GIT_COMMON_DIR" ] && [ "$GIT_DIR" != "$GIT_COMMON_DIR" ]; then
  IS_WORKTREE=1
  if [ "$(basename "$GIT_COMMON_DIR")" = ".git" ]; then
    PRIMARY_REPO_DIR="$(dirname "$GIT_COMMON_DIR")"
  fi
fi

EXPECTED_LINK_REPO_DIR="$REPO_DIR"
if [ "$CHECK_MODE" = "1" ] && [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] && [ "$FORCE" != "1" ]; then
  EXPECTED_LINK_REPO_DIR="$PRIMARY_REPO_DIR"
fi
EXPECTED_HOOKS_SRC="$EXPECTED_LINK_REPO_DIR/hooks"
EXPECTED_SAFETY_RULES_SRC="$EXPECTED_LINK_REPO_DIR/docs/safety-rules.md"
if [ "$GIT_HOOKS_PATH_EXPLICIT" = "0" ]; then
  CANONICAL_GIT_HOOKS="$EXPECTED_LINK_REPO_DIR/git-hooks"
fi

# --- Secret-scan gate (web-jam-tools#339) ---
# Runs BEFORE any settings file is written or checked against. Fails closed (exit 1).
if [ -f "$SETTINGS_PATH" ]; then
  if ! SETTINGS_PATH="$SETTINGS_PATH" deno run --allow-read --allow-env "$REPO_DIR/scripts/scan_settings_for_secrets.ts" "$SETTINGS_PATH" >/dev/null; then
    echo "error: secret-scan gate failed on $SETTINGS_PATH" >&2
    exit 1
  fi
fi

# --- Expected configuration shared by installation and verification ---
merge_session_start_args=()
for name in "${SESSION_START_HOOKS[@]}"; do
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in SESSION_START_HOOKS)" >&2; exit 1; }
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  merge_session_start_args+=('$HOME/.claude/hooks/'"$name")
done

merge_stop_args=()
for name in "${STOP_HOOKS[@]}"; do
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in STOP_HOOKS)" >&2; exit 1; }
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  merge_stop_args+=('$HOME/.claude/hooks/'"$name")
done

merge_session_end_args=()
for name in "${SESSION_END_HOOKS[@]}"; do
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in SESSION_END_HOOKS)" >&2; exit 1; }
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  merge_session_end_args+=('$HOME/.claude/hooks/'"$name")
done

merge_subagent_start_args=()
for name in "${SUBAGENT_START_HOOKS[@]}"; do
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in SUBAGENT_START_HOOKS)" >&2; exit 1; }
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  merge_subagent_start_args+=('$HOME/.claude/hooks/'"$name")
done

merge_subagent_stop_args=()
for name in "${SUBAGENT_STOP_HOOKS[@]}"; do
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in SUBAGENT_STOP_HOOKS)" >&2; exit 1; }
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  merge_subagent_stop_args+=('$HOME/.claude/hooks/'"$name")
done

merge_user_prompt_submit_args=()
for name in "${USER_PROMPT_SUBMIT_HOOKS[@]}"; do
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in USER_PROMPT_SUBMIT_HOOKS)" >&2; exit 1; }
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  merge_user_prompt_submit_args+=('$HOME/.claude/hooks/'"$name")
done

merge_agy_pre_invocation_args=()
for name in "${AGY_ONLY_PRE_INVOCATION_HOOKS[@]}"; do
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in AGY_ONLY_PRE_INVOCATION_HOOKS)" >&2; exit 1; }
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  merge_agy_pre_invocation_args+=('$HOME/.claude/hooks/'"$name"' --surface agy')
done

merge_pre_tool_use_args=()
for entry in "${PRE_TOOL_USE_HOOKS[@]}"; do
  matcher="${entry%%::*}"
  name="${entry#*::}"
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in PRE_TOOL_USE_HOOKS)" >&2; exit 1; }
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  merge_pre_tool_use_args+=("$matcher"'::$HOME/.claude/hooks/'"$name")
done

merge_post_tool_use_args=()
for entry in "${POST_TOOL_USE_HOOKS[@]}"; do
  matcher="${entry%%::*}"
  name="${entry#*::}"
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in POST_TOOL_USE_HOOKS)" >&2; exit 1; }
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  merge_post_tool_use_args+=("$matcher"'::$HOME/.claude/hooks/'"$name")
done

[ -e "$HOOKS_SRC/agy-hook-shim.sh" ] || { echo "error: $HOOKS_SRC/agy-hook-shim.sh not found" >&2; exit 1; }

# --- Status line (web-jam-tools#688, web-jam-tools#691) ---
# Claude Code ONLY — agy has no status-line surface for this to install
# into, so unlike a hook or a skill this is a single-surface change by
# nature, not by omission. merge_status_line_args below is passed to the
# $SETTINGS_PATH invocations exclusively; the $AGY_HOOKS_PATH invocations
# never receive it and stay byte-identical to before this feature existed.
#
# The registered command is the STABLE installed path under $HOOKS_DEST
# (same destination the *.sh hooks are symlinked into, honoring
# --hooks-dir/CLAUDE_HOOKS_DIR), never $REPO_DIR — a raw working-tree path
# breaks if the repo moves or a checked-out branch lacks the file
# (web-jam-tools#691). The actual symlink is created below, alongside the
# hook symlinks, but scripts/statusline.sh is NOT added to HOOKS_SRC/the
# hook-registration loops — it is not a hook.
[ -e "$REPO_DIR/scripts/statusline.sh" ] || { echo "error: $REPO_DIR/scripts/statusline.sh not found" >&2; exit 1; }
STATUS_LINE_DEST="$HOOKS_DEST/statusline.sh"
STATUS_LINE_COMMAND="$STATUS_LINE_DEST"
merge_status_line_args=("$STATUS_LINE_COMMAND")

# --- agent-alert.sh (web-jam-tools#1176) ---
[ -e "$REPO_DIR/scripts/agent-alert.sh" ] || { echo "error: $REPO_DIR/scripts/agent-alert.sh not found" >&2; exit 1; }
ALERT_DEST="$HOOKS_DEST/agent-alert.sh"
# shellcheck disable=SC2016
ALERT_AGY_COMMAND='$HOME/.claude/hooks/agent-alert.sh agy finished'
merge_agy_stop_args=("$ALERT_AGY_COMMAND")

# --- agy-prompt-watch.sh (web-jam-tools#1212) ---
[ -e "$REPO_DIR/scripts/agy-prompt-watch.sh" ] || { echo "error: $REPO_DIR/scripts/agy-prompt-watch.sh not found" >&2; exit 1; }
AGY_PROMPT_WATCH_DEST="$HOOKS_DEST/agy-prompt-watch.sh"
# shellcheck disable=SC2016
AGY_PROMPT_WATCH_COMMAND='$HOME/.claude/hooks/agy-prompt-watch.sh'

# Haiku effort comes from the same versioned settings the agents launcher reads.
# Only its effort is merged; settings for other models and unrelated keys are preserved.
model_settings_file="$(checkout_path "$reviewed_repo_real" "$REPO_DIR/scripts/claude-settings.json")"
MODEL_SETTINGS_JSON="$(jq -ce '.modelSettings | select(type == "object")' "$model_settings_file")"
merge_model_settings_args=("$MODEL_SETTINGS_JSON")

# --- agy-skill-run.sh (web-jam-tools#1319, web-jam-tools#1320) ---
[ -e "$REPO_DIR/scripts/agy-skill-run.sh" ] || { echo "error: $REPO_DIR/scripts/agy-skill-run.sh not found" >&2; exit 1; }
AGY_SKILL_RUN_DEST="$HOOKS_DEST/agy-skill-run.sh"
# shellcheck disable=SC2016
AGY_SKILL_RUN_HOOK_COMMAND='$HOME/.claude/hooks/agy-skill-run-hook.sh'
AGY_SKILL_RUN_ALLOW_ENTRY="command(/home/joshua/.claude/hooks/agy-skill-run.sh)"
AGY_MANAGED_ALLOW_ENTRIES=(
  "$AGY_SKILL_RUN_ALLOW_ENTRY"
  "write_file($HOME/Dropbox/web-jam-llms)"
  "write_file($HOME/WebJamApps)"
)

# Read versioned permissions as data, including rules that name protected paths.
install_config_file="$(checkout_path "$reviewed_repo_real" "$REPO_DIR/scripts/install-hooks-config.json")"
if ! install_config="$(jq -cse '
  def rules: type == "array" and all(.[]; type == "string" and (test("[\\r\\n]") | not));
  select(length == 1) | .[0] |
  select((.permissions.deny | rules) and (.permissions.ask | rules) and
    (.permissions.allow | rules) and (.autoMode | type == "object"))
' "$install_config_file")"; then
  echo "error: cannot read hook configuration from $REPO_DIR/scripts/install-hooks-config.json" >&2
  exit 1
fi

# --- autoMode (web-jam-tools#1189 follow-up) ---
# The "autoMode" section of Claude Code's settings.json (auto-mode classifier:
# environment prose, allow, soft_deny; "$defaults" keeps the built-in rules).
# Installed as ONE whole object: replaced when it differs, no other key
# touched. Claude Code ONLY, like statusLine: passed solely to the
# $SETTINGS_PATH invocations, never to agy's hooks.json.
#
# Because the object is replaced as a whole, it must be true of the machine
# the installer runs on. The two placeholders in the JSON template are filled in below:
#   __HOME__       $HOME
#   __REPOS_DIR__  the directory holding this checkout (~/WebJamApps on
#                  Josh's laptop), i.e. the parent of $REPO_DIR
# To change autoMode, edit the JSON template and re-run the installer; a hand edit
# to settings.json is reported by --check and overwritten by the next run.
AUTO_MODE_JSON="$(jq -c .autoMode <<< "$install_config")"
# Escape a path for use inside a JSON string (backslash, then double quote).
json_escape_path() {
  local s="${1//\\/\\\\}"
  printf '%s' "${s//\"/\\\"}"
}
AUTO_MODE_HOME="$(json_escape_path "$HOME")"
AUTO_MODE_REPOS_DIR="$(json_escape_path "$(dirname "$EXPECTED_LINK_REPO_DIR")")"
# The replacement is quoted so a "&" in a path stays literal (bash >= 5.2).
AUTO_MODE_JSON=${AUTO_MODE_JSON//__HOME__/"$AUTO_MODE_HOME"}
AUTO_MODE_JSON=${AUTO_MODE_JSON//__REPOS_DIR__/"$AUTO_MODE_REPOS_DIR"}
merge_auto_mode_args=("$AUTO_MODE_JSON")

# skillOverrides (web-jam-tools#1240, web-jam-tools#1416) — sets the 30 skills
# bundled with Claude Code (13 document skills and 17 built-in ones) to names
# only, so their descriptions stop loading at every session open while
# remaining listed and callable by name. Claude Code ONLY: agy and Codex have no
# such setting. Dynamically generated from src/session-load/limits.json so
# limits.json is the single source of truth.
limits_file="$(checkout_path "$reviewed_repo_real" "$REPO_DIR/src/session-load/limits.json")"
SKILL_OVERRIDES_JSON=$(deno eval --no-config '
  const limits = JSON.parse(await Deno.readTextFile(Deno.args[0]));
  const skills = limits.bundledSkills?.skills;
  const expectedCount = limits.bundledSkills?.totalCount;
  if (!Array.isArray(skills) || skills.length !== expectedCount) {
    throw new Error(
      `expected bundledSkills.skills to be an array of length ${expectedCount}, got ${Array.isArray(skills) ? skills.length : typeof skills}`,
    );
  }
  const overrides = Object.fromEntries(skills.map(s => [s, "name-only"]));
  console.log(JSON.stringify(overrides, null, 2));
' "$limits_file")
merge_skill_overrides_args=("$SKILL_OVERRIDES_JSON")

# --- agy-side PreToolUse/PostToolUse args (web-jam-tools#432, matcher-by-
# -own-tool-names regression fixed by web-jam-tools#1036) ---
#
# agy does NOT ignore its own PreToolUse "matcher" JSON field (that finding-2
# claim, "verified 2026-08-07", was wrong — see web-jam-tools#1036): agy
# filters which hooks.json entries it invokes AT ALL by testing the
# registered matcher against agy's OWN native tool names (e.g. its shell
# tool is "run_command", not "Bash"), never Claude Code's tool names. A
# matcher registered here as the real Claude-shaped value ("Bash",
# "Edit|Write", ...) therefore never matches an agy tool name and agy simply
# never calls the shim for that entry — a silent no-op, not the "runs
# unconditionally" behavior the old comment described. Confirmed 2026-09-16:
# /tmp/agy-hook-invocations.jsonl (written before any matcher check) showed
# invocations only for the two entries already registered under an
# agy-native-compatible matcher (".*" and the raw Gmail tool-name
# alternation) — every Claude-tool-name-matcher entry had zero invocations.
#
# Fix: EVERY agy-side entry is registered under matcher ".*" so agy always
# calls the shim. The REAL matcher still travels to the shim, base64-encoded,
# as its second CLI argument — hooks/agy-hook-shim.sh <event> <base64-matcher>
# <target-hook-path>, which normalizes the payload, enforces the REAL matcher
# itself via matcherMatches()/mapAgyToolName() (unchanged — see
# hooks/lib/agy_hook_shim.ts), runs the target hook UNMODIFIED only when it
# matches, and translates its verdict into agy's own
# {"decision":"deny","reason":"..."} form (verified working — finding 6). A
# non-matching tool call still resolves to "allow", exactly as before this
# fix — only the outer registration key agy filters hooks.json entries by
# changed, not the shim's own per-call enforcement.
#
# The matcher is base64-encoded rather than embedded as literal shell text:
# agy's exact command-string invocation mechanism (full shell parse, vs. a
# naive whitespace split) is not independently verifiable (agy is
# closed-source), and several matchers below contain shell metacharacters
# ("mcp__(gmail|claude_ai_Gmail)__.*", "Bash|mcp__.*") that would be
# misparsed or trigger glob expansion under a naive/unquoted split. Base64
# text is safe under either invocation mechanism.
agy_shim_arg() {
  local event="$1" matcher="$2" name="$3"
  local matcher_b64
  matcher_b64="$(printf '%s' "$matcher" | base64 | tr -d '\n')"
  # Registration matcher is always ".*" (see comment block above) — the real
  # matcher travels separately, base64-encoded, as $matcher_b64 below.
  # shellcheck disable=SC2016 # literal $HOME on purpose: expanded by the
  # shell that runs the hook later, not by this installer (see header note).
  printf '%s' '.*::$HOME/.claude/hooks/agy-hook-shim.sh '"$event"' '"$matcher_b64"' $HOME/.claude/hooks/'"$name"
}

merge_agy_pre_tool_use_args=()
for entry in "${PRE_TOOL_USE_HOOKS[@]}" "${AGY_ONLY_PRE_TOOL_USE_HOOKS[@]}"; do
  matcher="${entry%%::*}"
  name="${entry#*::}"
  # Model context is not applicable to agy; preserve its independent Gmail fence.
  [ "$name" = "haiku-only-gmail-gate.sh" ] && continue
  # The subagent cap counts Anthropic-billed Claude Code subagents; a helper agy starts is not one
  # (web-jam-tools#708), so agy's hooks.json never receives it.
  [ "$name" = "cap-concurrent-subagents.sh" ] && continue
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in PRE_TOOL_USE_HOOKS/AGY_ONLY_PRE_TOOL_USE_HOOKS)" >&2; exit 1; }
  # The Dropbox guards also check every agy tool the shim does not translate, which reaches them as
  # AgyUntranslated (web-jam-tools#1583). agy only: Claude Code and Codex keep the matcher above.
  case "$name" in
    block-private-folder-read.sh | block-production-media-change.sh) matcher="$matcher|AgyUntranslated" ;;
  esac
  merge_agy_pre_tool_use_args+=("$(agy_shim_arg PreToolUse "$matcher" "$name")")
done
# agy-native: registered directly under matcher ".*" without agy-hook-shim.sh (web-jam-tools#1212).
merge_agy_pre_tool_use_args+=(".*::$AGY_PROMPT_WATCH_COMMAND")
# agy-skill-run: registered directly under matcher ".*" without agy-hook-shim.sh, last (web-jam-tools#1319, web-jam-tools#1320).
merge_agy_pre_tool_use_args+=(".*::$AGY_SKILL_RUN_HOOK_COMMAND")

merge_agy_post_tool_use_args=()
for entry in "${POST_TOOL_USE_HOOKS[@]}"; do
  matcher="${entry%%::*}"
  name="${entry#*::}"
  [ -e "$HOOKS_SRC/$name" ] || { echo "error: $HOOKS_SRC/$name not found (listed in POST_TOOL_USE_HOOKS)" >&2; exit 1; }
  merge_agy_post_tool_use_args+=("$(agy_shim_arg PostToolUse "$matcher" "$name")")
done

# The checked schema ensures that every rule is one line and retains array order.
mapfile -t merge_deny_args < <(jq -r '.permissions.deny[]' <<< "$install_config")
mapfile -t merge_ask_args < <(jq -r '.permissions.ask[]' <<< "$install_config")
mapfile -t merge_allow_args < <(jq -r '.permissions.allow[]' <<< "$install_config")

# Codex-only: its SessionStart payload/output contract differs from Claude's
# and agy's. Register on the real Codex surface, never their lifecycle arrays.
# Use the stable installed hook location, including --hooks-dir overrides.
[ -e "$HOOKS_SRC/codex-reaper-startup-check.sh" ] || { echo "error: $HOOKS_SRC/codex-reaper-startup-check.sh not found" >&2; exit 1; }
CODEX_REAPER_HOOK_DEST="$HOOKS_DEST/codex-reaper-startup-check.sh"

read_agy_permissions() {
  local target_settings="$1"
  deno run --no-config --allow-read="$target_settings" "$REPO_DIR/scripts/agy-permissions.ts" read-settings "$target_settings"
}

if [ "$CHECK_MODE" = "0" ]; then
  return
fi

DRIFT=0
READ_FAILURE=0
if ! expected_repo_real="$(readlink -e -- "$EXPECTED_LINK_REPO_DIR")"; then
  echo "error: could not verify hook installation (cannot resolve installed checkout root)" >&2
  exit 1
fi

compare_file_contents() {
  local label="$1"
  local installed="$2"
  local reviewed="$3"
  local installed_root="${4:-$expected_repo_real}"
  local installed_real reviewed_real

  if ! installed_real="$(checkout_path "$installed_root" "$installed")" ||
     ! reviewed_real="$(checkout_path "$reviewed_repo_real" "$reviewed")"; then
    READ_FAILURE=1
    return
  fi
  if [ ! -r "$installed_real" ] || [ ! -r "$reviewed_real" ]; then
    echo "error: cannot read $label for content comparison ($installed vs $reviewed)" >&2
    READ_FAILURE=1
    return
  fi
  local cmp_status=0
  cmp -s "$installed_real" "$reviewed_real" || cmp_status=$?
  if [ "$cmp_status" -eq 1 ]; then
    echo "drift: $label content at $installed differs from $reviewed" >&2
    DRIFT=1
  elif [ "$cmp_status" -ne 0 ]; then
    echo "error: failed to compare $label ($installed vs $reviewed, cmp exit $cmp_status)" >&2
    READ_FAILURE=1
  fi
  if [ "${5:-0}" = "1" ]; then
    verify_executable "$label" "$installed_real"
    verify_executable "$label" "$reviewed_real"
  fi
}

verify_executable() {
  local label="$1" executable_path="$2"
  if [ ! -x "$executable_path" ]; then
    echo "drift: $label at $executable_path is not executable" >&2
    DRIFT=1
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
  if ! actual_real="$(readlink -e -- "$dest")" || ! expected_real="$(checkout_path "$expected_repo_real" "$expected_target")"; then
    echo "error: cannot resolve symlink target for $label at $dest" >&2
    READ_FAILURE=1
    return
  fi
  if [ "$actual_real" != "$expected_real" ]; then
    echo "drift: $label is not linked at $dest (points to $actual_real, expected $expected_real)" >&2
    DRIFT=1
    return
  fi
  compare_file_contents "$label" "$actual_real" "$reviewed_src" "$expected_repo_real" "${5:-0}"
}

compare_directory_files() {
  local label="$1"
  local installed_dir="$2"
  local reviewed_dir="$3"
  local exec_mode="$4" # "always" or "if-src-exec"
  local installed_root="${5:-$expected_repo_real}"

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
  if ! installed_dir="$(checkout_path "$installed_root" "$installed_dir")"; then
    READ_FAILURE=1
    return
  fi
  if [ -d "$reviewed_dir" ] && ! reviewed_dir="$(checkout_path "$reviewed_repo_real" "$reviewed_dir")"; then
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
      if [ "$exec_mode" = "always" ]; then
        compare_file_contents "$label $name" "$installed" "$src" "$installed_root" 1
      elif [ "$exec_mode" = "if-src-exec" ]; then
        compare_file_contents "$label $name" "$installed" "$src" "$installed_root"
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

# Scripts that run as direct commands need execute permission. The agy-only
# PreToolUse scripts are passed to Bash by the shim.
declare -A direct_hooks=([agy-hook-shim.sh]=1 [codex-reaper-startup-check.sh]=1)
for entry in "${SESSION_START_HOOKS[@]}" "${SESSION_END_HOOKS[@]}" "${STOP_HOOKS[@]}" \
  "${SUBAGENT_START_HOOKS[@]}" "${SUBAGENT_STOP_HOOKS[@]}" "${USER_PROMPT_SUBMIT_HOOKS[@]}" \
  "${PRE_TOOL_USE_HOOKS[@]}" "${CODEX_ONLY_PRE_TOOL_USE_HOOKS[@]}" "${CODEX_PERMISSION_REQUEST_HOOKS[@]}" "${POST_TOOL_USE_HOOKS[@]}" \
  "${AGY_ONLY_PRE_INVOCATION_HOOKS[@]}"; do
  direct_hooks["${entry##*::}"]=1
done

if ! checkout_path "$reviewed_repo_real" "$HOOKS_SRC" >/dev/null ||
   ! checkout_path "$expected_repo_real" "$EXPECTED_HOOKS_SRC" >/dev/null; then
  echo "error: could not verify hook installation" >&2
  exit 1
fi

for src in "$HOOKS_SRC"/*.sh; do
  [ -e "$src" ] || continue
  name="$(basename "$src")"
  dest="$HOOKS_DEST/$name"
  check_linked_file "hook script $name" "$dest" "$EXPECTED_HOOKS_SRC/$name" "$src" "${direct_hooks[$name]:-0}"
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

# Inspect transitive repository dependencies even in a same-checkout check.
if checkout_path "$reviewed_repo_real" "$REPO_DIR/scripts/check-hook-runtime-deps.ts" >/dev/null; then
  include_bin_roots=0
  if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$BIN_DIR_IS_DEFAULT" = "0" ]; then
    include_bin_roots=1
  fi
  include_git_roots=0
  if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$GIT_HOOKS_PATH_EXPLICIT" = "1" ]; then
    include_git_roots=1
  fi
  runtime_deps_status=0
  deno run --no-config --allow-read="$reviewed_repo_real,$expected_repo_real" "$REPO_DIR/scripts/check-hook-runtime-deps.ts" "$REPO_DIR" "$EXPECTED_LINK_REPO_DIR" "$include_bin_roots" "$include_git_roots" || runtime_deps_status=$?
  record_check_status "$runtime_deps_status"
else
  READ_FAILURE=1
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

check_linked_file "status-line script" "$STATUS_LINE_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/statusline.sh" "$REPO_DIR/scripts/statusline.sh" 1
check_linked_file "agent-alert script" "$ALERT_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/agent-alert.sh" "$REPO_DIR/scripts/agent-alert.sh" 1
check_linked_file "agy-prompt-watch script" "$AGY_PROMPT_WATCH_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/agy-prompt-watch.sh" "$REPO_DIR/scripts/agy-prompt-watch.sh" 1
check_linked_file "agy-skill-run script" "$AGY_SKILL_RUN_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/agy-skill-run.sh" "$REPO_DIR/scripts/agy-skill-run.sh" 1

if [ "$HOOKS_DEST_IS_DEFAULT" = "1" ] || [ "$BIN_DIR_IS_DEFAULT" = "0" ]; then
  AGENTS_DEST="$BIN_DIR/agents"
  check_linked_file "agents script" "$AGENTS_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/agents.sh" "$REPO_DIR/scripts/agents.sh" 1

  UPDATE_SCRIPTS_DEST="$BIN_DIR/update-scripts"
  check_linked_file "update-scripts script" "$UPDATE_SCRIPTS_DEST" "$EXPECTED_LINK_REPO_DIR/scripts/update-scripts.sh" "$REPO_DIR/scripts/update-scripts.sh" 1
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
  echo "error: cannot read agy permissions from $AGY_SETTINGS_PATH" >&2
  READ_FAILURE=1
else
  for entry in "${AGY_MANAGED_ALLOW_ENTRIES[@]}"; do
    if ! jq -e --arg entry "$entry" 'index($entry) != null' <<< "$agy_perm_out" >/dev/null; then
      echo "drift: agy allow-list entry $entry is missing" >&2
      DRIFT=1
    fi
  done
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
    git_hooks_root="$expected_repo_real"
    if [ "$GIT_HOOKS_PATH_EXPLICIT" = "1" ]; then
      git_hooks_root="$(readlink -e -- "$CANONICAL_GIT_HOOKS")" || git_hooks_root=""
    fi
    if [ -n "$git_hooks_root" ]; then
      compare_directory_files "git hook" "$CANONICAL_GIT_HOOKS" "$REPO_DIR/git-hooks" "always" "$git_hooks_root"
    else
      echo "error: cannot resolve installed git hook directory $CANONICAL_GIT_HOOKS" >&2
      READ_FAILURE=1
    fi
  fi
fi

if [ "$READ_FAILURE" -ne 0 ]; then
  echo "error: could not verify hook installation" >&2
  exit 1
fi
if [ "$DRIFT" -ne 0 ]; then
  echo "error: drift detected" >&2
  exit 1
fi
echo "install-hooks: check passed (no drift)"
exit 0
