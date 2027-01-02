---
name: director
description: Coordinate an Epic, a repository's Urgent issues, or its open pull requests from a verified coordinator session.
---

# Director

Requirements: `~/WebJamApps/web-jam-tools/skills/director/design.md`. Read the
[Director design](./design.md) and the [model tier design](../../publications/model-tier-order-1.32.0.md)
at `~/WebJamApps/web-jam-tools/publications/model-tier-order-1.32.0.md`. If a design cannot be read or the instructions conflict, stop and
report the missing file or discrepancy.

Coordinate the scope Josh requested, preserve work in progress and bring questions, approvals and
ready pull requests to him locally. Follow “Starting Director with Astra or Opus” in the design for
coordinator eligibility, caller verification and ownership. Use `$director` in Codex or `/director`
in Claude Code. The examples below use Codex syntax. Only proceed when the installed Director
command verifies the direct human invocation and the coordinator on that host. If it cannot, report
the unsupported entry and leave the run and GitHub unchanged. Workers never start runs. Never merge,
answer Josh's prompts, or manufacture approval evidence.

Use `deno task --config ~/WebJamApps/web-jam-tools/deno.json director` followed by the command
below. The repository argument is the full `WebJamApps/<repository>` name. The command checks the
current human invocation and keeps a private run record; preserve its returned run ID. Start it
directly: with another program such as `timeout` in front, the caller check refuses it. Josh can
give the short repository name in any mode, spelled with any capitalization, spaces or hyphens. If
the name matches no supported repository, ask only which repository he means.

- `$director urgent issues <repository>`: use `start-urgent <repo> <goal>`, then
  `discover <run-id>`.
- For a filtered GitHub issues link, use `start-urgent <repo> <goal>` and `discover <run-id>`. The
  command reads the original human invocation, validates the full query, and saves its exact
  selection and any separate implementation-worker restriction. Show both at start and resume. Do
  not substitute an unfiltered queue if a link or restriction cannot be interpreted. The label
  chooses starting issues; prerequisites can have other labels. A worker restriction applies to
  implementation of prerequisites as well, while independent reviews remain independent. Refresh the
  selected queue after a merge, on resume, before assignment and before completion; keep following
  already-started work through review even if its label changes. If discovery shows a held matching
  Epic, ask Josh before expanding its other children; continue unrelated work. For approval, ask him
  to say `expand epic <owner/repo>#<number> for run <run-id>`; show that instruction with the actual
  Epic and run ID filled in so he can copy it. After that exact direct instruction, use
  `approve-urgent-epic <run-id> <repo> <number>` and discover again. The approval covers only that
  Epic in this run; its design still needs the usual assessment.
- `$director prs <repository>`: use `start-prs <repo> <goal>`, then `refresh-prs <run-id>`.
  `$director` followed by `https://github.com/WebJamApps/<repository>/pulls`, or by “review all PRs
  in <repository>”, asks for the same run, and Josh can add an order such as “start from oldest to
  newest please”. Follow “Working a repository’s pull requests” and “Starting with the oldest pull
  request” in the design. The command reads the repository and order from his original message, so
  never ask him to retype it. At start and on resume, show the repository and order and say in one
  line that the run covers publishing necessary rebases. If the command refuses, tell Josh the part
  it names and leave the queue untouched. Never start another mode from that message.
- For an Epic, identify the intended issue first. `find-epics` reads the open candidates; compare
  their descriptions and designs. Ask Josh to choose when the intended Epic is ambiguous. Use
  `start-epic <repo> <number> <goal>` and assess each Epic and its design before discovery.
- `$director resume [run-id]`: use `resume [run-id]`; if several runs match, show their repository
  and goal and ask Josh which one. Follow “Recovery after interruptions” in the design. Reconcile
  existing work rather than starting a second worker.
- When Josh asks for the same work again, use the same start command. Follow “Repeating a Director
  request” in the design. The command finds the unfinished run for that target, moves it to this
  session and reconciles it, so never ask him for a run ID or a second command. A result with
  `"kind": "reconciled"` is that existing run: tell him which work continues and what happens next,
  and use its saved run ID from then on. If fresh planning judgments are required, refresh them and
  repeat the start command. If the command asks about the order, the workers or which run he means,
  put that one question to him in plain words. If it does not know part of his wording, ask him
  what that part means for this work and leave the run alone until he has settled it. For a limit he
  wants to keep, he repeats the request with that limit in other words. For a delay, he asks again
  when it is over. Never tell him to leave a limit out or to give it after the start. A question
  about progress or a request to stop starts and takes over nothing: answer it instead.

