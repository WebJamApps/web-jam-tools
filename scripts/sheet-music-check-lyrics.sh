#!/usr/bin/env bash
# scripts/sheet-music-check-lyrics.sh — scoped launcher for lyric verification (web-jam-tools#1013)
#
# Inspects CLI arguments, resolves required input file paths, allocates an isolated temporary
# output directory for OCR rendering, and invokes Deno with strictly scoped permissions:
#   read: module files, temporary output directory, resolved input files, dictionary
#   write: temporary output directory; run: pdftoppm,tesseract
# Exact paths are passed in a generated config permission set, including literal commas.
#
# AGENTS.md Rule 21 compliant: zero bare --allow-read or --allow-write permissions.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

DENO_BIN="${DENO_BIN:-}"
if [ -z "$DENO_BIN" ]; then
  if command -v deno >/dev/null 2>&1; then
    DENO_BIN="deno"
  elif [ -x "$HOME/.deno/bin/deno" ]; then
    DENO_BIN="$HOME/.deno/bin/deno"
  elif [ -x "/usr/local/bin/deno" ]; then
    DENO_BIN="/usr/local/bin/deno"
  else
    DENO_BIN="deno"
  fi
fi

MODULE_READ_DIR="$REPO_DIR/src/sheet-music"
CONFIG_FILE="$REPO_DIR/deno.json"

is_help=false
custom_temp_dir=""
dict_specified=false
read_targets=()
passthrough_args=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      is_help=true
      passthrough_args+=("$1")
      shift
      ;;
    -s|--song|-i|--input)
      if [[ $# -gt 1 ]]; then
        read_targets+=("$2")
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --song=*|--input=*)
      read_targets+=("${1#*=}")
      passthrough_args+=("$1")
      shift
      ;;
    -s=*|-i=*)
      read_targets+=("${1#*=}")
      passthrough_args+=("$1")
      shift
      ;;
    -j|--json)
      if [[ $# -gt 1 ]]; then
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --json=*|-j=*)
      passthrough_args+=("$1")
      shift
      ;;
    -p|--pdf|--scan)
      if [[ $# -gt 1 ]]; then
        read_targets+=("$2")
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --pdf=*|--scan=*)
      read_targets+=("${1#*=}")
      passthrough_args+=("$1")
      shift
      ;;
    -p=*)
      read_targets+=("${1#*=}")
      passthrough_args+=("$1")
      shift
      ;;
    --image)
      if [[ $# -gt 1 ]]; then
        read_targets+=("$2")
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --image=*)
      read_targets+=("${1#*=}")
      passthrough_args+=("$1")
      shift
      ;;
    -v|--vision)
      if [[ $# -gt 1 ]]; then
        read_targets+=("$2")
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --vision=*|-v=*)
      read_targets+=("${1#*=}")
      passthrough_args+=("$1")
      shift
      ;;
    -d|--dict)
      if [[ $# -gt 1 ]]; then
        read_targets+=("$2")
        dict_specified=true
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --dict=*|-d=*)
      read_targets+=("${1#*=}")
      dict_specified=true
      passthrough_args+=("$1")
      shift
      ;;
    --temp-dir)
      if [[ $# -gt 1 ]]; then
        custom_temp_dir="$2"
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --temp-dir=*)
      custom_temp_dir="${1#*=}"
      passthrough_args+=("$1")
      shift
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        read_targets+=("$1")
        passthrough_args+=("$1")
        shift
      done
      break
      ;;
    *)
      if [[ "$1" != -* ]]; then
        read_targets+=("$1")
      fi
      passthrough_args+=("$1")
      shift
      ;;
  esac
done

created_temp=false
TEMP_DIR=""
if [ "$is_help" = true ]; then
  # Help only needs the module files, with no input, output or subprocess grants.
  read_targets=()
elif [ -n "$custom_temp_dir" ]; then
  TEMP_DIR="$custom_temp_dir"
  mkdir -p "$TEMP_DIR"
else
  TEMP_DIR="$(mktemp -d -t lyric-check-XXXXXX 2>/dev/null || mktemp -d /tmp/lyric-check-XXXXXX)"
  created_temp=true
  passthrough_args+=("--temp-dir" "$TEMP_DIR")
fi

config_dir=""
cleanup() {
  if [ -n "$config_dir" ]; then
    rm -rf "$config_dir"
  fi
  if [ "$created_temp" = true ] && [ -d "$TEMP_DIR" ]; then
    rm -rf "$TEMP_DIR"
  fi
}
trap cleanup EXIT

read_paths=("$MODULE_READ_DIR" "$CONFIG_FILE")
if [ -n "$TEMP_DIR" ]; then
  read_paths+=("$TEMP_DIR")
fi

if [ "$is_help" = false ] && [ "$dict_specified" = false ]; then
  read_paths+=("/usr/share/dict/american-english" "/usr/share/dict")
fi

for target in "${read_targets[@]}"; do
  [ -z "$target" ] && continue
  read_paths+=("$target")
  if command -v realpath >/dev/null 2>&1; then
    canon="$(realpath -m "$target" 2>/dev/null || true)"
    if [ -n "$canon" ] && [ "$canon" != "$target" ]; then
      read_paths+=("$canon")
    fi
  fi
done

# Keep the frozen lock's npm overrides beside the generated config.
config_dir="$(mktemp -d -t lyric-permissions-XXXXXX)"
permission_config="$config_dir/deno.json"
ln -s "$REPO_DIR/package.json" "$config_dir/package.json"
"$DENO_BIN" run --no-config - "$(cat "$CONFIG_FILE")" "$TEMP_DIR" "${read_paths[@]}" > "$permission_config" <<'JS'
import { resolve } from "node:path";
const { imports, nodeModulesDir } = JSON.parse(Deno.args.shift());
const [output, ...inputs] = Deno.args;
const launcher = { read: [...new Set(inputs.map((p) => resolve(p)))] };
if (output) {
  launcher.write = [resolve(output)];
  launcher.run = ["pdftoppm", "tesseract"];
}
console.log(JSON.stringify({ imports, nodeModulesDir, permissions: { launcher } }));
JS

set +e
"$DENO_BIN" run \
  --config "$permission_config" -P=launcher \
  --lock "$REPO_DIR/deno.lock" --frozen \
  "$REPO_DIR/src/sheet-music/lyric_check.ts" \
  "${passthrough_args[@]}"
EXIT_CODE=$?
set -e

exit "$EXIT_CODE"
