---
name: work-issue
description: Start a model-labeled coding task by fetching the GitHub issue, setting up a fresh branch off dev, and implementing it in that repository. Use when starting work on a GitHub issue, picking the next task, or when told to work on an issue or start the next task.
metadata:
  version: v3
  publisher: josh
aliases:
  - next
---

# /work-issue — run a model-labeled coding task (Claude Code, Antigravity & Codex)

This skill is installed across all agent surfaces (Claude Code, Antigravity/agy, Codex) and model tiers in the canonical vocabulary. It delegates the deterministic setup (issue fetch + git branching) to a
shell script, then you (the agent) do the actual coding inside this same session.
Dispatch is always against a concrete GitHub issue (web-jam-tools#249 removed the
older stateful queue-file mode). There are two ways to arrive at that issue:

- **`/work-issue Repo#123`** (named mode) — the issue is given explicitly (invoked as `$work-issue Repo#123` on Codex). Read the GitHub issue's model labels under the tier-order design (see "Model Label Check & Approval") to determine agent delegation or session execution (valid across Claude Code, Antigravity, and Codex), then run the pre-checks below before "## Steps".
- **`/work-issue`** (no argument, auto-pick mode) — read-only resolve the next
  actionable issue from `~/Dropbox/web-jam-llms/haiku-issues.md` (when invoked via Claude Code / Haiku), then hand off
  to the same flow below. Under Antigravity (Flash / agy) and Codex there is no worklist: stop and ask Josh to name an issue. See "## No-argument mode" first.

**Whichever route got you here, three pre-checks run before any branch is created or any code is
written**, and they run for a named issue and an auto-picked one alike:

1. **"## Epics — resolve to a child"** — an epic is a container with no diff of its own; it resolves
   to its startable children for Josh to pick from.
2. **"## Blocked-drift check"** — an issue carrying the `Blocked` label despite having 0 open native blockers and no external marker has drifted; stop and report rather than silently proceeding or assuming blocked.
3. **"## Design-sync check"** — an issue that contradicts the requirements document it cites is
   defective, and working it bakes the defect into a PR. Stop and report instead.

## Triggers & Aliases
- Primary Command: `/work-issue`
- Preserved Aliases: `next`, `next task`, `start the next task`, `work-issue`

## Model Label Check & Approval

The lane sets and working-model tracking follow
`~/Dropbox/web-jam-llms/Token_Savings/model-tier-order-design-2026-10-02.md`,
"How the order is used" and "Issue labels follow the working model".

1. Read the issue’s known model labels and determine the actual executing model. Use "How the
   order is used" in the tier-order design above for the eligible coding lanes and Josh’s choice
   of Fable. Multiple labels within a lane add no restriction and require no override question
   or model switch. Unknown labels grant no eligibility.
2. Execute directly in an eligible current session. Claude Code may delegate to an eligible
   labeled tier; an eligible Codex session works directly. Sonnet work selected within agy stays
   in agy: use the second-process mechanism in the design, never an Anthropic-billed Claude Code
   helper. Keep every surface’s existing approval and helper-ancestry checks.
3. Setup records the actual working model before creating or resuming a branch. Run
   `~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --setup-only <Repo>#<num>` on agy or
   Codex, or
   `~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --setup-only --author "Claude Code — <model>" <Repo>#<num>`
   on Claude Code (flags work before or after `<Repo>#<num>`). Codex and agy resolve their recorded session/conversation
   identity and omit `--author`; typed authors and launcher display names never override those
   records. Setup replaces
   model labels with that author’s single label through `deno task edit-issue`, preserves all
   non-model labels, and reads the result back. An unreadable or failed edit stops before branch
   creation and names the issue. Do not retain the earlier model labels after work starts.
   When the issue carries model labels from more than one lane, setup follows "Claiming an
   existing mixed-lane issue" in the tier-order design: if the executing model's own label is
   there, setup claims the issue with no question to Josh; if not, it refuses like any other
   lane mismatch below.

   Outside the executing model’s eligible lane, ask Josh before overruling the issue labels.
   After his explicit approval, use `deno task edit-issue --repo WebJamApps/<Repo> --issue <num>`
   with `--remove-label` for each old model label and `--add-label` for the approved model,
   preserving all other labels, then rerun setup. Never use raw `gh issue edit`.
