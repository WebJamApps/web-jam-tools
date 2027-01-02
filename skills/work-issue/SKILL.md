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

A shell script does the deterministic setup (issue fetch + git branching); you then do the coding in this same session.

Master design: `~/Dropbox/web-jam-llms/Token_Savings/work-issue-design.md`; sections named below are its sections. If that path cannot be read, STOP and say so, naming the path.

A named issue (`/work-issue Repo#123`; `$work-issue Repo#123` on Codex) and an auto-picked one ("## No-argument mode") get the same treatment. **Three pre-checks run before any branch is created or any code is written:**

1. **"## Epics — resolve to a child"**
2. **"## Blocked-drift check"**
3. **"## Design-sync check"**

Then check the model labels ("Model Label Check & Approval") and follow "## Steps".

## Model Label Check & Approval

Lanes and working-model tracking follow `~/WebJamApps/web-jam-tools/publications/model-tier-order-1.32.0.md`, "How the order is used" and "Issue labels follow the working model". If that path cannot be read, STOP and say so.

1. Read the issue's known model labels and determine the executing model; use "How the order is used" in the tier-order design above for the eligible coding lanes and Josh's choice of Fable. Unknown labels grant no eligibility.
2. Execute directly in an eligible current session. Claude Code may delegate to an eligible labeled tier; Sonnet work selected within agy stays in agy ("Sonnet work inside agy" in the tier-order design), never an Anthropic-billed Claude Code helper. Keep every surface’s approval and helper-ancestry checks.
3. Setup (step 1 of "## Steps") records the actual working model before creating or resuming a branch. Codex and agy resolve their recorded session/conversation and omit `--author`; typed authors never override it. Setup replaces the model labels with that author’s single label through `deno task edit-issue`, preserves all non-model labels, and reads the result back; an unreadable or failed edit stops before branch creation and names the issue. Do not retain the earlier model labels after work starts. A mixed-lane issue follows "Claiming an existing mixed-lane issue" in the tier-order design.

   Outside the executing model’s eligible lane, ask Josh before overruling the issue labels. After his explicit approval run `deno task edit-issue --repo WebJamApps/<Repo> --issue <num>` with `--remove-label` for each old model label and `--add-label` for the approved model, preserving all other labels, then rerun setup. Never use raw `gh issue edit`.
4. **Ensure author alignment**: the final `--author` for `create-draft-pr.sh` must match the executing model. On Codex, resolve the display name by "Codex author lookup" in `~/WebJamApps/web-jam-tools/docs/skills/work-issue.md` (if unreadable, STOP and say so), then validate it with `~/WebJamApps/web-jam-tools/scripts/create-draft-pr.sh --check-author "Codex — <roster spelling>"` before passing the same value. Never pass a raw API slug or substitute another model if the probe refuses it.

## Startability test

Recovery from stale issue-body blocker wording, and authorization supplied by the first invocation, follow `~/WebJamApps/web-jam-tools/docs/rules/work-issue.md` (before setup and when setup refuses such wording); the `Blocked`-label and design-conflict checks below keep their approval gates.

An issue `<Repo>#<num>` is **startable** when it passes all four checks:

1. **Still open**: `gh issue view <num> --repo WebJamApps/<Repo> --json state -q .state` returns `OPEN`.

2. **Not blocked** (rules: `~/Dropbox/web-jam-llms/Token_Savings/blocked-label-redundancy-removal-design-2026-08-23.md`, "5.4. Task Startability"):
   ```bash
   gh api repos/WebJamApps/<Repo>/issues/<num>/dependencies/blocked_by \
     --jq '.[] | select(.state == "open") | "\(.repository.full_name)#\(.number) \(.state) — \(.title)"'
   ```
   Read all native prerequisites, including those inherited from a parent Epic. An open prerequisite can supply a starting point only after the shared evidence and behavioral assessment below succeed. A usable branch never clears an unmet external condition (assets, vendors, credentials, deployment or a decision). A prerequisite issue cited without a native link must be `CLOSED` (the check 1 command). Keep the GitHub links in place.

