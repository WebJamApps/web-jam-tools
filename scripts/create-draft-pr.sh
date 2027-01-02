#!/usr/bin/env bash
# create-draft-pr.sh — web-jam-tools#49
#
# The single source of truth for opening pull requests across the WebJamApps
# workspace. Bash + `gh`, with Deno for recorded model lookup, so it is model- and
# tool-agnostic: Claude Code, agy, and Codex finish a coding task by calling this script instead
# of `gh pr create` directly.
#
# Hard invariants — NO flag can override them:
#   * the PR is ALWAYS a draft;
#   * the PR is ALWAYS based on a branch (defaulting to `dev` when --base is omitted);
#   * the body ALWAYS ends with an attribution footer naming the tool + model.
# When an issue is resolved (from the branch name or --issue), the PR CLOSES it on
# merge (`Closes #N`), or for an Epic child closes the child with Part of for the Epic
# (`Closes #N` + `Part of #<Epic>`); pass --local-step for an issue needing a local step
# after merge (`Part of #N (local step after merge)`); pass --part-of for a partial PR
# or standing run-log/epic issue that must stay open (`Part of #N`). An issue is OPTIONAL:
# with none, the PR simply has no issue reference — do NOT create an issue just to satisfy
# this script (Josh, 2026-07-03: issue-per-PR is bureaucracy for small standalone fixes).
# Josh alone reviews and flips draft -> ready on GitHub.
#
# Usage:
#   create-draft-pr.sh --author "<tool> — <model>" [--base BRANCH] [--issue N] [--title TEXT] [--local-step] [--part-of] [--no-close] [--dry-run] \
#       [--update] \
#       [--no-close-reason TEXT | --no-close-reason-file PATH] \
#       [--summary TEXT | --summary-file PATH] \
#       [--test-plan TEXT | --test-plan-file PATH] \
#       [--test-evidence TEXT | --test-evidence-file PATH] [--screenshots TEXT]
#
#   --director-handoff  A standalone Claude Code or Codex author releases the new draft to Director.
#                   Requires a guarded push first, in its own command. Cannot be combined with
#                   --update; `director release-draft <repo> <pr>` releases an open draft.
#   --author        Required on Claude Code. e.g. "Claude Code — Opus", "agy — Gemini Helium",
#                   "Claude Code — Sonnet 5.6". Lands in the footer so Josh can track per-model
#                   quality. MUST name a model on the ROSTER list maintained near
#                   the top of this script (web-jam-tools#190) — models routinely
#                   confabulate their own checkpoint name (JaMmusic#1212: a Gemini
#                   Flash run self-reported "Gemini 1.5 Pro"), so the script
#                   checks the value itself rather than trusting it. Matched as a
#                   SUBSTRING (caller format is "<tool> — <model>"), not an exact
#                   match. On agy, the verified calling conversation supplies the
#                   author; typed names and FORCED_PR_AUTHOR never override it.
#                   In Codex, the running session supplies the signature even if
#                   --author is absent or wrong. Lookup failures and simultaneous
#                   CODEX_THREAD_ID / FORCED_PR_AUTHOR refuse before any write.
#   --base          Optional PR base branch. Defaults to "dev" if omitted. Must not be empty.
#                   Use for stacked PRs where the head branch is based on another PR's
#                   branch instead of dev.
#   --no-close      Opt-in flag: DON'T close the issue on merge (emits `Refs #N — <reason>`).
#                   Use when an issue has post-merge acceptance criteria that can only be
#                   verified after merge.
#   --no-close-reason TEXT / --no-close-reason-file PATH  Stated reason why the PR does not
#                   close the issue on merge. If omitted with --no-close, defaults to
#                   pointing at post-merge acceptance criteria verification.
#   --local-step    Opt-in flag: issue needs a local step after merge
#                   (emits `Part of #N (local step after merge)`).
#                   Use when an issue has post-merge local setup/installer
#                   steps that Josh runs on the machine before closing the issue by hand.
#   --part-of       Opt-in flag: DON'T close the issue on merge (emits `Part of #N`).
#                   Use only for a partial PR or a standing run-log/epic issue.
#   --closes        Deprecated no-op (closing is now the default); still accepted.
#   --title TEXT    Optional PR title. Sets the title verbatim and overrides every other
#                   source (issue title or commit subject).
#   --issue N       Issue number. Normally parsed from the branch name
#                   (<lane>/<issue#>-<slug>); use this only as a fallback.
#                   OPTIONAL: no issue anywhere ⇒ PR opens without a Closes line
#                   (title then comes from the last commit subject).
#   --summary       REQUIRED (or --summary-file). Fills "## Summary" (what changed and why).
#   --test-plan     REQUIRED (or --test-plan-file). Fills "## How to test locally". Exact
#                   commands + expected result AND steps exercising the change itself:
#                   UI -> start command, route, clicks, expected visible result;
#                   API -> curl/Postman request(s) + expected response. "npm test
#                   green" alone is not enough (#135) — MACHINE-ENFORCED
#                   (web-jam-tools#152): a plan whose only content is test-suite
#                   invocations (npm test/typecheck/lint, deno task test, vitest,
#                   eslint, ...) is refused; it must have exercise-the-change
#                   content left over after stripping those.
#   --test-evidence OPTIONAL (or --test-evidence-file). Fills "## Test evidence" (real
#                   lint + test output, ran green).
#                   AUTO-FENCED (web-jam-tools#150): if the value contains no ```
#                   code fence at all, the whole value is wrapped in one before the
#                   body is composed — raw console output otherwise garbles the
#                   markdown (web-jam-back#935: coverage ==== separator lines
#                   rendered as giant setext H1s). Values that already contain a
#                   fence pass through unchanged; fencing properly yourself is
#                   still the polite thing to do.
#   --summary-file / --test-plan-file / --test-evidence-file  PATH (web-jam-tools#145).
#                   File-based alternative to the inline flags above — reads that
#                   section's content from PATH instead. A multi-line shell argument
#                   gets FLATTENED to one line during agy's headless `-p` turn (the
#                   serialization happens upstream, outside this script's control);
#                   a file written with a real file-write tool preserves newlines, so
#                   headless dispatch should always use the *-file form for anything
#                   multi-line. Refuses (exit 1) if PATH is missing or empty, or if
#                   both the inline flag and its *-file counterpart are given for the
#                   same section (ambiguous). File content is otherwise treated
#                   IDENTICALLY to an inline value: same required-content, placeholder,
#                   raw-HTML-tag, and (for test-evidence) auto-fence checks below.
#                   REQUIRED for rich content (web-jam-tools#272): an inline
#                   --summary/--test-plan/--test-evidence whose value is
#                   multi-line or contains a backtick or a `|` is REFUSED, with
#                   a pointer to its *-file counterpart. An inline value travels
#                   on the command line, where the PreToolUse Bash guards read
#                   it; their prose-flag exemption is skipped whenever the value
#                   holds a shell metacharacter, and real markdown always does.
#                   So a PR body that legitimately NAMES a credential file or
#                   quotes a blocked command was being refused by the guard
#                   rather than by this script. A *-file flag puts only a PATH
#                   on the command line, keeping the content out of scope.
#                   Short, plain inline values are still accepted.
#   --screenshots   Fills "## Screenshots"; omit the flag to omit the section.
#   --dry-run       Run every guard and compose the full PR body, print it, and
#                   exit 0 WITHOUT pushing or opening/editing a PR. For testing
#                   this script's composition/guards safely (web-jam-tools#150).
#                   Also prints the model label for a new PR; adds no labels.
#   --update        Update the CURRENT BRANCH's existing open PR instead of
#                   opening a new one (web-jam-tools#236). Runs through the exact
#                   same guard pipeline as create mode — author roster, the #77
#                   empty/placeholder check, the unbulleted-summary check, the
#                   #152 suite-invocations-only test-plan check, and the raw-HTML-tag
#                   check all fire on the REAL final content, not just at initial
#                   creation. Looks the PR up via `gh pr view` for the current
#                   branch (push happens first, same as create mode) and refuses
#                   if none is found — open one first (omit --update). Only the
#                   body is replaced; the title and labels are left as-is. Exists for a
#                   "checkpoint" PR opened early (e.g. by the delegate skill's
#                   dispatch-checkpoint mechanism) whose body starts as a
#                   plan/status scaffold and needs the REAL Summary/Test
#                   plan/Test evidence swapped in — with the same guards — once
#                   the work is actually done, without opening a second PR.
#
# FORCED_PR_AUTHOR (environment variable, not a flag): a launcher hint only.
# agy signing requires the calling conversation's trusted model context and
# matching hook record; neither this hint nor --author can replace that evidence.
# A Codex session with FORCED_PR_AUTHOR set refuses because the two surfaces
# disagree about the source of the signature (web-jam-tools#1252).
#
# --check-author "<name>"
#                   READ-ONLY roster probe: exits 0 if <name> would clear the
#                   roster check, non-zero (with the usual refusal message) if
#                   not. Touches no git state and opens nothing. Lets a caller
#                   (handle-agy-tasks.sh) verify an author up front instead of
#                   maintaining its own copy of the roster (web-jam-tools#912).
#
# --summary and --test-plan are REQUIRED (web-jam-tools#77), each either inline or via
# its *-file counterpart: the script refuses to open a PR whose description is empty or
# left as a placeholder. This is the single choke point — no caller (/work-issue, ad-hoc, or
# future) can open a PR with an empty description. Put the summary IN THE PR via these
# flags, not only in the chat/REPL. --test-evidence and --screenshots stay optional.
#
# Refuses (exit 1) when: --author missing or names a model not on the ROSTER
# (web-jam-tools#190); any of --summary/--test-plan (inline or *-file) missing
# or left as a placeholder; --summary has zero markdown bullet lines
# (web-jam-tools#190); --test-plan (inline or *-file) is only test-suite
# invocations with nothing exercising the change (web-jam-tools#152); a *-file
# flag points at a missing or empty file; both a section's inline flag and its
# *-file flag are given; body text contains raw HTML-like tags outside backticks
# (GitHub strips them silently — backtick them); current branch is dev/main;
# working tree dirty; the repo has no `dev` branch; a resolved issue is
# missing/closed; an issue is labeled 'Josh' without --part-of/--no-close
# (web-jam-tools#848); --part-of, --local-step, or --no-close is passed for an
# issue blocking a standalone open 'Josh' issue or its blocking lookup fails
# (web-jam-tools#1460); --part-of is passed without a resolvable issue; or
# --update is passed but the current branch has no existing open PR to update.

