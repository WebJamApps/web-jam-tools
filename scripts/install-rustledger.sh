#!/usr/bin/env bash
# Install or update rustledger's `rledger` for Linux into <dest-dir> from the newest stable release
# published on github.com/rustledger/rustledger, verified byte for byte against its published
# SHA-256 checksum (web-jam-music-media-design.md, "The program" and "Testing the accounting
# commands"; web-jam-tools#1865, web-jam-tools#1991).
#
# CircleCI, `scripts/update-all.sh`, and fallback test setup all invoke this one script so every
# surface runs the same newest checksum-verified release with no hardcoded version pin.
#
# Usage: scripts/install-rustledger.sh <dest-dir>
set -euo pipefail

REPO_URL="https://github.com/rustledger/rustledger"

dest="${1:-}"
if [ -z "$dest" ]; then
  echo "usage: install-rustledger.sh <dest-dir>" >&2
  exit 2
fi

case "$(uname -s):$(uname -m)" in
  Linux:x86_64) target="x86_64-unknown-linux-gnu" ;;
  Linux:aarch64|Linux:arm64) target="aarch64-unknown-linux-gnu" ;;
  *)
    echo "install-rustledger: unsupported platform $(uname -s):$(uname -m); Linux x86_64 or aarch64 required." >&2
    exit 1
    ;;
esac

if ! headers="$(curl -fsSLI --retry 3 --retry-all-errors --retry-delay 3 \
  --connect-timeout 15 --max-time 120 --speed-limit 102400 --speed-time 30 \
  "${REPO_URL}/releases/latest")"; then
  echo "install-rustledger: failed to resolve latest rustledger release; nothing installed." >&2
  exit 1
fi

location="$(printf '%s\n' "$headers" | tr -d '\r' | sed -n -E 's/^[Ll][Oo][Cc][Aa][Tt][Ii][Oo][Nn]:[[:space:]]*(.+)$/\1/p' | tail -n 1)"
case "$location" in
  "${REPO_URL}/releases/tag/"*)
    version="${location#${REPO_URL}/releases/tag/}"
    version="${version%%[?#]*}"
    ;;
  *)
    echo "install-rustledger: unexpected latest release redirect '${location:-<empty>}'; nothing installed." >&2
    exit 1
    ;;
esac

if ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "install-rustledger: refusing non-semver release tag '$version'; nothing installed." >&2
  exit 1
fi

expected_ver="${version#v}"
if [ -f "$dest/rledger" ] && [ ! -L "$dest/rledger" ] && [ -x "$dest/rledger" ]; then
  current_version="$("$dest/rledger" --version 2>/dev/null || true)"
  if [ "$current_version" = "rledger $expected_ver" ] || [[ "$current_version" == "rledger $expected_ver "* ]]; then
    echo "install-rustledger: rledger $expected_ver is already up to date at $dest/rledger"
    exit 0
  fi
fi

name="rustledger-${version}-${target}.tar.gz"
url="${REPO_URL}/releases/download/${version}/${name}"

mkdir -p "$dest"
work="$(mktemp -d "$dest/.rustledger-install.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT

fetch() {
  curl -fsSL --retry 3 --retry-all-errors --retry-delay 3 \
    --connect-timeout 15 --max-time 300 -o "$2" "$1"
}

if ! fetch "$url" "$work/$name"; then
  echo "install-rustledger: failed to download $name; nothing installed." >&2
  exit 1
fi
if ! fetch "$url.sha256" "$work/$name.sha256"; then
  echo "install-rustledger: failed to download $name.sha256; nothing installed." >&2
  exit 1
fi

expected="$(awk -v name="$name" '
  NR == 1 {
    hash = tolower($1)
    file = $2
    sub(/^\*/, "", file)
    if (file != "" && file != name) exit 1
    print hash
  }
' "$work/$name.sha256" || true)"
if ! [[ "$expected" =~ ^[0-9a-f]{64}$ ]]; then
  echo "install-rustledger: the published checksum for $name cannot be read; nothing installed." >&2
  exit 1
fi

actual="$(sha256sum "$work/$name" | awk '{ print tolower($1) }')"
if [ "$actual" != "$expected" ]; then
  echo "install-rustledger: $name does not match its published checksum; nothing installed." >&2
  exit 1
fi

if ! tar -xzf "$work/$name" -C "$work" --no-same-owner --no-same-permissions rledger; then
  echo "install-rustledger: failed to extract rledger from $name; nothing installed." >&2
  exit 1
fi

if [ -L "$work/rledger" ] || [ ! -f "$work/rledger" ]; then
  echo "install-rustledger: archive entry rledger is missing or not a regular file; nothing installed." >&2
  exit 1
fi

chmod 0755 "$work/rledger"
if ! installed_version="$("$work/rledger" --version)"; then
  echo "install-rustledger: extracted rledger failed --version check; nothing installed." >&2
  exit 1
fi
mv -f -- "$work/rledger" "$dest/rledger"
printf '%s\n' "$installed_version"
