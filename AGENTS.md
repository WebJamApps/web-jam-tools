# Agent Instructions for WebJamApps

This file contains instructions and context for every AI agent (Claude Code, agy/Antigravity, and
any other assistant) working in this workspace.

## Cross-AI hard rules

The cross-AI hard rules that bind every agent on every surface are NOT duplicated here. They live in
exactly one file: `docs/cross-ai-rules.md` in the **`web-jam-tools` repository**, which normally
sits alongside this repository — `../web-jam-tools/docs/cross-ai-rules.md`, and on Josh's laptop
`/home/joshua/WebJamApps/web-jam-tools/docs/cross-ai-rules.md`.

Read that file before acting. If you cannot find it, STOP and say so — do not proceed without the
rules and do not reconstruct them from memory or from this file.

## Read also

- [docs/ai-team-playbook.md](docs/ai-team-playbook.md) — the current AI team, what each tier is best
  at, tier order across model labels, how work hands off, and where Josh approves.
- [docs/cross-ai-rules.md](docs/cross-ai-rules.md) — cross-AI operational rules (voice rules, file
  placement, protected files, canonical task queues, memory hygiene) that apply to every AI on the
  team. The **FE/BE COUPLING** rules (backward-compat/expand-contract for shared BE/FE contracts,
  the `FE-couples:`/`Coupling-override:` conventions) now live in `skills/draft-pr/SKILL.md` — read
  them before shipping a front-end half of coupled work.
- [docs/playwright-mcp.md](docs/playwright-mcp.md) — setup and operational guidelines for using
  Playwright MCP server (`@playwright/mcp`) to debug production websites.
- [docs/agy-hooks.md](docs/agy-hooks.md) — the agy (Antigravity/Flash) PreToolUse/PostToolUse hook
  contract as measured, the translation shim that makes hooks actually enforce there, and the
  Antigravity Gmail MCP setup + send/delete fence built on top of it.

## Workspace Overview

- **Root Directory:** `/home/joshua/WebJamApps`
- **Primary Projects:** JaMmusic, AppersonAuto, CollegeLutheran, web-jam-back, WebJamPg, etc.
- **Tools Repo:** `web-jam-tools` (this repository)

> **Moved to the Obsidian vault (2026-11-05):** Coding lessons (hooks, tests, CLIs, parsers, installers, venue mining) now live word for word in `~/Dropbox/web-jam-llms/rules-vault/web-jam-tools-AGENTS.md`. Read it before working in that area.

## Collaboration Rules

- For invoked tasks and stale setup blocker wording, read
  [docs/rules/work-issue.md](docs/rules/work-issue.md) before stopping for another confirmation.
- For accounting and `rustledger` installer/test conventions, read
  [docs/rules/accounting.md](docs/rules/accounting.md).

1. **Rclone Mount:** Google Drive is mounted at `~/gdrive` via a systemd user service
   (`rclone-gdrive.service`).
2. **Coding Standards:** Refer to individual project `AGENTS.md`/`CLAUDE.md` files (if present) for
   specific technology stacks.
3. **Repository Purpose:** `web-jam-tools` serves as a central hub for shared configurations,
   documentation of system setups, and general workspace memory.
4. **No Merging to DEV:** AI agents are **NOT** allowed to merge PR changes to the `dev` or `main`
   branches. The user acts as the mandatory human-in-the-loop reviewer and is responsible for all
   merges.
5. **Mandatory Isolated Worktrees & Clean Local Dev Discipline:** In `web-jam-tools`, all task work,
   bug fixes, investigation repros, and file edits MUST be performed strictly inside an isolated git
   worktree (e.g. `/tmp/agy-worktrees/...` or `.claude/worktrees/...`). Agents are STRICTLY
   FORBIDDEN from editing files, staging changes, creating branches, committing, or leaving
   uncommitted edits directly in the main clone (`/home/joshua/WebJamApps/web-jam-tools`). The main
   local clone for `web-jam-tools` MUST always remain checked out on `dev` with a clean working tree
   (note: this rule is specific to `web-jam-tools` and differs from UI projects).
