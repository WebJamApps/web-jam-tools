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

config_dir=""
reader_permission_config=""
cleanup() {
  if [ -n "$config_dir" ]; then
    rm -rf "$config_dir"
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

canonicalize_path() {
  "$DENO_BIN" run --no-config --allow-read - "$1" <<'JS'
import { basename, dirname, join, resolve } from "node:path";

async function canonicalPath(filePath, depth = 0) {
  if (depth > 40) {
    throw new Error(`Too many symbolic link levels while checking path: ${filePath}`);
  }
  const resolved = resolve(filePath);
  try {
    return await Deno.realPath(resolved);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) {
      throw err;
    }
  }
  try {
    const st = await Deno.lstat(resolved);
    if (st.isSymlink) {
      const target = await Deno.readLink(resolved);
      return await canonicalPath(resolve(dirname(resolved), target), depth + 1);
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) {
      throw err;
    }
  }
  const missing = [];
  let cursor = resolved;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) return resolved;
    missing.unshift(basename(cursor));
    cursor = parent;
    try {
      const realBase = await Deno.realPath(cursor);
      return join(realBase, ...missing);
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) {
        throw err;
      }
    }
  }
}

try {
  console.log(await canonicalPath(Deno.args[0]));
} catch (err) {
  console.error(
    `[sheet-music:reconcile] Failed to check path "${Deno.args[0]}": ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
  Deno.exit(1);
}
JS
}

extra_source_paths=()
canonical_input_path=""
canonical_output_path=""
if [ "$is_help" = false ]; then
  if [ -n "$json_string" ]; then
    declared_output="$(extract_declared_paths_from_json "$json_string")"
    while IFS= read -r line; do
      [ -n "$line" ] && extra_source_paths+=("$line")
    done <<< "$declared_output"
  elif [ -n "$input_path" ]; then
    if [ ! -r "$input_path" ]; then
      echo "[sheet-music:reconcile] Refusing: cannot read input file \"$input_path\"." >&2
      exit 1
    fi
    canonical_input_path="$(canonicalize_path "$input_path")"
    reader_permission_config="$(mktemp -t reconcile-reader-perms-XXXXXX.json)"
    "$DENO_BIN" run --no-config - "$input_path" "$canonical_input_path" > "$reader_permission_config" <<'JS'
import { resolve } from "node:path";
const reads = [...new Set(Deno.args.filter(Boolean).map((p) => resolve(p)))];
console.log(JSON.stringify({ permissions: { reader: { read: reads } } }));
JS
    declared_output="$("$DENO_BIN" run --config "$reader_permission_config" --no-lock -P=reader - "$input_path" <<'JS'
const data = JSON.parse(await Deno.readTextFile(Deno.args[0]));
const paths = new Set();
for (const r of data.recordings ?? []) if (r?.audioPath) paths.add(r.audioPath);
for (const s of data.handwrittenStaves ?? []) if (s?.filePath) paths.add(s.filePath);
if (data.chordLyricSheet?.filePath) paths.add(data.chordLyricSheet.filePath);
for (const p of data.musicianParts ?? []) if (p?.filePath) paths.add(p.filePath);
if (data.existingMasterPath) paths.add(data.existingMasterPath);
for (const p of paths) console.log(p);
JS
)"
    while IFS= read -r line; do
      [ -n "$line" ] && extra_source_paths+=("$line")
    done <<< "$declared_output"
  fi
fi

canonical_protected_paths=()
if [ "$is_help" = false ]; then
  if [ -n "$input_path" ]; then
    [ -z "$canonical_input_path" ] && canonical_input_path="$(canonicalize_path "$input_path")"
    canonical_protected_paths+=("$canonical_input_path")
  fi
  for p in "${extra_source_paths[@]:-}"; do
    if [ -n "$p" ]; then
      canonical_protected_paths+=("$(canonicalize_path "$p")")
    fi
  done
fi

# Fail closed before granting any write permission if --output resolves through links to the input
# or any declared source, or if any path cannot be checked.
if [ "$is_help" = false ] && [ -n "$output_path" ]; then
  canonical_output_path="$(canonicalize_path "$output_path")"
  # A hard link is another name for the same file, so its resolved path differs from the source's;
  # only the device and inode, which -ef compares, show that they are one file.
  if [ -e "$output_path" ]; then
    for p in "${canonical_protected_paths[@]:-}"; do
      if [ -n "$p" ] && [ "$output_path" -ef "$p" ]; then
        echo "[sheet-music:reconcile] Refusing --output \"$output_path\": is the same file as protected source/input path \"$p\"." >&2
        exit 1
      fi
    done
  fi
  "$DENO_BIN" run --no-config - "$output_path" "$canonical_output_path" "${canonical_protected_paths[@]:-}" <<'JS'
const [outArg, outCanonical, ...protectedCanonical] = Deno.args;
for (const p of protectedCanonical) {
  if (!p) continue;
  if (p === outCanonical) {
    console.error(`[sheet-music:reconcile] Refusing --output "${outArg}": resolves to protected source/input path "${p}".`);
    Deno.exit(1);
  }
}
JS
fi

perm_args=("$MODULE_READ_DIR" "$CONFIG_FILE")
if [ "$is_help" = false ]; then
  if [ -n "$input_path" ]; then
    perm_args+=("$input_path")
    [ -n "$canonical_input_path" ] && perm_args+=("$canonical_input_path")
  fi
  for p in "${extra_source_paths[@]:-}"; do
    [ -n "$p" ] && perm_args+=("$p")
  done
  for p in "${canonical_protected_paths[@]:-}"; do
    [ -n "$p" ] && perm_args+=("$p")
  done
  if [ -n "$output_path" ]; then
    # The output file alone: Deno read access to a folder covers everything inside it.
    perm_args+=("$output_path" "$canonical_output_path")
  fi
  if [ -n "$workspace_base" ]; then
    mkdir -p "$workspace_base"
    perm_args+=("$workspace_base")
  fi
fi

perm_args+=("--WRITE--")
if [ "$is_help" = false ]; then
  [ -n "$workspace_base" ] && perm_args+=("$workspace_base")
  if [ -n "$output_path" ]; then
    perm_args+=("$output_path" "$canonical_output_path")
  fi
fi

probe_flag="0"
if [ "$probe_audio" = true ]; then
  probe_flag="1"
fi

# Keep the frozen lock's npm overrides beside the generated config.
config_dir="$(mktemp -d -t reconcile-permissions-XXXXXX)"
permission_config="$config_dir/deno.json"
ln -s "$REPO_DIR/package.json" "$config_dir/package.json"
"$DENO_BIN" run --no-config - "$(cat "$CONFIG_FILE")" "$probe_flag" "${perm_args[@]}" > "$permission_config" <<'JS'
import { resolve } from "node:path";
const [configJson, probeFlag, ...rest] = Deno.args;
const { imports, nodeModulesDir } = JSON.parse(configJson);
const sep = rest.indexOf("--WRITE--");
const reads = (sep === -1 ? rest : rest.slice(0, sep)).filter(Boolean).map((p) => resolve(p));
const writes = (sep === -1 ? [] : rest.slice(sep + 1)).filter(Boolean).map((p) => resolve(p));
const launcher = { read: [...new Set(reads)] };
if (writes.length > 0) launcher.write = [...new Set(writes)];
if (probeFlag === "1") launcher.run = ["ffprobe"];
console.log(JSON.stringify({ imports, nodeModulesDir, permissions: { launcher } }));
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