set -euo pipefail

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'
}

# --- author roster (web-jam-tools#190) ---
# The actual, currently-running WebJamApps model roster. Easy to extend: add a
# line. Entries print verbatim in refusal messages; matching against --author
# strips a leading "Claude " (see author_roster_check) because the caller
# format is "<tool> — <model>" (e.g. "Claude Code — Sonnet 5.6" — the tool name
# already says "Claude", so the model half doesn't repeat it).
ROSTER=(
  "Gemini Neon"
  "Gemini Carbon"
  # Sonnet is versioned because the two releases rank differently: 5.5 signs agy work and
  # earlier Claude Code work, 5.6 signs Claude Code work only (web-jam-tools#2475).
  "Claude Sonnet 5.5"
  "Claude Sonnet 5.6"
  "Claude Haiku 5.5"
  # Unversioned on purpose (Josh, 2026-07-26): the roster exists to stop a
  # model confabulating its checkpoint, and Opus ships new checkpoints faster
  # than this list gets updated — pinning a version only produced a stale
  # roster with no honest value to pass. Replaces "Claude Opus 4.8".
  "Claude Opus"
  "Claude Fable 5.2"
  # Codex CLI running GPT-6 Luna — trial lane for Haiku-tier work (Josh, 2026-09-30).
  "GPT-6 Luna"
  "GPT-6.1 Terra"
  # Codex CLI running GPT-6.2 Sol — hardest coding work, on the Opus rung. Replaced
  # GPT-6.1 Sol when Josh moved the team to GPT-6.2 (web-jam-tools#1868).
  "GPT-6.2 Sol"
  # Codex CLI running GPT-6.3 Astra — architect with Neon: design-issue runs and default
  # reviews; takes no audio. Replaced the 6.2 release (web-jam-tools#2119).
  "GPT-6.3 Astra"
)
# Helium and Hydrogen each sign only while the generated model list names them (tier-order design,
# "Replacing the Hydrogen label"). A list that cannot be read drops both.
for label in Helium Hydrogen; do
  if grep -qs "\"$label\"" "$(dirname "${BASH_SOURCE[0]}")/../skills/fix-labels/model-labels.json"; then
    ROSTER+=("Gemini $label")
  fi
done
unset label

MATCHED_AUTHOR_MODEL=""
PR_MODEL_LABEL=""

author_roster_check() {
  local author="$1" entry needle rest
  # Unversioned/substring roster entries ("Gemini Hydrogen", "Gemini Carbon", "Claude Sonnet 5.5")
  # would otherwise substring-match low or medium display names, so an author naming a low, medium
  # or xhigh effort level is refused before the match runs (web-jam-tools#1202, web-jam-tools#1465).
  if printf '%s' "$author" | grep -qiE '\((low|medium|xhigh)\)'; then
    echo "ERROR: --author '$author' does not name a model on the roster (web-jam-tools#190)." >&2
    echo "       Low, medium and xhigh effort levels are refused; models run at high effort only." >&2
    echo "       Valid models:" >&2
    printf '         - %s\n' "${ROSTER[@]}" >&2
    exit 1
  fi
  for entry in "${ROSTER[@]}"; do
    needle="${entry#Claude }"
    if printf '%s' "$author" | grep -qF "$needle"; then
      # A versioned name must end where its version ends: "Sonnet 5.60" is not "Sonnet 5.6".
      rest="${author#*"$needle"}"
      [[ "$needle" =~ [0-9]$ && "$rest" =~ ^[[:alnum:].-] ]] && continue
      # agy has no Sonnet 5.6, so only a Claude Code signature can carry it.
      [[ "$entry" = "Claude Sonnet 5.6" && "$author" != "Claude Code — "* ]] && continue
      MATCHED_AUTHOR_MODEL="$entry"
      # Use the very roster entry that accepted the signing author, never the issue's label.
      case "$entry" in
        "Claude Haiku 5.5") PR_MODEL_LABEL="Haiku" ;;
        "GPT-6 Luna") PR_MODEL_LABEL="Luna" ;;
        "Gemini Helium") PR_MODEL_LABEL="Helium" ;;
        "Gemini Hydrogen") PR_MODEL_LABEL="Hydrogen" ;;
        "GPT-6.1 Terra") PR_MODEL_LABEL="Terra" ;;
        "Claude Fable 5.2") PR_MODEL_LABEL="Fable" ;;
        "Gemini Neon") PR_MODEL_LABEL="Neon" ;;
        "Gemini Carbon") PR_MODEL_LABEL="Carbon" ;;
        "GPT-6.2 Sol") PR_MODEL_LABEL="Sol" ;;
        "GPT-6.3 Astra") PR_MODEL_LABEL="Astra" ;;
        "Claude Sonnet 5.5" | "Claude Sonnet 5.6") PR_MODEL_LABEL="Sonnet" ;;
        "Claude Opus") PR_MODEL_LABEL="Opus" ;;
        *) PR_MODEL_LABEL="" ;;
      esac
      return 0
    fi
  done
  echo "ERROR: --author '$author' does not name a model on the roster (web-jam-tools#190)." >&2
  echo "       Models routinely misidentify their own checkpoint — this is checked," >&2
  echo "       not trusted. Valid models:" >&2
  printf '         - %s\n' "${ROSTER[@]}" >&2
  exit 1
}