4. **Ensure author alignment**: Ensure the final `--author` passed to `create-draft-pr.sh` strictly matches the executing model tier (e.g., `--author "agy — Gemini Hydrogen"` for Hydrogen sessions or `--author "Claude Code — Haiku 5.5"` for Haiku on Claude Code). On Codex, read `payload.model` from the latest `turn_context` entry in this session's rollout JSONL under `~/.codex/sessions/`; identify this session by the `session_meta` ID, rather than selecting another session's newest file or the default model in `config.toml`. Find that model's accepted display spelling in `ROSTER` in `scripts/create-draft-pr.sh`, then validate it with `~/WebJamApps/web-jam-tools/scripts/create-draft-pr.sh --check-author "Codex — <roster spelling>"` before passing the same value in `--author`. Do not pass the raw API slug as the display name or substitute another model if the roster probe refuses it.

## Startability test

For routine recovery from stale issue-body blocker wording and authorization supplied by the first
invocation, follow [docs/rules/work-issue.md](../../docs/rules/work-issue.md). This applies before setup
and when setup refuses that wording; the separate stale `Blocked` label and design-conflict checks
below retain their explicit approval gates.

An issue `<Repo>#<num>` is **startable** when it passes all four checks below:

1. **Still open**:
   ```bash
   gh issue view <num> --repo WebJamApps/<Repo> --json state -q .state
   ```
   returns `OPEN`. (Skips anything closed or merged.)

2. **Not blocked (native dependencies are the single source of truth)**:
   - **Native dependencies**: Query `blocked_by` dependencies via API:
     ```bash
     gh api repos/WebJamApps/<Repo>/issues/<num>/dependencies/blocked_by \
       --jq '.[] | select(.state == "open") | "\(.repository.full_name)#\(.number) \(.state) — \(.title)"'
     ```
     Native dependencies are the canonical and single source of truth for issue-to-issue blocking. Every native `blocked_by` dependency must be CLOSED (the query above returns no output). If any native blocker is OPEN, the task is **blocked by `<repo#number "title">`**.
   - **External non-issue prerequisites**: Check for external non-issue blocker markers in the body or the `Blocked` label for non-issue prerequisites (e.g. assets, vendor delays, manual credentials). If a prerequisite issue is cited in the body without a native link, verify its state (`gh issue view <n> --repo WebJamApps/<Repo> --json state -q .state`) returns `CLOSED`.
   - **Precedence & startability rule**: Native dependencies govern issue blocking without expecting or requiring the `Blocked` label. If open native blockers are 0 and no external body marker exists, the issue is startable immediately without checking or demanding the `Blocked` label. If the `Blocked` label is present with 0 open native blockers and no external marker, it is treated as a stale `Blocked` label (blocked drift) — see **Blocked-drift check** below.
   - If any native blocker or external prerequisite is OPEN / un-met, the issue is **blocked by `<repo#number "title">`** or by the external blocker reason.

