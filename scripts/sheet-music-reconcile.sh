#!/usr/bin/env bash
# scripts/sheet-music-reconcile.sh — scoped launcher for source reconciliation (web-jam-tools#2172)
#
# Resolves explicit CLI file targets (including --input, positional inputs, and --json inputs,
# preserving commas in paths via JSON permission configs), prevents --output from colliding with
# declared sources, allocates a private workspace under /tmp/sheet-music-<run>, and runs
# src/sheet-music/reconcile.ts with least-privilege permissions (Rule 21).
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
probe_audio=false
keep_workspace=false
input_path=""
json_string=""
output_path=""
workspace_base=""
passthrough_args=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      is_help=true
      passthrough_args+=("$1")
      shift
      ;;
    --probe-audio)
      probe_audio=true
      passthrough_args+=("$1")
      shift
      ;;
    --keep-workspace)
      keep_workspace=true
      passthrough_args+=("$1")
      shift
      ;;
    -i|--input)
      if [[ $# -gt 1 ]]; then
        input_path="$2"
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --input=*|-i=*)
      input_path="${1#*=}"
      passthrough_args+=("$1")
      shift
      ;;
    -j|--json)
      if [[ $# -gt 1 ]]; then
        json_string="$2"
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --json=*|-j=*)
      json_string="${1#*=}"
      passthrough_args+=("$1")
      shift
      ;;
    -o|--output)
      if [[ $# -gt 1 ]]; then
        output_path="$2"
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --output=*|-o=*)
      output_path="${1#*=}"
      passthrough_args+=("$1")
      shift
      ;;
    --workspace-base)
      if [[ $# -gt 1 ]]; then
        workspace_base="$2"
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --workspace-base=*)
      workspace_base="${1#*=}"
      passthrough_args+=("$1")
      shift
      ;;
    --output-mode|--staff-scope|--parts|--recording-id|--total-measures)
      if [[ $# -gt 1 ]]; then
        passthrough_args+=("$1" "$2")
        shift 2
      else
        passthrough_args+=("$1")
        shift
      fi
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        if [ -z "$input_path" ] && [[ "$1" != -* ]]; then
          input_path="$1"
        fi
        passthrough_args+=("$1")
        shift
      done
      break
      ;;
    -*)
      passthrough_args+=("$1")
      shift
      ;;
    *)
      if [ -z "$input_path" ]; then
        input_path="$1"
      fi
      passthrough_args+=("$1")
      shift
      ;;
  esac
done

created_workspace=false
if [ "$is_help" = false ] && [ -z "$workspace_base" ]; then
  workspace_base="$(mktemp -d /tmp/sheet-music-run-XXXXXX)"
  created_workspace=true
  passthrough_args+=("--workspace-base" "$workspace_base")
fi

permission_config=""
reader_permission_config=""
cleanup() {
  if [ -n "$permission_config" ]; then
    rm -f "$permission_config"
  fi
  if [ -n "$reader_permission_config" ]; then
    rm -f "$reader_permission_config"
  fi
  if [ "$created_workspace" = true ] && [ "$keep_workspace" = false ] && [ -n "$workspace_base" ] && [ -d "$workspace_base" ]; then
    rm -rf "$workspace_base"
  fi
}
trap cleanup EXIT

extract_declared_paths_from_json() {
  "$DENO_BIN" run --no-config - "$1" <<'JS'
const data = JSON.parse(Deno.args[0]);
const paths = new Set();
for (const r of data.recordings ?? []) if (r?.audioPath) paths.add(r.audioPath);
for (const s of data.handwrittenStaves ?? []) if (s?.filePath) paths.add(s.filePath);
if (data.chordLyricSheet?.filePath) paths.add(data.chordLyricSheet.filePath);
for (const p of data.musicianParts ?? []) if (p?.filePath) paths.add(p.filePath);
if (data.existingMasterPath) paths.add(data.existingMasterPath);
for (const p of paths) console.log(p);
JS
}