AUTHOR=""
BASE="dev"
HAS_BASE=0
ISSUE=""
TITLE=""
SUMMARY=""
TEST_PLAN=""
TEST_EVIDENCE=""
SCREENSHOTS=""
HAS_SCREENSHOTS=0
HAS_SUMMARY=0
HAS_TEST_PLAN=0
HAS_TEST_EVIDENCE=0
SUMMARY_FILE=""
TEST_PLAN_FILE=""
TEST_EVIDENCE_FILE=""
LOCAL_STEP=0
PART_OF=0
NO_CLOSE=0
NO_CLOSE_REASON=""
HAS_NO_CLOSE_REASON=0
NO_CLOSE_REASON_FILE=""
DRY_RUN=0
DIRECTOR_HANDOFF=0
UPDATE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --director-handoff)
      DIRECTOR_HANDOFF=1
      shift 1 ;;
    --local-step)
      LOCAL_STEP=1
      shift 1 ;;
    --part-of)
      PART_OF=1
      shift 1 ;;
    --no-close)
      NO_CLOSE=1
      shift 1 ;;
    --dry-run)
      DRY_RUN=1
      shift 1 ;;
    --update)
      UPDATE=1
      shift 1 ;;
    --check-author)
      # web-jam-tools#912 — read-only roster probe: exits 0 if the given
      # author would clear author_roster_check, non-zero (printing the usual
      # refusal) if not. No git access, no push, no PR. Exists so
      # handle-agy-tasks.sh can verify the author it is about to force is one
      # this script will accept, WITHOUT copying the ROSTER into a second
      # place where the two could drift apart.
      [ $# -ge 2 ] || { echo "ERROR: --check-author requires a value." >&2; exit 1; }
      author_roster_check "$2"
      echo "OK: '$2' names a model on the roster."
      exit 0 ;;
    --list-roster)
      # Read-only source for the running-model lookup; no git access or writes.
      printf '%s\n' "${ROSTER[@]}"
      exit 0 ;;
    --author-label)
      # Reuse the roster's authoritative author-to-label mapping for issue setup.
      [ $# -ge 2 ] || { echo "ERROR: --author-label requires a value." >&2; exit 1; }
      author_roster_check "$2"
      [ -n "$PR_MODEL_LABEL" ] || exit 1
      printf '%s\n' "$PR_MODEL_LABEL"
      exit 0 ;;
    --closes)
      if [ $# -ge 2 ] && [[ "$2" != --* ]]; then
        ISSUE="$2"
        shift 2
      else
        shift 1
      fi
      ;;
    --author|--base|--issue|--title|--summary|--test-plan|--test-evidence|--screenshots|--summary-file|--test-plan-file|--test-evidence-file|--no-close-reason|--no-close-reason-file)
      [ $# -ge 2 ] || { echo "ERROR: $1 requires a value." >&2; exit 1; }
      case "$1" in
        --author)              AUTHOR="$2" ;;
        --base)                BASE="$2"; HAS_BASE=1 ;;
        --issue)               ISSUE="$2" ;;
        --title)               TITLE="$2" ;;
        --summary)             SUMMARY="$2"; HAS_SUMMARY=1 ;;
        --test-plan)           TEST_PLAN="$2"; HAS_TEST_PLAN=1 ;;
        --test-evidence)       TEST_EVIDENCE="$2"; HAS_TEST_EVIDENCE=1 ;;
        --screenshots)         SCREENSHOTS="$2"; HAS_SCREENSHOTS=1 ;;
        --summary-file)        SUMMARY_FILE="$2" ;;
        --test-plan-file)      TEST_PLAN_FILE="$2" ;;
        --test-evidence-file)  TEST_EVIDENCE_FILE="$2" ;;
        --no-close-reason)     NO_CLOSE_REASON="$2"; HAS_NO_CLOSE_REASON=1 ;;
        --no-close-reason-file) NO_CLOSE_REASON_FILE="$2" ;;
      esac
      shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: unknown argument: $1" >&2; usage >&2; exit 1 ;;
  esac
done

# --- Resolve the signing author before roster checks or writes ---
# Codex and agy use their own recorded identity; Claude Code retains its author checks.
# Read-only roster probes exit before this bridge, so resolving a model cannot recurse.
SIGNING_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AUTHOR=$(deno run --allow-env=CODEX_THREAD_ID,CODEX_HOME,HOME,FORCED_PR_AUTHOR,CLAUDE_CODE_SESSION_ID,WJT_SURFACE,AGY_HOOK_RECORD_PATH,AGY_CONVERSATION_ID,AGY_MODEL_NAME,AGY_TRANSCRIPT_PATH --allow-read --allow-run=bash "$SIGNING_SCRIPT_DIR/whoami.ts" --signing-author "$AUTHOR") || exit 1

# --- required: author ---
if [ -z "$AUTHOR" ]; then
  echo "ERROR: --author is required (e.g. --author \"Claude Code — Opus\")." >&2
  exit 1
fi
author_roster_check "$AUTHOR"

# --- validate: base branch not empty and not main ---
if [ -z "$BASE" ]; then
  echo "ERROR: --base cannot be empty (defaults to 'dev' when omitted)." >&2
  exit 1
fi
if [ "$BASE" = "main" ]; then
  echo "ERROR: --base cannot be 'main' (PRs must target dev or a feature branch)." >&2
  exit 1
fi

# --- must be inside a git repo ---
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "ERROR: not inside a git repository." >&2
  exit 1
fi

# --- never open a PR from dev/main ---
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BRANCH" = "dev" ] || [ "$BRANCH" = "main" ]; then
  echo "ERROR: refusing to open a PR from '$BRANCH' — switch to a feature branch." >&2
  exit 1
fi
if [ "$BRANCH" = "$BASE" ]; then
  echo "ERROR: refusing to open a PR from '$BRANCH' to itself." >&2
  exit 1
fi

# Only claimed dependent checkouts need the additional live prerequisite check. The helper derives
# the claim from the actual checkout and refuses an unverified or incorrectly targeted draft.
DEPENDENT_META="false"
CLAIM_DIR="$HOME/.local/state/web-jam-tools/director/standalone-claims"
if [ -e "$CLAIM_DIR" ] || [ -L "$CLAIM_DIR" ]; then
  if ! DEPENDENT_META="$(deno run --quiet --no-prompt --allow-env --allow-read --allow-write=/tmp --allow-sys=uid \
    --allow-run=git,gh,bash,/bin/bash,deno,agy,claude,codex,pgrep,tmux,gdbus,notify-send,lsof,/usr/bin/setsid \
    "$SIGNING_SCRIPT_DIR/dependent-draft-check.ts" "$BASE")"; then
    echo "ERROR: dependent draft evidence or target could not be verified." >&2
    exit 1
  fi
fi

# --- working tree must be clean (everything committed) ---
if [ -n "$(git status --porcelain)" ]; then
  echo "ERROR: working tree is dirty — commit everything first." >&2
  git status --short >&2
  exit 1
fi

# --- the repo must have the base branch ---
if ! git show-ref --verify --quiet refs/heads/"$BASE" \
   && ! git show-ref --verify --quiet refs/remotes/origin/"$BASE"; then
  echo "ERROR: no '$BASE' branch in this repo." >&2
  exit 1
fi

# --- resolve the issue number (branch name first, then --issue) ---
if [ -z "$ISSUE" ] && [[ "$BRANCH" =~ ^[^/]+/([0-9]+)(-|$) ]]; then
  ISSUE="${BASH_REMATCH[1]}"
fi

# --- mutually exclusive flags ---
if [ "$NO_CLOSE" -eq 1 ] && [ "$PART_OF" -eq 1 ]; then
  echo "ERROR: pass --no-close or --part-of, not both." >&2
  exit 1
fi
if [ "$LOCAL_STEP" -eq 1 ] && [ "$PART_OF" -eq 1 ]; then
  echo "ERROR: pass --part-of or --local-step, not both." >&2
  exit 1
fi
if [ "$LOCAL_STEP" -eq 1 ] && [ "$NO_CLOSE" -eq 1 ]; then
  echo "ERROR: pass --no-close or --local-step, not both." >&2
  exit 1
fi
if [ "$NO_CLOSE" -eq 0 ] && { [ "$HAS_NO_CLOSE_REASON" -eq 1 ] || [ -n "$NO_CLOSE_REASON_FILE" ]; }; then
  echo "ERROR: --no-close-reason / --no-close-reason-file requires --no-close." >&2
  exit 1
fi

FORMATTED_ISSUE=""
# An issue is optional (2026-07-03): small standalone fixes don't need one, and an
# issue must never be created just to satisfy this script. With no issue, the PR
# has no Closes line and the title falls back to the last commit subject.
if [ -z "$ISSUE" ]; then
  if [ "$PART_OF" -eq 1 ]; then
    echo "ERROR: --part-of needs an issue — name the branch <lane>/<issue#>-<slug> or pass --issue N." >&2
    exit 1
  fi
  if [ "$LOCAL_STEP" -eq 1 ]; then
    echo "ERROR: --local-step needs an issue — name the branch <lane>/<issue#>-<slug> or pass --issue N." >&2
    exit 1
  fi
  if [ "$NO_CLOSE" -eq 1 ]; then
    echo "ERROR: --no-close needs an issue — name the branch <lane>/<issue#>-<slug> or pass --issue N." >&2
    exit 1
  fi
  echo "No issue resolved — opening the PR without a Closes line."
  if [ -n "$TITLE" ]; then
    PR_TITLE="$TITLE"
  else
    PR_TITLE="$(git log -1 --format=%s)"
  fi
