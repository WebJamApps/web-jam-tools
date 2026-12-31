# The backlog-groom skill

`/backlog-groom` reads every open issue in the eight active repositories, finds the ones that have drifted — a wrong or missing model label, a stale block, a body nobody could work from, a missing type or milestone, finished or duplicate work, and a Priority level that no longer says when to work the issue — and shows the operator a numbered page of proposed fixes in Chrome. It changes nothing on GitHub until he approves, and then one command applies exactly the items he approved, reads each one back and writes a receipt. A background helper does the run, so his session stays free while it works.

## Revision History

| Version | Date | Epic / Issue | Why | Added / Modified Requirements |
|---|---|---|---|---|
| 1.0.0 | 2026-10-11 | [design-issue design document improvements & file-issue/backlog-groom priority improvements](https://github.com/WebJamApps/web-jam-tools/issues/1329) | The skill's first design document: what a run does, which model does it, the Priority check with the share of open issues each level takes, the ranking, the two facts the model judges and the focus the operator names for the run, the model label check against the triage table, and every edit made through the guarded commands. | — |
| 1.1.0 | 2026-10-31 | [Epic: skills/backlog-groom redesign — high-performance snapshot collection, guarded batch execution, milestone governance, and click-friction elimination](https://github.com/WebJamApps/web-jam-tools/issues/1495) | The snapshot, the helper every run starts, one apply command with read-back and a receipt, the report page, the milestone rules with every live milestone registered, type and parent edits on existing issues, the rule for an Epic's level, and the batch of Low and Medium Flash relabels. | — |
| 1.2.0 | 2026-11-06 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | The model label check estimates the size of each open `Flash` or `Terra` coding issue, so the triage table's size line can propose a label, and proposes a split above the split line in "Sizing". | — |
| 1.3.0 | 2026-11-11 | Milestone registration | "The Priority check" holds issues already open to a level passing down the chain of blockers. "What it checks" finds a `Blocked` issue with no calendar reminder and a reminder left behind, and "The apply command" adds and removes a reminder. | — |
| 1.4.0 | 2026-11-13 | [add Gemini 4 Hydrogen to our agents team, update all workflows and tier rulings accordingly based on its reasoning capabilities and token consumption](https://github.com/WebJamApps/web-jam-tools/issues/1788) | The everyday lane is `Terra` and `Sonnet`, so its batch is the everyday-lane batch; a run typed in agy hands its work to a helper started as `inherit`, which runs Hydrogen, agy's default. | — |
| 1.5.0 | 2026-11-27 | [Epic: skills/backlog-groom redesign — high-performance snapshot collection, guarded batch execution, milestone governance, and click-friction elimination](https://github.com/WebJamApps/web-jam-tools/issues/1495) | "The apply command" defines how moving an issue that already has a parent works: standalone parent edits refuse to replace a different existing parent unless an explicit replace flag is passed, treat an already-matching parent as a no-op, and let the apply command move a child automatically only when the approved finding moves from a named existing parent. | — |
| 1.6.0 | 2026-11-27 | [scripts/edit-issue: set the native type and the parent of an existing issue and read each back](https://github.com/WebJamApps/web-jam-tools/issues/1644) | "The apply command" adds detaching an issue from its parent with read-back verification so open children under closed Epics can be detached through the guarded edit and apply commands instead of being left out of scope, and records that the remaining parent-replace, parent-detach, and post-merge batch work moves to a fresh follow-up child issue after the initial type-and-parent slice merged. | — |
| 1.7.0 | 2026-12-02 | [Epic: skills/backlog-groom redesign — high-performance snapshot collection, guarded batch execution, milestone governance, and click-friction elimination](https://github.com/WebJamApps/web-jam-tools/issues/1495) | Immediate post-write verification reads failed when GitHub's read side lagged behind a completed write; native field and batch read-backs now use one shared bounded retry check that absorbs short consistency lag while still failing closed on unreadable responses or real mismatches | Added: [Bounded read-back verification](#bounded-read-back-verification); Modified: [The apply command](#the-apply-command); [What it refuses to do](#what-it-refuses-to-do); [Both surfaces — Claude Code, agy and Codex](#both-surfaces-claude-code-agy-and-codex); [Load-bearing premises](#load-bearing-premises); [Where things live](#where-things-live) |
| 1.8.0 | 2026-12-10 | [Epic: skills/backlog-groom redesign — high-performance snapshot collection, guarded batch execution, milestone governance, and click-friction elimination](https://github.com/WebJamApps/web-jam-tools/issues/1495) | Ranking startable blockers by how many open issues waited on them let target shares lift low-priority blockers to Urgent even when they blocked only Low work. Removed waiting-count ranking so blocking raises an issue only through the chain rule up to the highest level among the open issues it holds up, and added a literal case list for ranking and chain behavior. Added: [Ranking and chain case list](#ranking-and-chain-case-list); Modified: [The Priority check](#the-priority-check); [What it refuses to do](#what-it-refuses-to-do); [Load-bearing premises](#load-bearing-premises). |
| 1.9.0 | 2026-12-16 | Helper effort selection | The helper needs to respect the operator’s effort choice. | Modified: [Which model does the run](#which-model-does-the-run), [What happens when the operator types it](#what-happens-when-the-operator-types-it), [What it checks](#what-it-checks), [The everyday-lane batch](#the-everyday-lane-batch), [What it refuses to do](#what-it-refuses-to-do), [Both surfaces — Claude Code, agy and Codex](#both-surfaces-claude-code-agy-and-codex) |
| 1.10.0 | 2026-12-19 | [Urgent Epics new rule](https://github.com/WebJamApps/web-jam-tools/issues/2376) | Rank each Epic by the most pressing work that can start. | Added: [Choosing the Urgent Epic](#choosing-the-urgent-epic), Modified: [The snapshot](#the-snapshot), [The Priority check](#the-priority-check), [Ranking and chain case list](#ranking-and-chain-case-list), [The report](#the-report), [The apply command](#the-apply-command), [What it refuses to do](#what-it-refuses-to-do), [Both surfaces — Claude Code, agy and Codex](#both-surfaces-claude-code-agy-and-codex) |
| 1.11.0 | 2026-12-21 | [opus 5.6 and sonnet 5.6](https://github.com/WebJamApps/web-jam-tools/issues/2469) | Keep backlog grooming available while Sol is on hold and preserve the session for the operator. | Modified: [Which model does the run](#which-model-does-the-run), [What it checks](#what-it-checks), [Both surfaces — Claude Code, agy and Codex](#both-surfaces-claude-code-agy-and-codex), [Load-bearing premises](#load-bearing-premises) |
| 1.12.0 | 2026-12-24 | [pr-review and work-issue skills on Flash requires way too many allow Yes clicks](https://github.com/WebJamApps/web-jam-tools/issues/1304) | Codex no longer asks the operator about every GitHub lookup, so this design points at the rule instead of repeating it. | Modified: [What it refuses to do](#what-it-refuses-to-do), [Both surfaces — Claude Code, agy and Codex](#both-surfaces-claude-code-agy-and-codex) |
| 1.13.0 | 2026-12-31 | Epic selection | A parent link must be valid before a child can qualify an Epic for an Urgent position. | Modified: [What it checks](#what-it-checks), [Choosing the Urgent Epic](#choosing-the-urgent-epic), [Ranking and chain case list](#ranking-and-chain-case-list), [Load-bearing premises](#load-bearing-premises) |

## What happens when the operator types it

The operator types `/backlog-groom`, with a focus when he wants one: `/backlog-groom focus example-milestone`. On Codex the same skill is typed `$backlog-groom`.

1. **Find the model.** Follow [Which model does the run](#which-model-does-the-run).
2. **Start the helper.** Pass the focus to the helper selected in step 1.
3. **Collect once.** The helper runs `deno task backlog-groom:collect`, as "The snapshot" says, and reads that file from then on.
4. **Check.** The helper checks each issue against the seven categories under "What it checks" and writes its proposals to the findings file. Where the snapshot cannot prove something, such as whether a pull request merged, it reads with `gh issue view` or `gh pr view`.
5. **Rank.** For each repository the helper runs `deno task backlog-groom:rank` against the snapshot, with its judgments, and adds the proposed moves to the findings file.
6. **Sort the everyday-lane relabels.** The helper runs `deno task backlog-groom:filter-labels`, as "The everyday-lane batch" says.
7. **Write and open the report.** The helper runs `deno task backlog-groom:report`, which writes the report, renders it and opens it in Chrome, as "The report" says.
8. **Show the summary.** The session shows the operator the count for each category and each batch, with the item numbers. The report holds every item.
9. **Wait.** Nothing is edited until the operator answers. He can approve single items, a batch, or everything but the ones he names.
10. **Apply.** The helper runs `deno task backlog-groom:apply` once with the items he approved, as "The apply command" says.
11. **Report back.** The session shows how many items were applied, already done, changed since the report and failed, naming each one that was not applied.

## Which model does the run

A helper does steps 3 to 7 and step 10: the reading, the checking, the report and the edits. The session starts it, shows the operator what it returns and passes his approvals back to the same helper.

The session runs `deno task running-model` to select the helper. Apply the [team’s holds](../../publications/model-tier-order-1.32.0.md#models-on-hold) and [Claude choices by tool](../../publications/model-tier-order-1.32.0.md#claude-56-across-team-workflows) to every launch and retry.

| The session is on | The helper runs on |
|---|---|
| Opus on Claude Code or an unreadable Claude Code model | Sonnet under [Claude version selection](../../publications/model-tier-order-1.32.0.md#claude-56-across-team-workflows) |
| Astra on Codex or an unreadable Codex model | Terra under [the author roster](../../publications/model-tier-order-1.32.0.md#author-roster) |
| agy | Follow the agy row in [Starting helpers](../../publications/model-tier-order-1.32.0.md#starting-helpers) |
| Any other active model | A helper on that model |

Set helper effort under [Choosing reasoning effort](../../publications/model-tier-order-1.32.0.md#choosing-reasoning-effort). For a different Codex model, start a fresh helper with the full task, focus, report path and approval requirements. Keep the same helper through approved edits. Check the table with Astra, an unreadable Codex model and Luna, then exercise the [hold check](../../publications/model-tier-order-1.32.0.md#models-on-hold). Check the helper’s actual identity on the report and any signed edit.

Use the background mechanism in [Starting helpers](../../publications/model-tier-order-1.32.0.md#starting-helpers). If it is unavailable, report that and stop.

## The snapshot

`deno task backlog-groom:collect --output /tmp/backlog-groom/<run>/snapshot.json` reads all eight repositories in one pass: every open issue with its body, labels, type, milestone and Priority, each repository's milestones, and each issue's parent, children and dependencies. It skips a relationship request when the issue's own summary says the count is zero.

It reads up to 12 requests at a time by default, and takes `--concurrency` from 1 to 16. It publishes a file only when the whole collection is complete and valid, so a failed read refuses the run and leaves no partial snapshot. The ranking and the checks read this file instead of asking GitHub again, and a snapshot more than one hour old is refused: the helper collects again and reconsiders what it affects.

A snapshot is evidence for one run. It is never a record of what the operator approved, and the apply command reads each issue again before it changes it.

Keep repository and number together on both ends of every relation, including Epic blockers. Preserve the native parent, labels, type, Priority, state and relationship counts through ranking. Reconcile paged child lists with parent links and counts. Resolve outside references before ranking. A single-repository request still reads the connected work and competing Epics in every affected repository. Missing pages or unknown relationships stop the affected proposal.

## What it checks

1. **Model label.** Flag missing or retired labels and sets outside [How the order is used](../../publications/model-tier-order-1.32.0.md#how-the-order-is-used). For coding issues, propose a relabel when the assignment differs from [Triage](../../publications/model-tier-order-1.32.0.md#triage-which-label-an-issue-gets). For an open everyday coding issue, estimate the non-test changed lines from the body under [Sizing](../../publications/design-issue-2.56.0.md#sizing) and include the estimate in the item's reason. Use it for the triage comparison. Check [the Sonnet version and scope](../../publications/model-tier-order-1.32.0.md#sonnet-and-helium-on-rung-4) before treating an issue already claimed by Sonnet as everyday work. If it exceeds the split threshold there, also propose splitting the issue. File the split through `/file-issue` once the operator approves that item.
2. **Dependencies and the `Blocked` label.** A `Blocked` label or blocking prose whose blockers are all closed, proposed for removal together with the body text that says the issue is blocked; a `Blocked` label on an issue that already has native dependencies; a dependency named in the body and not linked natively; and an issue blocked by its own parent or another ancestor. It also finds an open `Blocked` issue that has no calendar reminder, for which it proposes one and asks the operator for the days, and a reminder whose issue is closed or has lost the label, proposed for deletion. It reads the reminders with `deno task issue-reminder list`; the reminder itself is designed in "Waiting on someone outside GitHub" in the design-issue and file-issue design.
3. **A body an agent can work from.** A non-Epic issue whose body fails the Executable Issue rule, item 4 of "Before you file" in the design-issue and file-issue design, and an issue that needs design before it can be worked, for which it proposes the `Needs Design` label.
4. **Native type.** Check [Epic hierarchy](../../publications/design-issue-2.56.0.md#epic-hierarchy) before suggesting a parent or type change. Report an issue with no native type, with a suggested type; a parent tracking issue that is not typed `Epic`; and a child left open under a closed Epic or named in an Epic's body and not linked to it.
5. **Finished, duplicate and stale issues.** An open issue whose pull request has merged or whose acceptance criteria are already met, issues that cover the same ground, and issues untouched for a long time.
6. **Milestone.** As "The milestone rules" says.
7. **Priority.** The level each issue carries, checked as "The Priority check" says.

Every open issue is checked. The report states, for each repository, how many open issues have no milestone, no type and no Priority. The goal of a run is zero in all three, and the report never calls a run clean while any of them is above zero.

## The milestone rules

**Every open issue has a milestone.** "Leave unassigned" is never a proposal and never a result.

**How a milestone is suggested**, first match wins:

1. The issue's parent Epic has a milestone: that one.
2. The issue is machine maintenance, operating system hardening, hardware, a devops runbook, or a runtime or tooling upgrade: `Operations`.
3. The issue is in one of the four single-project repositories: that repository's project milestone.
4. The issue's subject matches one of the repository's milestones by title or description: that one.
5. Nothing fits: the item says so and asks the operator to name an existing milestone or a new one. It stays open until he does. A new milestone goes through `/fix-labels`, which registers it and creates it.

Use the project milestones in the [registered milestone list](../fix-labels/labels.yaml).

**`Access Controls` is for credential work only.** It covers what agents and integrations can reach: credentials, sandboxes, connectors and file access. It is never suggested as a fallback, in any repository.

**A wrong milestone is a finding too.** An issue whose subject plainly belongs to another milestone gets a proposed move, with its reason. So does a non-credential issue carrying `Access Controls`.

**Every live milestone is registered.** Check [the registry](../fix-labels/labels.yaml) with `deno task fix-labels:milestone-diff`.

## The everyday-lane batch

The batch takes proposals from [What it checks](#what-it-checks). For everyday-lane membership see [How the order is used](../../publications/model-tier-order-1.32.0.md#how-the-order-is-used). The operator keeps the issue on that lane unless he says otherwise.

`deno task backlog-groom:filter-labels --findings <file> --snapshot <file>` reads each proposed label change, and moves it into one batch of its own when all of these hold: the issue is at Low or Medium, it carries an everyday-lane label, and the change removes that label. The batch is headed "Low and Medium on the everyday lane: nothing changes unless you approve it". Each item keeps its own number and a one-line reason, so the operator can decline the whole batch in one word or approve the numbers he picks.

- A High or Urgent issue, an issue with no Priority, and an issue on another label stay in the main list.
- Adding `Needs Design` is its own item and stays in the main list. Only the change of model label moves to the batch.
- An item naming an issue the snapshot does not hold, or a findings file that cannot be read, is refused and the file is left unchanged.

The command moves items and applies nothing. It reads the lane's names from `src/shared/model_label_rule.ts`, the module that reads model labels. A declined item appears again on the next run, because the difference is still there.

## The report

`deno task backlog-groom:report --findings <file> --snapshot <file> [--focus <milestone>]` writes `backlog-groom-report.md`, replacing the last run's report, renders it to `backlog-groom-report.html` beside it with `scripts/render_design_doc.ts`, and opens the page in Google Chrome with the opener Gate 1 uses. Tables on the page have sticky headers and are paged, as every rendered design document's are. When Chrome cannot open, the command says so and exits non-zero; the files are still written.

The page reads from the top:

1. The time of the run and the snapshot it read.
2. **The focus**, when the operator named one: the milestone, its open issues in each repository with their proposed moves, and the issues the helper believes belong to it but which sit under another milestone.
3. One table with each repository's open issues, and those with no milestone, no type and no Priority.
4. The findings, numbered through the whole page, grouped by category: repository, issue, what was found, the proposed fix and its reason.
5. One batch of Priority moves per repository. Show the [Epic selection](#choosing-the-urgent-epic), decisive child, ranking facts, ties, excluded candidates and reasons, including live faults that cannot take the requested level. Link related items across batches by their finding numbers. Show each affected issue once with its before and after levels and the reason for the change.
6. The everyday-lane batch.

## The apply command

`deno task backlog-groom:apply --findings <file> --items <list> --reply-file <file> --author "<tool> — <model>" [--dry-run] [--concurrency <n>]`

It applies the items the operator approved as one command, so an approval costs him one answer. `--items` takes numbers and ranges: `1,3,5-9`. The helper turns "all but 4" into that list. `--reply-file` holds his approving reply word for word, which the receipt records. `--author` is passed on to any body it replaces.

**The findings file** lives beside the snapshot, under `/tmp/backlog-groom/<run>/`. Each item has its number, repository, issue, category, what was found, the reason, and the changes it would make. A change states what the helper read and what it wants:

| Change | Reads | Sets |
|---|---|---|
| Milestone | the current milestone | the named milestone |
| Labels | the labels to remove are present and the labels to add are absent | adds and removes them |
| Native type | the current type | `Task`, `Bug`, `Feature` or `Epic` |
| Priority | the current level | `Urgent`, `High`, `Medium` or `Low` |
| Parent | the current parent (or none) | links under the named parent (`replaceParent: true` only when moving from an approved non-null existing parent), or detaches via `removeSubIssue` when the target parent is none |
| Blocked-by link, added | the link is absent | adds it, as `deno task block-issue` does |
| Blocked-by link, removed | the link is present | removes it, as `deno task unblock-issue` does |
| Reminder, added | the issue is open, carries `Blocked` and has no reminder | creates it on the approved days, as `deno task issue-reminder create` does |
| Reminder, removed | the reminder is present | deletes it, as `deno task issue-reminder delete` does |
| Body | the SHA-256 of the current body | the text of the named file |

Closing an issue is not a change this command makes. A proposed close stays its own item, and the helper runs the close when the operator approves that item.

**What it does.** Validate the file and selection first. For each linked group, project exactly the selected changes through [Priority Levels](../../publications/design-issue-2.56.0.md#priority-levels) and show any missing item numbers that make the selection invalid. Refuse an invalid selection before writing. Never infer approval of an omitted change. Reread the whole group, including competing Epics and unchanged relatives, before starting it. Recompute if a ranking input changed and return a changed proposal for approval. Use the shared write order for each connected group and verify each step. Only independent groups may run concurrently, with up to four issues in flight. Record partial results in the receipt. Sort each item as follows.

| What it finds | Result | What it does |
|---|---|---|
| Every value matches what the item read | applied | makes the changes, reads each one back and compares |
| Every change is already in place | already done | changes nothing |
| Any other value | changed | changes nothing on that issue, and returns the item for the operator's approval again |
| A read or a write fails, or a reply cannot be parsed | failed | starts no further item, finishes those under way, and exits non-zero |
| A read-back still differs from what was set after bounded read-back verification | failed | as above |

Stopping loses nothing, because a rerun of the same command finds finished items already done and carries on from there.

**What it refuses before any change, exit non-zero:**

| Input | Why |
|---|---|
| `--items abc` | not a number or a range |
| `--items 9-5` | a range that runs backwards |
| `--items 1,1` | a number given twice |
| `--items 0` | no such item |
| `--items 999`, when the file has no item 999 | no such item |
| `--items` missing or empty | nothing was approved |
| `--reply-file` missing or empty | no approval to record |
| a findings file that is missing, unreadable, or not valid JSON | it cannot tell what was proposed |
| a findings file outside `/tmp/backlog-groom` | the run's files live there |
| an item with no changes, or a change of a kind the table above does not list | it cannot tell what to do |
| a body change with no `--author` | every replaced body is signed |

**The receipt.** `receipt.json` goes beside the findings file and holds the time, the operator's reply word for word, and for every selected item its result, the values before and after, and the command that reverses any blocked-by change. Items never started are listed as not started. The receipt is written even when the run stops early. `--dry-run` writes a receipt saying what it would do and changes nothing on GitHub.

**Edits on existing issues.** `deno task edit-issue` gains `--type <Task|Bug|Feature|Epic>`, `--parent <n or owner/repo#n>`, `--replace-parent`, and `--remove-parent` beside `--priority`, for the operator and any other run to use. Each uses the shared mutations in `src/create-issue/lib.ts` (`issueTypeMutation`, `addSubIssueMutation` taking an optional `replaceParent` boolean with default `false` so `create-issue` is unchanged, and `removeSubIssueMutation`) and reads the value back. When `--parent` is passed, `edit-issue` reads the target issue's current `parent_issue_url` on the same REST fetch that resolves its node ID (failing closed without mutating if that read fails): an unparented issue is linked with `replaceParent: false`; an issue already linked to the requested parent exits `0` as a no-op; and an issue already linked to a different parent is refused before calling `addSubIssue` (naming the existing parent and directing the caller to pass `--replace-parent`) unless `--replace-parent` is given, in which case `addSubIssue` runs with `replaceParent: true`, confirms the new parent via read-back, and reports both the old and new parents. When `--remove-parent` is passed, `edit-issue` reads the target issue's node ID and current `parent_issue_url` on the same REST fetch (failing closed if unreadable): an unparented issue exits `0` as a no-op; a parented issue resolves that current parent's node ID from `parent_issue_url`, calls `removeSubIssue`, reads back `parent_issue_url` to confirm `null` (exiting `1` if still set or unreadable), and prints the detached parent. Passing `--replace-parent` without `--parent`, combining `--remove-parent` with `--parent` or `--replace-parent`, or repeating `--replace-parent` or `--remove-parent` is refused before any GitHub call. The apply command reuses the same code: passing `replaceParent: true` only when the approved finding's recorded current parent is non-null and the target is a new parent, `false` when linking an unparented issue, and calling `removeSubIssue` when an approved finding detaches a non-null current parent to none. An issue's GitHub ID is accepted in either of GitHub's two formats, by one check all of these share.

Literal cases for `--parent`, `--replace-parent`, and `--remove-parent`:

| Command / live state | Result |
|---|---|
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --parent 20` (live `parent_issue_url`: `null`) | calls `addSubIssue` without `replaceParent: true`, reads back `20`, exits `0` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --parent 20` (live `parent_issue_url`: `.../issues/20`) | no-op without calling `addSubIssue`, prints already linked, exits `0` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --parent 20` (live `parent_issue_url`: `.../issues/30`) | refused before calling `addSubIssue`, names existing parent 30 and `--replace-parent`, exits `1` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --parent 20 --replace-parent` (live `parent_issue_url`: `.../issues/30`) | calls `addSubIssue` with `replaceParent: true`, reads back `20`, prints old and new parent, exits `0` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --replace-parent` (no `--parent`) | refused before any GitHub call, exits `1` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --parent 20 --replace-parent --replace-parent` | refused before any GitHub call (given twice), exits `1` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --parent 20` (target REST fetch fails or returns malformed payload) | refused (fails closed) without calling `addSubIssue`, exits `1` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --remove-parent` (live `parent_issue_url`: `null`) | no-op without calling `removeSubIssue`, prints issue has no parent, exits `0` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --remove-parent` (live `parent_issue_url`: `.../issues/30`) | resolves parent 30 node ID, calls `removeSubIssue`, reads back `parent_issue_url: null`, prints detached parent, exits `0` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --remove-parent` (read-back still returns non-null parent) | exits `1` naming the issue and remaining parent |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --remove-parent --parent 20` (or with `--replace-parent`) | refused before any GitHub call (mutually exclusive flags), exits `1` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --remove-parent --remove-parent` | refused before any GitHub call (given twice), exits `1` |
| `deno task edit-issue --repo WebJamApps/web-jam-tools --issue 10 --remove-parent` (target REST fetch fails or returns malformed payload) | refused (fails closed) without calling `removeSubIssue`, exits `1` |
| `backlog-groom:apply` parent change with `reads.parent: null`, target parent 20, live parent `null` | links with `replaceParent: false`, verifies read-back |
| `backlog-groom:apply` parent change with `reads.parent` set to existing parent 30, target parent 20, live parent `.../issues/30` | moves with `replaceParent: true`, verifies read-back |
| `backlog-groom:apply` parent change with `reads.parent` set to existing parent 30, target parent `null`, live parent `.../issues/30` | detaches via `removeSubIssue`, verifies read-back `parent_issue_url: null` |

### Bounded read-back verification

GitHub's REST read side can lag briefly behind a completed GraphQL mutation (`updateIssue`, `updateIssueFieldValue`, `addSubIssue`, `removeSubIssue`), returning HTTP 200 with the previous value on an immediate read. One shared helper in `src/shared/github_readback.ts` (`verifyReadBack`) handles post-write verification for both `scripts/edit-issue.ts` (Type, Priority, Parent link/replace, and Parent removal) and `src/backlog-groom/apply.ts` (every GitHub read-back it performs):

- **Bounded retry schedule:** Up to **3 read attempts** spaced **2 seconds apart** (`maxAttempts: 3`, `delayMs: 2000`, using an injectable `sleep` so unit tests run with zero real wait):
  1. **Attempt 1 runs immediately** after the write completes (0 seconds added when GitHub is already caught up).
  2. **Match:** As soon as a read succeeds (`code === 0`, valid JSON and expected field shape) and matches the target value, `verifyReadBack` returns verified immediately.
  3. **Stale mismatch:** When a read succeeds with a valid payload whose value disagrees with the target, wait `2000ms` and re-read, up to 3 total reads (`0s`, `+2s`, `+4s`).
  4. **Unreadable or malformed response (fail closed immediately):** When a read fails to execute (after `runWithRetry`'s existing transient-network retries) or returns malformed/unparseable data, fail closed immediately as `unverified: could not read back ...` with **no** mismatch-lag sleep or retry. An unreadable response is never treated as consistency lag.
  5. **Exhausted mismatch:** When all 3 reads return valid payloads that still disagree with the target value, fail with the mismatch error naming the expected value, the last observed value, and `after 3 read-back attempts`. In `backlog-groom:apply`, that marks the item `failed`, starts no further item, writes the receipt, and exits non-zero.

Literal cases for bounded read-back verification (`edit-issue` and `backlog-groom:apply`):

| # | Command / scenario | Read-back sequence | Expected outcome |
|---|---|---|---|
| 1 | `edit-issue --type Feature` (or `--priority High`, `--parent 20`, `--parent 20 --replace-parent`, `--remove-parent`) | Read 1 matches immediately | Zero mismatch sleeps; prints `read-back verified`; exits `0` |
| 2 | `edit-issue --type Feature` | Read 1 returns `Epic`; Read 2 returns `Feature` | Sleeps once (`2000ms`); prints `set ... Type to Feature; read-back verified`; exits `0` |
| 3 | `edit-issue --priority Urgent` | Read 1 returns `Medium`; Read 2 returns `Medium`; Read 3 returns `Urgent` | Sleeps twice (`2000ms`, `2000ms`); prints `set ... Priority to Urgent; read-back verified`; exits `0` |
| 4 | `edit-issue --parent 20` (or `--parent 20 --replace-parent`) | Read 1 returns `null` (or old parent `30`); Read 2 returns `.../issues/20` | Sleeps once (`2000ms`); prints `read-back verified`; exits `0` |
| 5 | `edit-issue --remove-parent` | Read 1 returns `.../issues/30`; Read 2 returns `null` | Sleeps once (`2000ms`); prints `removed ... Parent ...; read-back verified`; exits `0` |
| 6 | `edit-issue --type Feature` (or `--priority`, `--parent`, `--remove-parent`) | Reads 1, 2, and 3 all return `Epic` (or wrong Priority / wrong or remaining Parent) | Sleeps twice (`2000ms`, `2000ms`); exits `1` naming expected value, final observed value, and `after 3 read-back attempts` |
| 7 | `edit-issue --type Feature` (or `--priority`, `--parent`, `--remove-parent`) | Read 1 returns non-zero (non-transient) or malformed JSON; or Read 1 returns `Epic` and Read 2 returns malformed JSON | Fails closed immediately on the unreadable read with zero further retries; prints `unverified: could not read back ...`; exits `1` |
| 8 | `backlog-groom:apply` batch of 2 approved items (e.g. Type change on item 1, Priority change on item 2) | Item 1 read-back is stale on Read 1 (`Epic`) and matches on Read 2 (`Feature`); item 2 matches on Read 1 | Item 1 records `applied`, batch continues to item 2 (`applied`), writes `receipt.json`, exits `0` |
| 9 | `backlog-groom:apply` batch of 2 approved items | Item 1 read-back mismatches on all 3 reads | Item 1 records `failed` (naming `after 3 read-back attempts`), item 2 is `not started`, writes `receipt.json`, exits non-zero |

## The Priority check

Use [Priority Levels](../../publications/design-issue-2.56.0.md#priority-levels) for eligibility, limits and dependency minimums. This workflow decides what to propose for the open backlog. The shares are targets within those constraints.

**The shares.** Each repository with 20 or more open issues has a target share for each level, counted over its open issues that are not Epics and rounded to the nearest whole issue:

| Level | Share |
|---|---|
| Urgent | 10 percent |
| High | 25 percent |
| Medium | 40 percent |
| Low | 25 percent |

**The ranking.** The skill ranks the repository's open issues by these facts, in this order:

1. the first test of the Urgent level in "Priority Levels" fits it;
2. the issue is in the milestone the operator named as the focus of that run;
3. it is a defect, as the High level's test in "Priority Levels" defines;
4. everything else, most recently updated first, so the oldest untouched work sinks to Low.

The second and fourth facts are GitHub fields: the milestone and the updated time. No field or label records the first or the third, so the model doing the run judges those two from each issue's title and body, while it reads the issue for its other checks, by the same tests `/file-issue` uses for Urgent and High. It hands the ranking a yes or a no for each of the two, and beside every move it proposes it gives its reason in one line, so the operator sees the judgment he is approving. The ranking makes no judgment of its own: given the same answers it returns the same order.

Keep dependency edges for the shared check. Remove the waiting count from the sort, the judgments and the report. The number of issues behind a blocker or within an Epic gives it no advantage.

**The moves.** Correct violations of the shared check even when a level is within its target share. A required correction can span several levels. For discretionary changes, the ranking and shares give each issue a target. The skill proposes three
kinds of move: a level for an issue that has none; a move up for an issue whose place in the
ranking puts it above the level it carries; and, where a level holds more than 3 issues above its
share, a move down one level for that level's lowest-ranked issues. Every move is a proposal the operator
approves or declines, offered as one batch for each repository.

**The chain.** Run [Priority Levels](../../publications/design-issue-2.56.0.md#priority-levels) over proposed levels in the snapshot. Use the result for every issue, including issues outside the shares. Name the issue responsible for a required move, with repository, number, title and level. Skip a discretionary demotion that would break a minimum and try the next eligible issue. A stronger ranking can still lift an issue within its limits. If the proposed minimum cannot fit, show the linked adjustments needed for a valid proposal. Use the same shared check for application.

### Choosing the Urgent Epic

1. Rank ordinary issues before inheriting any Epic level. Calculate provisional targets from the tests, shares and focus. When assigning places in the Urgent share, pass over work the shared check excludes. A blocked issue at the top of the sort cannot crowd out eligible work below it. Apply the shared eligibility check to possible final states, allowing a direct parent to move in the same proposal. Using only today’s parent levels would hide the very children that could justify a change.
2. A candidate needs an open child whose provisional target is Urgent and whose work can start. For this ranking, skip children still awaiting design or blocked under [Priority Levels](../../publications/design-issue-2.56.0.md#priority-levels). Apply [Epic hierarchy](../../publications/design-issue-2.56.0.md#epic-hierarchy) before ranking, on refresh and before applying a change. Rank only verified direct children. A task that the operator must do can qualify. Worker capacity and assignment belong to dispatch. Use the best qualifying child, regardless of the number of siblings.
3. Compare children by the four ranking facts in “The Priority check”. Compare the three yes/no answers in order, then the newest update. For equal ranks prefer a currently eligible Urgent Epic, then ascending child repository name and issue number for a stable result. Use the same final key for tied children. An Epic with no qualifying child has no claim to retain the position. Leave it vacant when none qualifies.
4. Consider paths in that order across repositories. Check the direct child and its Epic together. Charge a qualifying Epic once in its owning repository under the shared limit. A selected Epic can support more children. A lower-ranked path cannot displace an earlier winner. Apply the exemption from [Priority Levels](../../publications/design-issue-2.56.0.md#priority-levels) before comparing competitors. Evaluate exempt Epics independently, including their own design priority. Standalone issues do not compete in this selection.
5. Reconcile other Epic targets from the highest permitted child level, using the filing tests when no child has a level. For unsuccessful candidates retain the highest legal lower target. Apply necessary reductions to direct children, including across repositories. Recalculate dependency minimums and parent levels together until stable. Promote a parent when feasible to support a required minimum, otherwise reduce the waiting target to the highest feasible level and explain it. Process cycles together. Never fill unused shares by overriding the selection. Validate the whole result before reporting it. If a result cannot be proved consistent, report the conflict and withhold that group.

The report groups a switch with its consequences. The operator approves the actual changes before the current Epic loses its position. A later run ranks again from its new snapshot.

### Ranking and chain case list

The literal cases `test/backlog_groom_rank.test.ts` (and `test/backlog_groom_snapshot.test.ts`) assert against `src/backlog-groom/rank.ts`, `src/backlog-groom/snapshot.ts`, `src/backlog-groom/github.ts`, and `src/backlog-groom/cli.ts`:

| # | Scenario | Input facts | Expected outcome |
|---|---|---|---|
| 1 | Low blocks only Low (single or multiple) | Low issue (not live broken, not in focus, not defect, older update) blocks 1 or 5 open Low issues in a 20+ issue repo | No waiting-count rank boost; no chain move up proposed |
| 2 | Low directly blocks High | Low issue blocks an open High issue in the same repo | Proposes `Low -> High` naming the blocked High issue; never raises to `Urgent` on waiting count |
| 3 | Transitive chain through a blocked issue | Low A blocks Medium B, which blocks stale Urgent C, with no other ranking signals | Use the [shared chain cases](../../publications/design-issue-2.56.0.md#a-level-passed-down-the-chain). Group the correction to C with the required raises for A and B and name C. |
| 4 | Cross-repository chain in snapshot | Open Low issue in `web-jam-tools` blocks open High issue in `web-jam-back` | Snapshot chain gives the `web-jam-tools` issue floor `High` and proposes `Low -> High` naming the `web-jam-back` issue |
| 5 | Closed issue breaks propagation | Open Low issue A blocks closed Urgent issue B; or open Low issue A blocks closed Medium issue B which blocks open Urgent issue C | Closed issues do not propagate; chain floor is unset and no chain move up is proposed for A |
| 6 | Dependency cycle | Open Medium issue A blocks open High issue B, and B blocks A | Graph walk terminates without looping; A gets floor `High` (`Medium -> High`) and B stays `High` |
| 7 | Overfull level demotion withheld by chain | High holds 4+ above share; lowest-ranked High issue holds up an open High issue | That issue's demotion is withheld and the next eligible lowest-ranked High issue is proposed down instead |
| 8 | Overfull level demotion allowed at chain floor | High holds 4+ above share; lowest-ranked High issue holds up only an open Medium issue | Eligible to move down one level (`High -> Medium`), since `Medium` is not below the held-up issue |
| 9 | Unset Priority blocking High while ranked Low | Issue with `priority: null` ranked in Low band blocks an open High issue | Proposes `unset -> High` naming the blocked High issue |
| 10 | Small repository below 20-issue floor | Repo with fewer than 20 open non-Epics; Low issue (`levelFromTests: Low`) blocks open High issue | Chain floor still applies and proposes `Low -> High` |
| 11 | Focus / live-broken outranks lower chain floor | Medium issue in focus milestone (ranked Urgent) also blocks an open High issue | Proposes `Medium -> Urgent` (rank target wins; chain is a floor, not a ceiling) |
| 12 | Ranking order without waiting count | 20-issue repo with live-broken, focus, costly-defect, and plain issues (some blocking Low issues) | Order is strictly live-broken, then focus, then costly-defect, then newest `updatedAt`; retain the actual links for eligibility |
| 13 | Stronger challenger | Current Epic has a focus child. Another has a live fault. Both children qualify. | Propose the latter and show both branches in the report. |
| 14 | Stable tie | Two qualifying children have identical facts and time. Reverse input order. | Current eligible Epic wins both times. With neither current, the stable key decides. |
| 15 | No qualifying child | Current Epic has only blocked or design-pending children | Pick the other qualifying branch, or propose no winner if there is none. |
| 16 | Linked repositories | A direct child belongs to a different repository from its Epic. | Count the Epic once in its own repository. A second direct child adds no position. |
| 17 | Ineligible relationship | The highest ranked candidate fails [Epic hierarchy](../../publications/design-issue-2.56.0.md#epic-hierarchy). There is an independent eligible runner-up. | Show why the first path failed and propose the runner-up. |
| 18 | Incomplete approval or stale read | Omit a necessary demotion from a switch, then try the full switch after the winning child changes. | No writes for the incomplete selection. Return the changed group for approval. |
| 19 | No competition | Independently eligible exempt Epic, ordinary standalone fault and qualifying branch | Report all three independently. No forced move to meet a share. |
| 20 | Group fails mid-switch | Read-back fails after the outgoing branch changes | Record confirmed writes and the failure, stop, and revalidate the remainder on retry. |
| 21 | Blocked item ranked first | One place remains in the Urgent share. The highest-ranked task is blocked and the next one can start. | Evaluate the second task for the available place and show the restriction on the first. |

**The focus.** The operator names the focus at the start of the run, as `/backlog-groom focus example-milestone`. The word after `focus` is a milestone name, and it applies in every repository that has a milestone by that name. Issues in it rank second, so they fill Urgent and High before other work, and other work is proposed for a move down to make room. The focus lasts for that run: a later run with another focus, or with none, ranks those issues like any other. Filing does not know the focus; a new issue takes its level from the tests, and the next run lifts it when it is in the focus.

**What the focus never displaces.** The first ranking fact outranks focus and shares. Only a binding constraint in [Priority Levels](../../publications/design-issue-2.56.0.md#priority-levels) or [Epic selection](#choosing-the-urgent-epic) can require lowering such work. Flag it prominently with the limiting issue and the work that can proceed.

No level is treated as one the operator set himself. GitHub records his account as the one that set every
level, because every tool writes through it, so he steers by the focus and by approving or
declining each proposed move.

A repository with fewer than 20 open issues has no shares. Start with the filing tests and apply the same selection and relationship checks. A level set at filing can be out of step with the ranking until the next run.

**Epics.** See [Choosing the Urgent Epic](#choosing-the-urgent-epic) for inheritance and selection.

## What it refuses to do

| It refuses to | Because |
|---|---|
| edit anything on GitHub that the operator has not approved | every fix is a proposal until he says yes |
| substitute the foreground session or change the helper assignment | [Which model does the run](#which-model-does-the-run) keeps the operator’s session free and defines the exceptions by tool |
| maintain a separate label list or Priority scale | see [What it checks](#what-it-checks) and [The Priority check](#the-priority-check) |
| demote a live fault for the focus or shares | [The Priority check](#the-priority-check) distinguishes mandatory corrections from discretionary moves |
| edit an issue with a raw `gh` command, or apply findings with a hand-written loop or a raw GraphQL call | the guarded commands are the one way an issue is edited |
| read through `gh api` in the helper | Codex can still ask about some of these calls, as [Codex command rules](../../codex/rules/web-jam-tools.rules) sets out; `gh issue view`, `gh pr view` and the `deno task` commands do not prompt |
| propose "leave unassigned" for a milestone, or suggest `Access Controls` as a fallback | the operator ruled that every issue has a milestone, and that one is for credential work |
| apply an item whose issue changed after the report | what he approved is no longer what is there |
| start another item after a failure | a failure can mean the rest would fail too, and a rerun carries on safely |
| keep a focus from one run for the next | he names the focus each time, so it is always what he wants now |
| propose a move that fails the shared check | see [Priority Levels](../../publications/design-issue-2.56.0.md#priority-levels) |
| rank or raise an issue by how many open issues wait on it | see [The Priority check](#the-priority-check) |
| replace an existing parent on standalone `edit-issue --parent` without `--replace-parent` | moving a sub-issue detaches it from its current Epic and alters that Epic's child list; `--replace-parent` makes reparenting explicit |
| combine `--remove-parent` with `--parent` or `--replace-parent`, or repeat `--remove-parent` | setting and detaching a parent in one invocation is contradictory; every flag conflict is refused before any GitHub call |
| treat an unreadable or malformed read-back as consistency lag, or report verified success when all 3 read-backs still disagree | a read or parse error fails closed immediately, and a mismatch persisting across 3 reads spaced 2 seconds apart is a real failure |

<a id="both-surfaces-claude-code-agy-and-codex"></a>

## Both surfaces — Claude Code, agy and Codex

One `skills/backlog-groom/SKILL.md` serves all three tools, and every step it runs is a `deno task` entry or a read-only `gh` command.

| Mechanism | Claude Code | agy | Codex |
|---|---|---|---|
| Typing the skill | `/backlog-groom`, with `focus <milestone>` when wanted | The same | `$backlog-groom`, with `focus <milestone>` when wanted |
| Where the skill is linked | `~/.claude/skills` | `~/.gemini/config/plugins/webjam-tasks/skills` | `~/.codex/skills` |
| Finding the session's model | [Which model does the run](#which-model-does-the-run) | [Signing from agy’s model record](../../publications/model-tier-order-1.32.0.md#signing-from-agys-model-record) | [Codex command rules](../../codex/rules/web-jam-tools.rules) |
| Starting the helper | [Which model does the run](#which-model-does-the-run) | Same table | Same table |
| Reading the issues | `deno task backlog-groom:collect`, then `gh issue view` and `gh pr view` | The same | The same |
| [The Priority check](#the-priority-check) and [Choosing the Urgent Epic](#choosing-the-urgent-epic) | `deno task backlog-groom:rank` over the snapshot and judgments | The same | The same, with the focus typed as `$backlog-groom focus <milestone>` |
| The filter, the report and Chrome | `deno task backlog-groom:filter-labels` and `deno task backlog-groom:report` | The same | The same |
| Making approved edits | `deno task backlog-groom:apply` (and standalone `deno task edit-issue`), sharing `src/shared/github_readback.ts` for bounded read-back verification | The same | The same |
| What prompts the operator | Nothing in the run: `Bash(deno task *)` is on the allow list | Nothing in the run: a typed skill's commands, and those of the helper it starts, run through agy's skill-run hook | Nothing in the run: the helper uses no `gh api` call, and the rules file leaves `deno task` alone |
| The report | A file in the local report directory and a page in Chrome | The same files | The same files |
| The chain and the reminder checks | `deno task backlog-groom:rank` with one more fact from the snapshot, and `deno task issue-reminder list` | The same | The same |

## Load-bearing premises

Each proof was run on this laptop or against `dev` on the date shown.

| Premise | Proof | Proved |
|---|---|---|
| A script in a Codex shell can read the model its session is on | Read `codexRunningModel` in `src/shared/codex_running_model.ts`: it finds the one session file ending in the thread id and returns the model of its newest turn, matched to one roster entry | 2026-10-10 |
| Claude Code starts a helper on Sonnet | Read the Agent tool's definition in this Claude Code session: its `model` setting takes `sonnet`, `opus`, `haiku` and `fable` | 2026-10-10 |
| Codex starts a helper on a model named in the request | Read the fix-pr design's record of a live `codex exec` run of 2026-10-10: a session on `gpt-6.1-sol` started a helper on `gpt-6-luna` when asked, and the helper's own session file carries that model | 2026-10-10 |
| The label for each kind of work has one home, and that home gives this skill the label check | Read "Triage: which label an issue gets" in the tier-order design: the table is written once, and "`backlog-groom` checks each open coding issue's label against the table and proposes a relabel where they differ" | 2026-10-10 |
| What each Priority level means is written in the design-issue and file-issue design | Read "Priority Levels" in that document: the four levels and the test for each are there, and it points here for the shares, the ranking and the focus | 2026-10-11 |
| GitHub's native dependency links show which open issues wait on another | Ran `gh api repos/WebJamApps/web-jam-tools/issues/<n>/dependencies/blocked_by` on fourteen issues: five returned the open issues that block them and nine returned none | 2026-10-11 |
| The GitHub actor alone does not identify the model that set a level. | Rechecked the October 11 timeline observation. An issue filed by a helper attributed its field event to the account holder. | 2026-12-31 |
| `deno task running-model` cannot name the model on Claude Code when the session's newest assistant-role record holds no model, and the design's fallback still routes the run | Ran it twice in this session: "The newest Claude Code assistant entry has no recorded model". Read `claudeRecordedAuthor` in `scripts/running-model.ts`: it takes the last entry whose role is assistant, and the transcript's last such entry has type `api-request-blob` and no model, while 80 entries of type `assistant` all record `claude-opus-5-5`. The fallback starts a Sonnet helper, which is the helper Opus takes; a Haiku session would get Sonnet where it should get Haiku, which is why the fix is sequenced first | 2026-10-31 |
| The session starts a helper through each tool's mechanism | Read `skills/backlog-groom/SKILL.md` on `dev` at `9401ca0`, "Which Model Does the Run": it names the Agent tool, `collaboration.spawn_agent` and `invoke_subagent` | 2026-10-31 |
| The collector meets the issue's 35-second target only at a higher default | Ran `deno task backlog-groom:collect` twice: 37.5 seconds at the default of 6, 19.9 seconds with `--concurrency 12`, both 8 repositories, 388 issues and 641 requests, with a complete snapshot each time | 2026-10-31 |
| The ranking needs evidence beyond labels and issue fields. | Rechecked the October 31 schema and snapshot evidence. Priority was the only issue field and the same issue type occurred at several levels. Neither cost nor a live fault had a dedicated field. | 2026-12-31 |
| The helper already reads every issue's body, so judging the two facts adds no reading | Counted snapshot issues with a body: 375 of 388. Read "Executable Issue Spec Checks" in `skills/backlog-groom/SKILL.md`: each non-Epic issue's body is checked | 2026-10-31 |
| Three repositories met the share threshold in the original sample. | Rechecked October 31 non-Epic counts of 255, 27, 31, 9, 2, 2, 2 and 1 against the threshold. | 2026-12-31 |
| The ranking skips an Epic with no leveled child today, and 13 Epics have no children | Read `src/backlog-groom/rank.ts` lines 205 to 207: `if (!childLevels.length) continue`. Counted in the snapshot: 13 of the 59 open Epics have no children, and all 59 carry a level today (3 Urgent, 24 High, 27 Medium, 5 Low) | 2026-10-31 |
| Every milestone in the registration table is live in exactly those repositories, and nothing else drifts | Ran `deno task fix-labels:milestone-diff`: it reports only the entries the table lists. Listed each repository's milestones with `gh api repos/WebJamApps/<repo>/milestones?state=all` | 2026-10-31 |
| Coverage stands at 0 issues with no milestone, 1 with no type and 0 with no Priority | Counted in the snapshot across 388 open issues | 2026-10-31 |
| The original single-project sample had no issue in the access milestone. | Rechecked the October 31 milestone inventory of 20 issues in four single-project repositories. | 2026-12-31 |
| No canonical label named `parked` exists, the label is still live in seven repositories, and no open issue carries it | Read `skills/fix-labels/labels.yaml`: no `parked`. `gh api repos/WebJamApps/<repo>/labels/parked`: found in seven repositories, 404 in web-jam-tools. Searched the snapshot's labels: no issue | 2026-10-31 |
| `edit-issue` cannot set a type or a parent today, and the code that can already exists | Read `scripts/edit-issue.ts`: its option parser takes neither flag. Read `src/create-issue/lib.ts`: `updateIssue` with `issueTypeId` at line 830 and `addSubIssue` at line 921 | 2026-10-31 |
| Setting a parent through `edit-issue` is not stopped by the approval-token guard, the same as the two blocked-by commands | Read `hooks/lib/check_issue_approval_token.ts`: it gates `sub_issue_write` and the commands that create an issue, and names no `edit-issue` | 2026-10-31 |
| GitHub accepts the older ID format, and the check that refuses it is one line | Ran a GraphQL `node` query on `MDU6SXNzdWUxNjEzNDY2MTU3`: it returned issue 506 with a deprecation warning. Read `scripts/edit-issue.ts` line 126: `/^I_[A-Za-z0-9_-]+$/`. Counted snapshot node IDs: 373 `I_kw` and 15 `MDU6` | 2026-10-31 |
| The two blocked-by commands are designed, and `unblock-issue` still takes ancestor links only | Read "Blocked-by links on existing issues" in the design-issue and file-issue design and "Two kinds of guard" in the hooks design. Read `scripts/unblock-issue.ts`: it refuses a blocker that is not an ancestor. `deno.json` holds no `block-issue` | 2026-10-31 |
| The everyday lane's labels need a shared reader, and `Terra` is not yet a label | Read `src/shared/model_label_rule.ts`: it exports no lane. Searched `skills/fix-labels/labels.yaml` and `skills/fix-labels/model-labels.json` for `Terra`: no match. Counted in the snapshot: 48 open non-Epic issues on `Flash` at Low or Medium (6 Low, 42 Medium) and 8 at High or Urgent | 2026-10-31 |
| The renderer gives the report sticky headers and paging, and an opener exists to reuse | Read `scripts/render_design_doc.ts`: `thead th { position: sticky }`, `computeTablePagination` and the export `renderDesignDoc`. Read `src/design-issue/gate1.ts`: `defaultOpenBrowserImpl` launches `google-chrome` | 2026-10-31 |
| A run prompts nobody on Claude Code | Read `~/.claude/settings.json`: `Bash(deno task *)` and `Agent` are on the allow list, and `defaultMode` is `acceptEdits` | 2026-10-31 |
| A run prompts nobody on Codex when it avoids `gh api` | Read `~/.codex/rules/web-jam-tools.rules`: `gh api` prompts, and `deno task` prompts only for `push --force-with-lease` | 2026-10-31 |
| The recorded agy trial covered the skill and its helper. | Rechecked the October 8 trial against the recorded registration of `hooks/agy-skill-run-hook.sh` and `scripts/agy-skill-run.sh`. | 2026-12-31 |
| A relabel the size line proposes on a Low or Medium everyday issue goes into the Flash batch with no new code | Read `src/backlog-groom/filter_label_rules.ts` on `dev` at `35cb321`, lines 30 to 41: an item joins the batch when the issue is at Low or Medium, every label it changes is a model label, and one change removes an everyday-lane label from `EVERYDAY_MODEL_LABELS`; the reason for the change is not read | 2026-11-06 |
| Many open everyday issues look larger than 150 non-test lines | Read the bodies of the 71 open coding issues labeled `Flash` across the eight repositories with `gh issue list --label Flash --json body`, counting acceptance-criteria lines and files named: 23 with three criteria or fewer and two files or fewer, 29 with six criteria or more or five files or more, and 19 between | 2026-11-06 |
| A snapshot holds what the chain needs: each open issue's level, and the open issues that block it and that it holds up, across all eight repositories | Ran `deno task backlog-groom:collect` (8 repositories, 433 issues) and read one entry: `blockers` and `blocking` each list issues with their repository and state, and `issue_field_values` holds the level. Worked out the highest level held up by each issue from that file alone: 4 issues that can be worked sit below a High issue they hold up, 2 in web-jam-tools and 2 in web-jam-back | 2026-11-11 |
| The ranking reads how many issues wait and never their levels | Read `src/backlog-groom/rank.ts`: `IssueFacts`, lines 6 to 18, carries `openWaiting` as a number and `blockedByOpen` as yes or no; the sort at lines 145 to 152 compares `waiting` | 2026-11-11 |
| Six issues carried the external hold label in the sample. | Rechecked the November 11 snapshot counts of five in one repository and one in another. | 2026-12-31 |
| GitHub's `AddSubIssueInput` supports `replaceParent: Boolean`, REST returns `.parent_issue_url`, and PR 1989 omits `replaceParent` while issue 1149 currently sits under issue 1111 | Introspected `AddSubIssueInput` via `gh api graphql` (`replaceParent: Boolean` — "Option to replace parent issue if one already exists"); read REST `parent_issue_url` on `repos/WebJamApps/web-jam-tools/issues/1149` (`"https://api.github.com/repos/WebJamApps/web-jam-tools/issues/1111"`) and `1495` (`null`); read `addSubIssueMutation` and `setParent` in PR 1989 (passes only `issueId` and `subIssueId`) | 2026-11-27 |
| GitHub's `RemoveSubIssueInput` supports detaching a child via `issueId` and `subIssueId`, and open WebJamSocketCluster issue 293 still sits under closed parent issue 291 | Introspected `RemoveSubIssueInput` via `gh api graphql` (`issueId: ID!`, `subIssueId: ID!`); queried WebJamSocketCluster issue 293 via GraphQL (state `OPEN`, parent 291 `"node 26 lts upgrades and other package upgrades"` state `CLOSED`) | 2026-11-27 |
| The initial `--type` and `--parent` slice merged into `dev` in PR 1989 and its branch `agy/1644-scripts-edit-issue-set-the-native-type-a` is already an ancestor of `origin/dev`, causing `scripts/handle-agy-tasks.sh` to resume the merged branch if issue 1644 is re-run | Verified PR 1989 merged at `4c7c7be9` (`2026-11-27T19:56:23Z`), confirmed `git merge-base --is-ancestor agy/1644-scripts-edit-issue-set-the-native-type-a origin/dev`, and read `scripts/handle-agy-tasks.sh` lines 635 to 641 (scans local `agy/<num>-*` refs without checking merge status) | 2026-11-27 |
| All four native-field edits in `scripts/edit-issue.ts` perform a single immediate REST read-back after GraphQL mutations, `runWithRetry` does not retry HTTP 200 stale values, GraphQL Priority reads fail under the pinned token, and `Deps` already accepts an injectable `sleep` | Read `scripts/edit-issue.ts` lines 224–523 (`setPriority`, `setType`, `setParent`, `removeParent`), `scripts/gh-write/gh_runner.ts` lines 52–73, `test/edit_issue.test.ts` lines 64 and 111, `skills/file-issue/SKILL.md` item 10 (`INSUFFICIENT_SCOPES ... read:project` on GraphQL Priority read), and live `gh api repos/WebJamApps/web-jam-back/issues/717/timeline` (`issue_type_changed` from `Epic` to `Feature` at `2026-12-02T13:38:14Z`) on `dev` at `9ba20ea1` | 2026-12-02 |
| Waiting counts alone could produce unwarranted priority increases. | Rechecked the December 10 report. The two groups contained 23 and three increases driven by waiting counts ahead of cost and update time. | 2026-12-31 |
| Every reader of `openWaiting`, `blockedByOpen`, and `RankedIssue.waiting` in `web-jam-tools` is confined to the ranking and snapshot modules and their tests, and `src/backlog-groom/snapshot.ts` already collects `blockers` and `blocking` for every open issue (including Epics) across all eight repositories | Grepped `src/`, `scripts/`, `hooks/`, `test/`, `skills/`, and `docs/` for `openWaiting`, `blockedByOpen`, and `.waiting`: only `src/backlog-groom/rank.ts`, `src/backlog-groom/github.ts`, `test/backlog_groom_rank.test.ts`, and `test/backlog_groom_snapshot.test.ts` reference them; read `src/backlog-groom/snapshot.ts` lines 80–109 confirming `blockers` and `blocking` are collected for all open issues in all eight active repositories | 2026-12-10 |
| The open chain-ranking child issue has no pull request open or merged, so removing waiting-count ranking and building the chain rule land cleanly together in one change | Ran `gh pr list --state all` searching for the open chain-ranking child issue ("src/backlog-groom: rank each issue with the highest level among the issues it holds up, propose the move up, and never propose a move down below it"): returned `[]`, and its body already scopes `src/backlog-groom/rank.ts`, `src/backlog-groom/cli.ts`, and `test/backlog_groom_rank.test.ts` | 2026-12-10 |
| Parent checks can require cross-repository reads. | Rechecked the December 19 sample of 645 open children. Of these, 131 crossed repositories. Of 46 Urgent issues, 39 exceeded a direct parent. | 2026-12-31 |
| Ranking needs more than the current child list. | Read the snapshot conversion and live reader in `src/backlog-groom/`. A local rankIssues probe with three High Epics and two blocked High tasks proposed all five for Urgent. The projection drops parent context and the live reader skips Epic blockers. | 2026-12-19 |
| Earlier selection trials exercised multi-level paths. | Rechecked the December 19 simulation of 39 starting choices. Its ancestor paths describe the old algorithm. Use the direct child fixtures in [Ranking and chain case list](#ranking-and-chain-case-list) for new runs. | 2026-12-31 |
| The Codex substitution applies even when detection fails. | At `45ea2f24`, `skills/backlog-groom/SKILL.md` sends Astra and an unreadable Codex model to Sol. `test/skills_validation.test.ts` requires the Astra and Sol rows and a single helper for the full run. `scripts/running-model.ts` obtains the Codex model from its session. | 2026-12-21 |
| Codex offers Terra High and the author roster recognizes it. | The native helper model list included `gpt-6.1-terra` with High. `bash scripts/create-draft-pr.sh --author-label "Codex — GPT-6.1 Terra"` returned `Terra`. The same check returned `Luna` for `Codex — GPT-6 Luna`. | 2026-12-21 |

## Where things live

- **The skill:** `skills/backlog-groom/SKILL.md` in `web-jam-tools`, linked into `~/.claude/skills`, `~/.gemini/config/plugins/webjam-tasks/skills`, and `~/.codex/skills`.
- **The commands:** `src/backlog-groom/`: `collect_cli.ts` and `snapshot.ts` for the snapshot, `cli.ts` and `rank.ts` for the ranking, `filter_label_rules.ts` for the everyday-lane batch, `report.ts` for the report and `apply.ts` for the apply command.
- **A run's working files:** `/tmp/backlog-groom/<run>/`: the snapshot, the judgments, the findings and the receipt.
- **The report.** The report command owns the local Markdown file and HTML preview. Use the paths it reports.
- **The running-model command:** `deno task running-model`, over the two readers that exist: `hooks/lib/select_transcript_entry.ts` for Claude Code and `src/shared/codex_running_model.ts` for Codex.
- **The guarded edit commands:** `scripts/edit-issue.ts` (sharing `src/create-issue/lib.ts` mutations and `src/shared/github_readback.ts` bounded read-back verification), run as `deno task edit-issue`, with `deno task block-issue` and `deno task unblock-issue`.
- **The registered milestones:** `milestoneTopics` in `skills/fix-labels/labels.yaml`.
- **The active repositories:** `ACTIVE_REPOS` in `src/shared/repos.ts`.

## Out of scope

- What each Priority level means, which the design-issue and file-issue design holds.
- Which label a kind of work takes, which the tier-order design holds, and adding the `Terra` label.
- How the two blocked-by commands behave and how the guard treats a raw blocked-by write, which the design-issue and file-issue design and the hooks design hold.
- Deleting the `parked` label from GitHub, which `/fix-labels` proposes with its own approval.
- Working any issue it finds; it proposes fixes to issues and builds nothing.
- A guard that stops a session on Opus or Astra from doing the run. The skill hands the run over; nothing refuses a session that does not.

## References

- [Model tier order](../../publications/model-tier-order-1.32.0.md)
- [Designing and filing issues](../../publications/design-issue-2.56.0.md)
