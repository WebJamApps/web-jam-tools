---
name: pr-review
description: Cross-model PR review pipeline auditing diffs against acceptance criteria, scope, semver bump, test evidence, and guardrails, posting feedback via post-pr-review. Use when reviewing a pull request or checking open PRs across WebJamApps repositories.
metadata:
  version: v2
  publisher: josh
---

# pr-review — cross-model pull request review pipeline

## Authoritative rules

Requirements: `~/WebJamApps/web-jam-tools/publications/pr-review-2.13.0.md`.
Before reviewing, read these sections from the local checkout. If any required file is unreadable, STOP, name
its full path, and do not reconstruct its rules from memory or examples.

- [Pull request review](https://github.com/WebJamApps/web-jam-tools/blob/dev/publications/pr-review-2.13.0.md)
  covers “Review workflow”, “Named-model eligibility” and its subsections including fix attribution
  and Codex identity, “Guarded GitHub writes”, “Review post form”, “Findings and repository checks”,
  and “The version check”.
- [Model tier order](https://github.com/WebJamApps/web-jam-tools/blob/dev/publications/model-tier-order-1.31.0.md)
  lives at `~/WebJamApps/web-jam-tools/publications/model-tier-order-1.31.0.md`. Read “How the order is
  used”, especially item 3 for reviewer selection, and “Label-to-model names” for historical author
  footers.

Worked examples and procedural reference are at
`~/WebJamApps/web-jam-tools/docs/skills/pr-review.md`. If required reference material cannot be
read, STOP and name its full path. It illustrates the workflow; the master designs own the rules.

## Purpose & Model Pairing

A direct named invocation by Josh authorizes the current reviewer selection: do not ask again or
require a switch because a default pairing differs. Direct means that Josh typed it in this session,
not passed on by an agent or script. Any other request, one from Director included, is an automatic
review. The separate self-review, actual-identity, duplicate-review and head-SHA guards still apply.
Follow the master designs for automatic reviewer selection and eligibility; never infer the active
model from an author footer. Determine the models
responsible for all implementation and fixes within the review range, including signed fix comments.
On Codex run `deno task whoami` before applying reviewer eligibility. A model must not review its
own implementation or behavioral fixes. Versions, effort, a new session, or switching away and back
do not change its identity. Routine rebase, upstream merge, version-only conflict resolution, or
version update alone is not implementation. Josh's explicit attribution corrections are
authoritative. If the reviewer or any relevant contributor cannot be determined, name what is
missing (including the commit where applicable), ask Josh, and post nothing. If the reviewer is
ineligible, explain why and leave reviewer selection to Josh. Do not delegate around uncertainty. A
different eligible model may review in the same conversation.

## Trigger & Invocation

- Named: `/pr-review <Repo>#<pr-num>` or a PR URL. A direct request by Josh supplies reviewer
  selection; apply the independent eligibility checks before reading the diff.
- Auto-detect: `/pr-review` without an argument searches open draft and ready PRs across the active
  repositories in `~/WebJamApps/web-jam-tools/src/shared/repos.ts`. Use the master tier design's
  automatic selection rules and PR author attribution. Identify automated reviews by the
  `## PR Review Summary` header and `.commit.oid`, not just the GitHub account. Compare their newest
  SHA with the current head and include both “needs review” and “reviewed at current head”. Show a
  numbered table of repository, PR number and title, author tier, age in days, draft/ready state and
  review status. STOP and wait for Josh to choose; never select silently. If there are no eligible
  open candidates, report that and STOP.

## Review Pipeline

### Where to run it

Reviews normally use the GitHub API without a checkout. Never switch, reset, or cherry-pick in a
shared checkout. If reproducing test evidence requires running a suite, use a throwaway worktree:

```sh
git -C <repo> fetch origin <headRefName>
git -C <repo> worktree add /tmp/pr-review-<pr-num> origin/<headRefName>
# run the suite inside /tmp/pr-review-<pr-num>
git -C <repo> worktree remove /tmp/pr-review-<pr-num>
```

### Step 1: Fetch PR Details and Context

1. Fetch metadata, reviews, commits and fix comments:

   ```sh
   gh pr view <pr-num> --repo WebJamApps/<Repo> --json number,title,body,author,headRefName,baseRefName,state,isDraft,mergeable,mergeStateStatus,reviews,commits,comments
   ```

   Check reviewer eligibility before reading the diff. Only reviews with the automated summary
   header establish the prior review. A first review covers all PR commits. A subsequent review
   normally covers commits after the latest automated review through the captured head; check all
   contributors in that range. If the earlier reviewed SHA is not an ancestor of the head (such as
   after a rebase), review the whole PR against its base, determine eligibility over all its
   commits, and say in the review why it covers the whole PR. Do not ask Josh merely because it was
   rebased.
2. Fetch the last automated review SHA and current head SHA:

   ```sh
   gh pr view <pr-num> --repo WebJamApps/<Repo> --json reviews,commits \
     --jq '{last_review_sha: (.reviews | map(select((.body // "") | test("(?i)## PR Review Summary"))) | last | .commit.oid), head_sha: (.commits | last | .oid)}'
   ```

   If an automated review already covers the current head, STOP, tell Josh, and post nothing. Record
   `head_sha` as `HEAD_SHA`; pass it to the guarded initial post. For an incremental review, state
   the exclusive start and inclusive head and that earlier commits retain their prior review.
3. Fetch only Snyk checks; do not inspect CircleCI before the initial post:

   ```sh
   gh pr checks <pr-num> --repo WebJamApps/<Repo> --json name,state,link \
     --jq '.[] | select(.name | test("snyk"; "i"))'
   ```

   An exit caused by other pending checks is expected; empty output means no Snyk check.
4. Fetch the whole PR diff for a first review or after rebase:

   ```sh
   gh pr diff <pr-num> --repo WebJamApps/<Repo>
   ```

   For an incremental review whose prior SHA is an ancestor, fetch its range instead and limit the
   verdict and findings to that range:

   ```sh
   gh api repos/WebJamApps/<Repo>/compare/<last_review_sha>...<head_sha> -H 'Accept: application/vnd.github.diff'
   ```

   The live-head diff can move; the posting guard checks the recorded `HEAD_SHA` before posting.
5. Fetch any linked issue and acceptance criteria:

   ```sh
   gh issue view <issue-num> --repo WebJamApps/<Repo>
   ```

### Step 2: Audit Checklist

Apply “Findings and repository checks” and “The version check” in the master review design. Audit
content immediately, before checking CircleCI. Check mergeability, Snyk, issue criteria and scope,
lockfile engine alignment, a concrete test plan, API callers, compatibility, secrets, repository
instructions and architectural judgment. If Snyk details are inaccessible, ask the author or Josh
for the failure details and vulnerability IDs. CI owns mechanical lint, duplication, formatting,
coverage and version checks; do not repeat them in review prose. A second version bump without a
moving base is a Suggestion. `web-jam-tools` has no per-PR `deno.json` version bump, and a PR there that changes `deno.json`'s
`"version"` gets a Suggestion to leave it untouched. When Node
engine changes, verify the root lockfile engine was updated using
`npm install --package-lock-only --ignore-scripts` or `npm install --ignore-scripts`.

Repository guardrails to check in the diff. A required-field asterisk never wraps alone: the last
word and the `*` share one `white-space: nowrap` container (a nowrap span around `required-star`, or
`.no-wrap-text`). On mobile (<= 600px) floating admin and utility buttons are tiny (about 24px), low
opacity (0.25) and pinned in the side margin (`right: 0.25rem`), and a login button calls
`loginWithGoogle()` directly on first click, with no intermediate modal. The footer logo SVG and brand
heading sit in a flex container (`display: flex; align-items: flex-start; gap: 0.75rem;`) with
`margin-top: -1px; flex-shrink: 0;` on `.footer-logo-icon`. Vite SPA projects keep `public/_headers`
with `Cache-Control: no-cache, no-store, must-revalidate` for `/*` and
`Cache-Control: public, max-age=31536000, immutable` for `/assets/*`. The Setlist API strips `sort`
from `req.query` before passing the filter to Mongoose `Schema.find(filter)`. A violation is a normal
finding in the diff.

Test evidence is optional; never require pasted logs or invent evidence. If present it must not be
fabricated. The test plan should exercise the change, not merely name a suite. Suggest appropriate
Playwright coverage with runnable local and CI steps; do not write tests during review. Draft status
is never a finding; leave readiness to the person or coordinator identified in
[draft-pr](../draft-pr/SKILL.md). Review changes to `AGENTS.md` and `docs/cross-ai-rules.md` for correctness but
never flag them as out of scope or require a `/learn` invocation. Body prose defects are Nits, not
merge blockers or code Suggestions. Test-file raw `any` and leftover debug output are Suggestions;
test files are `*.test.*`, `*.spec.*`, or under `test/`, `tests/`, `__tests__/`, `__mocks__/`, or
`e2e/`. Debug output only prints or writes a file no test reads. If the path or purpose is unclear,
do not apply the exception. In other files raw `any` and debug output remain normal findings. Never
recommend merging known defects or deferring one to a follow-up issue. Send fixes back to the PR's
own lane.

### Step 3: Post Review Feedback (Initial, Content-Only Post)

Synthesize findings with the “Review post form” and “Findings and repository checks” in the master
review design. The initial post is content-only: do not check or mention CircleCI yet. Put the
reviewer line last, naming the tool and model actually reviewing, never the PR author. Use the exact
compact form below; use the alternative empty headings where shown. Changes since last review go
after Must Fix; omit that section for a first review. Fixed findings use ✅. Nits follow
Suggestions.

```md
## PR Review Summary

**🛑 Changes Requested**

### 🛑 Must Fix Items

- 🛑 <unresolved blocking defect>

### Changes Since Last Review

- ✅ Fixed: <finding and resolution; include range or rebase explanation>

### Checklist Verification

- **Mergeability**: ✅ <result>
- **Snyk**: ✅ <result>
- **Scope**: ✅ <result>
- **Semver Bump**: ✅ <result>
- **Package-Lock**: ✅ <result>
- **Test Plan**: ✅ <result>
- **Architecture**: ✅ <result>
- **Guardrails**: ✅ <result>

### 🟡 Suggestions

- 🟡 <actionable code suggestion>

### 🔵 Nits

- 🔵 <issue or PR body prose>

🤖 Reviewed by <tool> — <model>
```

For a clean review use `**✅ Approved**` followed by `### Must Fix Items` and `✅ None`; use
`### Suggestions` / `✅ None` and `### Nits` / `✅ None` when those sections are empty. A 🛑 verdict
requires a nonempty `### 🛑 Must Fix Items` immediately after the verdict. Checklist rows use the
icon after the bold label and colon; version findings and the specified test-file exceptions use 🟡.
Do not put CircleCI in this checklist. Review form details and severity classification are in the
master design; worked posts are in the canonical companion document.

Write the body outside the repository, for example `/tmp/pr-review-<Repo>-<pr-num>.md`, and post:

```sh
deno task post-pr-review --repo <Owner/Repo> --pr <pr-num> --body-file <scratch_review_file> --head-sha <HEAD_SHA>
```

Never post a raw `gh pr review`. If the guard says the head changed, rerun Step 1 on the new head
and review again. An already-reviewed skip is success. On other failures fix the cause and retry;
there is no handoff or raw-write fallback. The command rejects invalid form or credentials and
performs bounded retry for transient failures. Final merge is Josh's decision.

### Step 4: CircleCI Resolution

Run only after the initial post is live. Check once:

```sh
gh pr checks <pr-num> --repo WebJamApps/<Repo>
```

If resolved, act on the result immediately. If pending, Claude Code uses `ScheduleWakeup` to
recheck, capped at about 30 minutes; do not use a blocking shell sleep loop there. Codex uses its
available nonblocking wait, also capped at about 30 minutes. agy checks about once per minute,
capped at about 15 minutes; prefer a native scheduling tool if available. Report when the cap
expires. If CircleCI passes, post nothing further and report the green result to Josh.

If CircleCI fails or remains pending at the cap, post exactly one follow-up using a scratch file.
Use the master “Review post form”: include the summary, verdict, relevant Must Fix and/or
Suggestions lines, and the final actual reviewer line; no checklist, Nits, or repeated findings. A
version-bump-only failure or unresolved version check is a Suggestion, and does not change an
otherwise approved verdict. Other failing or unresolved jobs are Must Fix; preserve existing
unresolved Must Fix items in the verdict without restating them. Name each failing job and detail;
for unresolved checks say they are still pending after N minutes and must be verified before merge.

```sh
deno task post-pr-comment --repo <Owner/Repo> --pr <pr-num> --body-file <scratch_ci_file>
```

Never call `post-pr-review` a second time for the same PR's CircleCI follow-up. The same-head guard
would skip it. Use the guarded comment command above, never raw `gh pr comment`.

## Rules moved from AGENTS.md

When inspecting automated reviews, use `.reviews[].commit.oid` and the summary header; manual
reviews under the same account do not count. Keep downstream conditional wording consistent with
CircleCI being checked after the content review. Suggestions must concern the changed artifact, not
speculative git mechanics or process lectures.