20. **Gate 1 Candidate Filtering & Approval Set Integrity:**
    - **Fail-Closed on Unmatched or Partially Unmatched Venue Filters:** When filtering candidates
      by explicit venue names or IDs (e.g. `--venues`), if the filter matches zero eligible
      candidates OR contains any unmatched entries (partial mismatch), the process must immediately
      fail closed and abort without writing an approval record, reporting the specific unmatched
      entries. It must never silently fall back to approving the entire candidate pool or record an
      under-approved subset where the user believed they approved every named venue.
    - **No Silent Approval Overwrites (D-54):** Because backend batch approval endpoints upsert on
      batchId/weekend, recording Gate 1 approval classifies the requested venue set against the
      stored one and never simply overwrites it. A set that keeps every stored venue and adds others
      is a **widening**: it is re-recorded as a whole, with the stored set printed beside the new
      one before writing, and dispatch then reaches only the approved venues carrying no outreach
      record for that weekend, so a widening never re-mails an already-pitched venue. A set that
      **removes or replaces** a stored venue is refused outright and nothing is recorded. A re-run
      with the identical venue set remains a harmless no-op. No flag overrides this; there is no
      `--re-record`.
    - **Fail Closed When Prior-Approval State Cannot Be Read (D-54):** The re-record classification
      above depends on a network lookup, so its third outcome is specified: when that lookup cannot
      determine whether a prior approval exists — a non-2xx status, an unparseable body, an expired
      token, or a dropped connection — the command must **refuse** and make no POST. Only a genuine
      HTTP 404 may be read as "no approval exists". A lookup that returned nothing and a lookup that
      could not run are indistinguishable to the caller, and treating the second as the first would
      silently replace a vetted approval through the backend's upsert on the weekend key.
    - **Never Synthesize or Fabricate Approved Entities:** Never fabricate or synthesize candidate
      records (e.g. `{ _id, name: _id }`) from unmatched command-line arguments to bypass
      candidate-set membership. Every approved entity in an authoritative gate must verifiably
      originate from the vetted candidate set and satisfy all eligibility criteria (valid ID, active
      booking email, and no spacing/hold exclusions).
    - **Align Eligibility Predicates Across Approval Gates:** The candidate eligibility predicate
      used at Gate 1 (`c._id && c.email && !c.isExcluded`) must strictly match the predicate
      enforced at Gate 2 and dispatch, so that recorded approvals never diverge from dispatchable
      sets.
26. **Folding `/learn` Rule Updates into Area Rules Files and the Same Feature Branch & PR:** When
    instructed to run `/learn` (or when folding lessons learned into rules during task work or PR
    reviews), run `/learn` if available. When `/learn` writes lessons into the repository's rules
    file, move each lesson that applies to one area, word for word, into that area's rules file
    (`docs/rules/<area>.md`), creating the file and its pointer line when the area has none; a
    lesson that applies everywhere stays in the rules file (`AGENTS.md`). The resulting updates must
    be committed directly onto the active feature branch and included in the same PR (e.g. `chore:
    fold /learn updates into rules`) and pushed up together with the work. Never open a separate PR,
    never defer updating rules to a follow-up step, and never leave rule updates unpushed or waiting
    for a post-merge step on `dev`.
27. **Close Stdin (`< /dev/null`) When Running `deno task test` / `deno test` in Agent PTY Sessions:**
    Unit tests that exercise interactive confirmation prompts (e.g. `venue-tag` tests calling
    `prompt(...)` to verify absent/EOF confirmation behavior) block indefinitely when invoked from
    an agent command runner that attaches an open PTY/stdin. Always redirect stdin from `/dev/null`
    (`deno task test < /dev/null` or `deno test ... < /dev/null`) so `prompt()` immediately receives
    EOF instead of hanging the test run.
28. **Read Target Worktree `AGENTS.md` Upon Entering `REPO_DIR`:** Sessions launched from
    `/home/joshua` (such as agy) load `~/.agents/AGENTS.md`, which can be stale or truncated; read
    the target worktree's `AGENTS.md` after setup rather than relying on the home-directory copy.
