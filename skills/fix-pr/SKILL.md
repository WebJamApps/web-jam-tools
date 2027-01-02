---
name: fix-pr
description: Fix a WebJamApps pull request that cannot merge (behind dev, conflicts, version, format, lint, tests, Must Fix items) on the model set in this terminal, then push once with a signed comment. Typed /fix-pr <repo>#<number>, a PR link, or a bare number; $fix-pr on Codex.
metadata:
  publisher: josh
---

# fix-pr — fix one pull request on the model set in this terminal

Requirements: `~/WebJamApps/web-jam-tools/skills/fix-pr/design.md`. If this skill and
that design ever disagree, stop and tell Josh; never pick one.

Read each section of the [Fix PR design](./design.md) as you reach that step. Use the installed
checkout above. If the file is missing or unreadable, stop and name its path. The
[repository copy](https://github.com/WebJamApps/web-jam-tools/blob/dev/skills/fix-pr/design.md)
is available for reference.

## Starting a run

Start with "What it is" in the requirements document. For a Director assignment, follow its link
to Director's "Continuing a delegated repair" and wait for the verified target before work. If the
Director check fails, stop; never retry as a standalone call. For a standalone call, follow "What
happens when the operator types it", "Parsing the pull request target anywhere in the call" and "Accepting
CircleCI build and job links".

The standalone call names exactly one pull request: its GitHub link, `<repo>#<number>`, a number or `#<number>`
for the repository checked out here, or a CircleCI build or job link of that pull request. On Codex
the skill is spelled `$fix-pr`. Any other words in the call are directions to this run, for example a
request for a helper, to wait for the build, or to fix only the Must Fix items. A new call for
the same pull request resumes saved commits by default after the checks in step 2.

## Who fixes

Start with [Which model does the fix](./design.md#which-model-does-the-fix).
Apply [Protecting the reviewer before a repair](./design.md#protecting-the-reviewer-before-a-repair)
to both entry points during target verification. On refusal, return the design’s message and stop.

Before choosing a publisher, follow [Who publishes a delegated repair](./design.md#who-publishes-a-delegated-repair),
including the interim reviewer check for Claude Code.
For a named assignment use [Claude Code repair helpers](./design.md#claude-code-repair-helpers)
or [Terra publishes its own repair](./design.md#terra-publishes-its-own-repair).
For Terra, stop before edits if the required launcher or comment recovery is unavailable.

- A helper exists only when the call asks for one by model. For a standalone call, run step 1's target check here before
  starting it, then hand it the verified `{ repo, number, branch }`. It does the rest of steps 1 to
  5. Use the selected publisher for step 6.
  - On Claude Code, start it with the Agent tool, naming the model.
  - Codex: ask for a helper on the named model.
  - agy: the run stays in this session, on a model "The agy model guard" in
    `~/WebJamApps/web-jam-tools/publications/model-tier-order-1.32.0.md` permits. Until
    [agy repair helpers](./design.md#agy-repair-helpers) are built and enabled, a request
    for a helper on a different model ends the run before any edit, saying fix-pr never opens a
    second agy process or hands its push right to another conversation.
- Edits: the edit gate in `~/Dropbox/web-jam-llms/AI_Misbehaves/delegation-gate-design.md`, section
  "Opus coding and Josh’s choice of Fable", governs; fix-pr grants nothing extra.

## Steps

Design section: "What happens when the operator types it".

1. **Check the target, then read.** For a Director assignment, use the verified target from the
   Director procedure above. For a standalone call, in the session Josh typed into, before any
   worktree, helper or edit:

   ```sh
   deno task --config ~/WebJamApps/web-jam-tools/deno.json fix-pr:resolve-target --from-session
   ```

   Add `--repo-dir <path>` when running from a checkout or when the call gives a bare number. A
   non-zero exit ends the run: show the refusal it printed, change nothing and start no helper. On
   success it prints `{ repo, number, branch, build }`; every later step works on that target.
   - `gh pr view <number> --repo WebJamApps/<Repo> --json number,url,state,headRefName,baseRefName,mergeable,mergeStateStatus`,
     to see whether the branch is behind `dev` or conflicted.
   - CI: read it only through
     `deno task --config ~/WebJamApps/web-jam-tools/deno.json ci-failure-report --repo <Repo|WebJamApps/Repo> --branch <branch> --head <head commit>`.
     - It finds the newest build on the branch through CircleCI's v1.1 `tree/<branch>` endpoint,
       because the check link `gh pr checks` shows carries workflow and job ids, not a build
       number. It uses that build only when it built the pull request's head commit.
     - It fetches each failed step's log inside itself and prints only the step, its exit code and
       a sanitized excerpt. Raw logs and their signed `output_url` links never leave it, and every
       credential-like value, a multi-line private key included, is withheld before printing.
     - Never fetch CircleCI logs any other way, and quote CI output only from its report.
     - When it reports `CI unknown`, or a build that has not passed, say so with its reason; never
       treat that as a passing build.
   - Review: read current automated findings through
     `deno task --config ~/WebJamApps/web-jam-tools/deno.json fix-pr:review-findings --repo <Repo|WebJamApps/Repo> --pr <number>`
     (Design section: "Reading current review findings"). It prints the newest review carrying
     `## PR Review Summary` plus every newer `## PR Review Summary` PR comment signed with
     `🤖 Reviewed by <tool> — <model>`. Act on every Must Fix item and every actionable Suggestion
     across all returned posts. If `fix-pr:review-findings` exits non-zero, stop without assuming
     zero findings. Nits stay as they are, with no description edit, unless the call asks for one.
   - Nothing to do (green build, no rebase or version bump needed, and neither a Must Fix item nor a
     Suggestion in the returned review findings): say so, mention any Nits, and end without changes.
2. **Fix** in a throwaway worktree. Design section: "The fix worktree and throwaway branch".
   1. `git -C ~/WebJamApps/<Repo> fetch origin dev <branch>`.
   2. Before changing any worktree, follow "Checking worktree records". Pass the verified values
      from step 1 as separate arguments. Never evaluate branch text as shell code.

      ```sh
      deno task --config ~/WebJamApps/web-jam-tools/deno.json fix-pr:check-worktrees --repo-dir "$HOME/WebJamApps/<Repo>" --branch "<branch>" --pr <number>
      ```

   3. If `fix-pr:check-worktrees` fails, stop and report the conflicting path or failed operation.
      Keep all skipped paths and reasons for step 7 even on failure. Leave the PR branch and its
      checkouts untouched. On success continue to the unpushed-commit check. If Git later refuses
      a worktree operation, stop and report the refusal.
   4. Look for work an earlier run committed and never pushed. When
      `git -C ~/WebJamApps/<Repo> show-ref --verify --quiet refs/heads/fix-pr/<number>` finds the
      branch, run `git -C ~/WebJamApps/<Repo> rev-list origin/<branch>..fix-pr/<number>`. If that
      command fails or its output cannot be read, stop and report the error.
   5. If the branch is absent or the commit list is empty, go to item 6. Otherwise list the saved
      commits with `git -C ~/WebJamApps/<Repo> log --oneline origin/<branch>..fix-pr/<number>`.
      If the log fails or cannot be read, stop and report the error.
      - Continue by default without asking again. Tell Josh which commits you are resuming.
        Keep every commit and skip item 6. Reuse the clean registered `/tmp/fix-pr-<number>` on
        `fix-pr/<number>`. If only the branch remains and the path is free, attach it with
        `git -C ~/WebJamApps/<Repo> worktree add /tmp/fix-pr-<number> fix-pr/<number>`.
        Stop and name any conflicting checkout, including a detached HEAD.
        In the fix worktree, before rebasing onto `origin/dev`, list changes the saved branch
        lacks with
        `git log --reverse --no-merges --cherry-pick --right-only --oneline "fix-pr/<number>...origin/<branch>" "^origin/dev"`.
        If this command fails or its output cannot be read, stop and report the error.
        If it lists commits, cherry-pick each listed commit onto the saved branch in order,
        resolving conflicts without dropping another session's changes. With an empty list, there
        is nothing to bring over. A merge commit's own conflict edits are not listed, so also
        check `git log --merges --oneline "fix-pr/<number>..origin/<branch>" "^origin/dev"`
        (stopping if it fails or cannot be read) and name any merge commit to check by hand. Then
        rebase onto `origin/dev` as usual.
        Recheck the saved changes against the current pull request, run the applicable checks
        in step 3 and obtain any required confirmation for this push in step 6.
      - Discard saved commits only if Josh explicitly asks to start fresh for this pull request.
        In that case go to item 6.
   6. If `/tmp/fix-pr-<number>` is a clean registered worktree, remove it with
      `git -C ~/WebJamApps/<Repo> worktree remove /tmp/fix-pr-<number>`. With the path free,
      create the worktree on its own branch.

      ```sh
      git -C ~/WebJamApps/<Repo> worktree add -B fix-pr/<number> /tmp/fix-pr-<number> origin/<branch>
      ```

   Inside it, rebase onto `origin/dev`, settle conflicts, bump the version again under “The version
   check” in `~/WebJamApps/web-jam-tools/publications/pr-review-2.14.0.md`,
   repair formatting, lint and tests, answer every Must Fix item, and
   apply every actionable Suggestion. A Suggestion that cannot be applied safely within scope stays
   unchanged, and the comment records it with the reason.
3. **Check** locally, as step 3 of "What happens when the operator types it" in the design document sets
   out, using the commands that repository's CI names.
   - Clean rebase and/or version re-bump, with no source or test edit and no failing CI test: only
     the quick static checks (format, lint, types), the version comparison where the repository
     requires one, and `deno task lint:skills` if the diff touches a skill. A conflict limited to
     the version field of `deno.json` or an npm package file still counts as clean.
   - Any code, test or other conflict fix, a Suggestion's edit included: the static checks, quick
     shell and duplication ones included, plus the test files that cover each source or test file
     you edited. CircleCI runs the whole test and coverage suites; run them here only when Josh asks.
   - Push now: when Josh says to push or to stop waiting, in the call or in a later message (for
     example "push up the fix now"), drop whatever is unfinished or not yet started and push, as
     long as nothing that ran has failed.
   - A local check that ran and failed ends the run with no push, unless Josh overrides that failure
     by name. Say which one failed and why.
4. **agy only: `/learn`.** Run `/learn`; if it edits the repository's `AGENTS.md`, commit that alone
   on the branch as `chore: fold /learn updates into AGENTS.md`. No edit means no commit. Claude
   Code and Codex skip this step.
5. **Comment file** at `/tmp/fix-pr-<number>-comment.md`, holding what "The comment" asks for and
   ending with the signature.
6. **Push once** from the worktree, then clean up. For helper publication follow
   [Publishing a verified handoff](./design.md#publishing-a-verified-handoff) and
   [Proving who runs the command](./design.md#proving-who-runs-the-command).
   For ordinary repairs run the shared command directly.

   ```sh
   deno task --config ~/WebJamApps/web-jam-tools/deno.json push --repo-dir "$PWD" --fix-comment /tmp/fix-pr-<number>-comment.md
   ```

   Append `--force-with-lease` after the file when step 2 rebased. Before asking for confirmation,
   the command checks whether the local branch has included the remote commit and binds the lease
   to that exact commit. If it refuses unseen remote commits, follow the printed fetch and rebase
   commands, rerun checks and update the comment before trying again. It never discards those commits.
   For an ordinary fix, if posting
   fails after the push, the command prints a `deno task post-pr-comment` line; run that line, which only posts.
   For a helper-published repair follow [Recovering a helper comment](./design.md#recovering-a-helper-comment) and verify the head and signature
   before cleanup. Never repeat a successful push.
   Once the push has landed, remove the throwaway worktree and branch, and nothing else:

   ```sh
   git -C ~/WebJamApps/<Repo> worktree remove /tmp/fix-pr-<number>
   git -C ~/WebJamApps/<Repo> branch -D fix-pr/<number>
   ```

7. **Report** each skipped path and reason to Josh locally only, including when the run stops early.
   After a push, include the pull request link, commits pushed, fixes made, and the CI build link from that
   push. Waiting for the build happens only on request; then report its outcome, quoting the failed
   step's output if it failed, quoted only from the `ci-failure-report` report step 1 names.

This run pushes a single time. A red build afterwards is Josh's to act on: no retry and no second
model. A new call is a new run.

## agy and `/learn`

Design section: "Learning from the fix on agy". `/learn` runs only on a fix that passed step 3 and
is about to be pushed. Its commit rides in the run's one push, is listed in the comment, and is
never pushed alone or given its own pull request. It runs whoever authored the pull request. Claude
Code and Codex have no equivalent.

## Pushing

Follow “The push” in the requirements document above for standalone confirmation and the
Director delegation path. Never push by another route.

## The comment

Follow [The comment](./design.md#the-comment) for contents, attribution and validation.
Verify the posted comment against the published head before cleanup.

## Refusals

Design section: "What it refuses to do". Obey every row of its table. This run never:

- picks or ranks models, starts an unrequested helper, or retries after a red build;
- creates a worktree, starts a helper or edits a file once the step 1 check has refused;
- ignores follow-up `## PR Review Summary` PR comments or proceeds on a non-zero
  `deno task fix-pr:review-findings` exit;
- acts on a call naming no pull request or two different ones, on a CircleCI link for `dev` or
  `main`, on a signed log link, or on a project page with no build or job;
- takes over a dirty worktree or overwrites another worktree's local branch;
- prunes or forces past a registration, ignores a lock or treats failed status as proof of absence;
- removes the fix worktree or resets the fix branch when the commit check is unreadable;
- discards saved commits without Josh's explicit instruction for this pull request;
- pushes without the comment, pushes `/learn` work separately, or signs with an unrecorded name;
- force-pushes any other branch, pushes a `fix-pr/*` branch outside its own fix run, pushes from a
  detached HEAD, pushes `dev` or `main`, uses plain `--force`, or deletes a remote branch;
- treats anything it could not read as Josh's yes;
- pushes after a failed local check that Josh has not overridden by name;
- edits descriptions to settle Nits unasked, reviews the fix, or merges, readies or closes the pull
  request.

## Per tool

Design section: "Both surfaces — Claude Code, agy and Codex".

|                   | Claude Code                     | agy                                            | Codex                       |
| ----------------- | ------------------------------- | ---------------------------------------------- | --------------------------- |
| Call              | `/fix-pr`                       | `/fix-pr`                                      | `$fix-pr`                   |
| Linked at         | `~/.claude/skills`              | `~/.gemini/config/plugins/webjam-tasks/skills` | `~/.codex/skills`           |
| Helper on request | On Claude Code, use the Agent tool with the model named | none; the run ends before edits | a helper on the model named |
| Target check      | Director procedure for an assignment; `fix-pr:resolve-target --from-session` first for a standalone call | the same | the same |
| Review & CI       | `fix-pr:review-findings` + `ci-failure-report` | the same                           | the same                    |
| Worktree records  | `fix-pr:check-worktrees` after fetch, report skips locally | the same | the same |
| Fix worktree      | `/tmp/fix-pr-<number>` on `fix-pr/<number>` | the same                           | the same                    |
| Unpushed commits  | resume by default under step 2              | the same                           | the same                    |
| `/learn`          | skipped                         | step 4                                         | skipped                     |

Step 3's choice of local checks and its push-now rule apply alike on all three tools.
