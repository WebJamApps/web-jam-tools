#!/usr/bin/env bash
# PreToolUse guard (Bash): an agy (Antigravity CLI) command written by an agent may name only an
# approved model at high effort. The approved models live in one place, the shared table in
# hooks/lib/check_agy_model.ts. Design: the model tier-order design, "The agy model guard"
# (first approved in web-jam-tools#267 and web-jam-tools#549).
#
# This limits agents only. Josh may choose any effort for an approved model. What he types in his
# own shell or picks inside agy never reaches this hook.
#
# Rationale: agy's own configured default has drifted before, and nothing stopped an ad hoc
# `agy --model claude-opus-4-6-thinking` (or similar) from burning
# quota on a model Josh did not select. Config-and-docs alone was rejected because
# it leaves "agy never picks another model" a promise instead of a guarantee
# — this hook makes it a guarantee.
#
# ALLOWED:
#   - an agy call naming neither a model nor an effort, which uses agy's own saved setting.
#   - `--model` naming an approved model at high, by exact slug or display name.
#   - `--effort high`.
#
# BLOCKED:
#   - any other --model value, including all retired models and helper variants.
#   - any other --effort value, or --effort with no value, even beside a valid one.
#   - an AGY_MODELS=... env-var prefix on the SAME agy invocation naming
#     anything outside the allowed models — that path bypasses --model
#     entirely, so it must be checked too.
#
# Fires wherever a command runs `agy`: as the first word (bare `agy` or a path ending in
# /agy, e.g. ~/.local/bin/agy), behind `timeout`, `nice`, `nohup`, `env`, `command`, `exec`,
# `time` or `sudo`, after `cd x &&`, or inside a `bash -c` / `sh -c` payload. A command that
# mentions agy and cannot be parsed is refused (fails closed). AGY_MODELS on the known
# handle-agy-tasks.sh launcher is checked too; arbitrary scripts that invoke agy internally
# are outside this command parser's scope. Exit 2 = block (stderr is shown to the model), matching
# hooks/block-secret-dumps.sh's convention.
set -euo pipefail

input=$(cat)
HOOK_DIR=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null || true)
[ -z "$cmd" ] && exit 0

NOTE_FILE=$(mktemp)
trap 'rm -f "$NOTE_FILE"' EXIT

result=$(CMD_FOR_PY="$cmd" "$HOOK_DIR/lib/run_hook.sh" --group workflow --name block-agy-non-flash-model --note-file "$NOTE_FILE" deno run --no-config --allow-env "$HOOK_DIR/lib/check_agy_model.ts" 2>/dev/null) || true

# python3/deno unavailable/crashed, or nothing came back: fail open — this is a
# cost-control guard, not a secret-leak guard, so an unparseable command is
# let through rather than guessed at.
if [ -s "$NOTE_FILE" ]; then
  cat "$NOTE_FILE"
  exit 0
fi
[ -z "$result" ] && exit 0
[ "$result" = "OK" ] && exit 0

ALLOWED_SLUGS=$("$HOOK_DIR/lib/run_hook.sh" --group workflow --name block-agy-non-flash-model --note-file "$NOTE_FILE" deno run --no-config "$HOOK_DIR/lib/check_agy_model.ts" --allowed-slugs 2>/dev/null || true)
if [ -s "$NOTE_FILE" ] || [ -z "$ALLOWED_SLUGS" ]; then
  ALLOWED_SLUGS="see the table in hooks/lib/check_agy_model.ts"
fi

block() {
  echo "BLOCKED (agy-model guard): $1" >&2
  echo "An agent may start agy only on an approved model at high effort: $ALLOWED_SLUGS. Or leave out --model and --effort to use agy's own saved setting." >&2
  echo "If Josh chose another effort, ask him to run the command in his own shell. (design: the model tier-order design, \"The agy model guard\")" >&2
  exit 2
}

case "$result" in
  BLOCK_MODEL:*)
    block "agy --model '${result#BLOCK_MODEL:}' is not an allowed agy model."
    ;;
  BLOCK_EFFORT:*)
    block "agy --effort '${result#BLOCK_EFFORT:}' is not high."
    ;;
  BLOCK_ENV:*)
    block "AGY_MODELS='${result#BLOCK_ENV:}' names a model outside the allowed list (this path bypasses --model)."
    ;;
  BLOCK_PARSE:*)
    block "this command runs agy but could not be parsed (${result#BLOCK_PARSE:}); rephrase it so the model can be checked."
    ;;
  *)
    exit 0
    ;;
esac