else
  TARGET_OWNER_REPO=""
  ISSUE_NUM=""

  if [[ "$ISSUE" =~ ^https?://github\.com/([^/]+)/([^/]+)/issues/([0-9]+)(/.*)?$ ]]; then
    TARGET_OWNER_REPO="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
    ISSUE_NUM="${BASH_REMATCH[3]}"
  elif [[ "$ISSUE" =~ ^([^/#]+)/([^/#]+)#([0-9]+)$ ]]; then
    TARGET_OWNER_REPO="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
    ISSUE_NUM="${BASH_REMATCH[3]}"
  elif [[ "$ISSUE" =~ ^#?([0-9]+)$ ]]; then
    TARGET_OWNER_REPO=""
    ISSUE_NUM="${BASH_REMATCH[1]}"
  else
    echo "ERROR: invalid issue format '$ISSUE' — expected full URL, owner/repo#N, or N." >&2
    exit 1
  fi

  CURRENT_REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null || true)"
  if [ -z "$CURRENT_REPO" ]; then
    CURRENT_REPO="$(git remote get-url origin 2>/dev/null | sed -E 's/.*[:/]([^/]+\/[^/]+?)(\.git)?$/\1/' || true)"
  fi

  TARGET_LOWER="$(printf '%s' "$TARGET_OWNER_REPO" | tr '[:upper:]' '[:lower:]')"
  CURRENT_LOWER="$(printf '%s' "$CURRENT_REPO" | tr '[:upper:]' '[:lower:]')"

  if [ "$DEPENDENT_META" != "false" ]; then
    CLAIM_REPO="$(jq -r '.issue.repository | ascii_downcase' <<< "$DEPENDENT_META")"
    CLAIM_NUMBER="$(jq -r '.issue.number' <<< "$DEPENDENT_META")"
    ACTUAL_REPO="${TARGET_LOWER:-$CURRENT_LOWER}"
    if [ "$CLAIM_REPO" != "$ACTUAL_REPO" ] || [ "$CLAIM_NUMBER" != "$ISSUE_NUM" ]; then
      echo "ERROR: dependent draft must reference the assessed source issue." >&2
      exit 1
    fi
  fi

  if [ -n "$TARGET_OWNER_REPO" ] && [ -n "$CURRENT_LOWER" ] && [ "$TARGET_LOWER" != "$CURRENT_LOWER" ]; then
    FORMATTED_ISSUE="$TARGET_OWNER_REPO#$ISSUE_NUM"
  else
    FORMATTED_ISSUE="#$ISSUE_NUM"
  fi

  if [ -n "$TARGET_OWNER_REPO" ]; then
    GH_ISSUE_CMD=(gh issue view "$ISSUE_NUM" -R "$TARGET_OWNER_REPO")
  else
    GH_ISSUE_CMD=(gh issue view "$ISSUE_NUM")
  fi

  # --- a resolved issue must exist and be open ---
  if ! ISSUE_STATE="$("${GH_ISSUE_CMD[@]}" --json state --jq .state 2>/dev/null)"; then
    echo "ERROR: issue $FORMATTED_ISSUE not found (via gh)." >&2
    exit 1
  fi
  if [ "$ISSUE_STATE" != "OPEN" ]; then
    echo "ERROR: issue $FORMATTED_ISSUE is $ISSUE_STATE, not OPEN." >&2
    exit 1
  fi

  LABELS_ERR=$(mktemp)
  if ! RAW_LABELS="$("${GH_ISSUE_CMD[@]}" --json labels --jq '.labels[].name' 2>"$LABELS_ERR")"; then
    FETCH_ERR=$(cat "$LABELS_ERR")
    rm -f "$LABELS_ERR"
    echo "ERROR: failed to fetch labels for issue $FORMATTED_ISSUE (via gh): $FETCH_ERR" >&2
    exit 1
  fi
  rm -f "$LABELS_ERR"
  if [ -n "$RAW_LABELS" ]; then
    mapfile -t ISSUE_LABELS <<< "$RAW_LABELS"
  else
    ISSUE_LABELS=()
  fi

  # --- refuse closing an issue labeled 'Josh' (web-jam-tools#848) ---
  # Issues labeled 'Josh' are manual human steps / verification runs that no
  # agent can close. A PR branching off a manual verification task to provide
  # incidental fixes or tooling improvements must pass --part-of (or --no-close)
  # to avoid proposing to auto-close the human task on merge.
  HAS_JOSH_LABEL=0
  for l in "${ISSUE_LABELS[@]}"; do
    if [ "$l" = "Josh" ]; then
      HAS_JOSH_LABEL=1
      break
    fi
  done
  if [ "$HAS_JOSH_LABEL" -eq 1 ] && [ "$PART_OF" -ne 1 ] && [ "$NO_CLOSE" -ne 1 ] && [ "$LOCAL_STEP" -ne 1 ]; then
    echo "ERROR: issue $FORMATTED_ISSUE carries the 'Josh' label (manual human task) and cannot be closed by an agent PR (web-jam-tools#848)." >&2
    echo "       Pass --part-of to link your work as a contribution without auto-closing the issue." >&2
    exit 1
  fi

  # --- refuse non-closing modes (--part-of / --local-step / --no-close) when the issue blocks a standalone open 'Josh' issue (web-jam-tools#1460) ---
  # In a Josh verification pair (issue A -> standalone Josh issue B without a model label),
  # A's PR must close A on merge rather than leaving A open while B waits on A.
  if [ "$PART_OF" -eq 1 ] || [ "$LOCAL_STEP" -eq 1 ] || [ "$NO_CLOSE" -eq 1 ]; then
    if [ "$PART_OF" -eq 1 ]; then
      NON_CLOSE_FLAG="--part-of"
    elif [ "$LOCAL_STEP" -eq 1 ]; then
      NON_CLOSE_FLAG="--local-step"
    else
      NON_CLOSE_FLAG="--no-close"
    fi
    BLOCKING_REPO_ARG="${TARGET_OWNER_REPO:-$CURRENT_REPO}"
    if [ -z "$BLOCKING_REPO_ARG" ]; then
      echo "ERROR: could not determine repository for $FORMATTED_ISSUE while checking blocking dependencies (web-jam-tools#1460)." >&2
      exit 1
    fi
    BLOCKING_ERR=$(mktemp)
    if ! BLOCKING_JSON="$(gh api "repos/$BLOCKING_REPO_ARG/issues/$ISSUE_NUM/dependencies/blocking" --paginate 2>"$BLOCKING_ERR")"; then
      BLOCKING_FETCH_ERR=$(cat "$BLOCKING_ERR")
      rm -f "$BLOCKING_ERR"
      echo "ERROR: could not check blocking dependencies for $FORMATTED_ISSUE (via gh): $BLOCKING_FETCH_ERR" >&2
      exit 1
    fi
    rm -f "$BLOCKING_ERR"
    MODEL_LABELS_FILE="$SIGNING_SCRIPT_DIR/../skills/fix-labels/model-labels.json"
    MODEL_LABELS_JQ_FILTER='.modelLabels | if (type == "array" and length > 0 and all(.[]; type == "string" and length > 0)) then . else error("invalid modelLabels") end'
    if [ ! -r "$MODEL_LABELS_FILE" ] || ! MODEL_LABELS_ARRAY="$(jq -cer "$MODEL_LABELS_JQ_FILTER" "$MODEL_LABELS_FILE" 2>/dev/null)"; then
      echo "ERROR: could not read model labels from $MODEL_LABELS_FILE while checking $FORMATTED_ISSUE (fail closed, web-jam-tools#1460)." >&2
      exit 1
    fi
    BLOCKING_JQ_FILTER='
      if (length > 0 and all(.[]; type == "array")) then
        add
      else
        error("unexpected blocking dependencies payload")
      end
      | if all(
          .[];
          type == "object"
          and (.state | type) == "string"
          and ((.state | ascii_downcase) == "open" or (.state | ascii_downcase) == "closed")
          and (
            ((.state | ascii_downcase) != "open")
            or (
              (.labels | type) == "array"
              and all(.labels[]; (type == "object" and (.name | type) == "string") or type == "string")
            )
          )
        ) then
          .
        else
          error("unexpected blocking issue entry")
        end
      | map(
          ((.labels // []) | map(if type == "object" then .name else . end)) as $labelNames
          | select(
              ((.state | ascii_downcase) == "open")
              and ($labelNames | index("Josh") != null)
              and (($labelNames | any(. as $name | ($modelLabels | index($name)) != null)) | not)
            )
        )
      | map(
          "- "
          + (
              if (.repository.full_name? // "") != "" then "\(.repository.full_name)#\(.number)"
              elif ((.repository_url? // "") | test("/repos/[^/]+/[^/]+$")) then "\(.repository_url | sub("^.*/repos/"; ""))#\(.number)"
              else "#\(.number)"
              end
            )
          + " \"\(.title // "")\""
        )
      | join("\n")
    '
    if ! OPEN_JOSH_BLOCKED="$(printf %s "$BLOCKING_JSON" | jq -rs --argjson modelLabels "$MODEL_LABELS_ARRAY" "$BLOCKING_JQ_FILTER" 2>/dev/null)"; then
      echo "ERROR: could not parse blocking dependencies for $FORMATTED_ISSUE (fail closed, web-jam-tools#1460)." >&2
      exit 1
    fi
    if [ -n "$OPEN_JOSH_BLOCKED" ]; then
      echo "ERROR: refusing $NON_CLOSE_FLAG on $FORMATTED_ISSUE because it blocks open 'Josh' issue(s) (web-jam-tools#1460):" >&2
      printf '%s\n' "$OPEN_JOSH_BLOCKED" | sed 's/^/         /' >&2
      if [ "$HAS_JOSH_LABEL" -eq 1 ]; then
        echo "       Issue $FORMATTED_ISSUE also carries the 'Josh' label, so closing it on merge is blocked too — correct the issue pairing or remove the conflicting label or dependency link before opening the PR." >&2
      else
        echo "       A PR for $FORMATTED_ISSUE must close it on merge (omit $NON_CLOSE_FLAG) so it is not left open for Josh to close by hand." >&2
      fi
      exit 1
    fi
  fi

  # --- query parent Epic if this issue is closing ---
  PARENT_EPIC_REF=""
  if [ "$LOCAL_STEP" -eq 0 ] && [ "$PART_OF" -eq 0 ] && [ "$NO_CLOSE" -eq 0 ]; then
    PARENT_REPO_ARG="${TARGET_OWNER_REPO:-$CURRENT_REPO}"
    if [ -n "$PARENT_REPO_ARG" ]; then
      PARENT_ERR=$(mktemp)
      if PARENT_LINE="$(gh api "repos/$PARENT_REPO_ARG/issues/$ISSUE_NUM/parent" --jq '[.number // "", .repository.full_name // ""] | @tsv' 2>"$PARENT_ERR")"; then
        rm -f "$PARENT_ERR"
        IFS=$'\t' read -r PARENT_NUM PARENT_REPO <<< "$PARENT_LINE"
        if [[ "$PARENT_NUM" =~ ^[0-9]+$ ]]; then
          PARENT_REPO_LOWER="$(printf '%s' "$PARENT_REPO" | tr '[:upper:]' '[:lower:]')"
          if [ -n "$PARENT_REPO" ] && [ -n "$CURRENT_LOWER" ] && [ "$PARENT_REPO_LOWER" != "$CURRENT_LOWER" ]; then
            PARENT_EPIC_REF="$PARENT_REPO#$PARENT_NUM"
          else
            PARENT_EPIC_REF="#$PARENT_NUM"
          fi
        else
          echo "ERROR: malformed parent issue response for $FORMATTED_ISSUE (number not found): $PARENT_LINE" >&2
          exit 1
        fi
      else
        PARENT_FETCH_ERR=$(cat "$PARENT_ERR")
        rm -f "$PARENT_ERR"
        if [[ "$PARENT_FETCH_ERR" == *"No parent issue found"* ]] || [[ "$PARENT_FETCH_ERR" == *"(HTTP 404)"* ]] || [[ "$PARENT_FETCH_ERR" =~ HTTP/[0-9.]+[[:space:]]+404 ]]; then
          PARENT_EPIC_REF=""
        else
          echo "ERROR: could not lookup parent issue for $FORMATTED_ISSUE (via gh): $PARENT_FETCH_ERR" >&2
          exit 1
        fi
      fi
    fi
  fi

  if [ -n "$TITLE" ]; then
    PR_TITLE="$TITLE"
  elif [ "$PART_OF" -eq 1 ]; then
    PR_TITLE="$(git log -1 --format=%s)"
  else
    PR_TITLE="$("${GH_ISSUE_CMD[@]}" --json title --jq .title)"
  fi
fi

# --- WARN (don't fail) on a lane mismatch between branch prefix and issue label ---
# Branch lane -> acceptable issue lane label(s): agy<->agy, claude<->opus|fable
# (Claude Code runs either Opus or Fable, so both labels are valid for a claude/ branch).
BRANCH_LANE="${BRANCH%%/*}"
case "$BRANCH_LANE" in
  agy)    EXPECT_LANES="agy" ;;
  claude) EXPECT_LANES="opus fable" ;;
  *)      EXPECT_LANES="" ;;
esac
if [ -n "$EXPECT_LANES" ] && [ -n "$ISSUE" ]; then
  ISSUE_LANES=()
  for l in "${ISSUE_LABELS[@]}"; do
    case "$l" in opus|agy|fable) ISSUE_LANES+=("$l") ;; esac
  done
  if [ "${#ISSUE_LANES[@]}" -gt 0 ]; then
    matched=0
    for e in $EXPECT_LANES; do
      for il in "${ISSUE_LANES[@]}"; do
        [ "$e" = "$il" ] && matched=1
      done
    done
    if [ "$matched" -eq 0 ]; then
      echo "WARNING: branch lane '$BRANCH_LANE' doesn't match issue $FORMATTED_ISSUE lane label(s): ${ISSUE_LANES[*]}" >&2
      echo "         continuing — possible queue mix-up; confirm this is the right lane." >&2
    fi
  fi
fi

# --- rich prose must come from a file, not the command line (web-jam-tools#272) ---
# An inline flag value travels ON THE COMMAND LINE, where the PreToolUse Bash
# guards read it. They try to exempt prose flags, but that exemption is skipped
# whenever the value contains a shell metacharacter — and real markdown always
# does (backticks in code spans, | in tables). So the guards end up scanning a
# PR body as if it were a command, and a body that legitimately NAMES a
# credential file or quotes a blocked command gets refused. Composing PR #283
# was refused twice for exactly this.
#
# A *-file flag puts only a PATH on the command line, so the content is never
# scanned. That is also already the required form for anything multi-line
# (#145: inline multi-line args get flattened during agy's headless turn), so
# this makes one rule out of two.
require_file_flag_for_rich_prose() {
  local flag="$1" value="$2" inline="$3"
  [ "$inline" -eq 1 ] || return 0
  # Explicit checks rather than a `case` glob: a quoted '|' inside a case
  # pattern is fragile to read and was silently over-matching.
  rich=0
  printf '%s' "$value" | grep -Fq '`' && rich=1
  printf '%s' "$value" | grep -Fq '|' && rich=1
  [ "$(printf '%s' "$value" | wc -l)" -gt 0 ] && rich=1
  if [ "$rich" -eq 1 ]; then
      echo "ERROR: --$flag has multi-line or markdown content — pass --$flag-file PATH instead." >&2
      echo "       Inline values travel on the command line, where the secret-dump and" >&2
      echo "       merge/deploy guards scan them; a PR body that names a credential file or" >&2
      echo "       quotes a blocked command is then refused (web-jam-tools#272). Writing the" >&2
      echo "       content to a file and passing the path keeps it out of scope entirely," >&2
      echo "       and is already required for multi-line content (web-jam-tools#145)." >&2
      exit 1
  fi
}

require_file_flag_for_rich_prose "summary" "$SUMMARY" "$HAS_SUMMARY"
require_file_flag_for_rich_prose "test-plan" "$TEST_PLAN" "$HAS_TEST_PLAN"
require_file_flag_for_rich_prose "test-evidence" "$TEST_EVIDENCE" "$HAS_TEST_EVIDENCE"
require_file_flag_for_rich_prose "no-close-reason" "$NO_CLOSE_REASON" "$HAS_NO_CLOSE_REASON"

# --- resolve *-file flags into content (web-jam-tools#145) ---
# A multi-line shell argument gets flattened to one line during agy's headless
# `-p` turn (upstream serialization, outside this script's control — #145). A
# file written with a real file-write tool preserves newlines, so a *-file flag
# lets a caller point at a file instead of inlining the section. Resolved content
# then flows through the SAME validation as an inline value (placeholder check,
# raw-tag check, and — for test-evidence — the auto-fence below).
read_body_file() {
  local flag="$1" path="$2" content
  if [ ! -f "$path" ]; then
    echo "ERROR: --$flag points at a missing file: $path" >&2
    exit 1
  fi
  content="$(cat "$path")"
  if [ -z "$content" ]; then
    echo "ERROR: --$flag file is empty: $path" >&2
    exit 1
  fi
  printf '%s' "$content"
}

if [ -n "$SUMMARY_FILE" ]; then
  if [ "$HAS_SUMMARY" -eq 1 ]; then
    echo "ERROR: pass --summary or --summary-file, not both." >&2
    exit 1
  fi
  SUMMARY="$(read_body_file summary-file "$SUMMARY_FILE")"
fi
if [ -n "$TEST_PLAN_FILE" ]; then
  if [ "$HAS_TEST_PLAN" -eq 1 ]; then
    echo "ERROR: pass --test-plan or --test-plan-file, not both." >&2
    exit 1
  fi
  TEST_PLAN="$(read_body_file test-plan-file "$TEST_PLAN_FILE")"
fi
if [ -n "$TEST_EVIDENCE_FILE" ]; then
  if [ "$HAS_TEST_EVIDENCE" -eq 1 ]; then
    echo "ERROR: pass --test-evidence or --test-evidence-file, not both." >&2
    exit 1
  fi
  TEST_EVIDENCE="$(read_body_file test-evidence-file "$TEST_EVIDENCE_FILE")"
fi
if [ -n "$NO_CLOSE_REASON_FILE" ]; then
  if [ "$HAS_NO_CLOSE_REASON" -eq 1 ]; then
    echo "ERROR: pass --no-close-reason or --no-close-reason-file, not both." >&2
    exit 1
  fi
  NO_CLOSE_REASON="$(read_body_file no-close-reason-file "$NO_CLOSE_REASON_FILE")"
fi

# --- require real description content (web-jam-tools#77) ---
# The single choke point: refuse a PR with an empty/placeholder description, so no
# caller (/work-issue, ad-hoc, or future) can ship one. Rejects both an absent value and
# the legacy placeholder text (in case a caller echoes it back).
PLACEHOLDER_SUMMARY="_(fill in: what changed and why)_"
PLACEHOLDER_TEST_PLAN="_(fill in: exact commands + expected result)_"
PLACEHOLDER_TEST_EVIDENCE="_(fill in: confirm lint + unit tests ran green; paste final output)_"

missing=()
if [ -z "$SUMMARY" ] || [ "$SUMMARY" = "$PLACEHOLDER_SUMMARY" ]; then
  missing+=("--summary")
fi
if [ -z "$TEST_PLAN" ] || [ "$TEST_PLAN" = "$PLACEHOLDER_TEST_PLAN" ]; then
  missing+=("--test-plan")
fi
if [ "${#missing[@]}" -gt 0 ]; then
  echo "ERROR: refusing to open a PR with an empty description (web-jam-tools#77)." >&2
  echo "       Provide real content for: ${missing[*]}" >&2
  echo "       Put your summary IN THE PR via these flags," >&2
  echo "       not only in the chat/REPL reply." >&2
  exit 1
fi

if [ "$TEST_EVIDENCE" = "$PLACEHOLDER_TEST_EVIDENCE" ]; then
  TEST_EVIDENCE=""
fi

# --- refuse an unbulleted --summary (web-jam-tools#190) ---
# JaMmusic#1212: a long agy run's summary decayed into a numbered run-on
# paragraph instead of bullets. Require at least one markdown bullet line
# (`- ` or `* `, optionally indented for nesting).
if ! grep -qE '^[[:space:]]*[-*][[:space:]]' <<< "$SUMMARY"; then
  echo "ERROR: --summary has no markdown bullet lines (web-jam-tools#190)." >&2
  echo "       Write it as bullets (one change per line, starting with '- ' or '* ')," >&2
  echo "       not a run-on paragraph." >&2
  exit 1
fi

# --- refuse a --test-plan that is only test-suite invocations (web-jam-tools#152) ---
# web-jam-back#918: a "How to test locally" section that was just `npm test` +
# `npm run typecheck` shipped — running the suite is obvious and isn't what this
# section is for; it must show how to exercise the CHANGE (routes hit, curl
# commands, manual steps, expected behavior). #135 already put this rule in the
# draft-pr skill docs, but docs alone don't stick (subagents dispatched via the
# delegate templates never load the skill) — so it's machine-enforced here too,
# the same #77 pattern as the placeholder-body check.
#
# Cheap heuristic, not NLP: strip fenced-block markers and any line that is
# ONLY a known suite-invocation command (npm test/typecheck/lint, deno task
# test/check/lint/fmt/coverage:check, deno test/check/lint/fmt, vitest, eslint,
# jscpd, pytest, yarn test/lint/typecheck — with any trailing flags/comments on
# that same line). If nothing but blank/comment lines remains, there is no
# exercise-the-change content — refuse. A plan with suite commands PLUS a route/
# curl/URL/manual step keeps that step as leftover content and passes.
test_plan_has_substance() {
  local text="$1" stripped
  stripped="$(printf '%s\n' "$text" | grep -vE '^[[:space:]]*```')"
  stripped="$(printf '%s\n' "$stripped" | grep -vE '^[[:space:]]*(npm[[:space:]]+(run[[:space:]]+)?(test|typecheck|lint)|deno[[:space:]]+task[[:space:]]+(coverage:check|fmt:check|test|check|lint|fmt)|deno[[:space:]]+(test|check|lint|fmt)|(npx[[:space:]]+)?vitest|(npx[[:space:]]+)?eslint|jscpd|pytest|yarn[[:space:]]+(test|lint|typecheck))([[:space:]].*)?$')"
  stripped="$(printf '%s\n' "$stripped" | grep -vE '^[[:space:]]*(#.*)?$')"
  [ -n "$stripped" ]
}
if ! test_plan_has_substance "$TEST_PLAN"; then
  echo "ERROR: --test-plan is only test-suite invocations (web-jam-tools#152)." >&2
  echo "       Running the suite (npm test, deno task test, vitest, eslint, ...) is a" >&2
  echo "       gate, not the whole plan — it doesn't show the CHANGE works. Add steps" >&2
  echo "       that exercise it, mirroring the draft-pr skill rule:" >&2
  echo "         UI change      -> exact manual steps (start command, route, clicks," >&2
  echo "                           expected visible result)" >&2
  echo "         Backend/API    -> runnable curl (or Postman-equivalent) + expected response" >&2
  echo "         Docs/tooling   -> the command that shows the change took effect" >&2
  exit 1
fi

# --- refuse raw HTML-like tags in body text (2026-07-03, after PR #137's body) ---
# GitHub's markdown sanitizer silently STRIPS unknown tags when rendering, so raw
# <lane>/<slug> prose collapses to garbage. Backtick spans, fenced blocks, and
# <https://...> autolinks are fine — strip those before checking (draft-pr skill rule).
raw_tag_check() {
  local field="$1" text="$2" stripped
  # shellcheck disable=SC2016 # sed pattern literals — no shell expansion wanted
  stripped="$(printf '%s' "$text" \
    | sed -E 's/```[^`]*```//g; s/`[^`]*`//g; s|<[A-Za-z][A-Za-z0-9+.-]*://[^<>]*>||g')"
  if grep -qE '<[A-Za-z][^<>]*>' <<< "$stripped"; then
    echo "ERROR: raw HTML-like tag(s) in --$field — GitHub strips them silently:" >&2
    printf '%s\n' "$stripped" | grep -oE '<[A-Za-z][^<>]*>' | sort -u | sed 's/^/         /' >&2
    echo "       Wrap them in backticks so they render literally (see the draft-pr skill)." >&2
    exit 1
  fi
}
raw_tag_check summary "$SUMMARY"
raw_tag_check test-plan "$TEST_PLAN"
if [ -n "$TEST_EVIDENCE" ]; then
  raw_tag_check test-evidence "$TEST_EVIDENCE"
fi
if [ "$HAS_SCREENSHOTS" -eq 1 ]; then
  raw_tag_check screenshots "$SCREENSHOTS"
fi
if [ -n "$NO_CLOSE_REASON" ]; then
  raw_tag_check no-close-reason "$NO_CLOSE_REASON"
fi

# --- refuse repository version numbers and bump wording in description (web-jam-tools#1725) ---
REPO_ROOT="$(git rev-parse --show-toplevel)"
VERSION_FILE=""
if [ -e "$REPO_ROOT/deno.json" ] || [ -L "$REPO_ROOT/deno.json" ]; then
  VERSION_FILE="deno.json"
elif [ -e "$REPO_ROOT/package.json" ] || [ -L "$REPO_ROOT/package.json" ]; then
  VERSION_FILE="package.json"
fi

read_json_version() {
  jq -er 'if type == "object" and (.version | type) == "string" and (.version | length) > 0 then .version else empty end' 2>/dev/null
}

escape_ere() {
  printf '%s' "$1" | sed -E 's/[][\\.^$*+?(){}|]/\\&/g'
}

BRANCH_VERSION=""
BASE_VERSION=""
ESCAPED_BRANCH_VERSION=""
ESCAPED_BASE_VERSION=""

if [ -n "$VERSION_FILE" ]; then
  if [ ! -r "$REPO_ROOT/$VERSION_FILE" ] || ! BRANCH_VERSION="$(read_json_version < "$REPO_ROOT/$VERSION_FILE")" || [ -z "$BRANCH_VERSION" ]; then
    echo "ERROR: could not read a 'version' value from $VERSION_FILE (web-jam-tools#1725)." >&2
    echo "       Fix $VERSION_FILE so its root object carries a readable \"version\" string." >&2
    exit 1
  fi
  ESCAPED_BRANCH_VERSION="$(escape_ere "$BRANCH_VERSION")"

  if git cat-file -e "origin/$BASE:$VERSION_FILE" 2>/dev/null; then
    if ! BASE_VERSION="$(git show "origin/$BASE:$VERSION_FILE" 2>/dev/null | read_json_version)" || [ -z "$BASE_VERSION" ]; then
      echo "ERROR: could not read a 'version' value from $VERSION_FILE on origin/$BASE (web-jam-tools#1725)." >&2
      exit 1
    fi
    ESCAPED_BASE_VERSION="$(escape_ere "$BASE_VERSION")"
  fi
fi

version_or_bump_check() {
  local field="$1" text="$2" line hit
  while IFS= read -r line || [ -n "$line" ]; do
    [ -z "$line" ] && continue
    hit=0
    # shellcheck disable=SC2016 # backtick inside single-quoted ERE is literal
    if [ -n "$ESCAPED_BRANCH_VERSION" ] && printf '%s\n' "$line" | grep -qE "(^|[^0-9.])${ESCAPED_BRANCH_VERSION}($|[^0-9.]|\.$|\.[^0-9])"; then
      hit=1
    elif [ -n "$ESCAPED_BASE_VERSION" ] && printf '%s\n' "$line" | grep -qE "(^|[^0-9.])${ESCAPED_BASE_VERSION}($|[^0-9.]|\.$|\.[^0-9])"; then
      hit=1
    elif printf '%s\n' "$line" | grep -qiE '(^|[^[:alnum:]_])((version|semver)[[:space:]`]+bump|(bump|bumps|bumped|bumping)[[:space:]`]+(the[[:space:]`]+)?((patch|minor|major|semver|package|app)[[:space:]`]+)?(the[[:space:]`]+)?(version|deno\.json|package\.json))($|[^[:alnum:]_])'; then
      hit=1
    fi
    if [ "$hit" -eq 1 ]; then
      echo "ERROR: --$field mentions the repository's version or version bump (web-jam-tools#1725):" >&2
      echo "         $line" >&2
      echo "       The version is in the diff and CI checks it — never put it in the PR description." >&2
      echo "       Remove that line and run the same command again." >&2
      exit 1
    fi
  done <<< "$text"
}

version_or_bump_check summary "$SUMMARY"
version_or_bump_check test-plan "$TEST_PLAN"
if [ -n "$TEST_EVIDENCE" ]; then
  version_or_bump_check test-evidence "$TEST_EVIDENCE"
fi
if [ "$HAS_SCREENSHOTS" -eq 1 ]; then
  version_or_bump_check screenshots "$SCREENSHOTS"
fi
if [ -n "$NO_CLOSE_REASON" ]; then
  version_or_bump_check no-close-reason "$NO_CLOSE_REASON"
fi

# --- auto-fence an unfenced --test-evidence (web-jam-tools#150) ---
# Callers across lanes keep passing raw console output, which markdown garbles
# (web-jam-back#935: the coverage report's "====" separator lines acted as
# setext-heading underlines, so plain output rendered as giant H1s). If the
# value contains no ``` fence at all, wrap the whole value in one before the
# body is composed. Detection is deliberately conservative: ANY existing fence
# means the caller formatted the section themselves — pass through unchanged.
# (Not applied to --test-plan: plans are legitimately prose + fenced commands,
# and blanket-fencing would garble real markdown; see #150.)
if [ -n "$TEST_EVIDENCE" ] && ! grep -qF '```' <<< "$TEST_EVIDENCE"; then
  echo "NOTE: --test-evidence had no code fence — auto-wrapping it in one (web-jam-tools#150)."
  TEST_EVIDENCE="\`\`\`
$TEST_EVIDENCE
\`\`\`"
fi

# --- assemble the body ---

if [ -z "$ISSUE" ]; then
  ISSUE_REF=""
elif [ "$NO_CLOSE" -eq 1 ]; then
  REASON="${NO_CLOSE_REASON:-post-merge acceptance criteria must be verified after merge.}"
  ISSUE_REF="Refs $FORMATTED_ISSUE — $REASON"
elif [ "$LOCAL_STEP" -eq 1 ]; then
  ISSUE_REF="Part of $FORMATTED_ISSUE (local step after merge)"
elif [ "$PART_OF" -eq 1 ]; then
  ISSUE_REF="Part of $FORMATTED_ISSUE"
elif [ -n "$PARENT_EPIC_REF" ]; then
  ISSUE_REF="Closes $FORMATTED_ISSUE
Part of $PARENT_EPIC_REF"
else
  ISSUE_REF="Closes $FORMATTED_ISSUE"
fi

BODY="$(cat <<EOF
## Summary
$SUMMARY
${ISSUE_REF:+
$ISSUE_REF
}
## How to test locally
$TEST_PLAN
EOF
)"
if [ "$DEPENDENT_META" != "false" ]; then
  DEPENDENT_NOTE="$(jq -r '
    def safe: gsub("[^A-Za-z0-9 .,_:()/-]"; " ") | gsub(" +"; " ");
    "## Prerequisite\n- Starts from `" + .base + "` at `" + .start + "`. Delivery waits for the prerequisites below and a new review of the final comparison.\n" +
    ([.prerequisites[] | "- [" + (.repository | split("/")[1]) + "#" + (.number | tostring) + " \"" + (.title | safe) + "\"](https://github.com/" + .repository + "/issues/" + (.number | tostring) + ")"] | join("\n")) +
    (if (.upstreams | length) > 0 then "\n" + ([.upstreams[] | "- [" + (.repository | split("/")[1]) + "#" + (.number | tostring) + " \"" + (.title | safe) + "\"](https://github.com/" + .repository + "/pull/" + (.number | tostring) + ")"] | join("\n")) else "" end)
  ' <<< "$DEPENDENT_META")"
  BODY="$BODY

$DEPENDENT_NOTE"
fi
if [ -n "$TEST_EVIDENCE" ]; then
  BODY="$BODY

## Test evidence
$TEST_EVIDENCE"
fi
if [ "$HAS_SCREENSHOTS" -eq 1 ]; then
  BODY="$BODY

## Screenshots
$SCREENSHOTS"
fi
BODY="$BODY

🤖 Work by $AUTHOR"

# --- dry-run: print the composed body and stop — no push, no PR opened/edited (web-jam-tools#150) ---
if [ "$DRY_RUN" -eq 1 ]; then
  MODE_LABEL="CREATE"
  [ "$UPDATE" -eq 1 ] && MODE_LABEL="UPDATE"
  cat <<EOF
=== DRY RUN ($MODE_LABEL — no push, no PR opened/edited) ===
TITLE: $PR_TITLE
=== COMPOSED BODY ===
$BODY
=== END DRY RUN ===
EOF
  if [ "$UPDATE" -eq 1 ]; then
    echo "MODEL LABEL: unchanged (update leaves labels alone)"
  elif [ -n "$PR_MODEL_LABEL" ]; then
    echo "MODEL LABEL: $PR_MODEL_LABEL (would add once after creation)"
  else
    echo "MODEL LABEL: unavailable for '$MATCHED_AUTHOR_MODEL' (creation would report an error after opening the PR)"
  fi
  exit 0
fi

# --- Status field management (web-jam-tools#1614) ---
WORKFLOW_STATUS_FIELD_NODE_ID="IFSS_kgDOAvCHiQ"
WORKFLOW_STATUS_IN_REVIEW_OPTION_NODE_ID="IFSSO_kgDOBSWASw"

set_issue_status_in_review() {
  local repo_arg="$1" issue_num="$2" formatted="$3"
  echo "Setting Workflow Status to 'In review' for issue $formatted..."
  local node_id
  node_id="$(gh api "repos/$repo_arg/issues/$issue_num" --jq .node_id 2>/dev/null || true)"
  if [ -z "$node_id" ] || [ "$node_id" = "null" ]; then
    echo "ERROR: could not resolve issue node_id for $formatted." >&2
    exit 1
  fi

  if ! gh api graphql \
    -F issueId="$node_id" \
    -F fieldId="$WORKFLOW_STATUS_FIELD_NODE_ID" \
    -F optionId="$WORKFLOW_STATUS_IN_REVIEW_OPTION_NODE_ID" \
    -f query='mutation($issueId: ID!, $fieldId: ID!, $optionId: ID!) {
      updateIssueFieldValue(input: {
        issueId: $issueId,
        issueField: {
          fieldId: $fieldId,
          singleSelectOptionId: $optionId
        }
      }) {
        clientMutationId
      }
    }' >/dev/null 2>&1; then
    echo "ERROR: GraphQL mutation failed to set Workflow Status on $formatted." >&2
    exit 1
  fi

  local readback
  readback="$(gh api "repos/$repo_arg/issues/$issue_num" --jq '.issue_field_values[]? | select(.issue_field_id == 49317769 or .issue_field_name == "Workflow Status" or .issue_field_name == "Status") | .single_select_option.name' 2>/dev/null || true)"
  if [ "$readback" != "In review" ]; then
    echo "ERROR: Workflow Status write unverified on $formatted: expected 'In review', read-back got '${readback:-none}'." >&2
    exit 1
  fi
  echo "  Workflow Status: In review (read-back verified)"
}

# --- push, then either open a new draft PR or update the existing one (web-jam-tools#236) ---
if [ "$DIRECTOR_HANDOFF" -eq 1 ]; then
  if [ "$UPDATE" -ne 0 ] ||
    { [[ "$AUTHOR" != "Codex — "* ]] && [[ "$AUTHOR" != "Claude Code — "* ]]; }; then
    echo "ERROR: --director-handoff requires a new draft from a Claude Code or Codex session." >&2
    exit 1
  fi
  DRAFT_HEAD="$(git rev-parse --verify HEAD)"
  DRAFT_REF="refs/heads/$BRANCH"
  PUBLISHED="$(git ls-remote --exit-code --heads origin "$DRAFT_REF")"
  if [ "$PUBLISHED" != "$DRAFT_HEAD"$'\t'"$DRAFT_REF" ]; then
    echo "ERROR: handoff needs this commit published first. Run the guarded push in its own command." >&2
    exit 1
  fi
else
  echo "Pushing branch '$BRANCH' to origin..."
  if [ "$DEPENDENT_META" != "false" ]; then
    deno task --config "$SIGNING_SCRIPT_DIR/../deno.json" push --repo-dir "$PWD"
  else
    git push -u origin HEAD
  fi
fi

if [ "$UPDATE" -eq 1 ]; then
  echo "Looking up the existing PR for branch '$BRANCH'..."
  if ! PR_NUMBER="$(gh pr view --json number --jq .number 2>/dev/null)" || [ -z "$PR_NUMBER" ]; then
    echo "ERROR: --update passed but branch '$BRANCH' has no existing PR (via gh pr view)." >&2
    echo "       Open one first (omit --update) — --update only edits an existing PR's body." >&2
    exit 1
  fi

  if [ -n "$ISSUE" ]; then
    set_issue_status_in_review "${TARGET_OWNER_REPO:-$CURRENT_REPO}" "$ISSUE_NUM" "$FORMATTED_ISSUE"
  fi

  echo "Updating draft PR #$PR_NUMBER body..."
  if [ "$HAS_BASE" -eq 1 ]; then
    gh pr edit "$PR_NUMBER" --body "$BODY" --base "$BASE"
  else
    gh pr edit "$PR_NUMBER" --body "$BODY"
  fi
  PR_URL="$(gh pr view "$PR_NUMBER" --json url --jq .url)"
  PR_BASE="$(gh pr view "$PR_NUMBER" --json baseRefName --jq -r .baseRefName 2>/dev/null || echo "$BASE")"

  echo ""
  echo "Draft PR updated: $PR_URL"
  if [ -z "$ISSUE" ]; then
    echo "  base: $PR_BASE | state: draft | no issue | by: $AUTHOR"
  elif [ "$NO_CLOSE" -eq 1 ]; then
    echo "  base: $PR_BASE | state: draft | refs: $FORMATTED_ISSUE | by: $AUTHOR"
  elif [ "$LOCAL_STEP" -eq 1 ]; then
    echo "  base: $PR_BASE | state: draft | part of (local step): $FORMATTED_ISSUE | by: $AUTHOR"
  elif [ "$PART_OF" -eq 1 ]; then
    echo "  base: $PR_BASE | state: draft | part of: $FORMATTED_ISSUE | by: $AUTHOR"
  elif [ -n "$PARENT_EPIC_REF" ]; then
    echo "  base: $PR_BASE | state: draft | closes: $FORMATTED_ISSUE (part of $PARENT_EPIC_REF) | by: $AUTHOR"
  else
    echo "  base: $PR_BASE | state: draft | closes: $FORMATTED_ISSUE | by: $AUTHOR"
  fi
  echo "Josh reviews the diff and flips draft -> ready on GitHub."
else
  if [ -n "$ISSUE" ]; then
    set_issue_status_in_review "${TARGET_OWNER_REPO:-$CURRENT_REPO}" "$ISSUE_NUM" "$FORMATTED_ISSUE"
  fi

  echo "Opening draft PR (base $BASE)${ISSUE:+ for issue #$ISSUE}..."
  PR_URL="$(gh pr create --draft --base "$BASE" --title "$PR_TITLE" --body "$BODY")"

  echo ""
  echo "Draft PR opened: $PR_URL"
  if [ -z "$ISSUE" ]; then
    echo "  base: $BASE | state: draft | no issue | by: $AUTHOR"
  elif [ "$NO_CLOSE" -eq 1 ]; then
    echo "  base: $BASE | state: draft | refs: $FORMATTED_ISSUE | by: $AUTHOR"
  elif [ "$LOCAL_STEP" -eq 1 ]; then
    echo "  base: $BASE | state: draft | part of (local step): $FORMATTED_ISSUE | by: $AUTHOR"
  elif [ "$PART_OF" -eq 1 ]; then
    echo "  base: $BASE | state: draft | part of: $FORMATTED_ISSUE | by: $AUTHOR"
  elif [ -n "$PARENT_EPIC_REF" ]; then
    echo "  base: $BASE | state: draft | closes: $FORMATTED_ISSUE (part of $PARENT_EPIC_REF) | by: $AUTHOR"
  else
    echo "  base: $BASE | state: draft | closes: $FORMATTED_ISSUE | by: $AUTHOR"
  fi
  # Label only newly opened PRs. Keep the PR and its URL even if labeling fails.
  PR_REPO="${PR_URL#https://github.com/}"
  PR_REPO="${PR_REPO%/pull/*}"
  if [ -z "$PR_MODEL_LABEL" ]; then
    echo "ERROR: draft PR remains open at $PR_URL, but the tier-order table gives roster entry '$MATCHED_AUTHOR_MODEL' no model label in repository '$PR_REPO'." >&2
    exit 1
  fi
  if ! gh pr edit "$PR_URL" --add-label "$PR_MODEL_LABEL"; then
    echo "ERROR: draft PR remains open at $PR_URL, but could not add model label '$PR_MODEL_LABEL' in repository '$PR_REPO'." >&2
    exit 1
  fi
  echo "  model label: $PR_MODEL_LABEL"
  if [ "$DIRECTOR_HANDOFF" -eq 1 ]; then
    # Director checks the author's own session record, the checkout and the published commit.
    if ! deno task --config "$SIGNING_SCRIPT_DIR/../deno.json" director release-draft \
      "$PR_REPO" "${PR_URL##*/}"; then
      echo "ERROR: the draft is open at $PR_URL, but it was not released to Director." >&2
      exit 1
    fi
  fi
  echo "Josh reviews the diff and flips draft -> ready on GitHub."
fi
