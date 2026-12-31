#!/usr/bin/env bash
# scripts/agents.sh — start or attach to the shared agents tmux session (web-jam-tools#1174).
#
# Creates the tmux session `agents` with tabs `claude`, `codex`, `agy` (in that
# order, tab numbers 1, 2, 3), each started in Josh's home folder, and attaches
# to it. If the session already exists, attaches to it without creating a second
# session or failing. Tab names are fixed (automatic-rename is off). Window size
# is set to `latest` so the tab fits whichever screen (laptop, tablet, phone)
# Josh last typed on. When an agent exits, its tab drops to a normal shell
# prompt instead of closing.
#
# When `--restart` is given and the session already exists, it prints one line
# saying the session is being restarted, ends the existing session, and creates a
# fresh one with all three tabs before attaching. If the session does not exist,
# `--restart` behaves like a normal first run.
# Connected terminals wait in a temporary session while the old agent processes
# are ended, then switch back to the fresh tabs to pick up installed hooks/skills.
# A laptop restart reuses an attached laptop terminal and returns the invoking
# terminal to its shell; SSH callers still attach to the restarted session.
#
# Before it creates a new session, it runs scripts/update-all.sh in the foreground
# (output visible in the terminal) so Claude Code, agy and Codex start on their
# latest versions. A failed update prints a warning and the agents start anyway. It
# does not run when the session already exists and the command only attaches.
# Override the command with AGENTS_UPDATE_CMD.
#
# Straight after that, in the same situations, it checks GitHub token expiry (web-jam-tools#1534)
# and warns from 14 days before expiry. A failed check only warns and never stops the agents
# from starting. Override the command with AGENTS_CHECK_TOKEN_EXPIRY_CMD.
#
# Straight after that, in the same situations, it checks WebJamApps GitHub organization
# interaction limits (web-jam-tools#2075) and warns when missing, weaker than
# collaborators_only, or within 14 days of expiry. A failed check only warns and never stops
# the agents from starting. Override the command with AGENTS_CHECK_ORG_LIMITS_CMD.
#
# Straight after that, in the same situations, it warns about snap updates that have been
# waiting for 3 days or more, in the terminal and as a desktop notification. A failed check only
# warns and never stops the agents from starting. Override the command with
# AGENTS_CHECK_SNAP_UPDATES_CMD.
#
# Right after that, in the same situations, it runs scripts/update-scripts.sh in the
# foreground so the installed hooks and skills are current too. A failed run prints a
# warning and the agents start anyway; it never changes the exit code. Override the
# command with AGENTS_UPDATE_SCRIPTS_CMD.
#
# Right after that, in the same situations, it fetches dev concurrently for all eight
# WebJamApps clones so tab 1 measures their rules files from origin/dev
# (web-jam-tools#1738, web-jam-tools#1922). Each fetch has a 10-second timeout
# followed by a 1-second grace period before KILL (overridable in tests via
# AGENTS_FETCH_TIMEOUT and AGENTS_FETCH_KILL_AFTER). A failed or timed-out fetch
# prints a warning naming the repository and outcome and never stops startup.
# Override the whole stage with AGENTS_FETCH_REPOS_CMD.
#
# When `agents` is typed over SSH (SSH_CONNECTION is set) and no laptop-screen
# window is showing the session, it also opens a gnome-terminal window on the laptop
# screen attached to the session, both when it creates the session and when it only
# attaches (web-jam-tools#1128). A tmux client counts as a laptop-screen window when
# its process environment has no SSH_CONNECTION. The display comes from
# `systemctl --user show-environment`. The window is a convenience: if nobody is
# logged in to the desktop or anything fails, it is skipped silently and never
# changes the exit code. Override the window step with AGENTS_LAPTOP_WINDOW_CMD
# (run via `bash -c` instead of gnome-terminal; tests use it so no real window opens).
# Nothing here starts the agents on login or boot; the session starts only when
# `agents` is typed.
#
# Whenever it creates, restarts or attaches to the session, it also starts the
# Tailscale-only mobile web server (`deno task agents:web`, web-jam-tools#2070) in
# the background unless one is running. A server is running when it holds the lock
# on ~/.config/agent-alerts/web-server.lock (checked with flock; the file is never
# removed) and has recorded its live PID in web-server.pid; a leftover record, or one
# naming some unrelated process, does not count. The server is told the tmux socket this command uses (-L / -S), so it acts
# on the same session; a server already running for another socket is left alone
# with a warning. It is detached from this terminal and logs to web-server.log
# beside its PID file. If it exits straight away (Tailscale down, an unreadable token), the
# command prints a warning with the server's reason and carries on; it waits at most
# two seconds and never changes the exit code. Override the command with
# AGENTS_WEB_CMD and the folder with AGENTS_WEB_DIR.
#
# Design reference:
#   ~/Dropbox/web-jam-llms/Operations/agent-remote-access-design-2026-09-26.md
#   ("The `agents` command").
#
# Usage:
#   agents [-L socket-name] [-S socket-path] [--no-attach] [--restart]
set -euo pipefail