extra_source_paths=()
if [ "$is_help" = false ]; then
  if [ -n "$json_string" ]; then
    while IFS= read -r line; do
      [ -n "$line" ] && extra_source_paths+=("$line")
    done < <(extract_declared_paths_from_json "$json_string")
  elif [ -n "$input_path" ] && [ -r "$input_path" ]; then
    reader_permission_config="$(mktemp -t reconcile-reader-perms-XXXXXX.json)"
    "$DENO_BIN" run --no-config - "$input_path" > "$reader_permission_config" <<'JS'
import { resolve } from "node:path";
const p = resolve(Deno.args[0]);
console.log(JSON.stringify({ permissions: { reader: { read: [p] } } }));
JS
    while IFS= read -r line; do
      [ -n "$line" ] && extra_source_paths+=("$line")
    done < <("$DENO_BIN" run --config "$reader_permission_config" --no-lock -P=reader - "$input_path" <<'JS'
const data = JSON.parse(await Deno.readTextFile(Deno.args[0]));
const paths = new Set();
for (const r of data.recordings ?? []) if (r?.audioPath) paths.add(r.audioPath);
for (const s of data.handwrittenStaves ?? []) if (s?.filePath) paths.add(s.filePath);
if (data.chordLyricSheet?.filePath) paths.add(data.chordLyricSheet.filePath);
for (const p of data.musicianParts ?? []) if (p?.filePath) paths.add(p.filePath);
if (data.existingMasterPath) paths.add(data.existingMasterPath);
for (const p of paths) console.log(p);
JS
)
  fi
fi

# Fail closed before granting any write permission if --output targets the input or any declared source.
if [ "$is_help" = false ] && [ -n "$output_path" ]; then
  "$DENO_BIN" run --no-config - "$output_path" "${input_path:-}" "${extra_source_paths[@]:-}" <<'JS'
import { resolve } from "node:path";
const [outArg, ...protectedArgs] = Deno.args;
const outResolved = resolve(outArg);
for (const p of protectedArgs) {
  if (!p) continue;
  if (resolve(p) === outResolved) {
    console.error(`[sheet-music:reconcile] Refusing --output "${outArg}": matches protected source/input path "${p}".`);
    Deno.exit(1);
  }
}
JS
fi

perm_args=("$MODULE_READ_DIR" "$CONFIG_FILE")
if [ "$is_help" = false ]; then
  [ -n "$input_path" ] && perm_args+=("$input_path")
  for p in "${extra_source_paths[@]:-}"; do
    [ -n "$p" ] && perm_args+=("$p")
  done
  if [ -n "$workspace_base" ]; then
    mkdir -p "$workspace_base"
    perm_args+=("$workspace_base")
  fi
fi

perm_args+=("--WRITE--")
if [ "$is_help" = false ]; then
  [ -n "$workspace_base" ] && perm_args+=("$workspace_base")
  [ -n "$output_path" ] && perm_args+=("$output_path")
fi

probe_flag="0"
if [ "$probe_audio" = true ]; then
  probe_flag="1"
fi

permission_config="$(mktemp -t reconcile-permissions-XXXXXX.json)"
"$DENO_BIN" run --no-config - "$(cat "$CONFIG_FILE")" "$probe_flag" "${perm_args[@]}" > "$permission_config" <<'JS'
import { resolve } from "node:path";
const [configJson, probeFlag, ...rest] = Deno.args;
const { imports } = JSON.parse(configJson);
const sep = rest.indexOf("--WRITE--");
const reads = (sep === -1 ? rest : rest.slice(0, sep)).filter(Boolean).map((p) => resolve(p));
const writes = (sep === -1 ? [] : rest.slice(sep + 1)).filter(Boolean).map((p) => resolve(p));
const launcher = { read: [...new Set(reads)] };
if (writes.length > 0) launcher.write = [...new Set(writes)];
if (probeFlag === "1") launcher.run = ["ffprobe"];
console.log(JSON.stringify({ imports, permissions: { launcher } }));
JS

set +e
"$DENO_BIN" run \
  --config "$permission_config" -P=launcher \
  --lock "$REPO_DIR/deno.lock" --frozen \
  "$REPO_DIR/src/sheet-music/reconcile.ts" \
  "${passthrough_args[@]}"
EXIT_CODE=$?
set -e

exit "$EXIT_CODE"