3. **Not already in flight** (see "Checking branch history" in the master design):
   ```bash
   gh pr list --repo WebJamApps/<Repo> --state open --json headRefName,body,reviews,commits,statusCheckRollup \
     --jq '.[] | select((.body // "") | test("(?i)(closes|part of)\\s+(?:(?:WebJamApps/)?<Repo>)?#<num>([^0-9]|$)"))'
   ```
   - **Fix-bucket resume carve-out**: an open PR with Must Fix items in its current automated review or failing CI (`statusCheckRollup` failures/errors) proceeds in **resume mode**: no new branch off `dev`; `scripts/handle-agy-tasks.sh` resumes the PR's head branch.
   - Any other open PR (green CI with no review, or a clean approval) is **awaiting review (non-startable)**: stop and report that review or merge is pending.
   - With no open PR, no `agy/<num>-*` or `gemini/<num>-*` branch may exist locally or on the remote unless resuming it:
     ```bash
     git -C ~/WebJamApps/<Repo> for-each-ref --format='%(refname:short)' \
       "refs/heads/agy/<num>-*" "refs/heads/gemini/<num>-*"
     git -C ~/WebJamApps/<Repo> ls-remote --heads origin \
       "agy/<num>-*" "gemini/<num>-*"
     ```

4. **Not already done (completion detection & post-merge validation)**:
   - **Signal 1 (Merged or closed PR)**: a merged or closed PR whose body says `Closes` or `Part of` this issue:
     ```bash
     gh pr list --repo WebJamApps/<Repo> --state merged --json headRefName,body \
       --jq '.[] | select((.body // "") | test("(?i)(closes|part of)\\s+(?:(?:WebJamApps/)?<Repo>)?#<num>([^0-9]|$)")) | .headRefName'
     ```
     A match makes the issue **appears already done: verify and close**.
   - **Signal 2 (Concrete mechanically checkable end state)**: a path that must exist or not (`test -d`, `test -f`) or a command whose exit status decides is verified directly, never by open-ended reading of prose. `Josh`-labeled manual steps never produce a PR, so check their end states first.
   - Either signal: no new branch or PR off `dev`; run the validation below on every surface.
   - **Post-merge acceptance criteria validation (Three outcomes)**: validate each criterion against `dev` and local state (the issue's `## How to test locally` commands, symlink/registration checks, end-state checks); report as in "Reporting verification" in the master design.
     - *Non-mutating verification bounds*: Only deterministic, non-mutating validation commands are executed (e.g. `deno check`, `deno test`, `deno task lint`, `git status`). The agent must NEVER execute commands with external side-effects (no `git push`, no deleting branches, no sending network writes, emails, or modifying database records); a criterion needing them, or prose-only judgment, falls to **Outcome 3** and stays unchecked for human review.
     - **Outcome 1 (All acceptance criteria pass validation):**
       1. Check off the verified boxes (`- [ ]` → `- [x]`): `deno task edit-issue --repo WebJamApps/<Repo> --issue <num> --body-file <path> --author "<tool — model>"` (`<tool — model>` is the active agent identity, updating the `🤖 Authored by` footer; `--author` is required outside Codex).
       2. Post the receipts: `deno task post-issue-comment --repo WebJamApps/<Repo> --issue <num> --body-file <path>`.
       3. Stops and leaves the issue for Josh to review and close.
     - **Outcome 2 (One or more acceptance criteria fail validation):** the agent refuses to check off the failing criterion (`- [ ]` remains unchecked), reports it with the receipts in chat, and stops without closing the issue.
     - **Outcome 3 (Unable to determine whether an acceptance criterion holds):** a check errors, times out, or cannot read the state. The agent **refuses** (fails closed on validation): leaves that criterion's checkbox unchecked (`- [ ]`), reports what could not be verified, and does not claim validation passed.
   - **Hard safety bounds on completion detection**:
     - **Never close an issue autonomously:** Agents are strictly forbidden from running `gh issue close` autonomously without Josh's explicit authorization in chat naming the specific issue (human-gated per `~/WebJamApps/web-jam-tools/docs/cross-ai-rules.md`).
     - **No label or worklist edits:** the agent never edits labels (`gh issue edit --add-label` / `--remove-label`) and never writes to `haiku-issues.md` (or any other worklist file) during completion detection.

### Assess a prerequisite starting point

For a selected issue with an open prerequisite, run the shared reader before setup. It reads the live graph and PR chains; a missing page, ambiguous owner, unsupported chain or unresolved external condition holds the start. It does not decide whether a function or contract meets the issue's needs. A worklist or Epic listing remains read-only and does not create an assessment.

```sh
deno task --config ~/WebJamApps/web-jam-tools/deno.json work-issue:prerequisites inspect \
  WebJamApps/<issue-repo>#<number> WebJamApps/<target-repo>
```

Inspect the referenced source or tests at the exact selected commit, the reviews and checks, and every external condition for the target, its parents and open prerequisites. In a private scratch file, prepare JSON containing the returned `fingerprint`, an `inputs` array with `prerequisite` (`repo` and `number`), `requirement`, `source`, `commit`, `reviewEffect`, `reason` and `satisfied` for every needed input, and an `external` array with `issue` (`repo` and `number`), `reason` and `clear` for each relevant issue. A cross-repository contract must be demonstrated from the target checkout. Never infer a successful deployment or decision from a branch. Submit only a complete positive assessment:

```sh
deno task --config ~/WebJamApps/web-jam-tools/deno.json work-issue:prerequisites assess \
  WebJamApps/<issue-repo>#<number> WebJamApps/<target-repo> < /tmp/<private-assessment-file>
```

The command prints an attempt ID. Pass it to `handle-agy-tasks.sh --setup-only --assessment-id <ID> <Repo>#<number>` (and `--repo <target-repo>` when needed). Setup rechecks and consumes it under the ownership locks, verifies the assigned model and independent reviewer, and reports the isolated checkout, exact starting commit and draft target. A stale or used attempt requires a fresh assessment. A verified cross-repository contract uses the target repository's `dev`, never a branch from the other repository; its draft remains held while the prerequisite is open. The assessed path currently supports `--setup-only`; headless and Director dispatch do not yet start dependent work through it.

If evidence changes while the same session owns an existing dependent checkout, inspect and assess again. Bind the fresh attempt under the ownership lock:

```sh
deno task --config ~/WebJamApps/web-jam-tools/deno.json work-issue:prerequisites reassess \
  WebJamApps/<issue-repo>#<number> WebJamApps/<target-repo> --assessment-id <ID>
```

This verifies the current checkout, model, reviewer, draft target and external conditions. When the same prerequisite branch has moved, it also requires the reconstructed checkout's child-only patch to match the last verified published child. A single prerequisite PR that has merged to `dev` can pass the same comparison only after the merge commit and its ancestry are verified; more complex chains stay held. A changed prerequisite identity or an unverifiable comparison stays held. This command does not change branches or retarget a draft, and it does not authorize a force push. After publication, a fresh independent review against the final `dev` comparison is still required.

The guarded push records the verified published child. If it reports that the push landed but the follow-up verification failed, do not push again. Once the evidence is readable, the same owner can recheck and record it with `work-issue:prerequisites record-publication WebJamApps/<issue-repo>#<number> WebJamApps/<target-repo>`.

## No-argument mode — auto-pick worklist based on agent surface

Use this when Josh types `/work-issue` with no argument and names no issue. The worklist depends on the agent surface:
- **Claude Code (Haiku session)**: read `~/Dropbox/web-jam-llms/haiku-issues.md`.
- **Antigravity (Flash / agy session)**: There is no worklist. Stop and tell Josh: "Name an issue: `/work-issue <Repo>#<issue-num>`."
- **Codex ($work-issue session)**: There is no Codex worklist. Stop and tell Josh: "There is no Codex worklist file. Name an issue directly: `$work-issue <Repo>#<number>`." (do not attempt to read `haiku-issues.md` or `flash-issues.md`).

Never improvise a substitute list. This mode is **read-only** against the worklist file: it only resolves a concrete `Repo#num`, then runs Blocked-drift and Design-sync pre-checks and step 1 of "## Steps".

### Resolution steps

1. Read the worklist for your surface. If it is missing, empty, or has no numbered items, stop and tell Josh: "<filename> is missing/empty — run the corresponding worklist skill first."
2. Parse **only** the numbered runnable list at the top (`N. [Repo#num](...) — title (Model)` lines **above** the `## Blocked` heading); ignore everything else.
3. Walk the list top to bottom, evaluate each item with the **Startability test**, and pick the **first** startable one.
4. If none passes, stop and tell Josh: "every item in <filename>'s runnable list is closed, blocked, already in flight, or appears already done — re-run the corresponding worklist skill to refresh it." Never fall back to the Blocked or Needs-review sections.

## Epics — resolve to a child, never implement the epic itself

Run this **before** anything else.

```bash
gh issue view <num> --repo WebJamApps/<Repo> --json title,body --jq .title
gh api repos/WebJamApps/<Repo>/issues/<num> --jq '.type.name // "none"'
```

If the native issue type is **`Epic`**, do NOT set up a branch and do NOT implement it. Instead:

1. **Run the Design-sync check against the EPIC ITSELF, first.** If it is out of sync, stop and report before listing anything.
2. List its children (inspect evidence only; listing never claims an issue or runs setup):

   ```bash
   gh api repos/WebJamApps/<Repo>/issues/<num>/sub_issues \
     --jq '.[] | "\(.number)\t\(.state)\t[\(.labels | map(.name) | join(","))]\t\(.title)"'
   ```

3. Classify each OPEN child with the **Startability test**.
4. Report them to Josh as a numbered list, each marked **startable** (or **startable (blocked drift: carries stale Blocked label with 0 open blockers)**), **blocked by `<repo#number "title">`**, **already in flight**, or **appears already done: verify and close**. Cite every issue as `repo#number "title"`.
5. **Stop and let Josh choose which child to work.** Never auto-pick and never pick more than one.
6. Once he names a child, restart this skill from the top with that child.

If the type is anything other than `Epic`, continue.

## Blocked-drift check — run BEFORE working the issue

Rules: "5.4. Task Startability" in the blocked-label design named under the Startability test. A stale label does not stop the work, but the drift must reach Josh before you proceed.

1. Read the labels: `gh issue view <num> --repo WebJamApps/<Repo> --json labels --jq '.labels[].name'`. No `Blocked` label (and no open blockers): continue to the Design-sync check.
2. If `Blocked` is present, query the native blockers and read the body for external prerequisites:
   ```bash
   gh api repos/WebJamApps/<Repo>/issues/<num>/dependencies/blocked_by \
     --jq '.[] | "\(.repository.full_name)#\(.number) \(.state) — \(.title)"'
   ```
3. Evaluate the external prerequisite independently. An unmet external condition is a genuine block even if a prerequisite branch is usable. When native dependencies explain the whole label and no external condition remains, report the stale label and use the existing confirmation rule before removing it. An open native prerequisite also needs the assessment above; it never authorizes removing the label.
4. On blocked drift **stop and report** that `<Repo>#<num> "<title>"` carries `Blocked` although no unmet external blocker exists; show the native blocker and external-condition receipts and ask Josh to confirm before any branch or implementation. Do NOT silently proceed and do NOT silently ignore the label. **Once Josh confirms**, remove the stale label from the target issue only (the child if resolved from an Epic; never the Epic, never a sibling), then continue to the Design-sync check and Steps:
   ```bash
   gh issue edit <num> --repo WebJamApps/<Repo> --remove-label Blocked
   ```

The only write allowed is removing that stale label, after his confirmation.

## Design-sync check — run BEFORE working the issue

1. Look in the issue body for a `## Design reference` block naming a requirements document and section(s). None: say so plainly and continue; never invent a document.
2. Read the cited document at the cited sections. **If the path cannot be read, STOP and say so.**
3. Compare the issue's `## What this builds` items and acceptance criteria with those sections, looking for one thing: **does the issue assert something the document contradicts, or require something it says is out of scope?**
4. Report before doing any work. **In sync**: one line, then continue to Steps. **Out of sync**: stop; report each conflict as a table (what the issue says, what the document says, which section) and ask Josh whether to fix the issue first. **Do not pick a side and do not proceed.**
5. Continue to Steps only after Josh says the issue is correct or it has been corrected.

Read-only: it never edits the issue or the document on its own.

## External / Dropbox-only deliverables (Skip Git branch & PR setup)

When an issue's deliverables are strictly external documents (such as manual verification runbooks in `~/Dropbox/web-jam-llms/Token_Savings/...` or docs outside tracked git repositories) with **no tracked files created or modified inside the repository**:

1. **Do NOT create a git branch or isolated worktree.**
2. **Do NOT bump `deno.json` or `package.json`.**
3. **Do NOT call `create-draft-pr.sh` or open a PR.** Creating a git PR whose only change is an artificial version bump produces a hollow PR and causes merge/rebase confusion.
4. **Execution steps for external-only deliverables:**
   - Before starting, leave only the working model's label on the issue (no setup runs on this path; "Model Label Check & Approval" above still decides eligibility): one `deno task edit-issue --repo WebJamApps/<Repo> --issue <num>` call, `--remove-label` for each other model label and `--add-label` for the working model's own label if absent; keep non-model labels. Read back with `gh issue view <num> --repo WebJamApps/<Repo> --json labels --jq '[.labels[].name]'` and STOP if the working model's label is missing or another model label remains.
   - Before starting, set Workflow Status to `In progress` (below).
   - Author the document at its target path (e.g. `~/Dropbox/web-jam-llms/Token_Savings/design-issue-runbook.md`), then run its validators (`deno task design:lint-runbook <path>` or `deno task design:lint-doc <path>`).
   - Record the work on the issue: check off each verified criterion (numbered becomes `- [x]`) and post a comment using the two commands of Outcome 1 above, giving the deliverable path, what it covers, the checks run and their results, and what is not verified or not done; leave an unverified criterion unchecked; then set Workflow Status to `In review`.
   - If the work stops early, post a comment saying where and why.
   - Output the completed deliverable path, validation logs, and verification evidence directly in the chat session for human review and issue closure. Never close the issue.

   Run separately. Use the printed `<id>` with `IFSSO_kgDOBSWASg` (In progress) or `IFSSO_kgDOBSWASw` (In review).

   ```bash
   gh api repos/WebJamApps/<Repo>/issues/<num> --jq .node_id
   gh api graphql -F issueId=<id> -F optionId=<option> -f query='mutation($issueId: ID!, $optionId: ID!) { updateIssueFieldValue(input: {issueId: $issueId, issueField: {fieldId: "IFSS_kgDOAvCHiQ", singleSelectOptionId: $optionId}}) { clientMutationId } }'
   ```

   Read it back (the value may lag a few seconds):

   ```bash
   gh api repos/WebJamApps/<Repo>/issues/<num> \
     --jq '.issue_field_values[] | select(.issue_field_name == "Workflow Status") | .single_select_option.name'
   ```
5. **Mixed deliverables:** If an issue modifies *both* external files (e.g. Dropbox docs) *and* tracked repository files (e.g. code, tests, configs), it continues to follow the standard git worktree branch, test, and PR creation workflow.

## Steps

1. **Check for external-only deliverable**: if the deliverables are strictly external to the repository, follow **External / Dropbox-only deliverables** above and do NOT run `handle-agy-tasks.sh --setup-only` or create a PR.

   Otherwise (repository code or mixed deliverables) run setup for the issue the user named and read its stdout (flags work before or after `<Repo>#<num>`):

   - **Claude Code** (`--author` matches `scripts/create-draft-pr.sh`):
     ```
     ~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --setup-only --author "Claude Code — <model>" CollegeLutheran#123
     ```
   - **agy / Codex** (omit `--author`; setup resolves the recorded identity):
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

   The branch is **already created and checked out in an isolated `/tmp` worktree** at the reported starting commit (fresh `dev` for an ordinary start, or the verified prerequisite commit for an assessed start). Branch rules: "Starting an issue branch", "Checking branch history" and "Preserving work on a merged branch" in the master design. A refusal caused only by verified stale issue-body blocker wording follows `~/WebJamApps/web-jam-tools/docs/rules/work-issue.md`; retry setup. Any other non-zero exit: stop and report the error; do not improvise.

3. **Apply Model Label Check & Approval above**: when delegating, use the playbook's routing table and supported models; explicit model choices and task-line tags still apply, and media work requires a model capable of ingesting its files. A failed agy helper stops and reports rather than retrying on another model; Codex works directly, with no agy model switch or fallback chain.

4. Work **entirely inside `REPO_DIR`**: cd there first; every edit, command and commit happens in it. Never work in `MAIN_CLONE`, and run no `git checkout`, `git switch` or `git reset` in the main clone during the run. Read and follow that repo's `AGENTS.md` (or `GEMINI.md`).

5. Implement the task from the TASK PROMPT. Commit incrementally with clear, conventional messages.

6. Before declaring done, run the repo's lint and test commands (names in its AGENTS.md/GEMINI.md and `package.json`, e.g. `npm run lint`, `npm test`) and fix issues until both pass.

7. Do **not** switch branches or add dependencies. When lint and tests are green,
   push the feature branch using `deno task push` on every surface (Claude Code, agy, and Codex alike).
   Use the shared config invocation below from `REPO_DIR`, even when the target repo has no Deno config or `push` task, and pass the feature worktree with `--repo-dir "$PWD"`; do not change into the web-jam-tools main clone to push. See `~/WebJamApps/web-jam-tools/skills/draft-pr/SKILL.md` for the shared push step.
   For force pushes, follow “The push” in `~/WebJamApps/web-jam-tools/skills/fix-pr/design.md`.
   Finish by opening a draft PR:

   ```sh
   deno task --config ~/WebJamApps/web-jam-tools/deno.json push --repo-dir "$PWD"
   ~/WebJamApps/web-jam-tools/scripts/create-draft-pr.sh \
     --author "<Surface> — <Model>" \
     --base "<reported draft base, or dev for an ordinary start>" \
     --summary "<what changed and why>" \
     --test-plan "<exact commands to verify + expected result>" \
     --test-evidence "<the actual lint + test output you saw, confirming both ran green>" \
     --part-of   # include ONLY if the issue must stay open (partial PR / run-log / epic)
   ```

   The script **refuses an empty or placeholder description**, so all three of `--summary`, `--test-plan` and `--test-evidence` are required. By default the PR closes the issue on merge (`Closes #N`); `--part-of` makes it `Part of #N`. Never run `gh pr create` directly. Leave the PR in draft and follow [draft-pr](~/WebJamApps/web-jam-tools/skills/draft-pr/SKILL.md) for who handles readiness.

## Unattended Codex launches

Any unattended Codex launch of `/work-issue` or `/draft-pr` (a scripted run with no one watching) passes `--dangerously-bypass-hook-trust` and sets `WJT_UNATTENDED=1`.

## PR body formatting (do this every time)

The script drops `--summary` / `--test-plan` / `--test-evidence` **verbatim**, so formatting is **your** job: a **bulleted** summary, shell commands in fenced ` ```sh ` blocks, every `<tag>`, snippet or symbol in backticks. Worked call: `~/WebJamApps/web-jam-tools/docs/skills/work-issue.md`, "PR body worked example".

## Description Detail & Triggers

Start a model-labeled coding task under Claude Code, Antigravity, or Codex. Use when the user types /work-issue <Repo>#<issue-num> (named mode; $work-issue on Codex), or /work-issue with no argument (auto-pick mode, reads ~/Dropbox/web-jam-llms/haiku-issues.md under Claude Code to resolve the next actionable issue; under Antigravity or Codex it stops and asks Josh to name an issue), or says "work-issue", "next", "next task", or "start the next task". An Epic resolves to its startable children for Josh to choose from rather than being implemented directly. Before any code is written, checks the issue against the requirements document it cites and stops to report if the two disagree. Fetches the target GitHub issue, sets up a fresh git branch off dev, and implements it in that repo.