SESSION="agents"
TMUX_ARGS=()
DO_ATTACH=1
DO_RESTART=0
inside_target_session=0
restart_hold=""

while [ $# -gt 0 ]; do
  case "$1" in
    -L|-S)
      [ $# -ge 2 ] || { echo "error: $1 requires an argument" >&2; exit 1; }
      TMUX_ARGS+=("$1" "$2")
      shift 2
      ;;
    --no-attach)
      DO_ATTACH=0
      shift
      ;;
    --restart)
      DO_RESTART=1
      shift
      ;;
    -h|--help)
      echo "Usage: $(basename "$0") [-L socket] [-S socket-path] [--no-attach] [--restart]"
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [ ${#TMUX_ARGS[@]} -eq 0 ] && [ -n "${TMUX_SOCKET:-}" ]; then
  TMUX_ARGS=(-L "$TMUX_SOCKET")
fi

USER_SHELL="${SHELL:-/bin/bash}"
# Resolve the ~/.local/bin/agents symlink so REPO_DIR is the repository, not ~/.local.
REPO_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
CLAUDE_SETTINGS="$REPO_DIR/scripts/claude-settings.json"
CLAUDE_CMD="${AGENTS_CLAUDE_CMD:-claude --settings $CLAUDE_SETTINGS}"
# $HOME expands here (the single quotes sit inside a double-quoted default); Codex runs
# the notify argv without a shell, so it needs the real path.
# shellcheck disable=SC2016 # false positive, see above
CODEX_SETUP="$REPO_DIR/scripts/agents-codex.bash"
printf -v CODEX_SETUP_QUOTED '%q' "$CODEX_SETUP"
printf -v CODEX_NOTIFY_QUOTED '%q' "notify=[\"$HOME/.claude/hooks/agent-alert.sh\", \"codex\", \"finished\"]"
CODEX_CMD="${AGENTS_CODEX_CMD:-bash $CODEX_SETUP_QUOTED launch -c $CODEX_NOTIFY_QUOTED}"
AFTER_SHELL="$USER_SHELL"
if [ "${USER_SHELL##*/}" = bash ]; then
  AFTER_SHELL="bash $CODEX_SETUP_QUOTED after"
fi
AGY_CMD="${AGENTS_AGY_CMD:-agy}"
UPDATE_CMD="${AGENTS_UPDATE_CMD:-$REPO_DIR/scripts/update-all.sh}"
CHECK_TOKEN_EXPIRY_CMD="${AGENTS_CHECK_TOKEN_EXPIRY_CMD:-deno task --config "$REPO_DIR/deno.json" check-token-expiry}"
CHECK_ORG_LIMITS_CMD="${AGENTS_CHECK_ORG_LIMITS_CMD:-deno task --config "$REPO_DIR/deno.json" check-org-interaction-limits}"
CHECK_SNAP_UPDATES_CMD="${AGENTS_CHECK_SNAP_UPDATES_CMD:-deno task --config "$REPO_DIR/deno.json" check-snap-updates}"
UPDATE_SCRIPTS_CMD="${AGENTS_UPDATE_SCRIPTS_CMD:-$REPO_DIR/scripts/update-scripts.sh}"
FETCH_REPOS_CMD="${AGENTS_FETCH_REPOS_CMD:-}"
HEALTH_REPORT_CMD="${AGENTS_HEALTH_REPORT_CMD:-deno task --config "$REPO_DIR/deno.json" health-report}"
AGY_CONFIG_CMD="${AGENTS_AGY_CONFIG_CMD:-agy -p /config}"
WEB_CMD="${AGENTS_WEB_CMD:-deno task --config "$REPO_DIR/deno.json" agents:web}"
WEB_DIR="${AGENTS_WEB_DIR:-$HOME/.config/agent-alerts}"
# Tenths of a second to watch a new web server for an early exit.
WEB_START_WAIT="${AGENTS_WEB_START_WAIT:-20}"
# agy skips the laptop's login keyring whenever any SSH_* variable is set, so a
# session started over SSH (tablet or phone) made agy ask to log in again
# (measured 2026-09-28, agy 1.2.12). Every tab starts without them, so the session
# behaves the same wherever `agents` was typed.
TAB_ENV="unset SSH_CLIENT SSH_CONNECTION SSH_TTY;"

# True (exit 0) when a tmux client attached to the session was not started over SSH,
# i.e. a window on the laptop screen is already showing it.
laptop_client_present() {
  local pid client_env
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    client_env=$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null) || continue
    case $'\n'"$client_env" in
      *$'\n'SSH_CONNECTION=*) ;;
      *) return 0 ;;
    esac
  done < <(tmux "${TMUX_ARGS[@]}" list-clients -t "$SESSION" -F '#{client_pid}' 2>/dev/null || true)
  return 1
}

