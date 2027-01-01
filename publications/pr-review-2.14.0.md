# Pull request review

**WebJamApps · Public edition · 2.14.0 · December 31, 2026**

A reviewer needs to know who changed the code and which changes still need review.
For each new head follow the [review workflow](#review-workflow). The [eligibility check](#named-model-eligibility) determines which contributions still require independent review.

| Question | Start here |
| --- | --- |
| What does the reviewer do first? | [Review workflow](#review-workflow) |
| Who can review a new commit? | [Identity and tier](#identity-and-tier) and [fix attribution](#fix-attribution) |
| What if a rebase changed the commit IDs? | [Verifying earlier work](#a-pull-request-rebased-after-its-last-review) |
| How does a review reach GitHub? | [Guarded GitHub writes](#guarded-github-writes) and [review post form](#review-post-form) |
| What blocks a merge? | [Findings and repository checks](#findings-and-repository-checks) |
| How do we test the policy? | [Posting cases](#review-form-case-list) and [eligibility cases](#validation-of-model-switch-eligibility) |

This edition describes the design as of December 31. Some requirements may still be
in development. See the [review skill](../skills/pr-review/SKILL.md) for the procedure
and [Model tier order](model-tier-order-1.32.0.md) for reviewer selection. Director
coordinates work and reserves reviewers. The operator is the human responsible for
assignments and merges. Examples use roles and repository types. Private discussions,
decision logs, session records and individual incident identifiers are omitted.

## Purpose

`pr-review` audits a pull request, posts attributable findings through guarded commands,
and leaves merge decisions to the operator. Reviewer eligibility depends on the named model,
its contributions, and the reviewer-tier rules. A conversation can contain implementation
by one model and review by another. Switching to an eligible different model allows the
review to run in that conversation without requiring delegation.

The shared skill also governs finding severity and the boundary between architectural
review and repository quality checks. Its four guarded GitHub-write commands serve
reviewers on Claude Code, Antigravity, and Codex.

## Review workflow

Choose the reviewer for the initial head and each repaired head under [Model tier order, item 3](model-tier-order-1.32.0.md#how-the-order-is-used).

1. Fetch the PR metadata, current head, author attribution, and commit authors.
2. Establish the current named model and the models responsible for implementation and fixes. Apply the eligibility rules below before reading the diff.
3. Check whether an automated review already covers the current head. A model switch alone does not require another review of an unchanged head.
4. Read the diff and linked requirements. Evaluate mergeability, Snyk, scope, a repeated version bump, lockfile alignment, test evidence, API contracts, compatibility, and repository guardrails.
5. Post the content review through `deno task post-pr-review`, passing the evaluated head SHA and ending with the actual reviewing surface and model.
   The command confirms the post, as [Guarded GitHub writes](#guarded-github-writes) describes.
6. Resolve CircleCI after that initial post. Follow the skill's separate CircleCI follow-up rules. Do not repeat the content checklist or restate resolved findings.

The skill is responsible for interpreting eligibility. The posting command checks form,
credential safety, head freshness, and duplicate posting. It does not decide whether
the reviewer's analysis or claimed identity is correct.

## Named-model eligibility

### Identity and tier

A named model is the model identity, such as Sol, Astra, Sonnet, or Opus. Versions and
reasoning-effort settings within one named model do not create a different identity.
Surface names and session IDs do not establish a model change.

For live selection apply [Models on hold](model-tier-order-1.32.0.md#models-on-hold) first. Use [How the order is used, item 3](model-tier-order-1.32.0.md#how-the-order-is-used) for reviewer rank and selection and [Sonnet and Helium on Rung 4](model-tier-order-1.32.0.md#sonnet-and-helium-on-rung-4) to resolve version-specific rank. Apply the result to each contributor in the commit range below. Selecting an eligible reviewer does not dispatch one.

### Contributions within a conversation

The restriction follows the named model that wrote or pushed the implementation or
fix, rather than disqualifying every model that uses the conversation. An eligible different model in that conversation may review the contributing model’s work. Merely reading
the code, discussing it, or posting a review does not count as writing a fix.

A model that writes or pushes a fix cannot review that contribution simply by changing
its version, reasoning effort, or switching away and back. Preserve the contribution
history when determining eligibility. Do not assume only the last active model matters.
The same eligibility and contribution rules apply across sessions.

### Reviewing another model's fixes to a pull request you wrote

Judge independence on **all work still awaiting review on this pull request**. A model can review another model's fixes to its earlier work once an independent review has covered that earlier work. One unreviewed change by the proposed reviewer disqualifies it for the round, even if somebody else wrote the last commit. Keep the complete authorship history for ownership, repairs and recovery. An earlier contribution to the issue alone does not disqualify a reviewer.

1. Capture the repository, pull request, source and target branches, head and current target tip. Find the newest uniquely identifiable, signed automated content review for that pull request. Check its original text, ID, reviewer, submission time and reviewed commit against GitHub and any recorded receipt. Follow [Review workflow](#review-workflow) for a duplicate. A comment about CI, a repair summary or a draft handover cannot establish a review boundary.
2. A first review covers the whole pull request. For a follow-up, establish what the earlier independent reviews covered, including any earlier incremental ranges. If the last reviewed commit is an ancestor, use the changes after it through the captured head. Exclude already integrated target changes. Include conflict resolutions and changes to tests as well as production changes. When history has been rewritten, apply [the rebase check](#a-pull-request-rebased-after-its-last-review).
3. Apply [Identity and tier](#identity-and-tier) to every author of the remaining changes. Preserve each commit's signed attribution through a rebase. Routine branch maintenance alone does not make someone an implementation author. If the boundary cannot be proved, use the whole pull request. Unresolved authorship within the resulting range still requires [the authorship check](#establishing-identity-and-authorship).
4. In the review, identify the previous review, the current starting point (exclusive) and head (inclusive), and say what earlier review still covers. Describe any full review and why it was needed. Verify **every** earlier Must Fix and Suggestion against the current result. A Changes Requested review establishes what was inspected, never that its findings are resolved. Check integration with the current target, including interactions with unchanged code. Any new defect remains actionable.

### A pull request rebased after its last review

A rebase gives old commits new IDs. Use the same comparison for direct reviews and Director assignments. GitHub supplies the authoritative refs, review history and comparison. For a rewritten history, use the captured Git objects to verify the previously reviewed changes before excluding them.

- Establish the original reviewed series and the current series against their target histories. Require a unique common base for each, complete history and a consistent branch identity. Check that the old series maps in order to a single unchanged prefix of the current series. For each linear commit, replay its change from its original parent onto the corresponding new parent with Git's three-way merge. Require a clean result with exactly the new commit's entire tree, including paths, modes and binary contents. Check the changes and authors match one for one. Matching titles, timestamps or patch IDs alone cannot prove that.
- Compare the end of that verified prefix to the captured head on GitHub. Review every subsequent change. If only the target moved and the prefix accounts for all changes, recheck integration, findings and current checks. No empty comparison supplies approval. A new approval still requires a qualified independent reviewer and the current refs.
- A conflict during replay, altered earlier patch, missing object, dropped or reordered commit, ambiguous match or unverified merge resolution requires a full review. Do not guess a starting point or ask the operator to find one. Apply the same fallback when an eligible earlier review cannot be verified. Keep a hold if even the full review lacks reliable current refs or attribution.
- Recompute on any change of source, target or review evidence. When checking a post against its assignment, use the **preceding** review as the boundary. Never let a review prove its own independence. Retain the [guarded posting checks](#guarded-github-writes) and [Director's readiness requirements](../skills/director/design.md#moving-a-draft-to-ready-for-review).

### Keeping a reviewer available

Director chooses the worker and the person or model who can independently review the result together. Apply this to Epics, Urgent work and pull request queues, including linked pull requests. An automatic assignment must leave at least one available, permitted reviewer after the proposed work. A candidate who already reviewed a pull request can review it again if still independent.

1. **Before committing to a worker**, determine which changes still need review. For each permitted worker, include its proposed contribution and any unfinished work in that assessment. Check the resulting authors against [reviewer eligibility](#identity-and-tier), supported settings, the operator's restrictions and [available capacity for both roles](../skills/director/design.md#usage-limits). Check this before an issue claim, label change, repair checkout, helper assignment, continuation, reassignment or fallback that can add an author. Keep the original implementer responsible where the repair rules require it.
2. **Protect the remaining reviewer.** When another fix arrives, prefer the current qualified author or another existing contributor who can finish it while retaining the reviewer. If that is unavailable, compare the other permitted pairs under [Planning the whole Epic](../skills/director/design.md#planning-the-whole-epic). Do not switch the intended reviewer to coding until a qualified independent replacement is reserved. Avoid using the last reviewer on another job when a different feasible pairing keeps both jobs moving. Respect queue order. Keep the reason for each decision with the assignment.
3. **Recheck before work starts.** Under Director's existing ownership and run locks, verify the selected pair, review evidence, target, source, terminal places and shared allowance commitments again. Reserve both roles together and count each cost once. A future reset, unknown balance, unrequested specialist or assumed review by the operator cannot fill a vacancy. When a reviewer alone runs short, try an eligible replacement first. For a worker shortage honor the current operator instruction first, then use [the applicable fallback](model-tier-order-1.32.0.md#applying-a-quota-fallback) within that scope. Recheck the resulting pair. A replacement worker's effort does not change its review rank.
4. **Handle changes without duplicating work.** Reassess after each push, new finding, merge, quota change and restart. A new writer, a changed range or a conflict that needs behavioral edits can change the answer. Check again before handing over that work. Keep existing checkouts and possible writes protected. Recover a proven unused reservation through [Director recovery](../skills/director/design.md#recovery-after-interruptions). Revalidate the actual authors before review, posting, completion and readiness. Keep full history for attribution without using it as a blanket veto.
5. **If no pair fits**, explain which authors, restrictions or allowances rule out each remaining reviewer. Preserve the work, leave unrelated assignments moving and [retry the affected review](../skills/director/design.md#recovering-a-pull-request) when evidence changes. Never wait for Opus to reset. A direct instruction from the operator remains scoped to the specified work.

**Example.** A worker fixes a finding. Before assigning another fix, reserve the reviewer selected by [item 3](model-tier-order-1.32.0.md#how-the-order-is-used). If the proposed worker would consume that reviewer, test the existing contributor first. If an outside session has already contributed, recompute the range and check the pair again.

### Establishing identity and authorship

Use the active model information supplied by the surface, this conversation's model
history, and explicit model-selection statements from the operator. Identify contributions
from the conversation and PR attribution, including fix commits. Use the fix attribution defined in [Fix attribution](#fix-attribution) for commits a later fix introduced.

For a Codex session use [Codex identity](#codex-identity). Normalize its result to the named identity used by this skill. On Claude Code and Antigravity use active model information and conversation history. The operator’s explicit identification can resolve a missing model name.

If the current identity or a relevant contributor cannot be established, state exactly
what is missing and ask the operator. Do not guess, claim that no eligible reviewer exists
merely because this model is ineligible, or create a subagent to get around the uncertainty.
When the current model is eligible, perform the requested review in this conversation.
When it is ineligible, explain the applicable rule and leave reviewer selection to the operator.

### Fix attribution

Match each repair commit to its signed comment under [Fix PR, The comment](../skills/fix-pr/design.md#the-comment). Carry both the verified fixer and the publisher into the contribution history for that commit across sessions. For an older delegated repair missing the publisher, require independent publication evidence. If attribution cannot be resolved, stop the review and identify the missing evidence.

### Codex identity

Run `deno task whoami` before applying the reviewer rule. The lookup requires a
unique session record and uses the model from its latest turn. The configured
default can differ from the model that performed the work. Resolve the recorded
model to a single roster entry. Normalize versions and effort to the named identity
when checking independence.

The guarded commands use that verified identity for the closing reviewer line and
review follow-up. Stop before writing if the session is missing, ambiguous, unreadable
or has no turn, the model cannot be mapped, or two tools claim the same command.
A human correction can settle historical authorship. It cannot substitute for the
running model record required to sign a post.

## Guarded GitHub writes

| Command | GitHub operation |
|---|---|
| `deno task post-pr-review` | `gh pr review --comment` |
| `deno task post-pr-comment` | `gh pr comment` |
| `deno task post-issue-comment` | `gh issue comment` |
| `deno task edit-issue` | `gh issue edit` |

Each is a thin CLI over shared guards. The raw-write hook directs callers to these
commands. On Claude Code it vetoes the raw operation. On Antigravity the existing
translation shim carries the veto. Codex installs the shared guard hooks through
its own hook adapter. No new hook or registration is needed for model-switch eligibility.

All four commands reject empty bodies and credential-shaped literals. Review posts
require the review header, the colored-icon review form below, and a final reviewer-attribution line. The initial review
passes its captured head SHA so the guard refuses a changed head and skips a duplicate
review at the same head. Transient transport failures use the bounded retry helper.
The commands expose no approval or request-changes review action.

**Confirming a review post.** After GitHub accepts the review, `deno task post-pr-review` reads the
pull request's reviews with `gh pr view` and looks for this review: the same text, the same reviewer
line and the evaluated head SHA. It prints the reviewed commit. If the review is not there
yet it looks again, up to three times over ten seconds. If it still cannot find the review it ends with an error
saying that GitHub accepted the post and it could not be confirmed. It never posts a second time.
For a Director review it saves the run's record before it looks, so running the command again is refused.
CircleCI is read in its own later step, so a failed read there cannot hide a review that posted.

### Review post form

`scripts/gh-write/guard.ts` enforces the structural review template on two posting paths, ignoring content inside backtick fenced code blocks when checking headings and lines:

- **Initial or re-review (`deno task post-pr-review`):**
  1. Carries a standalone `## PR Review Summary` heading.
  2. Its next non-empty line is verbatim `**✅ Approved**` or `**🛑 Changes Requested**`.
  3. On `**🛑 Changes Requested**`, the very next non-empty line is `### 🛑 Must Fix Items` (no prose or other heading in between) and that section contains at least one `- 🛑 ` bullet line.
  4. On `**✅ Approved**`, `### 🛑 Must Fix Items` is forbidden, and `### Must Fix Items` appears containing `✅ None`.
  5. If `### Changes Since Last Review` appears, it comes after the Must Fix section, never before it.
  6. `### Checklist Verification` appears, and every bullet line inside it places a severity icon immediately after the bold check label and colon: `- **<Label>**: ✅ `, `- **<Label>**: 🛑 `, or `- **<Label>**: 🟡 `.
  7. Either `### 🟡 Suggestions` (containing at least one `- 🟡 ` bullet line) or `### Suggestions` (containing `✅ None`) appears.
  8. Either `### 🔵 Nits` (containing at least one `- 🔵 ` bullet line) or `### Nits` (containing `✅ None`) appears as the final section before the closing reviewer line.
  9. Final non-empty line is `🤖 Reviewed by <tool> — <model>`.
- **Step 4 CircleCI follow-up (`deno task post-pr-comment` when the body carries `## PR Review Summary`. Non-review comments without that heading are untouched):**
  1. Carries `## PR Review Summary` followed immediately by `**✅ Approved**` or `**🛑 Changes Requested**`.
  2. Forbids `### Checklist Verification`, `### 🔵 Nits`, and `### Nits`.
  3. Requires at least one finding bullet under `### 🛑 Must Fix Items` (`- 🛑 `) or `### 🟡 Suggestions` (`- 🟡 `), matching the verdict (`**🛑 Changes Requested**` requires `### 🛑 Must Fix Items` with `- 🛑 `. `**✅ Approved**` forbids `### 🛑 Must Fix Items` and requires `### 🟡 Suggestions` with `- 🟡 `).
  4. Final non-empty line is `🤖 Reviewed by <tool> — <model>`.

Any violation exits 1 without posting and names the exact missing or malformed structural element.

#### Review form case list

Each row is a literal input passed to `runFormGuards` (or `post-pr-review` / `post-pr-comment`):

| Case | Mode | Literal input shape | Outcome |
|---|---|---|---|
| F1 | `post-pr-review` | `## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon` | pass |
| F2 | `post-pr-review` | `## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Missing null check.\n\n### Changes Since Last Review\n- ✅ Fixed prior issue.\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n- **Scope**: 🛑 Bug in diff.\n\n### 🟡 Suggestions\n- 🟡 Extract helper.\n\n### 🔵 Nits\n- 🔵 PR summary is stale.\n\n🤖 Reviewed by agy — Gemini Neon` | pass |
| F3 | `post-pr-review` | `## PR Review Summary\n**Verdict: Ready for Human Review & Merge**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon` | refuse (missing/invalid verdict line) |
| F4 | `post-pr-review` | `## PR Review Summary\n**🛑 Changes Requested**\n\nIntro paragraph.\n\n### 🛑 Must Fix Items\n- 🛑 Bug.\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon` | refuse (content between red verdict and `### 🛑 Must Fix Items`) |
| F5 | `post-pr-review` | `## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- Missing icon on bullet.\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon` | refuse (missing `- 🛑 ` bullet under Must Fix) |
| F6 | `post-pr-review` | `## PR Review Summary\n**✅ Approved**\n\n### 🛑 Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon` | refuse (`### 🛑 Must Fix Items` forbidden on Approved) |
| F7 | `post-pr-review` | `## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: Clean without icon.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon` | refuse (checklist row missing severity icon) |
| F8 | `post-pr-review` | `## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### 🟡 Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon` | refuse (`### 🟡 Suggestions` requires `- 🟡 ` bullet. Use `### Suggestions` for `✅ None`) |
| F9 | `post-pr-review` | `## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon` | refuse (missing Nits section) |
| F10 | `post-pr-comment` | `## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Failing: Format check.\n\n🤖 Reviewed by agy — Gemini Neon` | pass |
| F11 | `post-pr-comment` | `## PR Review Summary\n**✅ Approved**\n\n### 🟡 Suggestions\n- 🟡 CircleCI "Version bump check (PR branches only)" is failing.\n\n🤖 Reviewed by agy — Gemini Neon` | pass |
| F12 | `post-pr-comment` | `## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Failing: Format check.\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n🤖 Reviewed by agy — Gemini Neon` | refuse (follow-up forbids `### Checklist Verification`) |
| F13 | `post-pr-comment` | `## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Failing: Format check.\n\n### 🔵 Nits\n- 🔵 Stale summary.\n\n🤖 Reviewed by agy — Gemini Neon` | refuse (follow-up forbids Nits) |
| F14 | `post-pr-comment` | `## PR Fix Summary\n\nFixed both items.\n\n🤖 Fixed by Claude Code — Claude Opus` | pass (not a review post. Untouched) |

Keep `skills/pr-review/SKILL.md` within the 23,000-byte limit.

Named command permissions are defense in depth. The installation design maintains
explicit allows for these capabilities and prunes broad task-runner and GitHub-verb
allows. Permission handling follows each surface's supported mechanism. The shared
guarded commands do not depend on identical permission implementations. The established
installer/pruner migration requirement remains confined to those utilities, with Deno
logic covered by the repository coverage gate. Other Bash utilities are outside that
migration scope. Model-switch eligibility adds no installer migration work.

### Recovering a posted Changes Requested review

A missing section can stop Director from handing real defects back to the implementer. In the signed review of the fallback capacity fix, the reviewer reported two blockers and ended the checklist with the signature. The review omitted both Suggestions and Nits. GitHub received the review, so posting again would duplicate it. Editing it would break the match with the text Director recorded.

**Keep the original review.** Director can recover the Must Fix items from that exact post. The missing sections remain unknown. Recovery can only return work to the implementer. It cannot create an approval, mark the pull request ready, dismiss a finding or declare the omitted sections empty.

1. The owning Director identifies the post by GitHub review node ID with `finish-pr <run-id> <assignment> <handoff-id> --recover-review <id>` for the stopped review. The ID selects one post and grants no authority. Ordinary completion keeps its strict parser. Apply [Recovering a pull request](../skills/director/design.md#recovering-a-pull-request) and verify the assigned reviewer’s identity, session and independence. Require exactly one matching guarded post in the posted state. Match the live review ID, submission time within the assignment, reviewed commit, signature and original body digest. Recheck the open pull request, source branch, target branch and tip, live checks and ownership before committing the result. Hold on incomplete, conflicting or changed evidence.
2. Only a single current, signed initial review with the exact Changes Requested verdict qualifies. Require the summary, one or more unambiguous Must Fix bullets, a complete checklist and the final signature in order. Both trailing sections must be entirely absent. Reject partial sections, misplaced findings, yellow or blue findings or checklist signals, stray prose, duplicate headings, ambiguous content and any current review follow-up. Apply the [review post form](#review-post-form) to a temporary copy with just the two empty sections supplied to isolate the omission. Never post, save, sign or hash that copy as evidence. Use the original text for every finding.
3. Finish only the matching review assignment. In the existing review receipt record the negative outcome (`approved: false`) and bind recovery to the original handoff, review ID, submission time and body digest. Retain the original post. Under the run locks allow only one completion across retries, crashes or concurrent attempts. A replay cannot reserve another worker. Leave any other holds in place.
4. On a queue refresh or restart, verify that binding against the saved post and the current GitHub review again before using the recovered findings. A changed, missing or ambiguous review on the same refs puts the item on hold, even if replacement text says Approved. When the head or target changes, invalidate the old receipt and use the normal branch and review checks. Follow [Review and notification](../skills/director/design.md#review-and-notification) for repair and independent re-review. Director retains responsibility for each round until the pull request is ready for the operator.

**Regression checks.** Replay the original review and matching guarded record with disposable state and simulated GitHub responses. Check the first completion, a restart and a competing retry. The implementer must receive both original findings once, covering duplicate label writes during concurrent retries and launch without verified provider balances. Expect no GitHub write during recovery, one negative receipt, one eligible repair and no ready notification. Repeat with an Approved verdict, a follow-up alone, one missing section, a changed body, an unverified worker, a stale coordinator, moved refs and incomplete reads. None qualifies for recovery. A corrected head needs its own eligible review. Use the shared guard from the [review post form](#review-post-form) to prevent a recurrence.

## Findings and repository checks

A Must Fix identifies an unfixed defect in the merged artifact, a merge conflict, or a
blocking security/CI failure. Metadata and description errors belong in the skill's Nit
section and cannot alone produce Changes Requested. Fixed findings use a green check
in Changes Since Last Review, after the Must Fix section. Suggestions contain actionable
improvements to the code under review. The skill's existing test-file exceptions apply.

Repository tools own mechanical formatting, lint, complexity, duplication, coverage, and
version checks. Review prose does not repeat those checks. Architectural review checks callers
of changed APIs, additive backend changes before frontend consumption, secret literals,
and opportunities for runnable local and CI end-to-end tests. Reviewers suggest tests;
they do not silently add implementation or tests during a review.

The tooling standard sets `jscpd` at the repository's configured absolute threshold
of 5 percent. Exceeding the threshold is a failure. Staying within it produces no
duplication finding. It is not a comparison with the base branch's duplication level.

| Repository group | Duplication | Code-quality standard |
|---|---|---|
| Frontend applications | `npm run jscpd` | ESLint sonarjs, security, unicorn, promise, react-hooks, jsx-a11y-x, Vitest, and import-x plugins |
| Node services | `npm run jscpd` | ESLint sonarjs, security, unicorn, promise, Node, and import-x plugins |
| web-jam-tools | `deno task jscpd` | Native Deno lint, type checking, and at least 90 percent line coverage |

Frontend plugins stay in frontend repositories. Deno tooling does not acquire Node/ESLint
dependencies to implement this standard. Each repository's CI executes its own configured
checks. Model-switch eligibility does not change the tooling standard or commission
another rollout of it.

### Lint findings block a merge

ESLint runs inside `npm test`, which CircleCI runs on every pull request. A finding shown only as a
warning passes that step, so it enforces nothing. In an active Node repository every SonarJS finding
is an error, and the code carries none.

**Use the plugin's own list.** SonarJS ships a recommended list that turns 230 rules on and leaves
66 off. The configuration takes that list as it is: `rules: sonarjs.configs.recommended.rules`. It
never sets every rule on the list to one level, because that also turns on the 66 the plugin leaves
off, such as a required file header and a ban on repeated text.

**Any warning fails.** In a repository this section changes, the ESLint command inside `npm test` carries
`--max-warnings 0`, so the rules from ESLint, TypeScript and React that report warnings block a merge
too.

**Fix findings in the code.** The following exceptions apply.

- A rule that makes no sense in tests is turned off for test files only. These are
  `sonarjs/no-skipped-tests`, already off there, and `sonarjs/no-clear-text-protocols`, because tests
  check how `http://` addresses are handled.
- Where the code is right as it stands, one `eslint-disable-next-line` comment names the rule and says
  why after `--`. Comments already in the code are left alone.

**A fix keeps the behavior.** The existing tests pass unchanged, apart from a test that expects a
message on `console.log`. A function with no test for the part being split gets that test first.

| Finding | What clears it |
|---|---|
| `sonarjs/cognitive-complexity`, `sonarjs/no-nested-conditional`, `sonarjs/regex-complexity` | Split the function, choice or pattern into named parts. The limit of 15 stays. |
| `sonarjs/super-linear-regex`, `sonarjs/slow-regex`, `sonarjs/duplicates-in-character-class` | Rewrite the pattern so that it cannot slow down on long text, with a test for the text it matched before. |
| Unused imports, variables and stored values | Delete them. |
| `no-console` | Report a failure with `console.error`. Delete a message that only traces progress. |
| `react-hooks/exhaustive-deps` | Restructure the effect so that its list is complete. Where it leaves a value out on purpose, so that it does not run again and undo what someone typed, keep the list and give the reason in a comment. Never add a value only to silence the rule. |
| `sonarjs/no-ignored-exceptions` | Handle the error, or say in a comment why nothing is done. |
| `sonarjs/link-with-target-blank` | Open the page with `noopener`. |
| `sonarjs/pseudo-random` | Take the diagram's ID from `crypto.randomUUID()`. |
| Any other rule | Follow the rule’s guidance and verify the result. |

**Behavior changes need their own tests.** For example, an email validator that
accepts malformed addresses and stalls on long input needs both correctness and
performance cases. A faster implementation alone leaves the validation defect.

**Rollout order.** First restore the recommended rule list while reporting warnings.
Fix findings by area. Once none remain, enforce errors and the zero-warning limit.
In three example repositories, applying the recommended list reduced the initial
counts from 2,346 to 180, 948 to 52, and 202 to 8. The remaining findings still
needed investigation.

### The version check

Active deployed Node repositories require a pull request's `package.json` version to be strictly greater than the version on `origin/dev`. CI checks this in a step named "Version bump check (PR branches only)", which skips the `dev` and `main` branches, compares the branch's version with `origin/dev`'s, and on failure prints the next free patch version.

**`web-jam-tools` does not require a per-PR `deno.json` version bump.** Nothing at runtime in `web-jam-tools` reads `deno.json`'s `"version"` field, and requiring every PR to edit line 3 of `deno.json` caused parallel pull requests to collide continuously, forcing rebases, canceling in-flight CircleCI runs, and triggering full re-reviews. Accordingly:

- `web-jam-tools`'s `.circleci/config.yml` removes the `"Version bump check (PR branches only)"` step from `gate`.
- `hooks/semver-push-reminder.sh` skips the reminder for `web-jam-tools` (where `deno.json` is not bumped per PR) while continuing to remind and warn against double-bumps on `package.json` repositories.
- `deno.json` keeps its `"version"` string untouched on normal PR branches (only bumped manually on `dev` → `main` releases if desired), so `scripts/create-draft-pr.sh` continues to guard PR bodies without error.
- `skills/draft-pr/SKILL.md`, `skills/delegate/SKILL.md`, `skills/pr-review/SKILL.md`, and `docs/cross-ai-rules.md` remove the per-PR `deno.json` bump requirement for `web-jam-tools` and apply the one-bump-per-PR rule only to the Node repositories listed below.

| Repository | Where the step runs | Version it reads | Status |
|---|---|---|---|
| Active deployed Node applications | `build` job | `package.json`, read with Node | Required on every PR |
| web-jam-tools | none (removed from `gate`) | none on PRs | Active — no per-PR `deno.json` version bump |

Require branches to be current with `dev` before merging. A passing version check can become stale when the target advances.

The review does not compare versions itself, since CI does where required (and `web-jam-tools` requires no per-PR bump). For repositories that run the step, a red version step reaches the review the way any CI result does, after its first post, and is reported as a Suggestion, as the skill already does for that step. A second bump in a later commit while `dev` did not move is not something the step checks, so the review still reports it as a Suggestion on `package.json` repositories. The skill names the step by name, never by a line number in a CI file. Each repository's step lands before the skill stops its own comparison.

## Claude Code, Antigravity and Codex

Claude Code, Antigravity, and Codex read the same canonical `skills/pr-review/SKILL.md`
through installed links. Each applies [Named-model eligibility](#named-model-eligibility)
and the same guarded posting commands. Model identity comes from the
active surface and conversation rather than a Claude-only memory directory.

| Mechanism | Claude Code | Antigravity | Codex |
|---|---|---|---|
| Eligibility and review instructions | Shared skill | Shared skill | Shared skill |
| Review scope after a rebase | Shared comparison and replay check | Same check | Same check |
| Director pairing | Check the resulting authors and reserve both roles before pickup | Same check | Same check |
| Active identity | Active model information and conversation | Selected model information and conversation | Current session's model record and conversation |
| Model-switch review | Eligible new model reviews here | Eligible new model reviews here | Eligible new model reviews here |
| GitHub writes | Shared Deno tasks | Shared Deno tasks | Shared Deno tasks |
| Review post form guard | `scripts/gh-write/guard.ts` via `deno task post-pr-review` and `deno task post-pr-comment` | Same shared Deno tasks and guard | Same shared Deno tasks and guard |
| Recovery of an incomplete signed review | Director verifies the original post and returns only blocking findings for repair | Same Director command | Same Director command |
| Confirming a review post | `deno task post-pr-review` | Same shared Deno task | Same shared Deno task |
| Raw-write veto | Shared hook | Shared hook through agy shim | Shared hook through Codex adapter |
| Content-only skill update | Existing link exposes merged content | Existing link exposes merged content | Existing link exposes merged content |
| Version check | Each repository's CircleCI | Each repository's CircleCI | Each repository's CircleCI |
| Lint findings | Each repository's CircleCI | Each repository's CircleCI | Each repository's CircleCI |

Installing is for new links or changed registrations. Updating the existing skill and
its instruction tests needs no reinstall. The rule allowing same-conversation reviews
does not require that every surface host every model: the operator can select an eligible model
on a surface that supports it.

## Validation of model-switch eligibility

Update the existing instruction tests in `test/pr_review_reviewer_eligibility_rule.test.ts`.
They must pin the named-model rule and the eligibility check before diff inspection,
and replace both unconditional session-wide bans. This is a skill instruction change,
not a runtime identity-verification service. Tests prove the required instructions are
present and consistent. They do not claim to measure an agent's judgment.

Use each author row of [How the order is used, item 3](model-tier-order-1.32.0.md#how-the-order-is-used) to test reviewer selection for an original implementation and for a fix to another author’s PR. Exercise both an eligible selection and a selection below the author’s rung. The cases here exercise conversation identity, attribution and the reviewed commit range.

Use recorded histories for the conversation cases below, including former models. They test contribution history in isolation. For a real handoff, apply [Identity and tier](#identity-and-tier). Include a change between Sonnet versions on different tools in the existing version-switch test.

| Conversation sequence | Required result |
|---|---|
| Author writes → the operator selects an eligible different model → review requested | The selected model reviews directly in the conversation if it has contributed none of the work in scope |
| Astra writes → Terra xhigh selected | Refuse under [item 3](model-tier-order-1.32.0.md#how-the-order-is-used). Verify that changing effort cannot qualify the reviewer. |
| Terra writes → independent review → Astra changes behavior → Terra xhigh selected | Refuse review of the outstanding Astra fix even when the original implementation is outside the range. |
| Opus repairs an Astra PR under an explicit exception → Opus requested in another session | Refuse self-review of the repair. |
| Haiku fixes → Claude Code parent publishes in interim mode → parent requested in a fresh session | Read the posted identities and refuse the publishing model. Repeat for the fixer and for an unresolved historical publisher. |
| Sol writes → Sol review requested | The writing model does not review its own contribution |
| Sol writes → another Sol version selected | No different-model exception |
| Sol writes → Sol reasoning effort changed | No different-model exception |
| Hydrogen writes → Hydrogen selected in another agy conversation | No different-model exception |
| Sol writes → Astra reviews without fixing → Astra reviews a new eligible head | Reviewing alone does not disqualify Astra |
| Sol writes → Astra fixes → reviewer selected | Check the new contributions and apply [item 3](model-tier-order-1.32.0.md#how-the-order-is-used) to the repaired head. |
| Opus writes or fixes → another Opus session selected | The named identity and contribution history carry across sessions |
| Sol writes → Astra selected → same head already reviewed | Apply the existing duplicate-review rule |
| Sol writes → another model reviews → Luna fixes → the operator asks Sol to review | Sol reviews the commits since that review and says its review covers only them |
| Sol writes → another model reviews → Sol and Luna both fix → Sol review requested | Sol does not review. One commit in the range is its own |
| Sol writes → no review yet → Luna fixes → Sol review requested | Sol does not review. A first review covers every commit, Sol's included |
| Terra writes → another model reviews → Sol fixes → Sonnet selected | Apply [How the order is used, item 3](model-tier-order-1.32.0.md#how-the-order-is-used) to the repaired head and check all outstanding contributors |
| Reviewed → branch rebased → unchanged prefix verified → another author adds fixes | Review all remaining changes and identify the matched boundary |
| Original author adds a fix after the review → someone else adds a later fix | The original author cannot review the round |
| Earlier change altered during rebase, history incomplete or replay ambiguous | Review the whole pull request and check all contributors |
| A review requested changes → new fixes arrive | Keep each outstanding finding until verified against the current result |
| Only the base changes | Recheck integration and readiness against the live target. The old review grants no new approval |
| A commit since the last review has no author the reviewer can establish | Name the commit and ask the operator. Do not guess |
| Contributor identity cannot be established | Explain the missing information and ask the operator. Do not guess or delegate automatically |

**Reproduce the three cases** with disposable histories, signed reviews, repair comments and simulated GitHub and provider responses. Use the same evidence through the shared review skill and the installed Director entry on each surface. Check reviewer eligibility separately from mergeability, ownership and capacity.

| web-jam-tools example | Evidence after the last review | Expected result |
|---|---|---|
| Conversation identity | Two reviewed changes replay exactly. Astra adds two fixes. | Apply [item 3](model-tier-order-1.32.0.md#how-the-order-is-used) to both fixes. Keep the old findings visible. |
| Tooling blocker | Three reviewed changes replay exactly. Astra adds one fix. | Select the reviewer for the new change under [item 3](model-tier-order-1.32.0.md#how-the-order-is-used). An unresolved draft owner still prevents dispatch. |
| Codex workers | Neon and Astra both contribute after the last review. | Neither can review the round. The last author alone would give the wrong answer. |

Replay the last case **before** the second author contributes. Make the reviewer selected by [item 3](model-tier-order-1.32.0.md#how-the-order-is-used) the only one available. Reject assigning that reviewer to the fix before creating a checkout or changing a label. Exercise a permitted alternative worker, a replacement reviewer and no valid pair. With two eligible jobs and one scarce reviewer, expect both to proceed when a different pairing allows it. Change the quota after planning, race a competing reservation and restart twice. Expect one reservation per role, no duplicate launch and no loss of active work. Verify fallback with a shared allowance and a reviewer who contributed to the outstanding changes. When a verified instruction selects Terra xhigh for eligible work on an Opus outage, check that Director tries that route immediately and verifies an independent reviewer. If Astra contributed to the outstanding changes, the pair with Astra fails. Check the next permitted pair without waiting for a reset. Do not infer permission to replace a reviewer from a coding fallback.

Test an ordinary follow-up, no prior review, multiple review rounds, missing signatures, conflicting review times, edited evidence, dropped and reordered commits, binary and mode changes, conflicts and an unchanged replay with a different target. Move the head during posting and the target during recovery. Verify that one post cannot serve as its own boundary and that an invalidated review cannot mark the pull request ready. Run the updated eligibility tests, skill validators and required repository checks.

## Implementation and verification

| Area | Where to check | What to verify |
| --- | --- | --- |
| Review scope | [Attribution](../src/director/pr_attribution.ts) | Compare signed history and captured Git objects without moving the branch. Missing history requires a full review. |
| Posting | [Shared guard](../scripts/gh-write/guard.ts), [review tests](../test/post_pr_review.test.ts) and [comment tests](../test/post_pr_comment.test.ts) | Confirm the form, current head, matching post and duplicate refusal. |
| Recovery | [Director](../skills/director/design.md) and [finding selection](../src/fix-pr/review_findings.ts) | Preserve the original post and negative receipt. Keep any temporary form check in memory. |
| Installation | [Skill tests](../test/skills_validation.test.ts) | Verify that all three installed links resolve to the same checkout and both publications are readable there. |
| Repository checks | Repository CI, lint configuration and test scripts | Confirm the applicable version, warning, duplication and coverage requirements. |

Director stores the prior review identity and digest, reviewed and matched commits, comparison result, current refs, outstanding authors and selected pair with the existing assessment and assignment in the run record above. Preserve full signed attribution separately. Recheck a saved assessment before reuse. Older records without scope evidence need a fresh assessment. Preserve their ownership and pending writes. The direct review uses the same comparison in memory and states its scope in the GitHub post.

## Revision history

| Version | Date | Change |
| --- | --- | --- |
| 1.0.0 | 2026-08-24 | Introduced attributable posts and consistent findings. |
| 2.0.0 | 2026-10-04 | Allowed an eligible different model to review in the same conversation. |
| 2.1.0 | 2026-10-10 | Defined the range for reviewing another model’s fixes. |
| 2.2.0 | 2026-10-24 | Handled rewritten history after a rebase. |
| 2.3.0 | 2026-11-13 | Moved reviewer selection to the shared tier order. |
| 2.4.0 | 2026-11-17 | Assigned stale version checks to CI. |
| 2.5.0 | 2026-11-19 | Updated reviewer pairings for revised tiers. |
| 2.6.0 | 2026-11-20 | Included the authors of fixes in eligibility decisions. |
| 2.7.0 | 2026-11-25 | Removed the per-PR tools version bump. |
| 2.8.0 | 2026-12-14 | Added structural validation of review posts. |
| 2.9.0 | 2026-12-21 | Allowed limited recovery of a signed negative review with two missing sections. |
| 2.10.0 | 2026-12-21 | Separated historical examples from live routing. |
| 2.11.0 | 2026-12-23 | Specified the recommended lint rules and a zero-warning gate. |
| 2.12.0 | 2026-12-24 | Required confirmation of a posted review against its text, signature and head. |
| 2.13.0 | 2026-12-28 | Verified reviewed changes after a rebase and reserved independent reviewers before work starts. |
| 2.14.0 | 2026-12-31 | Linked [review workflow](#review-workflow) to the reviewer table and [fix attribution](#fix-attribution) to its owner. |
