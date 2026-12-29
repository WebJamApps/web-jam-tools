#!/usr/bin/env bash
# scripts/agent-alert.sh — mark the waiting agent's tab and send an ntfy alert (web-jam-tools#1176, web-jam-tools#1211).
#
# When an agent (Claude Code, Codex, agy) is waiting for user approval/input,
# or has finished its turn and is idle, this command:
# 1. Marks the waiting agent's tab in the `agents` tmux session (shows in red
#    with `!` in the status bar; clears when the tab is switched to).
# 2. At the "prompt" moment (an approval or question prompt is on screen),
#    sends an ntfy phone alert with the body:
#    "<Agent> is waiting for you".
#    At the "finished" moment (the agent finished its turn and is idle),
#    no notification is sent (tab mark only).
#
# Silent cases (no mark, no notification, exits 0):
# - $TMUX_PANE is not set (not running inside tmux)
# - tmux session of $TMUX_PANE is not named "agents"
# - tab (window) name of $TMUX_PANE does not match the agent argument
# - Codex first input begins with "Generate a concise, single-line task title"
#
# Missing, empty, or unknown moment argument:
# Defaults to "finished" (marks tab, sends no notification) and prints a warning
# to stderr naming the bad value.
#
# Never fails: always exits 0 even if curl fails or times out.
#
# Exception for a caller that must know the result, such as Director: with AGENT_ALERT_ID set, it exits 0
# only when ntfy accepted the notification, 3 when it was skipped, and 1 when it failed. The ID is sent as
# ntfy's sequence ID, so a repeat with the same ID replaces the notification instead of adding one.
#
# Design reference:
#   ~/Dropbox/web-jam-llms/Operations/agent-remote-access-design-2026-09-26.md
#   ("The waiting alert", "When the alert stays silent", "What it refuses to do").
#
# Usage:
#   agent-alert.sh <claude|codex|agy> <prompt|finished> [codex-notify-json]
set -euo pipefail

# Refuse to fail or block an agent under any circumstances.
ALERT_ID="${AGENT_ALERT_ID:-}"
trap 'if [ -n "$ALERT_ID" ]; then exit 1; fi; exit 0' ERR
skip() {
  if [ -n "$ALERT_ID" ]; then exit 3; fi
  exit 0
}

AGENT="${1:-}"
if [ -z "$AGENT" ]; then
  skip
fi

# Silent case 1: $TMUX_PANE is not set.
if [ -z "${TMUX_PANE:-}" ]; then
  skip
fi

TMUX_CMD=(tmux)
if [ -n "${TMUX_SOCKET:-}" ]; then
  TMUX_CMD=(tmux -L "$TMUX_SOCKET")
fi

# Silent case 2: tmux session is not named "agents".
SESSION_NAME=$("${TMUX_CMD[@]}" display-message -p -t "$TMUX_PANE" "#{session_name}" 2>/dev/null || true)
if [ "$SESSION_NAME" != "agents" ]; then
  skip
fi

# Silent case 3: tab name does not match the agent argument.
WINDOW_NAME=$("${TMUX_CMD[@]}" display-message -p -t "$TMUX_PANE" "#{window_name}" 2>/dev/null || true)
if [ "$WINDOW_NAME" != "$AGENT" ]; then
  skip
fi

# Silent case 4: Codex title-writing step at the start of conversation.
# Codex's `notify` passes its agent-turn-complete JSON as the final argument
# (stdin is null), so match the start of the first "input-messages" entry.
if [ "$AGENT" = "codex" ]; then
  TITLE_STEP='"input-messages"[[:space:]]*:[[:space:]]*\[[[:space:]]*"Generate a concise, single-line task title'
  if [[ "${3:-}" =~ $TITLE_STEP ]]; then
    skip
  fi
fi

MOMENT="${2:-}"
if [ "$MOMENT" != "prompt" ] && [ "$MOMENT" != "finished" ]; then
  echo "warning: agent-alert.sh: missing or unknown moment '$MOMENT' (expected 'prompt' or 'finished') — defaulting to finished" >&2
  MOMENT="finished"
fi

# The managed Codex handler checks ownership independently before each effect.
if [ "${4:-}" != "send-only" ]; then
  "${TMUX_CMD[@]}" set -w -t "$TMUX_PANE" @waiting 1 2>/dev/null || true
fi
if [ "${4:-}" = "mark-only" ]; then skip; fi

# For a finished turn, the alert only marks the tab.
if [ "$MOMENT" = "finished" ]; then
  skip
fi

# 2. Format notification message.
case "$AGENT" in
  claude) DISPLAY_NAME="Claude" ;;
  codex) DISPLAY_NAME="Codex" ;;
  agy) DISPLAY_NAME="agy" ;;
  *) DISPLAY_NAME="$AGENT" ;;
esac
MESSAGE="${DISPLAY_NAME} is waiting for you"
if [ "${3:-}" = "possible-answer" ]; then
  MESSAGE="Check ${DISPLAY_NAME} now. An agent may have entered an answer."
fi

# Resolve ntfy topic.
TOPIC="${NTFY_TOPIC:-}"
TOPIC_FILE="${AGENT_ALERTS_TOPIC_FILE:-$HOME/.config/agent-alerts/ntfy-topic}"
if [ -z "$TOPIC" ] && [ -f "$TOPIC_FILE" ]; then
  TOPIC=$(tr -d ' \r\n' < "$TOPIC_FILE" 2>/dev/null || true)
fi
if [ -z "$TOPIC" ]; then
  umask 077 # the topic file is private: anyone who reads it can subscribe or post
  mkdir -p "$(dirname "$TOPIC_FILE")" 2>/dev/null || true
  TOPIC="agent-alerts-$(od -vN 16 -An -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' || date +%s%N)"
  echo "$TOPIC" > "$TOPIC_FILE" 2>/dev/null || true
fi

# Send notification with high priority (Firebase push to wake Android from Doze mode)
# and short timeout, never failing on error or timeout.
NTFY_SERVER="${NTFY_SERVER:-https://ntfy.sh}"
if [ -n "$ALERT_ID" ]; then
  # curl counts a redirect as a success, so the response must also be a 2xx. "-q" has to come first: it
  # ignores the user's .curlrc, which could follow redirects and report the wrong server's answer.
  STATUS=$(curl -q -s --fail --max-time 3 -o /dev/null -w '%{http_code}' -H "Priority: high" \
    -H "X-Sequence-ID: ${ALERT_ID:0:64}" -d "$MESSAGE" "$NTFY_SERVER/$TOPIC" 2>/dev/null) || exit 1
  if [[ "$STATUS" != 2[0-9][0-9] ]]; then exit 1; fi
  exit 0
fi
curl -s --max-time 3 -H "Priority: high" -d "$MESSAGE" "$NTFY_SERVER/$TOPIC" >/dev/null 2>&1 || true

exit 0