# Open the session in a terminal window on the laptop screen. Best effort: every
# failure is swallowed and it never blocks, prints, or returns non-zero.
open_laptop_window() {
  if [ -n "${AGENTS_LAPTOP_WINDOW_CMD:-}" ]; then
    # The window must not look like an SSH client to laptop_client_present.
    (unset SSH_CONNECTION SSH_CLIENT SSH_TTY; timeout 10 bash -c "$AGENTS_LAPTOP_WINDOW_CMD") >/dev/null 2>&1 || true
    return 0
  fi
  local env_out display xauth
  env_out=$(timeout 5 systemctl --user show-environment 2>/dev/null) || return 0
  display=$(printf '%s\n' "$env_out" | sed -n 's/^DISPLAY=//p' | head -n 1) || return 0
  [ -n "$display" ] || return 0
  xauth=$(printf '%s\n' "$env_out" | sed -n 's/^XAUTHORITY=//p' | head -n 1) || xauth=""
  (
    # gnome-terminal passes its environment to the new window; without this the
    # laptop window's tmux client would look like an SSH client.
    unset SSH_CONNECTION SSH_CLIENT SSH_TTY
    export DISPLAY="$display"
    if [ -n "$xauth" ]; then export XAUTHORITY="$xauth"; fi
    if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -n "${XDG_RUNTIME_DIR:-}" ]; then
      export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
    fi
    timeout 10 gnome-terminal -- tmux "${TMUX_ARGS[@]}" attach-session -t "$SESSION" >/dev/null 2>&1 || true
  ) >/dev/null 2>&1 &
  disown 2>/dev/null || true
  return 0
}

# Over SSH with no laptop-screen window showing the session, open one.
maybe_open_laptop_window() {
  [ -n "${SSH_CONNECTION:-}" ] || return 0
  laptop_client_present && return 0
  open_laptop_window || true
  return 0
}

# True (exit 0) while a mobile web server holds the lock on web-server.lock, from the
# moment it claims it, before it is listening.
web_server_claimed() {
  local file="$WEB_DIR/web-server.lock" status=0
  [ -f "$file" ] || return 1
  flock -n -E 75 "$file" true 2>/dev/null || status=$?
  [ "$status" -eq 75 ]
}

# Prints the tmux socket of the running mobile web server and returns 0, or returns 1
# when none runs. Running: it holds the lock and has recorded a live PID, which it does
# once it is listening.
web_server_running() {
  local pid="" socket=""
  web_server_claimed || return 1
  { read -r pid && read -r socket; } <"$WEB_DIR/web-server.pid" 2>/dev/null || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null || return 1
  printf '%s\n' "${socket:-default}"
}

