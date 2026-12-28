#!/usr/bin/env bash
# Codex PermissionRequest: keep the decision with Codex and alert only a verified tab.
HOOK_DIR=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)
"$HOOK_DIR/lib/run_hook.sh" --group workflow --name codex-permission-alert --event PermissionRequest \
  deno run -A "$HOOK_DIR/lib/codex_permission_alert.ts" >/dev/null || true
exit 0
