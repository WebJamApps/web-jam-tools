#!/usr/bin/env bash
# Shared launcher and interactive-shell setup for the agents tmux session.

_agents_codex_help_hash() (
  unset LINES
  export COLUMNS=80 LC_ALL=C TERM=dumb
  command codex "$@" --help </dev/null 2>/dev/null | sha256sum
)

_agents_codex_supported() {
  local version root resume fork agents
  version=$(command codex --version 2>/dev/null) || return 1
  [[ $version == 'codex-cli 0.180.0' ]] || return 1
  # Help wrapping changes with the terminal width. Normalize the probe, not the client.
  root=$(_agents_codex_help_hash) || return 1
  resume=$(_agents_codex_help_hash resume) || return 1
  fork=$(_agents_codex_help_hash fork) || return 1
  agents=$(_agents_codex_help_hash agents) || return 1
  [[ $root == '4c1b51325a409918b58f887a88b3063c580eb43b3e3a646a8fcbf4b447d87b05  -' &&
     $resume == 'f0b2899cfb5be2b2ffc0cb548efc10910a4d3f3ecf5346cfd1a4c9c3bb056985  -' &&
     $fork == 'd926190e1b6aaacd36ec0df544eb46040db6b4dddf994363055833be42214571  -' &&
     $agents == '75fb5cd0608148d965249ada91e3130e77dea9c86264faf32f260d0aecbf99d2  -' ]]
}

_agents_codex_run() {
  local arg mode=first no_daemon=0 expect=0 uncertain=0 passthrough=0 explicit=0
  if ! _agents_codex_supported; then
    printf '%s\n' 'agents: warning: Codex syntax is unsupported; independent startup could not be confirmed' >&2
    command codex "$@"
    return $?
  fi
  for arg in "$@"; do
    if (( expect )); then expect=0; continue; fi
    case "$arg" in
      --) break ;;
      --remote|--cloud|--help|-h|--version|-V|--remote=*|--cloud=*) explicit=1 ;;
      --no-daemon) no_daemon=1 ;;
      -c|-m|-p|-s|-C|-a|--config|--enable|--disable|--remote-auth-token-env|--env|--model|--local-provider|--profile|--sandbox|--cd|--add-dir|--ask-for-approval) expect=1 ;;
      --config=*|--enable=*|--disable=*|--remote-auth-token-env=*|--env=*|--model=*|--local-provider=*|--profile=*|--sandbox=*|--cd=*|--add-dir=*|--ask-for-approval=*) ;;
      --strict-config|--oss|--approve-for-me|--dangerously-bypass-approvals-and-sandbox|--dangerously-bypass-hook-trust|--worktree|--search|--no-alt-screen|--last|--all|--include-non-interactive) ;;
      -*) uncertain=1 ;;
      *)
        if [[ $mode == first ]]; then
          case "$arg" in
            resume|fork|agents) mode=interactive ;;
            exec|e|review|login|logout|mcp|plugin|app-server|remote-control|completion|update|doctor|sandbox|debug|queue|archive|delete|migrate-rollouts|migrate-nfs-db|unarchive|exec-server|features|help) passthrough=1; mode="command" ;;
            *) mode=prompt ;;
          esac
        fi ;;
    esac
  done
  (( expect )) && uncertain=1
  if (( explicit )); then
    command codex "$@"
  elif (( uncertain )); then
    printf '%s\n' 'agents: warning: uncertain Codex syntax; independent startup could not be confirmed' >&2
    command codex "$@"
  elif (( passthrough || no_daemon )); then
    command codex "$@"
  else
    command codex --no-daemon "$@"
    local status=$?
    if (( status != 0 )); then
      printf '%s\n' 'agents: Codex exited unsuccessfully with --no-daemon; independent startup could not be confirmed' >&2
    fi
    return "$status"
  fi
}

_agents_codex_install() {
  if declare -F codex >/dev/null || alias codex >/dev/null 2>&1; then
    printf '%s\n' 'agents: warning: existing codex definition preserved; independent startup could not be confirmed' >&2
    return
  fi
  function codex { _agents_codex_run "$@"; }
}

case ${1-} in
  launch) shift; _agents_codex_run "$@" ;;
  login)
    if [[ -n ${PROMPT_COMMAND-} ]]; then
      printf '%s\n' 'agents: warning: existing prompt hook preserved; independent startup could not be confirmed' >&2
      exec bash --login -i
    fi
    printf '%s\n' 'agents: if the login profile replaces the startup hook, independent Codex startup cannot be confirmed' >&2
    printf -v PROMPT_COMMAND 'source %q prompt' "${BASH_SOURCE[0]}"
    export PROMPT_COMMAND
    exec bash --login -i
    ;;
  after) exec bash --rcfile "${BASH_SOURCE[0]}" -i ;;
  prompt)
    printf -v _agents_prompt_setup 'source %q prompt' "${BASH_SOURCE[0]}"
    if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == 'declare -a'* ]]; then
      if [[ ${PROMPT_COMMAND[0]-} == "$_agents_prompt_setup" ]]; then
        unset 'PROMPT_COMMAND[0]'
      else
        printf '%s\n' 'agents: warning: prompt hook changed; independent startup could not be confirmed' >&2
        return
      fi
    elif [[ ${PROMPT_COMMAND-} == "$_agents_prompt_setup" ]]; then
      unset PROMPT_COMMAND
    elif [[ ${PROMPT_COMMAND-} == "$_agents_prompt_setup;"* ]]; then
      PROMPT_COMMAND=${PROMPT_COMMAND#"$_agents_prompt_setup;"}
    else
      printf '%s\n' 'agents: warning: prompt hook changed; independent startup could not be confirmed' >&2
      return
    fi
    export -n PROMPT_COMMAND 2>/dev/null || true
    unset _agents_prompt_setup
    _agents_codex_install
    ;;
  install) _agents_codex_install ;;
  *)
    # Bash invokes this file as the non-login rcfile after an agent exits.
    # shellcheck source=/dev/null
    [[ -r $HOME/.bashrc ]] && source "$HOME/.bashrc"
    _agents_codex_install
    ;;
esac