# The tmux socket this run uses, split for the web server. As in tmux, the last -L or
# -S wins and -S overrides -L.
web_socket() {
  WEB_SOCKET_NAME=""
  WEB_SOCKET_PATH=""
  local i
  for ((i = 0; i + 1 < ${#TMUX_ARGS[@]}; i += 2)); do
    case "${TMUX_ARGS[i]}" in
      -L) WEB_SOCKET_NAME="${TMUX_ARGS[i + 1]}" ;;
      -S) WEB_SOCKET_PATH="${TMUX_ARGS[i + 1]}" ;;
    esac
  done
  if [ -n "$WEB_SOCKET_PATH" ]; then
    WEB_SOCKET_NAME=""
    WEB_SOCKET_SPEC="-S $WEB_SOCKET_PATH"
  elif [ -n "$WEB_SOCKET_NAME" ]; then
    WEB_SOCKET_SPEC="-L $WEB_SOCKET_NAME"
  else
    WEB_SOCKET_SPEC="default"
  fi
}

# Start the mobile web server in the background unless one is running. Never blocks
# for more than WEB_START_WAIT, never fails: a server that exits at once is reported
# as a warning carrying the last line it logged.
start_web_server() {
  local running
  web_socket
  if running=$(web_server_running); then
    if [ "$running" != "$WEB_SOCKET_SPEC" ]; then
      echo "warning: a mobile web server for tmux socket '$running' is already running; not starting one for '$WEB_SOCKET_SPEC'" >&2
    fi
    return 0
  fi
  if [ ! -d "$WEB_DIR" ] && ! { mkdir -p "$WEB_DIR" && chmod 700 "$WEB_DIR"; } 2>/dev/null; then
    echo "warning: mobile web server not started: cannot create $WEB_DIR; starting the agents anyway" >&2
    return 0
  fi
  local log="$WEB_DIR/web-server.log" log_size pid i status reason
  log_size=$(stat -c %s "$log" 2>/dev/null || echo 0)
  AGENTS_WEB_TMUX_SOCKET_NAME="$WEB_SOCKET_NAME" AGENTS_WEB_TMUX_SOCKET_PATH="$WEB_SOCKET_PATH" \
    setsid bash -c "$WEB_CMD" </dev/null >>"$log" 2>&1 &
  pid=$!
  for ((i = 0; i < WEB_START_WAIT; i++)); do
    web_server_running >/dev/null && return 0
    if ! kill -0 "$pid" 2>/dev/null; then
      status=0
      wait "$pid" || status=$?
      [ "$status" -ne 0 ] || return 0
      # Another start won the claim on the PID file: that server is the one running.
      web_server_claimed && return 0
      reason=$(tail -c +"$((log_size + 1))" "$log" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 1 || true)
      echo "warning: mobile web server did not start (exit $status)${reason:+: $reason}; starting the agents anyway (log: $log)" >&2
      return 0
    fi
    sleep 0.1
  done
  return 0
}

# Return parked clients before removing the temporary session. Also runs on
# failure: if the old agents session survived, its clients are switched back.
# The holding session keeps the server alive without changing exit-empty.
finish_restart() {
  [ -n "$restart_hold" ] || return 0
  local clients client
  if tmux "${TMUX_ARGS[@]}" has-session -t "=$SESSION" 2>/dev/null; then
    clients=$(tmux "${TMUX_ARGS[@]}" list-clients -t "=$restart_hold" -F '#{client_name}') || return 1
    while IFS= read -r client; do
      [ -n "$client" ] || continue
      tmux "${TMUX_ARGS[@]}" switch-client -c "$client" -t "=$SESSION" || return 1
    done <<< "$clients"
  fi
  tmux "${TMUX_ARGS[@]}" kill-session -t "=$restart_hold" || return 1
  restart_hold=""
}

# Preserve a custom tmux command and scope the managed shell to this session.
configure_shell() {
  local current managed default_shell local_command global_command
  managed="bash $CODEX_SETUP_QUOTED login"
  local_command=$(tmux "${TMUX_ARGS[@]}" show-options -qv -t "$SESSION" default-command) || return
  default_shell=$(tmux "${TMUX_ARGS[@]}" show-options -Av -t "$SESSION" default-shell) || return
  if [ "${USER_SHELL##*/}" != bash ] || [ "${default_shell##*/}" != bash ]; then
    if [ "$local_command" = "$managed" ]; then
      tmux "${TMUX_ARGS[@]}" set-option -u -t "$SESSION" default-command
    fi
    echo "warning: non-Bash shell preserved; independent Codex startup could not be confirmed" >&2
    return
  fi
  global_command=$(tmux "${TMUX_ARGS[@]}" show-options -gv default-command) || return
  if [ "$local_command" = "$managed" ] && [ -n "$global_command" ] && [ "$global_command" != "$managed" ]; then
    tmux "${TMUX_ARGS[@]}" set-option -u -t "$SESSION" default-command
    echo "warning: custom tmux default-command preserved; independent Codex startup could not be confirmed" >&2
    return
  fi
  current=$(tmux "${TMUX_ARGS[@]}" show-options -Av -t "$SESSION" default-command) || return
  if [ -n "$current" ] && [ "$current" != "$managed" ]; then
    echo "warning: custom tmux default-command preserved; independent Codex startup could not be confirmed" >&2
    return
  fi
  tmux "${TMUX_ARGS[@]}" set-option -t "$SESSION" default-command "$managed"
}

# Attach to the session (or switch to it from inside tmux), then exit.
attach_and_exit() {
  configure_shell
  finish_restart
  start_web_server || true
  maybe_open_laptop_window || true
  # The invoking client was switched back by finish_restart. Its old pane and
  # tty are gone, so don't try to create a second attachment from this process.
  [ "$inside_target_session" -eq 0 ] || exit 0
  # A restart from a second laptop terminal should leave tmux in the original
  # terminal. Remote callers still need their own attachment to use the session.
  if [ "$DO_RESTART" -eq 1 ] && [ -z "${SSH_CONNECTION:-}" ] && laptop_client_present; then
    exit 0
  fi
  if [ "$DO_ATTACH" = "1" ]; then
    if { [ -t 0 ] && [ "${TERM:-dumb}" != "dumb" ]; } || [ "${AGENTS_FORCE_ATTACH:-0}" = "1" ]; then
      if [ -n "${TMUX:-}" ] && [ ${#TMUX_ARGS[@]} -eq 0 ]; then
        exec tmux switch-client -t "$SESSION"
      else
        exec tmux "${TMUX_ARGS[@]}" attach-session -t "$SESSION"
      fi
    fi
  fi
  exit 0
}

# Ask for the daily health report before anything else (web-jam-tools#1660).
if ! bash -c "$HEALTH_REPORT_CMD"; then
  echo "warning: health-report failed; continuing anyway" >&2
fi

# If session already exists, attach to it unless --restart is requested.
# If --restart is requested, end the existing session and fall through to create a fresh one.
# If has-session errors for any reason other than "no session", fail closed.
has_session_err=""
if has_session_err=$(tmux "${TMUX_ARGS[@]}" has-session -t "$SESSION" 2>&1); then
  if [ "$DO_RESTART" -eq 1 ]; then
    echo "Restarting '$SESSION' tmux session..."
    trap '' HUP
    if [ -n "${TMUX_PANE:-}" ]; then
      pane_session=$(tmux "${TMUX_ARGS[@]}" display-message -t "$TMUX_PANE" -p '#{session_name}' 2>/dev/null || true)
      if [ "$pane_session" = "$SESSION" ]; then
        inside_target_session=1
      fi
    elif [ -n "${TMUX:-}" ]; then
      pane_session=$(tmux "${TMUX_ARGS[@]}" display-message -p '#{session_name}' 2>/dev/null || true)
      if [ "$pane_session" = "$SESSION" ]; then
        inside_target_session=1
      fi
    fi
    restart_hold="agents-restart-$$"
    if ! hold_err=$(tmux "${TMUX_ARGS[@]}" new-session -d -s "$restart_hold" -n restarting -c "$HOME" "printf 'Restarting agents; please wait...\\n'; exec sleep 86400" 2>&1); then
      echo "error: could not prepare tmux restart: $hold_err" >&2
      exit 1
    fi
    trap 'finish_restart || true' EXIT
    if [ "$DO_ATTACH" = "1" ]; then
      clients=$(tmux "${TMUX_ARGS[@]}" list-clients -t "=$SESSION" -F '#{client_name}')
      while IFS= read -r client; do
        [ -n "$client" ] || continue
        tmux "${TMUX_ARGS[@]}" switch-client -c "$client" -t "=$restart_hold"
      done <<< "$clients"
    fi
    if ! kill_err=$(tmux "${TMUX_ARGS[@]}" kill-session -t "$SESSION" 2>&1); then
      echo "error: could not end tmux session '$SESSION': $kill_err" >&2
      exit 1
    fi
    if [ "$inside_target_session" -eq 1 ]; then
      hold_tty=$(tmux "${TMUX_ARGS[@]}" list-panes -t "=$restart_hold" -F '#{pane_tty}' 2>/dev/null | head -n 1 || true)
      if [ -n "$hold_tty" ] && [ -w "$hold_tty" ]; then
        exec </dev/null >"$hold_tty" 2>&1
      else
        exec </dev/null >/dev/null 2>&1
      fi
    fi
  else
    attach_and_exit
  fi
else
  case "$has_session_err" in
    *"can't find session"*|*"cant find session"*|*"session not found"*|*"no server running on"*|*"error connecting to "*"No such file or directory"*|*"failed to connect to server"*)
      ;;
    *)
      echo "error: tmux has-session failed: $has_session_err" >&2
      exit 1
      ;;
  esac
fi

# Update the agents right before creating a new session (not when only attaching).
# A failed update must never stop the agents from starting.
if ! bash -c "$UPDATE_CMD"; then
  echo "warning: update-all failed; starting the agents on the versions already installed" >&2
fi

# Check GitHub token expiry right after update-all (not when only attaching, web-jam-tools#1534).
# A failed check or warning must never stop the agents from starting.
if ! bash -c "$CHECK_TOKEN_EXPIRY_CMD"; then
  echo "warning: GitHub token expiry check failed; starting the agents anyway" >&2
fi

# Check WebJamApps GitHub org interaction limits right after token expiry (not when only attaching, web-jam-tools#2075).
# A failed check or warning must never stop the agents from starting.
if ! bash -c "$CHECK_ORG_LIMITS_CMD"; then
  echo "warning: GitHub org interaction-limits check failed; starting the agents anyway" >&2
fi

# Warn about snap updates that have stopped arriving (same situations; never blocks startup).
if ! bash -c "$CHECK_SNAP_UPDATES_CMD"; then
  echo "warning: snap update check failed; starting the agents anyway" >&2
fi

# Update the installed hooks right after the agents (same situations; never blocks startup).
if ! bash -c "$UPDATE_SCRIPTS_CMD"; then
  echo "warning: update-scripts failed; starting the agents with the hooks already installed" >&2
fi

# Fetch dev concurrently for the eight clones before tab 1 opens (web-jam-tools#1738, web-jam-tools#1922).
# Each fetch gets 10s before TERM with a 1s grace period before KILL; failures and timeouts warn and never block startup.
FETCH_REPORT_LINES=()
emit_fetch_info() {
  echo "$1"
  FETCH_REPORT_LINES+=("$1")
}
emit_fetch_warn() {
  echo "$1" >&2
  FETCH_REPORT_LINES+=("$1")
}

fetch_repos_dev() {
  local base_dir="${AGENTS_WEBJAMAPPS_DIR:-$HOME/WebJamApps}"
  local fetch_timeout="${AGENTS_FETCH_TIMEOUT:-10s}"
  local fetch_kill_after="${AGENTS_FETCH_KILL_AFTER:-1s}"
  local repos=(
    "web-jam-tools"
    "JaMmusic"
    "CollegeLutheran"
    "AppersonAuto"
    "web-jam-back"
    "WebJamSocketCluster"
    "TimShermanMusic"
    "HenricksonForSalem"
  )
  emit_fetch_info "Fetching dev for the session-load report..."
  local pids=()
  for repo in "${repos[@]}"; do
    local repo_dir="$base_dir/$repo"
    timeout --kill-after="$fetch_kill_after" "$fetch_timeout" \
      git -C "$repo_dir" fetch origin dev </dev/null >/dev/null 2>&1 &
    pids+=("$!")
  done
  local i=0
  for repo in "${repos[@]}"; do
    local status=0
    wait "${pids[$i]}" || status=$?
    if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
      emit_fetch_warn "warning: fetch dev timed out for $repo after $fetch_timeout; starting the agents anyway"
    elif [ "$status" -ne 0 ]; then
      emit_fetch_warn "warning: fetch dev failed for $repo (exit $status); starting the agents anyway"
    fi
    i=$((i + 1))
  done
}

if [ -n "$FETCH_REPOS_CMD" ]; then
  if ! bash -c "$FETCH_REPOS_CMD"; then
    emit_fetch_warn "warning: fetch dev failed; starting the agents anyway"
  fi
else
  fetch_repos_dev
fi

# Check agy's Tool Permission setting before creating a new session (web-jam-tools#1212).
# agy asks for approvals only under request-review; any other value or failure warns and continues.
agy_config_out=""
if agy_config_out=$(timeout 5 bash -c "$AGY_CONFIG_CMD" 2>/dev/null); then
  tool_perm_line=$(printf '%s\n' "$agy_config_out" | grep -m 1 "^toolPermission" || true)
  if [ -n "$tool_perm_line" ]; then
    tool_perm_val=$(printf '%s\n' "$tool_perm_line" | awk -F'\t' '{print $2}')
    if [ -z "$tool_perm_val" ]; then
      tool_perm_val=$(printf '%s\n' "$tool_perm_line" | awk '{print $2}')
    fi
    if [ "$tool_perm_val" != "request-review" ]; then
      echo "warning: agy Tool Permission is '$tool_perm_val' (expected 'request-review')" >&2
    fi
  else
    echo "warning: agy Tool Permission could not be read" >&2
  fi
else
  echo "warning: agy Tool Permission could not be read" >&2
fi

# Create session with tab 1: claude in Josh's home folder.
# Drop to a plain shell prompt when the agent exits instead of closing the tab.
# When restarting from inside the session, also replay fetch progress/warnings at the top of tab 1
# so returning clients still see them after the temporary holding session closes.
# Another `agents` run (laptop and tablet connecting at once) can create the
# session between the check above and this line; when it did, attach to that
# session instead of failing with "duplicate session".
TAB1_PREAMBLE=""
if [ "$inside_target_session" -eq 1 ] && [ ${#FETCH_REPORT_LINES[@]} -gt 0 ]; then
  printf -v TAB1_PREAMBLE 'printf "%%s\\n" %s; ' "$(printf '%q ' "${FETCH_REPORT_LINES[@]}")"
fi
if ! new_session_err=$(tmux "${TMUX_ARGS[@]}" new-session -d -s "$SESSION" -n claude -c "$HOME" "$TAB_ENV ${TAB1_PREAMBLE}$CLAUDE_CMD; exec $AFTER_SHELL" 2>&1); then
  if tmux "${TMUX_ARGS[@]}" has-session -t "$SESSION" 2>/dev/null; then
    attach_and_exit
  fi
  echo "error: could not create tmux session '$SESSION': $new_session_err" >&2
  exit 1
fi

# Ensure the first tab is at index 1 even if global tmux base-index is 0.
if tmux "${TMUX_ARGS[@]}" list-windows -t "$SESSION" -F "#{window_index}" | grep -q "^0$"; then
  tmux "${TMUX_ARGS[@]}" move-window -s "$SESSION:0" -t "$SESSION:1"
fi

# Apply session-scoped settings to the `agents` session only.
tmux "${TMUX_ARGS[@]}" set -t "$SESSION" base-index 1
tmux "${TMUX_ARGS[@]}" set -t "$SESSION" window-size latest
tmux "${TMUX_ARGS[@]}" set-hook -t "$SESSION" after-select-window 'set -w -u @waiting'
tmux "${TMUX_ARGS[@]}" set -t "$SESSION" window-status-format '#{?@waiting,#[fg=red]!#I:#W#[default],#I:#W#F}'
tmux "${TMUX_ARGS[@]}" set -t "$SESSION" window-status-current-format '#{?@waiting,#[fg=red]!#I:#W#[default],#I:#W#F}'
tmux "${TMUX_ARGS[@]}" set-window-option -t "$SESSION" automatic-rename off
tmux "${TMUX_ARGS[@]}" set-window-option -t "$SESSION:1" automatic-rename off

# Create tab 2: codex in Josh's home folder.
tmux "${TMUX_ARGS[@]}" new-window -t "$SESSION:2" -n codex -c "$HOME" "$TAB_ENV $CODEX_CMD; exec $AFTER_SHELL"
tmux "${TMUX_ARGS[@]}" set-window-option -t "$SESSION:2" automatic-rename off

# Create tab 3: agy in Josh's home folder.
tmux "${TMUX_ARGS[@]}" new-window -t "$SESSION:3" -n agy -c "$HOME" "$TAB_ENV $AGY_CMD; exec $AFTER_SHELL"
tmux "${TMUX_ARGS[@]}" set-window-option -t "$SESSION:3" automatic-rename off

# Start on tab 1 (claude).
tmux "${TMUX_ARGS[@]}" select-window -t "$SESSION:1"

attach_and_exit