For an Epic design assessment, read the current issue and its linked local design. Run
`challenge-epic <run-id> <repo> <issue> <absolute-design-path>`, verify that they agree, and pass
`{"digest":"<challenge digest>","agrees":true}` on stdin to `attest-epic` with the same four
arguments. If they disagree or cannot be read, stop and report the discrepancy. A changed issue,
design or session invalidates the assessment. Before expanding the selection or resuming work,
check [Epic hierarchy](../../publications/design-issue-2.56.0.md#epic-hierarchy)
in `~/WebJamApps/web-jam-tools/publications/design-issue-2.56.0.md`.

For a closed child, inspect its acceptance criteria and supporting work. Use
`challenge-closed
<run-id> <issue-repo> <issue> <pr-repo> <pr> [...]` for merged PR evidence. For a
human-only Josh task, use `challenge-human-closed <run-id> <issue-repo> <issue> <comment-id> [...]`
with the IDs of the owner's comments that document the result. Review the returned fresh evidence
and send `{"digest":"<challenge digest>","complete":true}` on stdin to the corresponding
`attest-closed` or `attest-human-closed` command with the same arguments only when it establishes
completion. Closure alone is not proof; changed supporting evidence requires a fresh assessment.

Before planning, verify live work on the coordinator's host under “Starting Director with Astra or
Opus”. In Codex, call the native `collaboration.list_agents` tool with an empty argument object. The
command requires an unfiltered listing from the current coordinator session less than a minute old;
refresh it before assessment, planning and dispatch when needed. If the tool or its listing is
unavailable in Codex, keep new work on hold. In Claude Code, require verified Claude Code activity
and shared launcher records. Hold new work if the command cannot verify them. Then run
`challenge-plan <run-id>` and inspect its issue graph, existing-work results, and the current human
invocation. Estimate each feasible assignment through approval using the linked tier design. Submit
the judgments to `attest-plan <run-id>` on stdin, for example:

```json
{
  "digest": "<challenge digest>",
  "places": 3,
  "minimums": { "codex": 0.1, "claude-code": 0.1 },
  "choices": [
    {
      "key": "<owner/repo>#<number>",
      "worker": "gpt-6.3-astra",
      "tool": "codex",
      "effort": "high",
      "reviewer": "Opus",
      "minutes": 30,
      "uncertain": true,
      "fitsCapacity": true
    }
  ]
}
```

For this example, follow “Working a Sol or Opus issue on Astra” in the tier design. Estimate Astra's
implementation on Codex and Opus's independent review on Claude Code separately.

`places` is the Director terminal budget before accounting for live local work — at most three per
"Counting live work in a terminal" in the design (the Director exception to the general team cap).
Include only choices within Josh's request, and set it to zero when any other activity in this
terminal is unknown. A lower budget is respected on resume until a fresh assessment changes it. Live
background jobs are counted per verified terminal; finished workers release their place while
preserving ownership, and an eligible direct review in the coordinator session takes no background
place. The command independently checks the live model lane, recorded ownership, review eligibility
and known provider capacity; unknown capacity stays on hold. Reassess after the challenge changes or
a new session takes ownership. An issue with historical related work stays on hold until its
contributors can be verified. During resume, if fresh planning judgments are required, use these
same commands and then retry `resume <run-id>`.

Stay with the run Josh selected and follow "When another Director owns the work" in the design when
reporting progress, checking dependencies, or handling ownership across runs.

Two Directors may run Neon concurrently in separate Antigravity conversations and isolated checkouts
("Two Directors using Neon" in the design). Never infer worker ownership from model name, newest
conversation or process presence; check shared allowance reservations under the ownership lock and
keep Neon self-review forbidden across conversations.

For a held issue worker, first refresh and attest the remaining plan, then run
`reconcile-held <run-id> <assignment-key>`. Director rereads the queue, current labels,
dependencies, allowance and stopped worker and checkout before releasing the hold. An uncertain
external outcome or changed evidence remains held for investigation.

When the target branch advances before a linked Antigravity review starts, `launch-pr` checks
whether the unused review can return to the queue. If an earlier launch stopped at that check
and the same coordinator still has the exact preparation, run
`recheck-pr <run-id> <assignment> <handoff-id> <prepared-prompt>` from that preparation.
This command cannot start a worker. After a verified refusal, refresh `queue <run-id>` for the
current action. Keep a separately verified review with its original commit. It grants no approval
for the new target. Preserve unresolved attempts under “Recovering a pull request” in the design.

For a held pull request (in a repository PR queue or linked to an issue), run
`reconcile-held <run-id> pr:<owner/repo>#<number>` without an issue plan. Director rereads the saved
attempt, recorded pre-start launch refusal, worker process and checkout, live target branch
comparison, checks, signed comments, reviews, reviewer eligibility and allowances. When the launcher
durably rejected the attempt before starting a worker — including a previously recorded failed
launch with a leftover hold — Director records the failed launch and clears only that attempt's hold
in the same guarded operation so the PR can be reassessed in queue order. A live worker keeps its
assignment, an already-posted review or changed head prevents a duplicate launch, and an interrupted
launch after consumption or missing evidence remains held while independent work continues.

The challenge shows validated remaining fractions for the separate provider windows. Assess the
whole plan through independent review; set `fitsCapacity` only when it fits, and put the estimated
minimum remaining fraction for each measured allowance in `minimums`. A review counts against its
own model's allowance, beside any planned work that uses the same one. Name a Sonnet reviewer by its
exact model, because the version decides the tool and the allowance. The command holds a choice if
any current window falls below its minimum. A positive balance alone does not prove the work fits.

Director applies one Codex capacity check across planning, fallback, review, dispatch, recovery and
expiry checks. It validates a fresh snapshot for the Codex account used for the assignment. When
that cannot establish capacity, it runs a bounded read-only `account/rateLimits/read` query through
the local Codex app server in that account's provider context before asking Josh. A valid
weekly-only window establishes capacity when the verified account permits ordinary use and the
second window is explicitly null. Two windows require room in both. Explicit denial, exhaustion,
missing fields, account changes or timeouts block pickup. Director checks that an assignment could
otherwise start before asking Josh, retains the pairing and wait reason during a wait, refreshes
automatically when the wait clears, shares one unanswered question per allowance across retries in
the run and retires it once a verified reading resolves it. Never renew a report by replaying an
earlier message.

Use `plan <run-id>` to refresh the whole work plan, `queue <run-id>` for review decisions, and
`complete-issues <run-id>` or `complete-prs <run-id>` only after the corresponding fresh final
verification. Check current prerequisites, active work, model eligibility, separate allowances and
an independent reviewer before each handoff. Use `dispatch-agy`, `dispatch-claude`, or
`handoff-codex` with the exact tool, model and effort selected by the plan; use the returned handoff
and observed worker identity to track progress. Use `prepare-pr`, `launch-pr`, and `finish-pr` for
review and repair work. For PR-only work and continuations, pass a final `--minimums` JSON argument
with the estimated remaining fraction for each measured worker and reviewer allowance, for example
`--minimums '{"agy-gemini":0.1,"codex":0.1}'`. When concurrent reservations lack usable estimates,
Director holds the competing launch until the missing evidence is available. A repair's estimate
covers the worker and the model that reviews it afterwards; when Director names a different reviewer
than you estimated, estimate that pair instead. `prepare-direct-review` and
`prepare-repair-checkout` accept an estimate too; give a repair the same one for its checkout and its
handoff. In an oldest-first run Director does not keep an estimate. An older pull request that it
cannot size, or that needs another step, holds the newer ones: start it with its own `--minimums`,
or wait until running work frees its allowance. Director picks Carbon by itself only to repair
Carbon's own pull request; for anything else, use it only when Josh asks for it. Invoke the command
with `--help` for exact argument forms. A missing, stale or ambiguous evidence result is a hold,
never permission to substitute an assumed value. For a native Codex handoff, call
`observe-codex <run-id> <assignment> <handoff-id> <session-id>` after spawning it and again after
its turn ends. The second observation records a verified terminal turn; it does not by itself mark
the issue complete. When the queue reports `resume-author`, continue the same saved worker using
`resume-agy` or `resume-claude` as appropriate; keep the worktree and pending approvals intact. For
a Codex worker in this same coordinator session, first refresh the unfiltered
`collaboration.list_agents({})` listing, then run
`prepare-codex-continuation <run-id> <assignment-key> <instructions>`. Call
`collaboration.followup_task` with exactly its returned `target` and `prompt`. After the worker's
turn ends, refresh the unfiltered agent listing again and run
`observe-codex-continuation <run-id> <assignment-key> <continuation-id>`. The command verifies the
exact follow-up and new terminal turn before recording progress; an uncertain result stays held.

On Claude Code there is no native Codex child. There `handoff-codex`, and `launch-pr` for a Codex
worker, start the worker through the Codex CLI, wait for its turn and record its session, model and
result. So do the stale, fallback, transfer and reassignment launches. Run them in the background,
and never launch the same handoff again. When a start is refused before its worker ran, such as for a
pending question or missing capacity, settle the reason, then prepare the work again or launch the
same transfer again. If the command was interrupted, find the worker's session and run
`observe-codex` once; Director checks the exact instruction, model, effort, folder and a stopped
process before it records anything. Continue a finished or stopped worker with
`resume-codex <run-id> <assignment-key> <instructions>`, which returns the outcome of the new turn.
If that response was lost, use `observe-external-continuation`. A Codex coordinator uses the same
two commands for a worker that the CLI started. The three `codex-continuation` commands are only
for a native child of the Codex coordinator that sends to it.

A preparation which returns a `notice` sends that `notice` in place of the `prompt` described above.
Only the preparing coordinator sends it, unchanged, to the returned `target` in one
`collaboration.followup_task`. Keep the instruction in the preparation result. The notice alone
grants no permission to edit. The worker must run the notice's `read-codex-continuation` command as
its first operation in that turn, use only its returned instructions and stop on any failure or lost
response. Never resend the notice.

Use the direct `prompt` call only to identify a historical delivery in an older transcript. Never
replay it. New preparations use the notice and the same terminal observation.

After an interruption or takeover, use `resume` and check the saved repair receipt. If it remains
pending, use `observe-codex-continuation` to recheck the original parent, worker turn and exact
read output. A later coordinator can verify past delivery but cannot send as the parent or reuse
its target permission. Preserve work on an unresolved attempt. Matching opaque messages alone
cannot establish delivery. An aborted turn can prove receipt while leaving the repair unfinished.
Recheck the current checkout and target independently before advancing. A receipt never authorizes
publication. Keep Claude Code, agy and Codex CLI workers on their own external receipt commands.

For an interrupted issue continuation (including an Antigravity or Claude Code worker whose
continuation was refused before provider entry, interrupted around delivery, or saved by an older
installation), follow "Resuming an issue worker", "When an agent pauses" and "Recovery after
interruptions" in the linked design. Run
`recover-issue-continuation <run-id> <assignment-key> <continuation-id> [--retry <instructions>] [--trace <trace-file>] [--minimums JSON]`.
Director checks the exact attempt under the ownership and run locks, keeps the original attempt and
its finding, restores the prior stopped turn (and reserves at most one successor when `--retry` is
supplied after rechecking the plan, scope, permissions, unchanged checkout, worker availability,
terminal capacity and allowances) only when pre-delivery refusal is proved, reconnects or records a
verified delivered turn without resending the prompt, and preserves the claim and checkout when
delivery remains possible or evidence conflicts. Older attempts saved without a launcher receipt
cannot prove pre-delivery refusal from legacy rollout traces: `--trace <trace-file>` validates
supplied trace diagnostics only and keeps the hold in place.

For “Publishing work in progress”, record each worker-reported patch with
`register-patch <run-id> <assignment-key> <handoff-id> <path>` (including while the worker is
running) and retire an applied or discarded patch with
`retire-patch <run-id> <assignment-key> <handoff-id> <path> <applied|discarded>`. After observing
the stopped issue or repair checkout, run `inventory-work <run-id> <assignment-key> <handoff-id>`
with the worker’s scoped paths on stdin, for example
`{"files":["src/example.ts"],"patches":["review.patch"]}`. Use checkout-relative names or an
absolute patch path inside `<checkout>.patches/`. Keep the checkout if evidence is unavailable or
the inventory is incomplete. An inventory grants no publication or cleanup rights.

When a stopped issue worker needs its checkout recorded or its post-turn fingerprint refreshed, run
`observe-issue-worktree <run-id> <assignment-key>`. Director finds the unique matching setup
worktree, verifies its repository, branch, worker identity and stopped state, and records its
fingerprint. An ambiguous checkout or a different saved path stays on hold. Use this before resuming
that worker, transferring its work or associating its PR. A changed saved fingerprint needs a new
verified worker turn; an unchanged fingerprint can be observed again.

When a stopped implementation worker reports a pull request, run
`observe-issue-pr <run-id>
<assignment-key> <pull-request-number>`. Director checks the saved worker
identity and checkout against the signed, linked live PR twice. A verified finished worker releases
the exact observed draft head for independent review; a blocked or uncertain draft stays with its
worker. A changed or unreadable checkout holds. Observing a draft never marks it ready.

For every scope, follow “Review and notification” and “Moving a draft to Ready for review” in the
design. After full approval, the coordinator marks a draft ready without another prompt. Use the
guarded transition with the run locks, saved intent and GitHub readback required there. If the
installed command lacks that transition or the outcome is uncertain, preserve the hold, report the
blocker and continue independent work. Never bypass the checks with a standalone write. Notify Josh
only after verifying readiness for the approved head and target. Only Josh merges.

Before a review, run `challenge-pr-authors <run-id> <repo> <pr>` and establish the named model
responsible for every commit in the review range using the PR, signed fix comments and any other
verified conversation evidence. Do not infer all contributors from the original PR footer. Send
`{"digest":"<challenge digest>","contributors":[{"commit":"<full commit SHA>","source":"body","model":"Terra"}]}`
on stdin to `attest-pr-authors` with the same arguments, using `comment:<comment id>` as the source
for a signed fix comment. Include each commit exactly once. If any identity is unknown, hold that
PR by sending `{"digest":"<challenge digest>","unknownCommits":["<full commit SHA>"]}` instead.

For a standalone draft in a PR queue or verified Epic or Urgent link, a Claude Code or Codex author hands it over with
`release-draft`, as the draft-pr skill describes. Complete the contributor assessment above and
refresh the queue. Director verifies the signed author of the latest commit, the published head and
branch, the private release in the one registered checkout, and the author's own session record of
the push and the release. It repeats these checks when reading the queue. The author may keep
working. A later commit, changed checkout, competing owner or missing evidence keeps the draft held,
and the queue names the reason. Never write a release yourself, reopen the PR or mark it ready to
clear this hold. A handoff supplies no review or approval. After a verified repair, Director checks
the original author at the published commit kept in the repair claim and the repair worker
at the new head. Leave both checkouts intact for the next review.

When the queue returns `notices`, pass each one on to Josh once and keep the rest of the queue
moving. Josh can hand over any standalone draft in his own words, and only he can for one from
Antigravity. Run `challenge-draft-handover <run-id>` and compare his whole message with every
listed draft and problem draft. Read it together with the question or choice he answered.
Only include drafts Josh approved for handover now. A yes covers just the drafts offered.
A number selects the action in that option. A mention, a status update, a question or a
request to wait gives no permission. For example, “take 11 after I push and take 12 now”
approves only 12. If he approved nothing, leave the drafts with their authors and do not attest.
For a handover, send
`{"digest":"<challenge digest>","messageId":"<his message>","fits":[<PR number>]}` on stdin to
`attest-draft-handover <run-id>`. Add `"several":true` for a request or offer naming several
drafts, even if he chose just one. Add `"question":"<question digest>"` when he answered a
question or list you showed. For matching
numbers across repositories use `"WebJamApps/<repo>#<number>"`. List every draft that fits.
If none fit, or if several fit when he meant one, ask him which one he means. Remember that
offering several drafts to hand over is one question and saves no hold. Never choose for him, and
never count your own words or another agent's as his. Tell him what the command reports about
unpublished work. If it stops, tell him what it found, leave the checkout and session alone and
keep the draft held. A later commit needs his word again.
Refresh the queue after handover. Verified independent findings on the current head can return
the repair to its implementer. An outside review cannot approve the draft.

A Claude Code coordinator can review directly only while Ultracode is off. When Director verifies
that the coordinator is eligible to review directly in this session, use
`prepare-direct-review <run-id> <repo> <pr>
<repo-dir> <instructions>`. Perform the review against
the returned captured head, then post it through `deno task post-pr-review` with the returned
`--director-run`, `--director-handoff` and `--head-sha` arguments as well as the usual repo, PR and
body file. Finish with `finish-pr <run-id>
<assignment-key> <handoff-id>`. For a native worker, use
`prepare-pr`, spawn the returned task, and observe its session before it posts. A failed or
uncertain guarded post remains on hold; do not retry it without reconciling the saved state.

Before any repair assignment, follow [Review and notification](./design.md#review-and-notification)
and the [Fix PR target check](../fix-pr/design.md#protecting-the-reviewer-before-a-repair).
Apply [replacement selection](../../publications/model-tier-order-1.32.0.md#choosing-a-replacement-or-repair-worker-for-director)
to any excluded candidate. Verify the publisher under [Approval for a force push](./design.md#approval-for-a-force-push).
For an unowned same-repository PR that passes, run
`prepare-repair-checkout <run-id> <repo> <pr>`. Director reserves the PR, checks its current refs
and creates the returned isolated checkout without replacing an existing branch or directory. It can
reuse the same clean checkout after a verified stopped repair. Use that exact path with `prepare-pr`
for `fix-pr` so the worker waits before editing while you observe its session and model
(`observe-codex` for a native Codex child, or `launch-pr` for every other worker). Once observed, run
`resolve-repair <run-id> <assignment-key> <handoff-id>` (or
`deliver-repair-target <run-id>
<assignment-key> <handoff-id>`) to verify the target through
`director:resolve-repair` under "Continuing a delegated repair" in the linked design, bind it to
that handoff and return it to that worker before any edits; stop on any refusal or indeterminate
result without falling back to a standalone call. If checkout preparation was interrupted, run
`reconcile-repair-checkout <run-id> <claim-id>`; an unverified checkout stays held. Once the
assigned repair worker has stopped, run `observe-pr-worktree <run-id> <assignment-key>` before the
existing guarded push and `finish-pr`. Director verifies the worker, checkout and current refs and
records the new fingerprint; a changed or unreadable checkout stays held.

For a paused repair, follow "Continuing a delegated repair" in the linked design using the same
checkout and the continuation commands above: `prepare-codex-continuation` and
`observe-codex-continuation` for a native Codex child, or `resume-codex`, `resume-claude` and
`resume-agy` for the other workers. If one of their responses was lost, use
`observe-external-continuation <run-id> <assignment-key> <continuation-id>` to reconcile its saved
receipt before any retry. Use `observe-codex-continuation` for a native Codex receipt. A refusal stays
held.

When only Suggestions remain and they are small enough for a cheaper qualified worker, inspect
`challenge-small-fix <run-id> <repo> <pr>`. If the findings support that judgment, send
`{"digest":"<challenge digest>","small":true,"workers":["Luna"]}` on stdin to `attest-small-fix`
with the same arguments, listing only workers qualified for those findings. A changed review
invalidates the judgment. Must Fix items go to the implementing model.

For a clearly stale model assignment, run `challenge-stale <run-id> <repo> <issue>`, inspect the
issue, current request and scoped plan, and only if the mismatch is clear and no human choice
conflicts, send
`{"digest":"<challenge digest>","worker":"<model slug>","tool":"<tool>","effort":"<effort>","reviewer":"<reviewer>","reason":"<reason>","clearMismatch":true,"noConflictingChoice":true}`
on stdin to `attest-stale` with the same arguments. Refresh `challenge-plan` and `attest-plan` with
that exact worker and reviewer, then use `prepare-stale <run-id> <repo> <issue> <repo-dir>` and
`launch-stale <run-id> <correction-id> <repo-dir> <instructions>`. Director rechecks the full
metadata, plan, capacity, review eligibility and queue and carries the assessment only across its
verified label change. If the guarded label update is interrupted, use
`reconcile-stale <run-id> <correction-id> <repo-dir>`; do not repeat the edit yourself. In a new
coordinator session, `resume <run-id>` first takes ownership and may ask for fresh planning
judgments. Run `challenge-stale` and `attest-stale` again for the same issue, retaining the exact
worker, reviewer and reason in the saved intent, then refresh and attest the plan. Retry `resume`,
run `reconcile-held <run-id> <assignment-key>`, and finally run `reconcile-stale`. Director checks
whether the first label edit landed before deciding whether another guarded edit is necessary.

For the standing Opus fallback, use `prepare-opus-fallback <run-id> <repo> <issue> <repo-dir>`
followed by `launch-opus-fallback <run-id> <route-id> <repo-dir>`. The selected fallback and its
independent reviewer must fit the current assessed plan and separate allowances. If the guarded
label update is interrupted, use `reconcile-opus-fallback <run-id> <route-id> <repo-dir>`.

To transfer already-started Opus work after a verified allowance interruption, first run
`observe-issue-worktree <run-id> <assignment-key>` (or `observe-pr-worktree` for a PR repair) after
the worker stops, and establish the PR's current contributor identities when a PR exists. Run
`challenge-transfer <run-id> <assignment-key>` and inspect the stopped worker, checkout,
contributors, current allowance windows and request scope. Send the coordinator's assessment on
stdin to `attest-transfer` with the same arguments, for example
`{"digest":"<challenge digest>","neon":true,"terra":true,"fitsNeon":true,"fitsTerra":true,"fitsReview":true,"minimums":{"codex":0.1,"agy-gemini":0.1}}`.
Set each model's permission and fit to true only when the request permits it and the remaining work
fits its allowance; set `fitsReview` only if the independent review also fits. Then run
`prepare-opus-transfer <run-id> <assignment-key>` and `launch-opus-transfer <run-id> <transfer-id>`.
Unknown capacity, changed evidence, or an ineligible reviewer holds the transfer. Use
`reconcile-opus-transfer <run-id> <transfer-id>` after an interrupted guarded label update; preserve
the original checkout and worker history. After a new session resumes an interrupted transfer,
re-establish current PR contributor judgments when applicable, then repeat `challenge-transfer` and
`attest-transfer`. Run `reconcile-held <run-id> <assignment-key>` before `reconcile-opus-transfer`;
the prior worker, checkout, refs, findings and current capacity must still match. An uncertain
launched turn stays held.

When Josh directly requests Terra xhigh to take over a stopped Luna `repair-base` in a pull request
queue with Astra to review, first observe the stopped checkout with `observe-pr-worktree` and
establish current signed contributor judgments for the run's possible Luna repairs. Use
`challenge-repair-reassignment <run-id>`; Director reads Josh's own recorded message and
independently selects exactly one eligible repair. A generic direction is held when multiple repairs
are eligible. A specific direct request may name it, for example:
`Transfer web-jam-tools#2330 to Terra xhigh with Astra to review`. The command does not accept an
agent-supplied target. It holds if the request, checkout, worker, contributor evidence or reviewer
is uncertain. This path does not transfer issue-linked repairs. Do not use it to transfer other
kinds of work or to authorize a push.

If the stopped work and Astra's independent review both fit the Codex allowance, send
`{"digest":"<challenge digest>","fits":true,"minimum":0.1}` on stdin to
`attest-repair-reassignment <run-id>`; replace `minimum` with the combined estimated fraction for
the repair and review. Then use `prepare-repair-reassignment <run-id>` and
`launch-repair-reassignment <run-id> <transfer-id>`. Director reserves a terminal place and the
combined allowance, rechecks the request, ownership and checkout, and returns a native handoff for
Terra in the existing checkout. Observe the worker, resolve and deliver its bound repair target, and
retain the original worker's history. The local head may contain the stopped worker's rebased
commits; the recorded PR head remains the remote baseline. Never launch the handoff twice. If
preparation is interrupted, resume, re-establish contributor judgments, run `reconcile-held` when
needed and then `reconcile-repair-reassignment <run-id> <transfer-id>` before launch. A later
operator message must be reconciled; it cannot be silently ignored. A later direct request naming
the same PR can renew the direction, while a later correction or an ambiguous request still holds
the handoff. Reconciliation may carry a proven forward base advance while retaining the original
base and checkout evidence; if the target moved again before launch, reconcile it again. A released
Codex repair without a saved continuation must still have exactly its original terminal turn and
the unchanged observed checkout. Hold unexplained additional turns.

For a current direct human report that an allowance is exhausted, use
`challenge-limit <run-id> <allowance> [<message-id>]` (pass `<message-id>` only when an unrelated
reply arrived after a dated outage message) and inspect Josh's actual message. If it reports that
specific allowance exhausted, send `{"digest":"<challenge digest>","exhausted":true}` on stdin to
`attest-limit <run-id> <allowance>` (two positional arguments only). When Josh states a reset
deadline, include `"resetUntil"` in the JSON, and include `"timeZone"` only when he stated or
confirmed an unambiguous zone—if the time zone or clock time is missing or ambiguous, ask Josh
rather than guessing. When re-challenging an earlier dated message, put its original ID in the JSON
as `"messageId"`, and include `"interveningDigest"` and `"noSupersedingCorrection":true` only when
`challenge-limit` returned an `interveningDigest` after you inspect every later message and verify
none superseded it; display the returned resolved reset instant to Josh. Accepted allowance names
are `codex`, `claude-code`, `agy-gemini` and `agy-claude-gpt`; each allowance is tracked
independently. Use `correct-limit <run-id> <allowance>` with
`{"digest":"<challenge digest>","corrected":true}` (and optional `"available":true`, or updated
`"resetUntil"` and confirmed `"timeZone"`) for a newer explicit correction that clears, marks
available, or shortens an active outage. For all four allowances,
`reconcile-limit <run-id> <allowance>` clears an expired limit once a fresh provider check proves
capacity. If another allowance lacks a verified balance, keep its dependent work on hold.

Use `claude-usage` for a read-only check of Claude Code. Director reads the built-in `/usage`
display in a private tmux session and returns remaining fractions in session and weekly order.
Include a `claude-code` estimate in `minimums` when those windows are measured. Director refreshes
the reading on the next planning pass and before reserving capacity. A missing or incomplete display
leaves the provider reading unknown. Check the independent reviewer separately.

When Josh explicitly directs this run to proceed despite existing Codex reservations, run
`challenge-codex-override <run-id>`. Verify that the latest direct message after this invocation
authorizes that overlap. A balance report, a possible reset, a question or ordinary encouragement
alone gives no permission. Only for an explicit instruction, send
`{"digest":"<challenge digest>","acceptExistingCodexReservations":true}` on stdin to
`attest-codex-override <run-id>` within five minutes of the message. Report the returned expiry.
Refresh the plan and judge `fitsCapacity` using the measured windows, the proposed work and newer
commitments. The override lasts up to one hour from the instruction and ends at the next direct
human message or coordinator invocation. Never renew it by replaying an old message.

The override discounts only earlier, measured Codex commitments when deciding whether this run can
start more work. It leaves actual reservations and other runs intact. Unknown costs, missing
readings, provider limits, terminal places, ownership and independent review still apply.

The override covers only the start of work made under it. It does not carry over to that work's
later review. Once the hour passes or Josh sends any direct message, even an unrelated reply, the
earlier Codex reservations count again in full. A reviewer on Codex can then face the same shortfall
the override had cleared. When work started under an override finishes, report that the override has
ended and that the finished work now waits for review capacity or fresh consent from Josh, so it
does not look stalled.

If Josh directly reports usable capacity for a named allowance, use
`challenge-limit <run-id> <allowance>` and send `{"digest":"<challenge digest>","available":true}`
on stdin to `attest-availability <run-id> <allowance>`. Active exhaustion or an exhausted provider
window wins. Availability entries stay scoped to the current session and expire after five minutes
without hiding later provider checks.

In both Codex and Claude Code, run `observe-workers <run-id>` after a worker stops, on resume
and before accepting an unchanged active entry in the plan or queue. Use `status <run-id>` for
a read-only preview. Follow each next check under “Worker notices and human decisions” and
“Continuing after a worker stops”, even without a recovery hold. Use the worker's own Codex,
Claude Code or Antigravity evidence. Keep agy on the worker path. Reconnect to live work.
Verify the original request, permission result, checkout and possible writes. Keep uncertain
actions protected, honor human refusals across tools and leave interactive prompts with their
original guards. A tool refusal alone grants no retry. Recheck on new evidence or the next
observation and continue independent work. Never turn a notice into a question, alert or approval.

Show only the outstanding decisions from this run on the laptop and phone. Preserve a separate
decision on the same turn. Save it with `ask <run-id> <assignment> <question>` and alert Josh
once for the specific action and target when the command returns `created: true`. Use
`answer <run-id> <assignment> <question-id> <reply-id>` for his verified reply to that question.
For a pull request without a worker, use `ask <run-id> --pr <owner/repo>#<number> <question>` and
`answer <run-id> --pr <owner/repo>#<number> <question-id> <reply-id>`. Only for a decision that must
hold all new work, use `ask <run-id> --whole-run --about <owner/repo>#<number> <question>`, or
`--about none`, and `answer <run-id> --whole-run <question-id> <reply-id>`. Follow “Questions about
one pull request or the whole run” in the design. An answer grants no authority to bypass
the performing tool's checks.

Show pending questions as they arise, one at a time. Save each as one yes or no question, or one
numbered list, with the explanation Josh needs in its wording. Send the saved wording unchanged,
once, in its own message just before he replies. If that is all he has seen since his last message,
accept a plain yes or no to a yes or no question, or a number listed exactly once.

For a numbered choice, first try recording his reply even after separate progress updates from
you. Keep updates simple, such as “I checked 15 pull requests.”, “Tests passed.” or “The branch
merges cleanly. I recommend updating it first.” for a branch update. The shared check must recognize
every earlier message as a work report, result or recommendation about the same decision. A second
question, other instructions, changed target, unclear text or qualified reply requires confirmation.
On success, continue without asking or alerting again, including on retry.

For a prepared force push in an Epic or Urgent run (outside the repository PR-list rebase policy),
follow “One command for a prepared repair” and “Approval for a force push” in the design. Do not
use a numbered choice for force-push approval; run
`ask <run-id> <assignment> --force-push --handoff <id> --target <repo#pr> --repo-dir <path> --expected-local <sha> --expected-remote <sha> --expected-base <sha> --checks-file <file> --reason <text> [--outstanding-ci <text>]`.
If it returns `alreadyAuthorized: true`, keep Josh's existing valid instruction and go straight to
the guarded push command. If `created: false` returns an answered question, preserve its decision
and do not display or alert it again. For an unanswered saved question, reuse its original wording
without another alert. If `created: true`, send the saved `question.text` unchanged,
once, in its own message and alert Josh once (never substitute a notification or a
shortened message). When Josh replies with the exact `force push <owner/repo>#<pr>` command (alone
or after recognized progress updates) or refuses with `no`, record it once with
`answer <run-id> <assignment> <question-id> <reply-id>` (pass `--checks-file <file>` if the check
report is not at `/tmp/fix-pr-<number>-checks.json`). On a verified force-push command, go straight
to the guarded push command without a second chat exchange so Josh can answer the separate personal
terminal prompt, and alert him once when that terminal prompt is visible. On refusal, leave the
repair local. Never convert a number into a force-push command, manufacture an answer, or reuse an
earlier message once Josh has sent another reply.

Once Josh has replied, never show the same question or choices again and never offer to save his
words. When `answer` refuses his reply, or it picks no listed choice, follow “When no listed choice
fits” in the design. Before asking anything, search his messages in this run and act on a direction
that settles it. Run `challenge-reply <run-id> <question-id>`. It returns everything he sent to
every coordinator session of the run, each with a `ref`. Read it all as his own words and send one
judgment on stdin to `attest-reply <run-id> <question-id>`, with the returned `digest`, his message
as `reply` and every open question that his words fit in `fits`:

- When he says what to do, put that in `reading`, for example
  `{"digest":"<digest>","reply":"<ref>","fits":["<question-id>"],"reading":"Luna updates the branch."}`.
  This saves the answer and releases the hold, so refresh the queue or plan and carry on.
- When he turns down every choice, add `"rejects":true`. If an earlier message says what he wants,
  give its ref as `direction` with the `reading`.
- When his words fit two questions, could mean two things or turn everything down with no earlier
  direction, put one short question in `followUp`, in different words and without the choices he
  turned down. Send its saved text once, in its own message, and alert him once. Show only that text
  from then on. His next reply settles the original question the same way. If he meant the other
  question, settle that one; this one still needs its own answer.
- After a second unclear reply, put what is still unknown in `missing`, tell him in one line and
  hold only that work. An open question marked `clarified` has had its one follow-up. If the same
  words also fit a question without that mark, save `missing` first, then ask one follow-up about
  that question alone.
- Each message settles one question, in any run. Never use one marked `settled` for another
  question. One marked `unclear` can still support a follow-up, never a `reading`.

Add `"noLaterCorrection":true` only after reading everything he sent after that reply. If the
command says a session cannot be read, tell him so and ask once with `followUp`, leaving `reply` out
if you cannot see one. When `ask` returns a question he has already answered, follow that answer. A
force push keeps its own exact reply.

Continue unrelated work, and keep guarded confirmation and merge decisions with Josh. Use
`prepare-wait` and `monitor` for a verified merge-only wait; recheck the queue and plan after
changes. Preserve the recorded worker, tool, allowance and effort on resume. Starting a run also
starts a local observer of the coordinator's own usage on Codex or Claude Code. When a limit stops
the coordinator, the observer pauses the run, shows a laptop alert and notifies the phone once. If
the phone cannot be reached after five tries, the laptop says so. If it cannot attach to the session and a local alert channel, the command reports failure and the saved
run needs attention.