29. **Agy Signing Identity & Test Isolation:**
    Agy signing (`handle-agy-tasks.sh`, `deno task push`, `deno task post-pr-comment`,
    `deno task post-pr-review`, `deno task running-model`) verifies the calling conversation's
    private identity record (`hooks/lib/agy_identity.ts`, `~/.claude/state/agy-identities/<conversationId>.json`)
    rather than `/tmp/agy-hook-invocations.jsonl` — see "Signing from agy’s model record" in
    `publications/model-tier-order-1.32.0.md` and "The agy conversation record" in
    `~/Dropbox/web-jam-llms/AI_Misbehaves/hooks-design-2026-09-15.md` (no manual log
    deletion is needed). Always
    run `deno task test` / `deno task coverage:check` with `AGY_HOOK_RECORD_PATH=off` in agy
    sessions to avoid appending synthetic hook-test entries to `/tmp/agy-hook-invocations.jsonl`.

## Opening pull requests (all WebJamApps repos)

Open every PR through the `draft-pr` skill (`skills/draft-pr/SKILL.md`), never `gh pr create`
directly. It covers the script, its flags and PR body formatting.

### PR version-bump convention

PRs in this repo do not bump `deno.json`'s `"version"`: leave it untouched on PR branches. Nothing
at runtime reads it, and CI has no version-bump step here. The one-bump-per-PR rule applies to
`package.json` in the active Node repositories, whose CI runs "Version bump check (PR branches
only)". When invoking `create-draft-pr.sh`, pass multi-line or
rich markdown values using `--summary-file`, `--test-plan-file`, and `--test-evidence-file` pointing
to temporary files in /tmp/ (e.g. /tmp/pr-summary.md) — never create scratch files or scratch/
directories inside the repo to prevent shell argument escaping or flattening issues.

## CI gate (web-jam-tools)

Every PR runs a CircleCI **quality + security gate** (`.circleci/config.yml`), required-green on
`dev` via branch protection. Run the **same checks locally before pushing** — "green locally" ==
"green in CI":

```
deno task check      # type check
deno task lint
deno task fmt:check   # formatting (deno task fmt to auto-fix)
deno task test < /dev/null  # unit tests (redirect stdin so prompt() tests do not hang on open PTYs)
deno task audit       # Trivy: dependency CVEs (HIGH/CRITICAL fail) + secret scan
deno task sast        # Semgrep: static analysis of src/
```

**Before pushing:** run `deno task fmt` to auto-fix any formatting issues. A local pre-push hook
(`fmt-push-guard.sh`) blocks pushes with unformatted files; this line is an advisory backup.

`audit` and `sast` run via **Docker** (so they're identical locally and in CI) — Docker must be
available. `audit` bridges Deno's npm deps to a `package-lock.json` (Trivy can't read `deno.lock`);
JSR deps are not covered. SAST findings are **refactored, not suppressed**.

## Quota & Token Hygiene

