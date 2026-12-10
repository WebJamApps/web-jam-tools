#!/usr/bin/env bash
# update-scripts.sh — update installed hooks from any directory.
#
# Fast-forward pulls dev in the web-jam-tools clone, then runs install-hooks.sh
# (arguments such as --check are passed through). Refuses unless the clone is
# on dev, so it never merges dev into a feature branch.
#
# After the hooks, runs install-agy-config.sh so agy's ~/.gemini/config/mcp_config.json
# is put back as a link to agy/config/mcp_config.json whenever it is missing or replaced
# (github-token-exposure design, "How agy's GitHub server receives the token"). With
# --check it only checks the link. A failure there prints one warning; the exit
# status stays install-hooks.sh's, so `agents` starts the agents as before.
set -euo pipefail

REPO="${WJT_REPO_DIR:-$HOME/WebJamApps/web-jam-tools}"

branch="$(git -C "$REPO" symbolic-ref --short HEAD)"
if [ "$branch" != "dev" ]; then
  echo "update-scripts: the clone at $REPO is on branch '$branch', not dev; pulling would merge dev into that branch." >&2
  echo "Switch it to dev first: git -C \"$REPO\" checkout dev" >&2
  exit 1
fi

git -C "$REPO" pull --ff-only origin dev

hooks_status=0
bash "$REPO/scripts/install-hooks.sh" "$@" || hooks_status=$?

agy_args=()
for arg in "$@"; do
  if [ "$arg" = "--check" ]; then agy_args=(--check); fi
done
agy_status=0
bash "$REPO/scripts/install-agy-config.sh" "${agy_args[@]}" || agy_status=$?
if [ "$agy_status" -ne 0 ]; then
  echo "warning: update-scripts: install-agy-config.sh exited $agy_status; agy's mcp_config.json link was not confirmed" >&2
fi

exit "$hooks_status"