3. **Not already in flight (with resume carve-out for fix-bucket PRs)**:
   - Check if an OPEN PR references it:
     ```bash
     gh pr list --repo WebJamApps/<Repo> --state open --json headRefName,body,reviews,commits,statusCheckRollup \
       --jq '.[] | select((.body // "") | test("(?i)(closes|part of)\\s+(?:(?:WebJamApps/)?<Repo>)?#<num>([^0-9]|$)"))'
     ```
   - **Fix-bucket resume carve-out**: If an OPEN PR exists for this issue, check whether it belongs to the **fix bucket** — having changes requested (one or more Must Fix items in its current automated review) or failing CI checks (`statusCheckRollup` has failures/errors). If so, the skill proceeds in **resume mode** rather than stopping:
     - No new branch is cut off `dev`.
     - It relies on the resume mechanism in `scripts/handle-agy-tasks.sh` (which auto-detects an existing branch or open PR for the issue and resumes the PR's head branch).
   - **Awaiting review (non-startable)**: If the OPEN PR is merely awaiting review (green CI with no review, or a clean approved review), the issue remains **non-startable** ("already in flight"). Stop and report that PR review or merge is pending.
   - For net-new issues with no open PR, verify no dispatch branch exists for it locally or on remote (`agy/<num>-*` from headless dispatch, `gemini/<num>-*` from interactive agy):
     ```bash
     git -C ~/WebJamApps/<Repo> for-each-ref --format='%(refname:short)' \
       "refs/heads/agy/<num>-*" "refs/heads/gemini/<num>-*"
     git -C ~/WebJamApps/<Repo> ls-remote --heads origin \
       "agy/<num>-*" "gemini/<num>-*"
     ```
     returns nothing (unless in resume mode for an existing branch).

4. **Not already done (completion detection & post-merge validation)**:
   - **Signal 1 (Merged or closed PR)**: Query for merged or closed PRs whose body references the issue with `Closes` or `Part of`:
     ```bash
     gh pr list --repo WebJamApps/<Repo> --state merged --json headRefName,body \
       --jq '.[] | select((.body // "") | test("(?i)(closes|part of)\\s+(?:(?:WebJamApps/)?<Repo>)?#<num>([^0-9]|$)")) | .headRefName'
     ```
     Matches bare `Closes`/`Part of #<num>`, `Part of <Repo>#<num>`, and `Part of WebJamApps/<Repo>#<num>` (scoped to `<Repo>` to prevent cross-repo false positives). If a merged or closed PR already addressed the issue, the issue is **appears already done: verify and close** (not startable for new branch or PR creation).
   - **Signal 2 (Concrete mechanically checkable end state)**: When the issue's acceptance criteria name a concrete, mechanically checkable end state — a filesystem path that must exist or must not exist (e.g. `test -d /path` or `test -f /path`), or a deterministic command whose exit status decides the matter — verify that state directly.
     - *Priority for `Josh`-labeled manual steps*: `Josh`-labeled manual steps never produce a PR, so Signal 1 can never detect them. Prioritize checking their concrete end states directly (e.g. verifying an obsolete backup directory was deleted).
     - *Bounded scope*: Only mechanically checkable criteria are verified directly. Do not attempt open-ended verification of arbitrary prose criteria, keeping check costs flat.
   - If either signal indicates completion, the issue is classified as **appears already done: verify and close** (no new branch or PR is cut off `dev`). Instead, execute the post-merge validation step below across Claude Code, agy/Antigravity, and Codex.
   - **Post-merge acceptance criteria validation (Three outcomes)**:
     When an issue is detected as already implemented, validate each of its acceptance criteria against `dev` and local state (running the issue's `## How to test locally` commands, symlink/registration checks, and concrete end-state checks):
     - *Non-mutating verification bounds*: Only deterministic, non-mutating validation commands are executed (e.g. `deno check`, `deno test`, `deno task lint`, `git status`, or inspecting filesystem paths). The agent must NEVER execute commands with external side-effects (no `git push`, no deleting branches, no sending network writes, emails, or modifying database records). Any acceptance criterion requiring external mutations, live production side-effects, or subjective prose-only verification that cannot be verified locally without side-effects falls to **Outcome 3** (unable to determine) and remains unchecked for human review.
     - **Outcome 1 (All acceptance criteria pass validation):** When every acceptance criterion is verified against `dev` and local state, the agent:
       1. Updates the issue body to check off all verified AC checkboxes (`- [ ]` → `- [x]`) using:
          ```bash
          deno task edit-issue --repo WebJamApps/<Repo> --issue <num> --body-file <path> --author "<tool — model>"
          ```
          (where `<tool — model>` matches the active agent identity, e.g. `agy — Gemini Flash`, updating the `🤖 Authored by` footer; outside Codex, `--author` is required when replacing the body).
       2. Posts a structured validation comment with the concrete verification receipts using:
          ```bash
          deno task post-issue-comment --repo WebJamApps/<Repo> --issue <num> --body-file <path>
          ```
       3. Stops and leaves the issue for Josh to review and close.
     - **Outcome 2 (One or more acceptance criteria fail validation):** When any acceptance criterion does not hold, the agent refuses to check off the failing criterion (`- [ ]` remains unchecked), reports the failing criterion and receipts in chat, and stops without closing the issue.
     - **Outcome 3 (Unable to determine whether an acceptance criterion holds):** When a verification check errors, times out, or cannot read the required state, the agent **refuses** (fails closed on validation): leaves that criterion's checkbox unchecked (`- [ ]`), reports what could not be verified, and does not claim validation passed.
   - **Hard safety bounds on completion detection**:
     - **Never close an issue autonomously:** Agents are strictly forbidden from running `gh issue close` autonomously without Josh's explicit authorization in chat naming the specific issue (`gh issue close` remains human-gated per `docs/cross-ai-rules.md`).
     - **No label or worklist edits:** The agent never edits labels (`gh issue edit --add-label` / `--remove-label`) and never writes to `haiku-issues.md` (or any other worklist file) during completion detection.

## No-argument mode — auto-pick worklist based on agent surface

Use this when the user types `/work-issue` with no argument, or says "work-issue" / "next" /
"next task" / "start the next task" without naming an issue.

Determine which worklist file to read based on your agent surface:
- **Claude Code (Haiku session)**: Read `~/Dropbox/web-jam-llms/haiku-issues.md`.
- **Antigravity (Flash / agy session)**: There is no worklist. Stop and tell Josh: "Name an issue: `/work-issue <Repo>#<issue-num>`." Do not improvise a substitute list.
- **Codex ($work-issue session)**: There is no Codex worklist. Stop and tell Josh: "There is no Codex worklist file. Name an issue directly: `$work-issue <Repo>#<number>`." Codex has no to-do file per this Epic's design decision; do not improvise a substitute list, and do not attempt to read `haiku-issues.md` or `flash-issues.md`.

This mode is **read-only** against the target worklist file — never edit
that file. It only resolves a concrete `Repo#num`, then continues at step 1 of
"## Steps" below exactly as if that issue had been named — everything from
there on (setup, model selection, coding, PR) is identical and unmodified.

### Resolution steps

1. Select the target worklist file based on the active agent surface:
   - When running under **Claude Code** (Haiku), select `~/Dropbox/web-jam-llms/haiku-issues.md`.
   - When running under **Antigravity** (Flash / agy), there is no worklist: stop and tell Josh to name an issue (`/work-issue <Repo>#<issue-num>`).
   - When running under **Codex**, there is no worklist: stop and answer that there is no Codex worklist file and ask Josh to name an issue directly (`$work-issue <Repo>#<number>`), per this Epic's design decision that Codex has no to-do file. Do not attempt to read `haiku-issues.md` or `flash-issues.md`.
   Read the selected worklist file. If it's missing, empty, or has no numbered items, stop and tell Josh: "<filename> is missing/empty — run the corresponding worklist skill first." Do not improvise a substitute list.
2. Parse **only** the numbered runnable list at the top of the file — the
   `N. [Repo#num](...) — title (Model)` lines that appear **above** the
   `## Blocked` heading. Ignore the `## Blocked` and `## Needs Josh's review`
   sections (and anything else) entirely. Extract, in file order, each line's
   `Repo` and issue `num`.
3. Walk the extracted list top-to-bottom. For each `Repo#num`, evaluate it using the **Startability test** above and pick the **first** one that is startable (still open, not blocked by any open native or body prerequisite, not already in flight, and not already done).

   Skip any item that is closed, blocked by an open dependency, already in flight, or appears already done, and move to the next line.
4. If a candidate passes, that is the pick. Resolve it to `Repo#num` and continue to the pre-checks (Blocked-drift check and Design-sync check) and step 1 of "## Steps" below — i.e. run `~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --setup-only <Repo>#<num>` and follow steps 2 onward exactly as written for the named-issue flow.
5. If you reach the end of the list with no candidate passing (every item is closed, blocked, already in flight, or appears already done), stop and tell Josh: "every item in <filename>'s runnable list is closed, blocked, already in flight, or appears already done — re-run the corresponding worklist skill to refresh it." Do not improvise a substitute list, and do not fall back to the Blocked or Needs-review sections.

Never write to the worklist file (`haiku-issues.md`) in this mode — it is read-only input.

## Epics — resolve to a child, never implement the epic itself

Run this **before** anything else, as soon as an issue is named.

```bash
gh issue view <num> --repo WebJamApps/<Repo> --json title,body --jq .title
gh api repos/WebJamApps/<Repo>/issues/<num> --jq '.type.name // "none"'
```

If the native issue type is **`Epic`**, do NOT set up a branch and do NOT try to implement it. An
epic is a container: it has no diff of its own and closes only when its children close. Instead:

1. **Run the design-sync check below against the EPIC ITSELF, first.** An epic drifts from its
   requirements document exactly as a child does, and it drifts worse: it is long-lived, it is where
   people read for context, and nothing forces anyone back to it once the children are filed. This
   is not hypothetical — on 2026-08-13 an epic was found still describing its mechanism as
   undecided and its key measurement as unperformed, a day after both were settled in the document,
   while every one of its children was in sync. Checking only children would have missed it.
   If the epic is out of sync, stop and report before listing anything.
3. List its children and their state:

   ```bash
   gh api repos/WebJamApps/<Repo>/issues/<num>/sub_issues \
     --jq '.[] | "\(.number)\t\(.state)\t[\(.labels | map(.name) | join(","))]\t\(.title)"'
   ```

4. For each OPEN child, work out its status using the **Startability test** above:
   - Check native `blocked_by` dependencies and external body markers.
   - Check if an open PR or dispatch branch exists.
   - Check if the child appears already done (via merged PR or concrete mechanically checkable acceptance criteria).
   - (Remember: native dependencies govern issue blocking; the `Blocked` label is not required for issue dependencies and does not veto startability if all native blockers are closed and no external blocker exists.)
5. Report the children to Josh as a numbered list, marking each:
   - **startable** (or **startable (blocked drift: carries stale Blocked label with 0 open blockers)**),
   - **blocked by `<repo#number "title">`** (if any native blocker is OPEN, or external prerequisite is un-met),
   - **already in flight** (if an open PR or dispatch branch exists), or
   - **appears already done: verify and close** (if a merged PR references it or concrete acceptance criteria are already satisfied).
   Cite every issue as `repo#number "title"` — a bare number is unusable.
6. **Stop and let Josh choose which child to work.** Do not auto-pick, and never pick more than one:
   sibling children of one epic frequently touch the same repo, and two agents in one repo collide.
7. Once he names a child, restart this skill from the top with that child as the target. The
   pre-checks (Blocked-drift check and Design-sync check) run again, this time against the child — the epic passing does not vouch for its children, and a child passing does not vouch for the epic. Both are checked, always.

If the type is anything other than `Epic`, continue.

## Blocked-drift check — run BEFORE working the issue

Native dependencies are the single source of truth for issue blockers. The `Blocked` label is reserved exclusively for external non-GitHub prerequisites. An issue can carry a stale `Blocked` label after all its blockers have closed, or carry the label when no native dependencies or external prerequisites ever existed. Because native dependencies govern issue blocking and blocker state outranks the label, a stale label alone does not prevent the issue from being worked, but the disagreement is drift that must be brought to Josh's attention before proceeding.

1. Check if the target issue carries the `Blocked` label:
   ```bash
   gh issue view <num> --repo WebJamApps/<Repo> --json labels --jq '.labels[].name'
   ```
2. If `Blocked` is present:
   - Query native `blocked_by` dependencies:
     ```bash
     gh api repos/WebJamApps/<Repo>/issues/<num>/dependencies/blocked_by \
       --jq '.[] | "\(.repository.full_name)#\(.number) \(.state) — \(.title)"'
     ```
   - Check any external prerequisites or markers cited in the issue body.
3. Evaluate for drift:
   - If there are **OPEN** native blockers: The issue is genuinely blocked by GitHub issues. Stop and report the blocker(s) (`<repo#number "title">`) to Josh.
   - If there is an **UNMET** external prerequisite (non-GitHub issue): The issue is genuinely blocked by an external prerequisite (legitimate use of `Blocked` label). Stop and report the blocker to Josh.
   - If **ALL** native blockers are **CLOSED** (or **NONE** exist) AND no unmet external prerequisite exists: The issue carries the `Blocked` label despite having zero open blockers. This is **blocked drift** (stale `Blocked` label).
4. If blocked drift is detected:
   - **Stop and report the drift to Josh**: Report that `<Repo>#<num> "<title>"` carries the `Blocked` label, but all native blockers are closed (or none exist) and no external blocker exists.
   - Show the blocker state receipts.
   - Ask Josh for confirmation before proceeding to create a branch or implement the issue.
   - **Do NOT silently proceed** and do NOT silently ignore the label.
   - **Once Josh confirms the drift**, remove the stale `Blocked` label from the target issue (the child, if `/work-issue` was invoked against an Epic and resolved to a child — never the Epic, never any sibling) before continuing to the Design-sync check and Steps:
     ```bash
     gh issue edit <num> --repo WebJamApps/<Repo> --remove-label Blocked
     ```
     Only remove the label after Josh's confirmation — never before, never silently.
5. If no `Blocked` label is present (and no open blockers exist):
   - Continue to the Design-sync check.

This check is read-only up to the point of Josh's confirmation of blocked drift. The only write it may ever perform is removing that one stale `Blocked` label from the target issue after he confirms — it never edits dependencies, issue bodies, any other label, or any issue other than the target. Bulk/sweep drift repair across the backlog remains the job of `/backlog-groom`; it is not the only path for the single issue in front of you.

## Design-sync check — run BEFORE working the issue

An issue can go stale when the requirements document it was written from changes and the issue is
never updated. That has happened: an issue's acceptance criteria contradicted its own cited design
section, an agent followed the issue rather than the document, and it wrote to a file outside every
git repository to satisfy a criterion that should not have existed. Catch it here, before any code
is written.

1. Read the target issue body and look for a `## Design reference` block naming a requirements
   document and section(s).
   - **No such block** — say so plainly ("this issue cites no design document, so it cannot be
     checked for drift") and continue. Do not invent a document to check against.
2. Read the cited document at the cited sections. **If the path cannot be read, STOP and say so.**
   Do not proceed on the issue body alone — the whole point of the pointer is that the document, not
   the issue, carries the requirements.
3. Compare the issue's `## What this builds` items and its acceptance criteria against those
   sections. You are looking for one thing: **does the issue assert something the document
   contradicts, or require something the document says is out of scope?**
4. Report the result before doing any work:
   - **In sync** — one line saying so, then continue to Steps.
   - **Out of sync** — stop. Report each conflict as a table: what the issue says, what the document
     says, and which section. Then ask Josh whether to fix the issue first. **Do not pick a side and
     do not proceed** — if the two disagree, that is a defect in the issue, and working it either way
     bakes the defect into a PR.
5. Only after Josh says the issue is correct (or has had it corrected) do you continue to Steps.

This check is read-only. It never edits the issue or the document on its own.

## External / Dropbox-only deliverables (Skip Git branch & PR setup)

When an issue's deliverables are strictly external documents (such as manual verification runbooks in `~/Dropbox/web-jam-llms/Token_Savings/...` or docs outside tracked git repositories) with **no tracked files created or modified inside the repository**:

1. **Do NOT create a git branch or isolated worktree.**
2. **Do NOT bump `deno.json` or `package.json`.**
3. **Do NOT call `create-draft-pr.sh` or open a PR.** Creating a git PR whose only change is an artificial version bump produces a hollow PR and causes merge/rebase confusion.
4. **Execution steps for external-only deliverables:**
   - Before starting, leave only the working model's label on the issue. This path skips
     `handle-agy-tasks.sh --setup-only`, which otherwise does it, so do it here in one
     `deno task edit-issue --repo WebJamApps/<Repo> --issue <num>` call: `--remove-label <label>` for
     every model label other than the working model's, and `--add-label <label>` for the working
     model's own label when the issue does not already carry it. Keep all non-model labels. When
     Sonnet works an issue labeled `Sonnet` and `Terra`, remove `Terra`, so Josh can see who did the
     work and ask Terra to review it. When Sol works an issue labeled only `Opus`, which permits both,
     remove `Opus` and add `Sol`, so the issue never ends with no model label. Read the labels back
     with `gh issue view <num> --repo WebJamApps/<Repo> --json labels --jq '[.labels[].name]'` and
     stop if the working model's label is missing or another model label remains. "Model Label Check
     & Approval" above still decides whether this model may work the issue.
   - Before starting, set the issue's Workflow Status to `In progress` (command below).
   - Author and edit the external document directly at its target path (e.g. `~/Dropbox/web-jam-llms/Token_Savings/design-issue-runbook.md`).
   - Execute all required format or content validators against the document (e.g. `deno task design:lint-runbook <path>` or `deno task design:lint-doc <path>`).
   - **Record the work on the issue.** No PR will show it, so work reported only in chat is invisible on GitHub:
     - Check off each acceptance criterion you verified, using `deno task edit-issue --repo WebJamApps/<Repo> --issue <num> --body-file <path> --author "<tool — model>"` (a numbered criterion becomes `- [x]`). Leave an unverified one unchecked.
     - Post a comment with `deno task post-issue-comment --repo WebJamApps/<Repo> --issue <num> --body-file <path>` giving the deliverable path, what it covers, the checks run and their results, and what is not verified or not done.
     - Set Workflow Status to `In review`.
   - If the work stops before it is finished, post a comment saying where it stopped and why.
   - Output the completed deliverable path, validation logs, and verification evidence directly in the chat session for human review and issue closure. Never close the issue.

   To set Workflow Status, use option `IFSSO_kgDOBSWASg` for `In progress` or `IFSSO_kgDOBSWASw` for `In review`:

   ```bash
   gh api graphql \
     -F issueId="$(gh api repos/WebJamApps/<Repo>/issues/<num> --jq .node_id)" \
     -F optionId=<option-id> \
     -f query='mutation($issueId: ID!, $optionId: ID!) { updateIssueFieldValue(input: {issueId: $issueId, issueField: {fieldId: "IFSS_kgDOAvCHiQ", singleSelectOptionId: $optionId}}) { clientMutationId } }'
   ```

   Read it back (the new value can take a few seconds to appear):

   ```bash
   gh api repos/WebJamApps/<Repo>/issues/<num> \
     --jq '.issue_field_values[] | select(.issue_field_name == "Workflow Status") | .single_select_option.name'
   ```
5. **Mixed deliverables:** If an issue modifies *both* external files (e.g. Dropbox docs) *and* tracked repository files (e.g. code, tests, configs), it continues to follow the standard git worktree branch, test, and PR creation workflow.

## Steps

1. **Check for external-only deliverable**: If the issue's deliverables are strictly external to the repository (e.g., Dropbox markdown runbooks or documents with zero repository files modified), follow the instructions in **External / Dropbox-only deliverables (Skip Git branch & PR setup)** above and do NOT run `handle-agy-tasks.sh --setup-only` or create a PR.

   Otherwise, for repository code or mixed deliverables, run this shell command (with the target issue the user named) and read its stdout (flags work before or after `<Repo>#<num>`):

   - **Claude Code** (pass `--author "Claude Code — <model>"`, matching `scripts/create-draft-pr.sh`):
     ```
     ~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --setup-only --author "Claude Code — <model>" CollegeLutheran#123
     ```
   - **agy / Codex** (omit `--author`; setup resolves the recorded conversation or session identity):
     ```
     ~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --setup-only CollegeLutheran#123
     ```

2. The script prints a block like:

   ```
   === GEMINI-TASK READY ===
   REPO_DIR: /tmp/agy-worktrees/<repo>-<branch>
   MAIN_CLONE: /home/joshua/WebJamApps/<repo> (untouched)
   BRANCH: gemini/<slug>
   === TASK PROMPT (implement this) ===
   <the task + standing rules>
   === END TASK ===
   ```

   The branch is **already created and checked out in the isolated `/tmp` worktree** off fresh `dev`.
   The main clone (`MAIN_CLONE`) remains untouched. For a refusal caused only by verified stale
   issue-body blocker wording, follow the recovery in `docs/rules/work-issue.md` and retry setup.
   For other non-zero exits (dirty tree, missing repo, bad/missing issue argument), stop and report
   its error to the user — do not improvise.

3. **Apply Model Label Check & Approval above.** Setup has already checked lane eligibility and
   recorded the actual working model; keep that verified model and author for implementation and
   the draft PR. Use the playbook’s routing table and supported models when delegation is needed.
   Explicit model choices and task-line tags still apply, and media work requires a model capable
   of ingesting its files. An eligible session needs no switch. On agy, a selected helper uses one
   model; a failed helper stops and reports rather than retrying on a different model. Codex
   executes directly and does not invoke the agy model switch or fallback chain.

4. Work **entirely inside `REPO_DIR`** (the isolated `/tmp` worktree): cd there first; every file edit,
   command, and commit happens in that directory. Never work in `MAIN_CLONE`, and do not run
   `git checkout`, `git switch`, or `git reset` in the main clone during the run. Read and follow
   that repo's `AGENTS.md` (or `GEMINI.md`) for its conventions.

5. Implement the task from the TASK PROMPT. Commit incrementally with clear,
   conventional messages as you go.

6. Before declaring done, run the repo's lint and test commands and fix issues
   until both pass. Find the exact script names in the repo's AGENTS.md/GEMINI.md
   and its `package.json` "scripts" (commonly `npm run lint` and `npm test`; some
   repos use `npm run test:lint` and `npm run test:unit`).

7. Do **not** switch branches or add dependencies. When lint and tests are green,
   push the feature branch using `deno task push` on every surface (Claude Code, agy, and Codex alike).
   Use the shared config invocation shown below from `REPO_DIR`, even when the target repo has no Deno config or `push` task. Pass the feature worktree's directory explicitly with `--repo-dir "$PWD"`; do not change into the web-jam-tools main clone to push. See `skills/draft-pr/SKILL.md` for the shared push step.
   All `--force-with-lease` forms require affirmative confirmation in an interactive terminal inside the push script; noninteractive force pushes fail closed. Josh must approve the named branch or PR first, and the terminal prompt must not be answered automatically.
   Any unattended Codex launch of either skill (a scripted `/work-issue` run, or a scripted `/draft-pr` run with no one watching) passes `--dangerously-bypass-hook-trust` and sets `WJT_UNATTENDED=1`, so Codex's installed hooks always run and the hooks can tell an unattended run from Josh's own interactive window.
   Finish by opening a draft PR. Push and draft-PR commands:

   ```sh
   deno task --config ~/WebJamApps/web-jam-tools/deno.json push --repo-dir "$PWD"
   ~/WebJamApps/web-jam-tools/scripts/create-draft-pr.sh \
     --author "<Surface> — <Model>" \
     --summary "<what changed and why>" \
     --test-plan "<exact commands to verify + expected result>" \
     --test-evidence "<the actual lint + test output you saw, confirming both ran green>" \
     --part-of   # include ONLY if the issue must stay open (partial PR / run-log / epic)
   ```

   The script is the single source of truth (web-jam-tools#49) and **refuses to open a
   PR with an empty or placeholder description** (web-jam-tools#77) — so `--summary`,
   `--test-plan`, and `--test-evidence` are required. By default the PR closes the issue
   on merge (`Closes #N`); pass `--part-of` ONLY when the issue must stay open (`Part of #N`
   for a partial PR, or a standing run-log/epic issue). (`--closes` is a deprecated no-op,
   still accepted.) Never run `gh pr create` directly. Leave the PR in draft and follow
   [draft-pr](../draft-pr/SKILL.md) for who handles readiness.

## Unattended Codex launches

Any unattended Codex launch of `/work-issue` or `/draft-pr` (a scripted run with no one watching) passes `--dangerously-bypass-hook-trust` and sets `WJT_UNATTENDED=1`, so Codex's installed hooks always run and the hooks can tell an unattended run from Josh's own interactive window.

## PR body formatting (do this every time)

The script drops your `--summary` / `--test-plan` / `--test-evidence` values
**verbatim** under their headers — it does not reformat them, so professional
formatting is **your** job. Fill every flag with proper markdown:

- **Summary** → **bullet points**, one change per bullet — never a single run-on
  sentence.
- **Shell commands** → a fenced ` ```sh ` code block, never inline prose.
- **HTML or code** → wrap every `<tag>`, snippet, or symbol in backticks or a fenced
  block so GitHub renders it literally. Never pass a raw `<sup>35</sup>`-style tag as
  prose — GitHub renders or swallows it and garbles the body.
- **Before/after** → add a short before → after snippet when it aids clarity.

Example of a well-formed call (bulleted summary, fenced commands + output):

`````
~/WebJamApps/web-jam-tools/scripts/create-draft-pr.sh \
  --author "<Surface> — <Model>" \
  --summary "- Add X so Y works
- Refactor Z to stop duplicating W" \
  --test-plan "Run:
```sh
npm test
```
Expect: lint + unit green." \
  --test-evidence "```
ok | 42 passed | 0 failed
```"
`````

## Description Detail & Triggers

Start a model-labeled coding task under Claude Code, Antigravity, or Codex. Use when the user types /work-issue <Repo>#<issue-num> (named mode; $work-issue on Codex), or /work-issue with no argument (auto-pick mode, reads ~/Dropbox/web-jam-llms/haiku-issues.md under Claude Code to resolve the next actionable issue; under Antigravity or Codex it stops and asks Josh to name an issue), or says "work-issue", "next", "next task", or "start the next task". An Epic resolves to its startable children for Josh to choose from rather than being implemented directly. Before any code is written, checks the issue against the requirements document it cites and stops to report if the two disagree. Fetches the target GitHub issue, sets up a fresh git branch off dev, and implements it in that repo.