- **Model Tier Order** follows [the published ranking](publications/model-tier-order-1.32.0.md#the-tier-order) and
  [triage table](publications/model-tier-order-1.32.0.md#triage-which-label-an-issue-gets).
  Automatic reviewer selection follows “How the order is used”, item 3, in
  `~/WebJamApps/web-jam-tools/publications/model-tier-order-1.32.0.md`.
  - **Subagent PR Author Accuracy:** When delegating execution tasks down to a subagent, instruct
    the subagent to pass `--author` matching its actual model tier (e.g.
    `--author "Claude Code — Haiku 5.5"` for Haiku subagents) when calling `create-draft-pr.sh`.

## System Setup

- **OS:** Ubuntu
- **Node.js:** v24.18.1 (LTS)
- **Rclone:** Configured for Google Drive (`gdrive:`)
- **Persistence:** Systemd user services managed via `systemctl --user`

## API Integrations

The status of Google Drive/Docs/Sheets/Slides/Calendar/Tasks/Gmail integrations available to AI
assistants is tracked privately, NOT in this public repo:
`~/Dropbox/web-jam-llms/Access_Controls/api-integrations-2026-07-31.md`. Update that file (and the
dated note in Drive `My Drive / GEMINI / API_Integration_Status_*.md`) when integration state
changes. If you cannot read that path, STOP and say so rather than guessing.

## Production Monitoring

Uptime monitoring targets, alerting and schedules: [docs/uptime-monitoring.md](docs/uptime-monitoring.md).

## Deno Deploy CLI & Runtime Rules

Read the Deno Deploy CLI and runtime rules in [docs/uptime-monitoring.md](docs/uptime-monitoring.md)
("Deno Deploy CLI & Runtime Rules") before running `deno deploy` or changing a deployed entrypoint.

## Language & Runtime Standardization

- **Language & Runtime Standardization**: All helper scripts, hooks, tools, and utilities in
  `web-jam-tools` (and TypeScript repos) must be written in Deno/TypeScript. Do NOT introduce Python
  scripts; prefer Deno/TypeScript for all workspace helpers and hook parsers.
- **Agent PRs Must Never Auto-Close `Josh`-Labeled Issues**: Issues labeled `Josh` represent manual
  human steps, verification runs, and runbook tasks that no agent can perform or close. Automated
  agent pull requests must never generate `Closes #N` targeting an issue labeled `Josh`. When
  branching from or contributing fixes/tooling discovered during a manual verification task, always
  pass `--part-of` (or `--no-close`) to `create-draft-pr.sh` so the issue remains open for human
  verification. Furthermore, safety-critical guards inspecting issue metadata must fail closed: if
  fetching issue labels or attributes fails (due to API error, rate limit, or network blip), the
  script must treat the query failure as a blocking error rather than swallowing stderr with
  `|| true` and falling open.
## Batch Email & Outreach Dispatch Safety

- **Batch Email & Outreach Dispatch Safety**: When implementing real outbound email or batch
  outreach commands (like `--send`), always provide explicit recipient filtering/exclusion options
  (`--venues`, `--skip`) so the user can selectively dispatch only approved candidates, ensuring
  code strictly supports the human-approval safety guarantees described in skill documentation.
- **Non-Interactive Command Execution (Avoid Stdin Hangs)**: When running test suites or CLI tools
  in background shells (`deno task test`, installers), close stdin (`< /dev/null`) or pass
  non-interactive flags unless input is expected. Always set a short timer or check stalled
  background tasks promptly with `manage_task` rather than hanging silently on a prompt.
- **`gh api --jq` Nullable Scalar Output**: `gh api --jq '.field'` prints an empty line (`\n`),
  not `"null"`, when a scalar field is JSON `null`. Wrap nullable fields in `{field}` or pipe
  through `| tojson` so real `null` stays distinct from empty or truncated stdout, and make test
  fakes emit the exact wire format `gh` prints.
- **Isolate Session Env Vars Inside Tests Rather Than Documenting Workarounds:** Never document
  a test-isolation bug as a standing `env -u` rule; clear ambient session variables
  (`AGY_CONVERSATION_ID`, `AGY_MODEL_NAME`, `AGY_TRANSCRIPT_PATH`, `AGY_HOOK_RECORD_PATH`,
  `CODEX_THREAD_ID`, `CLAUDE_CODE_SESSION_ID`) in both spawned test subprocesses and in-process
  signing defaults (`signing: { env: () => undefined }`).
- **Stub External CLIs on `PATH` in `--allow-run=<bin>` Subprocess Tests:** CircleCI's `cimg/node`
  gate container does not install host CLIs like `gh`, causing `deno run --allow-run=gh` to emit
  `Info Failed to resolve 'gh' for allow-run: cannot find binary path` to stderr and break clean
  stderr assertions (`assertEquals(stderr, "")`). Subprocess tests using scoped `--allow-run=<bin>`
  must prepend a temporary directory with an executable fail-closed stub `<bin>` to `PATH` when
  mocking via environment variables.
- **Avoid Uninstalled Host Interpreters (`python3`, `which`) in Test CLI Stubs:** CircleCI's
  `cimg/node` container does not guarantee `python3` or `which`, and host global git hooks can
  break `git init` under a minimal `PATH`. Pre-write JSON fixtures in TypeScript and serve them
  via POSIX `#!/bin/sh` + `cat` (or invoke `Deno.execPath()`), resolve host binaries via
  `/bin/sh -c 'command -v <bin>'`, and pass `-c core.hooksPath=/dev/null` when initializing
  temporary fixture git repositories.

## Hook Guards & Verifier Discipline

- **Command Working Directory Precedence on Codex**: Shell guards parsing PreToolUse payloads must
  honor command-level working directory fields (`tool_input.cwd`, `tool_input.Cwd`,
  `tool_input.workdir`) ahead of top-level session `cwd`. Three-surface Codex fixtures must keep
  session `cwd` and `tool_input.workdir` distinct so precedence regressions are caught.
- **Cross-Worktree Verification & Read-Failure Exit Codes**: Live hook `--check` runs from a linked
  review worktree (without `--force`) must verify symlinks and machine-local paths against the
  primary checkout (`git rev-parse --git-common-dir`) while comparing file contents with the
  reviewed worktree. Helper mergers invoked in `--check` mode must return distinct exit codes for
  read/parse errors (`2`) versus drift (`1`) so unreadable or malformed files are never classified
  as drift.
- **Runtime Dependency Discovery & Scoped `deno.json` Comparison**: Dependency verifiers scanning
  shell scripts must resolve directory variables (`$SCRIPT_DIR/...`, `$HOOK_DIR/...`, and
  `dirname`-derived vars) by evaluating the complete literal directory operand (preserving both
  parent traversals like `$(dirname ...)/..` and child components like `"$REPO_DIR/scripts"`),
  distinguishing plain `BASH_SOURCE[0]` (link directory) from canonicalized `readlink -f`/`realpath`
  forms (canonical symlink target directory) for in-checkout symlinks, and giving recognized
  directory assignments precedence over variable-name fallbacks; reuse `stripHeredocs` from
  `hooks/lib/normalize_command.ts` so data heredocs are skipped while interpreter-executed heredocs
  (`bash <<EOF`, `cat <<EOF | bash`, `source /dev/stdin <<EOF`, etc.) remain in scope for dependency
  discovery; skip `echo`/`printf`/`console.*` prose when matching `deno task` calls; and compare
  `deno.json` semantically (reachable task definitions plus execution-affecting keys such as
  `imports` and `compilerOptions`) rather than byte-comparing the whole file—intercepting
  `deno.json` inside the file-add helper so TypeScript `new URL("../../deno.json", ...)` references
  cannot re-inject it into raw byte comparisons.

## Director Guard & Rollback Discipline

- **Preserve Verified Live Observations on Rollback & Fail Closed Across Sibling Launch Paths**:
  When rolling back a refused launch or mutation to a pre-operation snapshot (`unused`), copy any
  newly verified live observations (such as reopened PR readings and their observation timestamp)
  onto the rollback record so a subsequent claim cannot act on stale closed state without another
  refresh. Likewise, allowance-claim guards (`requireSameClaim`) must never treat an absent
  reservation/claim pair as valid when an allowance is required, and post-save rechecks for
  skipped allowances with unknown reset times (`endUnknown`) must be enforced fail-closed across
  every sibling launch path (CLI, wrapper, and native handoff).
- **Shared Publication Resolution by Owner (Versioned and Plain Filenames)**: For shared
  publications (`publications/<owner>.md` or `publications/<owner>-<version>.md`), verify the
  original recorded merge commit as provenance and then resolve the owner to its single current
  `100644` blob on `refs/heads/dev` (failing closed when zero or multiple files match). Match
  drafts (`checkedSkillDraft`), outgoing commit history (`checkMoveHistory`), and issue citations
  by shared owner across both plain and versioned filename forms so version bumps or moves to plain
  filenames neither break tooling nor bypass private-material screening. Remap earlier public paths
  for the same verified shared owner in in-memory run snapshots and revision histories
  (`mapPublishedRevisions`) without altering fingerprints so existing design runs span renames
  cleanly while still flagging unrecorded edits, and tokenize issue-body publication references as
  complete filenames with trailing prose punctuation stripped (`[.,;:!?]+$`) consistently with
  `designPathsInBody` — keeping underscores inside path tokens and unwrapping `*`/`_` emphasis only
  when matching delimiters wrap the entire reference — so `;`, `:`, `?`, `!` never drop a path and
  `.md.bak`, `.md_backup`, or `old_publications/` never match `.md` while underscored `$HOME` paths
  stay intact.

