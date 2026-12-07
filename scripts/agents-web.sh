#!/usr/bin/env bash
# scripts/agents-web.sh — `deno task agents:web` (web-jam-tools#2070).
#
# Works out the one address the mobile web server will bind, then runs scripts/agents-web.ts
# with network access to that address alone:
#   - `--host <address>` (or `--host=<address>`) given: that address;
#   - otherwise the first address `tailscale ip -4` reports, passed on as `--host`.
# The server itself still refuses anything but 127.0.0.1 or a Tailscale address, and refuses to
# start when there is no address (Tailscale down) because it then asks tailscale itself.
# Other arguments (for example `--port 8799`) pass through unchanged.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ALERTS_DIR="$HOME/.config/agent-alerts"

host=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--host" ]; then host="$arg"; fi
  case "$arg" in --host=*) host="${arg#--host=}" ;; esac
  prev="$arg"
done

extra=()
if [ -z "$host" ]; then
  # Only a successful answer that looks like an IPv4 address counts; anything else leaves
  # the address to the server, which then refuses.
  if reported=$(tailscale ip -4 2>/dev/null) &&
    [[ "${reported%%$'\n'*}" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
    host="${reported%%$'\n'*}"
    extra=(--host "$host")
  fi
fi

# With no address the server asks tailscale itself, which refuses while Tailscale is down; the
# loopback grant below then only keeps the permission list non-empty.
exec deno run --no-prompt \
  --allow-run=tailscale,tmux \
  --allow-env=HOME,AGENTS_WEB_PORT,AGENTS_WEB_TMUX_SOCKET_NAME,AGENTS_WEB_TMUX_SOCKET_PATH \
  --allow-read="$ALERTS_DIR" \
  --allow-write="$ALERTS_DIR" \
  --allow-net="${host:-127.0.0.1}" \
  --config "$REPO_DIR/deno.json" \
  "$REPO_DIR/scripts/agents-web.ts" "${extra[@]}" "$@"
