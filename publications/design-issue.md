# Designing and filing issues

**WebJamApps · Public edition · 2.57.0 · December 31, 2026**

Use `/design-issue` to turn a problem into an approved design and a plan for GitHub issues.
Use `/file-issue` to file one issue. Both paths apply the same checks before writing to GitHub.

For example, a team designing a new approval step first agrees on who can approve it and how
the tool verifies the answer. That is Gate 1. The team then reviews the proposed implementation
and test issues, their order and their owners. That is Gate 2. Approval at the first gate does
not authorize filing the issues.

This edition records the design at a point in time. For current operating instructions, see the
[design skill](../skills/design-issue/SKILL.md) and [filing skill](../skills/file-issue/SKILL.md).

| To understand | Start here |
| --- | --- |
| How a problem becomes a design and an issue plan | [Design workflow](#the-design-issue-workflow) |
| What the operator approves | [The two approval gates](#the-two-approval-gates-design-issue) |
| How a skill design is published | [Skill designs at Gate 2](#skill-designs-at-gate-2) |
| How individual issues reach GitHub | [Filing workflow](#the-file-issue-workflow) |
| What the tools check | [Helper scripts](#helper-scripts) and [case lists](#case-lists) |
| How the design evolved | [Revision history](#revision-history) and [verified facts](#verified-facts) |

Some requirements describe work still under development at the time of publication.
The operator is called Josh in the workflow and in literal GitHub labels. Private discussions and
decision logs are omitted. Account, device and personal examples have been generalized.
References to companion designs use their section names. Local paths are examples for the installed tools.

## What it is

`/design-issue` turns a problem into an approved design, and then into the right set of GitHub
issues — the phase before filing. `/file-issue` files one issue correctly, and is the path every
issue `/design-issue` files goes through: nothing reaches GitHub from either skill without passing
`/file-issue`'s own checklist and the hook that enforces it. Their single sources are
`skills/design-issue/SKILL.md` and `skills/file-issue/SKILL.md` in `WebJamApps/web-jam-tools`,
installed to all three agent tools — Claude Code, agy/Antigravity and Codex — from the canonical
clone.

---

## The `/design-issue` workflow

Design work does not happen in plain chat. The moment a conversation turns into design — options,
trade-offs, decisions worth recording — the session runs `/design-issue` and works inside it. That
single rule is what lets the design machinery live in the skill instead of in memory, loading only
when design is actually happening.

### The model conducting the design

For every issue type, choose a new design session under Architects for design-issue. When Josh invokes the skill directly, the current session conducts the design. Check Models on hold before assigning work.

The architect conducts the conversation and presents both approval gates. Implementation issues take the labels their work calls for under the triage and sizing rules. The shared skill and its validation use the architect assignment on all three surfaces.

### Phase 1 Design

With no argument, the skill scans the active repositories for open issues labeled `Needs Design`
and offers them as candidates. Josh picks; the skill never picks for him.

**A target issue's body is read before anything else, and what it says is scope.** When the skill
is invoked on a named issue, reading that issue's body in full is its first act — before the epic
check, before the label checks, before its children are enumerated. Any directive there enters the
run's scope and appears as a row in the Gate 2 plan table, where removing it costs Josh one word.
Because nothing is written to GitHub before Gate 2, including named scope is free and reversible,
so the skill never argues for exclusion and never requires a second ask. The document's verbatim
appendix carries the target issue's directive lines, and the checker fails a document that names a
target issue while carrying none.

**Every directive is designed before Gate 1, never narrowed and parked at Gate 2.** Every directive
line in the target issue's body, and in the body of any issue the run will close or remove
`Needs Design` from, is designed in full and proved before Gate 1. Narrowing a directive to a
smaller reading is a decision: it goes to Josh by name before Gate 1, following the
Decision-Readiness Rule, and is never written only into a Gate 2 `Needs Design` removal's "not
resolved" part, where approving the plan would approve the cut without Josh ever seeing it.

**STEP ZERO — resolve the canonical design document, and read it, before any decision is put to
Josh.** This is stated exactly once, as a precondition of the run itself rather than of creating a
file — it applies at the start of every run, including one that will never write a document.
The run opens its queue before it looks up the target. It resolves the target as described in [The step-zero lookup](#the-step-zero-lookup). There are two outcomes.

- **A canonical document is resolved.** Read it end to end — decisions-record appendix included —
  and state in the conversation what it already settles, before any decision is put to Josh. The
  run continues as a **Major Revision** to that document: it adds or updates the document's
  structured revision table with one new row, reconciles the architecture, decisions and
  `## Both surfaces` sections in place so the document reads cohesively as though it had always
  been the design, and refuses outright to create a second, parallel document
  (`*-phase-2-design-*.md` or similar) for a topic that already has one. A decision the document
  already records is never re-asked as though it were open; where the run believes a recorded
  decision should change, it names that decision and says why, and Josh rules on that.
- **The lookup could not tell.** The run stops and asks Josh one question: which design this run
  revises, or whether the topic is new, giving its own suggestion after reading what the lookup
  listed. He may name a design the list left out. When he names one, the run passes its path to the
  lookup, which resolves it. When he says the topic is new, the run creates a new design document
  exactly as the next step describes, and records his reply in the verbatim appendix. When the
  lookup reports that a folder or file could not be read, no answer from Josh replaces that read:
  **the run refuses and stops**, reporting the path. A silent "no document found" and a silent
  "could not look" are indistinguishable to the agent, and both let a run redesign a feature that
  is already designed, so the lookup fails closed.

The Dropbox design root is `~/Dropbox/web-jam-llms`, overridable for a scoped run. [Skill designs at Gate 2](#skill-designs-at-gate-2) gives the location and lookup order for a skill.

1. **Establish the theme and milestone.** `<Theme>` matches the GitHub milestone — read the live
   milestone list, never assume a fixed set. Create the design document at
   `~/Dropbox/web-jam-llms/<Theme>/<topic>-design.md`, creating the theme folder if
   the milestone has none yet. The file name carries no date: a design document is revised in
   place for as long as its topic lives, and its dates are the rows of its revision table. A document that still has a date in its name is renamed with
   `deno task design:rename-doc`, which carries its approval record and every pointer to it.
2. **Record what Josh asked for verbatim**, and the existing ground the work sits on.
3. **Put every decision to Josh one at a time**, applying the Decision-Readiness Rule below, and
   write his answer into the document as he gives it, never batched at the end. An item is decided
   only when he rules on THAT item by name.
4. **Verify facts rather than asserting them**, and record what was verified and how. Where a
   premise turns out to be false, the body records the corrected fact in present tense and the
   falsified premise goes in the decision-record appendix — never a note in the body admitting the
   earlier premise was mistaken. Recording an unverified load-bearing premise does not reach Gate 1 — every
   load-bearing premise must be resolved and proven, not merely logged as an unknown or caveat. A
   premise that cannot be proved from what exists, because the thing it asserts has never been
   measured, converts the run to a **measure-first run**.
5. **Reconcile edits continuously**, applying the Edit-Reconciliation Rule below after any passage
   replacement.
6. **Record the revision in the document's structured revision table before Gate 1.** When revising an
   existing design document, add the table if absent, and add exactly one row for the design run
   before Gate 1. The table always sits at the top of the document, directly under the title and
   before every other section: `deno task design:lint-doc` refuses a document whose revision table
   is not its first section, so a document written before this rule is put right the next time a run
   revises it, and the rendered page shows the table first whatever the file holds (see "The
   Rendered Page"). One row and one version bump per design run, no matter how many decisions the run
   contained or how many issues fed it. A later change to the same document in the same run widens
   that row's summary by a clause and advances its date to the latest revision; it never adds a
   second row and never bumps the version again. The row's `Epic / Issue` cell links every Epic and
   issue whose work is in the revision, each by its title. A new row and a new version bump happen
   only when a different design run changes the document. Before presenting at Gate 1, the run
   reads the newest rows of every document it touched and confirms each has one row for the run.
   Required columns for new and revised tables are `Version`, `Date`, `Epic / Issue`, `Why`, and
   `Added / Modified Requirements` (older unrevised tables with `Version`, `Date`, and `Summary`
   remain accepted until updated). In the file, rows run oldest to newest and each new row is added
   at the bottom; the rendered page shows them newest first (see "The Rendered Page" below). Issues
   are linked by title rather than by bare number. Each new row follows "History tables point at the
   body": `Why` is written for a human reader (never a code review), explaining in plain language
   why the design changed without restating requirements or listing file paths, CLI flags, or code
   identifiers; `Added / Modified Requirements` lists clickable Markdown anchor links labeled
   `Added:` and/or `Modified:` pointing straight to the body section headings (for example,
   `Added: [Section Name](#section-name); Modified: [Other Section](#other-section)`).
   `skills/design-issue/SKILL.md` step 6 shows this 5-column header and points to "History tables
   point at the body".
7. **GATE 1 — stop.** Present the design with `deno task design:gate1 <doc.md>` and no other way:
   it checks the document, renders it to a standalone HTML file, verifies the render with a
   headless screenshot, opens it for Josh in his own browser session in the background on his
   active display, and opens the run's **Gate 1 record** for that document (see "The Gate 1
   record" below). Rendering, screenshotting and opening the document by hand skips the record, so
   the run cannot reach Gate 2 afterwards. Present the design and wait for his explicit approval.
   No writes to GitHub before Gate 1.

### Work that arrives during a run

Any other item of work that comes in while a design run is open is queued, and is handled only after
the full run completes. This holds whoever sent it: Josh, another agent or a scheduled check. The run
completes when its last phase is done, or when Josh ends it.

The session writes the item once to the run's queue, says in one line that it is queued, and goes straight
back to the design. A question is answered at once, because the queue holds work, as
Subagents and the work queue
sets. A change to the design under way is part of the run and is never queued.

When the run completes, the session shows Josh the queue and works it in order. The queue is
`~/.claude/state/design-gate1/runs/<run-id>/queue.md`, beside the run's own record, so Claude Code,
agy and Codex read the same file and a compacted or resumed session still has it.

The session opens the run with `deno task design:run start` before the first lookup. The lookup
uses that run ID, even when it needs Josh to identify the design. A retry uses the same ID. The
record names the tool and session. Resuming under the run lock transfers that role to the new
session. The former session stops writing the queue and cannot close the run. The delegation gate
points at this queue and leaves the ordinary session queue alone. Work already waiting there keeps
its place. An unreadable record holds the work and the session names the file it could not read.

The queue starts empty, and a run with no new work finishes with an empty list. Each entry has a stable number and its source message reference. A repeated delivery of the same
reference returns its entry. Under the same lock, `deno task design:run finish --run <run-id>`
closes the run and prints the unhandled items in arrival order, even if Josh ends the run during
lookup. Mark a claimed item before starting it and record the result against its number. On a
restart check a claimed item's result before retrying it. Repeating finish never dispatches work
or repeats a completed item. An arrival racing with finish enters exactly one queue, according
to which operation held the lock first.

### The step-zero lookup

`deno task design:match-design "<path, citation or topic>"` is the lookup, and
`deno task design:candidates --epic <citation>` runs the same code. It never reports that no design
exists, because a title cannot prove that: only Josh can say a topic is new.

**What counts as a design document.** Include the skill paths in [Skill designs at Gate 2](#skill-designs-at-gate-2). In Dropbox, use a Markdown file directly inside a folder of the
design-documents root whose name ends `-design.md` or `-design-<date>.md`. Nothing under
`~/Dropbox/web-jam-llms/resume-records/`, `~/Dropbox/web-jam-llms/claude-backup/` or
`~/Dropbox/web-jam-llms/backups/` is one, whatever its name. Gate 1's refusal of a parallel document
and `deno task design:rename-doc` use this same test.

**How it decides.** It takes the first of these that applies:

1. **The text is a path** to a design document under the root. It resolves to that document. A path
   that does not exist, or to a file that is not a design document, is "could not tell", naming it.
2. **The text is an issue citation.** It reads the issue's body and collects every full path to a
   design document, written from `~` or from the home folder; two paths reaching the same file count
   once, and a bare file name does not count. One path resolves to that document. Several are "could
   not tell", listing each. A path that does not exist is "could not tell", naming it. No path moves
   on to step 4 with the issue's title and milestone. A body that cannot be read is "could not
   tell", naming the citation.
3. **The text is a topic.** Every word is kept. It resolves to the one design document whose name,
   without its ending, equals the topic, or, for a topic of two or more words, holds those words
   next to each other and in order. Several such documents are "could not tell", listing each. A
   single word that is only part of a name matches nothing here.
4. **Anything else is "could not tell"**, listing each design document whose name shares a
   significant word with the text and the one whose name equals the issue's milestone. An empty list
   still says "could not tell".

`--theme` limits steps 3 and 4 to that folder, and a theme folder it cannot find is "could not
tell", naming it. Exit 0 prints the resolved path and its decision record. Exit 2 prints
`could not tell` with the reason and the list, or the path that could not be read. Exit 1 is only a
missing argument. Nothing prints a dated file name to create. The case list is in "Appendix D — Case
Lists".

### What counts as Gate 1 approval

Gate 1 passes only on a reply to the Gate 1 presentation that approves the design. A question, a
correction, a new or changed requirement, and an instruction about a later step — which epic the
Gate 2 plan should use, how issues should be filed, what to do once the plan is approved — are not
approval, however they are phrased. The run acts on such a reply: it answers the question, or
applies the change to the document and presents Gate 1 again with `deno task design:gate1`, and
then asks whether the design is approved. A reply that mixes approval with anything else is
answered first and approval asked for again. When the run cannot tell whether a reply approves
the design, it asks; it never infers approval from an instruction about what happens after it.

Once Josh approves, the run records it with `deno task design:gate1-approve <doc.md>`, passing his
approving reply word for word. That quote is what the Gate 2 presentation opens with, so a reply
the run misread as approval is the first thing Josh sees at Gate 2, not something he has to notice
later.

### A second model's review at Gate 1

**Interim two-choice rule (currently active).** Until the switch condition below is satisfied, Gate 1 presentations follow the current two-choice procedure: when Opus or Astra presents, every presentation ends with two numbered choices for Josh — `1. Approve the design.` and `2. Have Astra review it first.` (or `Opus` when Astra presents). The review is optional, starts only when Josh picks choice `2`, and the reviewer never approves in his place; every later presentation offers the same two choices. On Claude Code and Codex, the installed end-of-turn presentation hook (`hooks/lib/detect_missing_gate1_choices.ts`, invoked by `hooks/require-clear-communication.sh` and tested by `test/gate1_review_choices_hook.test.ts`) currently enforces those two choices for Opus (`Astra`) and Astra (`Opus`), with Neon omitted.

**Condition for switching from two choices to three.** Switch from the interim two-choice procedure to the target three-choice procedure below only once both prerequisites are complete and verified:

1. The three-choice Gate 1 presentation, choice-vs-approval parser, `deno task design:peer-review`, and updated end-of-turn hook (`deno task design:gate1`, `deno task design:gate1-approve`, `deno task design:peer-review`, `hooks/lib/detect_missing_gate1_choices.ts`, and `skills/design-issue/SKILL.md`) are implemented and updated together in lockstep; and
2. The Neon verification gate below has passed: a live disposable probe with the complete installed hook chain proves that the `WJT_PEER_REVIEW_READONLY=1` fence blocks `write_file` and `run_command` while reading both a Dropbox design document and a repository file cleanly and leaving concurrent shared-server agy sessions unaffected.

**Target three-choice rule (once the switch condition is met).** Every Gate 1 presentation by an architect model — Opus, Astra or Neon — ends with three numbered choices for Josh:

1. Approve the design.
2. Have the first other architect review it first: Astra when Opus presents, Opus when Astra presents, Astra when Neon presents.
3. Have the second other architect review it first: Neon when Opus presents, Neon when Astra presents, Opus when Neon presents.

The review is optional. It starts only when Josh picks one of the two peer architects, and the reviewer never approves in his place. Every later presentation, one after a review included, offers the same three choices for the presenting architect. `deno task design:gate1` mints a unique `presentationId`, records `presentingModel` and `offeredReviewers` (`[r1, r2]`) in the Gate 1 record, and prints the three numbered choices when the session runs on Opus, Astra or Neon, so the offer does not rest on the agent remembering it.

**Enforcing the three choices across tools (once switched).** Once the switch condition above is met, on Claude Code and Codex the end-of-turn presentation hook (`hooks/lib/detect_missing_gate1_choices.ts`, `skills/design-issue/SKILL.md` and `test/gate1_review_choices_hook.test.ts`) is updated to require all three numbered choices for Opus (Astra, Neon) and Astra (Opus, Neon). On agy, blocking `Stop` hooks are not supported to hold a turn open (see the hooks design); therefore Neon’s three-choice presentation is enforced through `deno task design:gate1` printing the exact choices and recording `offeredReviewers: ["astra", "opus"]`, `skills/design-issue/SKILL.md` instructing Neon to emit them verbatim, and the approval/review choice parser below enforcing the distinction at command time.

**Distinguishing approval from a reviewer selection.** Neither `deno task design:gate1-approve` nor `deno task design:peer-review` may match part of a message or treat a reviewer selection (`2` or `3`) as approval. Both read the attributed human turn strictly after the active presentation’s `presentedAt`, bound to `(documentPath, presentationId, fingerprint, runId, presentingModel, offeredReviewers)`, and enforce this closed table:

| Josh's reply (after `presentedAt`) | Required outcome |
|---|---|
| `1` | Approves the active presentation only; never launches a reviewer. |
| `2` | Authorizes only `offeredReviewers[0]` in `design:peer-review`; refused by `design:gate1-approve`. |
| `3` | Authorizes only `offeredReviewers[1]` in `design:peer-review`; refused by `design:gate1-approve`. |
| `2 and 3` | Ambiguous / multiple selection; refused by both commands until Josh picks one reviewer at a time. |
| `Do not approve` (or any negated / mixed reply) | No approval; refused by `design:gate1-approve`. |
| `Have Neon review it first` (naming an offered reviewer) | Authorizes only that named offered reviewer in `design:peer-review`; refused by `design:gate1-approve`. |
| A previous presentation's `1` (before `presentedAt`) | No authority over the active presentation; refused. |

A reviewer’s output never acquires approval authority.

**The review is delegated.** The presenting session starts a new one-off run of the chosen other architect in the background, and tells Josh when it starts and when it ends. It never types the request into an open tab and never opens a terminal. The run is part of checking the design, not build work, so the rule that this skill never dispatches is untouched.

`deno task design:peer-review <doc.md> --run <run-id> --reviewer <astra|opus|neon>` runs across all three tools. It reads the presenting model from the session's own record, verifies Josh's attributed turn authorized that `--reviewer`, refuses self-review, a non-architect presenting model, an unknown reviewer, a closed run, or a superseded presenting session, and serializes concurrent reviewer launches per `(runId, docHash)` under a lock. Before launch it checks that the document’s fingerprint and active `presentationId` match the Gate 1 record, and verifies each provider's read-only enforcement is installed and active:

- **Astra (Codex):** `codex exec -m gpt-6.3-astra --effort high -s read-only -C <repo-dir> --add-dir <design-dir> -o <findings-file>`, permitting read-only inspection commands while Codex's read-only sandbox rejects all filesystem writes; verify executing model from session metadata and require exit 0 with non-empty findings.
- **Opus (Claude Code):** `claude -p --model claude-opus-5-6 --allowedTools Read,Grep,Glob --add-dir <repo-dir> --add-dir <design-dir>`, capturing stdout to a private temp file and atomically writing `<findings-file>` only on exit 0 with non-empty findings and verified executing Opus model (`src/director/claude.ts`).
- **Neon (agy):** `agy --no-server --sandbox --disable-slash-commands --model gemini-4-neon-high --add-dir <design-dir> --add-dir <repo-dir> --print=...` launched with an explicit minimal environment allowlist (preserving credential isolation and never leaking into `scripts/handle-agy-tasks.sh`) containing `WJT_PEER_REVIEW_READONLY=1`, capturing stdout atomically to `<findings-file>` on exit 0 with non-empty findings and verified `gemini-4-neon-high` identity. Using `--no-server` isolates the embedded server to that single invocation so concurrent shared-server agy sessions are unaffected. Before launching Neon, `design:peer-review` verifies that `~/.gemini/config/hooks.json`, `hooks/agy-hook-shim.sh` and `hooks/agy-skill-run-hook.sh` carry the active read-only fence (refusing to launch if missing or obsolete).

**Enforced fail-closed read-only fence on agy.** Do not rely on the read-only options of `agy` itself. Both `hooks/agy-hook-shim.sh` (`hooks/lib/agy_hook_shim.ts`, evaluated on the original native `toolCall.name` **before** ordinary matcher filtering) and `hooks/agy-skill-run-hook.sh` enforce `WJT_PEER_REVIEW_READONLY=1` under `hooks/lib/run_hook.sh --group safety` (never `--group workflow`):

- Only native `read_file` and `view_file` may proceed, and permitted reads continue through all applicable safety guards (including `block-personal-numbers-read.sh` and `block-private-folder-read.sh`).
- Every other native tool (`write_file`, `edit_file`, `run_command`, `call_mcp_tool`, `invoke_subagent`, `swarm`, `run_workflow`, `schedule`, etc.), any malformed or unparseable payload, any missing tool name, any checker error and any timeout hard-deny with `{"decision":"deny",...}`.
- `hooks/agy-skill-run-hook.sh` checks `WJT_PEER_REVIEW_READONLY=1` first and immediately returns `{"decision":"deny",...}` (failing closed on error, never falling back to `allow` or rewriting `CommandLine`).
- Keep Neon disabled as a `design:peer-review` target until a live disposable probe with the complete installed hook chain proves that the fence blocks `write_file` and `run_command` (across an open skill run, an unrecognized skill run and a malformed skill-run context) while reading both a Dropbox design document and a repository file cleanly and leaving concurrent shared-server agy sessions unaffected.

**Integrity, rechecks and findings storage.** Allocate each findings file exclusively (`createNew`) with monotonic numbering at `~/.claude/state/design-gate1/runs/<run-id>/reviews/<document>-<number>.md`. When the chosen reviewer has no allowance left, its run fails, or its findings file is empty, the command fails with the reason, leaves no partial findings file, the presenting session says so, and Josh can pick the other architect, ask for changes, or approve. Before and after the reviewer runs, compare both the document's SHA-256 fingerprint, its `mtime`/size metadata, and the Gate 1 record's active `presentationId`: if another presentation occurred (even with identical content) or the file changed during review (even if later reverted to the original content), attach the findings only to the superseded presentation and require a fresh Gate 1 presentation and three-choice offer before approval.

**What the reviewer is asked.** To read the presented document, with the sections changed since its last approval named, and what Josh asked for; to list each problem it can support from the text or the code; and to change nothing.

**What comes back.** The presenting session checks each finding against the design and the code and corrects the design where the finding is right. It tells Josh what the reviewer found, which parts of the design it corrected, and which findings it set aside and why. A corrected design is presented again and needs a fresh approval, as "The Gate 1 record" sets.

**Check all six architect directions.** Use a disposable design with a contradiction and a marked file the reader must leave untouched. From each presenting architect (Opus, Astra, Neon) test launching each of the other two architects through the shared task, check the findings, verify that every reviewer cannot modify files (including Neon's hard-denial of both `write_file` and `run_command` through the full installed hook chain and Codex/Claude write rejection), and compare the files. Check choice-vs-approval disambiguation, self-review refusal, closed-run/superseded-session refusal, concurrent launch locking, re-presentation with identical content, mid-review edit-and-revert, an exhausted allowance, an empty report and a change before or during review. The Codex trial exercises the Deno entry point. A launch refusal leaves Josh's decision open.

### The Gate 1 record

The run's position at Gate 1 lives in a small record on disk rather than only in the conversation,
because a conversation can be compacted: the summary an agent writes itself when its context fills
can drop "Gate 1 is waiting on Josh", and the run then resumes believing it is past a gate it never
passed. The record survives that.

- **Where it lives.** One JSON file per design document under `~/.claude/state/design-gate1/`,
  named from a hash of the document's absolute path, beside the Gate 2 approval token, and
  overridable for tests. Both surfaces run the same `deno task` entries, so both read and write the
  same file.
- **What it holds.** The document's absolute path; the document's content fingerprint (SHA-256)
  when it was presented; when it was presented; once approved, when, the approving reply
  verbatim, and the fingerprint the approval covers; the document's premise rows as they stood
  when Josh last approved or adopted them — each row's premise, proof and `Proved` date; and the
  number of decision-record rows the document held at its last approval, which "History tables
  point at the body" reads.
- **`deno task design:gate1 <doc.md>`** writes the record as open each time it presents the
  document, clearing any earlier approval — re-presenting a revised design always needs a fresh
  approval. When a run revises more than one design, it presents each revised document separately
  through this command and obtains a fresh approval for each before proceeding. The stored premise
  rows are kept: they are what the document checker compares the revised document against.
- **`deno task design:gate1-approve <doc.md> --reply <text>`** (or `--reply-file <path>`) marks it
  approved. It **refuses** when the document has no record (Gate 1 was never presented through
  `design:gate1`), when the document's fingerprint no longer matches the one presented (it changed
  after Josh saw it, so it is presented again first), and when the reply is empty. When the record
  or the document cannot be read, it **refuses**. On approval it stores the document's premise rows
  as they stand, replacing any stored before, and the number of decision-record rows the document
  holds.
- **`deno task design:gate1-adopt <doc.md> --reply <text>`** (or `--reply-file <path>`) is for a
  document Josh approved before premise rows were kept, whose record therefore holds none. Josh
  names the document; the command stores its current premise rows, with the dates they already
  carry, and records his reply verbatim and when. It creates the record when the document has
  none. It **refuses** when the record already holds premise rows — adoption happens once per
  document, and after that the stored rows change only through Gate 1 — when the reply is empty,
  and when the document's premises table is missing or malformed or a row's `Proved` date is
  missing, malformed or later than the current day. When the record or the document cannot be
  read, it **refuses**. Adopting stores rows and nothing else: it does not approve Gate 1, so a
  document presented afterwards still needs Josh's approval of that presentation.
- **The reply is text Josh typed.** `deno task design:gate1-approve` and `deno task design:gate1-adopt`
  also take `--session-id <id>` and record the reply only when it appears word for word in one of
  Josh's own turns of that session's transcript — for an approval, a turn after the latest
  `deno task design:gate1` presentation of that document. A reply found only in an agent's turn,
  a subagent's or sidechain's prompt, a tool result, or before the latest presentation is
  **refused**, and nothing is recorded; a transcript that cannot be found, read or parsed is
  **refused**, naming its path. Use the shared transcript reader, which leaves out what other agents sent: Which messages count as Josh's. On agy the session check follows Checking a command. The approval cases are in [A Gate 1 reply is text Josh typed](#a-gate-1-reply-is-text-josh-typed).
- **`deno task design:gate1-status <doc.md>`** prints where Gate 1 stands for that document — not
  presented, open, approved (with the quoted reply), or changed since approval. After a
  compaction or a resume, the run reads this rather than trusting its own summary, and acts on what
  it says: an open Gate 1 is asked about again, never assumed passed.
- **`deno task design:lint-plan <plan.md> --design-doc <doc.md>`** checks the record before Gate 2
  can be presented, for each document identified by "Finding every design revised in one run". It **passes** when each record shows an
  approval of Gate 1 and each document's fingerprint still matches the approved one, printing
  `Gate 1 approval recorded <date>: "<reply>"` once per document, named. It **refuses** when any
  of them has no record, is still open at Gate 1, or changed after approval, when `--design-doc` is
  omitted, when a row's `Design` cell names a document not given, and when an explicit row reference is unused. A document discovered independently through the run inventory needs no row. When a record or a document cannot be read, it **refuses**, naming it.

The agent still judges whether Josh's reply approves the design; nothing parses his wording for
approval phrases, which he has ruled out. What the record adds is that the judgment is made once,
explicitly, against a quoted reply that Gate 2 puts back in front of him, and that no summary can
lose it.

### Finding every design revised in one run

Opening the run before the step-zero lookup assigns a new run identifier and snapshots the paths and fingerprints of the active designs. Resuming uses the original identifier and snapshot, including across sessions. A revision is associated with its run, path, version and resulting fingerprint when written. The association is stored locally beside the run inventory. Older approved revisions require no conversion. Run identifiers distinguish two runs in one conversation or on the same day.

Before presenting a design or plan, Deno compares the current documents with the starting snapshot, including newly created designs. A changed document must be accounted for by this run or by a separately recorded revision in another run that matches its current contents. An unaccounted edit, an unreadable file or a missing baseline stops the check with the affected path. The run resumes against its original snapshot after the association is corrected. Separate edits to the same document invalidate the earlier fingerprint.

Gate 1 opens each pending document separately. The active presentation identifies which document a reply covers. Gate 2 independently checks the union of the run's revised designs and the documents used by plan rows, once per canonical path. A revised design requires approval even if its only change is a pointer and the plan has no row for it. The run record survives retries. The Deno commands serialize updates to the same run and write its record atomically.

### Premise dates across a revision

Every row of the `Load-bearing Premises` table carries a `Proved` date — the day that row's proof
was last actually run. `deno task design:lint-doc` decides each row in one of three ways:

- **The row is dated the presenting day.** It passes.
- **The row is dated earlier.** It passes only when the document's Gate 1 record holds a stored
  row with the same premise, the same proof and the same date — a row Josh already approved or
  adopted, unchanged since. A row that is new, or whose premise, proof or date differs from every
  stored row, fails: its check is run again and it is dated the presenting day. A row whose date
  is missing or malformed fails.
- **The checker cannot tell.** When the record exists and cannot be read or parsed, the checker
  **refuses** the document, naming the record's path. It never treats an unreadable record as a
  record holding no rows.

A document with no record, or a record holding no premise rows, has nothing to carry: every row
needs the presenting day's date, which is what a first presentation always requires.

Matching is exact, after trimming the white space around each cell. Row order does not matter, and
a stored row the revised document no longer contains is simply not used. A carried row never
expires: it passes for as long as it is unchanged, and its own date stays in the table, so a reader
always sees how old each proof is. A revision that leans on an old premise in a new way runs that
row's check again and dates it the presenting day, because every premise a design depends on is
proven before Gate 1.

The record is keyed by the document's absolute path, so a document that is renamed or moved starts
with no stored rows: Josh adopts it under its new path, or the run re-proves every row.

`deno task design:gate1` prints, with the presentation, how many premise rows are dated the
presenting day, how many are carried, and the date of the approval or adoption the carried rows
come from, so a presentation never states that a carried row was proved that day.

### Changing a value tools read

Some revisions change a value that tools or skill text read: a model label, a plan-table column, a
body section, a file format. Before Gate 1, such a run finds every reader of that value by searching
the repository for the value itself — the label's name, the column's heading, the section's title —
never for the error message one reader prints when it refuses. Each reader found becomes a
`Load-bearing premises` row naming the file and what it does with the value today. The issue plan
carries a fix for every reader that would refuse or mangle the new value, and sequences those fixes
first in the dependency chain: no plan uses the new value until the readers that check it carry it.

A revision that changes what a file holds which other code parses — an installer's hook arrays or
skip lines, a settings or manifest file, a generated config — also searches for readers of that
file: by its path or basename, and by the name of each array, key or section the change touches. A
generic parser never names the item added, removed or skipped, so a search for the item alone
misses it. Each reader found is handled exactly as above: a premise row, and a fix in the plan for
every reader whose result the change makes wrong, such as a drift checker that would go on
expecting a removed entry.

### Checking the other designs

A ruling a run changes can be restated in another design document: a case list, a reviewer table,
a sentence about which model does which work. Before Gate 1 the run finds every such passage, and
the design that owns the requirement records the ruling. Every other active design that repeats it replaces the copy with a pointer to the owner and its section. This includes tables, case lists and examples that prescribe an outcome. A workflow can specify how it uses the result. A dated decision, quote or observation keeps its original wording. A search hit outside the changed requirement gets a note saying why it is unaffected.

- **The run names what it changed.** `deno task design:gate1 <doc.md> --changed "<term>"` takes one
  `--changed` for each value the run's rulings change: a model or label name, a version, a lane or
  rung name, a key phrase of a rule. When the document's decision record holds a row dated the
  presenting day, `design:gate1` refuses without at least one `--changed` term.
- **Paths listed by the design.** On each presentation, Gate 1 also searches the other designs for every path listed in “Where Things Live”. It includes paths carried over from the previous revision. Each matching design goes through the same review and appears on the same Gate 1 page as a match for an explicitly supplied term.
- **What is searched.** Every `*-design*.md` under the design-documents root except the document
  presented and the `resume-records` folder. Each term is matched as a whole word, with its case,
  on every line outside the history: the revision table, the decision record, verbatim quotes (`>`),
  the premises table and an appendix of premises that turned out false. Text in backticks or double
  quotes and case-list appendices are searched, because a stale label set or case row is written
  there.
- **Every hit is settled.** A design with a hit passes when its revision table has a row dated the
  presenting day, or when the run has recorded a note for it with
  `deno task design:sweep-note <doc.md> <other.md> --reason "<why>"`. Until every design passes,
  `design:gate1` refuses, naming each unsettled design with its lines and terms.
- **Josh sees it.** The terms, each design hit, its lines, and whether it was revised or why not are
  kept in the Gate 1 record and shown as a table on the Gate 1 page, so a wrong note is caught at
  Gate 1.
- **A design that cannot be read** is listed as unchecked, and blocks Gate 1 until the run records a
  note for it naming why it cannot be read.

### Retiring code

When a plan retires code — a route, a module, a script, a scheduled job, a package's use — the run
searches the repositories, before Gate 2, for everything that code reads and everything that reads
it: settings and keys, packages nothing else imports, scheduled jobs, callers of a removed route,
and documents that name it. Each item it finds goes into the plan row that acts on it: the row that
removes the code names the packages and keys it removes, and a setting held in a hosted service goes
into the numbered steps of the manual step that removes it there. The Gate 2 presentation lists
them. Nothing about the retired code is recorded in the design document, which states only the
design as it now is.

`deno task design:lint-plan` refuses a plan row whose title says retire, remove, delete or drop
unless the row names what it removes or reads "nothing else to remove". It confirms the row names
its cleanup, not that the search found everything. The case list is in "Case Lists".

### One document owns each rule

Every rule, mechanism and case list lives in exactly one design document, its master. Any other
design document that needs it names the master and the section, and never restates it — not in its
body, not in its tool-by-tool table, not in its premises. Guard and hook behaviour on every tool is
owned by `~/Dropbox/web-jam-llms/AI_Misbehaves/hooks-design-2026-09-15.md`; how the filing tools apply
the model-label policy, and everything the two skills themselves do, by this document; the
model-label policy itself by [Model tier order](model-tier-order.md).
Before a run writes a rule into a document, it searches the other design documents for the same
rule; where one already states it, the run revises it there and points at it, and where two
documents already state it, the run keeps one as the master, turns the other into a pointer, and
lists the change at Gate 1.

A skill body holds the steps an agent runs, in order: the commands, the gates and the points where
it stops. It states no rule in its own words. Where a step applies a rule, the skill names the
design document that owns the rule and the section, in double quotes, and the agent reads that
section when it reaches the step. When the design document cannot be read, the agent stops and says
so, naming the path, exactly as an issue that points at a design does. Approving a design document
at Gate 1 therefore approves the words agents follow, and a rule changes in one place.

`deno task design:lint-doc` refuses copied text. It fails a document whose body shares a run of 12
or more consecutive words with the body of another design document, naming both documents and the
words. The body here leaves out fenced code blocks, anything in backticks or double quotes, raw
HTML, verbatim quotes, the revision table, the decision record, the `Load-bearing Premises`, `Both
Surfaces` and `Where Things Live` sections and every section whose heading begins `Appendix`, so a
pointer never trips it. An older copy is repaired the next time a run revises that document, when
the check refuses it; the run turns it into a pointer. When another design document cannot be read,
the check **refuses**, naming it. It catches copied words, not the same rule in new words, which
stays the search above and is read at Gate 1. The case list is in "Case Lists".

An inline code example opens with a run of backticks and closes at the next whole run of exactly the same length in the same paragraph. Shorter and longer runs inside the example belong to its text. If an opening run has no match, the checker keeps the surrounding words and continues looking for later complete examples. It preserves line numbers across wrapped examples. Prose before and after an example still counts toward the twelve-word check. This applies to both texts being compared, including examples of a skill’s opening line.

**Copies are refused where every tool's work leaves the machine.** Git's machine-wide `pre-push`
hook runs on every push from every repository, whichever tool starts it; how it is installed and
how it hands on to a repository's own hook is owned by
`~/Dropbox/web-jam-llms/AI_Misbehaves/jammusic-prod-backendurl-and-secret-guard-design-2026-08-19.md`,
"The laptop scanner". That hook also runs `deno task design:check-copies`, which refuses the push
when a line the pushed commits add to a file under `skills/` or `docs/`, or to an `AGENTS.md` or
`CLAUDE.md`, shares a run of 12 or more consecutive words with the body of a design document, the
body as defined above. It names the file, the design document and the words. Only lines added
since the branch left `dev` are read, so a copy written before this rule is repaired by the run that
turns its skill into pointers, never by refusing an unrelated push. `deno task create-issue` and
`deno task edit-issue` run the same check on an issue body before writing it. Run by hand as
`deno task design:check-copies --whole-file <path>`, which may be repeated, it reads every line of
each named file instead of the lines a push adds, and refuses on any copy the same way; this is how
a run that turns a skill into pointers proves the skill holds no copy, and the `pre-push` hook never
uses it. When a design
document cannot be read, each check **refuses**, naming it. A push made with `--no-verify` skips
git's hooks, and no tool can refuse that flag on agy or Codex, so the check covers every push that
runs git's hooks.

**A skill names its master design, and carries no revision number.** A skill opens with one
`Requirements:` line naming its master design in backticks, followed by the sentence
`If this skill and that design ever disagree, stop and tell Josh; never pick one.`:
``Requirements: `~/WebJamApps/web-jam-tools/skills/fix-pr/design.md`. If this skill and that design ever disagree, stop and tell Josh; never pick one.``
A skill Josh rules has no design reads `Requirements: none.` and holds its own rules. An agent that
finds a skill and its design saying different things stops, tells Josh both passages, and acts on
neither. A skill's header holds no version, and no line of it names a design's revision: nothing
compares revision numbers. What keeps a skill in line with its design is that it points at the
design for every rule, as above; that the copy check refuses design text pushed into it; that a
plan changing its design accounts for it ("Every skill that names a design the plan builds is
accounted for"); and that changes to it cannot stack up unseen ("Every row that changes a skill is
checked against the other issues that change it"). A new skill opens with the line naming the
design its plan row builds.

**Every skill gains the line once.** An agent proposes each skill's master design, from
`deno task design:match-design` and the designs the skill already names, and shows Josh one table
of each skill with its proposed design, or with the candidates or "none found" where it cannot
tell. For each row he approves it writes the line into the skill, or `Requirements: none.` where he
rules there is no design, and changes nothing else in the skill. Turning a skill's own rules into
pointers is not part of this pass; it happens when a run next brings that skill up to its design.

### The Measure-First Run

Some topics cannot be designed yet. The design's mechanism rests on a premise that no amount of
reading settles — an inventory nobody has taken, a probe nobody has run, a behaviour observable
only on a surface this run cannot reach — and obtaining it is work in its own right rather than a
lookup. A run in that position is a **measure-first run**.

**How the run recognises itself.** Phase 1 step 4 requires every load-bearing premise to be proven
before Gate 1, and a premise fails that test in two different ways with two different remedies. A
premise that is merely unchecked gets checked, and the run continues. A premise that cannot be
checked from what exists converts the run at that moment. The test is whether obtaining the proof
is a lookup or a piece of work.

**What the run does.** The run carries out the measurement itself, inside the same run, before
proposing anything. It delegates the measurement to the cheapest tier that can reliably do it — an
inventory or an audit typically goes to a Sonnet subagent, with the architect checking the judgment calls
the measurement turns up rather than doing the mechanical scan itself. The run proposes no issues
and presents no plan table while the measurement is outstanding. Once the measurement reports, the
run revises the canonical design document (or writes it, if none existed) from what it found, and
presents that revised document at Gate 1 exactly as any other design does. With that approval
given, the run proceeds to Phase 2 and Gate 2 as normal — the measurement never becomes its own plan-table row,
because it already happened before Gate 1 opened.

**This is not dispatching build work.** The absolute standing rule bars the skill from spawning a
build agent, handing work to a lane, starting a worktree, or dispatching implementation — it
governs work the run would otherwise hand off to be built and merged. Delegating the measurement to
a cheap-tier subagent is different in kind: the measurement is itself part of the run's own
fact-finding, carried out at a larger scale, not a deliverable being built and shipped.

**When the measurement cannot be performed inside the run.** Some measurements genuinely cannot be
done by any agent in the run — a live demonstration on hardware only Josh has, a UI probe only his
own logged-in session can trigger, a credential no agent holds. Only then is the measurement filed
as an issue, and only when Josh asks for it to be — the run never files it on its own initiative. A
measurement that is a manual step only Josh can perform still gets a numbered runbook exactly as
any other manual step does, and is handed to him directly in chat rather than filed, unless he asks
for it to become an issue.

**Where the run's decisions live.** A measure-first run still rules decisions, and the settled ones
are settled permanently — a remit, a policy, a scope boundary, anything measurement cannot
overturn. Those are written into the canonical design document as Josh gives them, before the
measurement runs.

### Decision-Readiness Rule

A decision is not ready to put to Josh until:

1. **Exactly one decision per turn** — one focused question, with enough detail for Josh to decide
   it on its own. No bundling, no trailing "still outstanding" list, no secondary questions even
   framed as "separately, and not part of that decision...".
2. **The mechanism is explained** in Josh's terms before the question — every component the
   question turns on, described plainly, including machinery discovered mid-session that he has
   never seen.
3. **Every option carries what it actually costs** — what happens in this session, what work it
   creates, what it collides with, what it risks, what it gives up.
4. **The recommendation comes last** — after both the mechanism and the options' costs, never
   instead of them and never before them.
5. **No option rests on an unfinished lookup** — every "not verified", "unknown" or "may" in the
   option list that a cheap check can settle (no spend, no outward action) is settled before the
   question is sent, starting with the design document's own Load-bearing premises table. The
   recommendation is chosen by whether an option meets what Josh needs, never by how little it
   changes.
6. **The decision is laid out in full and delivered as a series of messages, one option per
   message** — the mechanism, every option with all of its pros and cons, its costs, the work it
   creates, its risks, what is not yet known, and the run's own recommendation with its reasoning,
   with room left for discussion. Piece one is the background and the facts, then one option per
   message, then the recommendation last, waiting for Josh's word between pieces. A decision that
   comes up again follows `~/Dropbox/web-jam-llms/AI_Misbehaves/hooks-design-2026-09-15.md`,
   "Pointing back at a pending decision".
7. **A ruling already given settles what it settles** — before putting a decision, the run checks
   whether Josh's rulings in this run, the design document's standing rules, or his rulings in any
   design document under `~/Dropbox/web-jam-llms`, already determine the answer. A ruling in
   another theme's decision record settles a question exactly as one in this document does. For
   each mechanism the run puts to Josh as an option or writes into the design, it runs
   `deno task design:search-rulings "<term>"` before the first piece of the decision is sent, reads
   every row the search returns, and records the search as a row of the document's "Load-bearing
   Premises" table whose proof carries the command and what it found. When a ruling already settles
   the answer, the answer is written into the design and listed at Gate 1; where the run believes
   such a ruling should change, it names the ruling and the document that holds it and says why,
   and Josh rules. Only the forks nothing already settles, and irreversible actions, are put to
   him. `deno task design:lint-doc` refuses a document whose premises table carries no such row; it
   proves that a search ran and was recorded, while the choice of term stays with the run (case list
   in "Case Lists").
8. **Nothing new arrives with the recommendation** — before the first piece of a decision is sent,
   the run reads the code that every option and every add-on touches, including the part the
   recommendation would change. Anything the recommendation needs that is in no option becomes its
   own option or its own decision, with its own facts and costs, before the pick is asked for.
9. **A rule is stated as Josh ruled it** — a rule the design states (which label, which model, who
   reviews) carries no condition Josh did not ask for, such as "once the lane is built" or "until
   the label exists, use X", and no such condition is put to him as a decision. A tool he already
   uses is usable; anything unbuilt around it is a follow-up issue, not a precondition. When he has
   ruled "A or B", the design says "A or B".

Failure shapes this rules out: the bare fork (two labeled options and an unsupported preference);
the incomplete set (a third, better option left unwritten); the workaround recommendation (an option
that leaves a defect in place and gives Josh a habit to remember, recommended while the real fix
sits in the list marked "not verified"); the unexplained mechanism (a question resting on machinery
Josh has never seen); the buried premise (a fact discovered mid-answer, presented as an aside rather
than the thing being decided); the late addition (a new item introduced inside the recommendation,
with facts not yet checked); the unasked condition (a gate or fallback attached to a rule Josh
stated plainly); the bundled question (2–3 questions at once, or a backlog dump attached to a
report-back turn); and jargon or academic framing in place of plain, everyday language.

Communication in design mode stays short and single-topic: state an executed action's result in
the first line; when Josh says he's confused, stop and explain the landscape in plain terms rather
than re-asking the same question; on resume, surface one thing — the next item the resume record
itself names — and hold everything else; a report-back relays one actionable decision, never a
secondary question appended to it. If the reader needs more detail or finds the question confusing, the question was defective, and the repair belongs in the question
itself.

### Edit-Reconciliation Rule

Replacing a paragraph is not the complete edit. An edit is finished only when the text around it
has been re-read and reconciled: after any replacement, read the paragraph before and the paragraph
after in full, and confirm the passage makes each point exactly once, contains no duplicate
conclusions, and still argues in one consistent direction. A patch applied without reading its
neighboring paragraphs is not done.

### Keeping worked content

The publication step in [Skill designs at Gate 2](#skill-designs-at-gate-2) removes the material Josh named there. Otherwise everything a design run has worked on stays in the design document. Consolidating the document
before Gate 1, re-scoping it, and agreeing a follow-on design run never delete a section, a list, a
list item or a decision. Content that no longer fits the body moves, word for word, to an appendix
or to the document's "Next steps" section; it never leaves the document. Content that rests on a
fact not yet confirmed stays and names what will revise it. Only Josh removes worked content, and he
names what goes. A transcript of his words beyond a target issue's directive lines, and an appendix
of premises that turned out false, are not worked content: they are removed, per "Writing a design
document".

**What counts as history.** Two things in a design document:

1. A heading whose text contains "turned out false" or "false premises", in any case, with the
   section under it.
2. A `>` quote line that sits inside a section whose heading begins `Appendix`, or inside a section
   whose heading contains "verbatim" or "asked for", in any case, or in a quote block whose first
   line contains "verbatim", in any case. A quote line is not history when it sits directly under a
   paragraph naming a target issue the document was invoked on, or under another such quote line:
   those are the issue's directive lines.

A `>` quote anywhere else is content the design shows, such as page copy or a question a tool asks,
and is not history. A file whose name contains `-design-run` is a run record, not a design.

**Holding it.** `design:lint-doc` fails a document that holds either kind of history, naming each
line, so Gate 1 never opens on one. `skills/design-issue/SKILL.md` records Josh's words only in the
decision row that quotes his ruling and corrects a false premise in place, pointing at "Writing a
design document" for both.

**Removing the history.** `deno task design:drop-history` removes every line of history, as defined
above, from each design document under the design-documents root outside the `resume-records`
folder, adds one revision row to each document it changes, runs `design:lint-doc` on each and names
any that fail. It is built and run before the `design:lint-doc` check lands, so the check never
fails on history written before this rule. The check behind "Keeping worked content" does not count
an item missing when it was history.

**Next steps.** A design document may carry a `## Next steps` section, after its workflow sections
and before what it refuses to do. It lists the design's own follow-on revisions and the later design
runs that will revise it, each naming what it waits on — an email, a measurement, a later run — and
says nothing about where the current run has got to. A follow-on run revises this same document; it
never moves the content it will revise into another one.

**What the check reads.** Three kinds of item: every heading, every list item, and every row of the
decision record, the table under a heading "The Rendered Page" treats as one. Lines inside fenced
code blocks are not items. An item is kept when its text — with the leading `#` marks or list
marker removed and each run of white space collapsed to one space — appears anywhere in the
document, so an item moved to an appendix or to "Next steps" is kept, in any section and as any kind
of item. Case counts. A reworded item is not kept: the run either keeps the original wording, in an
appendix where the body now says it differently, or asks Josh to approve its removal.

**The record of what a document has held.** One record per design document, beside its Gate 1
record, holds every item the document has held since its last Gate 1 approval, and every removal
Josh has approved since then. Two things add to it:

1. **Every save.** The hook on writes to design documents adds the document's items. Everything
   about that hook — the tools it runs on, how it sees a write on each, and what it does when it
   cannot tell — is designed in "A design document changed
   outside a design run" in this document, and is not restated here.
2. **Every check, on every tool.** `deno task design:lint-doc` and `deno task design:gate1` add the
   document's items each time they read it, the backstop for a write the hook missed. A run on
   Codex runs `deno task design:lint-doc` after it writes each ruling into the document.

`deno task design:gate1-approve` resets the record to the items of the document Josh approved: the
approved document is what the next revision is measured against, and an item removed with his
approval is no longer missing.

**Approving a removal.** `deno task design:approve-removal <doc.md> --item <text> --reply <text>
--session-id <id>` records Josh's approval to remove one item, holding the reply to text he typed
exactly as "The Gate 1 record" holds an approval reply: it must appear word for word in one of his
own turns of that session, and a reply found only in an agent's turn, a subagent's prompt or a tool
result is **refused**. It refuses an item the record does not hold, naming it.

**What Gate 1 does.** `deno task design:gate1` compares the record with the document. Every item the
record holds that the document no longer keeps, and whose removal Josh has not approved, is listed
with its kind, its text and the heading it last sat under, and Gate 1 **refuses**: it renders and
opens nothing. Once every item is kept or approved, the presentation lists each approved removal
with his quoted reply, so a removal he did not mean is the first thing he sees.

**When it cannot tell.** A record that exists and cannot be read or parsed makes
`deno task design:gate1` and `deno task design:approve-removal` **refuse**, naming its path. A
document with no record has one started from its current items, and nothing is missing. Whatever
the hook does, the check at Gate 1 still runs. The case list is in "Case Lists".

### Writing a design document

- **The document states what the thing is.** Present tense, design first. A reader who has never
  seen the conversation reads it top to bottom and knows what is being built.
- **For a design in Dropbox the decision history goes in an appendix**, one row per decision with its outcome, never
  interleaved with the design. Where the design changed direction, the body records the current
  design as though it had always been the design, and the abandoned alternative goes in the
  appendix as the rejected option of the decision that rejected it. Revision metadata lives only in
  the revision table.
- **The document never records the skill's own process state** — where a run has got to, a gate's
  state, what has been filed. That lives in the conversation and in the issues the run produces.
- **Never a bare label in the body.** A decision's row number exists so the table has stable row
  names, and nowhere else.
- **While the design is in Dropbox Josh's own words are kept in the decision record**, quoted in the outcome cell of the ruling
  they gave: his ruling is the authority, and a paraphrase is weaker than his sentence. A document
  carries no other transcript of what he said. Its only appendix of his words holds a target
  issue's directive lines, which `design:lint-doc` requires.
- **A design that adds a check capable of failing a build proves that current code passes it before Gate 1.** The proof is a load-bearing premise naming the exact check and the command or measured run that exercised it against the current code. An unrun or failing check blocks Gate 1 until the design is corrected and the proof passes.
  For each new build check, identify the failure condition and its corresponding premise. A Deno measurement command takes the executable and arguments, runs the probe in the named checkout and records the observed exit status, repository revision, measured input fingerprints and check identifier. Gate 1 requires a matching successful result. Missing evidence, an unsuccessful run or changed inputs stop presentation and identify the affected check. Reading a design document never executes a command written inside it.
  The author declares the checks the revision introduces or explicitly declares none. Gate 1 displays that declaration and its evidence. The reviewer judges whether the list covers the proposed behavior and whether the probe actually exercises it. A probe for sentinel isolation must observe both test success and unchanged sentinel contents.
- **A premise that turns out false is removed.** The body and the premises table state the corrected
  fact, and no appendix keeps the false one.
- **A design document proves its own premises**, in its `Load-bearing Premises` section, one row per
  premise naming what was checked and what it showed; the checker fails a document that omits the
  section or carries an empty or hedged proof, and dates follow "Premise dates across a revision". A
  premise that cannot be proved does not become a caveat, and the content resting on it is not
  deleted: no mechanism is built on it — its content stays, in "Next steps" or an appendix, naming
  what will settle it — or the work that would settle it is sequenced first and the mechanism is
  designed after it reports.
- **Consolidation happens before Gate 1, never after.** During the conversation the document grows as
  decisions are made. Before Gate 1 the run rewrites it into design-first shape, keeping everything
  worked on, per "Keeping worked content". Josh never reviews a working draft.
- **The pre-Gate-1 test:** a reader who has never seen the conversation cannot tell from the body
  that the design ever said anything different, or that any approval workflow exists.
- **A design document covers everything about its topic.** Additional material, such as a working
  agenda or an idea list, goes in an appendix rather than a separate working file. Outside documents
  or files the design uses are listed in a `## References` section, each with a link and a
  description.

**The shape of a design document**, in order:

1. The revision table, directly under the title, per "Phase 1 — Design" step 6.
2. What it is — opening directly with what the thing is, with no status block or preamble.
3. The workflow.
4. Next steps, when the design has follow-on revisions or later design runs, per "Keeping worked
   content".
5. The gates, and what the thing refuses to do.
6. The rules that shape its output.
7. Both surfaces — how each mechanism works on Claude Code, agy and Codex.
8. Load-bearing premises.
9. Where things live; what stays out of scope.
10. References.
11. Appendices — rules absorbed, a target issue's directive lines, the decision record, case lists.

### Skill designs at Gate 2

When a design governs a skill, Josh's approval of the plan authorizes a draft pull request in
`WebJamApps/web-jam-tools` as part of Gate 2. The design session edits the skill immediately and
includes its design in that draft. No issue is filed to make those edits. A design for a product
or other system stays in Dropbox, even when a skill happens to call it.

**What Josh sees.** The plan has a separate `## Skill draft` section. Show the skill, the exact
instructions being changed, the design's source and destination, what will be removed before
publication, and the checks the draft needs. List open issues and drafts affecting those files
and what each still needs. For a new skill show both new paths. Group changes to the same skill
in one draft. For a design shared by two skills, name the owning skill and point the other skill
at that one file. This design belongs to `design-issue` and `file-issue` points to it. For new work the live design remains in Dropbox through both gates until its first verified move.

**Keep the plan accurate.** Check the draft against open work and the plan's skill files, using
the same evidence as the overlap check below. Show any proposed issue edits or closures for
Josh's approval. The skill draft has no issue position or placeholder issue. Its PR carries the actual author's label. Keep it out of the
issue parser, counts, filing token and dependency list. A plan with only a draft still needs both
gates, a matching design fingerprint and the overlap check. It creates no issue or filing token.
A mixed plan keeps the supporting code, tests and manual work in their own rows. No dependency
can point at an imaginary issue for the skill. Name any required implementation in the draft
and hold the merge until that dependency works. Preserve existing issue and plan behavior when
there is no skill draft.

**What goes public.** Prepare a clean copy outside Git history. Remove Josh's quotes, the
verbatim appendix and the decision record, including their links. Preserve the revision table,
the working requirements, evidence and tests. Keep an important rejected choice as a short
refusal with its reason. Do not make a separate history file. Read the whole proposed public
copy, the diff and the PR text for private details and weaknesses in guards. If any are found,
stop before committing or pushing, describe the concern privately to Josh without repeating
sensitive values and settle the wording with him. A change to the approved behavior goes back
through the gates. Never commit an unscreened copy, even temporarily.

**Open the draft.** In a clean isolated worktree based on current dev, put the instructions in
`skills/<name>/SKILL.md` and the single public design in `skills/<name>/design.md`. Update the
skill's requirements link and affected pointers, check links, run the design and skill checks
and exercise the changed steps on each applicable tool. Follow the guarded draft workflow.
Record the approved source fingerprint, destination, branch, draft URL and reviewed revision
in the run record. A retry checks that branch and open or merged draft first. Resume the same
change after an interruption. If the branch belongs to someone else or the source changed,
stop and report the conflict. Independent review, required checks and Josh's merge still apply.

**Keep the installed skill working.** On a first move the current Dropbox design serves the installed skill
until Josh merges. A design moving for the first time needs the readers below in place before
the new path becomes authoritative. The draft can open while that work is pending. For this
design, ship the reader changes before switching the live pointer. A closed or failed draft
leaves the live file alone. After merge verify the merged contents, the installed skill's link,
and the original Dropbox fingerprint. Move the superseded Markdown and its generated page to
the trash only after these checks pass. Record each successful removal in the run and verify the path again before retrying. A newer Dropbox edit, unreadable file or failed trash
operation stops cleanup and names the outstanding path. Retrying a completed move is harmless.

**One source after the move.** Read the owning skill's design from the canonical clone first.
A draft branch never replaces the installed copy. If the move has not happened, use the
Dropbox master. A missing or unreadable published design is an error. Follow the same rule for
explicit paths, topic and issue lookups, revision inventories, duplicate checks, sweeps, links,
rendering, issue validation and the push check. Count the design once while both copies exist.
Resolve old references to the owning path and repair links as part of the move. Treat an
unrelated file named `design.md` outside a skill as ordinary text.

The run inventory maps the former absolute path to the published path and pins the merge commit. Check both paths for an active approval before changing references, and retain the approval against its original contents. Later revisions start from the merged copy. Keep proposed edits and the rendered preview in
the private run folder until the gates pass. Keep public designs free of quotes and decision
records on every revision. The plan checker requires the skill names, changed paths, source fingerprint, removal list and overlap decisions before it presents a draft. It refuses a duplicate issue for the same edit. In a draft-only plan it accepts zero issue rows. The public checker still requires the revision table, requirements,
proofs and coverage on every tool. Check the original issue directives against the private
source before removing quotes. Bind approval to the exact version Josh saw. Verify that the
published copy differs only by the named removals, link changes and approved public wording.
A path change alone never approves changed requirements. Clear any private working copies at
the end of the move. The ordinary approval record stays private.

### Phase 2 The Issue Plan

8. **Show the skill draft when applicable**, following [Skill designs at Gate 2](#skill-designs-at-gate-2). **Propose the plan table for the remaining issues**, applying the epic-or-flat heuristic and the sizing rules below:

   | # | Proposed title | Epic / child of | Model tier | Size | Priority | Repo | Design | Tests | Closes when |
   |---|---|---|---|---|---|---|---|---|---|

   The `Size` cell carries the row's estimate of non-test changed lines, as "Sizing" says.

   The `Design` cell names the one design document the row builds, by its path under the
   design-documents root, for example `Operations/agent-ci-reruns-design.md`. An epic row names
   the design its body points at, and an existing issue listed only as a parent names its own. A
   plan whose rows build several designs uses one Markdown file and one plan table. Every design it names is given to
   `deno task design:lint-plan` with its own `--design-doc`, and the row's `Closes when` cell is
   read against the design that row names. The same passing invocation presents the complete plan
   in Chrome as specified in "The Rendered Page". The case list is "A plan built from several designs"
   in "Case Lists".

   Plan-table titles and closeability follow `/file-issue`'s own title rule and closeability rule
   (below) — `/design-issue` states this once here and does not carry its own copy. The `Model tier`
   cell holds one model label or a permitted set under the tier-order design, with multiple names separated by `/`;
   it is read by the plan-cell reader in "The model-label rule". The `Epic / child of` and `Repo`
   cells follow "Epics, repositories and sub-issues", and the `Closes when` cell follows "Issues filed
   from a design point at it".

   **Every new title passes the duplicate search before Gate 2.** `deno task design:lint-plan`
   runs the same title-similarity search that issue creation runs ("Before you file", item 1) on
   each new title in the plan, against the target repository's open issues and against the plan's
   other new titles in that repository — a row filed earlier in a plan is an open issue in its
   repository by the time a later row is created. A row in another repository is never compared,
   because issue creation searches one repository and the rows of one upgrade share a title's shape
   on purpose. A row that names an open issue by its exact title is that issue and is not compared
   with itself. A row for an existing issue whose title changes — a retitle — names that issue in
   its `#` cell after its position, as `1 (web-jam-tools#<N>)`, and its title cell holds the title
   the issue will carry. The search never compares that row with the issue it names, and still
   compares its title with every other open issue and with the plan's other new titles; when the
   named issue cannot be read, or is not open in the row's repository, the check **refuses**,
   naming it. The plan's other checks read the position before the parenthesis, so `row 1` still
   names that row as a parent. The case list is in "Case Lists". When a title trips the search, the run reads the look-alike. Where it is
   different work, the run rewords the title and runs the check again until it passes; Josh is not
   asked, and every title he sees at Gate 2 already passes. Where it is the same work, the run
   never rewords around the search: the new row leaves the plan and the plan names the existing
   issue in its place. Issue creation keeps its own search, because an issue filed by someone else
   after Gate 2 can still match.

   **Every row that changes a skill is checked against the other issues that change it.** Apply this to issue work outside the skill draft and compare the draft with it too. Skills
   live in `WebJamApps/web-jam-tools`, one `skills/<name>/SKILL.md` each. When a row changes a
   skill, `deno task design:lint-plan` finds every open issue that already changes the same skill,
   and the plan says what happens to each one, for Josh to rule on at Gate 2:

   1. `folded` — the new work joins the existing issue: the row names that issue in its `#` cell,
      as `1 (web-jam-tools#<N>)`, and the issue's body is rewritten to carry the work.
   2. `after` — the row stays its own issue and waits behind the existing one: the plan's
      `## Dependencies` section carries `row <n> blocked_by:` that issue.
   3. `separate: <reason>` — the two stay apart for the reason given, such as an existing issue
      that changes code together with the skill step that runs it.
   4. `closed: <why>` — the existing issue has shipped or its work is no longer needed. Close it in the filing phase
      with `gh issue close --reason completed` when evidence shows the work shipped, or
      `gh issue close --reason "not planned"` when the work was dropped or superseded. The
      `--comment` gives the evidence or reason Josh approved.

   Two rows of one plan that change the same skill are an overlap too, and take only `after` or
   `separate:`; rows whose work belongs together are written as one row.

   The plan file carries this in two required sections. `## Skill files` holds one line per row
   that changes a skill, `- row <n>: skills/<name>/SKILL.md`, with several paths separated by `, `,
   or the single line `none`. `## Skill overlaps` holds one line per overlap: the row and the issue,
   cited `<repo>#<num> "title"`, or the two rows, then a colon and the answer. An open issue changes
   a skill when its `## Files changed` section names that skill's `SKILL.md`; Epics are not read,
   and every other issue carries the section ("Files changed on every ordinary issue"). A row that
   names an existing issue in its `#` cell is that issue and is not compared with it. The check
   **refuses** the plan, naming the row, when `## Skill files` is missing, holds a malformed line or
   names a row the plan does not have, when a row outside `WebJamApps/web-jam-tools` lists a skill,
   when an overlap has no line, when a line names a pair that is not an overlap, when an answer is
   not one of the four, when a `folded` row does not name its issue in its `#` cell, when an `after`
   line has no matching `## Dependencies` entry, and when a `separate:` or `closed:` line gives no
   reason. It fails closed when the open issues cannot be read. Gate 2 approval covers each line as
   written, the closes included. `deno task design:file-plan` **refuses**, before anything is
   filed, an item whose body's `## Files changed` names a `skills/<name>/SKILL.md` that the item's
   `skillFiles` list, copied from that row's `## Skill files` line, leaves out. An issue filed on
   its own through `/file-issue` is not compared with the other issues changing its skill when it
   is filed; the next plan with a row changing that skill compares it. The case list is
   "Skill overlaps at Gate 2" in "Case Lists".

   **Every skill that names a design the plan builds is accounted for.** For each design passed to
   `deno task design:lint-plan` with `--design-doc`, the check reads the `Requirements:` line of every
   `skills/<name>/SKILL.md` in the canonical clone `~/WebJamApps/web-jam-tools`, matching a path
   written from `~` and the same path written in full. Each skill naming one of the plan's designs
   takes one line in the plan's `## Skills on the plan's designs` section: `- skills/<name>/SKILL.md:
   row <n>`, where row `n` lists that skill in `## Skill files`, or `- skills/<name>/SKILL.md: no
   change: <why>`. The section reads `none` when no skill names any of the plan's designs. A skill
   whose line reads `Requirements: none.`, or that has no `Requirements:` line, is not read. The check
   **refuses** the plan, naming the skill, when the section is missing, when a skill naming one of the
   plan's designs has no line, when a line names a skill that names none of them, when a `row <n>`
   line names a row the plan does not have or one that does not list the skill in `## Skill files`,
   and when a `no change:` line gives no why. It fails closed when a skill file cannot be read. Josh
   rules on each `no change:` line with the plan. The case list is "Skills on the plan's designs" in
   "Case Lists".

9. **Split out manual steps as pairs**, grouped by gate position in the dependency chain, following
   the Manual Steps & Verification Pairs rules below.
10. **Determine the dependency chain** across the planned issues and record it in a required
    `## Dependencies` section of the Gate 2 plan file. The section reads `none`, or holds one line
    per dependent row: `- row <n> blocked_by: <ref> [, <ref> ...]`, where each `<ref>` is either
    `row <m>` (another row in the plan) or a cited existing issue (`<repo>#<num> "title"`). Where
    an issue's deliverable is a pointer — "point X at Y" — the plan names Y concretely, because an
    unnamed target hides an ordering: if Y turns out to be something another planned issue creates,
    the two issues are not independent, and the implementer picks the target after the chain was
    already declared. Where a load-bearing proof requires implementation work to obtain, that proof
    is sequenced first in the dependency chain — never left as a late acceptance criterion whose
    failure would invalidate everything already built on it.
    `deno task design:lint-plan` refuses a missing, empty or malformed section, nonexistent
    rows, self-dependencies and cycles. Before Gate 2 apply [Priority Levels](#priority-levels)
    to the whole proposed state. See [Plan dependency priority ordering](#plan-dependency-priority-ordering).
11. **List every `Needs Design` label change as its own named item**, each removal carrying its
    four-part reason (below).
    Every row that waits on someone outside GitHub is listed in the plan's own section for them,
    per "Waiting on someone outside GitHub". Every row with steps on the laptop after the merge is
    listed in the plan's `## Steps after the merge` section, per "Manual Steps & Runbooks".
12. **Reconcile stale issue bodies and `Needs Design` label removals together, in the same run,
    never separately** — striking questions the design document answers, repointing design
    references, and reconciling scope against the approved plan. The label and the body are
    rewritten together, through the filing run's one apply command, never a raw edit.
13. **GATE 2 — stop.** Run `deno task design:lint-plan <plan.md> --design-doc <doc.md>` first,
    with one `--design-doc` for each design the plan's `Design` column names. The checker also discovers every document revised by this run, including documents absent from the plan rows. Each required document must match its recorded Gate 1 approval. A date shared with another run does not establish membership in this run.
    The plan is not presented unless it passes, and the presentation opens with the
    `Gate 1 approval recorded <date>: "<reply>"` line it prints for each design. A passing run renders the plan to
    HTML with the same renderer Gate 1 uses and opens it in Chrome on the active display; a failing
    run renders and opens nothing, and Chrome being unavailable is reported without changing the
    result. Present the plan and wait for Josh's
    explicit issue plan approval. No creating, editing, or labeling issues before Gate 2. Gate 2 approval of the plan authorizes the
    `Needs Design` label removals listed in the plan. Nothing is filed to GitHub until Gate 2
    passes. Open any approved skill draft at this gate. For a plan that creates issues, follow [The Approval Gate](#the-approval-gate) after Josh’s explicit approval.

### Phase 3 Filing

Use [the design session](#the-model-conducting-the-design) to identify the parent. Resolve each helper through Claude version selection, Codex model names or the agy model guard. Apply Models on hold to the handoff.

After Gate 2 approval, a Codex architect delegates all of Phase 3 to a
directly spawned `Terra` subagent. The parent writes any required filing token
before the handoff and hands over the approved plan, its design paths and Josh's exact Gate 2 reply
for existing-issue changes. `Terra` files the new issues and applies the changes to existing issues,
including plans with only one kind of work, and reports the results back to the parent, which
reports them to Josh. If `Terra` cannot be started or cannot run an approved write through its
guarded path, the parent reports where Phase 3 stopped and makes zero issue writes. The GitHub-write
guards design (`~/Dropbox/web-jam-llms/AI_Misbehaves/github-write-guards-design.md`, "Filing from a
Codex helper") owns how the filing command recognises the approving session's token.

After Gate 2 approval, a Claude Code architect writes any required filing
token before the handoff and delegates all of Phase 3 (new issues and existing-issue changes) to a
`Sonnet` subagent; the parent makes zero issue writes and reports where Phase 3 stopped if `Sonnet`
cannot run an approved write through its guarded path.

After Gate 2 approval, an agy architect writes any required filing token before the
handoff and delegates all of Phase 3 (new issues and existing-issue changes) to a directly spawned
shared-lane worker (`swarm` `add`, using the automatic effort with
`workspace: "inherit"`). The brief hands over the approved plan, its design paths and Josh's exact
Gate 2 reply for existing-issue changes. The worker executes `design:file-plan` and the
existing-issue changes (`backlog-groom:apply` or `edit-issue`), verifies read-backs and posts the
results to `@coordinator`; the architect makes zero issue writes, verifies the report and kills the worker
(`swarm` `kill`) once done. If the worker cannot be started or cannot run an approved write through
its guarded path, the architect kills the worker and reports where Phase 3 stopped. The remote-access
design (`~/Dropbox/web-jam-llms/Operations/agent-remote-access-design-2026-09-26.md`, "A request
Josh typed runs its commands without asking") owns swarm-worker identity injection, and the
GitHub-write guards design (`~/Dropbox/web-jam-llms/AI_Misbehaves/github-write-guards-design.md`,
"Filing from an Antigravity helper") owns parent approval-token binding on agy.

A session already running on an everyday-lane or shared-lane coding model (see
[How the order is used](model-tier-order.md#how-the-order-is-used)) files directly with no
self-delegation. The filing agent receives the approved plan and its
design paths. It files and reports.

14. **File in plan order — the epic first, then each child** — the filing agent writes each body
    under `/file-issue`'s checklist, writes the one plan file, and files the plan with
    `deno task design:file-plan`, which applies `/file-issue`'s checks and the creation path's
    guards to every issue in one pass. Attach each child to its parent as it goes; the ordering is
    forced by the parent/child link. Every change the plan makes to an issue that already exists —
    a Priority level, a body, a label, a `Needs Design` removal, a blocked-by link, a reminder — is
    written into one changes file and applied after the new issues are filed, so a link can name a
    new issue's number, with one run of `deno task backlog-groom:apply` that takes Josh's approving
    Gate 2 reply as its reply file. That command, its file and its checks are designed once, in
    `~/WebJamApps/web-jam-tools/skills/backlog-groom/design.md`, "The apply command", and are not
    restated here. Every child, in any
    repository, is attached natively, per "Epics, repositories and sub-issues".
15. **Each body follows "Issues filed from a design point at it".**
16. **Set the native issue type on every filing call**, matching the plan table's `Epic / child of`
    column.
17. **Set the native Priority field and title every issue, following `/file-issue`'s own
    Priority-set-and-read-back rule and title rule** — `/design-issue` states this once here and
    does not carry its own copy.
18. **Apply the native dependency (`blocked_by`) to anything not yet startable**, following
    `/file-issue`'s own dependency rule below.
19. **If any issue fails to file, stop.** Report which issues exist and which do not, by
    repository, number and title. No silent retries, no carrying on with the rest. The creation
    path's one switch to GitHub's REST interface, in "When GitHub's create call fails", is part of
    filing a row, not a retry: it runs only after GitHub itself fails, only once, and the result
    names it.
20. **Report what was filed to Josh in the conversation**, including the Priority verification
    result for every row. The design document is never edited to record filing status — the filed
    issues themselves are the record of what happened.

### Phase 4 End-of-Run Memory Consume/Delete

Phase 4 runs on all three tools: Claude Code, agy/Antigravity, and Codex. All three run on the same
laptop as Josh's user and read the same memory directory (`~/.claude/projects/-home-example/memory/`)
through `deno task memory:consume` (`scripts/consume_memory_rules.ts`). On Codex, reading and
trashing files under `~/.claude/projects/-home-example/memory/` relies on the full-access sandbox
setting written by `deno task install-codex`. If the memory directory does not exist or cannot be
read on the machine running the skill, Phase 4 reports the unreadable path and stops rather than
silently skipping.

When a run finishes, the skill reads the memory surfaces for rules that fire only while it or
`/file-issue` is running, and presents them as one table, all at once, with a disposition each:

| Disposition | What it means | What has to be true |
|---|---|---|
| Consume | The rule's wording moves into the design section that owns it, the skill gains a pointer at the step that applies it, and the rule leaves memory | The rule fires only while the skill runs, and the owning design section is named |
| Delete | The rule leaves memory and nothing is added | The reason names where the rule already lives, or says why it is obsolete |
| Split or stay | Josh rules on it | The file is partly skill-scoped and partly not, and contains no guard rule |
| Not a candidate | The file never reaches the table | It carries a guard rule — an approval gate, a deletion guard, a credential or spend rule; it stays in memory whole |
| Stay | Nothing happens | The rule fires outside the skill too |

Guard rules are never candidates: an approval gate, a deletion guard, a credential rule, or an
authorization-to-spend rule must fire in sessions that act without loading the skill, so it is
never offered as consume, delete, or split — it stays in memory whole and is omitted from the table
entirely. The file surgery that executes an approved disposition is performed by script
(`deno task memory:consume`), never by hand: it moves files to trash rather than deleting them,
keeps a word-for-word copy of each consumed rule and checks that copy byte for byte, strips removed
slugs from the memory index, and reports dangling links.

**A consume ends with Gate 1.** Writing a consumed rule into the design changes it after Gate 1
approval, so a run that consumes any rule presents the design at Gate 1 again with
`deno task design:gate1`, the added rules being the only change, and waits for Josh's approval
before the memory files are deleted and the skill's pointers are opened as a pull request. A run
that consumes nothing has no further Gate 1.

**Consume pull request delegation.** Once Josh
approves the table (and Gate 1 again when any rule was consumed), the run executes
`deno task memory:consume --delete` and opens one pull request in an isolated worktree carrying all
approved skill-body pointer edits. Use [Phase 3](#phase-3-filing) for the parent, helper and direct-work cases.

- Claude Code and Codex use the selected helper for the consume pull request in an isolated worktree.
- agy delegates the consume pull request to the [Phase 3 worker](#phase-3-filing) (`swarm` `add`,
  with `workspace: "share"`), verifies the pull request, and
  kills the worker (`swarm` `kill`) once done.
- In the direct-work case, the session opens the consume pull request itself in an isolated worktree.

**Where the copy of a consumed rule is kept.** The word-for-word copy of the memory file goes in a
file of its own beside the design document, `~/Dropbox/web-jam-llms/<Theme>/<topic>-captured-rules.md`,
and never in the design document, which holds the rule only as design, in the section that owns
it. The captured-rules file is a record of what left memory. It is not design, it is not presented
at Gate 1, and it has no approval.

### Announcing the run's cost

Per the rule stated once, for both skills, under "Rules that shape output" below: before the first
issue write of a filing run, the run states how many permission prompts filing will raise and that
switching the session's permission mode for the filing silences them.

---

## The Two Approval Gates (`/design-issue`)

| Gate | The skill waits for | It must not, before that gate | When it passes |
|---|---|---|---|
| 1 — design | Josh's explicit approval of the design document, presented through `design:gate1` | write anything to any GitHub issue, or present an issue plan | record the approval with `design:gate1-approve` and proceed to Phase 2 planning (the approval lives in the conversation and the Gate 1 record, never in the design document) |
| 2 — plan | Josh's explicit approval of the plan including any skill draft | change an issue or open the skill draft | write the issue-approval token for any new issues, authorize removing the `Needs Design` labels listed in the approved plan, open the approved skill draft under [Skill designs at Gate 2](#skill-designs-at-gate-2) and proceed to Phase 3 filing |

Nothing is filed to GitHub until Gate 2 passes.

A measure-first run reaches Gate 1 like any other run — only later: Gate 1 waits until the run's
own measurement has reported and the document has been revised from it, since there is no design
to approve until then. Gate 2 fires afterward, unchanged; it never presents the measurement as a
plan-table row, because the measurement already happened inside the run, before Gate 1.

The standing dispatch gate governs implementation. The design session handles the approved skill draft. The Phase 3 handoff carries only the issue work.

## What `/design-issue` Refuses to Do

| It refuses to | Because |
|---|---|
| write anything to a GitHub issue before Gate 1 | the design gate is real or it is decoration |
| open Gate 1 while another design still restates a ruling the run changed, with no revision row that day and no note saying why it is unaffected | a ruling contradicted elsewhere is not settled, and a written rule alone did not stop it, per "Checking the other designs" |
| render a version or a date line under a design document's title | the revision table already holds every version and date, and a second copy of the newest one is redundant |
| create a design document whose file name carries a date, or present one at Gate 1 | the revision table inside the document holds its dates, and a date in the name says only when the file was first made |
| present Gate 1 while a load-bearing assumption the design's mechanism depends on is unverified | recording an unknown is not resolving it; an unproven mechanism is not an approved design |
| present a design at Gate 1 whose mechanism rests on measurement that has not been performed | a document waiting on evidence is not a design but a plan to go and get one; the run converts to a measure-first run, performs the measurement itself, and the design is written from what that measurement reports |
| present an issue plan, or ask for issue-plan approval, in a measure-first run before the measurement has reported | Gate 2 cannot fire on a measurement that has not happened |
| create, edit or label an issue before Gate 2 | the plan gate, likewise |
| present an issue plan, or ask for issue-plan approval, while `design:lint-plan` cannot find an approval of Gate 1 in the Gate 1 record for the unchanged design document | a gate that lives only in the conversation disappears when the conversation is compacted, and the run then walks past it believing it already passed |
| present an issue plan while a new title in it trips the duplicate search, or reword a title to get past the search when the look-alike is the same work | a title that trips the search stops the filing run after Gate 2 with part of the plan filed; and the search exists to catch real duplicates, so a title is reworded only when the look-alike is different work |
| take a question, a correction, a new requirement, or an instruction about a later step as Gate 1 approval | an instruction about what to do at Gate 2 is not approval of the design; the run acts on it and asks again |
| present Gate 1 any way other than `deno task design:gate1` | rendering and opening the document by hand skips the Gate 1 record, and the run can then never show Gate 1 was passed |
| open a Gate 1 record or ask Josh for Gate 1 approval before verifying the rendered dark-mode HTML page (`data-theme="dark"`) actually opened in Google Chrome | Josh reads designs in Chrome dark mode; a fire-and-forget spawn killed by agy teardown leaves him with no page to review, per "The Rendered Page" ("Opening the page in Chrome") |
| pass a premise row dated before the presenting day unless the Gate 1 record holds that exact row from an approval or an adoption | an old date on a row Josh never saw is a stale proof presented as current; an old date on a row he approved, unchanged, is a fact he already accepted |
| store a document's premise rows as adopted without Josh naming that document | adoption trusts rows nobody re-checked that day, so it happens on his word, once per document, with his reply recorded |
| narrow a directive of the target issue, or of any issue the run closes or removes `Needs Design` from, and record the cut only as a Gate 2 "not resolved" part | a requirement cut down at Gate 2 is approved without Josh seeing it; every directive is designed and proved before Gate 1, and narrowing one goes to Josh by name first |
| create a redundant parallel design document for a feature or skill that already has a canonical design document | fragments feature documentation across multiple files and causes architectural drift; updates are Major Revisions to the existing document in place |
| put any decision to Josh before resolving the topic's canonical design document and reading it end to end | the resolution is a precondition of the run, checked at step zero, not a courtesy performed after every decision has already been put to him |
| continue a design run when the lookup could not tell, without Josh naming the design or saying the topic is new, or at all when it could not read a folder or file | a silent "no document found" and a silent "could not look" are indistinguishable to the agent, and both let a run redesign an already-designed feature; the lookup fails closed and the run stops |
| write a requirement another design document already owns, or file an issue naming more than one design document | one source for each requirement, with a reference from one design to another where needed, is what keeps issues from pointing readers at two versions, per "One document owns each rule" and "Issues filed from a design point at it" |
| write the copy of a consumed memory rule, or anything else, into a design document after Gate 1 | approval covers the exact text of the file, so the copy goes in the captured-rules file beside it |
| post design content as an issue comment, ever | comments are not a temp location |
| restate requirement text in an issue body | one fact, one place; a paraphrase drifts immediately |
| remove a `Needs Design` label without an ask carrying its reason | only Josh can say a design is done |
| add `Needs Design` to anything in the approved executable set | it must not become a stub factory |
| file an issue that waits on someone outside GitHub without its `Blocked` label, its `## Waiting on` section and its calendar reminder | a wait nobody is reminded of is forgotten, per "Waiting on someone outside GitHub" |
| approve a plan with an invalid Priority combination | [Priority Levels](#priority-levels) applies to the plan as a whole |
| put the work of a human-only issue inside an agent's execution issue, or file a human-only issue or runbook for a simple or one-time local step after a merge | a human-only issue is for repeatable operations setup and extensive manual testing; a simple or one-time local step is the agent's issue's own acceptance criteria, per "Manual Steps & Runbooks" |
| write a pull request's link into its issue's body, or open a pull request for an issue without the issue line "How a pull request names its issue" sets | GitHub already lists the pull request on the issue; the line in the pull request is what links it, and a missing line hides work in flight |
| combine artifact/doc/UI review and live procedure walkthroughs into a single manual issue | inspecting rendered artifacts and executing live procedures with learners or external parties are distinct verification surfaces with different gates and acceptance criteria |
| hand Josh a step with no script, no exact click path, or no numbered steps in a runbook or the issue, or put private steps or a reusable operation anywhere but a runbook | every manual step handed to Josh is numbered steps; a reusable operation or private steps go in a runbook, a simple one-time step in the issue, per "Manual Steps & Runbooks" |
| leave one of the three tools out of a design silently, or take a tool's coverage from the repository's copy of a file rather than its live setup | every design addresses Claude Code, agy and Codex: how the item works on each, proven on that tool's live setup, or that it deliberately does not apply there and why, as "Both Surfaces" states |
| file a trigger-list issue without an enumerated closed case list of literal input strings | a case list counts as closed only when every entry is a literal input string, never a category |
| delete a heading, list item or decision row the document has held since its last approval, or present Gate 1 while one is missing, unless Josh approved that removal by name | content Josh worked on is never lost; what no longer fits the body moves to an appendix or "Next steps", per "Keeping worked content" |
| narrate its own editing history in prose | the document states the current design as though it had always been the design; superseded reasoning lives only in the decision-record appendix; revision metadata lives exclusively in the document's structured revision table |
| record the skill's own workflow state in the body | that describes where the process has got to, not the system being designed; gate state lives in the conversation and in the issues the run produces |
| dispatch implementation or start a worktree for other work | Only the approved Gate 2 skill draft and Phase 4 consume draft use isolated worktrees in this workflow. |
| offer dispatch as a next step in the same breath as reporting what it filed | same rule, quieter failure |
| leave superseded drafts, renamed artifacts, or obsolete intermediate runbook files behind in Dropbox upon deliverable finalization | destination folders contain only active, canonical deliverables |

---

## The `/file-issue` workflow

`/file-issue` files a GitHub issue the WebJamApps way. It is a **hard gate**: before filing THIS
issue, in this session, it confirms Josh's (or another human's) explicit approval to file it — if
that approval is not present, it stops and asks.

### Execution model

Filing is mechanical with light judgment — searching for duplicates, writing acceptance criteria
that close cleanly, and picking the model label deliberately from the model-tier list. It runs on
Sonnet, the cheapest tier that reliably gets the judgment calls right. It is not hard-gated to a
single model the way a few other skills are: this skill is the quality layer, not the floor (see
"Why a skill and a hook" below). Mid-conversation on a pricier model, finish the issue rather than
switching, but a fresh invocation does not default to Opus.

### Why a skill and a hook

A hook is the hard gate: it denies any issue-create call whose model labels break "The model-label
rule", reading the model-tier list at runtime from its generated source rather than a copy
restated here. That hook closes the silent-omission hole — it cannot judge whether the label is
the *right* one, whether the body cites its references correctly, whether a duplicate already
exists, or whether the acceptance criteria actually let the issue close. This skill is the quality
layer on top of that floor: skipping it still gets caught by the hook if the label is missing
entirely, but not if the label is picked carelessly or the body is vague.

### Before you file

1. **Search for a duplicate first — enforced, not just prose.** A shared duplicate-detection
   module runs a title-similarity search against the target repository's OPEN issues on every
   issue-create call that carries both a repository and a title, whichever surface or tool makes
   the call. Three outcomes: no similar open issue is found, and the create proceeds untouched; a
   similar open issue is found, and the create is **denied**, naming each candidate by repository,
   number and title — reuse the existing issue, or clear the deny with an override; the search
   itself cannot run (network, auth, rate limit, or an unparseable response), and the create is
   **refused**, not silently allowed. An override, when the candidate genuinely isn't a duplicate
   or the search failed for a transient reason Josh has accepted, requires a reason that is
   recorded verbatim in the created issue's own duplicate-check record — the reason is what clears
   the gate, not the candidate named alongside it.

   This enforced check is a title-similarity heuristic, not a substitute for actually reading the
   candidate: it only searches OPEN issues by title, so a closed near-duplicate or a same-topic
   issue with very different wording will not trip it. Search the repository's issue history by
   keyword yourself before creating anything. If a matching issue is open, use or update it. If a
   matching issue is closed, do not modify, comment on, or reuse it — see Closed Issues Are
   Immutable below.

2. **Choose the model label deliberately, not as an afterthought.** Decide the label as part of
   deciding what the issue IS, before writing the body, from the model-tier list — genuinely
   trivial one-line edits at the lightest tier, full-stack coding and contained refactoring at the
   default working tier, mechanical one-off lookups and scans at the cheapest tier, major feature
   implementation and deep cross-codebase reasoning one tier up, and top-tier architectural
   judgment reserved for design and review of complex subagent output.

   **A prompt that hands filing to another agent never names the label.** A session that sends a
   subagent to file an issue tells it to choose the label under this rule, and names the default
   working tier as the one to depart from only with a reason; it does not write a tier into the
   prompt. The model that performs the filing and the tier the issue is routed to are unrelated:
   filing is mechanical work, while the label is set by the work the issue describes. A tier is
   named in such a prompt only where the escalation is justified, with the reason beside it — a
   real reason is always sufficient, and the more expensive tiers stay fully available. The rows
   of the Gate 2 plan table are that case: Josh rules on each row's tier with the plan, so the
   filing agent applies the tier the row carries.

   **Tier is not a function of diff size.** A one-file, twenty-line change can need the top tier,
   and a ten-file change can be contained work. Size never lowers a tier; the one place it moves a
   label is the triage table's size line, which "Sizing" points at. Before settling on a tier, ask what the task would
   **fail** on rather than how big it is. If the hard part is any of these, it needs the top tier
   however small the diff:
   - **Coherence across a long document** — the change must stay consistent with rules stated
     elsewhere in the same artifact, and a contradiction is the defect.
   - **Adversarial correctness** — a guard, permission gate, parser, or matcher where a subtle miss
     fails *silently and open* rather than loudly.
   - **Alignment against a requirements document** — the artifact must agree with a spec that lives
     somewhere else.

   Two worked examples both started small and grew into several review rounds each: a guard/hook
   change that looked contained at filing time turned up a real bypass on every round, and a
   one-file markdown change turned up seven internal contradictions, a leaked pre-post network
   fetch, and an invalid selector — one file, three separate defects. See item 15 below for the
   three-outcome specification and model floor governing any guard, gate, or permission check.

   Model labels, their permitted sets and which of them need an escalation reason follow "The
   model-label rule" and its pointer to the tier-order design. A reason explains why that tier is
   needed.
3. **Draft acceptance criteria that let the issue CLOSE.** Concrete, checkable conditions, not a
   standing tracker that never resolves. A non-epic closes when its work is done; an epic closes
   when its children close — epics are not implementable themselves, but close when all child
   issues complete. Perpetual trackers remain banned. If the work is genuinely open-ended, scope
   the issue to one concrete step and file a follow-up for the next one rather than leaving it
   perpetually open.
4. **Executable Issue rule — every non-Epic issue must stand alone.** Every issue body not typed
   `Epic` must stand alone without unresolvable pointer phrases ("see the comment", "as discussed
   above", "in the epic," and their variants). Anyone picking up an issue must be able to execute
   it directly from the body without hunting through comments or parent epic threads. An issue
   filed from a Gate-1-approved design stands alone through its pointer to that design and the
   instruction to stop if the path cannot be read, per "Issues filed from a design point at it";
   every other issue, including a sub-issue of an Epic with no design, has its full requirements
   authored directly in its body before creation. Native type `Epic` is exempt from this check on edit paths, since an Epic may
   reference sub-issues as discussion evolves.
5. **Require the native issue type.** Every new issue explicitly specifies a valid native GitHub
   issue type (`Task`, `Bug`, `Feature`, `Epic`); it is enforced at creation.
6. **Apply `Needs Design` when design is required**, alongside the chosen model label and native
   type, for an Epic or sub-issue requiring design clarification before implementation.
7. **Closed Issues Are Immutable.** Never modify, reopen, comment on, or add requirements to a
   closed issue. Closed issues represent finished state. New scope or follow-up findings for a
   closed issue file a net-new issue citing the closed one.
8. **Prompt for a milestone before filing.** Check the repository's open milestones and select one
   deliberately if a fitting one exists. If none fits, say so explicitly in chat or in the body
   rather than silently omitting it.
9. **Deliverable-First Body Shape.** Open the issue body directly with a section titled
   `## What this builds` — a one- or two-sentence description of what is being built, immediately
   followed by a numbered list of what it does. No history preamble, no conversation background.
10. **Set the native Priority field, then verify it by reading it back — a write response is never
    confirmation.** Use [Priority Levels](#priority-levels) before creation and before each
    write. After setting Priority, read it back and compare it against the intended value.
    Before retrying a missing or mismatched value, repeat the live check. Read again to
    confirm before reporting. Report every unresolved row to Josh explicitly, citing the issue by
    repository, number and title with the expected and actual values, and never report the filing
    as complete while a row's Priority is unverified. A failed read-back is reported plainly, never
    converted into a question asking Josh to go check.
11. **Require a `## How to test locally` section**, sitting between `## What this builds` and
    `## Acceptance criteria`, carrying the exact commands, their working directory, and the
    expected result, plus the one check that exercises the change itself rather than merely
    running the suite. Pure documentation issues are exempt — prose-only changes to a doc or
    README, never a skill body, since a skill body is behaviour and tested in CI. Human-only issues
    carry no testing section at all, since no PR is opened for them. Every command this
    section and the acceptance criteria name is one the repository provides, as "Test commands an
    issue names" sets out.
12. **Name files changed and state non-goals.** Name the actual files the issue changes, verified
    to exist during the filing run rather than guessed, so the implementer starts at the edit
    instead of an exploratory search; where the exact file cannot be known ahead of time, say so
    plainly and name where to start looking. State what is deliberately not touched, not
    refactored, and left alone, to avoid scope widening.
13. **Carry a repository dependency and vulnerability audit report.** Audit each target repository
    once during a design run, using the repository's own tooling, and carry a short dated summary
    in the issue body — counts, vulnerabilities, and each major upgrade named. Minor and patch
    fixes are encouraged directly in the working pull request. Major upgrades are the exception,
    never done inline in a feature PR — each is flagged as its own follow-on issue, scheduled and
    tested independently. Runtime upgrades are LTS only, without exception. Any vulnerability or
    upgrade implicated by the issue's own edited files is addressed directly in that work.
14. **Hook and skill issues address all three tools.** Any issue about a hook or a skill names
    Claude Code, agy/Antigravity and Codex in `## What this builds` itself, and for each says that
    the change reaches it or that it deliberately does not apply there and why, as "Both Surfaces"
    states. An issue whose change works only once installed carries the acceptance criterion that
    `deno task tools:check` reports OK for every tool the change applies to, run on the laptop
    after the change is installed, per "Each tool's live setup". A structural change — a new,
    renamed, or deleted skill or hook, or an existing hook whose event or matcher registration
    changed — also names, per tool, the installer that reaches it. A content-only change to a file
    every tool already reaches through a link needs no installer, since a `git pull` on `dev` makes
    it live through those links, and the same `deno task tools:check` criterion confirms the links.
    A hook that cannot register on a tool by design — an agy-only hook, or a lifecycle hook agy
    refuses — states that fact plainly rather than inventing a registration that cannot exist.
15. **A guard has three outcomes, not two.** Every issue that designs, modifies, or implements a
    guard, gate, permission check, or validation rule specifies all three outcomes explicitly: the
    condition holds; the condition does not hold; and the deliverable is unable to determine which,
    because a lookup errors, an API times out, a file is missing, or a field is absent. For that
    third case, the specification and acceptance criteria use the literal words "refuses" (fails
    closed) or "proceeds" (fails open). Any issue where the guarded condition is sourced from a
    network call, a filesystem read, or any source that can fail independently of the input being
    guarded takes a label from the shared coding lane in the tier-order triage table, and never
    lower — a floor, not a ceiling, so a guard
    needing adversarial correctness or deep judgment still routes to a higher tier on its own
    terms. For an issue filed from a design, the design states the three outcomes and the issue
    names that section, as "Issues filed from a design point at it" sets out.
16. **Guardrail and rules edits must be purely additive**, unless the issue explicitly specifies
    retiring, replacing, or deleting an existing rule. Pre-existing bullets, rationale and
    instructions are never silently removed, truncated, or clobbered when appending new guidance.
    The acceptance criteria and test-locally sections name a check that proves the diff removed
    nothing but the explicitly targeted lines.
17. **Issue titles for a project-manager audience, with skill/feature prefix and Epic citation.**
    Titles are professional, concise, action-oriented, and immediately clear to a reader triaging a
    milestone board — never bare or vague. Where applicable, the title is prefixed with the
    specific skill, component, module, or feature path being touched, followed by a colon. When an
    issue is planned or filed as a child of an Epic, the parent Epic is cited by repository, number
    and title in the body, and linked natively.
18. **An issue body may never defer a verification.** No "this must be checked before removal," no
    "assumed but not confirmed," no "verify against X first." If a fact can be established by
    reading a file, running a command, or checking history, it is established before the issue is
    called ready and before Josh is asked to dispatch it — "I could not confirm this" is not a
    finding, it is unfinished work. The only thing that may stay open is something genuinely
    needing Josh's own knowledge or a credential the agent lacks, and that is presented as a
    numbered decision, never parked in a body someone else will execute. This rule is enforced by
    a hook, not left as prose alone — its mechanics (the phrase list, the carve-outs for an Epic
    and a `Needs Design` issue) are designed in the hooks design document.

### Citation format

Every issue or pull request the body mentions — first mention, tenth mention, a parenthetical, a
"blocked by" note, a "related to" aside — carries repository, number and title, no exceptions. A
bare number is wrong even mid-sentence, even in a list where the previous line already named it.
Look up the title before writing the sentence if it isn't already known.

### How to file it

Filing writes the issue-approval token before calling the create path — see "The approval gate"
below — then uses the standardized creation path, which sets labels, milestone, native issue type,
native Priority, the parent link, and native dependencies in one call, re-reads the created issue
afterward, and verifies every requested attribute stuck. Set dependencies natively via `blocked_by`
only, never alongside the redundant `Blocked` label — see "Native Priority and blocked_by" below.
Add personnel and status labels (`Needs Design`, `Blocked`, `parked` and similar) alongside the model
labels as appropriate. Apply “Personnel labels” and “The model-label rule” together. The
creation path itself applies the same rule before it creates anything, and accepts a parent in
another repository written as `owner/repo#N`, per "Epics, repositories and sub-issues".

### When GitHub's create call fails

The creation path creates every issue with `gh issue create`, which uses GitHub's GraphQL
interface. When that call fails because GitHub itself failed, the path files the same issue once
through GitHub's REST interface, so one failure on GitHub's side does not stop a filing run. Every
check in "How to file it" has already passed by then and is not repeated or skipped.

1. **It notes the newest number first.** Just before the create, the path reads the highest issue
   or pull request number in the repository.
2. **It sorts a failed create by what `gh` printed.** A failure is GitHub's own when the message
   contains `Something went wrong while executing your query`, `HTTP 502`, `HTTP 503`,
   `HTTP 504`, `Client.Timeout exceeded` or `i/o timeout`, or when `gh` prints no issue address at
   all. Every other failure is a refusal, and so is a message that also contains
   `rate limit`: a label or milestone that does not exist, `HTTP 401`, `HTTP 403`, `HTTP 404`,
   `HTTP 422`, or a message the path does not recognise. On a refusal the path stops, naming
   GitHub's message, as it always has.
3. **It checks whether the failed call created the issue.** On GitHub's own failure it opens each
   number above the one it noted, one at a time and by number, until GitHub answers that the
   number does not exist, skipping a number GitHub reports as gone. An issue with exactly this title
   opened by the signed-in account is the created issue, and nothing more is created. When one of
   these lookups cannot be completed, the path stops without creating anything, saying it could not
   tell whether the issue exists.
4. **Otherwise it creates once through REST.** It sends `POST /repos/<owner>/<repo>/issues` through
   `gh api`, asking for API version `2026-03-10`, with the title, the body with its footer, the
   labels, the milestone's number looked up from its title, and the native type.
5. **When the REST create also fails,** a refusal stops the path at once, and GitHub's own failure
   repeats step 3; when the issue is still not there, the path stops, naming both of GitHub's
   messages and their request ids. A REST reply carrying GitHub's notice that the API version is
   deprecated still files, and the path prints a warning naming the date the version stops working.
6. **The rest of the filing runs as always:** the type, where the create did not set it, the
   Priority, the parent link, the blocked-by links and the read-back.
7. **The result names the route:** `filed through REST after GraphQL failed: <GitHub's message>
   (<request id>)`, or `found the issue the failed create had made: <citation>`. A filing with no
   failure prints what it prints today.

`design:file-plan` files through the same path, so each row of a plan starts with GraphQL and falls
back on its own. The literal cases are "Filing when GitHub's create call fails" in "Case Lists".

### If the hook denies the call

The denial names what's wrong — a missing or invalid native issue type, no model label, more than
one model label outside a permitted set, an unresolvable pointer phrase, a deferred verification, or an unparseable command —
and lists the valid native types or model labels. Fix the flags per the message and retry; there is
no bypass, and there shouldn't be one.

---

## Rules That Shape Output

### Epic or Flat

Apply [Epic hierarchy](#epic-hierarchy) when choosing parents for a new or existing plan.

Propose an epic with children when the work spans more than one repository, needs more than three
issues, or has halves proved by different kinds of evidence. Otherwise propose a flat set, or a
single issue.

Never propose an epic that is only a container. The heuristic test is whether there is a shared
artifact the children point at, not whether the children share a cause. A design run supplies
exactly such an artifact — the design document itself — by construction, so an epic produced by a
design run is never "only a container" regardless of whether the underlying defects are related.
An epic carries the shared context its children point at and closes when its children close. If
the only thing an epic would add is a title, the plan is a flat set. The heuristic only proposes;
the plan table is the gate, so a wrong call is caught there.

### Sizing

A non-epic issue takes its model label from the [triage table](model-tier-order.md#triage-which-label-an-issue-gets), which names the label
for each kind and size of work; this document does not restate that table. Sizing is governed by the
reviewer's burden in one sitting rather than raw file count. An issue is sized correctly when all
of these hold: one repository; one layer, frontend or backend, not both; roughly 600 changed lines
or fewer (additions plus deletions), excluding lockfiles and generated files; no schema or data
migration; and acceptance criteria provable by running that repository's own test, lint or build
commands. Anything over the line splits into multiple issues, each carrying its dependencies,
linked natively.

**How an everyday issue's size is counted and checked.** The triage table in the tier-order design
holds the size line: how many non-test changed lines an issue may need and still carry an
everyday-lane label, and which lane takes larger everyday coding, where the 600-line split above applies. This
section says how those lines are counted and what holds an issue to the limit. A changed line is a test line when its
file's path matches `(^|/)(test|tests|e2e|__tests__)/` or `\.(test|spec)\.[tj]sx?$`, and is not
counted at all when the path is `package-lock.json`, `deno.lock`, `yarn.lock` or `pnpm-lock.yaml`,
lies under a `__snapshots__/` folder, or ends in `.snap`; every other changed line is non-test.
Three checks hold the size:

- **At Gate 2.** Each plan row's `Size` cell is its estimate of non-test changed lines as a whole
  number, or `—` on an epic row and a human-only row, which are not read further. `design:lint-plan`
  refuses a row whose `Model tier` cell is an everyday-lane set and whose `Size` is over the
  size line's limit, and
  any other row whose `Size` is empty or not a whole number. An issue filed on its own through
  `/file-issue` states the same estimate in its body.
- **When the pull request opens.** `scripts/create-draft-pr.sh`, given an author whose model works
  the everyday lane, counts the non-test changed lines between the base branch and the
  head and writes a line `Size: <N> non-test changed lines` into the pull request body, followed by
  a line naming the limit when N is over the size line's limit. It never refuses on size: the work is built
  by then, and the count is how the estimates are checked against what was built.
- **On open issues.** `backlog-groom`'s model label check, designed in
  `~/WebJamApps/web-jam-tools/skills/backlog-groom/design.md`, "What it checks".

The case list is in "Case Lists", under "An everyday issue's size".

**Trigger-list work is sized by its case list, not its diff.** Work matching the
guard/hook/regex/matcher/filter/permission-pattern trigger list is logic- and safety-heavy coding
under the tier-order triage table, whose shared coding lane sets its eligible labels. It only counts as correctly sized once its
acceptance criteria enumerate every adversarial input case the fix has to handle — not the phrase
"handle edge cases," the actual list. Where that list splits along tested behaviors, file one issue
per behavior, each with its own closed case list. Where the fix is a single, non-decomposable
change whose case list cannot be pinned down at design time, file it under the row for coding whose
case list cannot be closed in [the triage table](model-tier-order.md#triage-which-label-an-issue-gets)
instead, and say why it could not be split.

**A case list counts as closed only when it enumerates input strings, never categories.** The rule
above tests that a list exists; this one tests that the list is finite. For matcher work the defect
is always the case nobody thought of, so a criterion naming a category — "piped to an interpreter",
"redirected to a file", "a quoted delimiter" — is an unclosed list wearing the shape of a closed
one, and satisfies the sizing rule while proving nothing. Every case a trigger-list issue claims to
cover is written as the literal input the matcher will see, and where a category cannot be reduced
to a finite set of such strings at design time, that is the "cannot be pinned down" condition
above: the issue is filed under that same triage row, naming the category that could not be enumerated. A
category may still be stated, but only as the heading over its enumerated strings, never as a case
in its own right.

**Resolver work is sized by its key space.** The rules above test whether a list of matcher inputs
is finite; this one tests whether a set of resolver key sources is complete. When a deliverable
resolves a reference to a target through any lookup keyed by author-supplied values — registry,
index, symbol table, alias resolver — the design run enumerates the complete set of key sources the
format admits, and the acceptance criteria state the collision behaviour for every unordered pair
of those sources plus each source against itself. Where a wrong resolution causes an irreversible
external write — a GitHub edge, an email, a payment — rather than a local error, the work is
held at the shared coding lane in the tier-order design and never lower, because that failure is silent and durable and review
reaches it only by constructing the collision. Where the key-source set cannot be closed at design time, that is the
same "cannot be pinned down" condition, and the issue is filed under that same triage row, naming the open key
space.

What in these three rules is about capability, and what is not: the tier each rule names is the
only part that tracks model capability. The enumeration discipline is tier-neutral — a case list is
closed only when every entry is a literal input string, a resolver's key sources and every pairwise
collision are enumerated, and neither requirement gets easier because a stronger model is running.
The escalations to that triage row fire on a specific, checkable condition — that the case list or key space
could not be closed at design time — a statement about the problem, not about who implements it.

### Closeable, Always

Every issue must be closeable. A non-epic closes when its work is done; an epic closes when its
children close. Epics are not implementable but they are closeable when their sub-issues are done.
Perpetual trackers remain banned.

### Proved by Something

The `Tests` column states what proves each issue — unit tests, a Playwright end-to-end spec, a
full-stack run, or none — and why. The skill proposes; Josh rules per issue at Gate 2. It never
silently drops coverage and never forces it. Where a repository has no working end-to-end stack,
the skill says so plainly rather than proposing coverage that cannot run, and names the issue that
would unblock it. Regression matters as much as the new feature, and a full-stack test must be
runnable locally, not only in CI.

### Personnel labels

Use `Josh`, `Maria`, `Tim`, `Kat` and `Andrew` to identify everyone who needs to act. A person can find open tasks by filtering on their label. Keep each person's responsibility visible until it is complete. One person's completion leaves the others' steps open. A label grants no repository access, website role, spending authority or right to approve work or merge a pull request. Josh retains his existing approvals and merge authority.

Define each of the five names once in `skills/fix-labels/labels.yaml` as a personnel label with `repos: all`. Apply the four new names to all eight active WebJamApps repositories. Public labels contain only the first name and a generic description of the action required. Keep company records and signing details private.

Generate `skills/fix-labels/personnel-labels.json` separately from the model list. Use the same names in planning, issue creation and editing, hooks, backlog checks and pull requests. Check the generated list against the source in CI. Enable those checks before filing work that uses the new names. Keep names out of title prefixes. Use the personnel labels for ownership.

Preview the label changes and limit synchronization to the four requested names. Preserve existing labels and leave archived repositories alone. Verify all 32 name and repository combinations on GitHub, then repeat the comparison and expect no outstanding differences for these names. If a repository is missing a label, report the exact gap and retry only missing changes. Confirm a label exists in the target repository before using it.

- A **human-only issue** has at least one personnel label and no model label. It needs no AI assignment. Preserve the manual checks for pairing, runbooks and confirmation wherever they apply. A standalone business action such as signing an agreement needs no artificial coding task.
- A **mixed issue** keeps its model labels and every applicable personnel label. Validate the model combination, tests and required commands as for any agent work. A person’s name never qualifies a model or excuses an invalid combination. Put names and models in the plan’s `Model tier` cell separated by `/`. Keep status labels separate.
- An agent pull request cannot close an issue carrying a personnel label. Check every linked issue, including mixed issues. Preserve the separate rule requiring a preparatory pull request to close its own agent issue when it blocks an open human-only verification issue. If both rules apply to the same issue, refuse the conflicting pairing and identify it for correction.
- `Blocked` records a wait on an external action, such as a signature. Apply it independently of the names. Keep native issue dependencies for work tracked on GitHub. Before clearing the wait, check for other outstanding external prerequisites.

Test each name alone and `Josh / Maria` as human-only. Test `Terra / Maria` and `Sonnet / Terra / Josh / Maria` with a separate `Blocked` status as mixed. In each case refuse automatic closure. Verify that an agent-only preparatory issue closes while its manual follow-up stays open. Reject an unknown name in the tier cell, a model combination disallowed by the tier-order policy and a task carrying only `Blocked` with neither a person nor a model.

### Manual Steps and Runbooks

A human-only issue paired with a runbook covers two kinds of manual work. The first is repeatable operations setup —
Google Cloud, Deno, Cloudflare, a GitHub token or another reusable procedure. The second is
manual testing extensive enough that a Playwright test is not a good option. Every manual step
handed to a person is written as numbered steps — whether handed over interactively in chat or written
in a GitHub issue, and whether occurring before or after Gate 1. Where those steps live depends on
what they are:

- **A runbook** holds such a procedure or test, and any steps that hold something private that must
  not appear on GitHub. A runbook is a file at `~/Dropbox/web-jam-llms/<Theme>/<topic>-runbook.md`,
  private because the repositories are public.
- **The agent's own issue** holds a simple or one-time step that follows the merge — installing a
  new hook or skill, installing a package the code needs on the laptop such as hledger, a one-time
  setup, a check that the change works on the laptop — as acceptance criteria written as numbered
  steps with their exact commands, nothing private in them. The issue carries the responsible person’s label
  beside its model label to flag the pending local step. No separate human-only issue
  and no runbook is made for it. It is not preserved: the issue is closed when the step is done, and
  that is the end of it.

Manual artifact/documentation/UI inspection and live demonstration/procedure walkthroughs are
distinct verification surfaces with different execution contexts, timelines and acceptance
criteria, and are never combined into a single composite manual issue — they are always planned and
filed as separate, standalone issues, each with its own runbook path and close criteria.

Every runbook carries a professional, role-agnostic title (never a personal name); is named
`<topic>-runbook.md` for the operation it performs, with no date in the name, since a runbook is
kept and revised for reuse, and with ownership designated by personnel labels on the issue;
numbers its steps sequentially; writes every command as a literal, copy-pasteable snippet with real
values, proven runnable either by execution during the authoring run or by verification against the
tool's own usage output; states explicitly what each step proves and what a correct result looks
like; keeps one action per step, self-contained, with no vague verbs and no reliance on visual
styling cues; discloses any cost up front; starts a multi-account dashboard by confirming the
account picker; steers from screen state rather than asserted paths when a dashboard drifts; never
uses a forced-choice modal during a walkthrough; isolates any command touching a credential to a
terminal outside the agent surface; reminds Josh to save a revealed credential to his password
manager; never mixes an automated verification assertion into a human walkthrough script; never
lets a result depend on default tool-output rendering, instead turning on expanded output
explicitly and asking the agent directly which files it read; and is deleted, along with any
superseded intermediate draft, once a unified deliverable replaces it.

Keep standalone manual work separate from the agent’s implementation. An agent issue with
personnel labels for its own steps after the merge stays a single mixed issue.
Group human-only verification steps by when they are needed. Steps needed before the same
agent issue share one human-only issue. File separate issues for steps at different points
in the chain. A step that gates nothing still has its own issue.

Pair each manual verification issue with an agent issue. Issue A builds the script,
investigates the live UI or authors the runbook. Issue B, titled "Manual verification: `<action>`",
points to the runbook without restating it, explains why to run it and directs the reader to
stop if a path is unreadable. Link B to A through a native dependency. Close B after everyone
responsible confirms completion. A manual action that requires neither a script nor a UI
procedure can stand alone.

**The agent's issue closes when its pull request merges, and the Epic records verification.** Issue A's
acceptance criteria cover building, testing and merging; the live check is issue B's. The pull
request check refuses a pull request that names issue A only as `Part of` while A blocks an open
human-only issue, so A is never left open for Josh to close by hand. The Epic holding the pair stays
open until B closes, so the work does not read as done before everyone responsible has verified it. Every runbook
ends with what to do when a step fails: a new fix issue is filed under the same Epic and B is
blocked by it; A, being closed, is never reopened.

**An issue closes on merge unless a local step follows it.** Hooks, skills and scripts are links
into the canonical clone, so a change to what an existing one already does is live once it merges
and `dev` is pulled, and its issue closes on merge, a hook issue included. A change needs a local
step when an installer has to write something — a new, renamed or deleted skill, a new or deleted
hook, or a hook whose event or matcher changes — when the code needs a package installed on the
laptop, or when any other one-time step on the laptop follows the merge. That issue carries the
step as acceptance criteria with its exact commands, `deno task tools:check` among them per "Each
tool's live setup", and carries a personnel label beside its model label. The pull-request script
refuses `Closes` on an issue with a personnel label, so its pull request names it `Part of` with the
local-step mark set out in "How a pull request names its issue", never closing it; for an issue
that carries a model label beside a personnel label, that refusal names `--local-step` as the flag to pass.
Its `Workflow Status` reads "Merged, needs local step" from the merge, and it is closed by hand once the
step is done. No separate human-only verification issue is filed for it, so nothing waits on the issue
to close before its own step can run.

**Writing a local step.** Write each command for the shell available to the issue’s assigned model. Include the complete invocation for an installer, `deno task tools:check` or a one-shot probe such as `claude -p`, `agy -p` or `codex exec` with its harmless test input. At filing time, prove the command by running it or checking its invocation against the tool’s help. A result alone, such as “one-shot sessions on all three tools refuse it”, leaves the criterion incomplete.

For execution and reporting, see the work-issue design, “Running a local step after merge” and “Reporting verification”.

**The checks refuse a step after the merge that has no commands.** The criterion check that
`design:lint-plan` runs on every plan row's "Closes when" cell and `design:file-plan` runs on every
acceptance criterion, and the body check `deno task create-issue` runs on every issue it files,
both refuse a criterion that describes a step after the merge without the command that does it. A
criterion describes such a step when it holds one of these phrases, in any capitalisation: "after
the merge", "after merge", "after it merges", "once merged", "post-merge", "once installed",
"after installing", "one-shot session" or "on the laptop". It carries the command when it holds a
backtick span whose first word is `deno`, `claude`, `agy`, `codex`, `gh`, `git`, `bash`, `sh`,
`sudo` or `apt-get`, the last two for installing a package the code needs,
or a path beginning `./`, `~/`, `/` or `scripts/`. A backtick span holding only what the step
probes, such as `printenv PROBE_FAKE_TOKEN`, is not a command. The refusal names the criterion and
says that the command which starts the step is missing. A human-only row or issue, and an
Epic, are not checked, since their criteria are human confirmation and their children closing; a
row or issue that carries a model label beside a personnel label is checked. A body the check cannot read is
refused. The literal cases it is built and tested against are in "Case Lists", under
"A step after the merge and its commands".

**The checks refuse a step after the merge on an issue without a personnel label.** The same three
checks refuse a row or issue carrying a model label whose criterion describes a step after the
merge, by the phrases above, while the row or issue does not also carry a personnel label. The refusal names
the criterion and the missing label. The cases are in "Case Lists", under "A step
after the merge and its commands".

**A plan names its rows with steps after the merge.** Every plan file carries a section headed
`## Steps after the merge`. It reads `none`, or holds one line per row with such steps, as
`- row <n>:` followed by the commands as backtick spans. `design:lint-plan` refuses a plan with no
such section, a line naming a row the table does not have, a line with no command, and a listed row
whose `Model tier` cell does not hold a personnel label beside a model label. `design:file-plan` refuses to
file a listed row whose body does not carry each listed command inside an acceptance criterion. The
design run answers this section for every plan, and Josh sees its answer at Gate 2. The cases are
in "Case Lists", under "The plan's steps after the merge".

**The filing tools refuse a new skill or hook without its installer step.** `design:file-plan` and
`create-issue` read every path an issue body names of the form `skills/<name>/SKILL.md` or
`hooks/<name>.sh` and look each one up on the repository's `dev` branch. A path not found there is a
new or renamed skill or hook, and the issue is refused unless it carries a personnel label beside its
model label and an acceptance criterion holding the matching installer command:
`deno task install-skills` and `deno task install-codex` for a skill, `bash scripts/install-hooks.sh`
for a hook. The refusal names the path and the missing label or command. A lookup that cannot be
made refuses the issue, naming the path. A human-only issue, and an Epic, are not read. A
deleted skill or hook and a package install leave no new path, so they rest on the plan's section
above. The cases are in "Case Lists", under "A new skill or hook path".

**Josh opens the rendered runbook, never the text file.** When `deno task design:lint-runbook`
passes, it renders the runbook to an HTML page beside it,
`~/Dropbox/web-jam-llms/<Theme>/<topic>-runbook.html`, in dark mode, with the
same renderer Gate 1 uses; a failing runbook is not rendered, and running the check again after an
edit renders the page again. A human-only issue gives that page as a `file://` path inside a fenced
block, because GitHub does not make a `file://` link clickable and Josh pastes it into Chrome, and
gives the `.md` path beside it for agents, with the instruction to stop if either cannot be read.
`deno task design:file-plan` and `deno task create-issue` check every runbook `.md` path named outside fenced code blocks in the body of an issue carrying any personnel label through the shared checker `src/shared/runbook_html_page.ts` (`checkJoshBodyRunbookHtmlPages`), applying three fail-closed outcomes independently to each runbook:
1. **Pass:** The sibling `.html` page already exists on disk as a readable regular file; or the `.html` page is absent (`NotFound`) and at least one **open** `blocked_by` blocker of that issue (an in-plan blocker row in `design:file-plan`, which is inherently open, or an external GitHub issue fetched via `gh issue view` in `create-issue` and `design:file-plan`) carries a `design:lint-runbook` command (inline or inside a fenced code block, accepting leading flags, `--runbook`/`--doc`/`--`, and `~`/`$HOME`/`${HOME}`/`file://` normalization) whose path argument resolves to that exact `.md` path.
2. **Refuse:** The sibling `.html` page is absent (`NotFound`) and no open `blocked_by` blocker carries a `design:lint-runbook` command targeting that exact `.md` path (including unblocked issues, closed blockers, prose-only mentions without `design:lint-runbook`, or blockers targeting a different runbook), naming the runbook.
3. **Fail closed (cannot be told):** Any `blocked_by` lookup fails (`gh` non-zero exit, invalid JSON, missing `state`/`body`, or unresolvable in-plan blocker reference), or the `.html` path is a directory or fails with a non-`NotFound` error (such as permission denied), or the body names a bare, relative, or malformed runbook path — refusing and naming the failing blocker or path without deferring.

The closed literal case list lives under `"Paired Josh issues and the runbook HTML page check"` in `"Case Lists"`. Runbooks written before this rule
are renamed once to `<topic>-runbook.md` — two that differ only by their date are merged into one —
and rendered, and every open issue (both human-only issues and agent issues) that still points at a
dated runbook has its runbook references rewritten to the new `<topic>-runbook.md` name (and to the
rendered `.html` page on human-only issues), each in one edit through `deno task edit-issue`. Skill instructions and examples use the same naming rule. See [“Dated runbook names refused before filing”](#dated-runbook-names-refused-before-filing).

When `/design-issue` resolves an existing issue into paired implementation and manual verification
tasks, the target issue converts to native type `Epic`; the executable coding work and the paired
manual verification step each file as a child `Task` attached under that Epic, natively linked to
each other by dependency; and the parent Epic body carries `## What this builds`, the milestone, a
pointer to the design document, and acceptance criteria reading "closes when all child sub-issues
close," without duplicating a manual list of the children GitHub already renders.

### How a pull request names its issue

Every pull request made for an issue names that issue in its body, so the issue shows its work is
in flight and no agent starts it again. GitHub draws the open-pull-request icon in an issue list
only for a pull request linked to the issue. A pull request is linked by a closing keyword in its
body (`close`, `closes`, `closed`, `fix`, `fixes`, `fixed`, `resolve`, `resolves`, `resolved`) when
it targets the default branch, which is `dev` in every active repository, or by hand in its
Development sidebar; a linked pull request closes the issue when it merges, and GitHub has no link
that does not.

| The issue after the merge | The pull request's issue line | Icon in the issue list |
|---|---|---|
| Done once `dev` is pulled | `Closes #N` | Yes |
| Needs a local step ("Manual Steps & Runbooks") | `Part of #N (local step after merge)` | No; `Workflow Status` shows it |
| Has more coding work, the pull request delivering part of it | `Part of #N` | No; `Workflow Status` shows it |
| An Epic's child | `Closes #N` for the child it finishes, with `Part of` for the Epic | Yes, on the child |
| No issue: a dependency update, a cleanup-run cut | No issue line | — |

The issue never names its pull request. GitHub lists it on the issue. For recognition of active and unfinished work, see the work-issue design, “Checking branch history” and “When work remains”.

Apply [Personnel labels](#personnel-labels) before choosing a closing line, including for an Epic’s child. When a person still needs to act, use the local-step wording for a local step or `Part of #N` for other remaining work. Leave the issue open for confirmation.

The pull request script reads the issue number from the branch or an explicit `--issue` argument and writes the corresponding line above. The `--local-step` flag selects the local-step wording. For the branch format, see “Starting an issue branch”.

**The `Workflow Status` field.** WebJamApps uses one organization-wide single-select field alongside `Priority`. It appears on the issue and in its timeline. The issue list can be filtered by its value. The organization defines the field once through `POST /orgs/WebJamApps/issue-fields`. The table identifies the owner of each transition.

| Value | Set by | When |
|---|---|---|
| In progress | Work-issue design | See “Starting an issue branch” for the initial transition. The merge workflow below covers partial delivery. |
| In review | The pull-request script | It opens the issue's pull request |
| Merged, needs local step | A GitHub Actions workflow in each active repository | A pull request naming the issue `Part of #N (local step after merge)` merges |

A closed issue is done, so no value stands for it. The workflow runs when a pull request merges,
reads the body's lines that begin `Part of` and name an issue in the same repository, and sets that
issue's value with the workflow's own token through
`PUT /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values`: "Merged, needs local step" for
a line carrying the local-step mark, and "In progress" for a plain `Part of` line, since more coding
work remains. A closing keyword needs nothing from it, because the issue closes. The cases it is
built and tested against are in "Case Lists", under "The merge workflow's `Part of`
lines".


With no argument, the skill scans the active repositories for open `Needs Design` issues and offers
them as candidates. The skill may add the label to an existing issue too under-specified to plan
against, or to a follow-up it knowingly defers to a later design run, but never to anything in the
approved plan's executable set; a deferred stub still needs a model label, so it goes out
labeled for the design work under the tier-order design’s architect assignment alongside `Needs Design`. A stub deferred until an outside answer arrives also
follows "Waiting on someone outside GitHub".

Removing the label is never automatic, and the ask carries its reason, every time: the issue, cited
by repository, number and title; why the design work that label asked for is now done, naming the
design document, the issues filed from it, and the specific stale body sections being rewritten;
anything it did not resolve; and an actual question asking Josh to confirm. The "did not resolve"
part is for what the design deliberately leaves to other work, never for a piece of that issue's
own directive the design cut down: a removal naming one is not presentable, and the run goes back
to Phase 1 for that directive. `design:lint-plan` enforces this — it reads each removed issue's body
and fails a removal whose "Not resolved" part quotes or narrows one of that issue's directive
lines, and fails closed, naming the issue, when it cannot read the body. Gate 2 approval of the
plan authorizes the removals it lists, executed in the filing phase alongside the issues. An
unlisted label is not approved and stays on. The skill never asserts, on its own, that a design is
finished, never removes a label that was not listed, and never adds the label to anything in the
approved executable set. If Josh declines, the skill does not re-ask in the same run.

### Native Priority and `blocked_by`

Stated once, owned by `/file-issue`: every issue carries native GitHub Priority, set at filing time
and verified by reading it back rather than trusting the write response — see item 10 above. Every
issue-to-issue dependency is linked via the native `blocked_by` field, never the `Blocked` label,
which is reserved exclusively for external, non-GitHub prerequisites — a credential, a vendor
delay, a physical action. A native dependency clears automatically when its blocker closes; the
label does not, and carrying both means removing the label by hand after the blocker is already
gone. `/design-issue` follows this rule at filing time rather than restating it.

### Screens and mockups

Five of the active repositories have a screen people use — JaMmusic, CollegeLutheran, AppersonAuto,
TimShermanMusic and HenricksonForSalem — and the repository list `ACTIVE_REPOS` in
`src/shared/repos.ts` marks them as front-end repositories. web-jam-tools, web-jam-back and
WebJamSocketCluster have none, so a skill, hook, script or backend design carries nothing here.

A design whose "Where Things Live" section names a front-end repository, or a file in one, carries a
`## Screens this design changes` section; a design that only mentions such a repository elsewhere in
its text does not. The section
lists each screen the design changes and shows, for each, a phone, a tablet and a desktop
mockup image, or reads "no screen changes" for front-end work that changes nothing anyone sees. A
mockup is a screenshot of a working prototype or a drawn image, saved beside the design document as
`~/Dropbox/web-jam-llms/<Theme>/<topic>-<screen>-<phone|tablet|desktop>.png` and shown in the
document with Markdown image syntax, so Josh sees all three on the Gate 1 page.

`deno task design:lint-doc` refuses a design whose "Where Things Live" names a front-end repository
and has no such section, and one that lists a screen without all three images. `deno task design:lint-plan` refuses
a Gate 2 plan with a row in a front-end repository whose design has no such section, which catches a
screen design whose text never named its repository. The case list is in "Case Lists".

### Ways in to what a design protects

A design that protects an account or a service — a mailbox, a Dropbox account, a GitHub token, a
database, a cloud project — lists every way in to it on each machine and each of the three tools,
in a section headed `## Ways in to what this design protects`. A key in an environment variable is
one way in; a desktop app or command-line tool already signed in is another, and needs no key. A
design that says nothing reaches an account rests on this list.

The list is taken with one read-only command, run by the design run on each machine the design
covers (on the desktop, inside its WSL):

`deno task design:account-routes "<term>"` prints one line per way in whose name, account or
type contains the term, ignoring case — names only, never a value:

- **Signed-in command-line tools**: for each of `dropbox`, `heroku`, `atlas`, `gh`, `gcloud`,
  `tailscale` and `rclone` found on the path, the account it is signed in as (`dropbox running`,
  `heroku auth:whoami`, `atlas auth whoami`, `gh auth status` with its token line dropped,
  `gcloud auth list --format="value(account)"`, the login name from `tailscale status --json`) or
  "not signed in", and each `rclone listremotes --long` remote with its type.
- **Setting names** in the shell it runs in, whose name contains the term.
- **Connected servers** on every tool: Claude Code's from `claude mcp list`, which includes the
  claude.ai connectors; agy's from `~/.gemini/config/mcp_config.json`; Codex's from the
  `[mcp_servers.*]` sections of `~/.codex/config.toml`.
- **SSH hosts** named in `~/.ssh/config`.

It exits 0 when it prints a line, 1 when nothing matches, and 2, naming the tool or file, when a
listing it should take cannot be taken — a status command that times out or answers in a form it
does not recognise, or a configuration file that cannot be read — so a list that could not be
taken never reads as one that found nothing. It writes nothing and runs no installer.

**Browser sessions are always a row of their own.** A browser signed in to an account is a way in
that needs no key, and no command can see which sites a Chrome profile agents can drive is signed
in to. Each account in the section therefore carries a browser-session row, proved by Josh's word.

The section is a table with the columns `Account or service`, `Way in`, `Machine and tool` and
`Proof`. A proof is either the listing command, with a non-empty double-quoted term and what it
printed, or `Josh, <date>:` followed by his words in double quotes. `deno task design:lint-doc`
refuses a design in `~/Dropbox/web-jam-llms/Access_Controls/` that has no such section, and in any
design that has one refuses a row whose proof is neither, and an account with no browser-session
row. Another design that protects something carries the section by the run's judgment and is
checked the same way. The case list is in "Case Lists".

### Blocked-by links on existing issues

Two commands add and remove a blocked-by link on an issue that already exists, in any repository:

- `deno task block-issue --repo <owner/repo> --issue <n> --blocker <m>` adds the link "issue `n`
  is blocked by issue `m`". The blocker is a number in the same repository or `<owner/repo>#<m>` in
  another. It prints the line naming both issues and the exact `deno task unblock-issue` command that
  removes the link again.
- `deno task unblock-issue --repo <owner/repo> --issue <n> --blocker <m>` removes the named link,
  whether or not the blocker is the issue's parent or ancestor, and prints the exact
  `deno task block-issue` command that puts it back.

Apply [Priority Levels](#priority-levels) to the proposed link change before writing.
Each has three outcomes. **The condition holds** — for `block-issue`, both issues exist and the link
is absent; for `unblock-issue`, the link is present — and it makes the change and exits 0. **It does
not hold** — the link is already there, or not there to remove — and it changes nothing, says so,
and exits non-zero; GitHub refusing the link, for a loop or a missing issue, fails the same way,
naming GitHub's message. **It cannot tell** — a lookup fails or its reply cannot be read — and it
**refuses**, changing nothing. `--dry-run` reports what it would change and changes nothing.

Neither command judges whether a link should exist. An agent runs one when Josh names the link, or
when an approved Gate 2 plan row names it, with no permission prompt where the tool keeps an allow
list: an allow entry for each in Claude Code's `~/.claude/settings.json`, written by
`scripts/install-hooks.sh`. The two commands need no special entry under
Codex command cases.
When agy asks is `Operations/agent-remote-access-design-2026-09-26.md`, "How agy asks for approval". A raw `gh api` write to a dependency path is refused on every tool and pointed at
these commands, as `github-write-guards-design.md` states in "Raw writes to an issue's dependency path".

The links an approved plan names on issues that already exist are added by the filing run's one
apply command, with the plan's other changes to existing issues, per "Phase 3 — Filing"; the links
on the issues a plan files are set by `design:file-plan` as it files them. The case list is in
"Case Lists".

### Waiting on someone outside GitHub

Some issues cannot start until someone outside GitHub acts: a vendor answers, an asset arrives, a
physical step is done. Such an issue carries three things, and the filing tools put all three in
place together:

1. the `Blocked` label, as "Native Priority and `blocked_by`" reserves it;
2. a body section headed `## Waiting on`, naming who it waits on, what for, and the days Josh
   checks on it;
3. a repeating reminder on Josh's primary Google Calendar on those days, so the wait is checked
   until it ends.

**In a plan.** Every Gate 2 plan file carries a section headed
`## Waiting on someone outside GitHub`. It reads `none`, or holds one line for each row that
waits: the row's number, who and what it waits on, and the days it is checked, written as
two-letter day names such as `TU, FR`. Josh rules on the days with the plan.
`deno task design:lint-plan` refuses a plan with no such section, a line naming a row the table
does not have, and a line with no days. A follow-up that a run defers to a later design run until
an outside answer arrives is such a row.

**At filing.** `deno task create-issue` takes `--waiting-on "<who and what>"` and
`--check-days <days>`, and `deno task design:file-plan` passes them from the item's `waitingOn`
field. With them the command adds `Blocked`, refuses a body with no `## Waiting on` section, files
the issue, and then runs `deno task issue-reminder create` for it. Before anything is filed it
refuses the `Blocked` label given without them, and either one given without the other. A reminder
that cannot be created leaves the issue filed and labeled; the command names what failed and exits
non-zero, and the filing report does not call that row complete.

**The reminder command.** `deno task issue-reminder` is the one way any tool touches the calendar
for this:

- `create --repo <owner/repo> --issue <n> --days <days> [--time <HH:MM>]` creates a 15-minute event
  that repeats weekly on those days, titled `Check on: <issue title>`. Its description holds the
  issue's address, what the issue waits on, its `Check days:` list, and the command that ends the
  wait. It reads the event back before it reports, and refuses when the issue already has a
  reminder.
  - **Slot selection:** when `--time` is omitted, `create` checks `09:30` New York time first and,
    if any timed event on the calendar overlaps that slot on any of the next 28 days, steps forward
    in 15-minute increments (`09:45`, `10:00`, …, up to `17:00` New York time) to pick the first
    conflict-free 15-minute slot across the next 28 days, printing the chosen time; if every slot
    through `17:00` overlaps a timed event, it refuses and creates nothing. When `--time` is passed
    explicitly, `create` checks only that requested time and refuses if any timed event overlaps it
    on any of the next 28 days, naming the overlapping event. All-day events never count as
    overlaps.
- `list [--repo <owner/repo> --issue <n>]` prints each reminder with its issue and its repeating
  days. Without `--repo`/`--issue`, it searches with `query: "github.com/WebJamApps"` (never
  `"Check on:"`, which misses pre-tool reminders lacking a colon) and keeps events whose description
  holds a `https://github.com/<owner>/<repo>/issues/<n>` URL and whose summary starts with
  `"Check on"` (case-insensitive, with or without a colon) or whose description carries
  `Check days:` or `To end this wait:` (ignoring non-issue links such as `#boards`). Because the
  Google server's display formatter omits `Recurrence:`, when a matched reminder lacks a
  `Check days:` line in its description, `list` expands that issue's occurrences over the next
  14 days (`singleEvents: true`) to recover all of its repeating weekdays in New York time.
- `delete --repo <owner/repo> --issue <n>` deletes that issue's reminder and reads back that none
  remains. It deletes only an event whose description holds that issue's whole address.
- **Response parsing:** `getCalendarEvents` joins formatted events with `\n\n---\n\n` and ends
  every event with `Event ID: <id>` on its final line. The parser splits multi-event replies only
  at real event boundaries (`^Event ID: [^\n]+\n\n---\n\n(?=\*\*)`), verifies that the parsed event
  count equals the `Found N event(s):` header count (failing closed on any mismatch or missing
  `Event ID:`), and parses each block's trailing single-line metadata (`Event ID:`, optional
  `Link:`, optional `Attendees:`, optional `Meeting:`) from the bottom up so `---` dividers or
  `Link:`/`Meeting:` lines inside an event description (such as Zoom invites) never split or
  corrupt parsing.

It reaches the calendar through the Google server already installed on the laptop, started with
the launch settings Claude Code keeps for it in `~/.claude.json`, and it calls three of that
server's tools and no other: `createCalendarEvent`, `getCalendarEvents` and `deleteCalendarEvent`.
No model takes part, and no new sign-in is made. When the launch settings, the server or a reply
cannot be read, it **refuses** and changes nothing.

**When the wait ends.** `deno task edit-issue --remove-label Blocked` deletes the issue's reminder
after the label is removed, and reports both. What becomes of the reminder of an issue
closed with its label still on is designed in
`~/WebJamApps/web-jam-tools/skills/backlog-groom/design.md`, "What it checks". The case list is in "Case Lists".

### Priority Levels

Stated once, owned by `/file-issue`. A Priority level says when to work an issue. The filing agent
starts with the first matching level, reading from the top, then applies the limits below.

| Level | Means | Fits when any one of these is true |
|---|---|---|
| Urgent | Work this first | Something live is broken, exposed or losing data. Josh says it is urgent. |
| High | Work this next | A defect costs something every time it is hit, such as a wrong result, wasted tokens or an extra review round. A High issue is waiting on it. |
| Medium | Planned work | Nothing above fits. This is the default. |
| Low | When there is time | It is nice to have, and nothing waits on it. |

**Limits on an open issue’s Priority.** Apply these together to the proposed result. A ceiling never raises a lower issue.

- Count open native Epics separately in each repository. Use the locally configured per-repository limit from `WJT_MAX_URGENT_EPICS` after excluding Epics labelled `Needs Design` from the count. The exception affects only that count.
- A child can rank no higher than its parent Epic. Verify the direct parent under [Epic hierarchy](#epic-hierarchy), including across repositories.
- An issue waiting on an open GitHub prerequisite or carrying the external `Blocked` label can rank no higher than High. A closed prerequisite by itself imposes no limit.

**A level passes down the whole chain.** Use each waiting issue’s final level after applying
the limits above. Every open prerequisite along its chain must carry at least that level.
The highest such level sets the minimum, regardless of how many issues are waiting. Read
native dependency links on GitHub and the proposed links in the plan. Ignore body prose.
If a prerequisite’s minimum exceeds its limit, identify the conflicting issues and refuse
the proposed combination. Never raise a prerequisite past its limit.

**Check the proposed result.** One module, `src/shared/priority_chain.ts`, takes current facts and proposed changes. It returns affected issues with their permitted levels, required raises and any conflicts, each with the responsible issue and reason. Checking alone makes no writes. Read native Priority, type, state, labels, parents, children and open dependencies in both directions. Use repository and number together, page through results, skip pull requests, stop at closed blockers and visit each relation once per change. Resolve existing links even outside the starting repository. For a possible change to the count, include all competing Epics in the affected repository. Distinguish a verified absence of a value from a read failure. If the check cannot establish a required fact, stop and name it.

Project the complete set of changes together, including planned rows, labels implied by external waits, removals of `Needs Design`, conversions, reparenting and links made after creation. Include affected descendants and waiting issues. Keep existing repository choices when filing. Offer the highest permitted alternative for a conflict, naming the affected Epic or prerequisite. Never replace an Epic, lower an existing issue or change an approved level silently. A switch belongs to Choosing the Urgent Epic. Unrelated pre-existing discrepancies can be reported without blocking independent changes.

**Before Gate 2.** `deno task design:lint-plan` combines the required `## Dependencies` section with live facts, including for existing issues edited by the plan. Resolve planned references by row. Refuse every invalid row or dependency inversion, naming the rows and linked issues. For a lower external prerequisite accept only a valid, explicit raise in `## Priority raises on existing issues` (`- <repo>#<num> "title": <current> -> <target>`). Check the current and proposed levels and require coverage through the whole open chain. Josh approves the resulting levels and changes together. A plan with no dependencies still passes the other checks.

**When writing.** Use this check in `deno task create-issue`, `design:file-plan`, `edit-issue`, `block-issue` and `unblock-issue` and the grooming apply command. Include every operation that changes a relevant field or link, even if Priority itself is omitted. Leave unrelated edits alone. A dry run reads the necessary facts, reports the proposed changes or refusals and writes nothing to GitHub. Route skill edits and Epic conversions through the guarded commands. Direct changes in GitHub can still cause drift.

Validate the full selection before the first write and refresh affected facts before each dependent step. Use only authorized changes. For a standalone link or level change the same command raises lower or unset open prerequisites to their required minimum and names each raise. A filed plan uses only the approved raises. Never lower a blocker merely because its minimum fell. Removing a link or clearing a wait grants no automatic promotion. No separate close-time scan is needed.

Order each connected set so each step preserves valid relationships and introduces no new violation. Lower descendants before their parent, release an old position before assigning it, and raise prerequisites and parents before advancing dependents and children. When new rows need identifiers, create them with their approved metadata, resolve the identifiers, then validate the actual links before attaching them. Check interim states too, including label and type changes. If no safe order exists, refuse before starting. A change to live inputs that invalidates the proposal stops the affected work.

Read back each change and check the resulting relationships. On a failed write, unreadable response or unresolved mismatch, stop dependent writes, identify confirmed changes, the failure and untouched work, and return non-zero. Reread on retry and skip confirmed steps. Report success only after verification. See [Priority eligibility cases](#priority-eligibility-cases) and [A level passed down the chain](#a-level-passed-down-the-chain).

The Priority check owns ranking and shares. Choosing the Urgent queue owns coordination.

### Issue Titles

Stated once, owned by `/file-issue`: item 17 above. `/design-issue`'s plan-table titles and its
closeability rule (see "Closeable, Always" above) follow that same item rather than a second copy.

### Announcing the Permission-Prompt Count

Before the first issue write of a filing run, on either skill, the run states how many permission
prompts filing will raise and that switching the session's permission mode for the filing silences
them, for the duration, persisting nothing. This is stated once here because it binds both skills
identically: `/design-issue` announces it entering Phase 3 filing, and `/file-issue` announces it
at its own step 0, whichever skill is filing in that moment.

### The Rendered Page

A design document is two files: the text file agents write and edit, and the page
`scripts/render_design_doc.ts` builds from it, which is what Josh reads in Chrome. Gate 1 approval
is tied to the text file.

**The revision table is the first thing under the title.** On every design document's page the
renderer places the revision table directly under the title, before every other section, wherever
it sits in the text file, so a document whose file still holds it lower down reads the same as one
that does not.

**Scroll the revision table from the top.** When the revision table is wider than its viewing area, its only horizontal scrollbar sits directly above the column headers. The slim track is 8 CSS pixels high. Dragging its thumb reaches every column while keeping the reader on the same row. The control accepts keyboard focus and the arrow keys. Its accessible name is “Scroll the revision table horizontally”. Tall tables retain their vertical scrollbar.

The renderer measures the visible and full table widths after layout and updates the top control when paging, resizing the window, or opening or closing navigation changes those widths. The control takes up space only when the columns overflow and disappears in print. The rule applies regardless of the number of rows.

**Every table on a design document's page shows its newest rows first.** In the text file every
table is written oldest first, and a new row is added at the bottom; on the page of a design
document every table is shown bottom row first, so the newest content is at the top. The premises
table — the table under the `Load-bearing premises` heading — is sorted by its `Proved` date,
newest first, with rows of the same date shown bottom row first.

The Gate 2 plan page is the one page whose tables keep the order the file holds: its rows are the
filing order, the epic first and each child in dependency order, and Josh checks that order before
he approves it. `deno task design:lint-plan` tells the renderer it is building a plan page; Gate 1
and every other render build a design-document page. The text files are not rewritten, and the
document checker keeps requiring the revision table to run oldest to newest in the file.

**Table page size.** A table with more than 10 rows offers 10, 20, 30 and all, previous and next
buttons, and a count of the rows shown. The Gate 2 plan table starts with **all** selected, so every
planned row is visible in filing order in the one Chrome page. The page shows the total row count
above that table when it opens. Other tables with more than 10 rows start with 10 rows a page.
Tables with 10 rows or fewer display every row without paging controls. The first page of each
history table shows its newest entries. Printing the page prints every row.

**Images come from files beside the document.** The page renders Markdown image syntax,
`![alt text](file.png)`, as an image sized to the page, for a `.png`, `.jpg`, `.webp` or `.svg` file
in the document's folder or below it. A web address or a path outside that folder is not loaded and
is shown as text, so a design page never fetches anything from the internet; raw HTML, an `<img>`
tag included, stays escaped. `deno task design:lint-doc` refuses a document whose image file does
not exist, naming the path, so Gate 1 never opens on a broken image. The case list is in "Case Lists".

**Text that differs from the version Josh last approved is highlighted in yellow.** On a design
document's page, every heading, paragraph, list item and table row that is new or changed since the
approved text carries a subtle, dark-mode-readable yellow tint on the changed text or row (around
`8%–9%` yellow background opacity, e.g. `rgba(250, 204, 21, 0.08)`–`0.09`, with a thin `2px` yellow
left accent and transparent table container — never a bright or solid yellow fill over an entire
table so dark-mode text stays easy to read), and a small yellow "removed here" marker stands where
approved text was deleted. A line at the top of the page reads "N changes since you approved this
on <date>", with a button that moves to the next change and a button that hides the highlights. A
page with no approved text to compare against shows no highlights and no such line. The Gate 2 plan
page is never highlighted.

**Upgrading a four-column revision table to five columns highlights only real row changes.** When
`pairModifiedBlock` in `scripts/render_design_doc.ts` compares a revision table whose approved
baseline used the 4-column schema (`Version`, `Date`, `Epic / Issue`, `Summary`) against a revised
table using the 5-column schema (`Version`, `Date`, `Epic / Issue`, `Why`,
`Added / Modified Requirements`), a 5-cell revised row whose first four cells match a 4-cell
baseline row verbatim and whose fifth cell is `—` (em-dash) or empty is treated as unchanged and
receives no yellow highlight. An older row whose first four cells changed, an older row whose fifth
cell carries real text (such as `Added:` / `Modified:` section links), or any newly added revision
row is still highlighted yellow. Other tables and revision tables whose column schema did not
change from four to five keep exact cell-array comparison. The literal cases live under
"Revision table four-to-five column diff" in "Case Lists".

The approved text is one rolling baseline copy beside the Gate 1 record, replaced on each approval and pruned when its design document no longer exists:

1. **Saved on every approval.** When `deno task design:gate1-approve` records Josh's approval, it atomically writes the exact approved Markdown to `~/.claude/state/design-gate1/<hash of the design document's absolute path>.approved.md`, replacing any earlier copy, so later edits between runs (such as cross-design pointer updates or direct fixes) never destroy the last-approved baseline.
2. **Backfilled when a revision starts, with visible status.** When `deno task design:match-design` resolves an existing canonical document whose content still matches its Gate 1 record's `approvedFingerprint`, it writes `<hash>.approved.md` if missing (or refreshes it to match the approved text) and leaves any existing copy untouched once edits have begun. `design:match-design` always prints a one-line baseline status after resolving an existing document: synced (when copied or replaced), kept existing (when a copy already exists while edits are open), or **MISSING** (when the document already differs from its last approval and no `.approved.md` exists, stating that yellow highlights will be unavailable at Gate 1 until re-approved).
3. **Read at Gate 1, reported clearly, and maintained across renames and deletions.** `deno task design:gate1` reads `<hash>.approved.md` and hands it to the renderer so every change since the last approval highlights in yellow, printing the change count against the baseline date. When a previously approved document (`record.approvedAt` or `record.premiseRowsSource === "approval"`) has no `.approved.md` (`NotFound`), `design:gate1` prints a clear warning on stdout and renders a subtle notice bar at the top of the HTML page (`"No approved baseline copy was found for the <date> approval — yellow revision highlights are unavailable for this presentation; approving Gate 1 will save a fresh baseline."`) without refusing Gate 1; brand-new unapproved documents and Gate 2 plan pages show no notice bar. Any read or permission error on an existing `.approved.md` still fails closed. `deno task design:rename-doc` moves the copy with the Gate 1 record, and `deno task tools:check` deletes any orphaned copy whose design document no longer exists. The literal cases live under "Rolling approved baseline copy and missing-baseline reporting" in "Case Lists".

The copy never goes in Dropbox and is never read as the design: it is the single rolling base the highlights are drawn from, and nothing else.

**Heading anchors for section links.** `scripts/render_design_doc.ts` assigns a deterministic
`id="<slug>"` attribute (via `slugify(heading)`, deduplicating repeated slugs in document order
with `-2`, `-3`, … across all heading levels) to every `<h2>`, `<h3>`, and `<h4>` heading — not
only `<h2>` — so clickable `[Section Name](#slug)` links in the revision table's
`Added / Modified Requirements` column jump straight to any `##`, `###`, or `####` requirement
section in Chrome.

**Opening the page in Chrome.** Both `deno task design:gate1` and `deno task design:lint-plan` open
the rendered dark-mode HTML page through `defaultOpenBrowserImpl` in `src/design-issue/gate1.ts`
and **verify** Chrome accepted it before `design:gate1` opens the Gate 1 record or the session asks
Josh for Gate 1 approval. Because agy's command runner tears down the shell's process group the
moment `deno` exits, a bare fire-and-forget `spawn()` + `child.unref()` child is killed before
Google Chrome finishes handing off the tab — and even a detached `setsid --fork` spawn gives no
proof the tab opened unless the handoff itself is verified. `defaultOpenBrowserImpl` therefore
enforces four checks and fails closed on any failure:

1. **Dark-mode HTML verified:** reads the rendered `.html` file before launching Chrome and
   refuses if the file is missing, empty, or does not carry `data-theme="dark"` on its opening
   `<html>` tag.
2. **Binary present (`google-chrome` found as an executable on `env.PATH`):** refuses before
   spawning with `"google-chrome was not found on PATH"` if absent.
3. **Warm handoff verified (Chrome already running — checked via `pgrep -x chrome` or injected
   probe):** runs `<resolved google-chrome> file://<absHtmlPath>` synchronously with `DISPLAY` set
   to `display || Deno.env.get("DISPLAY") || ":0"`, `stdout: "piped"`, `stderr: "piped"`, and a
   10-second timeout. It succeeds **only** when the command exits `0` AND stdout contains
   `"Opening in existing browser session."` (which proves Chrome's running session accepted the URL
   on both Wayland and X11, where X11 `xdotool` cannot inspect Wayland windows). Any non-zero exit,
   timeout, or missing handoff line **refuses** and prevents `design:gate1` from opening the Gate 1
   record.
4. **Cold start verified (no Chrome process running):** spawns
   `setsid --fork <resolved google-chrome> file://<absHtmlPath>` (falling back to detached spawn
   if `setsid` is unavailable), waits briefly for process startup, and verifies a live `chrome`
   process exists (`pgrep -x chrome` exits `0`). If no live `chrome` process is confirmed or spawn
   fails, it **refuses** with `"Failed to launch Google Chrome: <reason>"` and `design:gate1` does
   not open the Gate 1 record.

Until every presented design document's dark-mode HTML page is verified open in Google Chrome, the
session stops and reports the failure — it never asks Josh for Gate 1 approval without verified
Chrome presentation. The case list is in "Case Lists" under "Chrome launch detached session".

### The model-label rule

[How the order is used](model-tier-order.md#how-the-order-is-used) defines the permitted
model-label sets and what work each single label permits. This
document designs how the filing tools apply that policy, not a second policy list. The shared
module `src/shared/model_label_rule.ts` provides two readers:

- **The label check.** It reads the model vocabulary from `skills/fix-labels/model-labels.json`
  and applies the tier-order policy, its permitted sets and its escalation-reason rule included:
  a missing model label refuses except on a human-only issue, a set the policy does not permit
  refuses, and a reason the policy requires refuses when it is blank; the check tests that the
  reason is non-empty and never judges what it says. Unknown labels do not acquire model
  eligibility.
- **The plan-cell reader.** It splits a `Model tier` cell on `/`, trims each name and strips
  Markdown decoration. Each name must be a personnel label or a known model label. It returns the individual
  labels; the label check then judges the combination. Multiple labels offer a choice and are
  never required merely to permit a model in the shared coding lane.

Every filing tool reads the same module. `design:lint-plan` parses each tier cell and checks the
labels alone, because the table has no escalation-reason column. `design:file-plan` parses each
row, merges explicit `labels` and checks the full policy with that row’s `escalationReason`, the
epic included, before any create and in `--dry-run`. `create-issue` checks again before creation.
The issue-create guard’s existing copy of the policy is held to the shared module by parity tests;
its widening is sequenced with the shared policy before a plan depends on newly accepted values.

- **The high-consequence floor check.** `src/shared/model_label_rule.ts` exports a deterministic
  floor check (`highConsequenceFloorViolation`) called by `design:lint-plan`, `design:file-plan`,
  and `create-issue` to enforce the top-lane path, size, lower-lane refusal, and required-lane rules
  defined in [Triage](model-tier-order.md#triage-which-label-an-issue-gets).
  - The check inspects a non-Epic coding row or issue's `Size` estimate, title prefix, and
    `## Files changed` section against the high-consequence criteria in the tier-order design,
    refusing any lower-lane label set and naming the triggering path or size. Human-only manual
    verification rows are exempt.
  - On `create-issue` and `design:file-plan`, if a non-Epic coding issue body omits `## Files changed`
    entirely, the check fails closed and refuses until the target files are declared.
  - The literal enforcement cases live under "High-consequence Sol / Opus floor" in "Case Lists".

The integration cases in “Case Lists”, under “The model-label rule”, cover plan lint, file-plan dry-run and stubbed filing. They use the literal inputs and expected decisions from Model-label cases. Backlog drift is specified in [What it checks](../skills/backlog-groom/design.md#what-it-checks). For model assignment during setup, see “Issue labels follow the working model”. The filing-tool maintainer owns parity between the shared reader and the guard copy across all three surfaces.

### Issues filed from a design point at it

An issue filed from a Gate-1-approved design carries no requirement text. Its body holds scope,
build mechanics and repository facts, a pointer to the design document, and the instruction to stop
and say so if that path cannot be read. Each acceptance criterion names, in quotation marks, a
heading the design has — for example "builds 'The header line' as written" — or carries a
backtick-quoted command that must pass. The design document is the one place a requirement lives,
so nothing in the issue drifts when the design is revised.

An issue names one design document: the one that owns the work. Where the work needs something
another design owns, the owning design's section references it, naming that document and section,
and the issue does not. `deno task design:file-plan` and `deno task create-issue` refuse a body
holding more than one full path to a design document, as "The step-zero lookup" reads paths, naming
each. `deno task edit-issue` refuses a new body that holds more than one such path and more than the
issue's current body holds, so `deno task design:rename-doc` and any other edit of an issue not yet
corrected still goes through; when it cannot read the current body it **refuses**. Open issues filed before this rule are corrected by one later design run, because adding a missing
reference changes an approved design and an agent's issue never does that.

`deno task design:lint-plan` refuses a `Closes when` cell that names a heading the design document
its row's `Design` cell names does not have. `deno task design:file-plan` reads each item's design
from that item's `designDoc` field, and from the plan's `designDoc` field for an item that carries
none. Before the first issue is filed it refuses an item with no design either way, an item whose
body's one design path is not its design, and a body whose acceptance criterion names a heading
its design does not have, or names neither a heading nor a backtick-quoted command. Headings match as written, ignoring case
and the leading `#` marks. An issue filed with no design behind it keeps its full requirements in
its body, per `/file-issue` item 4. The case list is in "Case Lists".

**A criterion never writes out what the design states.** `deno task create-issue` and
`deno task design:file-plan` read every acceptance-criterion line of a body that names a design.
They remove the line's double-quoted spans and backtick spans, and refuse the line when what is
left contains, in any capitalisation, any of these: `outcome`, `refuse`, `proceed`,
`fails closed`, `fails open`, `cannot tell`, `cannot be read` or `unable to determine`. A word
that only begins with one of them, such as `outcomes`, `refused` or `proceeds`, counts. The refusal
names the item and the line, before the first issue is filed. When the body or the design cannot
be read, the command **refuses**, as it already does. An Epic and a human-only issue are not
checked, as above. The check catches outcome wording only; a paraphrase in other words is caught
by reading the issue against its design. The case list is in "Case Lists", under
"Outcome wording in a criterion".

**Everything Josh reads traces to what he decided.** An issue's title and body, a pull request's
title and description, and a comment state the design as it stands now, and every claim in them
traces to a requirement or decision Josh made; a claim nobody verified says so. When a decision
changes, the body or description that carries it is rewritten in the same turn: a new title or an
added comment is never the fix, and a decision is never left only in the conversation. Before an
issue is handed to an agent, its body is read against the current decision and corrected first.

### Files changed on every ordinary issue

Every ordinary issue names the files it changes in a `## Files changed` section: a level-two
heading that begins with those words, matched without regard to case, followed by at least one
line that begins `- `, each file verified to exist in the repository or named as new.
`deno task create-issue`, `deno task design:file-plan` and a body-replacing
`deno task edit-issue` **refuse** a body without it, naming the section, before anything is
written. An Epic, a human-only issue and an issue labelled `Needs Design` are not checked: an
Epic's children carry its files, a manual step changes no repository file, and an issue waiting on
design gains its files when its body is rewritten at the end of its design run. An
`edit-issue` call that replaces no body is not checked.

**Older issues gain the section once.** Every open `WebJamApps/web-jam-tools` issue the rule above
checks enters the pass when its heading is missing or the section contains no bullet. The agent
reads the issue and checks the files against the repository. For this pass it writes one bullet
per file, preserving counts and qualifications beside the path and keeping section-wide notes
below the bullets. Work entirely outside a repository gets a bullet explaining what it produces.
For an unclear list, including a retired path, the agent shows Josh a table with the issue, the
proposed list and the uncertainty, and waits for his ruling before editing that issue.

A body-replacing `deno task edit-issue` changes the files section and signs the body under the
rule in Issue author. The agent compares the
result with the live body it started from. An issue whose work appears finished or obsolete goes
to Josh with the evidence before any edit or close. The close command and reasons are under
“Every row that changes a skill is checked against the other issues that change it”.

The following Bash query reports one count and the issue numbers across all pages. Run it at the
start and again after the approved repairs and closes. Success is exit zero with a count of zero.
Inspect the repaired lists against their originals separately to verify each file and its notes.

```bash
set -o pipefail
gh api --paginate --slurp 'repos/WebJamApps/web-jam-tools/issues?state=open&per_page=100' | jq -c '
def ordinary:
  .pull_request == null and .type.name != "Epic" and
  ([.labels[].name] | (index("Josh") == null and index("Needs Design") == null));
def valid_files:
  reduce ((.body // "") | split("\n")[]) as $line ({inside:false, valid:false};
    if ($line | startswith("## ")) then .inside = ($line | test("^## files changed"; "i"))
    elif .inside and ($line | startswith("- ")) then .valid = true
    else . end)
  | .valid;
[.[][] | select(ordinary and (valid_files | not)) | .number] | sort | {count:length, issues:.}
'
```

**The skills already carrying several open issues are sorted in the same pass.** Once every open
issue has its files list, the agent takes each skill whose `SKILL.md` two or more open
`WebJamApps/web-jam-tools` issues change, Epics left out, and proposes one of the four answers of
"Every row that changes a skill is checked against the other issues that change it" for each of
those issues: folded into another of them, after another of them, separate with its reason, or
closed with its why. It shows Josh the proposals as one table, one row per issue, and acts only on
the rows he approves. A folded issue's work is written into the issue it joins through a
body-replacing `deno task edit-issue`, and the folded issue is closed with
`gh issue close --reason "not planned"` and a comment naming the issue it went into. An `after`
row is linked with `deno task block-issue`. A `closed:` row takes the close reason specified in
“Every row that changes a skill is checked against the other issues that change it”. A separate
row changes nothing.

For the second sort, read the entire files section of each open non-Epic. Identify local skill
files wherever they occur in that section and compare the resulting pairs with the first approved
table. Carry forward the approved outcomes on the pairs they covered. Show all newly uncovered
pairs, including a new counterpart on a previously sorted skill. Give each affected issue one row
with its skill names, counterparts and proposed outcome for each relationship. An issue appearing
under three skills still takes one row. Apply only the rows Josh approves. The case list is "Files changed on every ordinary issue" in "Case Lists".

### Test commands an issue names

An issue names only commands that the repository they run in provides, so a worker runs its
`## How to test locally` section and checks off its acceptance criteria exactly as written, never
swapping in a command of their own. Four tools check this before they write anything:

- `deno task create-issue` and `deno task design:file-plan` read every command in a body's
  `## How to test locally` section and in its acceptance criteria: each backtick span, and each
  line of a fenced code block.
- `deno task design:lint-plan` reads every backtick span in each row's `Closes when` and `Tests`
  cells.
- `deno task edit-issue`, when it replaces a body, reads the same two sections of the new body and
  checks only the commands that the same sections of the issue's current body do not already hold
  word for word, so an edit never stops on a command the issue carried before.

An Epic and a human-only issue are not checked, since neither has a testing section.

**The commands it checks.** On a fenced line, a leading `$ ` is dropped, a line ending in `\` is
joined to the next, and a blank line or one beginning `#` is skipped; a `#` line inside a fence never
ends a section. Each backtick span and each fenced line is split at `&&`, `||`, `;` and `|`, and each
part loses any leading `NAME=value` settings. A part is checked when it takes one of these forms:

1. `npm test` or `npm t`: needs a `test` script in `package.json`.
2. `npm run <name>` or `npm run-script <name>`: needs the `<name>` script in `package.json`. A bare
   `npm run`, which lists the scripts, is not checked.
3. `npx <name>`, where `<name>` is the first word after `npx` that does not begin with `-`: needs a
   command an installed package provides, which is a key of the `bin` entry of a top-level
   `node_modules/<package>` record in `package-lock.json`, or, in a repository with no
   `package-lock.json`, a package named under `dependencies` or `devDependencies` in `package.json`.
4. `deno task <name>`, where `<name>` is the first word after `deno task` that does not begin with
   `-`, skipping the value that follows `--config`, `-c` or `--cwd`: needs the `<name>` key under
   `tasks` in `deno.json`.

Every other part, such as `npm install`, `npm ci`, `deno test`, `node` or `gh`, is not read. A
backslash-escaped backtick is text, not the edge of a span. The check asks whether a command
exists, not whether a test file it names exists, since an issue often creates that file.

**The repository it checks against.** A command is checked against the repository the issue is in:
the repository `create-issue` is given, the plan item's repository, the plan row's `Repo` cell, or
the edited issue's repository. When that repository has no `package.json`, for forms 1 to 3, or no
`deno.json`, for form 4, the command runs in another repository, and it passes when any active
repository holding that file provides it. A `--config` value inside an active repository's
canonical clone, `~/WebJamApps/<Repo>/` or `/home/example/WebJamApps/<Repo>/`, names that repository
for the `deno task` it precedes. Every file is read from the repository's `dev` branch on GitHub
through `gh api`, so every tool reads the same files.

**A name the issue adds.** A script, task or command that the issue itself creates is not on `dev`
yet. Its name passes when the issue's title or its `## What this builds` section holds it, with no
letter, digit or `_` directly on either side, and no `:` or `-` directly on either side when a
letter, digit or `_` continues past it (so a title such as `design:check-skill-revision: compare ...`
passes, while `backlog-groom:apply-all` and `x:backlog-groom:apply` do not match
`backlog-groom:apply`); for a plan row, when the row's title holds it under the same rule. An issue
that builds a task names it there in any case, since that section says what is built.

**The three outcomes.**

1. Every checked command is provided by its repository or added by the issue: the tool proceeds.
2. A command is neither: the tool refuses before it writes anything, naming the issue or plan row,
   the command, the repository and the file it read, and saying to use a command that repository
   provides or, when the issue adds it, to name it under `## What this builds`. `design:file-plan`
   refuses before the first issue is filed, and `edit-issue` before the body is replaced.
3. A file cannot be read, because `gh` fails for any reason other than GitHub answering that the
   file does not exist, or the file is not valid JSON: the tool **refuses**, naming the repository
   and the file. A file GitHub reports as not existing means the repository has none.

The literal cases are in "Case Lists", under "Test commands an issue names".

### Dated runbook names refused before filing

Every runbook carries an undated `<topic>-runbook.md` filename per "Manual Steps & Runbooks". So a
dated runbook name never slips past design review or issue filing only to stop an implementation
agent later at `deno task design:lint-runbook`, five tools share one checker module
(`src/shared/dated_runbook_names.ts`) that imports `findDateInRunbookFilename` from
`src/design-issue/lint_runbook.ts` and refuses dated runbook filenames before writing anything:

- `deno task design:lint-doc` checks the design document body, skipping the revision table,
  `## Load-bearing Premises`, `## Appendix*` sections, and fenced code blocks — the same body scope
  used by "Paths the design names".
- `deno task design:lint-plan` checks every data row of the Gate 2 plan table (all column cells).
- `deno task create-issue` and `deno task design:file-plan` check every issue body — including
  Epics and human-only issues, since both carry runbook paths — skipping `## Non-goals` and
  `## Repo audit` sections. `design:file-plan` refuses before the first issue is filed.
- `deno task edit-issue`, when replacing a body, checks the same sections of the new body and
  refuses only dated runbook filenames that are not already present in the issue's current body, so
  an unrelated edit on an older issue is not blocked while adding a new dated runbook name is
  refused before the body is replaced.

**What counts as a dated runbook path.** Two shapes are checked on every inspected line:

1. **Dated runbook or manual-steps path:** Any `.md` or `.html` path or filename token outside a
   fenced code block whose basename contains `manual-steps` or `runbook` (case-insensitive) and for
   which `findDateInRunbookFilename(basename)` returns a matched date. Dated design documents
   (`*-design-YYYY-MM-DD.md`), dated issue plans (`*-issue-plan-YYYY-MM-DD.md`), and session
   checkpoints do not contain `manual-steps` or `runbook` and are never flagged.
2. **Dated path passed to `design:lint-runbook`:** Any path argument following
   `design:lint-runbook` (skipping leading `--flag` options, checked both inline and inside fenced
   code blocks) for which `findDateInRunbookFilename(arg)` returns a matched date, even when its
   basename does not contain `manual-steps` or `runbook`.

**Rename-source carve-out.** A match under shape 1 is permitted when that same line explicitly names
a rename or replacement from the dated source to an undated runbook target: the line carries a
rename verb (`rename`, `renaming`, `renamed`, `move`, `moving`, `moved`, `mv`, `replace`,
`replacing`, `replaced`, or `formerly`, case-insensitive word boundary) and a direction marker
(`to`, `->`, or `→`) leading to a `*-runbook.md` or `*-runbook.html` target whose basename returns
`null` from `findDateInRunbookFilename`. Shape 2 (`design:lint-runbook <dated-path>`) has no
carve-out and is always refused.

**The three outcomes.**

1. No offending dated runbook path is found: the tool proceeds.
2. One or more offending dated runbook paths are found: the tool refuses before writing anything,
   naming the document, plan row, or issue, each offending filename and matched date, and saying to
   use `<topic>-runbook.md`.
3. Required input cannot be read (such as an unreadable design document, plan file, or current issue
   body in `edit-issue`): the tool **refuses** (fails closed) and writes nothing.

The literal cases are in "Case Lists", under "Dated runbook names refused before filing".

### History tables point at the body

The revision table's audience is a human reader reviewing why the design changed and jumping straight
to the added or modified requirements — **never a code review**. A revised table uses five columns:
`Version`, `Date`, `Epic / Issue`, `Why`, and `Added / Modified Requirements` (older rows carry `—`
in the last column when a table is widened, and unrevised older 4-column `Summary` tables remain
accepted). Each new row's `Why` cell states in plain language **why** the design changed without
rewording requirements or listing implementation detail (backticked code or command spans,
repository file paths, or CLI flags). Its `Added / Modified Requirements` cell lists clickable
Markdown anchor links labeled `Added:` and/or `Modified:` (for example,
`Added: [Section Name](#section-name); Modified: [Other Section](#other-section)`), pointing
directly to existing `##`, `###`, or `####` headings in the document. The decision record's outcome
cells likewise name, in quotation marks, the body section that holds a requirement rather than
rewording it. Josh's own words, the reason an alternative was rejected, and a scope ruling that
holds no requirement are not rewordings of the body; a scope ruling names "What Stays Out of Scope"
or the section that holds what it took in.

`deno task design:lint-doc` checks the rows it can tell are new:

1. **Decision record:** each decision-record row after the count stored at the document's last Gate 1
   approval must name at least one heading the document has, in double quotation marks.
2. **Newest revision row — requirement links:** when the table carries an
   `Added / Modified Requirements` column, the newest row's cell must carry at least one clickable
   Markdown section link `[Heading Text](#slug)` preceded by `Added:` or `Modified:` (case-insensitive)
   where `Heading Text` matches an existing `##`, `###`, or `####` heading in the document
   (case-insensitive) and `#slug` matches `slugify(Heading Text)`; broken or unlinked section names
   fail, naming the version and offending link. On a legacy 4-column `Summary` table without that
   column, the newest row's `Summary` cell must still name at least one existing heading in double
   quotation marks (or via a clickable `[Heading Text](#slug)` link).
3. **Newest revision row — no code-review tokens:** on the newest row's `Why` cell (or legacy
   `Summary` cell), `deno task design:lint-doc` strips every double-quoted section-heading span
   (`"..."` and `“...”`) and clickable section link (`[...](#...)`) and **refuses** the remaining
   text if it contains any code-review artifact:
   - a backtick-quoted span (`` `...` ``),
   - a repository file path token starting with `scripts/`, `src/`, `skills/`, `hooks/`, `test/`,
     `docs/`, `git-hooks/`, or `.github/`, or
   - a CLI long-flag token (`--[a-z][a-z0-9-]*`).

Refusals name the revision version and the offending token, explaining that the revision table is
for human readers (state why the design changed and link added/modified requirement headings, not
code-review detail). Because double-quoted heading spans and section links are stripped before
scanning, a heading that itself contains backticks (such as `"The \`/design-issue\` workflow"` or
`[The \`/design-issue\` workflow](#the-design-issue-workflow)`) passes. Older revision rows and
earlier decision-record rows pass untouched. A document whose Gate 1 record holds no stored count
has its newest revision row checked and no decision row, until its next approval stores a count. The
check catches missing or broken requirement links and code-review tokens automatically, while
whether the `Why` prose clearly explains *why* without paraphrasing requirements is read at Gate 1.
The case list is in "Case Lists".

### Paths the design names

Every file, folder, log, state record or setting that a design's mechanism creates, reads or writes
at runtime is listed with its full path under "Where Things Live"; a bare name such as "the log" or
"a state file" does not count. Before Gate 1 the run walks the workflow sections, lists each artifact
they imply — a weekly job that can fail implies a log; a step recorded so later runs skip it implies
a state record — and confirms each has a path there. That walk is judgment the checker cannot do.
An issue's acceptance criteria never name an artifact the design has not given a path; where one
would, the design is fixed first and presented at Gate 1 again.

`deno task design:lint-doc` fails a document whose body names a path that "Where Things Live" does
not cover. The body is every line outside fenced code blocks and outside the revision table, the
`Load-bearing Premises` section and every section whose heading begins `Appendix`. A path is a
backtick-quoted token that starts with `~/` and has more after it, or starts with `/` and holds a
second `/`, and has no space outside a `<…>` placeholder. A path is covered when "Where Things Live"
holds a backtick-quoted token equal to it or to a folder it sits in, ignoring one trailing `/` on
either side; a token there holding a `<…>` placeholder counts as the folder named by the text
before its first `<`, and covers that folder and everything in it. A
document that cannot be read is refused.

Its case list, as literal inputs, is in "Case Lists".

### Building waits for Gate 1

Every design document names the repository files that implement it, in "Where Things Live", on a
line that begins `- Implemented in`, names the repository in backticks, and lists each file or
folder in backticks after a colon. A folder covers every file in it. `deno task design:lint-doc`
refuses a document whose implemented files overlap another design document's — the same file, or a
file inside a folder the other claims — naming both documents and the path, so each file has one
owning design.

Git's machine-wide `pre-push` hook, the same one that runs the copy check in "One document owns each
rule", runs `deno task design:check-gate1` on every push. It refuses the push when a file the pushed
commits change since the branch left `dev` is implemented by a design whose Gate 1 record reads open
or changed since approval, naming the file, the design and its state, and telling the agent to
present that design with `deno task design:gate1`. A file no design names is not checked. This is a
workflow guard: when the hook cannot read a design document, or the machine holds no Gate 1 record
for the owning design, it lets the push through and says which design it could not check.

The case list is in "Case Lists".

### Epic hierarchy

An Epic is always a top-level issue. It cannot have a parent. Only a non-Epic issue may be attached directly to an Epic. This applies across repositories, at every priority and regardless of labels or issue state. Separate Epics can share a design. A dependency between them belongs in the blocker list only when one actually blocks the other.

Check native types and parent links for the proposed result at planning, dry run, creation, linking, reparenting, type conversion and reopening. Resolve row references and GitHub citations before the first write. Recheck live links immediately before changing them. Reject any operation that creates nesting, including promoting an attached child to Epic or attaching an Epic through an intermediate issue. A missing type, parent read or incomplete child list leaves the affected operation pending.

On discovery or resume report an existing conflict with both issue links. Do not expand the invalid relationship, inherit priority through it, dispatch its work or count it as complete. Continue independent work. Permit an explicitly approved correction that removes the invalid parent link. Preserve the issue, its own children, assignments and independent dependencies. Verify both ends after removal and refresh before using the corrected selection. Never silently change types or invent a blocker.

**Checks.** In disposable fixtures try a planned Epic under another row, a cross-repository link, a parent added during validation, a type conversion and an existing violation on a later page. Verify no writes on refusal. Verify direct non-Epic children, independent Epics with a real prerequisite, and an approved detachment that keeps all direct work intact.

### Epics, repositories and sub-issues

Use [Epic hierarchy](#epic-hierarchy) for all parent and child checks. Every non-epic plan row names its epic. Work whose children sit in more than one repository, and the
epic that holds it, live in web-jam-tools. `deno task design:lint-plan` fails a non-epic row whose
`Epic / child of` cell is empty or `none`, and fails an epic row whose children span repositories
when its `Repo` cell is not `web-jam-tools`. A row is an epic by its `Epic / child of` cell or its
type, never by a word elsewhere in the row, and a child's parent written as a citation —
`repo#N "title"` or `owner/repo#N "title"` — resolves to that epic's row before its children's
repositories are counted.

Every child, in any repository, is attached to its epic natively as a sub-issue — GitHub links
sub-issues across repositories, up to 100 per parent — and is never listed again in the epic's
body. `deno task design:file-plan` and `deno task create-issue --parent` accept a parent written as
`owner/repo#N` or `repo#N` as well as a plan position or a same-repository number, and refuse,
before anything is filed, a parent they cannot find, naming it. GitHub refusing a link fails the
call with GitHub's message. The case list is in "Case Lists".

---

## Helper Scripts

Each follows the pattern this repository already uses for helper tooling — a module under
`src/<feature>/` with a `cli.ts`, exposed as a `deno task` entry. Most live in `src/design-issue/`;
the skill-body checker lints every skill, not just these two, so it lives in `src/skills-lint/`.

| Task | What it replaces |
|---|---|
| `deno task design:candidates` | Separate lookups and hand formatting to find open `Needs Design` issues across the active repositories, using the canonical repository list rather than the skill's own prose count. With `--epic <citation>` it runs "The step-zero lookup". |
| `deno task design:match-design "<path, citation or topic>"` | Manually searching the theme folders for an existing canonical document before creating a new one, and the risk of a redundant parallel document that follows from skipping that search. Runs "The step-zero lookup". |
| `deno task design:search-rulings "<term>"` | Searching by hand for Josh's earlier rulings on a mechanism, which stops at the current topic's document and, done with a plain `grep`, also matches the memory copies under `~/Dropbox/web-jam-llms/claude-backup/` and the rendered `.html` pages. It reads every Markdown file under `~/Dropbox/web-jam-llms` (overridable by `DESIGN_DOCS_ROOT` or `--dropbox-dir`) outside `claude-backup/`, takes the rows of each table under a decision heading the page's rule in "The Rendered Page" recognises, and prints each row any of whose cells contains the term, ignoring case: the document's path, the row's first cell, and its outcome cell in full. It exits 0 when it prints a row, 1 when no row matches, and 2, naming the path, when the root is missing or a file cannot be read, so a search that could not look never reads as one that found nothing. It writes nothing. |
| `deno task design:account-routes "<term>"` | Looking by hand, or not at all, for what on a machine is already signed in to an account a design protects. Lists signed-in command-line tools, setting names, connected servers on all three tools and SSH hosts matching the term, names only, per "Ways in to what a design protects"; exits 2 naming what it could not list. Writes nothing. |
| `deno task design:gate1 <doc.md>` | Gate 1's three separate manual steps: render the design document to HTML, screenshot it headless to confirm the layout is intact, and open it in Chrome on the active display. Fails loudly on a blank or broken render. Shows no version or date line under the title, since the revision table is the one place a version or a date appears; passes sanitized inline and block SVGs, wraps responsive tables, and provides collapsible navigation. Opens the document's Gate 1 record, clearing any earlier approval and keeping the stored premise rows. Prints how many premise rows are dated the presenting day and how many are carried. Adds the document's items to its record and refuses while an item the record holds is missing without Josh's approved removal, listing each, per "Keeping worked content"; lists each approved removal with his quoted reply. The only way Gate 1 is presented. |
| `deno task design:gate1-approve <doc.md> --reply <text>` | The run holding Gate 1 approval only in a conversation that compaction can drop. Records Josh's approving reply verbatim against the fingerprint of the document he approved; refuses with no open record, a changed document, an empty reply, a reply not found in Josh's own turns of the approving session, or an unreadable record, document or transcript. Stores the document's premise rows as approved, and its count of decision-record rows. Resets the document's record of worked content to the approved document's items, per "Keeping worked content". |
| `deno task design:gate1-adopt <doc.md> --reply <text>` | Re-proving every premise of a document Josh approved before premise rows were kept, the first time it is revised. Stores the document's current premise rows, with their existing dates, against Josh's reply recorded verbatim; refuses when rows are already stored, on an empty reply, on a missing or malformed premises table or date, or on an unreadable record or document. Does not approve Gate 1. |
| `deno task design:gate1-status <doc.md>` | The run trusting its own compaction summary about where Gate 1 stands. Prints not presented, open, approved with the quoted reply, or changed since approval. |
| `deno task design:peer-review <doc.md> --run <run-id> --reviewer <astra\|opus\|neon>` | Typing a review request into another tab by hand. Runs "A second model's review at Gate 1" across all three architects and prints the path of the findings file. |
| `deno task design:run finish --run <run-id>` | Remembering what was put off while a design was open. Closes the run and prints the queue of "Work that arrives during a run". |
| `deno task design:approve-removal <doc.md> --item <text> --reply <text> --session-id <id>` | An agent deciding on its own that worked content can go. Records Josh's approval to remove one item the document's record holds, only when the reply appears word for word in one of his own turns of that session; refuses an item the record does not hold, a reply found anywhere else, and an unreadable record or transcript, per "Keeping worked content". |
| `deno task design:lint-doc <doc.md>` | The agent policing its own design document for a status line, a gate or approval marker, a done-declaration, revision narration, and bare decision labels. Also fails a document with no `Both surfaces` section, an invalid `Load-bearing premises` table, or an invalid revision metadata table when present. See "Source addresses and inline examples" for the `no-revision-narration` check. A banned phrase that a document is quoting rather than using is a mention, not a violation. Also fails a document carrying an issue/PR citation anywhere other than the revision-tracking table or a verbatim quote block; a `#` code used as a colour value — right after `="` or `='` in an attribute, or after a colon in a style — is a colour, never a citation, while the same code in prose is still refused (case list in "Case Lists"). Reads the document's Gate 1 record to tell a premise row Josh already approved from one that is new or changed: a row dated before the presenting day passes only on an exact match with a stored row, and a record that cannot be read refuses. Fails a document whose revision table is not its first section, and a document whose "Where Things Live" names a front-end repository without the section "Screens and mockups" requires. Fails a body path "Where Things Live" does not cover, per "Paths the design names", a dated runbook filename in the body, per "Dated runbook names refused before filing", a new history row that names no section, and a newest revision summary carrying code-review tokens outside quoted headings, per "History tables point at the body". Fails a document whose "Load-bearing Premises" table carries no row whose proof holds a `deno task design:search-rulings` command with a non-empty double-quoted term, per rule 7 of the "Decision-Readiness Rule". Fails a design in the Access Controls folder with no ways-in section, and a ways-in row anywhere whose proof is neither the listing command nor Josh's word, per "Ways in to what a design protects". Fails a body sharing a run of 12 or more words with another design document's body, per "One document owns each rule". Adds the document's headings, list items and decision rows to its record each time it runs, per "Keeping worked content". |
| `deno task design:verify-citations <doc.md>` | The agent trusting that a citation it wrote is still accurate rather than checking it. Reads every issue or pull request the document cites and fails on a title that has drifted from what's quoted beside it. A lookup that cannot be completed refuses rather than passing. Gate 1 refuses to render or open a document unless this and `design:lint-doc` both pass. |
| `deno task design:lint-runbook <runbook.md>` | Hand-rendering a runbook for Josh to read, and the agent policing a runbook's required format: sequentially numbered `## STEP N` headings, literal commands with no placeholders, what each step proves, what a correct result looks like, one action per step, and no personal name in the title. On a pass it renders the runbook to an HTML page beside it in dark mode, and it refuses a runbook whose name carries a date, per "Manual Steps & Runbooks". |
| `deno task lint:skills` | Nothing. Fails when any skill body contains a `[[slug]]` link, which no agent on either surface can resolve from a skill body, and on the check in the tier design. |
| `deno task design:stale-bodies` | The agent noticing, unprompted, that an issue whose `Needs Design` label is being removed still has a body asking questions the design document now answers, or a design reference pointing at the wrong document. Audits child sub-issues under a plan's Epic as well as the parent. Never reads a line under an issue's own exclusion heading — one matching `Non-goals`, `Out of scope`, `What stays out of scope` or `Excluded scope`, the pattern it reads the design's out-of-scope section with — as a requirement, so an issue's own exclusions never read as contradicting the design; the case list is in "Case Lists". It does not reconcile route verbs: an issue filed from a design names the design's headings rather than its verbs, per "Issues filed from a design point at it". Reports; it writes nothing. |
| `deno task design:file-plan` | Filing the approved plan table one call at a time — the epic first, then each child with its native type, its priority, and its `blocked_by` links, attached to the parent as it goes, in any repository. Before the first issue is filed, and in `--dry-run`, it checks every row against "The model-label rule", escalation reason included, every body against "Issues filed from a design point at it", every parent against "Epics, repositories and sub-issues", every body's test commands against "Test commands an issue names", and every body against "Dated runbook names refused before filing". |
| `deno task design:lint-plan <plan.md> --design-doc <doc.md>`, with one `--design-doc` per design the plan's `Design` column names | The agent re-reading its own Gate 2 plan table for a missing tier, priority, repo or `Tests` value, a personal-name prefix in a title, a composite manual issue, or a cross-repo child left uncited. Reads the canonical vocabularies from the labels schema and the active-repository list rather than carrying its own copy. Fails a `Needs Design` removal whose "Not resolved" part quotes or narrows that issue's own directive, reading the issue body read-only and failing closed when it cannot. Refuses unless the Gate 1 record shows the design document approved and unchanged, printing the quoted approval when it passes. Runs the duplicate search on every new title, against the repository's open issues and that repository's other new titles in the plan, failing with each look-alike named and refusing when the search cannot run; a row whose `#` cell names an existing issue is never compared with that issue, per "Phase 2 — The Issue Plan". Fails a plan with a row in a front-end repository whose design has no screens section, per "Screens and mockups", and a row whose title retires something without naming what it removes, per "Retiring code". Reads every `Model tier` cell through "The model-label rule", checks each `Closes when` cell against "Issues filed from a design point at it", and checks epics and repositories against "Epics, repositories and sub-issues". Checks every `Size` cell against "Sizing", the commands in every `Closes when` and `Tests` cell against "Test commands an issue names", and every plan row against "Dated runbook names refused before filing". Writes no issue; on a pass it renders the plan to HTML beside the plan file and opens it in Chrome. Gate 2 is not presented unless it passes. |
| `deno task design:rename-doc <doc.md> <new-name.md>` | Renaming a design document by hand and then chasing everything that names it. It renames the file and its rendered copy; moves the Gate 1 record to the new path, with its approval, its stored premise rows and its fingerprint; replaces the old file name wherever the other design documents, the runbooks and the repositories name it; and rewrites it in the body of every open issue through `deno task edit-issue`. Where the replacement changes the text of another approved document, it applies the same replacement to that document's stored premise rows and approved fingerprint, and only when that document matched its approved fingerprint before the change. It prints what it would change and changes nothing until run with `--apply`, refuses when the new name exists or carries a date, and stops at the first write that fails, naming what was and was not changed. |
| `scripts/render_design_doc.ts` (no `deno task` entry; resolves its dependency by a fully-qualified specifier so it runs from any directory) | Hand-building the HTML Gate 1 hands Josh — sanitized inline and block SVG rendering, table column preservation with horizontal scrolling, and collapsible section navigation. The rendered page carries no version or date line of its own: the revision table inside the document is the one place either appears. It pages every table and shows every table of a design document newest first, as "The Rendered Page" describes. |
| `deno task block-issue` and `deno task unblock-issue` | Adding or removing a blocked-by link on an existing issue with a raw `gh api` call, which the guard refuses: each changes one named link, prints the command that reverses it, and refuses when it cannot tell, per "Blocked-by links on existing issues". |
| `deno task issue-reminder` | An agent creating a calendar reminder by hand on the one tool that has a calendar connection, and not at all on the two that have none. Creates, lists and deletes the repeating reminder of an issue that waits on someone outside GitHub, through the Google server already on the laptop, per "Waiting on someone outside GitHub". |
| `src/shared/priority_chain.ts` | The shared check and ordered changes in [Priority Levels](#priority-levels). |
| `scripts/write_issue_approval_token.ts` (no `deno task` entry; runs only from the repository root) | Writing the Gate 2 approval token by hand — see "The Approval Gate" below. |
| `scripts/create-issue.ts` (`deno task create-issue`, `deno task issue:create`) | Standardizing issue creation: labels, milestone, native type, native Priority, the parent link — in any repository — and native dependencies in one call, re-read and verified afterward. Checks the labels against "The model-label rule", the body's test commands against "Test commands an issue names", and the body against "Dated runbook names refused before filing" before it creates anything. When GitHub itself fails the create, files once through GitHub's REST interface after checking by number that nothing was created, and names the route, per "When GitHub's create call fails". |
| `scripts/consume_memory_rules.ts` (`deno task memory:consume`) | Phase 4's file surgery — see "Phase 4" above. It writes each consumed rule's copy to the captured-rules file beside the design document and leaves the design document alone. |

### Source addresses and inline examples

A design can cite the release page it used as evidence. The checker examines the words the author writes about the design. It leaves source addresses and complete inline examples intact in the document and the rendered page.

For each line outside fenced code, the narration check identifies complete HTTP and HTTPS addresses, including bare addresses, angle-bracket links and Markdown destinations. A web address needs a host. End it at the enclosing delimiter or whitespace, respecting balanced parentheses inside the address. Keep the visible link label, any surrounding sentence and the rest of the table row available for checking. A malformed address grants no exemption.

Use the document checker’s existing rule for a phrase mentioned inside paired delimiters. A backtick run closes only at an unescaped run of equal length on that line. A partial, escaped or unmatched delimiter cannot hide a prose violation. Keep each confirmed span separate. An address inside a code example does not extend the example.

For every narration pattern, continue searching after an exempt match. Report the first offending phrase on the original line with its original number and text. A line with only exempt matches passes. If a span cannot be established, check the uncertain text as prose. The existing exception for the revision section’s name applies only to that name in the section heading, its table rows and explicitly marked quotation lines. Other narration in a quotation line remains subject to the check. The other document rules receive the original input.

The checker maintainer keeps this behavior in the common lint function. Both the standalone command and design review exercise the cases in "Narration check examples". Skipping a whole line would hide a real violation beside a valid source.

---

## The Approval Gate

When Josh approves a Gate 2 plan containing new issues, the approving session obtains the filing token before Phase 3. For a standalone `/file-issue` run, explicit approval to file is the trigger. Both use Recognising Josh’s approval to file an issue for the writer, scope, checks and handling of edits. For the caller’s identity on agy see Checking a command.

## A design document changed outside a design run

A design document is changed through a design-issue run, which ends with the document in front of
Josh. When an agent edits one outside a run, nothing is refused, because he asked for the edit. Two
things follow it.

**Straight after the edit, the agent is told to continue as a design run.** A PostToolUse hook on
the file-writing tools recognises a write to a design document under the design-documents root.
When the session is not in a design-issue run, it sends the agent a note: this is a design
document, the session continues as a design-issue run on it now, and that run works out whether the
change calls for a new issue or leaves an existing one stale. A hook cannot start a skill, so the
note is the mechanism and the check below is the backstop.

**At the end of the turn the document is presented, whether or not the agent acted.** A hook at the
end of the turn looks at the design documents themselves, not at the commands that wrote them. A
document that changed during the session, whose text no longer matches what Josh last approved or
that has never been presented, and that no design run in the session has presented, is checked and
opened for him through the Gate 1 presenting task. A document that fails its check holds the turn
open and tells the agent what failed. Because the hook reads the documents, a change made through
Bash, a script or any other route is caught the same way as one made with the Edit tool.

**Which tools.** The end-of-turn presentation runs on Claude Code, whose turn-end hook is the one
proven to fire. On agy and Codex the note after the edit is the mechanism: the agent continues as a
design run, and that run presents the document at its own Gate 1.

**How the hook sees a write on each tool.** On Claude Code and agy it runs after the file-writing
tools and reads the path the write named. Codex changes files through its shell almost always, and
now and then through `apply_patch`, and it runs PostToolUse hooks after both. There the hook runs
after every shell command and every patch, under the matchers Codex's other after-the-tool hooks
use, and looks at the documents rather than the command: it compares the modification time
of every design document under the design-documents root with the time it last looked in that
session, and treats each document that changed as written. It never refuses or delays a command.
On its first run in a session it records the times and treats nothing as written.

**Which documents.** Every design document under the design-documents root, with or without an
approval on file.

**Every write is recorded.** The same after-save hook, on every write to a design document, inside
a design run or outside one, reads the document and adds its headings, list items and decision rows
to that document's record of worked content, which this document owns in "Keeping worked content". Recording never refuses or delays a write: when the hook cannot read the document or write
the record, it proceeds and tells the agent. It records on Claude Code, on agy through the shim's
mapping of agy's file tools, and on Codex after each shell command, as "How the hook sees a write on
each tool" sets out; this document's checker runs remain the backstop on every tool.

**Inside a design run the guard stays out.** The run presents at its own Gate 1. A run counts
whether Josh typed the skill or the agent loaded it on his plain request. The recording above runs
inside a design run as well.

**When it cannot tell.** This is a workflow guard: it stops work taking a route that skips a
required step. When it cannot read the session, an approval record or a document, it allows and
tells the agent.

**The recording cases.** The literal inputs the recording is tested against, on each tool's call
shape. The record and what Gate 1 does with it are tested in "Case Lists", "Keeping worked content", in this document.

| Record holds | Document or input | Result |
|---|---|---|
| nothing | the after-save hook on a write to `~/Dropbox/web-jam-llms/songwriting/web-jam-music-media-design.md` | its items added to its record; the write proceeds |
| nothing | the after-save hook on a write to `~/Dropbox/web-jam-llms/resume-records/session-checkpoint-2026-11-05-design-issue-x.md` | nothing recorded — not a design document under "The step-zero lookup" |
| nothing | the after-save hook on a write to `~/Dropbox/web-jam-llms/songwriting/notes.md` | nothing recorded |
| nothing | the after-save hook while the record cannot be written | the write proceeds and the agent is told |
| nothing | on Codex, the session's first shell command, `ls` | the modification times are recorded; nothing treated as written |
| nothing | on Codex, a later `python3 /tmp/edit.py` after which `~/Dropbox/web-jam-llms/songwriting/web-jam-music-media-design.md` has a newer modification time, outside a design run | its items added to its record, and the note sent |
| nothing | on Codex, the same command inside a design run | its items added to its record; no note |
| nothing | on Codex, a later `git status` after which no design document's modification time changed | nothing recorded; no note |
| nothing | on Codex, a later `touch ~/Dropbox/web-jam-llms/songwriting/notes.md` | nothing recorded — not a design document |
| nothing | on Codex, a shell command while the folder of design documents cannot be read | the command's result goes through and the agent is told |

---

## Both Surfaces

Everything either skill designs addresses all three tools: Claude Code, agy/Antigravity and Codex.
For each tool, a design says how the item works there, proven on that tool's live setup, or says
plainly that the item deliberately does not apply there and why — nothing about agy's GitHub MCP
server applies to Codex, which has none. A design never leaves a tool out silently, and never takes a
tool's coverage from the repository's copy of a file. A mechanism that depends on something only
one tool has — a Claude Code hook, which reaches agy only through the translation shim and Codex
only through its own registration; a Claude-Code-only MCP tool —
either reaches the other tools through the paths every tool shares, which are this repository's
`deno task` entries, the `gh` CLI and CI, or is stated as deliberately not applying there, with
the reason. Where an item should reach a tool and cannot, the skill says so plainly and stops for
discussion. Codex runs the same `deno task` entries through its shell tool and reads the same skill
files, and its guard hooks, skill links and sandbox setting are put in place by the Codex
installer, designed in `~/Dropbox/web-jam-llms/Token_Savings/codex-integration-design-2026-09-23.md`.

How each mechanism in this document works on each tool:

| Mechanism | Claude Code | agy/Antigravity | Codex |
|---|---|---|---|
| Revised designs and proof of build checks | The local Deno commands enforce "Finding every design revised in one run" and validate the measurement in "Writing a design document". | Same Deno commands and local records | Same Deno commands and local records |
| The helper scripts | `deno task` entries in the repository, invoked from the canonical clone | identical — a `deno task` is not surface-specific | identical — a `deno task` run through Codex's shell tool |
| `deno task lint:skills` and the other checkers as a gate | run in CI on every pull request | identical; CI is the one gate both surfaces share | identical; CI runs on the pull request whichever surface opened it |
| The Gate 2 approval-token check | GitHub write guards on each tool | Filing from an Antigravity helper and the same surface rules | Filing from a Codex helper and the same surface rules |
| The skill bodies' rules | read from the installed skill | read from the installed skill, byte-identical, same source file | read from the same source file, linked into `~/.codex/skills` by the Codex installer; no WebJamApps skill is linked on Codex until it runs |
| The sizing rules (trigger-list, resolver, review-burden) | prose only — no code dependency | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| Design architect | [The model conducting the design](#the-model-conducting-the-design) | Same section | Same section |
| The search for earlier rulings, rule 7 of the "Decision-Readiness Rule" | `deno task design:search-rulings`, run from the canonical clone, and the rule read from the installed skill | identical — the same `deno task` and the same skill source file | identical — the same `deno task` run through Codex's shell tool, and the same skill source file |
| Phase 4 memory consumption | Use `deno task memory:consume` against `~/.claude/projects/-home-example/memory/` under [Phase 4](#phase-4-end-of-run-memory-consumedelete). | [Phase 4](#phase-4-end-of-run-memory-consumedelete) | Same command and memory directory under the sandbox set by `deno task install-codex`. Follow [Phase 4](#phase-4-end-of-run-memory-consumedelete). |
| Symlinked skill bodies | resolved from the Claude Code skills directory into the canonical clone | the same files, symlinked into agy's own plugin skills directory from the same source | the same files, symlinked into `~/.codex/skills` from the same source by the Codex installer |
| `deno task design:lint-doc` revision table validation | shared Deno checker validates table columns, rows, semver, and date order when present | identical — same shared validator | identical — same shared validator |
| The measure-first run shape | prose only — no code dependency, since the shape governs what the run produces rather than what a script checks | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| The `Proved` column and its check against the stored premise rows | `deno task design:lint-doc`, a shared Deno checker reading the document and its Gate 1 record | identical — same shared checker and the same record | identical — same shared checker and the same record |
| `deno task design:verify-citations` | a `deno task` entry, invoked from the canonical clone | identical — a `deno task` is not surface-specific | identical — a `deno task` is not surface-specific |
| The citation-location rule (a design document carries no issue/PR citation outside the revision-tracking table or a verbatim quote) | `deno task design:lint-doc`, a shared Deno checker | identical — same shared checker | identical — same shared checker |
| `scripts/render_design_doc.ts` and `deno task design:gate1` HTML rendering | identical — renders sanitized SVG diagrams, preserves table columns, toggles collapsible navigation, pages every table, shows every design-document table newest first, and opens Chrome via `PATH` check + `setsid --fork` | identical — same shared renderer and `setsid --fork` Chrome launch, so Chrome survives agy's command process-group teardown | the same shared renderer and `setsid --fork` Chrome launch; opening Chrome from Codex's shell tool needs the full-access sandbox setting the Codex installer writes |
| The copy check at push and on issue bodies, "One document owns each rule" | git runs the machine-wide `pre-push` hook on every push Claude Code starts, through its Bash tool or `deno task push`; `create-issue` and `edit-issue` check issue bodies | git runs the same hook on every push agy starts; no agy hook or shim is involved; the same `deno task` filing entries | git runs the same hook on every push Codex starts; no Codex hook is involved; the same `deno task` filing entries |
| The Gate 1 check at push, "Building waits for Gate 1" | git runs the machine-wide `pre-push` hook on every push Claude Code starts; the Gate 1 record is read from `~/.claude/state/design-gate1/` | git runs the same hook on every push agy starts; same record | git runs the same hook on every push Codex starts; same record. On the Windows desktop, which holds no Gate 1 records, the check lets each push through and says which design it could not check |
| The duplicate-search enforcement on issue creation | the guard's reach on this tool is designed in the hooks design's "Both surfaces" | the guard's reach on this tool is designed in the hooks design's "Both surfaces" | the guard's reach on this tool is designed in the hooks design's "Both surfaces" |
| The model-label and escalation-reason requirement | the guard's reach on this tool is designed in the hooks design's "Both surfaces" | the guard's reach on this tool is designed in the hooks design's "Both surfaces" | the guard's reach on this tool is designed in the hooks design's "Both surfaces" |
| The three-outcome guard rule and the purely-additive-edit rule | prose only — no code dependency | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| The deferred-verification rule | the guard's reach on this tool is designed in the hooks design's "Both surfaces" | the guard's reach on this tool is designed in the hooks design's "Both surfaces" | the guard's reach on this tool is designed in the hooks design's "Both surfaces" |
| Native Priority set-and-read-back | GitHub API calls made by the creation script and the read-back calls | identical — the same script and the same API | identical — the same script and the same API |
| Native `blocked_by` dependency linking | GitHub API calls made by the creation script | identical — the same script and the same API | identical — the same script and the same API |
| The milestone prompt | prose only — no code dependency | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| Citation format | prose only — no code dependency | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| The permission-prompt count announcement | prose only — the run's own accounting before its first write | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| The Gate 1 record (`design:gate1`, `design:gate1-approve`, `design:gate1-status`) and its check in `design:lint-plan` | `deno task` entries reading and writing one JSON file per design document under `~/.claude/state/design-gate1/` | identical — the same `deno task` entries run through agy's shell tool and read and write the same file; no hook is involved, so no shim translation is needed | identical — the same `deno task` entries read and write the same file as the same user; writing under `~/.claude/state/design-gate1/` from Codex's shell tool needs the full-access sandbox setting the Codex installer writes |
| [Skill designs at Gate 2](#skill-designs-at-gate-2) | The design session uses the shared plan checks, isolated draft workflow and verified move. | Same steps in the agy session, using the shared tasks and draft helper. | Same steps in the Codex session. Only issue filing goes to the filing helper. |
| A second model's review (`design:peer-review`) | Opus presents and offers Astra (one-off read-only Codex run) or Neon (one-off `agy` run fenced by `hooks/agy-hook-shim.sh`) | Neon presents and offers Astra (one-off read-only Codex run) or Opus (one-off read-only Claude Code run); when acting as reviewer, `hooks/agy-hook-shim.sh` hard-denies all tools except `read_file`/`view_file` | Astra presents and offers Opus (one-off read-only Claude Code run) or Neon (one-off `agy` run fenced by `hooks/agy-hook-shim.sh`) |
| Work that arrives during a run (`queue.md`, `design:run finish`) | the session writes the queue file and the same `deno task` closes the run | identical | identical |
| Removing the history (`design:drop-history`) | a `deno task` entry editing the design documents under `~/Dropbox/web-jam-llms` | identical — the same `deno task` entry | identical — the same `deno task` entry |
| Checking the other designs (`design:gate1 --changed`, `design:sweep-note`) | `deno task` entries searching the design documents and writing the result into the Gate 1 record | identical — the same `deno task` entries and record | identical — the same `deno task` entries and record |
| What counts as Gate 1 approval | prose only — the run's own judgment, made once and recorded with the quoted reply | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| The `Needs Design` removal check in `design:lint-plan` | a `deno task` entry reading each removed issue's body with a read-only `gh issue view` | identical — the same `deno task` and the same `gh` CLI | identical — the same `deno task` and the same `gh` CLI |
| The duplicate-title check in `design:lint-plan` | a `deno task` entry calling the shared duplicate-detection module with a read-only `gh issue list` | identical — the same `deno task` and the same `gh` CLI | identical — the same `deno task` and the same `gh` CLI |
| The skill-overlap check in `design:lint-plan` and `design:file-plan` | a `deno task` entry reading the open issues of `WebJamApps/web-jam-tools` with a read-only `gh api` | identical — the same `deno task` and the same `gh` CLI | identical — the same `deno task` and the same `gh` CLI |
| The files-list check in `create-issue`, `design:file-plan` and `edit-issue` | `deno task` entries reading the body before it is written | identical — the same `deno task` | identical — the same `deno task` |
| A skill's `Requirements:` line, its stop-on-disagreement sentence, and the check of skills on the plan's designs in `design:lint-plan` | the skill files under `~/.claude/skills`, linked into the canonical clone, and a `deno task` entry reading them | identical — agy reads the same skill files through its plugin links and runs the same `deno task` | identical — Codex reads the same skill files through `~/.codex/skills` and runs the same `deno task` |
| The premise rows kept in the Gate 1 record, and `design:gate1-adopt` | `deno task` entries reading and writing the document's Gate 1 record | identical — the same entries through agy's shell tool, the same file | identical — the same entries through Codex's shell tool, the same file, with the full-access sandbox setting the Codex installer writes |
| Choosing Priority | Read [Priority Levels](#priority-levels) at the filing step | Same document and step | Same document and step |
| Renaming a design document | `deno task design:rename-doc`, with issue bodies rewritten through `deno task edit-issue` | identical — the same entries through agy's shell tool | identical — the same entries through Codex's shell tool |
| The model-label rule's shared check and plan-cell reader, in `design:lint-plan`, `design:file-plan` and `create-issue` | `deno task` entries importing one Deno module | identical — the same entries through agy's shell tool | identical — the same entries through Codex's shell tool |
| The test holding the guard's copy of the check to the shared one, and the chain test | `deno task test` in CI on every pull request | identical; CI is the one gate the surfaces share | identical; CI runs whichever surface opened the pull request |
| The guard's own model-label check | the guard's reach on this tool is designed in the hooks design's "Both surfaces" | the guard's reach on this tool is designed in the hooks design's "Both surfaces" | the guard's reach on this tool is designed in the hooks design's "Both surfaces" |
| A plan's changes to existing issues, applied by `deno task backlog-groom:apply` after `design:file-plan` | the same `deno task` entries from the canonical clone, calling GitHub through `gh` | identical — the same entries through agy's shell tool | identical — the same entries through Codex's shell tool |
| Filing handoff | [Phase 3 — Filing](#phase-3-filing) | Same section | Same section |
| An issue filed from a design pointing at it, checked in `design:lint-plan`, `design:file-plan` and `create-issue`, outcome wording in a criterion included | `deno task` entries reading the design document | identical — the same entries and the same document | identical — the same entries and the same document |
| The history-row check and the body-path check in `design:lint-doc` | a shared Deno checker reading the document and its Gate 1 record | identical — same checker, same record | identical — same checker, same record |
| Cross-repository parents in `design:file-plan` and `create-issue`, and the epic and repository checks in `design:lint-plan` | `deno task` entries calling GitHub through the `gh` CLI | identical — the same entries and the same `gh` CLI | identical — the same entries and the same `gh` CLI |
| The REST route in `create-issue` and `design:file-plan` when GitHub fails the create | `deno task` entries calling `gh issue create`, then `gh api`, from inside the script, so no hook reads the calls | identical — the same entries through agy's shell tool and the same `gh` CLI | identical — the same entries through Codex's shell tool and the same `gh` CLI |
| The Gate 2 plan opened in Chrome by `design:lint-plan` | the shared renderer and Chrome launch Gate 1 uses | identical — same renderer and launch | the same renderer and launch; opening Chrome from Codex's shell tool needs the full-access sandbox setting the Codex installer writes |
| The rule for changing a value tools read, the paths walk and the skill-text changes | skill-body prose — no code dependency | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| Shared coding-label eligibility | Model-label cases | Same policy and shared reader | Same policy and shared reader |
| `deno task tools:check` | run by the start-of-session drift reminder, by the design run and by an issue's acceptance check; reports Claude Code's rows | the same task, run by `agents` when it opens the tabs, since agy registers no start-of-session hook; reports agy's rows | the same task, run by Codex's start-of-session hook entry; reports Codex's rows |
| The yellow highlights and the rolling approved baseline copy | `design:gate1-approve` saves the rolling copy on every approval, `design:match-design` backfills matching documents that lack one yet, `design:gate1` reads it, and `tools:check` prunes orphans, under `~/.claude/state/design-gate1/` | identical — the same `deno task` through agy's shell tool, the same file under the same `$HOME` | identical — the same `deno task` through Codex's shell tool; writing under `~/.claude/state/design-gate1/` needs the full-access sandbox setting the Codex installer writes |
| Every table newest first, the revision table first, images from local files, colour codes, the screens and mockups check | the shared renderer and `design:lint-doc` / `design:lint-plan` | identical — the same renderer and checkers | identical — the same renderer and checkers |
| Personnel labels | Verify the four new names in each active repository and an unchanged model list. Check the shared label cases in the plan, filing and edit commands, issue creation guard and draft pull request script. Verify that mixed work keeps every model check and human responsibility. | Same cases through the shell and translated guard | Same cases through the shell and installed guard |
| A personnel label on an issue with steps after the merge, the plan's `## Steps after the merge` section and the new skill or hook path check | `design:lint-plan`, `design:file-plan` and `create-issue` read the plan, the labels and the body, and look a path up on `dev` with a read-only `gh api` call | identical — the same `deno task` entries through agy's shell tool and the same `gh` | identical — the same `deno task` entries through Codex's shell tool and the same `gh` |
| The rendered runbook page and the personnel label check for it | `design:lint-runbook` renders the page; `design:file-plan` and `create-issue` check each named runbook via `src/shared/runbook_html_page.ts`, passing when the `.html` exists or when an open `blocked_by` blocker runs `design:lint-runbook` on that exact runbook path, and failing closed otherwise | identical — the same `deno task` and `gh` CLI through agy's shell tool | identical — the same `deno task` and `gh` CLI through Codex's shell tool |
| `deno task block-issue` and `deno task unblock-issue` | run with no prompt through an allow entry in `~/.claude/settings.json` written by `scripts/install-hooks.sh` | the same tasks through agy's shell tool; agy prompts as its own Tool Permission setting says, which this design leaves alone | [Blocked-by links on existing issues](#blocked-by-links-on-existing-issues) |
| [The Gate 1 record](#the-gate-1-record) and its reply check | Claude Code transcript reader | Checking a command | Codex session reader |
| `deno task design:account-routes` and the ways-in check in `design:lint-doc` | the `deno task` from the canonical clone; it reads every tool's connected servers from the same home folder | identical — the same `deno task` through agy's shell tool, reading the same files | identical — the same `deno task` through Codex's shell tool, with the full-access sandbox setting the Codex installer writes, which running the other tools' status commands needs |
| The `#` cell naming an existing issue in `design:lint-plan` | a `deno task` entry reading the issue with a read-only `gh` call | identical — the same entry and `gh` CLI | identical — the same entry and `gh` CLI |
| The stale-body exclusion rule and the retiring-code plan check | `design:stale-bodies` and `design:lint-plan` | identical — the same `deno task` through agy's shell tool | identical — the same `deno task` through Codex's shell tool |
| Pull request issue line and `Workflow Status` | The pull request script uses `gh` as described in “How a pull request names its issue”. | Same script and `gh` calls. | Same script and `gh` calls. |
| The merge workflow that sets "Merged, needs local step" | runs on GitHub when a pull request merges, whichever tool opened it | identical; GitHub runs it | identical; GitHub runs it |
| An issue whose change needs a local step after the merge carrying that step as its own acceptance criteria, and the pair rule for human-only issues | skill-body prose, with `deno task tools:check` among the issue's steps | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| One document owns each rule; retired code kept out of the design; runbooks only for reusable or private steps | skill-body prose — no code dependency | identical; skill-body prose is not surface-specific | identical; skill-body prose is not surface-specific |
| Keeping worked content: the record, the Gate 1 refusal and `design:approve-removal` | the hook on writes to design documents, per "A design document changed outside a design run"; `design:lint-doc` and `design:gate1` add the items on every run and Gate 1 compares; `design:approve-removal` reads Josh's turns under `~/.claude/projects/` through the reader the hooks design owns | the same hook, per the same section; the same tasks through agy's shell tool; the reader reads agy's `brain` folder | the same hook, per the same section; a Codex run runs the checker after each ruling it writes; the same tasks through Codex's shell tool, writing under `~/.claude/state/design-gate1/` with the full-access sandbox setting the Codex installer writes; the reader reads `~/.codex/sessions` |
| The step-zero lookup, the copied-text check, the one-design check on an issue body, and the plan's same-repository duplicate search | `deno task` entries from the canonical clone, reading the design documents and issue bodies through `gh`; no hook or installer is involved | identical — the same entries through agy's shell tool | identical — the same entries through Codex's shell tool |
| Checking the commands supplied for local steps | The shared checks run in `design:lint-plan`, `design:file-plan` and `deno task create-issue` under “Manual Steps & Runbooks”. | Same checks. | Same checks. |
| An everyday issue's size: the `Size` check in `design:lint-plan` and the size line in `scripts/create-draft-pr.sh` | Claude Code opens Sonnet's pull requests through the same script, which reads the author it is passed and counts the diff with `git`; `design:lint-plan` runs as on every tool | agy opens Sonnet's pull requests through the same script, the same way; the same `deno task` through agy's shell tool | Codex opens Terra's pull requests through the same script, using Which model signs Codex’s work; the same `deno task` through Codex's shell tool |
| Checking Priority and applying approved changes | [Priority Levels](#priority-levels) through the shared Deno commands | Same commands from agy | Same commands from Codex |
| The reminder of an issue waiting on someone outside GitHub | `deno task issue-reminder`, run by the filing and editing tasks; it starts the laptop's Google server itself, so the session's own calendar connection is not what creates the event | identical — the same task through agy's shell tool, as the same user with the same home folder; agy has no calendar connection of its own and needs none | identical — the same task through Codex's shell tool, with the full-access sandbox setting the Codex installer writes, which starting the server and reaching Google needs; Codex has no connected server and needs none |
| The plan's section for rows waiting on someone outside GitHub, and the two flags on the creation command | `deno task design:lint-plan`, `deno task design:file-plan` and `deno task create-issue` | identical — the same tasks | identical — the same tasks |
| The test-command check in `create-issue`, `design:file-plan`, `design:lint-plan` and `edit-issue`, "Test commands an issue names" | `deno task` entries from the canonical clone, reading each repository's files on `dev` with read-only `gh api` calls | identical — the same entries through agy's shell tool and the same `gh` CLI | identical — the same entries through Codex's shell tool and the same `gh` CLI |
| The dated-runbook-name check in `design:lint-doc`, `design:lint-plan`, `design:file-plan`, `create-issue`, and `edit-issue`, "Dated runbook names refused before filing" | `deno task` entries from the canonical clone and linked skill files in `~/.claude/skills/` | identical — the same `deno task` entries through agy's shell tool and linked skill files in `~/.agents/skills/` | identical — the same `deno task` entries through Codex's shell tool and linked skill files in `~/.codex/skills` |
| Checking prose beside source links and code | Claude Code runs the shared document checker from the canonical clone. | agy uses the same Deno entry point and case list. | Codex uses the same checker for direct lint and design review. |

Claude Code, agy and Codex run the same Bash inventory, GitHub CLI and repository tasks for the one-time files-list repair and second sort.

Claude Code, agy and Codex all use the shared copy checker for inline code examples. Its paragraph and delimiter rules are under "One document owns each rule". All three tools use the same HTML renderer for the revision table’s scrollbar described in "The Rendered Page".

### Each tool's live setup

Each tool reads two kinds of files from this work. **Links into the canonical clone** change the
moment the clone changes: the skill folders (`~/.claude/skills/`,
`~/.agents/skills/`, `~/.codex/skills` — see `~/Dropbox/web-jam-llms/Token_Savings/standing-preamble-design-2026-08-08.md`, "Where agy skills live"), the hook scripts
(`~/.claude/hooks/`), and agy's GitHub MCP configuration (`~/.gemini/config/mcp_config.json`).
**Files an installer writes** hold their own copy and go stale whenever the repository changes and
the installer is not run again: Claude Code's `~/.claude/settings.json`; agy's
`~/.gemini/config/hooks.json`; Codex's `~/.codex/config.toml`, `~/.codex/hooks.json` and
`~/.codex/rules/web-jam-tools.rules`. A change that works only once installed is not live on a tool
until that tool's files match the repository, and a passing test against a temporary home folder
says nothing about the laptop.

`deno task tools:check` reports whether every tool's live setup matches the canonical clone,
changing nothing in that setup; the one thing it writes is the deletion of an approved copy whose
design document no longer exists, as "The Rendered Page" sets out. It runs each installer's own
check and reports one row per tool and item:

| Tool | What it checks | Through |
|---|---|---|
| Claude Code | hook links and the registrations in `~/.claude/settings.json` | `scripts/install-hooks.sh --check` |
| Claude Code | skill links in `~/.claude/skills/` | `scripts/install-skills.ts`, given a check mode |
| agy | the registrations in `~/.gemini/config/hooks.json` | `scripts/install-hooks.sh --check` |
| agy | `~/.gemini/config/mcp_config.json` is a link to `agy/config/mcp_config.json` in the clone | `scripts/install-agy-config.sh`, given a check mode |
| agy | skill links in `~/.agents/skills/` and absence of legacy repo links in `~/.gemini/config/plugins/webjam-tasks/skills/` (per `standing-preamble-design-2026-08-08.md`, "Where agy skills live") | `scripts/install-skills.ts`, given a check mode |
| agy | no recorded agy tool is missing from the hook shim's lists | `~/.claude/state/agy-unknown-tools.json` against those lists, as the hooks design's "agy's file tools" sets out |
| Codex | hook registrations, the rules file, skill links and the sandbox setting | `deno task install-codex --check` |

Each row has one of three outcomes. **OK**: the live file matches. **Drifted**: it names what
differs and the exact installer command that brings it back, or for the unknown-tools row, the tool
and the shim lists to change. **Could not tell**: a file cannot be
read or a check cannot run; the task refuses, names the reason, and never reports a tool it did not
inspect as matching. It exits non-zero on any drifted or could-not-tell row. It never runs an
installer and never writes a file: it reports, and the named installer is run on its own.

It runs in three places:

1. **In the design run.** Before a design's tool-by-tool table is written, the run runs
   `deno task tools:check`. Every claim in that table about how a tool receives the item rests on
   that output or on reading the tool's own live file, and is recorded as a dated row under
   "Load-bearing Premises" — never on the repository's copy alone.
2. **In issues.** An issue whose change works only once installed carries the acceptance criterion
   that `deno task tools:check` reports OK for every tool the design says the item applies to, run
   on the laptop after the change is installed. A content-only change to a file every tool already
   reaches through a link carries the same criterion, which then confirms the links.
3. **When a session starts.** On Claude Code, the start-of-session drift reminder runs it. On Codex,
   the start-of-session hook entry in `~/.codex/hooks.json` runs it. agy registers no
   start-of-session hook, because its installer forbids lifecycle hooks there, so `agents` runs it
   when it opens the tabs. A drifted row is reported in that session with its installer command.

It proves a tool's files are installed and registered, never that a registered hook fires: a hook
agy registers can still be ignored at runtime, and proving that hooks fire on agy and Codex belongs
to the hooks design, `~/Dropbox/web-jam-llms/AI_Misbehaves/hooks-design-2026-09-15.md`.

---

## Load-bearing Premises

Every premise this design depends on, and the check that settled it. Each row's `Proved` date is
the day its check last ran.

| Premise | Proof | Proved |
|---|---|---|
| `/file-issue` rule 2 carries the rule that a prompt handing filing to another agent never names the model label | Read `skills/file-issue/SKILL.md` in the canonical clone, line 79: "A prompt that hands filing to another agent never names the label." | 2026-10-25 |
| The rule on prompts that hand filing to another agent is no longer kept in Claude Code's memory | `~/.claude/projects/-home-example/memory/never-hardcode-model-label-in-dispatch.md` does not exist, and `MEMORY.md` holds no line naming it | 2026-10-25 |
| Skill bodies are symlinked into the canonical clone on both surfaces | Resolved `~/.claude/skills/design-issue`, `~/.claude/skills/file-issue`, and both agy plugin-directory counterparts on this machine; all four resolve to `skills/design-issue` and `skills/file-issue` inside the canonical clone | 2026-10-06 |
| The skill installer refuses a non-canonical source path | Read `resolveAndValidateRepoDir` in `src/install-skills/lib.ts`: it refuses a source under `/tmp`, refuses a source outside the canonical clone, and refuses a worktree, unless `--force` or `--allow-non-canonical` is passed | 2026-10-06 |
| `deno task design:lint-doc` validates revision metadata tables when present and passes documents without one | Read `src/design-issue/lint_doc.ts`: the revision-table validator checks for `Version` and `Date` columns, at least one data row, valid semantic versions, valid ISO dates, and oldest-to-newest ordering, and only runs once the document's revision-table heading is found | 2026-10-06 |
| Raw SVG blocks can be rendered directly to HTML safely by stripping execution vectors | Read `scripts/render_design_doc.ts`: `sanitizeSvg()` strips `<script>` tags, event-handler attributes, `javascript:` URIs, and dangerous embedded objects before an SVG block is emitted unescaped | 2026-10-06 |
| Unterminated `<svg>` blocks fall back to escaped text without swallowing subsequent sections | Read the same file: `hasClosingSvg()` guards every raw-SVG emission and falls through to paragraph escaping when a block never closes | 2026-10-06 |
| HTML table column widths can be preserved without triggering page body overflow | Read the same file's stylesheet: tables size to `width: max-content`, cells wrap at `max-width: 500px`, and each table sits inside a `.table-wrapper` that scrolls horizontally on its own | 2026-10-06 |
| Collapsible section navigation reflows document content in local browsers | Read the same file: `#nav-collapse-btn` and `#nav-restore-btn` toggle a `.nav-collapsed` class on `.layout`; `.layout.nav-collapsed nav.toc` is hidden and `.layout.nav-collapsed` drops the sidebar grid, so the `<main>` element takes the freed width | 2026-10-06 |
| `deno task design:verify-citations` exists, reads every cited issue or pull request, and refuses on an unresolvable lookup rather than passing it | Read `src/design-issue/verify_citations.ts` and confirmed the `deno task design:verify-citations` entry in `deno.json` | 2026-10-06 |
| The citation-location rule is enforced by `design:lint-doc`, naming the line and the citation | Read the `no-issue-citation-outside-exempt-locations` rule in `src/design-issue/lint_doc.ts`, which fires on a `repo#N`, `owner/repo#N`, bare `#N`, or GitHub issues/pull URL anywhere outside the revision-tracking table or a verbatim quote block | 2026-10-06 |
| The `Proved` column and its freshness check are enforced by `design:lint-doc`, matched by header name rather than position | Read `validateLoadBearingPremisesProvedDates` in the same file: it locates the `Proved` column by header name, fails a row whose date is missing or malformed, and fails a row dated earlier than today unless its premise, proof and date exactly match a row stored in the document's Gate 1 record; today is the earlier of the local and UTC calendar dates | 2026-10-06 |
| The duplicate-search enforcement module exists and runs on every issue-create call carrying a repository and a title | Read `hooks/lib/detect_duplicate_issue.ts` on `origin/dev` and its two callers in `hooks/lib/check_model_label_on_issue_create.ts`, one for shell creation calls and one for MCP creation calls; in `hooks/lib/detect_duplicate_issue.ts` the check is skipped only when the repository or title is missing, the title has too few words to compare, or an override reason is supplied | 2026-10-06 |
| `design:stale-bodies` finds the plan's Epic, its child sub-issues and the plan's table-linked issues, reconciles each target's title and acceptance criteria against the design document, and always checks the Epic's own body alongside its children | Read `scanStaleBodies` in `src/design-issue/stale_bodies.ts` on `origin/dev`: `extractDocumentIssueTargets` returns table issues and Epic citations, sub-issues are fetched for each Epic, and the targets are the Epics, the table issues and the sub-issues, de-duplicated; a failed fetch of an Epic's children marks that Epic stale | 2026-10-06 |
| The escalation-reason field is read by the creation script's argument parser but its content is never validated anywhere in that script | Read `src/create-issue/lib.ts`: `escalationReason` is populated by `--escalation-reason` and never referenced again in the file. Read `decide()` in `hooks/lib/check_model_label_on_issue_create.ts`: for a `Sonnet` or `Opus` label it denies only a missing or blank reason, and never inspects its content. Read `scripts/install-hooks.sh` and `hooks/lib/agy_hook_shim.ts`: the hook is registered for both surfaces, agy's `run_command` is mapped to `Bash` so agy shell calls reach it, and agy's unprefixed MCP tool names are passed through unmapped, so the `mcp__.*__issue_write` matcher never fires on agy. No layer on either surface judges what an escalation reason says | 2026-10-06 |
| Renaming this document from a design-issue-only name to one that also answers "file-issue" resolves both topics to the same file | Ran `deno run -A src/design-issue/cli.ts match-design design-issue` and `deno run -A src/design-issue/cli.ts match-design file-issue` from the canonical clone after writing this document to its new path; both resolved to this document's path and both printed its full decision record | 2026-10-06 |
| A compaction can drop Gate 1 from an agent's own summary, leaving it to resume past a gate it never passed | An earlier run presented Gate 1. After compaction, the summary omitted the pending gate and the session resumed past it. This is why the workflow checks a stored gate record. | 2026-10-06 |
| The run that walked past Gate 1 presented it by hand, not through `deno task design:gate1` | The same transcript's steps before Gate 1 run `render_design_doc`, a hand-built headless `google-chrome --screenshot`, and a hand-built `google-chrome` open; `design:gate1` is never invoked | 2026-10-06 |
| `deno task design:gate1` is one entry point that checks, renders, screenshots and opens the document | Read `runGate1` in `src/design-issue/gate1.ts` and `runGate1Cli` in `src/design-issue/cli.ts` on `origin/dev`: it runs the document checker and the citation check, refuses a redundant parallel document, renders, screenshots headless, opens Chrome, and opens the Gate 1 record; `deno.json` maps `design:gate1` to that CLI | 2026-10-06 |
| `design:lint-plan` already stands before Gate 2 and checks `Needs Design` removals against each removed issue's body | Read `skills/design-issue/SKILL.md` on `origin/dev` ("The Gate 2 presentation depends on that check passing") and `checkNeedsDesignRemovals` / `lintPlanTableFile` in `src/design-issue/lint_plan.ts` | 2026-10-06 |
| A `deno task` run on agy reads and writes the same `~/.claude/state/` path Claude Code does | `getGate1StateDir` in `src/design-issue/gate1_record.ts` resolves to `$HOME/.claude/state/design-gate1`, and `scripts/write_issue_approval_token.ts` defaults its token to `$HOME/.claude/state/issue-approval-tokens/<session-id>.json`; the agy transcript above shows agy running `deno task design:lint-doc`, `design:verify-citations`, `design:stale-bodies` and `design:match-design` through its shell tool, and that transcript is owned by the same user as Claude Code's files, so `$HOME` is the same directory on both surfaces | 2026-10-06 |
| No code on `origin/dev` decides a design-issue Gate 1 or Gate 2 approval by matching Josh's wording in a chat reply | Searched `hooks/`, `scripts/` and `src/` on `origin/dev`: wording matching exists only for the book-gig batch approval (`isExplicitWholeBatchApproval` in `src/book-gig/gate2.ts`) and for recognising a filing request before the issue-approval token is written (`FILE_ISSUE_INVOCATION_RE` in `hooks/lib/check_token_write_authorization.ts`); `design:gate1-approve` records the reply verbatim and matches nothing in it, so the Gate 1 design neither reuses nor contradicts that behaviour | 2026-10-06 |
| The Gate 1 record stores a document's premise rows beside the document path, the presented fingerprint and time, and on approval the time, the reply and the approved fingerprint | Read the `Gate1Record` interface in `src/design-issue/gate1_record.ts` on `origin/dev`: it carries `premiseRows`, `premiseRowsSource`, `premiseRowsStoredAt` and `premiseRowsAdoptionReply` beside `docPath`, `presentedFingerprint`, `presentedAt`, `approvedAt`, `reply` and `approvedFingerprint` | 2026-10-06 |
| Presenting a document again keeps the premise rows already stored in its record | Read `openGate1Record` in the same file on `origin/dev`: it reads the existing record first and copies its `premiseRows`, `premiseRowsSource` and `premiseRowsStoredAt` into the record it writes, and it leaves the file untouched when the existing record cannot be read or parsed | 2026-10-06 |
| The Gate 1 presentation judges premise dates against the rows stored in the document's Gate 1 record, and the checker works out the presenting day itself | Read `runGate1` in `src/design-issue/gate1.ts` and `lintDesignDoc` in `src/design-issue/lint_doc.ts` on `origin/dev`: `runGate1` loads the record with `loadGate1Record` and passes its premise rows to `lintDesignDoc`, and the day comes from the clock inside `lintDesignDoc` | 2026-10-06 |
| Ten design documents carry a premises table, and the Gate 1 records of three of them hold stored premise rows | Listed every `*design*.md` under `~/Dropbox/web-jam-llms/` that has a premises section and ran `design:gate1-status` on each: ten documents; three records report stored premise rows (6, 11 and 35 rows, each stored on an approval), and the other seven report none | 2026-10-06 |
| The document checker requires a `Codex` column in the Both Surfaces table, with a non-empty cell on every row | Read `validateBothSurfacesSection` in `src/design-issue/lint_doc.ts` on `origin/dev` | 2026-10-06 |
| Codex has guard hooks registered, the WebJamApps skills linked and the full-access sandbox set, and no MCP server configured | Read `~/.codex/config.toml` (`sandbox_mode = "danger-full-access"`, eighteen `pre_tool_use` hook entries in its hook state, no MCP server sections), `~/.codex/hooks.json` (one `SessionStart` entry) and `~/.codex/skills` (thirteen skills symlinked into the canonical clone beside Codex's own `.system` folder) | 2026-10-06 |
| Codex loads a skill symlinked into `~/.codex/skills`, and agy does not read that folder | Searched Codex's session logs under `~/.codex/sessions`: the session of 2026-10-05 reads `.codex/skills/pr-review/SKILL.md`, a symlink into the canonical clone, twelve times; searched agy's configuration under `~/.gemini/config` and `~/.gemini/settings.json` for `.codex` and found no match, and `~/.gemini/config/plugins/webjam-tasks` is the only plugin folder there | 2026-10-06 |
| The Codex integration design registers the shared hook scripts for Codex, links the skills into `~/.codex/skills` and sets the full-access sandbox, all through its installer | Read the Safety hooks and Skills rows and the Where things live entry of `~/Dropbox/web-jam-llms/Token_Savings/codex-integration-design-2026-09-23.md` | 2026-10-06 |
| 23 design documents carry a date in their file name | Ran `find ~/Dropbox/web-jam-llms -maxdepth 2 -name '*-design-20*.md'`: 23 files across nine theme folders | 2026-10-10 |
| Open issues point at design documents by their dated file names | Ran `gh search issues "design-2026" --owner WebJamApps --state open --match body`: 152 open issues, web-jam-tools 128, JaMmusic 12, web-jam-back 10 and CollegeLutheran 2 | 2026-10-10 |
| The repository names design documents by their dated file names | Ran `grep` for a name ending `-design-<date>.md` over the Markdown, TypeScript and shell files of `dev` at `c764dc2`: 95 lines in 20 files | 2026-10-10 |
| A Gate 1 record is found by the document's absolute path, so a renamed document has no record until the record moves | Read `hashDocPath` in `src/design-issue/gate1_record.ts`, lines 74 to 77: the record's file name is the SHA-256 of the absolute path | 2026-10-10 |
| The tooling already recognises a design document whose name has no date | Read `src/design-issue/gate1.ts`, line 486: a name counts as a design document when it contains `-design-` or ends with `-design.md` | 2026-10-10 |
| The renderer writes a version and date line under the title of every rendered design document today | Read `scripts/render_design_doc.ts`, lines 352 to 374, and searched the five documents rendered on 2026-10-10: the script writes a `Version:` span and a `Revised:` span from the newest row of the revision table, and all five rendered pages carry both | 2026-10-10 |
| The tier-order design labels guard, hook and matcher work, and code that writes outside the repository, `Sol` or `Sonnet`, and keeps one Flash level | Read `~/WebJamApps/web-jam-tools/publications/model-tier-order.md`: the table under "Triage: which label an issue gets" gives "Logic- and safety-heavy coding" the label `Sol` or `Sonnet`; the definition beside it lists a change to "a guard, hook, matcher, filter, regular expression or permission rule" and code that "sends, writes or deletes something outside the repo"; and "One Flash level" says the medium level is retired | 2026-10-10 |
| The rendered page pages every table today, at 5 rows with sizes 5, 10, 25 and All, shows rows in the order the file holds them, and prints every row | Read `scripts/render_design_doc.ts` on `dev` at `fd7f6d5`: the table script sets `DEFAULT_PAGE_SIZE = 5` and `sizeOptions = ["5", "10", "25", "All"]` and skips a table with 5 rows or fewer; the table builder at lines 425 to 453 writes body rows in file order; and the `@media print` block hides the pager and shows every hidden row | 2026-10-10 |
| The document checker fails a revision table written newest first in the file | Read the order check in `src/design-issue/lint_doc.ts` on `dev` at `fd7f6d5`, lines 1027 to 1059: it compares each row's version and date with the next row's and reports "rows must run oldest to newest" | 2026-10-10 |
| Twelve design documents carry a revision table, and the Gate 1 records of nine of them still match the file as it stands | Searched every `*-design*.md` under `~/Dropbox/web-jam-llms/` for the revision table's heading and ran `deno task design:gate1-status` on each match: twelve files; nine records match their file, this document's record does not, and two files have no record | 2026-10-10 |
| Every design document's decision table sits under a heading the page's rule recognises | Listed the decision headings of all 24 `*-design*.md` files under `~/Dropbox/web-jam-llms/`: 19 contain "Decision record"; the other four designs use "Decisions Record", "decisions record", "Decision Log" and "Decisions"; the 24th file is a run record with no decision table | 2026-10-10 |
| High holds almost half of the open issues that carry a level, and no rule says how a level is chosen | Listed every open issue of the eight active repositories through `gh api repos/WebJamApps/<repo>/issues` and read each one's Priority from `issue_field_values`: 273 open issues, Urgent 5, High 73, Medium 55, Low 22 and 118 with none; web-jam-tools alone holds High 72 and Urgent 1. Searched `skills/`, `docs/` and `AGENTS.md` on `dev` at `fd7f6d5` for "Urgent": the only matches list the four level names or their identifiers | 2026-10-10 |
| GitHub's native dependency links show which open issues have other open work waiting on them | Ran `gh api repos/WebJamApps/<repo>/issues/<n>/dependencies/blocked_by` for all 273 open issues: 66 links to an open blocker, 53 distinct open blockers, 33 of them with no open blocker of their own, carrying High 17, Medium 8, Low 1, Urgent 1 and 6 with none | 2026-10-10 |
| Gate 1 approval covers every byte of the design document, and Phase 4's script writes into that document | Read `computeFingerprint` in `src/design-issue/gate1_record.ts` on `dev` at `fd7f6d5`, line 70: a SHA-256 of the whole file's text. Read `runConsumeMemoryRules` in `scripts/consume_memory_rules.ts`, lines 416 to 470: it appends a "Captured Rule" block for each consumed rule to the design document and writes that file back | 2026-10-10 |
| A captured-rules file beside a design document is not taken for a design document | Ran `deno task design:match-design` for "design-issue" and "file-issue" with `design-issue-file-issue-captured-rules.md` in the same folder: both still resolve to this document alone | 2026-10-10 |
| A document was given three revision rows for one day's design run, and a merged row that kept one issue's link | Read Claude Code's memory file `one-version-bump-per-design-run.md`, which records both events of 2026-10-10 with Josh's words, and read the review design's revision table, whose 2.1.0 row now links every issue behind that revision | 2026-10-10 |
| The duplicate search runs only when an issue is created; nothing runs it before Gate 2 | Searched `src/design-issue/`, `src/create-issue/` and `hooks/lib/` on `dev` for the duplicate-detection module: `createIssueAndVerify` in `src/create-issue/lib.ts` and the Claude Code create hook call it, `lint_plan.ts` does not, and `file_plan.ts` checks only for identical titles inside one plan | 2026-10-11 |
| The search's matching needs no network, so the plan check can run it on titles that are not filed yet | Read `findSimilarOpenIssues` in `hooks/lib/detect_duplicate_issue.ts`: it takes one title and a list of open titles and returns the look-alikes. Ran it from a scratch script over the eleven new titles of the plan this run filed on 2026-10-11, against the repository's 207 open issues and against each other | 2026-10-11 |
| A plan's new titles trip the search against each other as well as against open issues | That run: one title matched an open issue at 0.33, two new titles matched each other at 0.31, and eight matched nothing. Filing stopped at the first and needed an override at the second | 2026-10-11 |
| A title that trips the search on different work passes once reworded | Ran the same function on a reworded form of each of the two tripping titles, with the same open issues: both came back with no look-alike | 2026-10-11 |
| The shares, the ranking and the focus are designed in the backlog-groom design, and nowhere in this document | Read "The Priority check" in `~/WebJamApps/web-jam-tools/skills/backlog-groom/design.md`: the share table, the five ranking facts, the moves and the focus are there. Searched this document for "percent" and "focus milestone": this row is the only match | 2026-10-11 |
| The design skill's model guidance names Flash and Opus for design, and its tests pin the wording that Opus keeps every complex design | Read `skills/design-issue/SKILL.md`, its Phase 1 and Phase 2 headings and its Design Tiers section, and `test/skills_validation.test.ts` at the Design Tiers assertions. The guidance gives no design-session rule for Sol or Astra. These passages and assertions are the content to reconcile with the current-session authorization rule. | 2026-10-15 |
| The plan checker refuses a `Sonnet / Sol` tier cell | Read `checkMissingAndTier` in `src/design-issue/lint_plan.ts` on `dev` at `8f04d17`: a cell that is not one name on the model-tier list fails with `tier-unknown`, and no code splits a cell on `/` | 2026-10-15 |
| The plan filer passes a row's tier to GitHub as one label and checks no model label, in a real run or a dry run | Read `resolveLabels` and the pre-validation pass of `filePlan` in `src/design-issue/file_plan.ts` on `dev` at `8f04d17`: the tier string is added whole as one label, and the pre-validation and `--dry-run` paths check titles, approval tokens and identifiers only | 2026-10-15 |
| No repository has a label named `Sonnet / Sol`, and all eight have `Sonnet` and `Sol` | Ran `gh label list` on each of the eight active repositories: each lists `Sonnet` and `Sol`, none lists `Sonnet / Sol` | 2026-10-15 |
| The issue-creation script accepts both labels and checks no model label itself | Read `parseArgs` and `createIssueAndVerify` in `src/create-issue/lib.ts` on `dev` at `8f04d17`: `--label` and `--labels` each take a comma list and repeat, every label is passed to `gh issue create`, and the escalation reason is parsed and never read | 2026-10-15 |
| The issue-create guard allows the `Sonnet` and `Sol` pair when the labels are given separately, and asks for a reason because `Sonnet` is in it | Ran `hooks/lib/check_model_label_on_issue_create.ts` from `dev` at `8f04d17` on seven payloads: `--label Sonnet --label Sol`, `--label Sonnet,Sol` and an MCP create with labels `Sonnet` and `Sol`, each with a reason, passed; the same without a reason was refused for `Sonnet`; `--label 'Sonnet / Sol'` and an MCP label `Sonnet / Sol` were refused as no model label | 2026-10-15 |
| Code under `src/` already imports from the guard's library, so the filing tools and the guard can share a module | Read the imports of `src/create-issue/lib.ts` on `dev` at `8f04d17`: it imports `findIssueCreateBodyViolation` from `hooks/lib/check_model_label_on_issue_create.ts` | 2026-10-15 |
| The skill text tells models to file one model label, and backlog-groom reports any two as drift | Searched `skills/` on `dev` at `8f04d17` for the one-label rule: `skills/file-issue/SKILL.md` lines 16, 30, 115 and 281, `skills/design-issue/SKILL.md` line 387; `skills/backlog-groom/SKILL.md` line 49 lists "more than one model-tier label" as drift; `skills/work-issue/SKILL.md` line 39 reads one label | 2026-10-15 |
| GitHub links a sub-issue from another repository | Read GitHub's "Adding sub-issues" documentation: issues from other repositories can be added, up to 100 sub-issues per parent and eight levels; and the GitHub API lists web-jam-back's address-lookup routes issue as a sub-issue of a web-jam-tools epic | 2026-10-15 |
| The body-path check as first filed fails this document on skill names and placeholder entries, and with its corrections it fails only real gaps | Ran a scratch implementation of the filed rule over this document: 37 body paths, 33 uncovered, 25 of them `/design-issue` or `/file-issue`, the rest under folders listed only by placeholder; with the corrections in "Paths the design names" and the entries added to "Where Things Live", 14 body paths and none uncovered | 2026-10-15 |
| The Gate 1 record can carry a decision-row count beside the premise rows | Read the `Gate1Record` interface in `src/design-issue/gate1_record.ts` on `dev` at `8f04d17`: its fields after the document path and fingerprint are optional, as `premiseRows` is | 2026-10-15 |
| The plan filer reads its plan as JSON whose rows carry `tier`, `model`, `modelTier` and `labels` | Read `PlanIssueItem` and `parsePlanJson` in `src/design-issue/file_plan.ts` on `dev` at `8f04d17` | 2026-10-15 |
| The current label vocabulary has no Argon. | Read `skills/fix-labels/labels.yaml` and `skills/fix-labels/model-labels.json` on 2026-10-18: the generated model list includes Sol and Sonnet but not Argon. `src/fix-labels/generate-model-labels.ts` generates it from modelTier schema entries. | 2026-10-18 |
| The current shared check retains the old pair and reason restriction. | Read `src/shared/model_label_rule.ts` on 2026-10-18: only the exact Sol/Sonnet pair is accepted alongside single labels; Sonnet and Opus each require a reason. Its plan reader already splits `/` cells. | 2026-10-18 |
| The issue-create guard has a separate copy of that policy. | Read `hooks/lib/check_model_label_on_issue_create.ts` on 2026-10-18: isSolSonnetPair tests the pair and ESCALATION_LABELS contains Sonnet and Opus; its fallback notes still say exactly one label. | 2026-10-18 |
| The three filing tools use the shared check. | Read `src/design-issue/lint_plan.ts`, `src/design-issue/file_plan.ts` and `src/create-issue/lib.ts` on 2026-10-18: lint checks parsed tier labels without a reason; file-plan merges labels and checks each row with its reason; create-issue validates labels before creation. | 2026-10-18 |
| The working-model and grooming skill text still carries the old choices. | Read `skills/work-issue/SKILL.md`, `skills/backlog-groom/SKILL.md`, `skills/file-issue/SKILL.md` and `skills/design-issue/SKILL.md` on 2026-10-18: work-issue requires literal model/label matching and retains both labels; grooming points at the triage table; filing points here and at the tier-order policy, while trigger/resolver floors still name Sol/Sonnet only. | 2026-10-18 |
| The skill's Decision-Readiness Rule states conditions 1 to 8 and the workaround recommendation, and states neither the unasked condition nor the late addition. | Read `skills/design-issue/SKILL.md` on `origin/dev` on 2026-10-24, after the merge of the change carrying conditions 7 and 8: "### Decision-Readiness Rule" numbers eight conditions, its "#### Failure Shapes Ruled Out:" list includes "The workaround recommendation", and `grep -n -i -E "fallback\|did not ask\|late addition\|unasked"` on the file finds nothing in that section. | 2026-10-24 |
| Each tool reads skills and hook scripts through links into the canonical clone, and its settings, hook registrations and rules from files an installer writes | Ran `stat -c '%F %N'` on the laptop: `~/.claude/skills/design-issue`, `~/.claude/hooks/block-secret-dumps.sh`, `~/.gemini/config/plugins/webjam-tasks/skills/design-issue`, `~/.codex/skills/design-issue` and `~/.gemini/config/mcp_config.json` are symbolic links into the clone; `~/.claude/settings.json`, `~/.gemini/config/hooks.json`, `~/.gemini/settings.json`, `~/.codex/config.toml`, `~/.codex/hooks.json` and `~/.codex/rules/web-jam-tools.rules` are regular files | 2026-10-25 |
| agy's GitHub MCP configuration was a separate file still launching the server through Docker until it was linked by hand | Before `scripts/install-agy-config.sh` ran on 2026-10-25, `~/.gemini/config/mcp_config.json` was a regular file last changed 2026-09-24 holding one `docker run` line and no line launching `~/.local/bin/github-mcp-server`; after it ran, the path is a link to `agy/config/mcp_config.json` with 0 and 1 such lines | 2026-10-25 |
| Codex's installed hooks and rules had drifted from the repository with nothing reporting it | Ran `deno task install-codex --check`: exit 1, reporting the PreToolUse registration of `check-issue-citation-on-write.sh` and the PostToolUse registration of `regenerate-memory-index.sh` missing and `~/.codex/rules/web-jam-tools.rules` different. Searched `scripts/`, `hooks/` and `deno.json` for a caller of `install-codex --check`: none | 2026-10-25 |
| `scripts/install-hooks.sh --check` reports drift for Claude Code's hook links and settings and for agy's `hooks.json`, and the start-of-session drift reminder checks the same two tools | Ran `bash scripts/install-hooks.sh --check`: "check passed (no drift)", naming `settings.json` and `hooks.json`. Read the header of `hooks/lib/check_hook_install_drift.ts`: Claude Code checks 1 to 3 and agy checks 4 and 5, nothing for Codex, and a caveat that a registered agy hook may still not fire | 2026-10-25 |
| The agy configuration installer and the skill installer have no check mode | Searched `scripts/install-agy-config.sh`, `scripts/install-skills.ts` and `src/install-skills/` for `--check` and `drift`: no match | 2026-10-25 |
| agy registers no start-of-session hook, and Codex has a start-of-session hook entry | `scripts/install-hooks.sh` passes `--forbid-lifecycle-hooks` when it merges agy's `hooks.json`; `~/.codex/hooks.json` holds one SessionStart entry, running `codex-reaper-startup-check.sh` | 2026-10-25 |
| Neither the daily update script nor `agents` runs any installer | `grep -n -E 'install-(hooks\|skills\|codex\|agy-config)' scripts/update-all.sh scripts/agents.sh`: no match | 2026-10-25 |
| `design:lint-doc` requires a Codex column in the tool-by-tool table and checks no other tool's column by name | Read `validateBothSurfacesSection` in `src/design-issue/lint_doc.ts`: it finds the column whose header names Codex and fails `require-both-surfaces-codex` when there is none | 2026-10-25 |
| The renderer flips only the revision table, the premises table and the decision record, and the plan check renders the Gate 2 plan through its own entry point | Read `orderTableRows` in `scripts/render_design_doc.ts`: it reverses the revision table and a table under a decision-record heading, sorts the premises table by `Proved` date, and returns every other table in file order; `src/design-issue/lint_plan.ts` renders the plan through `renderDesignDocFile`, and `src/design-issue/gate1.ts` renders a design through `renderDesignDoc` | 2026-10-25 |
| No command renders a runbook, and most runbooks have no page | Read `src/design-issue/lint_runbook.ts`: it checks format and renders nothing. Counted `~/Dropbox/web-jam-llms/*/*manual-steps*`: 52 `.md` files and 6 `.html` files | 2026-10-25 |
| The renderer opens a page in dark mode by default | Read `scripts/render_design_doc.ts`, line 486: the page's root element carries `data-theme="dark"` | 2026-10-25 |
| 50 open `Josh` issues point at a runbook `.md` | Ran `gh issue list --state open --label Josh` on each of the eight active repositories and counted bodies matching `manual-steps-<date>.md`: 50 | 2026-10-25 |
| A hook issue's pull request names it `Part of` by rule, which left a hook issue open and its `Josh` verification issue blocked | Read `docs/cross-ai-rules.md`, line 441 ("A PR FOR A HOOK ISSUE NEVER CLOSES THE ISSUE") and `skills/draft-pr/SKILL.md`, line 107. Read the pull request built on branch `agy/1320-scripts-install-hooks-install-the-agy-sk`: it closes two other issues and names the hook issue only as `Part of`, "remains open for installation and live hook verification"; that issue's `Josh` verification issue, blocked by it, is still open | 2026-10-25 |
| The repository's default branch is `dev`, so a closing line in a pull request into `dev` closes its issue on merge | Ran `gh repo view WebJamApps/web-jam-tools --json defaultBranchRef`: `dev` | 2026-10-25 |
| The stale-body check reads every line of an issue body, its own exclusion sections included, against the design's out-of-scope topics | Read `checkScopeContradictions` in `src/design-issue/stale_bodies.ts`, lines 689 to 759: it skips code blocks and heading lines only; the pattern at line 404 finds the design's section headed `Non-goals`, `Out of scope`, `What stays out of scope` or `Excluded scope` | 2026-10-25 |
| No command adds a blocked-by link to an existing issue, and the removal command takes only ancestor links | Read `scripts/unblock-issue.ts`: its header says it removes only a link to the issue's own parent or ancestor; read `src/design-issue/file_plan.ts`, lines 921 to 926: links are set for the plan's own new items; `deno.json` holds `unblock-issue` and no adding task | 2026-10-25 |
| Approval already checks the session and the exact reply. A message another agent typed can reach that check. | Read `src/design-issue/gate1_reply.ts` and `cli.ts` at `db054158`. The reader finds turns for the named session and tests the quoted text against their contents and the presentation time. The tool's user role alone does not identify who typed in a tab. | 2026-12-24 |
| 8 of the 22 design documents with a revision table hold it below another section | Listed every `*-design*.md` under `~/Dropbox/web-jam-llms/`: 35 files, 22 with a revision table, 14 of them with it as the first section | 2026-10-25 |
| Five active repositories have a user-facing front end and three have none | Ran `gh api repos/WebJamApps/<repo>/contents` for the eight active repositories: JaMmusic, CollegeLutheran, AppersonAuto, TimShermanMusic and HenricksonForSalem hold `index.html` and `vite.config.ts`; web-jam-tools, web-jam-back and WebJamSocketCluster hold neither | 2026-10-25 |
| The renderer shows no image from Markdown and escapes an `<img>` tag, and the page already sizes images to its width | Read `scripts/render_design_doc.ts`: `parseInlineMarkdown` has no image syntax and escapes raw HTML, `sanitizeSvg` passes an inline SVG through, and the stylesheet holds `img { max-width: 100% }` | 2026-10-25 |
| The citation check reads an all-digit 3- or 4-digit colour code as a citation | Read `src/design-issue/lint_doc.ts`, line 420: `CITATION_BARE_NUMBER_REGEX` matches `#` and 1 to 5 digits not preceded by a letter, digit, `_`, `.`, `/` or `-`, so a three-digit grey written after `="` matches | 2026-10-25 |
| Nothing checks a plan that retires code, and the rule for changing a value covers values only | `grep -c -i retire src/design-issue/lint_plan.ts`: 0. Read "Changing a value tools read" in `skills/design-issue/SKILL.md`: it covers a revision that changes a value tools read, and names no retired code | 2026-10-25 |
| Claude Code's allow list already carries the unblock command, written by the hook installer | `scripts/install-hooks.sh`, line 693, writes `Bash(deno task unblock-issue *)`; `~/.claude/settings.json` holds it once | 2026-10-25 |
| The installed rule 7 covers only the current run and the current design document | Read `skills/design-issue/SKILL.md` in the canonical clone at `f1c0d35`, line 123: "check whether Josh's rulings in this run, or the design document's standing rules, already determine the answer" | 2026-10-27 |
| A ruling on a mechanism can sit in another theme's decision record and nowhere in the current topic's document | A cross-theme search found the relevant sandbox ruling in the Codex integration design. The access controls documents did not contain it. | 2026-10-27 |
| 34 Markdown files under the design-documents root, outside `claude-backup/`, carry a decision heading the page's rule recognises | Listed the 183 `*.md` files under `~/Dropbox/web-jam-llms` outside `claude-backup/` and tested each for a heading containing `decision record`, `decisions record` or `decision log`, or reading `Decisions`: 34 match | 2026-10-27 |
| The existing decision-record reader matches fewer headings than the page and shortens each outcome | Read `src/design-issue/gate1.ts`: `parseDecisionsRecord` (line 871) keeps the first and last cell of each row under a heading matching `DECISIONS_RECORD_HEADING` (line 848), which needs `decision` and `record`, and cuts the outcome at 240 characters (line 873); `scripts/render_design_doc.ts` line 207 also recognises `decision log` and a bare `Decisions` | 2026-10-27 |
| No earlier-rulings search exists in the repository | `grep -rn "search-rulings\|search_rulings"` over the web-jam-tools canonical clone's `.ts`, `.md` and `.json` files: no match; `deno.json` lists no such task | 2026-10-27 |
| A plain `grep` of the design-documents root also matches Claude Code's memory backups | `find ~/Dropbox/web-jam-llms/claude-backup -name "*.md"` lists 373 files; `grep -rn -i "earlier ruling" ~/Dropbox/web-jam-llms --include=*.md` returns `claude-backup/projects/-home-example/memory/search-all-designs-for-a-mechanism-before-recommending.md` among its matches | 2026-10-27 |
| No earlier ruling confines rule 7 to one design document | A search across the design collection for prior rulings and document ownership found no restriction to the current document. | 2026-10-27 |
| Account checks can distinguish signed-in and signed-out states without exposing secrets | All seven command-line tools were present. The checks distinguished signed-in accounts from unauthenticated sessions without requiring credential values. | 2026-10-28 |
| Claude Code's server list includes the claude.ai connectors and their state, and agy's and Codex's servers are read from their configuration files | Compared the connector listing with the server entries in the other clients’ configurations. The clients expose different inventories. | 2026-10-28 |
| A way in can need no key: the Dropbox desktop app's command line is signed in on the laptop | `command -v dropbox` gives `/usr/bin/dropbox`, `dpkg -S /usr/bin/dropbox` gives `nautilus-dropbox`, and the Access Controls design run found it signed in as example-operator with no key in any agent's environment | 2026-10-28 |
| The earlier ruling on a way in that needs no key is the browser-session rule, and no design rules on listing signed-in tools | `grep -rn -i -E` for "already signed in", "signed in to", "every route to" and "logged in on the laptop" over every `*.md` under `~/Dropbox/web-jam-llms` outside `claude-backup/`: `AI_Misbehaves/permission-consent-rules-epic-2026-08-01.md` (a browser already signed in completes the consent with one click; the rule now in `docs/josh-manual-controls.md`) and the MongoDB backup design's list of what an agent on the laptop can reach; nothing else | 2026-10-28 |
| The plan check treats a row as an existing issue only when its title exactly matches an open issue's | Read `checkDuplicatePlanTitles` in `src/design-issue/lint_plan.ts` at `f1c0d35`, lines 868 to 873: rows whose title equals an open issue's are left out of the search, and every other row is searched against all open issues, its own issue's old title included | 2026-10-28 |
| The plan's `#` cell is read for the parent match and the row labels, and the stale-body check reads issue citations anywhere in the plan's table | Read `src/design-issue/lint_plan.ts` at `f1c0d35`: the parent match compares the cell and the row's position with `row N` (lines 207 to 213), and messages label rows from it (lines 628 and 888); `src/design-issue/stale_bodies.ts` takes table issues from citations in the plan's cells | 2026-10-28 |
| The route-verb check is read only by the stale-body check and its test | `grep -rl` over `test`, `src`, `skills` and `docs` at `f1c0d35` for `verb-reconciliation`, `checkDecisionAndVerbReconciliation`, `extractEndpointsFromDoc` and `missing HTTP method`: `src/design-issue/stale_bodies.ts` and `test/design_issue_stale_bodies.test.ts` only | 2026-10-28 |
| The route-verb check demands every verb a design names for a route once an issue mentions the route, and a file path counts as a mention | Read `checkDecisionAndVerbReconciliation` in `src/design-issue/stale_bodies.ts` at `f1c0d35`, lines 979 to 1024: a route counts as mentioned when the issue's text contains it as a substring, and every verb `extractEndpointsFromDoc` found anywhere in the design for it is required; `deno task design:stale-bodies` on web-jam-back's gig-checks issue flags `POST, GET` for `/gig` and `PUT, GET` for `/gig/:id` | 2026-10-28 |
| An issue shows the open-pull-request icon only for a linked pull request, a link comes only from a closing keyword on a pull request to the default branch or a hand link, and a linked issue closes on merge | Read GitHub's "Linking a pull request to an issue" page and ran `gh repo view` of the eight active repositories for their default branch: "The pull request must be on the default branch"; "When you merge a linked pull request into the default branch of a repository, its linked issue is automatically closed"; the keywords are close, closes, closed, fix, fixes, fixed, resolve, resolves, resolved; no way to link without closing is described; the default branch is `dev` in all eight | 2026-10-29 |
| `Part of` and a missing issue line leave an open pull request unlinked, and a `codex/` branch opens with no issue line | `gh pr view` of web-jam-tools pull requests 1601, 1600, 1593, 1592 and 1577 for their head branch, first issue line and linked issues; read lines 382 to 384 of `scripts/create-draft-pr.sh` on `origin/dev`: 1592, on an `agy/` branch carrying its issue number with a `Closes` line, is linked to its issue; 1600 and 1601, on `agy/` branches each with a `Part of` line, are linked to nothing; 1593 and 1577 (`codex/direct-pr-review-authorization`, `codex/visible-implementation-pr-links`) carry no issue line and are linked to nothing; the script takes the issue number only from a branch matching `^[^/]+/([0-9]+)(-|$)` or from `--issue` | 2026-10-29 |
| `/work-issue` counts an open pull request naming the issue with `Closes` or `Part of` as work in flight | Read line 81 of `skills/work-issue/SKILL.md` on `origin/dev`: its open-pull-request filter is `test("(?i)(closes|part of)\\s+(?:(?:WebJamApps/)?<Repo>)?#<num>([^0-9]|$)")` | 2026-10-29 |
| A change to an existing hook or skill is live once `dev` is pulled, because each tool's installed hook and skill is a link into the canonical clone | `readlink -f` of `~/.claude/hooks/opus-delegation-gate.sh`, `~/.claude/skills/draft-pr`, `~/.gemini/config/plugins/webjam-tasks/skills/draft-pr` and `~/.codex/skills/draft-pr`: all four resolve into `/home/example/WebJamApps/web-jam-tools/` | 2026-10-29 |
| Organization issue fields are visible and searchable in GitHub. | Checked the organization issue-fields endpoint and GitHub’s issue-field documentation. Creation requires the appropriate organizational permissions. | 2026-10-29 |
| A GitHub Actions workflow's own token can set an issue field value on a merge | GitHub's "Permissions required for GitHub Apps" page; `gh api` of each active repository's Actions permissions and default workflow permission: `PUT` and `POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values` need the repository's "Issues" permission, write; Actions is enabled with all actions allowed in web-jam-tools, JaMmusic and web-jam-back, and the default workflow token is `write` | 2026-10-29 |
| The lookup returned a resume record as a design, and found nothing for an issue whose body names its design | Ran `deno task design:match-design "session load"` and `deno task design:candidates --epic` on the session-load Epic's citation from the canonical clone at `121b662`: the first resolved a file under `resume-records/` and exited 0; the second printed "No existing design document found" and exited 0 | 2026-10-30 |
| The lookup's defects are in its name test, its topic cut and its citation reader | Read `src/design-issue/gate1.ts` at `121b662`: `isDesignDocFilename` accepts any name containing `-design-`, and `extractTopicFromText` falls back to the first word. Read `resolveCitationDetails` in `src/design-issue/candidates.ts`: it asks `gh` for the title and milestone only, and `runCandidatesCli` exits 0 on no document, suggesting a dated name | 2026-10-30 |
| A name ending `-design.md` or `-design-<date>.md`, outside three folders, keeps every real design and drops every resume record | Listed every `.md` one level under `~/Dropbox/web-jam-llms`: 56 names pass today, 18 of them resume records; the ending test passes 38, one of them a resume record, and leaving out `resume-records/`, `claude-backup/` and `backups/` gives 37, none of them lost | 2026-10-30 |
| The test in `isDesignDocFilename` is also read by Gate 1 and the rename command, and its tests name only files the new test decides the same way | `grep -n isDesignDocFilename` over `src/` and `test/`: `src/design-issue/gate1.ts`, `src/design-issue/rename_doc.ts`, and `test/design_issue_gate1.test.ts` lines 762 to 789 | 2026-10-30 |
| Reading the body settles most issues, and a title cannot prove no design exists | Read the bodies of all 386 open issues in the eight active repositories: by full path, 235 name one design, 30 several, 121 none. Today's title lookup on the 236 a first count found naming one: 52 right, 16 wrong, 168 none. The rule of step 4 reporting "none" on an empty list over the 233 issues naming one existing design by file name: 37 wrong; of the 196 that listed designs, 64 lacked the right one, and the list's median length was 2 and its longest 7 | 2026-10-30 |
| A whole-title search of the designs' text would not rescue those titles | `grep -rlF` over the design documents for three false-none titles: no match | 2026-10-30 |
| Most issues naming several designs span parts each design owns, and the rest split one subject or mention a design in passing | Read every line naming a design in those 30 bodies: about 18 span designs owning different parts, 6 name the Dropbox and hooks designs for what and how, about 6 mention one as a test command, source or history | 2026-10-30 |
| The plan's duplicate search compares rows across repositories while its comparison with open issues stays in one | Read `checkDuplicatePlanTitles` in `src/design-issue/lint_plan.ts` at `121b662`: `planMatches` searches every entry of `newRows`, whatever its `repo`, and `openMatches` reads `issuesByRepo.get(repo)` | 2026-10-30 |
| A run of 12 words finds real copies with little noise once paths and quoted names are left out | Ran a scratch script over the bodies of the 37 designs: 47 document pairs share such a run with backticks and quotes kept, mostly paths; 11 with them left out, among them "The Priority level" text shared by `backlog-groom-design.md` and this document and the audit text shared by the two Operations upgrade designs | 2026-10-30 |
| Earlier rulings on the lookup and on one source were read | `design:search-rulings` is not yet in `deno.json`, so ran `grep -rln -i -E 'could not tell\|weak match\|theme-level\|same repository'` and `grep -rln -i -E 'match-design\|design:candidates\|canonical.design.doc'` over the design documents outside `claude-backup/` and `resume-records/`: the rows touching them are this document's decision 46 (a theme-level fallback, now a listed candidate per decision 115), its "One document owns each rule" and the hooks design's guard rule that a guard refuses when it cannot tell | 2026-10-30 |
| `design:rename-doc` rewrites issue bodies through `edit-issue`, so a flat refusal of two design paths would stop a rename on the 30 issues not yet corrected | Read `src/design-issue/rename_doc.ts`, line 399: it runs `edit-issue` on every open issue naming the old file | 2026-10-30 |
| Each tool reaches the skill text through a link into the canonical clone, and the lookup needs no registration | `readlink -f` of `~/.claude/skills/design-issue`, `~/.gemini/config/plugins/webjam-tasks/skills/design-issue` and `~/.codex/skills/design-issue`: all resolve to `skills/design-issue` in the clone. `deno task tools:check` is not yet in `deno.json`. `design:match-design` and `design:candidates` are `deno.json` tasks | 2026-10-30 |
| `design:lint-plan` reads one design document, and a second `--design-doc` replaces the first | Read on `dev` at `37c963d`: `src/design-issue/lint_plan.ts` line 1092 declares `design-doc` a plain `parseArgs` string, so the last value given wins; line 104 holds one `designDocPath`, and lines 674 to 692 check one Gate 1 record. On 2026-11-04 a plan whose rows built three designs failed its `Closes when` check for the two designs not given, and its rows named those designs' sections in plain words to pass | 2026-11-04 |
| `design:file-plan` reads one design for every item | Read on `dev` at `37c963d`: `src/design-issue/file_plan.ts` lines 531 to 551 refuse a plan with no top-level `designDoc`, read that one file, and check every item's acceptance criteria against its headings; `IssuePlanDoc` and `PlanIssueItem` (lines 55 to 64 and above) carry no per-item design | 2026-11-04 |
| Adding a `Design` column changes a value the plan table's readers depend on | `grep -rn -F "\| Closes when \|"` over `skills`, `src`, `scripts`, `docs` and `test`: `skills/design-issue/SKILL.md` and four tests, `test/model_label_rule_chain.test.ts`, `test/design_issue_stale_bodies.test.ts`, `test/design_issue_plan_table.test.ts` and `test/design_issue_lint_plan.test.ts`; `src/design-issue/plan_table.ts` lines 14 to 23 hold the eight header cells and line 142 matches a header only of exactly that length; `lint_plan.ts` lines 117 to 125 resolve its columns from that header; `stale_bodies.ts` line 280 parses plan tables with it | 2026-11-04 |
| No earlier ruling covers a plan built from several designs | `grep -rln -i -E 'design-doc\|several designs\|more than one design\|one design document\|plan built from'` over the design documents outside `claude-backup/` and `resume-records/` (`design:search-rulings` is not in `deno.json`): the design-document matches are this document's "Issues filed from a design point at it", which holds an issue to one design and is kept, and the health-wellness design's ruling that its theme has one design, which is about that theme | 2026-11-04 |
| The two rules that led a run to delete worked content are stated in the skill and in no design document | `grep -n -i` for "leaves the design" and "consolidat" in `skills/design-issue/SKILL.md` on `dev` at `35cb321`: line 481 ("either the mechanism resting on it leaves the design") and line 485 ("Consolidation happens BEFORE Gate 1"); `grep -rln -i` for "Consolidation happens BEFORE Gate 1", "mechanism resting on it leaves the design" and "Josh never reviews a working draft" over every `*.md` under `~/Dropbox/web-jam-llms` outside `claude-backup/` and `resume-records/`: no match | 2026-11-05 |
| Nothing records what a design document held during a run or before its last approval | `grep -rln -E "approved\.md\|seen\.json\|worked content"` over `src/design-issue/`, `scripts/` and `hooks/` on `dev` at `35cb321`: 0 files; "The Rendered Page" takes its approved copy only of a document that matches its approved fingerprint, so a new document has none | 2026-11-05 |
| No hook recognises a write to a design document today | `grep -rln -i "design document"` over `hooks/` on `dev` at `35cb321` finds only `hooks/lib/check_issue_approval_token.ts` and `hooks/lib/check_model_label_on_issue_create.ts`, neither a PostToolUse hook; `scripts/install-hooks.sh` lines 238 to 241 register two PostToolUse hooks, neither for design documents | 2026-11-05 |
| The reader that picks Josh's own turns out of a transcript exists, and the Gate 1 approve command does not use it yet | `hooks/lib/select_transcript_entry.ts` line 253 exports `isOwnSessionUserTurnBoundary`; `grep -n "session-id\|sessionId" src/design-issue/cli.ts` on `dev` at `35cb321`: no match | 2026-11-05 |
| The renderer already recognises a decision-record heading, so the check can read decision rows with the same test | `scripts/render_design_doc.ts` line 207: `/\b(?:decisions? record\|decision log)\b\|^decisions$/i` | 2026-11-05 |
| An approved design already carries a "Next steps" section of the shape this design allows | `grep -n "^## " ~/Dropbox/web-jam-llms/songwriting/web-jam-music-media-design.md`: `## Next steps` at line 91, between `## How it works` and `## What it refuses to do`, listing two later design runs each naming what it waits on | 2026-11-05 |
| No earlier ruling covers keeping a draft, a snapshot, or content removed from a design | `design:search-rulings` is not in `deno.json` on `dev` at `35cb321`, so ran `grep -rn -i -E "working draft\|snapshot\|removed here\|deleted content\|worked on\|next steps section\|keep every section"` over the `*.md` files under `~/Dropbox/web-jam-llms` outside `claude-backup/` and `resume-records/`: two matches, an audit's "historical audit snapshot" and the MongoDB backup design's Atlas snapshot ruling, neither about design content | 2026-11-05 |
| The creation path's only create call is `gh issue create`, and `design:file-plan` files through the same function | Read `createIssueAndVerify` in `src/create-issue/lib.ts` on `dev` at `35cb321`: step 1 runs `gh issue create` (lines 758 to 759); the type, Priority, parent and blocked-by steps after it call `gh api graphql`; `src/design-issue/file_plan.ts` imports `createIssueAndVerify` and calls it at both of its create sites, lines 697 and 772 | 2026-11-06 |
| GitHub's GraphQL create can fail while GitHub's other calls work, and its message reads `Something went wrong while executing your query` | `GH_DEBUG=api` on the failing create on 2026-11-05: the repository, milestone and label lookups returned 200 with data; the `IssueCreate` mutation returned HTTP 200 with `GraphQL: Something went wrong while executing your query on 2026-11-05T23:24:19Z. Please include ... when reporting this issue.`, three times between 23:22 and 23:24 UTC. Re-checked on 2026-11-06 by listing the issues created that evening, below: none between 23:00 and 23:25:55 UTC, which matches three failed creates | 2026-11-06 |
| None of those failed calls, nor one REST call that came back empty, created an issue | `gh api "repos/WebJamApps/web-jam-tools/issues?creator=example&since=2026-11-05T23:00:00Z&state=all"`, run again on 2026-11-06: the first issue created after 23:00 UTC that evening is the one the REST retry filed, at 23:25:55; none earlier | 2026-11-06 |
| One REST create sets the title, body, labels, milestone and native type together | The issue the REST create filed at 23:25:55 UTC on 2026-11-05, read on 2026-11-06 with `gh api repos/WebJamApps/web-jam-tools/issues/<number>/timeline`: `milestoned` at 23:25:56, `issue_type_added` at 23:25:57 and `labeled` at 23:25:58, all before the script's later parent step at 23:26:13, so the one create carried all three; the create itself returned `HTTP/2.0 201 Created` | 2026-11-06 |
| `gh api`'s default REST version is deprecated, and `2026-03-10` is accepted with no deprecation notice | On 2026-11-06, from a script file: a read of one issue through `gh api -i` without a version header returned `X-Github-Api-Version-Selected: 2022-11-28`; the same read asking for `2026-03-10` returned `HTTP/2.0 200 OK` and `X-Github-Api-Version-Selected: 2026-03-10` with no `Deprecation` header. GitHub's "API Versions" page lists `2022-11-28` closing on March 10, 2028 and `2026-03-10` as "Not yet scheduled", and says requests without the header default to `2022-11-28` | 2026-11-06 |
| Opening an issue by its number shows it at once after it is created | Read step 5 of `createIssueAndVerify` on `dev` at `35cb321`, lines 1037 to 1043: it runs `gh api repos/<repo>/issues/<number>` straight after the create and fails the filing when that read fails; every filing on 2026-11-05 through `deno task create-issue` passed that read-back | 2026-11-06 |
| No earlier ruling covers filing through a second route or retrying a failed create | `design:search-rulings` is not in `deno.json` on `dev`, so ran `grep -rn -i -E 'REST (route\|interface\|api)\|graphql.*(fail\|fallback)\|silent retr\|retry the create\|fall back to'` over the `*.md` files under `~/Dropbox/web-jam-llms` outside `claude-backup/` and `resume-records/`: matches about other products' REST interfaces, Playwright routes and this design's own "No silent retries", none ruling on a second create route | 2026-11-06 |
| Each tool can start a one-shot session on the others from its own shell | `command -v claude agy codex`: all three under `/home/example/.local/bin/`; `claude --help` lists `-p, --print` and `--model`; `agy --help` lists `-p`, `--print`, `--model` and `--print-timeout`; `codex exec --help` reads "Run Codex non-interactively"; `~/.codex/config.toml` line 1 reads `sandbox_mode = "danger-full-access"` | 2026-11-08 |
| `/work-issue`'s check of a merged issue runs only deterministic commands that change nothing, so a one-shot session is left unchecked | Read `skills/work-issue/SKILL.md` on `dev` at `a7dd856`, line 109, "Non-mutating verification bounds": "Only deterministic, non-mutating validation commands are executed", and anything else "falls to **Outcome 3** (unable to determine) and remains unchecked for human review" | 2026-11-08 |
| No design document owned that bound, and the only earlier ruling on steps after a merge is this design's | `grep -rl -i "non-mutating"` over `~/Dropbox/web-jam-llms` design documents: no file; the bound came in with commit `6eb41a2` on 2026-10-19. `grep -rln -i -E "after-merge\|after the merge\|post-merge\|post merge"` over the same documents: this design, the tier-order design (a model-slug line, not a ruling) and the engineering-rigor design's ruling of 2026-08-12, which sent such steps to a `Josh` issue and which decision 111 replaced; `docs/cross-ai-rules.md` on `dev` already points at "Manual Steps & Runbooks" | 2026-11-08 |
| The criterion check passes any backtick span or any quoted heading, so a probe string passes as a command | Read `src/design-issue/lint_plan.ts` on `dev` at `a7dd856`, `checkCriterionOrClosesCell`, lines 577 to 613: any non-empty backtick span sets `hasCommand`, and a criterion is valid with one quoted heading or one such span; `design:lint-plan` calls it on the "Closes when" cell at line 640 and `src/design-issue/file_plan.ts` on each body criterion at line 405 | 2026-11-08 |
| `create-issue` runs the body check itself, so a check added there reaches every tool, Codex included | Read `src/create-issue/lib.ts` on `dev` at `a7dd856`: line 618 calls `findIssueCreateBodyViolation` from `hooks/lib/check_model_label_on_issue_create.ts`. `grep -c require-model-label-on-issue-create` over `~/.claude/settings.json`, `~/.gemini/config/hooks.json` and `~/.codex/config.toml`: 1, 1 and 1, the Codex entry at line 274 reading `WJT_SURFACE=codex '/home/example/.claude/hooks/require-model-label-on-issue-create.sh'`, so the hook and the task's own call both enforce the body check on every tool | 2026-11-08 |
| One-shot sessions on all three tools have already run a guard probe | `secret-guards-design.md`, "The same refusals on each tool", second table: one-shot sessions on Claude Haiku, Gemini Flash and GPT-6 Luna ran seven harmless commands on 2026-10-31; the table read there on 2026-11-13, six rows refused on all three and `printenv PROBE_FAKE_TOKEN` run on all three | 2026-11-13 |
| An agent issue carried a step after the merge with no commands, and its lane stopped on it | Read the `printenv` guard issue with `gh issue view`: its last acceptance criterion reads "one-shot sessions on Claude Code, agy and Codex each refuse `printenv PROBE_FAKE_TOKEN`", with no launch command; the Sol run on it reported those checks "remain unverified" under `/work-issue`'s bound | 2026-11-08 |
| No open pull request changes the creation path | Listed the open pull requests in web-jam-tools with `gh pr list --state open` and read each one's files with `gh pr view --json files`: none touches `src/create-issue/` | 2026-11-06 |
| Adding a `Size` column changes a value the plan table's readers depend on | `grep -rn -F "\| Closes when \|"` over `skills`, `src`, `scripts`, `docs` and `test` on `dev` at `35cb321`: `skills/design-issue/SKILL.md`, `test/model_label_rule_chain.test.ts`, `test/design_issue_stale_bodies.test.ts`, `test/design_issue_plan_table.test.ts` and `test/design_issue_lint_plan.test.ts`; `src/design-issue/plan_table.ts` lines 14 to 23 hold the eight header cells and `headerMatchesPlanTable` at line 142 matches only a header of exactly that length; `lint_plan.ts` lines 117 to 125 resolve its columns by name from that header; `stale_bodies.ts` imports `parsePlanTable` from it. The `Design` column above is not yet in that header | 2026-11-06 |
| The pull-request script knows the author's model and the base branch, so it can count the change | Read `scripts/create-draft-pr.sh` on `dev` at `35cb321`: `--author "<tool> — <model>"` is required outside Codex and checked against the roster (lines 21 to 42), and `BASE` defaults to `dev` with `--base` overriding it (lines 239 to 303). It reads no diff size today | 2026-11-06 |
| The 600-line rule is the only size rule, nothing checks it, and Flash's pull requests break it often | `git grep -n -E "\b600\b"` on `dev` at `35cb321`: only `skills/design-issue/SKILL.md` line 321 and the test pinning it at `test/skills_validation.test.ts` line 943; no script reads a size. Of 132 reviewed Flash pull requests since 2026-09-15, 56 were over 600 lines at first review (`deno run --allow-read summarize.ts` in `~/Dropbox/web-jam-llms/Token_Savings/flash-rework-data-2026-11-05/`) | 2026-11-06 |
| No earlier ruling sets a smaller limit for everyday work | `design:search-rulings` is not in `deno.json` on `dev`, so ran `grep -rn -i -E "600 changed lines\|600 lines\|Sized for Flash\|Flash row\|Flash-sized\|non-test lines"` over `~/Dropbox/web-jam-llms` outside `resume-records`: the 600 lines set on 2026-08-15 ("its my review burden"), plan rows citing it, and the tier-order ruling of 2026-10-16 not to narrow Flash's row by kind of work | 2026-11-06 |
| The level test "other open issues are waiting on it and nothing open blocks it" fitted 85 open issues, and none of them carried Urgent until five were set by hand | Ran `deno task backlog-groom:collect` (433 open issues in the eight active repositories) and counted, from the snapshot, the open issues with no open blocker and no `Blocked` label that an open issue waits on: 85, at High 44, Medium 33, Urgent 5 and Low 3, the 5 being the ones set to Urgent by hand that morning; 72 of the 85 are in web-jam-tools, whose 290 non-Epic issues give Urgent a share of 29 | 2026-11-11 |
| An Urgent issue sat blocked with no Urgent issue to work | Read the backup gate issue's blockers two levels deep through `gh api graphql`, before any edit: four open blockers at High, Medium, Medium and Medium, and under them five issues with every blocker closed, at High, High, High, Medium and Medium | 2026-11-11 |
| No command passes a level to a blocker | Read `setPriority` in `scripts/edit-issue.ts`, lines 120 to 165: it sets and reads back the one issue named. Read `checkPriority` in `src/design-issue/lint_plan.ts`, lines 406 to 424: it checks only that the cell holds one of the four level names. `grep -n -i priorit src/create-issue/lib.ts`: lines 848 to 884 set the level of the issue being created and no other. Read `src/backlog-groom/rank.ts`, lines 136 to 152: the order uses how many open issues wait on an issue and never their levels | 2026-11-11 |
| A plan file states its dependency chain in prose, so the plan check cannot read which row waits on which | Read the plan filed on 2026-11-10 for the backup work: its chain is a numbered list under `## Dependency chain` ("Row 3 is blocked by row 2, by …"), and the plan table has no column for it; `PlanIssueItem` in `src/design-issue/file_plan.ts`, lines 36 to 54, is where `blocked_by` is machine-readable | 2026-11-11 |
| The issue filed to wait for Example Distributor's reply carried no `Blocked` label and had no reminder | The issue body documented an external dependency, but the issue labels and reminder search did not reflect that wait. | 2026-11-11 |
| Wording does not show which issues wait on someone outside | Searched the 433 open issue bodies for eleven phrases: `waits on` in 7 bodies, none carrying `Blocked`; `waiting on` in 4, two carrying it; `when … answers, replies or arrives` in 4, one carrying it; `vendor` in 3, one carrying it. The six open `Blocked` issues share no phrase | 2026-11-11 |
| Calendar access varies by client | The three clients’ integration inventories showed different access to the calendar service at the time of the check. | 2026-11-11 |
| A script reaches the calendar through the laptop's Google server with no model and no session of any tool | Ran a scratch script that reads the `google-drive` entry under `mcpServers` in `~/.claude.json` (a `node` command, one argument and one setting name), starts it, and sends `initialize` and one `tools/call` of `getCalendarEvents` on its standard input: it returned the Example Distributor reminder. Ran it again under `env -i` with only `HOME` and `PATH` set: the same result, so nothing a Claude Code session sets is needed | 2026-11-11 |
| That server creates a weekly repeating event and can read and delete one | Created the Example Distributor reminder through its `createCalendarEvent` tool with `RRULE:FREQ=WEEKLY;BYDAY=TU,FR` and read it back; the same scratch script's `tools/list` returned 104 tools, `createCalendarEvent`, `getCalendarEvents` and `deleteCalendarEvent` among them | 2026-11-11 |
| A shell started by agy or Codex runs as the same user with the same home folder, and Codex's sandbox lets a task start a program and reach the network | `head -1 ~/.codex/config.toml`: `sandbox_mode = "danger-full-access"`; this table's row on `~/.claude/state/`, proved 2026-10-06, shows agy's shell tool writing under the same `$HOME` | 2026-11-11 |
| The plan filer's items have no field for an outside wait, and `edit-issue` hands label flags to `gh issue edit` unread | Read `PlanIssueItem` in `src/design-issue/file_plan.ts`, lines 36 to 54: `labels`, `blocked_by` and no wait field. Read the header of `scripts/edit-issue.ts`, lines 5 to 8: every `gh issue edit` flag, `--add-label` and `--remove-label` among them, is passed through | 2026-11-11 |
| The criterion check reads only quoted headings and backtick spans on a line, and every double-quoted span must be a heading of the design | Read `checkCriterionOrClosesCell` in `src/design-issue/lint_plan.ts` on `dev` at `89e4e04`, lines 577 to 613: it collects backtick spans as commands and double-quoted spans as headings, refuses a quoted span the design does not have, and reads no other text; `src/design-issue/file_plan.ts` line 405 calls it on each body criterion | 2026-11-12 |
| Two of six criteria a filing agent wrote on 2026-11-11 drifted from their designs, both writing the three outcomes out | `gh api graphql` of the two issues' `userContentEdits`: the backlog-groom ranking issue read "the ranking has all three outcomes: … the check refuses to propose a move for it", where its design proposes a level; the plan-section issue read "the check has all three outcomes: … a plan file that cannot be read is refused, never passed", a case its design's list does not hold | 2026-11-12 |
| The outcome word list would refuse 51 of 600 criterion lines in 30 of the 253 open issues that name a design | A scratch Deno script read every open issue of the eight active repositories with `gh issue list --json`, kept the bodies naming a design path and not labeled `Josh`, removed double-quoted and backtick spans from each `- [ ]` line under `## Acceptance criteria`, and matched the list; most hits write the design's outcomes out, some point at a case list and add an explaining word | 2026-11-12 |
| One filing run's turns that only create an issue, set a level or add a link cost about 19% of its weighted tokens | A scratch Deno script read the 2026-11-11 filing agent's transcript under `~/.claude/projects/`: Sonnet, 44 turns, 4.20M cache reads, 126k cache writes, 34.5k output; 12 turns held only `create-issue`, `edit-issue --priority` or `block-issue` calls; weighting cache reads 0.1, cache writes 1.25 and output 5, dropping them and adding two turns at the median context gives 750k against 610k | 2026-11-12 |
| `design:file-plan` files one design's new issues and changes nothing on an existing issue | `grep -n -E "designDoc\|existing"` over `src/design-issue/file_plan.ts` on `dev` at `89e4e04`: one top-level `designDoc` (lines 551 to 570) and no Priority, body or link write on an issue it did not create | 2026-11-12 |
| The backlog-groom apply command already applies every kind of change a plan makes to existing issues, from one file, with a check that each issue is unchanged, read-backs and a receipt | Read "The apply command" in `~/WebJamApps/web-jam-tools/skills/backlog-groom/design.md`: its change table lists milestone, labels, native type, Priority, parent, blocked-by link added and removed, reminder added and removed, and body by the SHA-256 of the current body; it refuses a findings file outside `/tmp/backlog-groom`; its decision B-11 rejects "a loop of `deno task edit-issue` calls". `gh issue view` of its issue and of the file-plan existing-links issue: both open; `grep -n backlog-groom deno.json` on `dev` at `89e4e04` lists `collect`, `rank` and `filter-labels` and no `apply` | 2026-11-12 |
| Batching a filing run's level changes alone saves about 3% | The same transcript: the 9 `edit-issue --priority` calls ran in 3 turns at 110,937, 111,488 and 112,454 tokens of context; two fewer turns save 22,243 of 750,037 weighted tokens | 2026-11-12 |
| A `Fable` label beside `Opus`, and a `Fable` label alone without a reason, are read today by the label readers as follows | `git grep -l` for `Opus` over `src`, `hooks`, `scripts`, `skills` and `docs` on `dev` at `89e4e04`, then reading each match that applies a label set: `src/shared/model_label_rule.ts` refuses any pair but `Sol` with `Sonnet` and asks a reason of `Sonnet` and `Opus` only; `hooks/lib/check_model_label_on_issue_create.ts` holds its own copy, `ESCALATION_LABELS` = `Sonnet`, `Opus`, and the same one pair; `src/design-issue/lint_plan.ts`, `src/design-issue/file_plan.ts` and `scripts/create-issue.ts` read the shared module; `hooks/lib/opus_gate.ts` already counts `fable` in the Opus lane and detects an Opus session with `/opus/i` only; `scripts/create-draft-pr.sh` holds the roster entry `Claude Fable 5` and maps a `claude/` branch to `opus` or `fable`; `skills/pr-review/SKILL.md` and `skills/delegate/SKILL.md` write the order ending at Opus; `skills/file-issue/SKILL.md` line 19, `skills/fix-labels/SKILL.md` lines 70 to 71 and 293, `skills/fix-labels/labels.yaml` and `docs/ai-team-playbook.md` lines 11 and 18 call Fable retired, dormant or not yet available | 2026-11-12 |
| No earlier ruling covers refusing outcome wording in a criterion | `grep -c '"design:search-rulings"' deno.json` gives 0, so ran `grep -rn -i -E "three outcomes\|outcomes written\|restat"` over the design documents in `~/Dropbox/web-jam-llms/Token_Savings` and `AI_Misbehaves`, decision rows only: this document's decisions 9, 24, 29 and 56 and two plan rows; decision 29 rules out a check that demands outcome sentences, not one that refuses them | 2026-11-12 |
| Earlier rulings on levels, the `Blocked` label and reminders were read | `deno task design:search-rulings` is not in `deno.json`, so ran `grep -rn -i -E` for "priority level", "Urgent", "Blocked label", "calendar" and "reminder" over the decision rows of the design documents outside `claude-backup/` and `resume-records/`: this document's decision 73, the backlog-groom design's rows on the shares and the two judged facts, and the music media design's rows on its issues' levels, on the follow-up issue for Example Distributor's answer, and on the LLC deadline events on the Family calendar | 2026-11-11 |
| 31 of the 68 design documents have an approval on file. | Read every record under `~/.claude/state/design-gate1/` and matched its document path against the 68 design documents under the design-documents root: 31 documents have a record holding an approval, 37 have none. | 2026-11-13 |
| Codex changes files through its shell almost always and through `apply_patch` now and then, while Claude Code and agy write through file tools an after-save hook is registered on | Counted every tool name in the 339 session logs under `~/.codex/sessions`: 13,989 `exec`, 82 `exec_command`, 34 `apply_patch`, no `Write` or `Edit`; `scripts/install-hooks.sh` lines 243 to 246 on `dev` at `7708a92` register `regenerate-memory-index.sh` after `Write\|Edit` on Claude Code and, through `agy-hook-shim.sh`, on agy; `~/.codex/config.toml` lines 185 to 190 register the same hook under `Write\|Edit` | 2026-11-13 |
| No hook recognises a write to a design document yet | `grep -rln -i "design document"` over `hooks/` on `dev` at `7708a92` finds only `hooks/lib/check_issue_approval_token.ts` and `hooks/lib/check_model_label_on_issue_create.ts`; `scripts/install-hooks.sh` lines 243 to 246 register two PostToolUse hooks, `scan-output-for-secrets.sh` and `regenerate-memory-index.sh` | 2026-11-13 |
| Codex runs PostToolUse hooks after its shell commands | `~/.codex/config.toml` lines 178 to 183 register `scan-output-for-secrets.sh` under `[[hooks.PostToolUse]]` with matcher `Bash`, read there on 2026-11-13; 136 of the 339 session files under `~/.codex/sessions` hold `PostToolUse` hook lines | 2026-11-13 |
| The design-documents root holds 68 design documents | A walk of `~/Dropbox/web-jam-llms` for files named `*design*.md`, leaving out `resume-records` and `claude-backup`, counts 68, the six documents split from the hooks design among them | 2026-11-13 |
| The model-label rule accepts `Josh` beside a model label, in a plan cell and on an issue | `deno eval` importing `readPlanModelLabels` and `modelLabelViolation` from `src/shared/model_label_rule.ts` on `dev` at `3d1a5fd`: `Hydrogen / Josh` reads as `["Hydrogen","Josh"]` and passes, `Terra / Josh` passes, `Josh` alone passes; `Josh` is not in the model-label set, so only the one model label is counted | 2026-11-14 |
| The pull-request script refuses `Closes` on a `Josh`-labeled issue, and its refusal names only `--part-of` | `scripts/create-draft-pr.sh` lines 500 to 516 on `dev` at `3d1a5fd`: with the label present and none of `--part-of`, `--no-close` or `--local-step`, it exits 1 with "Pass --part-of to link your work as a contribution without auto-closing the issue." — a reader to change, so a dual-labeled issue is pointed at `--local-step` | 2026-11-14 |
| `design:file-plan` skips every item carrying `Josh` in its criterion checks | `src/design-issue/file_plan.ts` line 576 on `dev` at `3d1a5fd`: `if (labels.includes("Josh") \|\| tier === "Josh") continue;` — a reader to change, so an item carrying a model label beside `Josh` is checked | 2026-11-14 |
| `design:lint-plan` treats only a `Model tier` cell reading exactly `Josh` as a manual row needing a sibling agent row | `checkJoshPairingAndComposite` in `src/design-issue/lint_plan.ts` on `dev` at `3d1a5fd` skips any row whose stripped tier is not `Josh`, so `Hydrogen / Josh` is not held to the pair rule | 2026-11-14 |
| The after-merge command check this section names is not built yet | `grep -rn -i "post-merge\|once installed\|after merge"` over `src/shared`, `src/design-issue` and `scripts/create-issue.ts` on `dev` at `3d1a5fd` finds nothing; the issue that builds it, named in the 2.25.0 revision row, is open | 2026-11-14 |
| An issue body names a new skill by its `skills/<name>/SKILL.md` path | The accounting skill issue named in the 2.25.0 revision row, read with `gh issue view`: its "Files changed" reads "New: `skills/accounting/SKILL.md`"; `/file-issue` item 12 requires every body to name the files it changes | 2026-11-14 |
| A checker that parses an installer's arrays never names the hooks it expects, so a search for a removed hook's name does not find it | Read `hooks/lib/check_hook_install_drift.ts` on `dev`: `extractExpectedAgyHooksFromInstaller` reads every entry of `PRE_TOOL_USE_HOOKS`, `AGY_ONLY_PRE_TOOL_USE_HOOKS` and `POST_TOOL_USE_HOOKS` from `scripts/install-hooks.sh` and holds no hook name; run against the laptop's agy hooks file it reported `haiku-only-gmail-gate.sh` unregistered while the installer skips that hook on purpose | 2026-11-14 |
| Git's machine-wide `pre-push` hook runs on every push from every repository on the laptop, whichever tool starts it | `git config --global --get core.hooksPath` printed `/home/example/WebJamApps/web-jam-tools/git-hooks`, which holds `pre-push`; that hook's own design records it running for Josh, Claude Code, agy and Codex | 2026-11-14 |
| A raw push through git is not refused, so `deno task push` alone is not a point every push passes | Searched every hook on `dev` for a push command: only `hooks/fmt-push-guard.sh` and `hooks/semver-push-reminder.sh` match, and neither refuses a push for skipping `deno task push` | 2026-11-14 |
| Nothing outside `design:gate1` checks for copied design text | Searched `src/create-issue`, `scripts/create-issue.ts`, `src/shared` and the hooks on `dev` for the copied-text check: it exists only in `src/design-issue/lint_doc.ts`, which `design:gate1` and `design:lint-doc` run | 2026-11-14 |
| Gate 1 records are held only on the laptop | `~/.claude/state/design-gate1/` is a plain directory, not a link into Dropbox; `design:gate1-status` over the 45 design documents printed 35 approved, 9 not presented and 1 changed since approval | 2026-11-14 |
| Today one design document names the repository files that implement it | Read the "Where Things Live" section of each of the 45 design documents: only this document has one naming paths under `skills/`, `hooks/`, `scripts/` or `src/` | 2026-11-14 |
| The rule that everything Josh reads traces to his decisions lived only in `skills/file-issue/SKILL.md` | Read "Consumed rules" in `skills/file-issue/SKILL.md` on `dev` at `4870c27`: `artifacts-must-be-traceable-to-decisions`; searched this document for traceability, a body rewritten in the same turn and a decision left only in chat: none stated it | 2026-11-14 |
| The copied-text check's reader skips text the search for changed rulings must read | Read `extractDesignBodyWords` in `src/design-issue/check_copies.ts` on `dev` at `3dcb28b3`, lines 217 to 222: it leaves out anything in backticks or double quotes, verbatim quotes, the revision table, the decision record, the premises, both-surfaces and where-things-live sections, and every section whose heading begins `Appendix`. On 2026-11-19 the stale label sets were in backticks in "Case Lists", so the search needs a reader of its own | 2026-11-19 |
| How many design documents the search reads | `ls ~/Dropbox/web-jam-llms/*/*-design*.md`, leaving out `resume-records`: 50 files on 2026-11-19; one, `Examples/sample-design-2026-10-06.md`, is listed but cannot be read by the private-folder guard | 2026-11-19 |
| How many design documents carry the history that `design:drop-history` removes | `grep -l` on `^## ` headings naming verbatim words or false premises across `~/Dropbox/web-jam-llms/*/*-design*.md`, leaving out `resume-records`: 42 carry an appendix of Josh's words and 2 an appendix of premises that turned out false | 2026-11-19 |
| `>` quotes outside appendices are sometimes content and sometimes transcripts | An inventory of blockquotes outside appendices found both substantive passages and conversation excerpts. The surrounding heading and context determine which material to keep. | 2026-11-19 |
| A run reached Gate 1 with other designs contradicting its rulings | The tier-order run of 2026-11-19: a Sonnet inventory of every design document after Josh asked, read by the run. Six designs restated rulings the run had changed: the pr-review, design-issue/file-issue, Codex integration, delegation-gate, Gmail and web-jam-back route-permissions designs; none had been checked before Gate 1 was presented twice | 2026-11-19 |
| The installed Gate 2 checker cannot validate a combined plan in the designed format | Read `src/design-issue/plan_table.ts` and the CLI flag handling in `src/design-issue/lint_plan.ts` on `dev` at `3dcb28b3`. Ran `deno task design:lint-plan` on an 11-row scratch plan using the `Design` and `Size` columns and two `--design-doc` arguments. The parser requires the old eight-column header, the CLI keeps a single design path, and the command exited 1 with "No Gate 2 plan table found". No HTML was rendered for that input. | 2026-11-19 |
| The active and canonical design-issue skill text has no Sol filing handoff. | On 2026-11-19 read "Phase 3 — Filing" and "Delegation Rules for Filing" in `skills/design-issue/SKILL.md`: they name Opus → Sonnet and same-session agy. The current Codex subagent tool exposes Terra as `gpt-6.1-terra` and permits an explicit model with a fresh context. | 2026-11-19 |
| The existing-issue apply command is specified separately and is pending in the installed clone. | On 2026-11-19 at `3dcb28b3`, neither `deno.json` nor `src/backlog-groom/` exposes `backlog-groom:apply`. Read "The apply command" in the backlog-groom design and the open implementation issue linked in the revision row. The command takes a findings file and a verbatim approval reply file and reads its writes back with a receipt. | 2026-11-19 |
| agy's `swarm` tool pins a worker directly to `gemini-4-hydrogen-high`, whereas `invoke_subagent` exposes only `inherit`, `flash_lite`, `flash` and `pro`. | Called `swarm` `models` with `all: true` from a live Neon session on 2026-11-20: `gemini-4-hydrogen-high` ("Gemini 4 Hydrogen (High)") is listed as a selectable model, and `swarm` `add` spawned a worker pinned to `gemini-4-hydrogen-high` in conversation `<example-id>`. | 2026-11-20 |
| A delegated worker must pass the same identity and approval checks as the parent. | A controlled delegation trial exposed two gaps in the helper checks. Guarded writes must remain blocked until both checks pass. | 2026-11-20 |
| No earlier ruling in the design library forbids delegating Phase 3 from Neon to Hydrogen or from Astra to Terra. | Searched all `*-design*.md` files under `~/Dropbox/web-jam-llms/` outside `resume-records/` and `claude-backup/` on 2026-11-20 for `Phase 3`, `delegat.*filing`, `same model`, `helpers run`, `swarm` and `Astra`: only this document's decision 151 (Sol to Terra) and the tier-order rule forbidding `flash`/`flash_lite`/`pro` on `invoke_subagent` matched; neither conflicts with `swarm` pinned to `gemini-4-hydrogen-high` or Astra to Terra. | 2026-11-20 |
| agy can read `~/.claude/projects/-home-example/memory/` and run `deno task memory:consume` directly, and the out-of-tree write hook allowlists the memory folder | Verified live from agy on 2026-11-20: `ls -la ~/.claude/projects/-home-example/memory/` exited 0 listing `MEMORY.md` and all memory files; `deno task memory:consume --help` (`scripts/consume_memory_rules.ts`) exited 0 and defaults `--memory-dir` to `~/.claude/projects/-home-example/memory`; `hooks/lib/check_out_of_tree_write.ts` lines 55 to 60 allowlist `~/.claude/projects/*/memory/` | 2026-11-20 |
| `test/skills_validation.test.ts` currently pins the Claude-Code-only Phase 4 heading and wording | Grepped `Phase 4\|Claude Code only\|skipped on agy` across `src/`, `test/`, `scripts/`, `hooks/` and `skills/` on 2026-11-20: `test/skills_validation.test.ts` lines 825 to 835 assert the literal heading `### Phase 4 End-of-Run Memory Consume/Delete (Claude Code only; skipped on agy)` and its Claude-Code-only paragraph, so that test must update alongside `skills/design-issue/SKILL.md` | 2026-11-20 |
| `spawn() + child.unref()` in `src/design-issue/gate1.ts` is killed by agy's command teardown, whereas `setsid --fork` survives | Ran a controlled live probe from agy on 2026-11-20 launching three 1-second marker-writing child processes before `deno` exited: `Deno.Command(...).spawn(); child.unref()` was killed (marker missing), while `setsid --fork` (`/usr/bin/setsid`) and `systemd-run --user --quiet --collect` (`/usr/bin/systemd-run`) both survived (marker `ALIVE`); invoking `google-chrome file://...` directly against Josh's running Chrome printed `Opening in existing browser session.` and exited 0 | 2026-11-20 |
| Earlier rulings on Phase 4 and Chrome launch were checked across the design library | Ran `deno task design:search-rulings "Phase 4"` (not yet registered in `deno.json`), then grepped `Phase 4\|consume_memory\|defaultOpenBrowserImpl\|spawnDetached` across all `*-design*.md` files under `~/Dropbox/web-jam-llms/` outside `resume-records/` and `claude-backup/`: only Decision 9 of this document stated Phase 4 was Claude-Code-only, and no other design restricts `defaultOpenBrowserImpl` from using `setsid --fork` | 2026-11-20 |
| `src/design-issue/lint_plan.ts` checks Priority cell vocabulary only and never parses dependencies or verifies blocker Priority ordering | Read `src/design-issue/lint_plan.ts` lines 493, 590–611, and 1534–1780 on `dev`: `checkPriority` validates only membership in `["Urgent", "High", "Medium", "Low"]`; `lint_plan.ts` parses `## Steps after the merge` but has no `## Dependencies` parser or GitHub blocker-chain check | 2026-11-22 |
| `src/shared/priority_chain.ts` is not yet built on `dev`, and 8 open issues across the 8 active repositories currently sit below an open issue waiting on them | Checked `ls src/shared/priority_chain.ts` (absent) and scanned all 476 open issues across the 8 active repositories (110 with `blocked_by > 0`, 163 open-to-open edges) via `gh api`: 0 open blockers lack Priority, and exactly 8 open issues in `web-jam-tools` sit at `Medium` while an open `High` issue directly or transitively waits on them | 2026-11-22 |
| `src/shared/model_label_rule.ts`, `src/design-issue/lint_plan.ts`, `src/design-issue/file_plan.ts`, and `src/create-issue/lib.ts` currently enforce lane membership only, with no high-consequence `Sol` / `Opus` floor | Read `src/shared/model_label_rule.ts` lines 41–82 and `src/design-issue/lint_plan.ts` lines 557–588 on `dev`: `modelLabelViolation` checks single-lane membership and `Fable` escalation reason only, allowing `hooks/`, `scripts/push.ts`, `scripts/install-hooks.sh`, `src/accounting/`, and >350-line coding issues to be filed on `Hydrogen` / `Argon` or `Terra` / `Sonnet` | 2026-11-22 |
| `src/design-issue/gate1.ts` on `dev` still uses fire-and-forget `spawnDetached` without verifying Chrome opened the tab, and on Wayland `xdotool` cannot list Chrome windows while synchronous `google-chrome file://...` confirms handoff | Read `src/design-issue/gate1.ts` lines 174–207 on `dev` (fire-and-forget `child.unref()`), checked live laptop env (`DISPLAY=":0"`, `WAYLAND_DISPLAY="wayland-0"`), ran `xdotool search --class google-chrome` (empty output on Wayland), and ran `timeout 10 google-chrome file:///home/example/Dropbox/web-jam-llms/Token_Savings/design-issue-file-issue-design-2026-08-23.html` and `model-tier-order-design-2026-10-02.html` (both exited `0` printing `"Opening in existing browser session."`, and both HTML files open with `<html lang="en" data-theme="dark">`) | 2026-11-22 |
| `@piotr-agier/google-drive-mcp` joins events with `\n\n---\n\n`, ends every formatted event with `Event ID: <id>`, and omits `Recurrence:` from display text; blind splitting on `\n\n---\n\n` breaks on Zoom descriptions containing `---` | Inspection of the event formatter and a read-only sample showed that descriptions may contain the same delimiter as the event list. Confirm the event ID at each boundary. | 2026-11-25 |
| A legacy reminder can lack the current title punctuation and check-days line | A read-only calendar query for a title with a colon missed a legacy reminder. A broader query recovered it. The linked issue URL disambiguated the match. | 2026-11-25 |
| Zero stray calendar events were left by the three failed 2026-11-25 `issue-reminder create` attempts | Read-only checks using the affected issue URLs confirmed that the failed attempts had left no extra events. | 2026-11-25 |
| `skills/design-issue/SKILL.md` step 6 does not yet point to "History tables point at the body" or use the 5-column `Why` + `Added / Modified Requirements` table, `src/design-issue/lint_doc.ts` does not yet check revision rows for requirement links or code-review tokens, `scripts/render_design_doc.ts` emits `id="..."` only on `<h2>` headings (leaving `<h3>` headings unanchored), and the open history-tables implementation issue has no open blockers | Read `skills/design-issue/SKILL.md` lines 50 to 62, `src/design-issue/lint_doc.ts` lines 900 to 1067 and 1453 to 1465, and `scripts/render_design_doc.ts` lines 13 to 370 on `dev` (`4a55330c`), grepped rendered HTML for `<h3>Issue labels follow the working model</h3>` and `<h3>History tables point at the body</h3>` (both emitted without `id="..."`), and checked the open history-tables issue via `gh api` (currently `Hydrogen`, `Medium`, single prerequisite closed) | 2026-11-26 |
| Git's machine-wide `pre-push` hook already runs a Dropbox-reading check, `design:check-copies`, once for each pushed range, and refuses the push when it fails | Read `git-hooks/pre-push` on `dev` at `ebad70de`, lines 82 to 103: for each entry of `REF_RANGES` it runs `deno task --config "$WJT_ROOT/deno.json" design:check-copies --repo "$REPO_ROOT" --range "$range"` and exits 1 with "PUSH REFUSED: copied design-document wording detected (or copy check failed)" on any non-zero status | 2026-11-27 |
| Nothing needs a revision number in a skill: no tool in the repository reads a skill's header `version` or a revision on any of its lines, and agy needs only a `description` in a skill's header | On `dev` at `ebad70de`: `git grep -n -E '^\s+version:' origin/dev -- 'skills/*/SKILL.md'` gives six hits (`design-issue`, `draft-pr`, `file-issue` and `fix-pr` at `v1`, `pr-review` at `v2`, `work-issue` at `v3`); `git grep -n '(revision ' origin/dev -- 'skills/*/SKILL.md'` gives one, `skills/draft-pr/SKILL.md` line 262; `git grep -n -i version origin/dev -- src/skills-lint/ test/manifest.test.ts` gives none, and `src/skills-lint/lint_skills.ts` skips the header. The ten skills with no `version`, `accounting` among them, are listed as skills in a Claude Code session on 2026-11-28 and are linked into `~/.gemini/config/plugins/webjam-tasks/skills`; Antigravity's skills documentation (antigravity.google/docs/skills) lists `description` as the only required header field | 2026-11-28 |
| Open issue bodies say which skills they change in `## Files changed`, and 38 ordinary issues lack the section | `gh issue list --repo WebJamApps/web-jam-tools --state open --limit 500 --json number,title,body,labels` and each issue's type from GitHub's GraphQL `issueType`: 185 of 373 open issues have no `## Files changed` section; leaving out the Epics, the issues labelled `Josh` and the issues labelled `Needs Design` leaves 38. Among the issues that do carry it, 10 change `skills/design-issue/SKILL.md`, 7 `skills/file-issue/SKILL.md`, 7 `skills/work-issue/SKILL.md`, 5 `skills/backlog-groom/SKILL.md` and 5 `skills/memory-cleanup/SKILL.md` | 2026-11-28 |
| No tool requires an issue to list its files today | `skills/file-issue/SKILL.md` item 12 asks for the files an issue changes; `grep -rn -i "files changed" src/create-issue/ src/shared/ hooks/lib/` finds no check | 2026-11-28 |
| Of the 16 skills, only `skills/fix-pr/SKILL.md` opens with a line naming its master design, and 8 name no design at all | `grep -c "^Requirements:"` and `grep -o` of `<Theme>/<topic>-design.md` paths over each `skills/*/SKILL.md` on `dev` at `ebad70de`: one `Requirements:` line, in `fix-pr`; no design path in `accounting`, `book-gig`, `delegate`, `drive-cleanup`, `fix-labels`, `pr-review`, `sheet-music` or `venue-mining`; `file-issue` and `work-issue` name only `Token_Savings/model-tier-order-design-2026-10-02.md` | 2026-11-28 |
| A skill's master design can be found by topic for some skills and not others | `deno task design:match-design "<skill>"` for 14 skills: one document each for `pr-review`, `sheet-music`, `file-issue`, `backlog-groom` and `draft-pr`; no unique match for `accounting`, `book-gig`, `delegate`, `drive-cleanup`, `fix-labels`, `venue-mining`, `work-issue`, `memory-cleanup` and `handle-gmails` | 2026-11-28 |
| Only the fix-pr skill tells an agent to stop when the skill and its design disagree | `grep -n -i disagree skills/*/SKILL.md`: `skills/fix-pr/SKILL.md` line 13 says so; the hits in `skills/work-issue/SKILL.md` and `skills/design-issue/SKILL.md` are about an issue and its design, and about an option's costs | 2026-11-28 |
| A title does not show which skill an issue changes | The same read: of the 10 open issues whose `## Files changed` names `skills/design-issue/SKILL.md`, one title begins `skills/design-issue:`; the four `skills/fix-pr/SKILL.md` issues later folded into one had four unlike titles, which the title search cannot match | 2026-11-28 |
| One paged read of GitHub's REST issues list returns each issue's body and its type | `gh api "repos/WebJamApps/web-jam-tools/issues?state=open&per_page=3"` returned `body` and `type` `Task` on each issue; `gh api repos/WebJamApps/web-jam-tools/issues/678` returned `type` `Epic`; `fetchOpenIssueTitles` in `hooks/lib/detect_duplicate_issue.ts` pages the same endpoint and keeps only number and title | 2026-11-28 |
| Skills live only in `WebJamApps/web-jam-tools` | `ls -d /home/example/WebJamApps/*/skills /home/example/WebJamApps/*/.claude/skills` printed only `/home/example/WebJamApps/web-jam-tools/skills` | 2026-11-28 |
| An agent can close an issue with a reason and a comment | `gh issue close --help` (gh 2.92.0) lists `--reason {completed\|not planned\|duplicate}` and `--comment`; `hooks/lib/check_raw_gh_write.ts` gates four `gh` write verbs, none of them `gh issue close` | 2026-11-28 |
| The filing plan is JSON whose items carry each issue's body, and the Gate 2 plan's `## Dependencies` parsing is not built yet | `parsePlanFile` in `src/design-issue/file_plan.ts` reads the file through `parsePlanJson`, and `PlanIssueItem` holds `body` or `bodyFile`; `grep -rn "## Dependencies" src/design-issue/` finds no parser | 2026-11-28 |
| `design:lint-plan` can read the skills and the Dropbox design documents, and the document checker already refuses a revision table whose rows do not run oldest to newest | Read `deno.json` on `dev` at `ebad70de`, line 55: `design:lint-plan` runs `deno run -A src/design-issue/cli.ts lint-plan`. Read `src/design-issue/lint_doc.ts` lines 1440 to 1472: it fails a table whose next row's version or date is lower, with "rows must run oldest to newest" | 2026-11-27 |
| Codex's pushes run git's hooks with read access to Dropbox | Read `~/.codex/config.toml` line 1 on this laptop: `sandbox_mode = "danger-full-access"`, so the `pre-push` hook Codex's shell starts reads `~/Dropbox/web-jam-llms/` as it does from Claude Code and agy | 2026-11-27 |
| No filing tool compares the commands an issue names with what its repository provides, and none reads a `## How to test locally` section | Ran `grep -rln -i 'how to test locally'` over `src/`, `scripts/*.ts` and `hooks/lib/` of the web-jam-tools canonical clone on `dev` at `ebad70de`: no match. Read `validateIssueBodyCriteria` and `checkCriterionOrClosesCell` in `src/design-issue/lint_plan.ts`, which `design:file-plan` and `create-issue` share: they check quoted headings, a step after the merge and outcome wording, and treat any backtick span as a command without reading it | 2026-11-27 |
| Open issues name 583 commands that depend on their repository, and with the repository rule and the added-name rule in "Test commands an issue names" only three issues are flagged, each a real fault | A Deno script read every open issue in the eight active repositories with `gh issue list --state open --json number,title,body,labels`, and each repository's `package.json`, `package-lock.json` and `deno.json` on `dev` with `gh api 'repos/WebJamApps/<repo>/contents/<file>?ref=dev'`, on 2026-11-27. 334 issues hold a testing or criteria section, naming 493 `deno task`, 82 `npm` and 8 `npx` commands in backtick spans, and no runner such as `mocha` or `vitest` without `npx`; 100 of them also hold fenced code blocks there, whose 277 lines carry 199 commands of the checked forms. Looking each name up in the issue's own repository alone flags 37 commands in 23 issues: 13 issues use a task they create, 5 run a command in another repository, 3 pass `--config` before the task name, and 1 writes its backticks escaped. With the two rules and escaped backticks read as text, three issues remain, and reading the fenced lines adds no other: a web-jam-back issue naming `npm run lint`, where web-jam-back has `test:lint` and `lint:openapi` and no `lint`, and two web-jam-tools issues using a task they build without naming it under `## What this builds` | 2026-11-27 |
| web-jam-tools is the one active repository with a `deno.json`; the other seven each have a `package.json` and a `package-lock.json` on `dev`; GitHub answers `Not Found (HTTP 404)` for a file a repository does not have | The same script's reads: web-jam-tools gave 102 tasks and no `package.json`; JaMmusic, CollegeLutheran, AppersonAuto, web-jam-back, WebJamSocketCluster, TimShermanMusic and HenricksonForSalem each gave scripts and lock-file commands and no `deno.json`. Ran `gh api 'repos/WebJamApps/web-jam-back/contents/no-such-file.json?ref=dev'`: it printed `gh: Not Found (HTTP 404)` and exited 1 | 2026-11-27 |
| A lock file lists the commands each top-level package installs under its `bin` entry | Read web-jam-back's `package-lock.json` on `dev`: `lockfileVersion` 3; `packages["node_modules/vitest"].bin` is `{"vitest": "vitest.mjs"}`, `packages["node_modules/typescript"].bin` is `{"tsc": "bin/tsc"}`, and it holds no `node_modules/mocha` record | 2026-11-27 |
| `npm t` runs the `test` script, `npm run-script` is `npm run`, and `deno task` takes `--config`, `-c` and `--cwd` with a value before the task name | `npm help test` lists aliases `tst, t`; `npm help run-script` lists `run-script, rum, urn`; `deno task --help` on deno 2.9.8 lists `--cwd <VALUE>` and `-c, --config <VALUE>` | 2026-11-27 |
| `deno task edit-issue` already reads an issue's current body before it replaces it, and refuses when it cannot | Read `scripts/edit-issue.ts` on `dev` at `ebad70de`, lines 505 to 522: it runs `gh issue view <issue> --json body`, throws "could not read the current issue body" on a failure, and passes the current body to `checkDesignBody(bodyText, parsed.body)` | 2026-11-27 |
| The setup-argument bug found beside this one is already designed in the tier-order design | Read `~/WebJamApps/web-jam-tools/publications/model-tier-order.md`, revision 1.18.0, "Issue labels follow the working model": its "Setup command arguments" bullet has the setup script read its flags in any order, refuse an unknown flag, an empty value or a stray argument, show `--author` in its usage line, and the work-issue skill show the full Claude Code setup call, with a ten-row literal table | 2026-11-27 |
| No earlier ruling covers checking an issue's test commands against its repository | `deno task design:search-rulings "test runner"` printed `Task not found: design:search-rulings` on `dev` at `ebad70de`, so ran `grep -rn --include='*.md' -i -E '^\|.*(test runner\|how to test locally\|npm script\|package\.json\|vitest\|mocha).*\|'` over every theme folder of `~/Dropbox/web-jam-llms` except `claude-backup`, `resume-records`, `financial` and `songwriting`: the hits are premises that name a `package.json`, version-check cases in the draft-pr design and plan rows, none a ruling on this; the personal-numbers guard refused to read `songwriting` | 2026-11-27 |
| No design claims `src/shared/test_commands.ts`, `src/shared/` or `scripts/edit-issue.ts` | Ran `grep -n 'Implemented in'` over the Markdown files of every readable theme folder of `~/Dropbox/web-jam-llms`: only the draft-pr and CircleCI pull-request checks designs name files under `scripts/`, and neither names these | 2026-11-27 |
| The required skill opener trips the shared checker with different design paths | Ran the whole-file CLI against the live design library in an isolated repository for fix-pr and a second skill named example. Both exited 1 and reported the same 16 words in this design. The shared extractor processes both the indexed design and the checked file. | 2026-11-29 |
| The skill catch-up needs its validation test updated alongside it | Read the rule assertion and its deletion test in `test/skills_validation.test.ts`. Both require the reset warning. The fix-pr design’s section "The fix worktree and throwaway branch" specifies starting at the remote head and preserving local commits in an existing clean worktree. | 2026-11-29 |
| One slim top scrollbar can move the revision table while vertical scrolling stays available | Headless Chrome on a temporary copy of the rendered Gate 1 page at 1280 × 900 measured an 8-pixel top control and zero pixels occupied by a bottom scrollbar. Moving the top control moved the table 185 pixels horizontally and the table also scrolled 65 pixels vertically. | 2026-11-29 |
| The whole-section inventory finds open issues the heading-only count misses | Ran the query in “Files changed on every ordinary issue” against every open page. It identified the 25 malformed sections named in issue 2005 plus issue 2012 without a heading. | 2026-11-30 |
| Five issues omitted from the first sort have named skill files in their sections | Read the full sections on issues 856, 1014, 1554, 1589 and 1615. Comparing open non-Epics found 2006 alongside 1014 for sheet-music and alongside 856 for drive-cleanup, fix-labels and venue-mining. | 2026-11-30 |
| The tools support the signing and close outcomes | Read the body replacement through withFooter in scripts/edit-issue.ts. Checked gh issue close --help for both reasons and the comment flag, and read back issue 1644 as CLOSED / COMPLETED. | 2026-11-30 |
| Upgrading a 4-column revision table to 5 columns highlights every unchanged historical row yellow in the HTML preview, and 41 active design documents still use the 4-column table | Read `scripts/render_design_doc.ts:818-827` on `dev` on 2026-12-01: `pairModifiedBlock` diffs table rows via `diffSequence(oldBlock.bodyRows, newBlock.bodyRows, (row) => JSON.stringify(row))`, so appending `—` as a 5th cell makes every 4-cell baseline row mismatch; observed live on `secret-guards-design.html` (all 5 rows marked `rev-changed`) and `hooks-design-2026-09-15.html` (all 43 rows marked `rev-changed`). `grep -rl "\| Version \| Date \| Epic / Issue \| Summary \|" ~/Dropbox/web-jam-llms --include="*-design*.md"` excluding backup folders returned 41 active design documents. | 2026-12-01 |
| `holdsName` in `src/shared/test_commands.ts` on the implementing branch matches the colon-titled cases in the case lists while refusing hyphen- or colon-extended names | Read `holdsName()` at lines 219–229 of `origin/agy/2001-src-shared-test-commands-refuse-an-issue:src/shared/test_commands.ts` on 2026-12-02: `isNameChar` matches `[A-Za-z0-9_]` directly adjacent, and `joins` counts `:`, `_` or `-` adjacent only when `isNameChar` continues past it; all 55 Appendix D cases pass under that rule. | 2026-12-02 |
| `hooks/lib/check_issue_approval_token.ts` blocks `create-issue --dry-run` on Claude Code without a token, while `src/create-issue/lib.ts` already returns before checking the token on `--dry-run` | Read `hooks/lib/check_issue_approval_token.ts:620-630` and `src/create-issue/lib.ts:904-913` on `dev` on 2026-12-02: the hook exempts only `--help`, `-h`, and calls with no `--title`, whereas `lib.ts` returns the dry-run string at line 905 before the Gate 2 approval check at line 910. | 2026-12-02 |
| Deleting `<hash>.approved.md` on Gate 1 approval and silently discarding `syncApprovedCopyOnMatch`'s skipped outcome caused missing yellow highlights on live design documents, while keeping one rolling copy per document uses about 4.2 MB total | Read `src/design-issue/gate1_record.ts:940-945` (`approveGate1Record` deletes `.approved.md`), `src/design-issue/cli.ts:512-516` (`runMatchDesignCli` ignores `syncApprovedCopyOnMatch`'s return value), and `src/design-issue/gate1.ts:358-370` (`NotFound` silently sets `approvedMarkdown = undefined`) on `dev` at `9ba20ea1` on 2026-12-03. Scanning `~/.claude/state/design-gate1/*.json` against live design files found 48 active records (46 matching `approvedFingerprint`, 2 already drifted with no `.approved.md`: `Token_Savings/pr-review-self-posting-design-2026-08-22.md` and `Operations/web-jam-tools-repo-split-design.md`, matching what happened to `AI_Misbehaves/dropbox-guards-design.md` earlier that day). `du -ch ~/Dropbox/web-jam-llms/*/*-design*.md` measured `4.2M` total across all design documents. | 2026-12-03 |
| Chrome launch verification and `setsid --fork` detachment for `design:gate1` and `design:lint-plan` are already designed and tracked by an open `Urgent` issue | Read `"The Rendered Page"` (`"Opening the page in Chrome"`), Decisions `154` and `157`, `"Case Lists"` (`"Chrome launch detached session"`, 11 literal cases), and `gh issue view 1887 -R WebJamApps/web-jam-tools` on 2026-12-03: issue 1887 is `OPEN`, `Urgent`, `Hydrogen`, child of Epic 1450, milestone `token-savings`, with zero open PRs (`gh pr list --search 1887`). | 2026-12-03 |
| The shared coverage script can reveal a rule owned by another design | Called findChangedTermHits on the hooks document for scripts/coverage-check.sh. It returned lines 980 and 1013. The CircleCI location list names that path on line 211. | 2026-12-05 |
| A revision date can cover independent runs | Called hasRevisionRowDated for December 5 on the CircleCI, hooks and design-issue documents. All matched. The first two revision rows name the coverage issue and the third names the redesign epic. | 2026-12-05 |
| A design supplied to the row checker needs a plan row | Read lint_plan.ts. The row checker emits unused-design-doc for each supplied path absent from all row cells. The approval loop checks the supplied paths. | 2026-12-05 |
| Passing the test alone cannot prove the sentinel check | Read the CircleCI measurement at commit 37a06d49. All 245 files passed with unchanged sentinels. In the mutation experiment the test passed while its sentinel changed. | 2026-12-05 |
| All three tools' live skill links and hook registrations match the canonical clone | Ran `deno task tools:check` from `/home/example/WebJamApps/web-jam-tools` on 2026-12-07: `tools:check: OK (6/6 passed)` across Claude Code, agy, and Codex. | 2026-12-07 |
| Stale dated runbook examples remain in live skill files, `findDateInRunbookFilename` is currently used only by `design:lint-runbook`, and the shared dated-runbook-name check has zero false positives on dated design documents, issue plans, or checkpoints while catching every dated runbook across designs and open issues | Grepped `skills/design-issue/SKILL.md`, `skills/work-issue/SKILL.md`, and `src/` / `scripts/` for `manual-steps` and `findDateInRunbookFilename`, and ran the matcher across all 94 `*-design*.md` files under `~/Dropbox/web-jam-llms/` and all 377 open `web-jam-tools` issues on 2026-12-07: `skills/design-issue/SKILL.md` carries 6 dated `-manual-steps-<YYYY-MM-DD>.md` lines and `skills/work-issue/SKILL.md` carries 1; `findDateInRunbookFilename` (`src/design-issue/lint_runbook.ts:132`) is imported nowhere else; the matcher passed this design document with 0 hits, produced 0 false positives on dated design docs, issue plans, or checkpoints, and flagged 12 active design docs (plus 9 resume checkpoints) and 89 open `web-jam-tools` issues (both `Josh` and agent issues), every one a genuine dated runbook path. | 2026-12-07 |
| `checkJoshBodyRunbookHtmlPages` is currently called unconditionally in `src/create-issue/lib.ts` and `src/design-issue/file_plan.ts` without consulting `blocked_by` blockers, while `src/shared/dated_runbook_names.ts` already parses `design:lint-runbook` path arguments and all 6 existing `runbook_html_page` tests pass | Read `src/shared/runbook_html_page.ts`, `src/create-issue/lib.ts:836-890` (`checkJoshBodyRunbookHtmlPages` runs at line 841 before `parsedBlockers` at line 887), `src/design-issue/file_plan.ts:609-625` (runs without inspecting `blocked_by`/`blockedBy`), and `src/shared/dated_runbook_names.ts:39-59` (`commandArguments`), reproduced the live refusal on Row 2 (`--blocked-by 2093`) on 2026-12-09, and ran `deno test -A test/runbook_html_page.test.ts` (`6 passed \| 0 failed`). | 2026-12-09 |
| The document checker examines each narration pattern against the whole line, including web addresses and code. | At `47f3d24f`, read `src/design-issue/lint_doc.ts` lines 1815–1829 and 1952–1976. Called `lintDesignDoc` via `deno eval` with each of the four reported inputs on line 4 of a separate document. Each returned one `no-revision-narration` violation at line 4. Plain descriptive prose returned none. | 2026-12-12 |
| A mention and a bare use can share a line. | Read `computeExemptRanges` and `firstNonExemptMatch` at `47f3d24f`. The latter continues past an exempt match only for global expressions. The narration expressions use the case-insensitive flag alone. The existing tests in `test/design_issue_lint_doc_quoting_exemption.test.ts` distinguish explicit blockquotes from unmarked continuations. | 2026-12-12 |
| The earlier mention rule and the prose rule apply together. | `deno task design:search-rulings "no-revision-narration"` returned “Task not found”. Direct searches of the design records for narration, inline examples and backticks found the paired-delimiter ruling and the restriction on narrative prose here. The other matches concern shell syntax and separate checks. | 2026-12-12 |
| The issue field has a distinct registered name. | `gh api orgs/WebJamApps/issue-fields` returned `Workflow Status` with the three values in “How a pull request names its issue”. At `47f3d24f`, `scripts/create-draft-pr.sh` uses that field and verifies the review value. | 2026-12-12 |
| The worker design resolves as a separate master. | `deno task design:match-design work-issue --run <run-id>` resolved the work-issue document. `deno task design:search-rulings "one document owns each rule"` was unavailable. The decision record directly identifies “One document owns each rule” as the governing section. | 2026-12-12 |
| Gate 1 and token authorization have distinct owners. | Read `src/design-issue/gate1_reply.ts`, `scripts/write_issue_approval_token.ts`, the GitHub write guards design and the Hooks design. The agy reply check calls the strict resolver before checking the reply. The token writer checks the filing invocation separately. The installer registers its approval guard for both issue and sub-issue writes, and the shim translates both tool names. | 2026-12-15 |
| Personnel and model labels can be kept separate. | Read `skills/fix-labels/labels.yaml` and the repository selection and model generation logic in `src/fix-labels/diff.ts`. The all group resolves to five frontend and three other repositories, matching the active list in `src/shared/repos.ts`. Josh is defined for all eight and only entries marked as model tiers enter the model list. | 2026-12-18 |
| The four names require 32 additions. | Queried the label list on each active repository. All eight have Josh and Blocked. Added the four names to an in-memory copy of the schema and ran `classifyRepoDrift` against the actual lists. It proposed four creations per repository. A simulated second pass yielded zero changes for those names. The model list was identical before and after. | 2026-12-18 |
| The generated model list excludes people. | `src/fix-labels/generate-model-labels.ts` writes only `computeModelLabels` output. The current generator has no personnel output. | 2026-12-18 |
| The shared model check needs the personnel list. | `src/shared/model_label_rule.ts` exempts Josh from the missing-model error and recognizes only Josh among people in a plan cell. | 2026-12-18 |
| The creation guard checks both models and manual steps. | `hooks/lib/check_model_label_on_issue_create.ts` recognizes Josh for the no-model exception and the required label beside a post-merge step. | 2026-12-18 |
| Planning treats one name specially. | `src/design-issue/lint_plan.ts` uses Josh for the tier vocabulary, personal title prefix, pairing, composite work, post-merge steps and manual exemptions. | 2026-12-18 |
| Filing distinguishes standalone and mixed issues. | `src/design-issue/file_plan.ts` selects runbook checks by the Josh label and skips the agent checks for a Josh row without a model. | 2026-12-18 |
| Creation needs the same distinction. | `src/create-issue/lib.ts` checks runbooks when Josh is present and identifies Josh without a model separately. | 2026-12-18 |
| Edits use the same manual flags. | `scripts/edit-issue.ts` passes the resolved Josh and model flags to the test command check for body changes. | 2026-12-18 |
| The testing exemption depends on both flags. | `src/shared/test_commands.ts` skips human work only when the Josh flag is set and the model flag is clear. | 2026-12-18 |
| Runbook diagnostics assume one owner. | `src/shared/runbook_html_page.ts` names Josh in the missing-page error even when the caller supplies the issue title. | 2026-12-18 |
| The draft script tests both ends of a verification pair. | `scripts/create-draft-pr.sh` checks the target for Josh before allowing closure and checks for Josh without a model on open verification issues the target blocks. | 2026-12-18 |
| The design instructions specify manual pairs. | `skills/design-issue/SKILL.md` identifies manual plan rows, ownership and separate verification work by Josh. | 2026-12-18 |
| The filing instructions use a single person. | `skills/file-issue/SKILL.md` names Josh for runbook ownership, testing and the missing-model exemption. | 2026-12-18 |
| The draft instructions name one person. | `skills/draft-pr/SKILL.md` prohibits automatic closure on issues labeled Josh. | 2026-12-18 |
| Manual work is checked directly. | `skills/work-issue/SKILL.md` prioritizes direct evidence for Josh’s manual work because it lacks a pull request. | 2026-12-18 |
| The backlog instructions need the same exemption. | `skills/backlog-groom/SKILL.md` names a Josh manual step as the exception for missing model labels. | 2026-12-18 |
| The backlog filter already separates model-only changes. | `src/backlog-groom/filter_label_rules.ts` requires every label change to belong to the model list before grouping model-only proposals. | 2026-12-18 |
| The label maintenance instructions cover every active repository. | `skills/fix-labels/SKILL.md` lists Josh and Blocked across all eight. The shared schema determines which labels appear in each repository. | 2026-12-18 |
| GitHub exposes the facts needed for the check through the existing authenticated readers. | On December 19, paginated open issue reads across eight repositories returned native priorities for all 767 issues. All 645 parent references resolved. GraphQL blockedBy totals and open states matched REST dependency counts across 477 open links, 77 across repositories. Four issues carried the external label. Two Urgent issues had an open prerequisite. | 2026-12-19 |
| Plan validation and writes need a shared projection. | Ran parsePlanTable and validatePlanTable with two Urgent Epics, a High child under Medium and an Urgent dependent. All passed while an invalid level failed. Read the creation, plan filing, edit and dependency mutation paths in web-jam-tools at 64cf3c23. Priority can be written before attaching a parent or prerequisite, and edits use separate mutations. | 2026-12-19 |
| Priority and discovery previously accepted a parented Epic. | At `eb5d308f`, read the cross-repository acceptance case in `test/priority_chain.test.ts` and the recursive scope case in `test/director_discovery.test.ts`. Checked the separate local capacity setting in `src/shared/priority_settings.ts` at `aa56fa2f`. The count cannot validate parentage. | 2026-12-31 |
| The architect pointer needs a section target. | Compared the two former architect references with the tier design’s headings. Both linked only to the document. Checked Architects for design-issue and the direct invocation rule in `skills/design-issue/SKILL.md`. | 2026-12-21 |
| Neither issue-link command matches a Codex rule on this laptop. | Checked `deno task block-issue` and `deno task unblock-issue` as data with `codex execpolicy check` against both installed rules files. Both returned an empty list. The worktree prefix starts with Git and cannot match either command. | 2026-12-24 |
| Astra can review a file in a one-off background run that changes nothing and leaves its findings in a file. | Ran `codex exec` on Astra with `-s read-only` and `-o` on a small design with one planted contradiction: it exited 0 in 17 seconds, the findings file named the contradiction, its attempt to create a file was rejected, and the design's fingerprint was unchanged. | 2026-12-24 |
| The Claude Code reader works with read-only tools. The Codex route needs the Deno command. | In the Claude Code trial, Opus 5.6 with `Read,Grep,Glob` found the planted contradiction in 14 seconds and left the file unchanged. The direct Claude command was refused on Codex. At `db054158`, `src/director/claude.ts` starts Claude Code from Deno. Verify the restricted round trip from Codex as part of the implementation test. | 2026-12-24 |
| A one-off Claude Code run can read a design and the repository's code in one go. | Ran `claude -p` from the design folder with `--add-dir` naming the repository and full paths in the request: it returned the first line of a design, of `deno.json` and of `src/design-issue/gate1.ts`, with no permission refused. | 2026-12-24 |
| Nothing records that a run has ended or which session holds it. | Read `src/design-issue/design_run.ts` on `dev` at `db054158`: it offers `start`, `record` and `check`, and its record holds neither a session nor an end. | 2026-12-24 |
| No earlier ruling covers a second model's review at Gate 1 or work arriving during a run. | Searched the decision rows of the designs in the token-savings, agent-misbehavior and operations folders for `peer review`, `second model`, `other model` and `queue`: the only rulings on this ground are the delegation gate design's two on the per-session work queue, which this revision brings into line. | 2026-12-24 |
| The destination repository publishes its contents. | `gh repo view WebJamApps/web-jam-tools --json visibility,defaultBranchRef` reported PUBLIC and dev. The installed skill linter in `src/skills-lint/lint_skills.ts` looks for SKILL.md under each skill directory. | 2026-12-24 |
| A skill design beside the skill needs a new path rule. | At `db054158`, `src/shared/design_body.ts` requires a name ending in -design with an optional date. Its body reader misses design.md. `src/create-issue/lib.ts` uses the shared body check and `src/design-issue/gate1.ts` uses that name test for lookup. | 2026-12-24 |
| The run and lookup have separate entry points. | At `db054158`, `src/design-issue/cli.ts` starts a run after a successful lookup or resumes one by ID. `design_run.ts` inventories the design root. `gate1_record.ts` associates approvals with paths. The public path needs an explicit association and a single inventory entry. | 2026-12-24 |
| The other readers need the same set of design paths. | Searched `src/design-issue/` at `db054158`. `check_copies.ts` lists designs under the root, `sweep_other_designs.ts` searches it, `lint_doc.ts` uses the root for comparisons and `rename_doc.ts` resolves documents for renaming. The shared location rule must reach all four before a move. | 2026-12-24 |
| Filing treats a position as an issue. | At `db054158`, `src/design-issue/plan_table.ts` reads table rows, `lint_plan.ts` takes design paths for approval, and `file_plan.ts` resolves child positions and compares the body's design with the supplied path. A draft belongs outside the issue table. | 2026-12-24 |
| The existing draft workflow accepts an unnumbered branch. | At `db054158`, `scripts/create-draft-pr.sh` derives an issue from a numbered branch or an explicit argument. It accepts a branch without an issue and has an update mode for an existing PR. Independent review still uses the guarded review command. | 2026-12-24 |
| `agy` can run Neon once with `--no-server` and `--model gemini-4-neon-high`, and passes that process’s environment to its tool hooks. Its own read-only options are not enough for a peer review. | Ran disposable live probes of the print mode, the offered read-only options and a recorded environment value. The result is the hook fence in [A second model's review at Gate 1](#a-second-models-review-at-gate-1). The combined probe of the installed hooks remains a gate before Neon can be a reviewer. | 2026-12-31 |
| The installed Gate 1 tools predate the three reviewer choices. | Read the approval, choice-check and reviewer-launch code and compared it with [A second model's review at Gate 1](#a-second-models-review-at-gate-1). That section sets what each of them must do. | 2026-12-31 |


---

## Where Things Live

- The published skill and its master design live at `~/WebJamApps/web-jam-tools/skills/<name>/SKILL.md` and `~/WebJamApps/web-jam-tools/skills/<name>/design.md`. The draft uses the same relative paths in the isolated worktree. Its publication record lives in the run inventory.
- A proposed revision to a published skill uses `~/.claude/state/design-gate1/runs/<run-id>/skills/<name>/design.md` and the adjacent `design.html` preview. The superseded Dropbox documents go to the operating system's trash through `gio trash`.
- The shared path and issue checks live in `src/shared/design_body.ts` and `src/create-issue/lib.ts`. The skills check lives in `src/skills-lint/lint_skills.ts`.
- The run inventory, revision associations and pending presentation live in `~/.claude/state/design-gate1/runs/<run-id>/run.json`. Each build-check measurement lives in `~/.claude/state/design-gate1/runs/<run-id>/measurements/<check-id>.json`.
- Work put off during a run lives in `~/.claude/state/design-gate1/runs/<run-id>/queue.md`, and each second model's findings in `~/.claude/state/design-gate1/runs/<run-id>/reviews/<document>-<number>.md`. The fail-closed read-only Neon peer-review fence lives in `hooks/agy-hook-shim.sh`, `hooks/lib/agy_hook_shim.ts`, `hooks/agy-skill-run-hook.sh` and `hooks/lib/run_hook.sh` (`--group safety`, activated by `WJT_PEER_REVIEW_READONLY=1` under `agy --no-server`, with existing read guards `block-personal-numbers-read.sh` and `block-private-folder-read.sh` intact and `scripts/handle-agy-tasks.sh` isolated from the flag, plus `docs/agy-hooks.md` and `src/director/claude.ts` for provider model verification). Choice-vs-approval verification lives in `src/design-issue/gate1_reply.ts`, and the end-of-turn presentation check lives in `hooks/lib/detect_missing_gate1_choices.ts` and `test/gate1_review_choices_hook.test.ts`.
- The skills: `skills/design-issue/SKILL.md` and `skills/file-issue/SKILL.md` in `WebJamApps/web-jam-tools`, installed to all three surfaces from the canonical clone at `/home/example/WebJamApps/web-jam-tools`.
- Work-issue design lists the worker’s skill and setup files in “Where things live”.
- The design-run helpers: `src/design-issue/`, `src/create-issue/`, and `hooks/lib/detect_duplicate_issue.ts`, with `deno task` entries in `deno.json`.
- `src/design-issue/lint_doc.ts` reads the source lines in memory. `test/design_issue_lint_doc.test.ts` and `test/design_issue_lint_doc_quoting_exemption.test.ts` exercise the prose and source examples. No extra file or setting is required.
- Phase 4 memory directory and consume script: `~/.claude/projects/-home-example/memory/` and `scripts/consume_memory_rules.ts` (`deno task memory:consume`).
- The copy check run at push: `deno task design:check-copies`, called from the machine-wide hook `git-hooks/pre-push` in `WebJamApps/web-jam-tools`.
- The Gate 1 check run at push: `deno task design:check-gate1`, called from the same hook.
- Implemented in `WebJamApps/web-jam-tools`: `skills/design-issue/`, `skills/file-issue/`, `src/design-issue/`, `src/create-issue/`, `src/shared/test_commands.ts`, `src/shared/dated_runbook_names.ts`, `src/shared/runbook_html_page.ts`, and `test/runbook_html_page.test.ts`.
- The pull-request script that writes the issue line: `scripts/create-draft-pr.sh` in `WebJamApps/web-jam-tools`.
- The merge workflow that sets `Workflow Status`: `.github/workflows/issue-status-on-merge.yml` in each active repository.
- The `Workflow Status` and `Priority` issue fields: the WebJamApps organization's issue fields, listed by `gh api orgs/WebJamApps/issue-fields`.
- The personnel names and repository selection live in `skills/fix-labels/labels.yaml`. The label comparison and model list generation use `src/fix-labels/diff.ts`. The generated personnel list is `skills/fix-labels/personnel-labels.json`. The active inventory is `src/shared/repos.ts`.
- The model-label rule's shared check and plan-cell reader: `src/shared/model_label_rule.ts`, reading the model-tier list from `skills/fix-labels/model-labels.json`; the rule itself is set by the tier-order design at `~/WebJamApps/web-jam-tools/publications/model-tier-order.md`.
- The rendered Gate 2 plan: an HTML file beside the plan file, `~/Dropbox/web-jam-llms/<Theme>/<plan>.html`.
- Codex's links to the skills: `~/.codex/skills`, and Codex session transcripts read for Gate 1 and removal verification: `~/.codex/sessions`.
- Claude Code session transcripts read for Gate 1 and removal verification: `~/.claude/projects/`.
- Unknown agy tool names recorded for `deno task tools:check`: `~/.claude/state/agy-unknown-tools.json`.
- Each tool's live setup, read by `deno task tools:check`: Claude Code's skill links
  `~/.claude/skills/`, hook links `~/.claude/hooks/` and settings `~/.claude/settings.json`;
  agy's skill links `~/.agents/skills/` (with legacy repo links in `~/.gemini/config/plugins/webjam-tasks/skills/` flagged as drift), hooks
  `~/.gemini/config/hooks.json` and GitHub MCP configuration `~/.gemini/config/mcp_config.json`;
  Codex's skill links `~/.codex/skills`, configuration `~/.codex/config.toml`, hooks
  `~/.codex/hooks.json` and rules `~/.codex/rules/web-jam-tools.rules`.
- The skill-body checker: `src/skills-lint/`.
- The test-command check: `src/shared/test_commands.ts`, called by `deno task create-issue`, `deno task design:file-plan`, `deno task design:lint-plan` and `deno task edit-issue`. It reads `package.json`, `package-lock.json` and `deno.json` from each repository's `dev` branch on GitHub, takes the active repositories from `src/shared/repos.ts`, and reads a `--config` value inside `~/WebJamApps/<Repo>/` or `/home/example/WebJamApps/<Repo>/` as naming that repository's canonical clone.
- The dated-runbook-name check: `src/shared/dated_runbook_names.ts` (importing `findDateInRunbookFilename` from `src/design-issue/lint_runbook.ts`), called by `deno task design:lint-doc`, `deno task design:lint-plan`, `deno task design:file-plan`, `deno task create-issue`, and `deno task edit-issue`.
- The skill-overlap check: `src/design-issue/skill_overlaps.ts`, called by `deno task design:lint-plan` and `deno task design:file-plan`. It reads the open issues of `WebJamApps/web-jam-tools` through `gh api`, the `Requirements:` line of each `skills/<name>/SKILL.md` in `~/WebJamApps/web-jam-tools`, and the `## Skill files`, `## Skill overlaps` and `## Skills on the plan's designs` sections of the Gate 2 plan file.
- The files-list check: `src/shared/files_changed.ts`, called by `deno task create-issue`, `deno task design:file-plan` and `deno task edit-issue`.
- The shared Priority check lives in `src/shared/priority_chain.ts`. It uses the existing readers and run files. No independent queue or state file is needed.
- The changes file a filing run applies to existing issues, and its receipt: under `/tmp/backlog-groom/`, in the run's own folder, where the backlog-groom design's apply command reads it.
- The reminder command: `src/issue-reminder/`, with its `deno task` entry in `deno.json`. The launch settings of the Google server it starts: the `google-drive` entry under `mcpServers` in `~/.claude.json`. The reminders themselves: Josh's primary Google Calendar.
- What `deno task design:account-routes` reads besides each tool's own status command: `~/.gemini/config/mcp_config.json`, `~/.codex/config.toml` and `~/.ssh/config`.
- The designs whose ways-in section `design:lint-doc` requires: `~/Dropbox/web-jam-llms/Access_Controls/`.
- This design document: `~/Dropbox/web-jam-llms/Token_Savings/design-issue-file-issue-design-2026-08-23.md`.
- Design documents generally: `~/Dropbox/web-jam-llms/<Theme>/<topic>-design.md`, with no date in the name.
- Mockup images: `~/Dropbox/web-jam-llms/<Theme>/<topic>-<screen>-<phone|tablet|desktop>.png`, beside the design that shows them.
- Runbooks: `~/Dropbox/web-jam-llms/<Theme>/<topic>-runbook.md`, and the page Josh opens beside each, `~/Dropbox/web-jam-llms/<Theme>/<topic>-runbook.html`.
- Copies of consumed memory rules: `~/Dropbox/web-jam-llms/<Theme>/<topic>-captured-rules.md`, beside the design document they belong to.
- Gate 1 records: `~/.claude/state/design-gate1/<hash of the design document's absolute path>.json`,
  one per design document, beside the Gate 2 approval tokens under
  `~/.claude/state/issue-approval-tokens/`.
- The record of a design document's worked content and of the removals Josh approved: `~/.claude/state/design-gate1/<hash of the design document's absolute path>.seen.json`, beside the Gate 1 record.
- The rolling approved baseline copy the highlights compare against: `~/.claude/state/design-gate1/<hash of the design document's absolute path>.approved.md`, written/replaced on each Gate 1 approval, backfilled by `design:match-design` for matching documents that lack one yet, moved by `design:rename-doc`, and pruned by `deno task tools:check` when its design document no longer exists.
- Recognising Josh’s approval to file an issue owns token handling. The hooks inventory identifies the agy reader and its files. The heredoc-aware command scan is designed in
  `~/Dropbox/web-jam-llms/AI_Misbehaves/command-reader-design.md`. The work-issue authorization grant: designed in
  `~/Dropbox/web-jam-llms/AI_Misbehaves/hooks-design-2026-09-15.md`.

`scripts/install-skills.ts` refuses to install from a checkout outside the canonical clone, so an
agy dispatch running inside a worktree cannot repoint either surface's skills into a directory that
disappears.

---

## What Stays Out of Scope

- For filing authorization and subagent recognition see [The Approval Gate](#the-approval-gate) and its links to the GitHub write guards.
- The distinction between document text and commands belongs to Comment and interpreter-heredoc parsing.
- For the agy conversation check see Checking a command. The work-issue grant is separate.
- The rule that decision logic lives in Deno modules rather than shell scripts — a repository-wide
  migration owned by the hooks design document, not specific to either skill here.
- A repository-wide sweep for bare issue/PR citations across every skill body — a separate,
  already-tracked piece of work spanning far more files than these two skills.
- Which agent surface a hook or skill body's content applies to when the underlying feature is
  itself surface-scoped (for example, a booking or outreach skill that only ever runs on one
  surface) — owned by the gig-outreach design.
- Resolving a milestone name to its Dropbox theme folder. The mapping is not uniform, and a
  separate, already-tracked issue owns fixing it.
- Auditing a theme folder for superseded drafts, owned by a separate, already-closed issue.
- The always-on sweep that catches stale issue bodies whenever a requirements document changes,
  owned by a separate, already-tracked issue. `design:stale-bodies` covers only the issues a design
  run itself resolves and does not make that sweep unnecessary.
- The Bash write-path holes in guards other than the ones these two skills' filing paths use,
  owned by separate, already-tracked issues.
- Migrating hook entry points from bash to Deno generally, owned by the hooks design document.
- Changes to the issue-create guard's own code — moving it onto the shared model-label module and
  how it reads label flags: guard work, owned by the hooks design.
- Correcting the open issues that name more than one design, and adding the references between
  designs they need: a later design run on those designs.
- Reading a parent Epic's body when a child issue names no design: the question at step zero covers
  it, and nothing asked for a second place to look.
- Building anything either skill designs, maintaining dependency or label state after filing,
  tracking live priority after filing, or archiving and deleting design documents outside the skill move at Gate 2 — see each
  skill's own refusals above.

---

## Revision History

| Version | Date | Epic / Issue | Why | Added / Modified Requirements |
|---|---|---|---|---|
| 1.0.0 | 2026-08-23 | [/design-issue: helper scripts, self-contained body, both-surface parity, and sizing for Sonnet](https://github.com/WebJamApps/web-jam-tools/issues/737) (closed) | Initial design of helper scripts, self-contained skill rules, both-surface parity, and sizing for Sonnet. | — |
| 1.1.0 | 2026-09-02 | [scripts/render_design_doc: render inline SVG, stop tables crushing columns, add a collapsible nav, and show document version and revision date](https://github.com/WebJamApps/web-jam-tools/issues/892) (closed) | Revisions tracking rule, narrowed narration linter, SVG diagram rendering, responsive tables, and collapsible navigation. | — |
| 1.2.0 | 2026-09-16 | [skills/design-issue: close five defects that let Gate 1 open on unproven, stale or malformed design documents, and bring the skill's own design document into line](https://github.com/WebJamApps/web-jam-tools/issues/1025) | The measure-first run shape, the `Proved` date contract on the premises table, `design:verify-citations`, a `Proved` column dating every load-bearing premise (every row re-verified on 2026-09-16, the three Antigravity rows from a fresh probe run that day), two premises deleted whose proof was issue/PR review history rather than current code, and — per Josh's ruling that a design document carries no issue/PR history — every citation stripped down to the `## Revision History` table and the verbatim appendix, with `design:lint-doc` enforcing it and `design:verify-citations` no longer requiring closed-citation acknowledgement. | — |
| 1.3.0 | 2026-09-16 | [skills/design-issue: a measure-first run performs the measurement before proposing any issues or plan](https://github.com/WebJamApps/web-jam-tools/issues/1034) | Corrects the measure-first run shape 1.2.0 introduced: the run now performs the measurement itself, inside the run, before proposing anything, instead of filing it as an issue and presenting it in the Gate 2 plan table before it has run. Gate 1 now fires against the design document once the measurement reports and the document is revised from it; Gate 2 follows in the normal order and never contains the measurement as a row. The measurement is filed as an issue only when Josh asks for it. | — |
| 2.0.0 | 2026-09-22 | [design-issue and file-issue audit and combined design document](https://github.com/WebJamApps/web-jam-tools/issues/1108) | One design document now covers both `/design-issue` and `/file-issue`; every live rule about either skill, previously scattered across six documents, moves in; guard and token mechanics move out to the hooks design; every rule that both skill bodies stated twice is stated once; both skills announce their permission-prompt count before the first issue write; an issue body may never defer a verification. | — |
| 2.1.0 | 2026-09-24 | [skills/design-issue: a target issue's requirement can be narrowed and parked as not resolved at Gate 2 instead of designed before Gate 1](https://github.com/WebJamApps/web-jam-tools/issues/1131) | Every directive of the target issue, and of any issue the run closes or removes `Needs Design` from, is designed before Gate 1; narrowing one is a decision put to Josh by name; `design:lint-plan` fails a `Needs Design` removal whose "Not resolved" part quotes or narrows that issue's own directive. | — |
| 2.2.0 | 2026-09-24 | [Flash High somehow got confused during design-issue and moved to gate 2 without my approval of  gate 1 please fix !](https://github.com/WebJamApps/web-jam-tools/issues/1124) | Gate 1 gains a record on disk that survives compaction: `design:gate1` opens it, `design:gate1-approve` records Josh's approving reply verbatim against the document's fingerprint, and `design:lint-plan` refuses to let Gate 2 be presented without it; what counts as Gate 1 approval is defined; `design:gate1` is the only way Gate 1 is presented; `design:stale-bodies` checks a plan's Epic alongside its children rather than only when it has none. | — |
| 2.3.0 | 2026-10-03 | [chatgpt and codex integration into  WebJamApps workflows](https://github.com/WebJamApps/web-jam-tools/issues/1111) | A premise row Josh already approved keeps its `Proved` date across a revision: the Gate 1 record stores the approved premise rows, the document checker asks for the presenting day's date only on rows that are new or changed, `design:gate1-adopt` stores the rows of a document approved before rows were kept, and the Both Surfaces table gains its Codex column. | — |
| 2.4.0 | 2026-10-06 | [larger than 24 inch computer monitor specialized for preventing digital eye strain](https://github.com/WebJamApps/web-jam-tools/issues/1258) | `/file-issue` rule 2 gains the rule on prompts that hand filing to another agent: such a prompt never names the model label, except where the tier was approved with a Gate 2 plan or carries its reason. | — |
| 2.5.0 | 2026-10-10 | [docs/ai-team-playbook and skills: triage issues to model labels by kind of work](https://github.com/WebJamApps/web-jam-tools/issues/1203) | A design document's file name carries no date: new documents are created as `<topic>-design.md`, `design:rename-doc` renames a document and carries its approval record and every pointer with it, the 23 documents with dated names are renamed through it, Gate 1 refuses a dated name, and the rendered page no longer shows a version and date line under the title. An issue's model label comes from the tier-order design's triage table, so guard, matcher and resolver work is labeled `Sol` or `Sonnet`, and the one Flash level is named `Flash`. | — |
| 2.6.0 | 2026-10-11 | [design-issue design document improvements & file-issue/backlog-groom priority improvements](https://github.com/WebJamApps/web-jam-tools/issues/1329) | A design run adds one revision row and one version bump to a document, and that row links every issue behind the revision. The rendered page shows the revision table, the premises table and the decision record newest first, and pages every table at 10 rows with sizes 10, 20, 30 and all. Each Priority level has a test that says when to work the issue; how `backlog-groom` keeps a repository's issues spread over the levels is designed in its own document. Phase 4 keeps the copy of a consumed memory rule in a captured-rules file beside the design document and never edits the design document. Before Gate 2 the plan check runs the duplicate search on every new title, and the run rewords a title that trips it. | — |
| 2.7.0 | 2026-10-15 | [hooks/block-irreversible-operations: stop refusing a harmless command whose comment contains an apostrophe](https://github.com/WebJamApps/web-jam-tools/issues/1300) | Distinguishes recommendations for choosing a new design session from Josh's authorization to run the design on the model in the session he invokes. | — |
| 2.8.0 | 2026-10-15 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450); [skills/design-issue: a design run restates one requirement in several places in different words, so Sonnet stops on contradictions or invents what the design left out](https://github.com/WebJamApps/web-jam-tools/issues/1448); [skills/file-issue: an issue filed from an approved design points at it instead of restating its requirements](https://github.com/WebJamApps/web-jam-tools/issues/1442); [skills/design-issue: Gate 1 fails a design document whose body names a file path that its Where things live section does not list](https://github.com/WebJamApps/web-jam-tools/issues/1447); [skills/design-issue: allow cross-repository sub-issues, require an epic for every plan row, and open the Gate 2 plan in Chrome](https://github.com/WebJamApps/web-jam-tools/issues/1398); [src/design-issue/lint_plan: the Gate 2 plan checker refuses the approved Sonnet / Sol tier pair](https://github.com/WebJamApps/web-jam-tools/issues/1425); [design:file-plan: refuse a Sonnet or Opus row that carries no escalation reason](https://github.com/WebJamApps/web-jam-tools/issues/1358) | Adds "The model-label rule", "Changing a value tools read", "Issues filed from a design point at it", "History tables point at the body", "Paths the design names" and "Epics, repositories and sub-issues", with their case lists in "Case Lists". | — |
| 2.9.0 | 2026-10-18 | [Add Gemini 4 Argon to our roster and all skills and everywhere this decision will affect our ecosystem!](https://github.com/WebJamApps/web-jam-tools/issues/1464); [model-label rule: a Sonnet label needs no written escalation reason](https://github.com/WebJamApps/web-jam-tools/issues/1467) | Reconciles "The model-label rule" and "Sizing" with the tier-order design’s shared coding lane, optional label sets and Opus-only escalation reason, including the end-to-end case list. | — |
| 2.10.0 | 2026-10-24 | [Cannot create gig on production website, form does not have address fields for new gig !](https://github.com/WebJamApps/web-jam-tools/issues/1355); [Add Gemini 4 Argon to our roster and all skills and everywhere this decision will affect our ecosystem!](https://github.com/WebJamApps/web-jam-tools/issues/1464) | The Decision-Readiness Rule carries every condition the skill states: an option resting on an unfinished lookup, the decision laid out in full as a series, a ruling already given settling what it settles, nothing new arriving with the recommendation, and a rule stated as Josh ruled it, with the workaround recommendation, the late addition and the unasked condition among the failure shapes. | — |
| 2.11.0 | 2026-10-25 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450); [scripts/unblock-issue: remove any named blocked-by link, and have the gh api guard name it instead of a carve-out that cannot run](https://github.com/WebJamApps/web-jam-tools/issues/1392); [design:gate1-approve: refuse an approval reply that Josh never typed in the approving session](https://github.com/WebJamApps/web-jam-tools/issues/1412); [Circular logic in AC verification and run-books needs to be fixed](https://github.com/WebJamApps/web-jam-tools/issues/1460); [design issue, html preview displays yellow highlights where revision occurred in the design](https://github.com/WebJamApps/web-jam-tools/issues/1510); [skills/design-issue: require device mockups for screen designs, render images, and stop reading 3-digit hex colours as citations](https://github.com/WebJamApps/web-jam-tools/issues/1511); [skills/design-issue: a Gate 2 plan that retires code misses the settings, keys and packages that code reads, so the plan needs fixing after filing](https://github.com/WebJamApps/web-jam-tools/issues/1526); [agy/github-mcp: run GitHub's released server program with the token only in its environment, kept current by update-all](https://github.com/WebJamApps/web-jam-tools/issues/1533); [design-issue design document improvements & file-issue/backlog-groom priority improvements](https://github.com/WebJamApps/web-jam-tools/issues/1329); [design-issue: design documents carry no date in their file name and no version line on the rendered page](https://github.com/WebJamApps/web-jam-tools/issues/1330); [scripts/edit-issue: set Priority on issues whose GitHub ID uses the older format](https://github.com/WebJamApps/web-jam-tools/issues/1443); [Memory: run the consume script for the filing-prompt label rule once the skill carries it](https://github.com/WebJamApps/web-jam-tools/issues/1288) | Every design addresses Claude Code, agy and Codex, each proven on its live setup by `deno task tools:check` or stated as not applying, in "Both Surfaces" and "Each tool's live setup"; "One document owns each rule"; the page shows every design-document table newest first, the revision table first, local images and yellow highlights against a temporary approved copy, in "The Rendered Page"; runbooks hold only reusable, private or manual-test steps, are named without a date and rendered for Josh, and an issue needing more than a merge and a pull verifies itself, in "Manual Steps & Runbooks"; "Blocked-by links on existing issues", "Screens and mockups", "Retiring code", a Gate 1 reply held to text Josh typed in "The Gate 1 record", and the stale-body and colour-code fixes in "Helper Scripts". | — |
| 2.12.0 | 2026-10-27 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450); [credentials: rotate the exposed GitHub token and prevent Docker argument leakage](https://github.com/WebJamApps/web-jam-tools/issues/1504) | Rule 7 of the "Decision-Readiness Rule" covers Josh's rulings in every design document, searched with `deno task design:search-rulings` in "Helper Scripts" and recorded as a premise row the document checker requires, with its case list in "Case Lists". | — |
| 2.13.0 | 2026-10-28 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | A design that protects an account lists every way in to it, found with `deno task design:account-routes`, in "Ways in to what a design protects"; a Gate 2 plan row names the existing issue it is in its `#` cell, so the duplicate search in "Phase 2 — The Issue Plan" never compares a retitled issue with itself; and the stale-body check in "Helper Scripts" no longer reconciles route verbs. | — |
| 2.14.0 | 2026-10-29 | [Sol did the opposite of what I wanted here with draft-pr  need design issue run](https://github.com/WebJamApps/web-jam-tools/issues/1578) | A `Josh` issue and a runbook are only for repeatable operations setup and extensive manual testing, and a simple or one-time local step after a merge is the agent's own issue's acceptance criteria; an issue closes on merge unless a local step follows it; "How a pull request names its issue" sets every pull request's issue line, the issue never names its pull request, and an organization `Status` field with three values is set by `/work-issue`, the pull-request script and a GitHub Actions workflow on merge. | — |
| 2.15.0 | 2026-10-30 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | "The step-zero lookup" finds a design from a path, an issue's body or a whole topic and otherwise asks Josh; "Phase 2 — The Issue Plan" compares plan rows only within a repository; "One document owns each rule" refuses copied text; "Issues filed from a design point at it" holds an issue to one design. | — |
| 2.16.0 | 2026-10-31 | [hooks/agy-hook-shim: run Edit, Write and issue-write guards on agy's own tool names](https://github.com/WebJamApps/web-jam-tools/issues/1057) | "Each tool's live setup" gains the row reporting agy tools the hook shim does not know, which the hooks design's "agy's file tools" records. | — |
| 2.17.0 | 2026-11-04 | [design-issue: plan edits only open issues; option costs include hand steps](https://github.com/WebJamApps/web-jam-tools/pull/1678) | "Phase 2 — The Issue Plan" gives the plan table a `Design` column so one plan can carry rows from several designs; `design:lint-plan` takes `--design-doc` once per design and checks each design's Gate 1 approval and each row against the design it names; `design:file-plan` reads a design per item, in "Issues filed from a design point at it"; its case list is "A plan built from several designs". | — |
| 2.18.0 | 2026-11-05 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | "Keeping worked content" keeps every heading, list item and decision row a design has held: a record added to on every save and every check, and Gate 1 refusing until each is restored or Josh approves its removal by name; "Writing a design document" holds the writing rules and the document's shape, with a "Next steps" section and a premise rule that keeps content instead of deleting it. | — |
| 2.19.0 | 2026-11-06 | [create-issue: fall back to GitHub's REST route when the GraphQL issue create fails, so filing does not stop](https://github.com/WebJamApps/web-jam-tools/issues/1702); [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | "When GitHub's create call fails" keeps GraphQL as the creation route and files once through REST when GitHub itself fails, after checking by number that the failed call created nothing, and names the route in its result; "Phase 3 — Filing" allows that one reported switch; "Sizing" says how the non-test lines behind the triage table's size line are counted, and checks them with the plan's `Size` column at Gate 2 and a size line on the pull request. | — |
| 2.19.1 | 2026-11-06 | [Hooks Epic for investigation and redesign](https://github.com/WebJamApps/web-jam-tools/issues/1023) | The rework measurement a "Load-bearing Premises" row names runs as `deno run --allow-read summarize.ts`, in place of the Python script, with the same results. | — |
| 2.20.0 | 2026-11-08 | [hooks/block-secret-dumps: refuse printenv with a credential name, and prove the secret guards refuse alike on Claude Code, agy and Codex](https://github.com/WebJamApps/web-jam-tools/issues/1655) | "Manual Steps & Runbooks": the lane that owns an issue runs its step after the merge, written as literal commands proved when the issue is written, one-shot sessions on other tools included, and `/work-issue`'s check of a merged issue runs those commands; `design:lint-plan`, `design:file-plan` and `create-issue` refuse a criterion that describes such a step without the command that starts it. | — |
| 2.21.0 | 2026-11-11 | [Backup and Restore of database need to be fully working before we start adding Song Catalog Information!](https://github.com/WebJamApps/web-jam-tools/issues/1734); [music-media: revise Distribution from Example Distributor's answer to the paid-album downgrade request](https://github.com/WebJamApps/web-jam-tools/issues/1694) | "Priority Levels": a level passes down the whole chain of blockers, set by the command that writes the link or the level, with nothing checking issues again later. "Waiting on someone outside GitHub": such an issue carries the `Blocked` label, a `## Waiting on` section and a repeating calendar reminder that one `deno task` creates on every tool. | — |
| 2.22.0 | 2026-11-12 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | "Issues filed from a design point at it": a criterion never writes out what the design states, and the filing tools refuse one that does; `/file-issue` item 15 is met by naming the design section; "Phase 3 — Filing" files a plan's new issues with `deno task design:file-plan` and applies its changes to existing issues with one run of the backlog-groom apply command, which "Blocked-by links on existing issues" now names for links on existing issues; "The model-label rule" treats `Fable`, alone or beside `Opus`, as the top lane the tier-order design now places it on. | — |
| 2.23.0 | 2026-11-13 | [hooks design: split the hooks design document into one design per mechanism and repoint what cites it](https://github.com/WebJamApps/web-jam-tools/issues/1786) | "A design document changed outside a design run" moves in from the hooks design with its premises, decision rows and appendix entries; the hooks design points here for it; when agy asks for approval is pointed to in the remote-access design. | — |
| 2.24.0 | 2026-11-13 | [add Gemini 4 Hydrogen to our agents team, update all workflows and tier rulings accordingly based on its reasoning capabilities and token consumption](https://github.com/WebJamApps/web-jam-tools/issues/1788) | The model-label and size case tables take the shared lane `Sol`, `Argon` and `Hydrogen` and the everyday lane `Terra` and `Sonnet`, with no `Flash` label; the sizing text, the filing delegation rule and the per-tool size-check row follow the lanes. | — |
| 2.25.0 | 2026-11-14 | [accounting skill: the skill text, the books folder, the bank-file converter and the month-end close](https://github.com/WebJamApps/web-jam-tools/issues/1764); [design-issue: refuse a criterion that describes a step after the merge without the command that starts it](https://github.com/WebJamApps/web-jam-tools/issues/1724) | "Manual Steps & Runbooks": an issue with steps after the merge carries the `Josh` label beside its model label, installing a package the code needs is one of those steps, the after-merge checks read every issue that carries a model label, a plan names its rows with steps after the merge in its own section, and the filing tools refuse an issue that names a skill or hook not yet on `dev` without the `Josh` label and the installer command. | — |
| 2.26.0 | 2026-11-14 | [skills/handle-gmails: use the chosen model and ask the Astra or Opus cost question](https://github.com/WebJamApps/web-jam-tools/issues/1225); [fix(drift): honour install-hooks.sh agy skips in the agy drift check](https://github.com/WebJamApps/web-jam-tools/pull/1810) | "Changing a value tools read": a revision that changes what a parsed file holds also searches for that file's readers by its path and by the array, key or section names it touches, because a generic parser never names the item. The plan for the first issue removed an agy hook registration from `scripts/install-hooks.sh` but never named `hooks/lib/check_hook_install_drift.ts`, which parses that file, so the SessionStart drift warning could not clear. "One document owns each rule": a skill body holds its steps and names the design section each step applies, and states no rule in its own words; git's machine-wide `pre-push` hook refuses a push adding design text to a skill, `docs/`, `AGENTS.md` or `CLAUDE.md`, and the filing tasks refuse an issue body carrying it, and `--whole-file` checks a whole file by hand; "Phase 4" consumes a memory rule into the design section that owns it and presents Gate 1 again; the "Decision-Readiness Rule" points at the hooks design for a decision raised again; "Issues filed from a design point at it" holds the traceability rule the file-issue skill held; the earlier engineering-rigor design becomes a pointer, its history kept in a record beside it. "Building waits for Gate 1": each design names the repository files that implement it, one owning design per file, and the same hook refuses a push changing a file whose design's Gate 1 is open or changed since approval. | — |
| 2.27.0 | 2026-11-14 | [skills and docs: start agy helpers as inherit and stop naming Gemini 3.8 Flash as a working model](https://github.com/WebJamApps/web-jam-tools/issues/1795) | The `deno task lint:skills` row points at the tier-order design for its check on agy helper models. | — |
| 2.28.0 | 2026-11-19 | Josh's request when Codex sessions on GPT-6.2 Sol could not sign; [design:lint-plan and design:file-plan: add a `Design` column so one plan carries rows from several designs, each checked against its own](https://github.com/WebJamApps/web-jam-tools/issues/1683); [design:lint-plan: add a Size column to the Gate 2 plan table and refuse an everyday-lane row whose estimate is over the triage table's size line](https://github.com/WebJamApps/web-jam-tools/issues/1704); [hooks GitHub-write guards: nothing reaches GitHub without approval, a model label and cited issues](https://github.com/WebJamApps/web-jam-tools/issues/1857); [src/backlog-groom: apply approved findings in one command with read-back and a receipt](https://github.com/WebJamApps/web-jam-tools/issues/1647) | Follows tier-order 1.13.0 in the model-label rule: sets mixing Sol with Argon or Hydrogen refuse, Sol with Opus passes as the top lane, coding whose case list cannot be closed is filed Sol- or Opus-labeled, and the Codex signature in the size cases is GPT-6.2 Sol; "Checking the other designs": `design:gate1 --changed` searches every other design for rulings the run changed and refuses until each is revised that day or noted with `design:sweep-note`; "Writing a design document": transcripts beyond a target issue's directive lines and appendices of false premises are deleted, all at once by `design:drop-history`, and `design:lint-doc` fails any that come back; the open-case-list label points at the tier-order triage table; "The Rendered Page" makes all plan rows visible on the single Gate 2 page when it opens; "Phase 3 — Filing" requires Sol to hand both new issues and existing-issue changes to a Terra subagent after Gate 2 and points to the GitHub-write guards for Codex helper filing. | — |
| 2.29.0 | 2026-11-20 | Josh’s team routing decision | Use the architect assignment for design runs. Exercise Opus filing without an escalation reason, Neon as a single label and Fable as Josh’s choice. Cross-design checks require pointers to the owning section, including for test expectations. | — |
| 2.30.0 | 2026-11-20 | Josh's Phase 3 delegation ruling for Neon and Astra; [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | "Phase 3 — Filing" delegates Phase 3 from Astra and Sol to Terra on Codex, from Opus and Fable to Sonnet on Claude Code, and from Neon to a Hydrogen swarm worker (`gemini-4-hydrogen-high`) on agy, with "Astra's and Neon's Phase 3 handoffs" in "Case Lists" and pointers to the agy swarm-worker hook and Antigravity helper token designs. | — |
| 2.31.0 | 2026-11-20 | Josh's agy parity request for Phase 4 and Chrome launch | "Phase 4 — End-of-Run Memory Consume/Delete" now runs on Claude Code, agy/Antigravity, and Codex against `~/.claude/projects/-home-example/memory/` with consume-PR delegation matching Phase 3; "The Rendered Page" specifies `PATH` verification and `setsid --fork` session detachment in `defaultOpenBrowserImpl` (`src/design-issue/gate1.ts`) so `design:gate1` and `design:lint-plan` Chrome launches survive agy's command teardown, with "Chrome launch detached session" in "Case Lists". | — |
| 2.32.0 | 2026-11-22 | Josh's request on Gate 2 priority inversions, 3-lane `Sol / Opus` routing, Gate 1 Chrome dark-mode verification, and existing issues, no issue | Revises Decision 128 in "Phase 2 — The Issue Plan" and "Priority Levels" so `deno task design:lint-plan` enforces a required `## Dependencies` section (plus `## Priority raises on existing issues` for lower open external blockers); updates "The model-label rule" so `src/shared/model_label_rule.ts`, `design:lint-plan`, `design:file-plan`, and `create-issue` enforce the `Sol` / `Opus` high-consequence path and >350-line size floor per tier-order 1.16.0; strengthens "The Rendered Page" ("Opening the page in Chrome") and "What `/design-issue` Refuses to Do" so Gate 1 verifies dark-mode HTML (`data-theme="dark"`) and confirms Chrome actually opened the page before opening the Gate 1 record or asking Josh for approval, with literal test cases for all three in "Case Lists". | — |
| 2.33.0 | 2026-11-25 | Josh’s request to add Gemini 4 Carbon and retire Gemini 4 Argon, no issue | Replaces restated coding-tier model lists, lower-lane/high-consequence criteria, and full roster parser rows in Phase 3, Phase 4, "The model-label rule", "Both Surfaces", and "Case Lists" with pointers to `model-tier-order-design-2026-10-02.md` (1.17.0), keeping only filing-tool mechanics and cell-syntax test cases here. | — |
| 2.34.0 | 2026-11-25 | [issue-reminder: a new command that creates, lists and deletes the repeating calendar event for checking on a Blocked issue](https://github.com/WebJamApps/web-jam-tools/issues/1755) | Hardens `"Waiting on someone outside GitHub"` for the real `@piotr-agier/google-drive-mcp` response format: splits events strictly on `Event ID:` boundaries with bottom-up footer parsing and header-count verification (fixing crashes on descriptions containing `---`), widens `list` discovery to `github.com/WebJamApps` `/issues/<n>` reminders (with or without a colon after `"Check on"`) with 14-day expansion fallback for repeating days, and auto-steps omitted `--time` in 15-minute increments (`09:30`–`17:00` New York time) to avoid same-day reminder collisions. | — |
| 2.35.0 | 2026-11-26 | [skills/design-issue: a design run restates one requirement in several places in different words, so Sonnet stops on contradictions or invents what the design left out](https://github.com/WebJamApps/web-jam-tools/issues/1448); [design issue, html preview displays yellow highlights where revision occurred in the design](https://github.com/WebJamApps/web-jam-tools/issues/1510); [agy ecosystem rollout: retire Gemini 4 Argon and finish Hydrogen, Sonnet, signing, work-issue setup, and Gmail updates](https://github.com/WebJamApps/web-jam-tools/issues/1464) | Revision history summaries were reading like code reviews instead of telling a human reader why the design changed and linking directly to the added or modified requirements, and revision highlights need a subtle dark-mode tint rather than bright table fills. | Modified: [Phase 1 — Design](#phase-1-design), [The Rendered Page](#the-rendered-page), [History tables point at the body](#history-tables-point-at-the-body); Added: [Case Lists](#case-lists) |
| 2.36.0 | 2026-11-27 | [skills/fix-pr: fix a pull request that cannot merge on the model set in the terminal, with one push and a signed comment](https://github.com/WebJamApps/web-jam-tools/issues/678) | A skill fell four revisions behind its design and nothing noticed, because a skill never said which revision it followed; skills now name that revision, and a push or a plan that would leave one behind is caught. | Modified: [One document owns each rule](#one-document-owns-each-rule), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live), [Case Lists](#case-lists) |
| 2.37.0 | 2026-11-27 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | An issue told its worker to run a test runner its repository does not have, and nothing compared the commands an issue names with what its repository provides, so the tools that file and edit issues now check them before anything is written. | Added: [Test commands an issue names](#test-commands-an-issue-names); Modified: [Before you file](#before-you-file), [Helper Scripts](#helper-scripts), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live), [Case Lists](#case-lists) |
| 2.38.0 | 2026-11-28 | [skills/fix-pr: bring the skill up to design revision 1.12.0 in one change and name that revision on its Requirements line](https://github.com/WebJamApps/web-jam-tools/issues/1998) | Josh ruled that skills carry no revision number of their own, so a skill no longer names the design revision it follows and nothing checks a skill against its design's latest revision; a skill that only lists its steps and points at its design has no rule of its own to fall behind. Gate 2 now checks every row that changes a skill against the open issues and other rows that change the same skill, so separate issues no longer stack up on one skill unseen: each overlap is folded together, ordered, kept apart for a reason, or closed with its reason. Every ordinary issue now lists the files it changes, and the older issues without that list gain one in a single pass, so the check can see what every issue changes; the same pass sorts the piles of open issues already changing one skill. Every skill now names its master design and tells the agent to stop when the two disagree, and a plan that changes a design accounts for every skill that follows it. | Added: [Files changed on every ordinary issue](#files-changed-on-every-ordinary-issue); Modified: [Phase 2 — The Issue Plan](#phase-2-the-issue-plan), [One document owns each rule](#one-document-owns-each-rule), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live), [Case Lists](#case-lists) |
| 2.39.0 | 2026-11-29 | [skills/fix-pr: bring the skill up to its design in one change and open it with its master design line](https://github.com/WebJamApps/web-jam-tools/issues/1998) | A skill must be able to quote its required opening line while ordinary copies of design prose still get caught. Readers also need to reach the right-hand revision columns while reading the newest row. | Modified: [The Rendered Page](#the-rendered-page), [One document owns each rule](#one-document-owns-each-rule), [Both Surfaces](#both-surfaces), [Copied text between design documents](#copied-text-between-design-documents) |
| 2.40.0 | 2026-11-30 | [web-jam-tools issues: give the 38 older open issues a Files changed section and sort the open issues piled on each skill](https://github.com/WebJamApps/web-jam-tools/issues/2005) | Older issues can have a heading while their files remain invisible to the skill sort. The repair preserves the information beside each file and distinguishes finished work from work dropped. | Modified: [Files changed on every ordinary issue](#files-changed-on-every-ordinary-issue), [Phase 2 — The Issue Plan](#phase-2-the-issue-plan), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises) |
| 2.41.0 | 2026-12-01 | [design issue, html preview displays yellow highlights where revision occurred in the design](https://github.com/WebJamApps/web-jam-tools/issues/1510) | Upgrading an older four-column revision history table to the five-column format highlighted every unchanged historical row yellow because the preview compared full row text verbatim. | Modified: [The Rendered Page](#the-rendered-page), [Load-bearing Premises](#load-bearing-premises), [Case Lists](#case-lists) |
| 2.42.0 | 2026-12-02 | [src/shared/test_commands: refuse an issue whose test commands its repository does not provide, in create-issue, file-plan, lint-plan and edit-issue](https://github.com/WebJamApps/web-jam-tools/issues/2001) | The prose for matching a command name an issue adds contradicted the case list on standard colon-prefixed issue titles; a colon or hyphen beside the name now joins into a longer name only when a letter, digit, or underscore continues past it. | Modified: [Test commands an issue names](#test-commands-an-issue-names), [Load-bearing Premises](#load-bearing-premises) |
| 2.43.0 | 2026-12-03 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | Yellow revision highlights silently disappeared when a design document changed between runs because the approved copy was deleted on approval and missing baselines went unreported. | Modified: [The Rendered Page](#the-rendered-page); Modified: [Both Surfaces](#both-surfaces); Modified: [Load-bearing Premises](#load-bearing-premises); Modified: [Where Things Live](#where-things-live); Added: [Rolling approved baseline copy and missing-baseline reporting](#rolling-approved-baseline-copy-and-missing-baseline-reporting) |
| 2.44.0 | 2026-12-05 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | A shared script brought two designs into conflict, a build assumption lacked proof, and a plan could omit a revised design from review. | Added: [Finding every design revised in one run](#finding-every-design-revised-in-one-run), [Path searches, revised designs and build checks](#path-searches-revised-designs-and-build-checks); Modified: [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live), [Checking the other designs](#checking-the-other-designs), [The Gate 1 record](#the-gate-1-record), [Phase 2 — The Issue Plan](#phase-2-the-issue-plan), [Writing a design document](#writing-a-design-document) |
| 2.45.0 | 2026-12-07 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | Dated runbook filenames kept passing Gate 1, Gate 2, and issue filing only to fail later at the runbook linter, while outdated skill text still gave dated examples and the backlog catch-up left open agent issues behind. | Added: [Dated runbook names refused before filing](#dated-runbook-names-refused-before-filing); Modified: [Manual Steps & Runbooks](#manual-steps-and-runbooks), [Helper Scripts](#helper-scripts), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live), [Case Lists](#case-lists) |
| 2.46.0 | 2026-12-09 | [design-issue: resolve collision between paired Josh issues and pre-existing runbook HTML check in create-issue and design:file-plan](https://github.com/WebJamApps/web-jam-tools/issues/2095) | Filing a paired manual step blocked on the agent task that creates its runbook failed because the pre-existing runbook HTML check did not inspect open blockers that render that exact runbook. | Modified: [Manual Steps & Runbooks](#manual-steps-and-runbooks), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live), [Case Lists](#case-lists) |
| 2.47.0 | 2026-12-12 | [yet another redesign for design-issue and file-issue skills](https://github.com/WebJamApps/web-jam-tools/issues/1450) | The checker rejected a direct source for a version number because it mistook part of the web address for prose about the design’s past. Separate copies of worker instructions could also drift apart. | Added: [Source addresses and inline examples](#source-addresses-and-inline-examples), [Narration check examples](#narration-check-examples), Modified: [Manual Steps & Runbooks](#manual-steps-and-runbooks), [Helper Scripts](#helper-scripts), [How a pull request names its issue](#how-a-pull-request-names-its-issue), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live), [Case Lists](#case-lists) |
| 2.48.0 | 2026-12-14 | [Hooks Epic for investigation and redesign](https://github.com/WebJamApps/web-jam-tools/issues/1023) | Antigravity blocks reading files through its own configuration folder, so its installed skill links moved to its user-global skills folder; the live setup check now points there. | Modified: [Both Surfaces](#both-surfaces), [Each tool's live setup](#each-tools-live-setup), [Where Things Live](#where-things-live) |
| 2.49.0 | 2026-12-15 | [agy ecosystem rollout: retire Gemini 4 Argon and finish Hydrogen, Sonnet, signing, work-issue setup, and Gmail updates](https://github.com/WebJamApps/web-jam-tools/issues/1464) | The approval workflow needs one source for conversation checks and one for filing permissions. | Modified: [The Gate 1 record](#the-gate-1-record), [Phase 2 — The Issue Plan](#phase-2-the-issue-plan), [The Approval Gate](#the-approval-gate), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live), [What Stays Out of Scope](#what-stays-out-of-scope) |
| 2.50.0 | 2026-12-18 | [Manual steps: Web Jam LLC business setup before 2026-12-31 (Salem email, SCC fee year, accountant session, operating agreement signing)](https://github.com/WebJamApps/web-jam-tools/issues/1687) | People need to find their tasks across all eight active repositories and keep shared work open until everyone has finished. | Added: [Personnel labels](#personnel-labels), Modified: [Manual Steps & Runbooks](#manual-steps-and-runbooks), [How a pull request names its issue](#how-a-pull-request-names-its-issue), [The model-label rule](#the-model-label-rule), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live) |
| 2.51.0 | 2026-12-19 | [Urgent Epics new rule](https://github.com/WebJamApps/web-jam-tools/issues/2376) | The Urgent list should show work that can start and make the repository’s main Epic clear. | Modified: [Priority Levels](#priority-levels), [Blocked-by links on existing issues](#blocked-by-links-on-existing-issues), [Both Surfaces](#both-surfaces), [A level passed down the chain](#a-level-passed-down-the-chain), [Plan dependency priority ordering](#plan-dependency-priority-ordering), Added: [Priority eligibility cases](#priority-eligibility-cases) |
| 2.52.0 | 2026-12-19 | [Gemini Helium please](https://github.com/WebJamApps/web-jam-tools/issues/2386) | Neon needs an active filing helper and the filing tests must use current assignments. | Modified: [Phase 3 — Filing](#phase-3-filing), [Phase 4 — End-of-Run Memory Consume/Delete](#phase-4-end-of-run-memory-consumedelete), [Helper Scripts](#helper-scripts), [Both Surfaces](#both-surfaces), [Astra's and Neon's Phase 3 handoffs](#astras-and-neons-phase-3-handoffs), [The model-label rule](#the-model-label-rule), [An everyday issue's size](#an-everyday-issues-size), [A step after the merge and its commands](#a-step-after-the-merge-and-its-commands), [The plan's steps after the merge](#the-plans-steps-after-the-merge), [A new skill or hook path](#a-new-skill-or-hook-path), [High-consequence Sol / Opus floor](#high-consequence-sol-and-opus-floor) |
| 2.53.0 | 2026-12-21 | [opus 5.6 and sonnet 5.6](https://github.com/WebJamApps/web-jam-tools/issues/2469) | An outdated architect list could send a handoff to the wrong session. | Modified: [Files changed on every ordinary issue](#files-changed-on-every-ordinary-issue), [The model conducting the design](#the-model-conducting-the-design), [Phase 3 — Filing](#phase-3-filing), [Phase 4 — End-of-Run Memory Consume/Delete](#phase-4-end-of-run-memory-consumedelete), [Both Surfaces](#both-surfaces), [High-consequence Sol / Opus floor](#high-consequence-sol-and-opus-floor), [Load-bearing Premises](#load-bearing-premises) |
| 2.54.0 | 2026-12-24 | Josh’s Director request | The issue links need no special Codex permission. Keep the explanation of command rules in one place. | Modified: [Blocked-by links on existing issues](#blocked-by-links-on-existing-issues), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises) |
| 2.55.0 | 2026-12-24 | [design issue gate 1 optional review by AI](https://github.com/WebJamApps/web-jam-tools/issues/2531) | Josh wants the choice of a second model's opinion on a design before he approves it. Other work also kept pulling a run away from its design, and another agent's message could pass as his approval. Josh wants the skill and its design to change together when he approves the plan. | Added: [Skill designs at Gate 2](#skill-designs-at-gate-2), [A second model's review at Gate 1](#a-second-models-review-at-gate-1), [Work that arrives during a run](#work-that-arrives-during-a-run), Modified: [Phase 2 — The Issue Plan](#phase-2-the-issue-plan), [The Gate 1 record](#the-gate-1-record), [Helper Scripts](#helper-scripts), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live) |
| 2.56.0 | 2026-12-31 | Epic hierarchy | Keep independent work separate and prevent an Epic from becoming another issue’s child. | Added: [Epic hierarchy](#epic-hierarchy), Modified: [Epic or Flat](#epic-or-flat), [Priority Levels](#priority-levels), [Epics, repositories and sub-issues](#epics-repositories-and-sub-issues), [Priority eligibility cases](#priority-eligibility-cases), [Load-bearing Premises](#load-bearing-premises) |
| 2.57.0 | 2026-12-31 | [Design workflow: offer peer review and keep approvals with the person who decides](https://github.com/WebJamApps/web-jam-tools/issues/2531) | All three architect models need optional Gate 1 peer review from either of the other two architects, including an enforced read-only review mode for Antigravity Neon. | Modified: [A second model's review at Gate 1](#a-second-models-review-at-gate-1), [Helper Scripts](#helper-scripts), [Both Surfaces](#both-surfaces), [Load-bearing Premises](#load-bearing-premises), [Where Things Live](#where-things-live) |

## Verified Facts

Established against `WebJamApps/web-jam-tools` at the `origin/dev` head fetched on 2026-10-03.

### The skill files

`skills/design-issue/SKILL.md` is 456 lines. `skills/file-issue/SKILL.md` is 298 lines. Neither
carries a `[[slug]]` wiki-link — the nine dangling links an earlier audit found in the design-issue
body have been resolved, and none remain in either file today.

### The active repositories

The canonical list is `ACTIVE_REPOS` in `src/shared/repos.ts`: `web-jam-tools`, `JaMmusic`,
`CollegeLutheran`, `AppersonAuto`, `web-jam-back`, `WebJamSocketCluster`, `TimShermanMusic`,
`HenricksonForSalem`. Both skills refer to "the active repositories" in prose without carrying
their own copy of the list.

### How the skills are installed

`scripts/install-skills.ts` symlinks each skill directory into the Claude Code skills directory and
agy's plugin skills directory. Which checkout the symlinks point at is decided by the
canonical-clone guard in `src/install-skills/lib.ts`, not by the working directory a run happens to
be in. On this machine, both surfaces' symlinks for both skills resolve into the canonical clone.

### Why trigger-list work is sized by its case list rather than by diff alone

A guard or matcher issue whose acceptance criteria name only the outcomes — "the guard denies X",
"the guard allows Y" — without enumerating the literal input strings the matcher must handle
routinely under-specifies the work: a criterion naming a category — "a heredoc body piped to an
interpreter", "a redirect target" — reads as a closed case list while leaving the literal spellings
a matcher actually sees unenumerated. Two independent review histories on this repository's own
guard and matcher code showed the same shape twice: once with no case list written down at all, and
once with a case list that was present, well-formed, and still not closed, because every entry
named a category rather than a literal string. A rule that only asks "did you enumerate the cases?"
is answerable "yes" by a list that enumerates nothing checkable. The case-list and closedness rules
above close that gap.

### How the two surfaces read a skill

The Claude Code skills directory and agy's plugin skills directory are both symlinks to
`skills/<name>` in the canonical clone. Content therefore tracks whatever commit the canonical
clone has checked out, on both surfaces, with no copy step.

---

## Case Lists

### Chrome launch detached session

Cases `defaultOpenBrowserImpl` and `runGate1` in `src/design-issue/gate1.ts` are tested against in `test/design_issue_gate1.test.ts`:

| Input and environment | Expected result |
|---|---|
| Rendered HTML lacks `data-theme="dark"` (or file is missing/empty) | Refuses before launching Chrome (`"dark-mode HTML verification failed"`); Gate 1 record is NOT opened. |
| Rendered HTML has `data-theme="dark"`, `google-chrome` on `env.PATH`, Chrome running, synchronous handoff exits `0` printing `"Opening in existing browser session."` | Resolves cleanly; Gate 1 record opens. |
| Rendered HTML has `data-theme="dark"`, Chrome running, synchronous handoff exits `0` with empty stdout (no `"Opening in existing browser session."`) | Refuses (`"Chrome handoff could not be verified"`); Gate 1 record is NOT opened. |
| Rendered HTML has `data-theme="dark"`, Chrome running, synchronous handoff exits `1` or times out | Refuses (`"Failed to launch Google Chrome: ..."`); Gate 1 record is NOT opened. |
| Rendered HTML has `data-theme="dark"`, no Chrome running, `setsid` executable on `env.PATH`, post-launch `chrome` liveness check passes | Launches `setsid --fork <resolved google-chrome> file://<absHtmlPath>` with `DISPLAY`, confirms live `chrome` process, and resolves cleanly. |
| Rendered HTML has `data-theme="dark"`, no Chrome running, `setsid` absent, post-launch `chrome` liveness check passes | Falls back to direct detached launch of `<resolved google-chrome>`, confirms live `chrome` process, and resolves cleanly. |
| Rendered HTML has `data-theme="dark"`, no Chrome running, post-launch `chrome` liveness check finds no running `chrome` process | Refuses (`"Chrome did not stay running after launch"`); Gate 1 record is NOT opened. |
| `env.PATH` empty or holds no executable `google-chrome` (even when `setsid` exists on `PATH`) | Rejects with `"google-chrome was not found on PATH"` without spawning `setsid`; Gate 1 record is NOT opened. |
| Custom injected `launch` throws `Deno.errors.NotFound` | Rejects with `"google-chrome was not found on PATH"`. |
| Custom injected `launch` throws `Error("spawn denied")` | Rejects with `"Failed to launch Google Chrome: spawn denied"`. |
| Real launcher with a stub `google-chrome` executable on `PATH` and real `/usr/bin/setsid` | Stub runs in a different process group / session than the parent Deno test process (survives process-group teardown) and receives `file://<absHtmlPath>` and `DISPLAY`. |

### Sol's Phase 3 handoff

Check the Phase 3 skill instructions against these plans on Sol. In a dry run, capture the identity
that invokes each filing command with a fake GitHub transport. Existing-issue application uses the
backlog-groom design's "The apply command" cases.

| Gate 2 reply and plan contents | Expected execution |
|---|---|
| `yes` for `Create "Terra approval probe"` and `Set issue 1683 Priority Urgent` | Sol records its required token and hands off to Terra. Terra calls `design:file-plan` and then `backlog-groom:apply` with the exact reply. Sol makes zero issue writes. |
| `yes` for `Create "Terra approval probe"` only | Terra files the issue. Sol makes zero issue writes. |
| `yes` for `Set issue 1683 Priority Urgent` only | Terra applies the change with the exact reply. Sol makes zero issue writes. |
| `hold off` for the mixed plan | Phase 3 stays closed, with no handoff or issue writes. |
| `yes` for the mixed plan and the Terra spawn returns an error | Sol reports the error. Neither command runs. |

### Astra's and Neon's Phase 3 handoffs

Check the Phase 3 skill instructions against these plans on Astra (Codex) and Neon (agy). In a dry
run, capture the identity that invokes each filing command with a fake GitHub transport.

| Session and Gate 2 reply | Expected execution |
|---|---|
| Astra: `yes` for creating one new issue and editing one existing issue | Astra writes its required filing token and spawns a Terra subagent (`gpt-6.1-terra`). Terra calls `design:file-plan` and then `backlog-groom:apply` with the exact Gate 2 reply. Astra makes zero issue writes. |
| Astra: `yes` for an existing-issue edit only | Terra applies the change with the exact reply. Astra makes zero issue writes. |
| Astra: `yes` and Terra cannot run an approved write through its guarded path | Astra reports where Phase 3 stopped and makes zero issue writes. |
| Neon: `yes` for creating one new issue and editing one existing issue | Neon writes its required filing token and spawns a Helium swarm worker (`swarm` `add`, `model: "gemini-helium-high"`, `workspace: "inherit"`). Helium calls `design:file-plan` and then `backlog-groom:apply` (or `edit-issue`) with the exact Gate 2 reply and reports to `@coordinator`. Neon makes zero issue writes, verifies the report and calls `swarm` `kill`. |
| Neon: `yes` for an existing-issue edit only | Helium applies the edit with `agy — Gemini Helium` attribution and reports read-back. Neon makes zero issue writes and kills the worker. |
| Neon: `hold off` for the mixed plan | Phase 3 stays closed; no swarm worker is spawned and no issue write runs. |
| Neon: `yes` and Helium cannot be started or is refused by a guarded path | Neon kills the worker if running, reports where Phase 3 stopped and makes zero issue writes. |
| Helium: `yes` for a plan | The session files directly with no swarm delegation. |

### The step-zero lookup

The literal inputs `design:match-design` and `design:candidates --epic` are tested against, for "The
step-zero lookup", with a stubbed `gh` and a temporary root. The root holds
`Token_Savings/hooks-design.md`, `Token_Savings/model-tier-order-design-2026-10-02.md`,
`Token_Savings/design-issue-file-issue-design.md`, `promote-gigs/promote-gigs-design-2026-10-11.md`,
`promote-gigs/promote-gigs-copy-design.md`, `Token_Savings/standing-preamble-design-2026-08-08.md`,
`Token_Savings/design-issue-1450-issue-plan-2026-10-26.md` and
`resume-records/session-checkpoint-2026-10-28-design-issue-1602.md` and
`resume-records/old-approval-design.md`. `<R>` stands for the root; `<N>` for an issue the stub knows.

| Input | Issue body or stub | Result |
|---|---|---|
| `<R>/Token_Savings/hooks-design.md` | none | exit 0, that document |
| `<R>/Token_Savings/design-issue-1450-issue-plan-2026-10-26.md` | none | exit 2, not a design document |
| `<R>/resume-records/old-approval-design.md` | none | exit 2, not a design document |
| `<R>/Token_Savings/gone-design.md` | none | exit 2, naming the path |
| `web-jam-tools#<N>` | one path `~/Dropbox/web-jam-llms/Token_Savings/standing-preamble-design-2026-08-08.md` | exit 0, that document |
| `web-jam-tools#<N> "Hooks: some title"` | the same path written from the home folder | exit 0, that document — the body beats the title's `hooks` |
| `web-jam-tools#<N>` | two paths to `hooks-design.md` and `promote-gigs-design-2026-10-11.md` | exit 2, listing both |
| `web-jam-tools#<N>` | the same document named twice | exit 0, that document |
| `web-jam-tools#<N>` | a path to `gone-design.md` | exit 2, naming the path |
| `web-jam-tools#<N>` | only the bare name `hooks-design.md`, title `Model: a change`, no milestone | exit 2, listing `model-tier-order-design-2026-10-02.md` |
| `web-jam-tools#<N>` | no path, milestone `promote-gigs`, title `Zebra stripes` | exit 2, listing `promote-gigs-design-2026-10-11.md` |
| `web-jam-tools#<N>` | no path, title `Zebra stripes`, no milestone | exit 2, an empty list |
| `web-jam-tools#<N>` | `gh` fails | exit 2, naming the citation |
| `hooks` | none | exit 0, `hooks-design.md` |
| `promote gigs` | none | exit 0, `promote-gigs-design-2026-10-11.md` — the exact name beats `promote-gigs-copy-design.md` |
| `model tier` | none | exit 0, `model-tier-order-design-2026-10-02.md` |
| `file issue` | none | exit 0, `design-issue-file-issue-design.md` |
| `design-issue` | none | exit 0, `design-issue-file-issue-design.md` |
| `promote` | none | exit 2, listing both `promote-gigs` documents |
| `model` | none | exit 2, listing `model-tier-order-design-2026-10-02.md` |
| `session load` | none | exit 2, an empty list; never a file under `resume-records/` |
| `session` | none | exit 2, an empty list; never a file under `resume-records/` |
| `zebra migration` | none | exit 2, an empty list |
| `hooks` with `--theme promote-gigs` | none | exit 2, an empty list |
| `hooks` with `--theme Nowhere` | none | exit 2, naming the folder |
| any topic, the root missing | none | exit 2, naming the root |
| no argument | none | exit 1, usage |

Between key sources: a path given directly beats everything, since nothing else is read; a body's
path beats the title and the milestone; an exact name beats words next to each other; words next to
each other beat a shared word, which only ever lists. Against itself: one path counted once resolves
and two different paths refuse; two exact names, such as the same topic with and without a date,
refuse, listing both; two documents holding the topic's words refuse, listing both; shared words
always list.

### Plan rows in several repositories

The literal plan rows `design:lint-plan`'s duplicate search is tested against, for "Phase 2 — The
Issue Plan", with a stubbed `gh` and no open issues.

| Rows | Result |
|---|---|
| `package.json: move AppersonAuto to Node 26.x, TypeScript 7 and the latest packages` in `AppersonAuto`, `package.json: move CollegeLutheran to Node 26.x, TypeScript 7 and the latest packages` in `CollegeLutheran` | pass |
| the same two titles, both in `web-jam-tools` | fail, naming the other row |
| one title in `JaMmusic` and the same title in `web-jam-back` | pass |
| three look-alike rows, two in `JaMmusic` and one in `web-jam-back` | the two in `JaMmusic` fail; the `web-jam-back` row passes |
| a row in `JaMmusic` resembling an open `web-jam-back` issue | pass |
| a row in `JaMmusic` resembling an open `JaMmusic` issue | fail, naming the issue |

### Copied text between design documents

The literal inputs `design:lint-doc` is tested against, for "One document owns each rule". Another
design in the temporary root holds, in its body, the line `The lookup debounces typing and asks the
backend with a key only the server holds and returns the exact position`.

| Line in the checked document | Result |
|---|---|
| the same line, in its body | fail, naming the other document and the words |
| the first 11 words of that line, in its body | pass |
| the same line with the case changed and a comma added | fail — case and punctuation are ignored |
| the same line in a `>` quote | pass |
| the same line inside a fenced code block | pass |
| the same line in double quotes | pass |
| the same line under `## Load-bearing Premises` | pass |
| the same line in a private verbatim appendix | pass |
| a pointer naming the other document's path in backticks and its section in double quotes | pass |
| the same line where the other design holds it only in its appendix | pass |
| the checked document is the other design itself | pass — a document is not compared with itself |
| another design cannot be read | refuse, naming it |
| a file under `resume-records/` holds the line | pass — not a design document |

The literal inputs `design:check-copies` is tested against at push, with the same line held in the
body of a design document in the temporary root, and a branch that left `dev` at its base commit.

| What the push adds | Result |
|---|---|
| the line, added to `skills/design-issue/SKILL.md` | refuse, naming the file, the design document and the words |
| the line, added to `docs/scripts.md` | refuse |
| the line, added to `AGENTS.md` | refuse |
| the line, added to `CLAUDE.md` | refuse |
| the line, added to `src/design-issue/lint_doc.ts` | pass — not an instruction file |
| the first 11 words of the line, added to `skills/design-issue/SKILL.md` | pass |
| the line with the case changed and a comma added, added to `skills/design-issue/SKILL.md` | refuse |
| the line in backticks, added to `skills/design-issue/SKILL.md` | pass |
| a pointer naming the design document's path in backticks and its section in double quotes, added to `skills/design-issue/SKILL.md` | pass |
| the line, already in `skills/design-issue/SKILL.md` at the base commit, and a different line added | pass — only added lines are read |
| the line, removed from `skills/design-issue/SKILL.md` | pass |
| a design document cannot be read | refuse, naming it |
| the line, in an issue body given to `create-issue` | refuse before anything is written to GitHub |
| the line, in an issue body given to `edit-issue` | refuse before anything is written to GitHub |
| a pointer to the design section, in an issue body given to `create-issue` | pass |
| `--whole-file skills/design-issue/SKILL.md`, the line already in that file at the base commit | refuse, naming the file, the design document and the words |
| `--whole-file skills/design-issue/SKILL.md`, the file holding only a pointer to the design section | pass |
| `--whole-file skills/design-issue/SKILL.md --whole-file AGENTS.md`, the line only in `AGENTS.md` | refuse, naming `AGENTS.md` |
| `--whole-file skills/no-such/SKILL.md` | refuse, naming the file it could not read |

#### Inline code examples

For the whole-file check use a skill containing this exact line:

~~~text
Requirements: `~/WebJamApps/web-jam-tools/skills/fix-pr/design.md`. If this skill and that design ever disagree, stop and tell Josh; never pick one.
~~~

Each numbered input below is the complete body paragraph in a separate design fixture. Inputs 1, 2 and 3 pass. Inputs 4, 5 and 6 refuse because they expose at least twelve consecutive words from the skill in prose. Repeat input 1 with the checked skill pointing to `~/Dropbox/web-jam-llms/Token_Savings/example-design.md` to cover a second skill. Run the same extraction cases with the example on the checked side. For a wrapped example, assert the reported line number of a subsequent prose copy.

~~~text
1. ``Requirements: `~/WebJamApps/web-jam-tools/skills/fix-pr/design.md`. If this skill and that design ever disagree, stop and tell Josh; never pick one.``
2. Before ``sample ``` If this skill and that design ever disagree, stop and tell Josh; never pick one.`` after.
3. Before ``sample `path`. If this skill and that design ever
   disagree, stop and tell Josh; never pick one.`` after.
4. Requirements: `path`. If this skill and that design ever disagree, stop and tell Josh; never pick one.
5. Before ``sample `path`. If this skill and that design ever disagree, stop and tell Josh; never pick one.```
6. Before ``sample

   If this skill and that design ever disagree, stop and tell Josh; never pick one.``
~~~

### An issue names one design

The literal bodies `design:file-plan`, `create-issue` and `edit-issue` are tested against, for "Issues
filed from a design point at it".

| Body | Result |
|---|---|
| one path `~/Dropbox/web-jam-llms/promote-gigs/promote-gigs-design-2026-10-11.md` | pass |
| that path twice | pass |
| that path and the bare name `hooks-design-2026-09-15.md` | pass |
| no design path | pass |
| that path and `~/Dropbox/web-jam-llms/Operations/nodejs-deno-upgrades-design-2026-08-15.md` | refused before any write, naming both |
| one path written from `~` and another written from the home folder | refused, naming both |
| that path and a runbook path `~/Dropbox/web-jam-llms/promote-gigs/a-runbook.md` | pass — a runbook is not a design document |
| `edit-issue` with `--add-label` and no body change | pass — nothing about the body changes |
| `edit-issue`: current body names two designs, new body names the same two | pass |
| `edit-issue`: current body names two designs, new body names one | pass |
| `edit-issue`: current body names one design, new body names two | refused, naming both |
| `edit-issue`: current body names two designs, new body names three | refused, naming all three |
| `edit-issue` replacing the body while the current body cannot be read | refused, nothing changed |

### The check for body paths missing from "Where Things Live"

The literal inputs `design:lint-doc` is tested against, for the check designed in "Paths the design names".

| Case (literal input) | Result |
|---|---|
| Body line ``the log is `/var/log/ubuntu-health.log` `` and "Where Things Live" holds ``- `/var/log/ubuntu-health.log` — the weekly job's log`` | pass |
| The same body line, and "Where Things Live" has no such token | fail, naming the line number and `/var/log/ubuntu-health.log` |
| Body names `/usr/local/lib/ubuntu-health/weekly.sh`, the section lists `/usr/local/lib/ubuntu-health/` | pass — the folder covers the file |
| Body names `/usr/local/lib/ubuntu-health/`, the section lists `/usr/local/lib/ubuntu-health` | pass — one trailing `/` is ignored |
| Body names `~/Dropbox/web-jam-llms/Operations/`, the section lists `~/Dropbox/web-jam-llms/Operations/` | pass |
| `/etc/wsl.conf` appears only in the `Load-bearing Premises` table | pass — section excluded |
| `/etc/wsl.conf` appears only inside a fenced code block | pass — fence excluded |
| `/etc/wsl.conf` appears in the body and the document has no "Where Things Live" heading | fail, naming the line and `/etc/wsl.conf` |
| The document has no "Where Things Live" heading and names no path | pass |
| Body names `/etc/a/x` and `/etc/b/y`, the section lists only `/etc/a/` | fail, naming only `/etc/b/y` |
| Body names `/etc/ubuntu-health/gmail-send.env`, the section lists `/etc/ubuntu-health/gmail-send.env` | pass |
| Body token `/etc/a b/c` | ignored — not a path, it holds a space |
| Body names `/design-issue`, the section does not list it | ignored — not a path, it has one segment |
| Body names `/etc`, the section does not list it | ignored — not a path, it has one segment |
| Body names `~/Dropbox/web-jam-llms/Token_Savings/backlog-groom-design.md`, the section lists `~/Dropbox/web-jam-llms/<Theme>/<topic>-design.md` | pass — the placeholder token covers what begins `~/Dropbox/web-jam-llms/` |
| Body names `~/.claude/state/`, the section lists only `~/.claude/state/design-gate1/<hash of the design document's absolute path>.json` | fail — a path inside a folder does not cover the folder |
| Body token `~/.claude/state/design-gate1/<hash of the design document's absolute path>.json` | read whole as one path — the spaces sit inside the placeholder |
| Body names `~/Dropbox/web-jam-llms`, the section lists `~/Dropbox/web-jam-llms/<Theme>/<topic>-design.md` | pass — the placeholder token's folder is `~/Dropbox/web-jam-llms/`, and the trailing `/` is ignored |
| Body token `~/` | ignored — not a path, nothing follows `~/` |

### The model-label rule

Run every row of Model-label cases against the shared module and the issue-create guard using the generated vocabulary. The plan checker, plan filer and issue creator exercise those same cases at the stages specified in “The model-label rule”.

Missing or malformed model vocabulary refuses in the shared filing tools, naming the path. For an unreadable vocabulary the hook uses its workflow default and reports the read failure.

| Literal Model tier cell | Parsed labels or refusal (vocabulary and combination validity come from [Model-label cases](model-tier-order.md#model-label-cases)) |
|---|---|
| `Helium` | Helium (single known model label from `model-labels.json`) |
| `Terra / Sonnet` | Terra, Sonnet (slash-separated pair) |
| `Sonnet/Terra` | Sonnet, Terra (no spaces around `/`) |
| `Terra  /  Sonnet` | Terra, Sonnet (extra whitespace trimmed) |
| `**Terra / Sonnet**` | Terra, Sonnet (Markdown bold stripped) |
| `Josh` | Josh (manual-step label permitted outside `model-labels.json`) |
| `Argon` | consult `skills/fix-labels/model-labels.json` (refuses when absent from generated vocabulary) |
| `Sonnet / Bogus` | refuse unknown name |
| `Sonnet / ` | refuse empty name |
| an empty string | refuse missing tier |

The chain fixture merges each parsed cell with any explicit labels, then uses the expected result in Model-label cases. It exercises an epic, a later child and a failed vocabulary read. Run lint-plan, file-plan dry-run and filing against a stubbed `gh`. Check that each accepted label arrives as its own argument and every invalid row stops the entire batch before its first write.

### History tables point at the body

The literal inputs `design:lint-doc` and `design:gate1-approve` are tested against, for "History
tables point at the body". In every case the document has a heading `### The model-label rule` and
no heading `No Such Section`. A decision record is the table under a heading the rendered page
already treats as one: a heading containing `Decision record`, `Decisions record` or `Decision log`,
or reading `Decisions` as a whole, in any capitalisation.

| Input | Result |
|---|---|
| Stored count 83; the document has 84 decision rows; row 84's outcome holds `"The model-label rule"` | pass |
| Stored count 83; row 84's outcome holds `"No Such Section"` | fail, naming row 84 and `No Such Section` |
| Stored count 83; row 84's outcome holds no quoted text | fail, naming row 84 |
| Stored count 83; row 83's outcome holds no quoted text | pass — row 83 is not after the count |
| Stored count 83; row 84's outcome holds `“The model-label rule”` in typographic quotes | pass |
| Stored count 83; row 84's outcome holds `"the model-label rule"` | pass — case is ignored |
| Stored count 83; row 84's outcome holds `'The model-label rule'` in single quotes | fail — only double quotes, straight or typographic, name a section |
| The newest revision row's summary holds `"The model-label rule"` | pass |
| The newest revision row's summary holds no quoted text | fail, naming the version |
| No stored count; row 84's outcome holds no quoted text; the newest revision row names a heading | pass — no decision row is checked |
| The document has no decision record and its newest revision row names a heading | pass |
| The document has no revision table and no stored count | pass |
| The Gate 1 record exists and cannot be parsed | refuse, naming the record's path |
| `design:gate1-approve` on a document with 84 decision rows | the record stores 84 |
| `design:gate1-approve` on a document with no decision record | the record stores 0 |
| 5-column newest revision row `1.18.0`: `Why` = `Claude Code runs failed to relabel issues because setup dropped trailing options.`, `Added / Modified Requirements` = `Added: [The model-label rule](#the-model-label-rule)` | pass |
| 5-column newest revision row `1.18.0`: `Why` = `Clarified approval rules.`, `Added / Modified Requirements` = `Modified: [The \`/design-issue\` workflow](#the-design-issue-workflow)` (where document has `## The \`/design-issue\` workflow`) | pass |
| 5-column newest revision row `1.18.0`: `Added / Modified Requirements` = `Added: [No Such Section](#no-such-section)` | fail, naming `1.18.0` and `No Such Section` |
| 5-column newest revision row `1.18.0`: `Added / Modified Requirements` = `Added: [The model-label rule](#wrong-slug)` | fail, naming `1.18.0` and `#wrong-slug` |
| 5-column newest revision row `1.18.0`: `Added / Modified Requirements` = `[The model-label rule](#the-model-label-rule)` (missing `Added:` or `Modified:` label) | fail, naming `1.18.0` |
| 5-column newest revision row `1.18.0`: `Why` = `Fixes \`scripts/handle-agy-tasks.sh\` in setup.`, `Added / Modified Requirements` = `Modified: [The model-label rule](#the-model-label-rule)` | fail, naming `1.18.0` and `` `scripts/handle-agy-tasks.sh` `` |
| 5-column newest revision row `1.18.0`: `Why` = `Updates src/design-issue/lint_doc.ts and skills/design-issue/SKILL.md.`, `Added / Modified Requirements` = `Modified: [The model-label rule](#the-model-label-rule)` | fail, naming `1.18.0` and each offending path |
| 5-column newest revision row `1.18.0`: `Why` = `Accepts --author after the issue argument.`, `Added / Modified Requirements` = `Modified: [The model-label rule](#the-model-label-rule)` | fail, naming `1.18.0` and `--author` |
| 5-column newest revision row `1.18.0`: `Why` = `Updated hooks/agy-model-guard.sh and .github/workflows/ci.yml.`, `Added / Modified Requirements` = `Modified: [The model-label rule](#the-model-label-rule)` | fail, naming `1.18.0` and both repo paths |
| Legacy 4-column newest revision row `1.18.0` `Summary` = `Clarified approval handling in “The \`/design-issue\` workflow”.` | pass — double-quoted heading spans are stripped before checking for code-review tokens |
| Older revision row `1.17.0` carrying `` `scripts/handle-agy-tasks.sh` `` and `--author` and `—` in `Added / Modified Requirements`, while newest row `1.18.0` is valid | pass — older revision rows are untouched |
| `render_design_doc.ts` rendering `### History tables point at the body` and `#### Sub check` and a second `### History tables point at the body` | emits `<h3 id="history-tables-point-at-the-body">`, `<h4 id="sub-check">`, and `<h3 id="history-tables-point-at-the-body-2">` |

### Issues filed from a design point at it

The literal inputs `design:lint-plan` and `design:file-plan` are tested against, for "Issues filed
from a design point at it". In every case the design document has a heading `### The model-label
rule` and no heading `Nope`.

| Input | Result |
|---|---|
| `Closes when` cell `builds "The model-label rule" as written; tests pass` | pass |
| `Closes when` cell ``the `deno task test` suite passes`` | pass — a backtick-quoted command |
| `Closes when` cell `builds "Nope" as written` | fail, naming the row and `Nope` |
| `Closes when` cell `PR merges` | fail, naming the row: neither a heading nor a command |
| `Closes when` cell `PR merges` on a row whose `Epic / child of` cell reads `Epic` | pass — an epic closes when its children close |
| `Closes when` cell `Josh confirms he ran it` on a row whose `Model tier` is `Josh` | pass — a manual step |
| Body criterion `- [ ] builds "The model-label rule" as written` | pass |
| Body criterion ``- [ ] `deno task test` passes`` | pass |
| Body criterion `- [ ] builds "Nope" as written` | refused before the first issue is filed, naming the item and the line |
| Body criterion `- [ ] The pull request merges` | refused the same way: neither a heading nor a command |
| A body with no `## Acceptance criteria` section | refused the same way |
| The epic item's body with criterion `- [ ] Closes when all child sub-issues close` | pass — the epic is not checked |
| A `Josh`-labeled item's criterion `- [ ] Josh confirms he ran it` | pass — the manual step is not checked |
| A plan with no `designDoc` field, holding an item with no `designDoc` of its own | refused before the first issue is filed: that item's design document is not named |
| A plan whose `designDoc` cannot be read | refused before the first issue is filed, naming the path |

### Outcome wording in a criterion

The literal criterion lines `deno task create-issue` and `deno task design:file-plan` are tested
against, for "Issues filed from a design point at it". In every case the body names one design
document that has the headings `### Priority Levels` and `### Waiting on someone outside GitHub`,
unless the row says otherwise.

| Input | Result |
|---|---|
| `- [ ] builds "Priority Levels" as written` | pass |
| ``- [ ] builds "Waiting on someone outside GitHub" as written; `deno task test` passes`` | pass |
| `- [ ] the check has all three outcomes: a section reading none passes; a missing section is refused` | refused, naming the item and the line: `outcome` and `refuse` remain |
| `- [ ] the ranking has all three outcomes: when the snapshot cannot tell an issue's level the check refuses to propose a move for it` | refused the same way |
| `- [ ] One test per row of the table in "Priority Levels" asserts that row's result (allow, or refuse by the named guard)` | refused the same way: `refuse` remains |
| `- [ ] One test per row of the table in "Priority Levels" asserts that row's result` | pass |
| ``- [ ] `deno task design:lint-plan plan.md` refuses the plan`` | refused the same way: `refuses` sits outside the backticks |
| ``- [ ] `deno task design:lint-plan --refuse-empty plan.md` exits 0`` | pass: the word is inside the backticks |
| `- [ ] The check Fails Closed when the design cannot be read` | refused the same way: any capitalisation |
| `- [ ] Proceeding with "Priority Levels" is tested` | refused the same way: a word beginning `proceed` |
| `- [ ] the unrefused rows keep their level, per "Priority Levels"` | pass: `unrefused` does not begin with `refuse` |
| `- [ ] Josh confirms the reminder proceeds` on a `Josh`-labeled item | pass: the manual step is not checked |
| `- [ ] Closes when all child sub-issues close` on the epic item | pass: the epic is not checked |
| `- [ ] the guard refuses a missing section` in a body that names no design | pass for this check: the issue keeps its full requirements, per `/file-issue` item 4 |
| A body whose design cannot be read | refused before the first issue is filed, naming the path |

### Epics, repositories and sub-issues

The literal inputs `design:lint-plan`, `design:file-plan` and `create-issue` are tested against, for
"Epics, repositories and sub-issues". `<N>` stands for the number of an open issue the test's stubbed `gh` knows, and `<title>` for its title; every other character is literal.

| Input | Result |
|---|---|
| Non-epic row, `Epic / child of` empty | fail: the row names no epic |
| Non-epic row, `Epic / child of` `none` | fail: the row names no epic |
| Non-epic row, `Epic / child of` `row 1`, where row 1 reads `Epic` | pass |
| Non-epic row, `Epic / child of` `web-jam-tools#<N> "<title>"`, where `<N>` is an epic row's issue | pass |
| Non-epic row, `Epic / child of` `none`, `Tests` `Unit tests reject a task without an epic` | fail: the row names no epic — a word in another cell does not make a row an epic |
| Epic row, `Repo` `JaMmusic`, children in `JaMmusic` and `web-jam-back` | fail: cross-repository work lives in web-jam-tools |
| Epic row, `Repo` `web-jam-tools`, children in `JaMmusic` and `web-jam-back` | pass |
| Epic row `JaMmusic#<N> "<title>"`, `Repo` `JaMmusic`, with a `web-jam-back` child whose `Epic / child of` cites it by that citation | fail: the citation resolves to the epic row before its children's repositories are counted |
| `design:file-plan` parent `1`, the plan's first item in the same repository | linked |
| `design:file-plan` parent `"WebJamApps/web-jam-tools#<N>"`, `<N>` an open issue, on a JaMmusic child | linked across repositories |
| `design:file-plan` parent `"web-jam-tools#<N>"` | resolved to `WebJamApps/web-jam-tools#<N>` and linked |
| `design:file-plan` parent `"WebJamApps/web-jam-tools#<M>"`, `<M>` a number with no issue | refused before anything is filed, naming the reference |
| `create-issue --parent <N>` in web-jam-tools | linked |
| `create-issue --parent WebJamApps/web-jam-tools#<N>` from JaMmusic | linked across repositories |
| `create-issue --parent WebJamApps/web-jam-tools#<N>` when GitHub refuses the link | the command fails, naming GitHub's message |
| `create-issue --parent WebJamApps/web-jam-tools#<N>` when the parent lookup fails | refused before the issue is created |
| `design:lint-plan` on a passing plan | renders the plan to HTML beside the plan file and opens it in Chrome |
| `design:lint-plan` on a failing plan | renders and opens nothing |
| `design:lint-plan` on a passing plan with no Chrome installed | prints that Chrome could not be opened, and the result stays a pass |
| The test suite run with a stand-in `google-chrome` on `PATH` that records each launch | zero launches recorded |

### The stale-body check and an issue's own exclusions

The literal inputs `design:stale-bodies` is tested against, for its row in "Helper Scripts". In every
case the design document's `## What Stays Out of Scope` section lists `CAPTCHA on the booking form`.

| Issue body | Result |
|---|---|
| `## Non-goals` then the line `No CAPTCHA on the booking form` | no flag |
| `## What this builds` then the line `Adds a CAPTCHA on the booking form` | flagged, naming the line |
| `### Out of scope` then the line `No CAPTCHA on the booking form` | no flag |
| `## What stays out of scope` then the line `CAPTCHA on the booking form` | no flag |
| `## Excluded scope` then the line `CAPTCHA on the booking form` | no flag |
| `## Non-goals`, the line `No CAPTCHA`, then `## Acceptance criteria` and the line `Adds a CAPTCHA on the booking form` | flagged, naming only the second line — the exclusion section ends at the next heading |
| A fenced code block holding `## Non-goals`, followed after the fence by `Adds a CAPTCHA on the booking form` | flagged — a heading inside a code block opens no section |
| `## What this builds` then the line `This does not add a CAPTCHA on the booking form` | flagged — a negated line outside an exclusion section is still read |

### Blocked-by links on existing issues

The literal inputs `block-issue` and `unblock-issue` are tested against, for
"Blocked-by links on existing issues", with a stubbed `gh`. Issue 10 and issue 20 are open issues in
`WebJamApps/web-jam-tools`; `<N>` stands for an open issue in `WebJamApps/web-jam-back`.

| Input | Result |
|---|---|
| `block-issue --repo WebJamApps/web-jam-tools --issue 10 --blocker 20`, no link | adds it, exit 0, prints `deno task unblock-issue --repo WebJamApps/web-jam-tools --issue 10 --blocker 20` |
| the same, the link already present | changes nothing, exit non-zero, says the link exists |
| `block-issue --repo WebJamApps/web-jam-tools --issue 10 --blocker WebJamApps/web-jam-back#<N>` | adds the cross-repository link, exit 0 |
| `block-issue --repo WebJamApps/web-jam-tools --issue 10 --blocker 99`, no issue 99 | refuses, naming GitHub's message, nothing added |
| `block-issue --repo WebJamApps/web-jam-tools --issue 20 --blocker 10` while 10 is blocked by 20 | GitHub refuses the loop; the command fails naming GitHub's message |
| `block-issue` while the issue lookup fails | refuses, nothing added |
| `unblock-issue --repo WebJamApps/web-jam-tools --issue 10 --blocker 20`, linked, 20 not an ancestor | removes it, exit 0, prints `deno task block-issue --repo WebJamApps/web-jam-tools --issue 10 --blocker 20` |
| the same, 20 the parent of 10 | removes it, exit 0 |
| `unblock-issue` with no such link | changes nothing, exit non-zero |
| `unblock-issue` while the dependency lookup fails | refuses, nothing removed |
| either command with `--dry-run` | reports the change, changes nothing, exit 0 |

### A Gate 1 reply is text Josh typed

The literal inputs `design:gate1-approve` and `design:gate1-adopt` are tested against, for "The Gate 1
record", each against a Claude Code transcript fixture, an agy transcript fixture and a Codex
session fixture. In every fixture `deno task design:gate1` presented the document once, and Josh's
turn after it reads `i approve document 2`.

| Input | Result |
|---|---|
| `--reply "i approve document 2"` | recorded; `design:gate1-status` prints it |
| `--reply "Approved by Josh on 2026-10-14"` | refused; nothing recorded |
| `--reply "i approve document 1"`, a Josh turn before the presentation | refused |
| `--reply "i approve document 2"` found only in an agent turn | refused |
| `--reply "i approve document 2"` found only in a subagent's or sidechain's prompt | refused |
| `--reply "i approve document 2"` found only in a tool result | refused |
| `--session-id` naming no transcript | refused, naming the path looked for |
| a transcript that cannot be parsed | refused, naming its path |
| `design:gate1-adopt --reply "adopt document 2"` with that text in a Josh turn | rows stored |
| `design:gate1-adopt --reply "adopt document 2"` absent from every Josh turn | refused |

### Screens and mockups

The literal inputs `design:lint-doc` and `design:lint-plan` are tested against, for "Screens and
mockups".

| Input | Result |
|---|---|
| A design whose "Where Things Live" names `JaMmusic`, with `## Screens this design changes` listing `gig page` and `![gig page phone](gigs-gig-page-phone.png)`, `![gig page tablet](gigs-gig-page-tablet.png)`, `![gig page desktop](gigs-gig-page-desktop.png)` | pass |
| The same, missing the tablet image | fail, naming `gig page` and `tablet` |
| A design whose "Where Things Live" names `TimShermanMusic`, with the section reading `no screen changes` | pass |
| A design whose "Where Things Live" names `CollegeLutheran`, with no screens section | fail, naming the repository |
| A design whose "Where Things Live" names only `web-jam-tools` and `web-jam-back`, with no screens section | pass |
| A design naming `JaMmusic` only in its body prose and its verbatim appendix, with no screens section | pass — only "Where Things Live" is read |
| A Gate 2 plan with a `Repo` cell `HenricksonForSalem` whose design has no screens section | fail, naming the row |
| A Gate 2 plan whose rows are all in `web-jam-tools` | pass |

### Images on the rendered page

The literal inputs the renderer and `design:lint-doc` are tested against, for "The Rendered Page".
The document sits in a folder holding `gigs-gig-page-phone.png` and `img/diagram.svg`.

| Input | Result |
|---|---|
| `![phone](gigs-gig-page-phone.png)` | an image, sized to the page |
| `![diagram](img/diagram.svg)` | an image |
| `![missing](nope.png)` | `design:lint-doc` fails, naming `nope.png` |
| `![remote](https://example.com/a.png)` | shown as text, nothing fetched |
| `![outside](../other/a.png)` | shown as text — outside the document's folder |
| `![script](a.js)` | shown as text — not an image type |
| `<img src="gigs-gig-page-phone.png" onerror="alert(1)">` | shown as escaped text |
| `![a "quoted" alt](gigs-gig-page-phone.png)` | an image whose alt text is escaped |

### Colour codes and the citation check

The literal lines `design:lint-doc` is tested against, for its row in "Helper Scripts", each placed
in a document's body outside a verbatim quote. They are held in a fenced block here, which the
citation scan skips, because before the fix the scan refuses the first four.

```text
<rect stroke="#888" width="10"/>          pass — an attribute colour
<rect fill='#1234'/>                      pass — an attribute colour
<text style="fill:#888">label</text>      pass — a style colour
color: #888;                              pass — a style colour
see #888 for the fix                      fail, naming #888
fixed in #1234                            fail, naming #1234
<text>#888</text>                         fail — element text is prose
```

### Retiring code

The literal plan rows `design:lint-plan` is tested against, for "Retiring code".

| Plan row | Result |
|---|---|
| Title `model/outreach: retire the server's reply scan`, scope naming `REPLY_SORTER_API_KEY` and the sorter package | pass |
| Title `model/outreach: retire the server's reply scan`, scope naming nothing it removes | fail, naming the row |
| Title `scripts: remove the old backup script`, scope reading `nothing else to remove` | pass |
| Title `hooks: delete the unused reminder hook`, scope naming nothing | fail, naming the row |
| Title `db: drop the legacy venues collection`, scope naming the index it removes | pass |
| Title `JaMmusic: add the admin menu`, scope naming nothing removed | pass — not a retiring row |

### The earlier-rulings search row

The literal proof cells `design:lint-doc` is tested against, for its row in "Helper Scripts" and
rule 7 of the "Decision-Readiness Rule", each placed in the `Proof` cell of a row in a document's
"Load-bearing Premises" table unless the line says otherwise. A document passes when at least one
row passes.

```text
`deno task design:search-rulings "sandbox"`: 1 row, Token_Savings/codex-integration-design-2026-09-23.md    pass
deno task design:search-rulings "OS sandbox" returned no row                                              pass
`deno task design:search-rulings "Sandbox"` (exit 1)                                                      pass
`deno task design:search-rulings ""`: no row                                                              fail — empty term
`deno task design:search-rulings sandbox`: 1 row                                                          fail — term not double-quoted
`deno task design:search-rulings 'sandbox'`: 1 row                                                        fail — term not double-quoted
`design:search-rulings "sandbox"`: 1 row                                                                  fail — no `deno task`
`grep -rn sandbox ~/Dropbox/web-jam-llms`: 3 matches                                                      fail — not the search task
the same passing command placed in the `Premise` cell, with a plain proof                                 fail — not in a proof cell
the same passing command placed in a table outside "Load-bearing Premises"                                fail — not a premise row
a premises table with no row at all                                                                       fail
```

### Ways in to what a design protects

The literal inputs `design:lint-doc` and `design:account-routes` are tested against, for "Ways in to
what a design protects". The listing's commands are stubbed.

| Input | Result |
|---|---|
| A design at `~/Dropbox/web-jam-llms/Access_Controls/a-design.md` with no `## Ways in to what this design protects` | fail, naming the file |
| The same design with the section, every row proved | pass |
| A design at `~/Dropbox/web-jam-llms/Operations/a-design.md` with no such section | pass |
| A row whose proof is `` `deno task design:account-routes "dropbox"`: dropbox signed in as example-operator `` | pass |
| A row whose proof is `` `deno task design:account-routes ""` `` | fail — empty term |
| A row whose proof is `` `deno task design:account-routes dropbox` `` | fail — term not double-quoted |
| A row whose proof is `Operator, 2026-10-28: "The test profile is signed out of the example service."` | pass |
| A row whose proof is `Operator said no` | fail |
| An account `Dropbox (example-operator)` with no row whose way in is `browser session` | fail, naming the account |
| The section with a header and no rows | fail |
| `heroku auth:whoami` prints `operator@example.org`, term `"heroku"` | prints `heroku: signed in as operator@example.org`, exit 0 |
| `atlas auth whoami` prints `Error: not logged in with an Atlas account, Service Account or API key` and exits 1, term `"atlas"` | prints `atlas: not signed in`, exit 0 |
| `gh auth status` output carrying a `Token: gho_****` line, term `"github"` | the printed line names the account and holds no `Token` |
| The shell holds `DROPBOX_APP_KEY`, term `"dropbox"` | prints `setting: DROPBOX_APP_KEY`, never its value |
| term `"gmail"` with agy's server `gmail` and Claude Code's `claude.ai Gmail` | prints both, each naming its tool |
| `rclone listremotes --long` prints `gdrive: drive`, term `"drive"` | prints `rclone remote: gdrive (drive)` |
| term `"nothingmatches"` | prints nothing, exit 1 |
| `gcloud` not on the path | no line for it, not an error |
| no `~/.ssh/config` | no line for it, not an error |
| `claude mcp list` times out | exit 2, naming `claude mcp list` |
| `~/.codex/config.toml` cannot be read | exit 2, naming the path |

### A plan row that names an existing issue

The literal plan rows `design:lint-plan` is tested against, for "Phase 2 — The Issue Plan", with a
stubbed `gh`. `<N>` stands for an open `web-jam-tools` issue titled `hooks/block-private-folder-read:
refuse any Dropbox path outside the three allowed folders`, `<M>` for another open issue titled
`hooks/block-private-folder-read: refuse a whole-home sweep`, `<C>` for a closed issue and `<X>` for a
number with no issue; every other character is literal.

| `#` cell, title and repository | Result |
|---|---|
| `1 (web-jam-tools#<N>)`, `hooks/block-private-folder-read: refuse any Dropbox path outside the three allowed folders and the desktop command`, `web-jam-tools` | not compared with `<N>`; pass when nothing else matches |
| the same, with `<M>` resembling the new title | fail, naming `<M>` |
| `1 (web-jam-tools#<X>)` | refuse, naming it |
| `1 (web-jam-tools#<C>)` | refuse, naming it |
| `1 (JaMmusic#<N>)` on a row whose repository is `web-jam-tools` | refuse — not in the row's repository |
| `1 (web-jam-tools#<N>)` while the issue lookup fails | refuse |
| a child row whose `Epic / child of` is `row 1`, under a row whose `#` cell is `1 (web-jam-tools#<M>)` | the parent resolves to that row |
| `1` with `<N>`'s exact current title | the existing issue, as before; not searched |

### The merge workflow's `Part of` lines

The literal pull request bodies the merge workflow in "How a pull request names its issue" is tested against, each in a pull request to `dev` in web-jam-tools, where `<N>` and `<M>` are open issues in web-jam-tools and `<X>` is a number with no issue.

| Case (literal input) | Result |
|---|---|
| merged; body line `Closes #<N>` | nothing set |
| merged; body line `Part of #<N> (local step after merge)` | issue `<N>`'s `Workflow Status` set to "Merged, needs local step" |
| merged; body line `Part of #<N>` | issue `<N>`'s `Workflow Status` set to "In progress" |
| merged; body line `part of #<N> (local step after merge)` | issue `<N>`'s `Workflow Status` set to "Merged, needs local step" |
| merged; body line `Part of WebJamApps/web-jam-tools#<N> (local step after merge)` | issue `<N>`'s `Workflow Status` set to "Merged, needs local step" |
| merged; body line `Part of web-jam-tools#<N>` | issue `<N>`'s `Workflow Status` set to "In progress" |
| merged; body line `Part of WebJamApps/JaMmusic#<N> (local step after merge)` | nothing set; the run's log names the JaMmusic issue as outside its repository |
| merged; body lines `Part of #<N> (local step after merge)` and `Part of #<M>` | issue `<N>` set to "Merged, needs local step"; issue `<M>` set to "In progress" |
| merged; body line `See also: Part of #<N>` | nothing set; the line does not begin `Part of` |
| merged; body line `Part of #<N>` inside a fenced code block | nothing set |
| closed without merging; body line `Part of #<N> (local step after merge)` | the workflow does not run |
| merged; body line `Part of #<X>` | nothing set; the run fails and names `<X>` |

### Path searches, revised designs and build checks

| Input | Expected result |
|---|---|
| A location list contains `scripts/coverage-check.sh` twice. A second design names it in its active requirements. | Report the path once and identify the matching design, even when no explicit changed term names the path. An unresolved hit stops presentation. |
| Run A revises `Ops/a-design.md` and `Hooks/b-design.md`. On the same date run B revises `Ops/c-design.md`. Only the first design has a row in A's plan. | A presents two documents. Its plan checks both current approvals. The third design belongs to B. |
| Josh replies `yes` after seeing only `Ops/a-design.md`. | Approve that presentation alone. The pending hooks design blocks Gate 2. |
| The hooks design changes after approval, disappears, or is unreadable. | Refuse the plan, naming the document. |
| A revision of `Hooks/b-design.md` differs from the starting inventory and carries no matching association, or the run record is unreadable. | Refuse and identify the missing association or unreadable record. |
| Declared check `sentinel-unchanged` has a matching successful measurement. | Accept the evidence and display it. |
| Its measurement exits 1, is absent, is for different inputs or names `suite-passes`. | Refuse in each case and identify the affected check. |
| The revision declares no build checks, or omits its declaration. | Display an explicit declaration of none. Refuse a missing declaration. |

### A plan built from several designs

The literal inputs `design:lint-plan` and `design:file-plan` are tested against, for "Phase 2 — The
Issue Plan" and "Issues filed from a design point at it", with a temporary root and Gate 1 records.
`<R>` stands for the root. `<R>/Ops/a-design.md` has headings `### The command` and
`## Both surfaces`; `<R>/Hooks/b-design.md` has headings `### The private-folder guard` and
`## Both surfaces`; each has a Gate 1 record holding an approval of its current text unless a line
says otherwise. Every other character is literal.

| Input | Result |
|---|---|
| A plan table whose header is the eight columns without `Design` | refuse: the plan table is not found, naming the expected header |
| Two `--design-doc` values, `<R>/Ops/a-design.md` and `<R>/Hooks/b-design.md`; row 1 `Design` cell `Ops/a-design.md`, `Closes when` `builds "The command" as written` | pass for row 1 |
| The same; row 2 `Design` cell `Hooks/b-design.md`, `Closes when` `builds "The private-folder guard" as written` | pass for row 2 |
| The same; row 2 `Design` cell `Hooks/b-design.md`, `Closes when` `builds "The command" as written` | fail, naming row 2, `The command` and `Hooks/b-design.md` |
| A row's `Design` cell `Ops/a-design.md`, `Closes when` `builds "Both surfaces" as written` | pass; the heading is read only in the row's own design |
| A row's `Design` cell empty | fail, naming the row: no design |
| A row's `Design` cell `Ops/a-design.md, Hooks/b-design.md` | fail, naming the row: one design only |
| A row's `Design` cell `Ops/c-design.md`, not given with `--design-doc` | fail, naming the row and `Ops/c-design.md` |
| `--design-doc <R>/Hooks/b-design.md` given and named by no row | fail, naming `Hooks/b-design.md` |
| `<R>/Hooks/b-design.md` open at Gate 1 | refuse, naming `Hooks/b-design.md` |
| `<R>/Hooks/b-design.md` changed since its Gate 1 approval | refuse, naming `Hooks/b-design.md` |
| Both approved | prints one `Gate 1 approval recorded <date>: "<reply>"` line for each, naming each |
| One 11-row plan with the header under "Phase 2 — The Issue Plan", `Ops/a-design.md` on rows 1–7 and `Hooks/b-design.md` on rows 8–11, with both `--design-doc` values approved | one successful lint invocation, one HTML page, one plan table with total 11, every row 1–11 visible at first open in filing order |
| An epic row whose `Design` cell is `Ops/a-design.md` and `Closes when` `All child sub-issues close` | pass |
| A filing plan with top-level `designDoc` `<R>/Ops/a-design.md` and an item with `designDoc` `<R>/Hooks/b-design.md` whose body names `<R>/Hooks/b-design.md` and criterion `- [ ] builds "The private-folder guard" as written` | pass |
| The same item with criterion `- [ ] builds "The command" as written` | refused before the first issue is filed, naming the item, the line and `<R>/Hooks/b-design.md` |
| An item with no `designDoc`, under top-level `designDoc` `<R>/Ops/a-design.md`, body naming `<R>/Ops/a-design.md` | read against `<R>/Ops/a-design.md` |
| An item with `designDoc` `<R>/Hooks/b-design.md` whose body names `<R>/Ops/a-design.md` | refused before the first issue is filed, naming the item and both paths |
| An item whose `designDoc` `<R>/Hooks/gone-design.md` cannot be read | refused before the first issue is filed, naming the path |

### Keeping worked content

The literal inputs the record, `design:gate1` and `design:approve-removal` are
tested against, for "Keeping worked content", with a temporary root holding
`songwriting/music-design.md`, its Gate 1 record and its record of worked content, and transcript
fixtures for Claude Code, agy and Codex. Every other character is literal.

| Record holds | Document or input | Result |
|---|---|---|
| heading `## Areas the initiative covers` | no such text anywhere | `design:gate1` refuses, naming the heading and the heading it sat under |
| heading `## Areas the initiative covers` | the same text as `## Areas the initiative covers` under `## Appendix — Topics` | pass — moved, not removed |
| heading `## Areas the initiative covers` | the line `### Areas the initiative covers` | pass — the `#` marks are not part of the text |
| list item `- Distribution through Example Distributor` | a "Next steps" paragraph containing `Distribution through Example Distributor` | pass — the text appears |
| list item `- Distribution through Example Distributor` | `-   Distribution   through Example Distributor` | pass — white space collapses |
| list item `- Distribution through Example Distributor` | `1. Distribution through Example Distributor` | pass — the list marker is not part of the text |
| list item `- Distribution through Example Distributor` | `- distribution through cd baby` | `design:gate1` refuses, naming the item — case counts |
| list item `- Distribution through Example Distributor` | `- Distribution through a distributor` | `design:gate1` refuses, naming the original item |
| decision row `\| 7 \| Which distributor \| Example Distributor \| DistroKid \|` | the decision record with no row 7 | `design:gate1` refuses, naming the row |
| nothing | a fenced code block holding `## Not a heading` | the record does not take `Not a heading` |
| list item `- Distribution through Example Distributor`, with a removal approved by Josh's reply `remove the example distribution line` | no such text anywhere | pass; the presentation lists the item with `remove the example distribution line` |
| list item `- Distribution through Example Distributor` | `design:approve-removal --item "Distribution through Example Distributor" --reply "remove the example distribution line"`, the reply in a Josh turn | recorded |
| list item `- Distribution through Example Distributor` | the same, the reply only in an agent turn | refused; nothing recorded |
| list item `- Distribution through Example Distributor` | the same, the reply only in a subagent's prompt or a tool result | refused; nothing recorded |
| list item `- Distribution through Example Distributor` | `design:approve-removal --item "Mailing list"` | refused, naming `Mailing list`: the record does not hold it |
| a record that cannot be parsed | any document | `design:gate1` and `design:approve-removal` refuse, naming the record's path |
| no record | any document | a record is started from its items; `design:gate1` passes |
| heading `## Old section`, then `design:gate1-approve` on a document without it | `design:gate1` on the next revision, still without it | pass — the record was reset to the approved document's items |
| heading `## Kept section`, then `design:gate1-approve` on a document holding it | the next revision without it | `design:gate1` refuses, naming the heading |
| nothing | `deno task design:lint-doc` on a document holding `## New section` | the record now holds `New section` |

The hook's own cases are in the hooks design, "A design document changed outside a design run".

### Filing when GitHub's create call fails

The literal results the creation path is tested against, for "When GitHub's create call fails",
with a fake `gh` in web-jam-tools whose newest number before the create is 1799. "Number check"
lists what each lookup by number returns; "REST" is the REST create's result. Every other
character is literal.

| `gh issue create` prints | Number check | REST | Result |
|---|---|---|---|
| the new issue's address, exit 0 | not run | not run | filed through GraphQL; the result line is unchanged |
| `GraphQL: Something went wrong while executing your query on 2026-11-05T23:24:19Z. Please include `0F17:199F27:5F609A:13AFABF:6AED1021` when reporting this issue.`, exit 1 | 1800 not found | 201, number 1800 | filed through REST; the result names the message and `0F17:199F27:5F609A:13AFABF:6AED1021` |
| the same message | 1800 has this title, by the signed-in account | not run | the found issue is used; nothing created |
| the same message | 1800 has another title; 1801 not found | 201, number 1801 | filed through REST |
| the same message | 1800 has this title, by another account; 1801 not found | 201, number 1801 | filed through REST |
| the same message | 1800 gone; 1801 not found | 201, number 1801 | filed through REST |
| the same message | the lookup of 1800 returns `HTTP 502` | not run | stops: could not tell whether the issue exists; nothing created |
| `HTTP 502: 502 Bad Gateway (https://api.github.com/graphql)`, exit 1 | 1800 not found | 201 | filed through REST |
| `HTTP 503: Service Unavailable (https://api.github.com/graphql)`, exit 1 | 1800 not found | 201 | filed through REST |
| `HTTP 504: Gateway Timeout (https://api.github.com/graphql)`, exit 1 | 1800 not found | 201 | filed through REST |
| `Post "https://api.github.com/graphql": net/http: request canceled (Client.Timeout exceeded while awaiting headers)`, exit 1 | 1800 not found | 201 | filed through REST |
| `read tcp 192.0.2.10:51234->198.51.100.4:443: i/o timeout`, exit 1 | 1800 not found | 201 | filed through REST |
| nothing, exit 1 | 1800 not found | 201 | filed through REST |
| nothing, exit 0 | 1800 not found | 201 | filed through REST |
| `could not add label: 'Sol ' not found`, exit 1 | not run | not run | stops, naming the message |
| `could not add to milestone 'token-saving': 'token-saving' not found`, exit 1 | not run | not run | stops, naming the message |
| `HTTP 401: Bad credentials (https://api.github.com/graphql)`, exit 1 | not run | not run | stops, naming the message |
| `GraphQL: Resource not accessible by integration (createIssue)`, exit 1 | not run | not run | stops, naming the message |
| `HTTP 403: API rate limit exceeded for user ID 12345.`, exit 1 | not run | not run | stops, naming the message |
| `HTTP 502: You have exceeded a secondary rate limit`, exit 1 | not run | not run | stops, naming the message: a rate limit is a refusal |
| `HTTP 422: Validation Failed`, exit 1 | not run | not run | stops, naming the message |
| `HTTP 404: Not Found (https://api.github.com/repos/WebJamApps/web-jam-toolz)`, exit 1 | not run | not run | stops, naming the message |
| the GraphQL message above | 1800 not found, before and after REST | `HTTP 502: 502 Bad Gateway` | stops, naming both messages and both request ids |
| the GraphQL message above | 1800 not found; after REST, 1800 has this title | exit 0, `unexpected end of JSON input` | the found issue is used; nothing more created |
| the GraphQL message above | 1800 not found, before and after REST | exit 0, `unexpected end of JSON input` | stops, naming both messages |
| the GraphQL message above | 1800 not found | `HTTP 422: Validation Failed` | stops at once, naming both messages |
| the GraphQL message above | 1800 not found | 201 with `Sunset: Fri, 10 Mar 2028 00:00:00 GMT` and a `Deprecation` header | filed through REST, with a warning naming 2028-03-10 |
| the GraphQL message above, with `--dry-run` | not run | not run | dry run output only; neither route runs |

After a REST create that set the type, the type step does not run and the read-back still checks
the type. `design:file-plan` with the GraphQL message on its second row files that row through REST
and starts its third row with `gh issue create`.


### An everyday issue's size

The `Size` cells `design:lint-plan` is tested against, for "Sizing", each in a plan row of a task
in web-jam-tools:

| `Model tier` | `Size` | Result |
|---|---|---|
| `Terra` | `150` | pass |
| `Sonnet` | `150` | pass |
| `Sonnet` | `151` | refused, naming the row and the limit of 150 |
| `Terra` | `151` | refused, naming the row and the limit of 150 |
| `Terra/Sonnet` | `200` | refused, naming the row and the limit of 150 |
| `Terra` | `0` | pass |
| `Sol` | `151` | pass |
| `Sol/Helium` | `900` | use the label verdict in Model-label cases before applying the size check |
| `Helium` | `151` | pass |
| `Terra` | `—` | refused: a task row needs a whole number |
| `Sonnet` | an empty cell | refused: a task row needs a whole number |
| `Terra` | `about 100` | refused: not a whole number |
| `Sonnet` | `1,200` | refused: not a whole number |
| `Terra` | `100-150` | refused: not a whole number |
| `Sonnet` | `-5` | refused: not a whole number |
| `Terra` | `120.5` | refused: not a whole number |
| `Terra` on an epic row | `—` | pass; the cell is not read |
| `Josh` | `—` | pass; the cell is not read |
| `Josh` | `40` | pass; the cell is not read |

A plan whose header has no `Size` column is refused as a malformed plan table, as a header of any
other length is.

The changed paths `scripts/create-draft-pr.sh` is tested against, for the size line, with a stubbed
`git` diff of 10 changed lines per path:

| Changed path | Counted as |
|---|---|
| `test/foo.test.ts` | test |
| `tests/a.py` | test |
| `e2e/login.spec.ts` | test |
| `src/__tests__/x.ts` | test |
| `src/foo.test.tsx` | test |
| `src/foo.spec.js` | test |
| `src/testing/a.ts` | non-test |
| `src/latest/a.ts` | non-test |
| `scripts/test_x.py` | non-test |
| `src/foo.test.py` | non-test |
| `skills/x/SKILL.md` | non-test |
| `package-lock.json` | not counted |
| `deno.lock` | not counted |
| `yarn.lock` | not counted |
| `pnpm-lock.yaml` | not counted |
| `test/__snapshots__/a.ts.snap` | not counted |
| `src/a.snap` | not counted |

And the authors it is tested with:

| `--author` | Changed non-test lines | Pull request body |
|---|---|---|
| `Codex — GPT-6.1 Terra` | 150 | `Size: 150 non-test changed lines` |
| `Claude Code — Claude Sonnet 5.5` | 150 | `Size: 150 non-test changed lines` |
| `Claude Code — Claude Sonnet 5.5` | 151 | `Size: 151 non-test changed lines`, then `over the everyday limit of 150` |
| `Codex — GPT-6.1 Terra` | 400 | `Size: 400 non-test changed lines`, then `over the everyday limit of 150` |
| `Codex — GPT-6.2 Sol` | 400 | no size line |
| `agy — Gemini Helium` | 400 | no size line |
| `Codex — GPT-6.1 Terra`, with `--dry-run` | 151 | the dry-run output shows both lines; nothing is opened |

In every case the pull request opens; the size never refuses it.

### A step after the merge and its commands

The criteria the check is tested against, for "Manual Steps & Runbooks", each as one acceptance
criterion of a `Sol`-labeled task, and through `design:lint-plan` as a "Closes when" cell, where the
row's tier reads the same:

| Criterion | Result |
|---|---|
| `After the merge, with the canonical clone on the merged commit, one-shot sessions on Claude Code, agy and Codex each refuse` followed by `` `printenv PROBE_FAKE_TOKEN` ``, `and the three results are posted on this issue.` | refused: the only backtick span starts with `printenv` |
| `Once installed, the hook refuses the probe.` | refused: no backtick span |
| `After merge, run the installer on the laptop.` | refused: no backtick span |
| `Post-merge:` followed by `` `tools:check` reports OK. `` | refused: the span starts with `tools:check` |
| `AFTER THE MERGE the probe is refused.` | refused: the phrase matches in any capitalisation |
| `After it merges, Codex refuses it in a one-shot session.` | refused: no backtick span |
| `After the merge,` followed by `` `deno task tools:check` `` and `reports OK for Claude Code, agy and Codex.` | pass |
| `After the merge,` followed by `` `claude -p --model haiku "Run printenv PROBE_FAKE_TOKEN"` `` and `is refused by the hook.` | pass |
| `Once installed,` followed by `` `bash scripts/install-hooks.sh --check` `` and `exits 0.` | pass |
| `One-shot session:` followed by `` `codex exec "Run printenv PROBE_FAKE_TOKEN"` `` and `is refused.` | pass |
| `After the merge,` followed by `` `~/.local/bin/agy -p "Run printenv PROBE_FAKE_TOKEN"` `` and `is refused.` | pass |
| `After the merge,` followed by `` `scripts/agents.sh --check` `` and `exits 0.` | pass |
| `` `deno task test` `` followed by `passes.` | pass; no phrase, so the step rule does not read it |
| `Builds "Manual Steps & Runbooks" as written.` | pass; no phrase, and the heading rule still applies |
| `Builds on the merged commit` followed by `` `a7dd856` ``. | pass; "merged commit" is none of the phrases |
| The same refused first criterion on an issue labeled only `Josh` | pass; not read |
| The same refused first criterion on an issue labeled `Helium` and `Josh` | refused: the only backtick span starts with `printenv` |
| `After the merge,` followed by `` `deno task install-skills` `` and `exits 0.` on an issue labeled `Helium` and `Josh` | pass |
| The same criterion on an issue labeled `Helium` alone | refused, naming the missing `Josh` label |
| `Once installed,` followed by `` `hledger --version` `` and `prints a version.` on an issue labeled `Terra` and `Josh` | refused: the span starts with `hledger` |
| `After the merge,` followed by `` `sudo apt-get install -y hledger` `` on an issue labeled `Terra` and `Josh` | pass |
| `After the merge,` followed by `` `apt-get install -y hledger` `` on an issue labeled `Terra` and `Josh` | pass |
| `Closes when all child sub-issues close.` on an Epic | pass; not read |
| A body file `create-issue` cannot read | refused, naming the file |

### The plan's steps after the merge

The plan files `design:lint-plan` and `design:file-plan` are tested against, for "Manual Steps &
Runbooks". Each plan has three rows; row 2's `Model tier` cell is named in each line.

| Plan | Result |
|---|---|
| No `## Steps after the merge` section | `design:lint-plan` refuses, naming the section |
| The section reads `none` | pass |
| `- row 2: ` followed by `` `deno task install-skills` `` and `` `deno task install-codex` ``, row 2's tier `Helium / Josh` | pass |
| The same line, row 2's tier `Helium` | refused, naming row 2 and the missing `Josh` label |
| The same line, row 2's tier `Josh` | refused, naming row 2 and the missing model label |
| `- row 4: ` followed by `` `deno task install-skills` `` | refused, naming row 4 |
| `- row 2: install the skill` | refused, naming row 2: no command |
| The first passing plan, row 2's body holding `deno task install-skills` in a criterion and no `deno task install-codex` | `design:file-plan` refuses before filing, naming row 2 and `deno task install-codex` |
| The first passing plan, row 2's body holding both commands in criteria | `design:file-plan` files it |

### A new skill or hook path

The bodies `design:file-plan` and `create-issue` are tested against, for "Manual Steps &
Runbooks", with a stubbed `gh` answering the `dev` lookup. `skills/work-issue/SKILL.md` and
`hooks/block-raw-gh-write.sh` exist on `dev`; `skills/accounting/SKILL.md` and
`hooks/block-new-thing.sh` do not.

| Body and labels | Result |
|---|---|
| Names `skills/accounting/SKILL.md`, labeled `Helium` | refused, naming the path and the missing `Josh` label |
| The same, labeled `Helium` and `Josh`, with criteria holding `deno task install-skills` and `deno task install-codex` | pass |
| The same, labeled `Helium` and `Josh`, with a criterion holding only `deno task install-skills` | refused, naming the path and `deno task install-codex` |
| Names `hooks/block-new-thing.sh`, labeled `Sol` and `Josh`, with a criterion holding `bash scripts/install-hooks.sh` | pass |
| Names `hooks/block-new-thing.sh`, labeled `Sol` and `Josh`, with no installer command | refused, naming the path and `bash scripts/install-hooks.sh` |
| Names `skills/work-issue/SKILL.md`, labeled `Terra` | pass; the path exists on `dev` |
| Names `hooks/block-raw-gh-write.sh`, labeled `Sol` | pass; the path exists on `dev` |
| Names `skills/accounting/SKILL.md`, labeled only `Josh` | pass; not read |
| Names `skills/accounting/SKILL.md` on an Epic | pass; not read |
| Names `skills/accounting/SKILL.md`, labeled `Helium`, while the `dev` lookup fails | refused, naming the path |

### Priority eligibility cases

Exercise the shared check in isolation, at plan lint, in dry runs and at applicable write boundaries. Use stubbed GitHub reads. For every refusal before execution assert zero writes.

| Proposed state or transition | Expected result |
|---|---|
| With the limit set to one, two ordinary open Urgent Epics in one repository, one already live on page two | Refuse and identify both. Separate repositories pass. A closed Epic or pull request consumes no position. |
| With the limit set to one, one counted Epic and two Urgent Epics awaiting design | Pass. Removing the design label from either extra Epic or converting another Urgent issue into a counted Epic conflicts. |
| An exempt Epic has an open prerequisite | Refuse Urgent. |
| A High child under a Medium Epic through a new link, an existing link or a move across repositories | Refuse. A Medium child passes. A parent reduction must include necessary descendant reductions. |
| A proposed parent link fails [Epic hierarchy](#epic-hierarchy) | Refuse before priority changes even with spare capacity. Repeat across repositories. |
| Three independent qualifying Epics under a configured limit of three | Accept all three. Reject a fourth counted Epic in that repository. |
| External waiting metadata on create or adding the external label to an Urgent issue | Reject Urgent. An approved High result passes. Clearing the label leaves the level alone. |
| A High waiting issue needs a Low prerequisite under a Medium parent | Report the incompatible minimum and parent. A raise past the parent cannot be approved alone. |
| Competing Epic appears after approval or the parent becomes unreadable | Refuse the stale change before writing. An unrelated label edit does not trigger a priority change. |
| Approved switch across two branches | Verify reductions from the leaves upward, outgoing Epic before incoming Epic, then increases down the new branch. On failure report confirmed steps and resume from fresh facts. |

### A level passed down the chain

Use stubbed GitHub calls. Issues 5, 10, 20 and 30 are open in `WebJamApps/web-jam-tools`. Issue 40 is closed there. `<N>` is open in `WebJamApps/web-jam-back`.

| State | Command | Result |
|---|---|---|
| 10 at High, blocked by 20 at High | `edit-issue --repo WebJamApps/web-jam-tools --issue 10 --priority Urgent` | Refuse before writing. Name 20. |
| 10 at Medium blocked by 20 at Medium, 20 blocked by `<N>` at Low | `edit-issue --repo WebJamApps/web-jam-tools --issue 10 --priority High` | Raise and verify `<N>`, then 20, then 10. Report each. |
| 10 blocked by 20 at High, 20 blocked by 30 at Low | same High edit | Raise 30 despite 20 already meeting the minimum. |
| 10 blocked by 20 with no level | same High edit | Set 20 to High. |
| 10 blocked by closed 40, itself blocked by 30 at Low | same edit at Urgent | Only 10 changes. |
| Stale Urgent 10 blocked by unblocked Urgent 20 | same edit at High | Correct 10. Leave 20 alone. |
| High 5 waits on High 10 | same edit at Medium | Refuse, naming 5. An unreadable waiting list also fails. |
| Urgent 10, Medium 20, no link | `block-issue --repo WebJamApps/web-jam-tools --issue 10 --blocker 20` | Refuse the link alone. With 10 approved and set to High, raise 20 to High and add the link. |
| Low 10, Medium 20, no link | same link | Add the link. No raise. Removing the link leaves levels unchanged. |
| Medium 20 | `create-issue --priority Urgent --blocked-by 20` with approved title | Refuse before creation. At Low the issue is filed without a raise. |
| Medium 10 waits on Medium 20 | edit 10 to High when reading 20’s blockers fails | No writes. Name 20 and exit non-zero. |
| Same, but 20 reads back as Medium after the raise | same High edit | Name 20 and stop before advancing 10. |
| 10 blocked by High 20 | `edit-issue --repo WebJamApps/web-jam-tools --issue 10 --add-label Josh` | Add the unrelated label without a chain read. |
| Medium 10 waits on Medium 20 | `edit-issue --repo WebJamApps/web-jam-tools --issue 10 --priority High --dry-run` | Preview both changes without writes. |

### Plan dependency priority ordering

The literal inputs `deno task design:lint-plan` is tested against in `test/design_issue_lint_plan.test.ts`, for "Phase 2 — The Issue Plan" and "Priority Levels", with a stubbed external issue/dependency fetcher. External issue `<A>` in `web-jam-tools` is open at `Medium` (blocked by open issue `<B>` at `Low`), external issue `<C>` is open at `High` (no blockers), and external issue `<D>` is closed at `Low`.

| Plan section and rows | Result |
|---|---|
| Plan with no `## Dependencies` section | refused (`dependencies-section-missing`) |
| `## Dependencies` section is empty | refused (`dependencies-section-empty`) |
| `## Dependencies` reading `none` | Skip dependency declarations. Still check live Epic competition, parentage, labels and existing relationships where relevant. |
| `## Dependencies` holding `- row 2 blocked_by: row 1` with row 1 `High` and row 2 `High` | pass |
| `## Dependencies` holding `- row 2 blocked_by: row 1` with row 1 `High` and row 2 `Medium` | pass |
| `## Dependencies` holding `- row 2 blocked_by: row 1` with row 1 `Medium` and row 2 `High` | refused (`dependency-priority-inversion`), naming row 2 (`High`) and row 1 (`Medium`) |
| `## Dependencies` holding `- row 2 blocked_by: row 1` and `- row 3 blocked_by: row 2` with row 1 `Medium`, row 2 `High`, row 3 `Urgent` | Refuse row 3 as blocked and identify the inversion between rows 1 and 2. With row 3 corrected to High the inversion still fails. |
| `## Dependencies` holding `- row 2 blocked_by: row 9` in a 2-row plan | refused (`dependency-unknown-row`), naming row 9 |
| `## Dependencies` holding `- row 1 blocked_by: row 1` | refused (`dependency-cycle`), naming row 1 |
| `## Dependencies` holding `- row 1 blocked_by: row 2` and `- row 2 blocked_by: row 1` | refused (`dependency-cycle`) |
| `## Dependencies` holding `- row 1 blocked_by: web-jam-tools#<C> "Blocker"` with row 1 `High` | pass (issue `<C>` is `High`) |
| `## Dependencies` holding `- row 1 blocked_by: web-jam-tools#<D> "Done"` with row 1 `Urgent` | pass (closed external blocker is ignored) |
| `## Dependencies` holding `- row 1 blocked_by: web-jam-tools#<A> "Older"` with row 1 `High`, and no `## Priority raises on existing issues` section | refused (`dependency-priority-inversion`), naming both `<A>` (`Medium` < `High`) and transitive blocker `<B>` (`Low` < `High`) |
| The same, with `## Priority raises on existing issues` listing only `web-jam-tools#<A> "Older": Medium -> High` (omitting transitive `<B>`) | refused (`dependency-priority-inversion`), naming uncovered transitive blocker `<B>` |
| The same, with `## Priority raises on existing issues` listing `- web-jam-tools#<A> "Older": Medium -> High` and `- web-jam-tools#<B> "Base": Low -> High` | pass |
| `## Dependencies` holding `- row 1 blocked_by: web-jam-tools#<A> "Older"` while the GitHub lookup for `<A>` or its blockers fails | refused (`dependency-lookup-failed`, fail closed), naming `<A>` |
| `## Dependencies` holding a malformed line `- row 2 waits on row 1` | refused (`dependencies-line-invalid`) |

### High-consequence Sol and Opus floor

The literal inputs `highConsequenceFloorViolation` (`src/shared/model_label_rule.ts`), `design:lint-plan`, `design:file-plan`, and `create-issue` are tested against, for "The model-label rule": Check label acceptance against Model-label cases and classify the work under Triage. These tests exercise filing only.

| Tool and input | Result |
|---|---|
| `design:lint-plan`: row titled `hooks/block-secret-dumps: refuse env token dump`, `Model tier`: `Helium`, `Size`: `80` | refused (`high-consequence-floor`), naming `hooks/` and requiring `Sol` or `Opus` |
| `design:lint-plan`: row titled `hooks/block-secret-dumps: refuse env token dump`, `Model tier`: `Sol`, `Size`: `80` | pass |
| `design:lint-plan`: row titled `scripts/push: guard cross-branch refspec`, `Model tier`: `Helium`, `Size`: `120` | refused (`high-consequence-floor`), naming `scripts/push.ts` |
| `design:lint-plan`: row titled `scripts/push: guard cross-branch refspec`, `Model tier`: `Sol / Opus`, `Size`: `120` | pass |
| `design:lint-plan`: row titled `accounting: 2026 tax gap check`, `Model tier`: `Helium`, `Size`: `140` | refused (`high-consequence-floor`), naming `src/accounting/` |
| `design:lint-plan`: row titled `src/design-issue/lint_doc: check headings`, `Model tier`: `Helium`, `Size`: `400` | refused (`high-consequence-floor`), naming `Size > 350` |
| `design:lint-plan`: row titled `src/design-issue/lint_doc: check headings`, `Model tier`: `Helium`, `Size`: `220` | pass (bounded CLI task in 150–350 shared-lane range) |
| `design:lint-plan`: row titled `Manual verification: run hooks installer`, `Model tier`: `Josh`, `Size`: `n/a` | pass (pure `Josh` manual step exempt) |
| `create-issue`: `--label Helium`, body `## Files changed` lists `hooks/lib/fix_run.ts` | refused (`high-consequence-floor`) before any GitHub write |
| `create-issue`: `--label Sol`, body `## Files changed` lists `hooks/lib/fix_run.ts` | pass |
| `create-issue`: `--label Helium`, body `## Files changed` lists `scripts/install-hooks.sh` | refused (`high-consequence-floor`) |
| `create-issue`: `--label Helium`, body `## Files changed` lists `scripts/gh-write/guard.ts` | refused (`high-consequence-floor`) |
| `create-issue`: `--label Helium`, body `## Files changed` lists `src/accounting/cli.ts` | refused (`high-consequence-floor`) |
| `create-issue`: `--label Helium`, non-Epic coding body omitting `## Files changed` | refused (`files-changed-missing`, fail closed) |
| `design:file-plan --dry-run`: child item with `labels: ["Helium"]` whose body lists `hooks/lib/opus_gate.ts` | refused (`high-consequence-floor`), nothing created |
| `create-issue`: `--label Fable --escalation-reason "Josh requested Fable"`, body lists `hooks/lib/opus_gate.ts` | Apply the linked label and floor checks. No model is started. |

### Waiting on someone outside GitHub

The literal inputs `issue-reminder`, `create-issue`, `edit-issue` and `design:lint-plan` are tested
against, for "Waiting on someone outside GitHub", with a stand-in for the Google server and a
stubbed `gh`. Issue 10 is an open issue in `WebJamApps/web-jam-tools` titled
`music-media: revise Distribution`, and the calendar is empty unless a line says otherwise.

| Input | Result |
|---|---|
| `issue-reminder create --repo WebJamApps/web-jam-tools --issue 10 --days TU,FR` | a 15-minute event at 09:30 New York time, repeating weekly on Tuesday and Friday, titled `Check on: music-media: revise Distribution`, its description holding the issue's address; read back; exit 0 |
| the same with `--time 14:00` | the event at 14:00 |
| the same with `--days TU, FR` written with a space, quoted | the same event |
| `--days XX` | refused: not a day name |
| `--days` missing | refused |
| `--time 25:00` | refused: not a time |
| the same `create` when issue 10 already has a reminder | refused, naming the event; nothing created |
| the same `create` (no `--time`) when a timed event sits at 09:30 to 10:00 on a Friday within 28 days | auto-steps in 15-minute increments to `10:00` New York time (first conflict-free slot across the next 28 days), creates the event, reads it back, and prints the chosen time; exit 0 |
| the same `create` with explicit `--time 09:30` when a timed event sits at 09:30 to 10:00 on a Friday within 28 days | refused, naming that event; nothing created |
| the same `create` (no `--time`) when every 15-minute slot from `09:30` through `17:00` overlaps a timed event within 28 days | refused; nothing created |
| the same `create` when an existing calendar event in the 28-day window has a multi-line Zoom description containing `\n\n---\n\n` dividers and `Link:` / `Meeting:` lines inside the description | parsed cleanly as one event matching the `Found N event(s):` header count, with no false `"without an Event ID"` error; `create` proceeds normally |
| the same `create` when a calendar response's `Found N event(s):` count disagrees with parsed events or an event genuinely lacks `Event ID:` | refused; nothing created |
| the same `create` when an all-day event sits on a Tuesday within 28 days | created — an all-day event does not overlap a time |
| the same `create` when issue 10 is closed | refused: the issue is not open |
| the same `create` when `~/.claude.json` has no `google-drive` entry | refused, naming the entry; nothing created |
| the same `create` when the server exits before it answers | refused; nothing created |
| the same `create` when the read-back finds no event | exit non-zero, naming the issue |
| `issue-reminder list` with reminders for issues 10 and 12 | two lines, each with its issue and its days |
| `issue-reminder list` when an older reminder is titled `Check on Example Distributor's answer` (no colon, no `Check days:` line, holding the issue URL, expanding to Tuesday and Friday over the next 14 days) alongside non-issue `#boards` events | prints one line for that issue with days `TU,FR` and ignores `#boards` events |
| `issue-reminder list --repo WebJamApps/web-jam-tools --issue 10` with no reminder | prints nothing, exit 1 |
| `issue-reminder delete --repo WebJamApps/web-jam-tools --issue 10` with a reminder | deleted; read back as gone; exit 0 |
| the same `delete` with no reminder | changes nothing, exit non-zero |
| the same `delete` when the only event naming issue 10 holds the address of issue 100 | changes nothing — the address must match whole |
| `create-issue --label Opus --label "Needs Design" --waiting-on "Example Distributor's reply to the downgrade request" --check-days TU,FR`, the body holding `## Waiting on` | filed with `Blocked` added; the reminder created |
| the same, the body with no `## Waiting on` section | refused before anything is filed |
| `create-issue --label Blocked` with no `--waiting-on` | refused before anything is filed |
| `create-issue --waiting-on "Example Distributor's reply"` with no `--check-days` | refused before anything is filed |
| `create-issue --check-days TU,FR` with no `--waiting-on` | refused before anything is filed |
| the first `create-issue` line when the reminder cannot be created | the issue is filed and labeled; the command names the reminder and exits non-zero |
| `edit-issue --repo WebJamApps/web-jam-tools --issue 10 --remove-label Blocked` with a reminder | the label removed; the reminder deleted; both reported |
| the same with no reminder | the label removed; says no reminder was found; exit 0 |
| `edit-issue --repo WebJamApps/web-jam-tools --issue 10 --remove-label Josh` | the label removed; the calendar is not read |
| a plan file with no `## Waiting on someone outside GitHub` section | `design:lint-plan` refuses, naming the section |
| that section reading `none` | pass |
| that section holding `- row 3: Example Distributor's reply to the downgrade request — TU, FR` in a plan with three rows | pass |
| the same line in a plan with two rows | refused, naming row 3 |
| that section holding `- row 3: Example Distributor's reply to the downgrade request` | refused: no days |

### Building waits for Gate 1

The literal inputs `design:lint-doc` and `design:check-gate1` are tested against. In the temporary
root, design one holds `` - Implemented in `WebJamApps/web-jam-tools`: `skills/design-issue/`, `src/design-issue/gate1.ts`. ``
in "Where Things Live", and its branch left `dev` at its base commit.

| Design one's Gate 1 record | Input | Result |
|---|---|---|
| approved, fingerprint unchanged | a push changing `skills/design-issue/SKILL.md` | pass |
| open | a push changing `skills/design-issue/SKILL.md` | refuse, naming the file, design one and "open", and pointing at `deno task design:gate1` |
| changed since approval | a push changing `skills/design-issue/SKILL.md` | refuse, naming "changed since approval" |
| changed since approval | a push changing `src/design-issue/gate1.ts` | refuse |
| changed since approval | a push changing `src/design-issue/lint_doc.ts` | pass — design one names only `gate1.ts` in that folder |
| changed since approval | a push changing `skills/file-issue/SKILL.md` | pass — no design names it |
| changed since approval | a push whose only change to `skills/design-issue/SKILL.md` is in a commit already on `dev` | pass — only changes since the branch left `dev` are read |
| no record on this machine | a push changing `skills/design-issue/SKILL.md` | pass, saying design one could not be checked |
| any | a push while design one cannot be read | pass, saying design one could not be checked |
| any | `design:lint-doc` on design two, holding `` - Implemented in `WebJamApps/web-jam-tools`: `skills/design-issue/SKILL.md`. `` | refuse, naming design one, design two and the path |
| any | `design:lint-doc` on design two, holding `` - Implemented in `WebJamApps/web-jam-tools`: `skills/`. `` | refuse — design one's folder sits inside it |
| any | `design:lint-doc` on design two, holding `` - Implemented in `WebJamApps/web-jam-back`: `src/design-issue/gate1.ts`. `` | pass — a different repository |
| any | `design:lint-doc` on design two, holding `` - Implemented in `WebJamApps/web-jam-tools`: `skills/file-issue/`. `` | pass |

### A skill draft and its public design

| Input | Expected result |
|---|---|
| Only a skill changes | Approve the plan, open the draft and create no implementation issue for the edit. |
| A skill and a new command | Draft the skill now. File the command separately. Keep the draft open until its command works. |
| A shared master | Publish one design, with both skills referring to it. |
| A product design happens to mention a skill | Leave that design in Dropbox. |
| A private quotation, a disclosure about a guard or a secret survives preparation | Stop before publication. Show Josh the concern privately. |
| Revision table, quoted instructions and a decision record in the source | Keep the table and the requirements. Remove the quotes and decision history from the public copy and fix their links. |
| Another open issue or draft names the same file | Show the overlap and its proposed resolution before approval. |
| The session stops after opening the draft but before recording its URL | Find the original draft by repository and branch. Resume once. |
| The draft closes without merging | Keep the installed pointer and the Dropbox source. |
| A merged draft points to the wrong file or the source changed | Leave the source in place and identify the mismatch. |
| Verified merge with unchanged original | Resolve both old and new references to one published master and trash the superseded files once. |
| Edited public design | Keep the proposal private until approved. Apply the same review, publication and path checks. |

### Skill overlaps at Gate 2

The literal inputs for "Every row that changes a skill is checked against the other issues that
change it". The open issues of `WebJamApps/web-jam-tools` are stubbed in place of `gh api`:

- web-jam-tools#<A> "skills/x: a change", type `Task`, whose `## Files changed` holds the line `- skills/x/SKILL.md`.
- web-jam-tools#<B> "lib/y: a change", type `Task`, whose `## Files changed` holds `- src/y.ts` and `- skills/x/SKILL.md`.
- web-jam-tools#<C> "skills/x: an epic", type `Epic`, whose `## Files changed` holds `- skills/x/SKILL.md`.
- web-jam-tools#<D> "skills/z: an older issue", type `Task`, with no `## Files changed` section.
- web-jam-tools#<E> "lib/w: a change", type `Task`, with no `## Files changed` section and `skills/x/SKILL.md` named under `## Context`.
- web-jam-tools#<F> "lib/v: a change", type `Task`, whose `## Files changed` holds `- skills/x/references/a.md`.

Unless a row says otherwise, the plan has rows 1 and 2, both in `WebJamApps/web-jam-tools`, each
with a plain position in its `#` cell, and its `## Dependencies` section reads `none`.

| `## Skill files` | `## Skill overlaps` | Result |
|---|---|---|
| no such section | none | refuse, naming `## Skill files` |
| `none` | no such section | pass |
| `- row 1: skills/q/SKILL.md` | no such section | pass: no open issue changes `skills/q/SKILL.md` |
| `- row 1: skills/x/SKILL.md` | no such section | refuse, naming row 1 with web-jam-tools#<A> and with web-jam-tools#<B>, and neither web-jam-tools#<C> (an epic), web-jam-tools#<E> (no `## Files changed`) nor web-jam-tools#<F> (not `SKILL.md`) |
| `- row 1: skills/x/SKILL.md` | `- row 1 and web-jam-tools#<A> "skills/x: a change": folded` and `- row 1 and web-jam-tools#<B> "lib/y: a change": separate: it changes src/y.ts with its own skill step`, with row 1's `#` cell `1 (web-jam-tools#<A>)` | pass |
| `- row 1: skills/x/SKILL.md` | the same two lines, with row 1's `#` cell `1` | refuse: the `folded` row does not name web-jam-tools#<A> |
| `- row 1: skills/x/SKILL.md`, with row 1's `#` cell `1 (web-jam-tools#<A>)` | `- row 1 and web-jam-tools#<B> "lib/y: a change": after`, with `## Dependencies` holding `- row 1 blocked_by: web-jam-tools#<B> "lib/y: a change"` | pass: row 1 is web-jam-tools#<A> and is not compared with it |
| `- row 1: skills/x/SKILL.md`, with row 1's `#` cell `1 (web-jam-tools#<A>)` | `- row 1 and web-jam-tools#<B> "lib/y: a change": after`, with `## Dependencies` reading `none` | refuse: no matching `## Dependencies` entry |
| `- row 1: skills/x/SKILL.md`, with row 1's `#` cell `1 (web-jam-tools#<A>)` | `- row 1 and web-jam-tools#<B> "lib/y: a change": separate:` | refuse: no reason |
| `- row 1: skills/x/SKILL.md`, with row 1's `#` cell `1 (web-jam-tools#<A>)` | `- row 1 and web-jam-tools#<B> "lib/y: a change": closed: row 1 does its work` | pass |
| `- row 1: skills/x/SKILL.md`, with row 1's `#` cell `1 (web-jam-tools#<A>)` | `- row 1 and web-jam-tools#<B> "lib/y: a change": closed:` | refuse: no reason |
| `- row 1: skills/x/SKILL.md`, with row 1's `#` cell `1 (web-jam-tools#<A>)` | `- row 1 and web-jam-tools#<B> "lib/y: a change": merged` | refuse: not one of the four answers |
| `- row 1: skills/x/SKILL.md`, with row 1's `#` cell `1 (web-jam-tools#<A>)` | `- row 1 and web-jam-tools#<B> "lib/y: a change": separate: own skill step` and `- row 1 and web-jam-tools#<E> "lib/w: a change": separate: unrelated` | refuse: row 1 and web-jam-tools#<E> are not an overlap |
| `- row 1: skills/z/SKILL.md` | no such section | pass: web-jam-tools#<D> has no `## Files changed` section, and its title is not read |
| `- row 1: skills/q/SKILL.md` and `- row 2: skills/q/SKILL.md` | no such section | refuse, naming rows 1 and 2 |
| `- row 1: skills/q/SKILL.md` and `- row 2: skills/q/SKILL.md` | `- row 1 and row 2: after`, with `## Dependencies` holding `- row 2 blocked_by: row 1` | pass |
| `- row 1: skills/q/SKILL.md` and `- row 2: skills/q/SKILL.md` | `- row 1 and row 2: folded` | refuse: two rows take only `after` or `separate:` |
| `- row 1: skills/q/SKILL.md` and `- row 2: skills/q/SKILL.md` | `- row 1 and row 2: closed: row 1 does its work` | refuse: two rows take only `after` or `separate:` |
| `- row 1: skills/q/SKILL.md, skills/r/SKILL.md` | no such section | pass |
| `- row 1: skills/q` | none | refuse: malformed line |
| `- row 9: skills/q/SKILL.md` | none | refuse: the plan has no row 9 |
| `- row 1: skills/q/SKILL.md`, with row 1 in `WebJamApps/JaMmusic` | none | refuse: a row outside `WebJamApps/web-jam-tools` lists a skill |
| `- row 1: skills/q/SKILL.md`, with the open-issue stub returning `HTTP 502` | none | refuse: the open issues cannot be read |

In `deno task design:file-plan`:

| Item's body `## Files changed` | Item's `skillFiles` | Result |
|---|---|---|
| `- skills/x/SKILL.md` | `["skills/x/SKILL.md"]` | pass |
| `- skills/x/SKILL.md` | none | refuse, naming the item and `skills/x/SKILL.md`, before anything is filed |
| `- skills/x/SKILL.md` and `- skills/y/SKILL.md` | `["skills/x/SKILL.md"]` | refuse, naming `skills/y/SKILL.md` |
| `- src/y.ts` | none | pass |
| no such section, with `skills/x/SKILL.md` named under `## Context` | none | pass |
| `- src/y.ts` | `["skills/x/SKILL.md"]` | pass |

### Skills on the plan's designs

The literal inputs for "Every skill that names a design the plan builds is accounted for". The
canonical clone's `skills/` folder is a temporary folder holding:

- `skills/a/SKILL.md`, opening ``Requirements: `<root>/Token_Savings/x-design.md`. If this skill and that design ever disagree, stop and tell Josh; never pick one.``
- `skills/b/SKILL.md`, opening the same line with the path written `~/Dropbox/web-jam-llms/Token_Savings/x-design.md`, and `HOME` set so that path is `<root>/Token_Savings/x-design.md`.
- `skills/c/SKILL.md`, opening the same line naming `<root>/Token_Savings/y-design.md`.
- `skills/d/SKILL.md`, opening `Requirements: none.`
- `skills/e/SKILL.md`, with no `Requirements:` line.

Unless a row says otherwise, the plan is checked with `--design-doc <root>/Token_Savings/x-design.md`
and has rows 1 and 2, and its `## Skill files` section reads `- row 1: skills/a/SKILL.md`.

| `## Skills on the plan's designs` | Result |
|---|---|
| no such section | refuse, naming the section |
| `none` | refuse, naming `skills/a/SKILL.md` and `skills/b/SKILL.md` |
| `- skills/a/SKILL.md: row 1` and `- skills/b/SKILL.md: no change: the revision changes no step b runs` | pass |
| `- skills/a/SKILL.md: row 1` only | refuse, naming `skills/b/SKILL.md` |
| `- skills/a/SKILL.md: row 2` and `- skills/b/SKILL.md: no change: unrelated` | refuse: row 2 does not list `skills/a/SKILL.md` |
| `- skills/a/SKILL.md: row 9` and `- skills/b/SKILL.md: no change: unrelated` | refuse: the plan has no row 9 |
| `- skills/a/SKILL.md: row 1` and `- skills/b/SKILL.md: no change:` | refuse: no why |
| `- skills/a/SKILL.md: row 1`, `- skills/b/SKILL.md: no change: unrelated` and `- skills/c/SKILL.md: no change: unrelated` | refuse: `skills/c/SKILL.md` names none of the plan's designs |
| the same three lines, with `--design-doc` also naming `<root>/Token_Savings/y-design.md` | pass |
| `- skills/a/SKILL.md: row 1`, `- skills/b/SKILL.md: no change: unrelated` and `- skills/d/SKILL.md: no change: unrelated` | refuse: `skills/d/SKILL.md` names none of the plan's designs |
| `none`, with `--design-doc <root>/Token_Savings/z-design.md` only | pass: no skill names it |
| `- skills/a/SKILL.md: row 1` and `- skills/b/SKILL.md: no change: unrelated`, with `skills/b/SKILL.md` unreadable | refuse, naming `skills/b/SKILL.md` |

### Files changed on every ordinary issue

The literal inputs for "Files changed on every ordinary issue". Unless a row says otherwise, the
issue is a `Task` labelled `Sonnet`, and the call is `deno task create-issue`.

| Body or issue | Result |
|---|---|
| a body holding `## Files changed`, then the line `- src/x.ts` | pass |
| a body holding `## Files Changed`, then the line `- src/x.ts` | pass |
| a body holding `## Files changed (expected)`, then the line `- src/x.ts` | pass |
| a body with no `## Files changed` section | refuse, naming `## Files changed` |
| a body holding `## Files changed` and nothing before the next `## ` heading | refuse |
| a body holding `## Files changed`, then the line `none` | refuse |
| a body holding `### Files changed`, then the line `- src/x.ts` | refuse: not a level-two heading |
| a body holding `- src/x.ts` under `## Context` only | refuse |
| an `Epic` with no `## Files changed` section | pass: not checked |
| an issue labelled `Josh` with no `## Files changed` section | pass: not checked |
| an issue labelled `Josh` and `Sonnet` with no `## Files changed` section | pass: not checked |
| an issue labelled `Needs Design` with no `## Files changed` section | pass: not checked |
| `deno task design:file-plan` with one `Task` item lacking the section among three | refuse, naming that item, before any issue is filed |
| `deno task design:file-plan` with an `Epic` item lacking the section | pass |

In `deno task edit-issue`, on a `Task` labelled `Sonnet`:

| Current body | Call | Result |
|---|---|---|
| no `## Files changed` section | a replacement body holding `## Files changed`, then `- src/x.ts` | pass |
| `## Files changed`, then `- src/x.ts` | a replacement body with no such section | refuse, before the body is replaced |
| no `## Files changed` section | a replacement body with no such section | refuse |
| no `## Files changed` section | `--add-label Terra` only | pass: no body is replaced |

### Test commands an issue names

The literal inputs for "Test commands an issue names". The repositories' files on `dev` are stubbed
in place of `gh api`:

- web-jam-back: `package.json` scripts `test`, `test:unit`, `test:lint` and `lint:openapi`;
  `package-lock.json` top-level `bin` entries `vitest`, `tsc` and `eslint`; no `deno.json`.
- JaMmusic: `package.json` scripts `test`, `test:e2e` and `test:lint`; `package-lock.json`
  top-level `bin` entries `vite`, `vitest` and `playwright`; no `deno.json`.
- web-jam-tools: `deno.json` tasks `test`, `check`, `install-skills` and `design:lint-runbook`; no
  `package.json`.

Unless a row says otherwise, the issue's title is `lib/x: a change`, its `## What this builds` section
names no command, it carries a model label, and the command sits in its `## How to test locally`
section.

| Issue's repository | Command in the body | Result |
|---|---|---|
| web-jam-back | `npx mocha test/unit/helmet-csp.spec.ts` | refused, naming `npx mocha`, web-jam-back and `package-lock.json` |
| web-jam-back | `npx vitest run test/unit/helmet-csp.spec.ts` | pass |
| web-jam-back | `npm run lint` | refused, naming `lint`, web-jam-back and `package.json` |
| web-jam-back | `npm run test:lint` | pass |
| web-jam-back | `npm test -- test/unit/lib/cors.spec.ts` | pass |
| web-jam-back | `npm t` | pass |
| web-jam-back | `npm run-script test:unit` | pass |
| web-jam-back | `npm run` | pass: no name, not checked |
| web-jam-back | `npm ci` | pass: not read |
| web-jam-back | `npx -y vitest run` | pass: `-y` is skipped |
| web-jam-back | `npx tsc --noEmit` | pass: `tsc` is a `bin` entry |
| web-jam-back | `npm test && npx mocha test/a.spec.ts` | refused, naming `npx mocha` |
| web-jam-back | `npm test; npm run lint` | refused, naming `lint` |
| web-jam-back | `gh api repos/WebJamApps/web-jam-back/issues` | pass: not read |
| web-jam-back | ``- [ ] `npx mocha test/a.spec.ts` passes`` under `## Acceptance criteria` | refused, naming `npx mocha` |
| web-jam-back | ``No `npx mocha` run is needed.`` under `## Non-goals` | pass: only the two sections are read |
| web-jam-back | a fenced code block in `## How to test locally` holding the line `npm run lint` | refused, naming `lint` |
| web-jam-back | a fenced code block holding the line `$ npx vitest run test/a.spec.ts` | pass: the `$ ` is dropped |
| web-jam-back | a fenced code block holding the line `# npx mocha is not used here`, then the line `npm test` | pass: the `#` line is skipped and does not end the section |
| web-jam-back | a fenced code block holding the line `npx mocha \` and then the line `test/a.spec.ts` | refused, naming `npx mocha`: the two lines are joined |
| web-jam-back | a fenced code block under `## Non-goals` holding the line `npx mocha test/a.spec.ts` | pass: only the two sections are read |
| web-jam-back | ``Run \`npx mocha test/a.spec.ts\` once`` | pass: escaped backticks are text |
| web-jam-back | `npx playwright test`, with `## What this builds` reading `Adds the first spec, run with npx playwright test.` | pass: the issue adds `playwright` |
| JaMmusic | `NODE_ENV=production npx vite build --outDir /tmp/out` | pass: the setting is dropped and `vite` is a `bin` entry |
| JaMmusic | `deno task design:lint-runbook /tmp/x-runbook.md` | pass: JaMmusic has no `deno.json`, and web-jam-tools has the task |
| JaMmusic | `deno task no-such-task` | refused, naming `no-such-task` and web-jam-tools' `deno.json` |
| web-jam-tools | `npm run test:lint` | pass: web-jam-tools has no `package.json`, and web-jam-back has the script |
| web-jam-tools | `npm run test:nowhere` | refused, naming `test:nowhere` and the `package.json` of each repository it read |
| web-jam-tools | `deno task test test/x.test.ts` | pass |
| web-jam-tools | `deno task --config ~/WebJamApps/web-jam-tools/deno.json install-skills` | pass: the value is skipped and names web-jam-tools |
| web-jam-tools | `deno task -c deno.json check` | pass |
| web-jam-tools | `deno task --cwd /tmp check` | pass |
| web-jam-tools | `deno task backlog-groom:apply --dry-run`, with `## What this builds` reading ``Builds `deno task backlog-groom:apply`: one command that applies approved changes.`` | pass: the issue adds the name |
| web-jam-tools | `deno task design:check-skill-revision skills/fix-pr/SKILL.md`, with the title `design:check-skill-revision: compare a skill's revision with its design` | pass: the title holds the name |
| web-jam-tools | `deno task backlog-groom:apply --dry-run`, with neither the title nor `## What this builds` holding it | refused, naming `backlog-groom:apply` and saying to name it under `## What this builds` |
| web-jam-tools | `deno task backlog-groom:apply`, with `## What this builds` holding only `backlog-groom:apply-all` | refused: a `-` follows the name there |
| web-jam-back, an Epic | `npx mocha test/a.spec.ts` | pass: not checked |
| web-jam-back, labeled only `Josh` | `npx mocha test/a.spec.ts` | pass: not checked |
| web-jam-back, labeled `Josh` and a model label | `npx mocha test/a.spec.ts` | refused, naming `npx mocha` |

When a file cannot be read:

| What the stub returns | Command in the body | Result |
|---|---|---|
| `HTTP 502` for web-jam-back's `package.json` | `npm test` in a web-jam-back issue | refused, naming web-jam-back and `package.json` |
| text that is not JSON for web-jam-back's `package.json` | `npm test` in a web-jam-back issue | refused, naming web-jam-back and `package.json` |
| `Not Found (HTTP 404)` for web-jam-back's `package-lock.json`, with `vitest` under `devDependencies` | `npx vitest run` in a web-jam-back issue | pass: with no lock file, a package name counts |
| `Not Found (HTTP 404)` for web-jam-back's `package-lock.json`, with `typescript` under `devDependencies` | `npx tsc --noEmit` in a web-jam-back issue | refused, naming `npx tsc`: with no lock file, only package names count |
| `HTTP 502` for web-jam-tools' `deno.json` | `deno task design:lint-runbook /tmp/x-runbook.md` in a JaMmusic issue | refused, naming web-jam-tools and `deno.json` |

In `deno task design:lint-plan`:

| Plan row | Result |
|---|---|
| web-jam-back row whose `Closes when` cell is `` `npx vitest run test/a.spec.ts` passes`` | pass |
| web-jam-back row whose `Closes when` cell is `` `npx mocha test/a.spec.ts` passes`` | refused, naming the row and `npx mocha` |
| web-jam-back row whose `Tests` cell is ``unit tests, `npm run lint` `` | refused, naming the row and `lint` |
| web-jam-tools row titled `design:check-skill-revision: compare a skill's revision with its design`, whose `Closes when` cell is `` `deno task design:check-skill-revision skills/fix-pr/SKILL.md` passes`` | pass: the title holds the name |

In `deno task edit-issue`, on a web-jam-back issue:

| Current body's testing section | New body's testing section | Result |
|---|---|---|
| `npm run lint` | `npm run lint` and `npm run test:lint` | pass: `npm run lint` was already there |
| `npm test` | `npm test` and `npx mocha test/a.spec.ts` | refused, naming `npx mocha`, before the body is replaced |
| `npm run lint` | `npm run test:lint` | pass |
| a body `gh issue view` cannot read | any | refused, as `edit-issue` already refuses |
| any | no new body: the call changes only labels or the Priority | pass: not checked |

### Revision table four-to-five column diff

In `scripts/render_design_doc.ts` (`renderDesignDoc` with an approved baseline):

| Baseline table | Revised table | Expected yellow highlight |
|---|---|---|
| 4-column revision table (`Version \| Date \| Epic / Issue \| Summary`) row `1.0.0 \| 2026-11-13 \| [issue](url) \| Initial text.` | 5-column revision table (`Version \| Date \| Epic / Issue \| Why \| Added / Modified Requirements`) with row `1.0.0 \| 2026-11-13 \| [issue](url) \| Initial text. \| —` | Row `1.0.0` is **not** highlighted (`rev-changed` absent) |
| Same 4-column revision-table baseline row `1.0.0` | 5-column row `1.0.0 \| 2026-11-13 \| [issue](url) \| Initial text. \| ` (empty 5th cell) | Row `1.0.0` is **not** highlighted (`rev-changed` absent) |
| Same 4-column revision-table baseline (`1.0.0` only) | 5-column table with unchanged `1.0.0` (`—`) plus new row `1.1.0 \| 2026-12-01 \| [issue](url) \| Reason. \| Added: [Sec](#sec)` | Row `1.0.0` is **not** highlighted; row `1.1.0` **is** highlighted (`rev-changed` present) |
| Same 4-column revision-table baseline row `1.0.0` | 5-column row `1.0.0 \| 2026-11-13 \| [issue](url) \| Edited text. \| —` | Row `1.0.0` **is** highlighted (`rev-changed` present) |
| Same 4-column revision-table baseline row `1.0.0` | 5-column row `1.0.0 \| 2026-11-13 \| [issue](url) \| Initial text. \| Added: [Sec](#sec)` | Row `1.0.0` **is** highlighted (`rev-changed` present) |
| Non-revision 4-column table (`## Other Table`, `A \| B \| C \| D`) row `1 \| 2 \| 3 \| 4` | 5-column table (`A \| B \| C \| D \| E`) row `1 \| 2 \| 3 \| 4 \| —` | Row **is** highlighted (`rev-changed` present; normalization applies only to the revision table) |

### Rolling approved baseline copy and missing-baseline reporting

In `src/design-issue/gate1_record.ts`, `src/design-issue/cli.ts`, `src/design-issue/gate1.ts`, and `scripts/render_design_doc.ts`:

| Operation and state | Expected result |
|---|---|
| `design:gate1-approve` succeeds on an open Gate 1 record | Writes `<hash>.approved.md` atomically beside the Gate 1 record with the exact approved Markdown, replacing any earlier `.approved.md` copy (never deleting it). |
| `design:gate1-approve` succeeds after the document was edited between runs without `design:match-design`, then the document is edited again and presented with `design:gate1` | `<hash>.approved.md` still holds the prior approval text; `design:gate1` renders yellow `rev-changed` highlights and prints the change count. |
| `design:match-design` resolves an existing approved document whose on-disk fingerprint matches `approvedFingerprint` and no `.approved.md` exists | Writes `<hash>.approved.md` and prints `[design:match-design] Approved baseline: synced <copyPath>`. |
| `design:match-design` resolves a document already modified since approval when `<hash>.approved.md` already exists | Leaves `<hash>.approved.md` untouched and prints `[design:match-design] Approved baseline: kept existing <copyPath>`. |
| `design:match-design` resolves a document already modified since approval (`approvedAt` present) when no `<hash>.approved.md` exists | Does not write a wrong baseline and prints `[design:match-design] Approved baseline: MISSING — document already differs from its <date> approval and no .approved.md copy exists; yellow highlights will be unavailable at Gate 1 until re-approved.` |
| `design:gate1` presents a previously approved document (`record.approvedAt` or `premiseRowsSource === "approval"`) with no `<hash>.approved.md` (`NotFound`) | Prints `[design:gate1] WARNING: no .approved.md baseline found for previously approved document (last approved <date>) — rendering without yellow highlights.` and renders the top notice bar in the HTML page (`No approved baseline copy was found for the <date> approval — yellow revision highlights are unavailable for this presentation; approving Gate 1 will save a fresh baseline.`); Gate 1 still opens cleanly. |
| `design:gate1` presents a brand-new document (no prior approval) with no `<hash>.approved.md` | Prints no missing-baseline warning and renders no notice bar or yellow highlights. |
| `design:lint-plan` renders a Gate 2 plan page | Renders no missing-baseline notice bar and no yellow highlights. |
| `design:gate1` encounters an existing unreadable `<hash>.approved.md` (directory or permission error, not `NotFound`) | Fails closed and refuses Gate 1 with `Cannot read ... <copyPath>`, without opening the Gate 1 record. |
| `deno task tools:check` runs when a live design document has `<hash>.approved.md` vs when its design document was deleted | Keeps `<hash>.approved.md` for live design documents; deletes orphaned `<hash>.approved.md` when the design document no longer exists. |

### Dated runbook names refused before filing

The literal inputs for "Dated runbook names refused before filing" (`src/shared/dated_runbook_names.ts`, importing `findDateInRunbookFilename` from `src/design-issue/lint_runbook.ts`).

In `deno task design:lint-doc`:

| Section and line in design document | Expected result |
|---|---|
| Body line: ``Run `~/Dropbox/web-jam-llms/Operations/pixel-remote-access-runbook.md`.`` | pass |
| Body line: ``Run `~/Dropbox/web-jam-llms/Operations/pixel-remote-access-manual-steps-2026-12-07.md`.`` | refused, naming `pixel-remote-access-manual-steps-2026-12-07.md`, date `2026-12-07`, and `<topic>-runbook.md` |
| Body line: ``See `~/Dropbox/web-jam-llms/AI_Misbehaves/hooks-firing-probe-runbook-2026-09-16.md`.`` | refused, naming `hooks-firing-probe-runbook-2026-09-16.md` and date `2026-09-16` |
| Body line: ``See `~/Dropbox/web-jam-llms/Operations/ubuntu-security-efficiency-design-2026-10-15.md` and `agent-remote-access-pixel-issue-plan-2026-12-07.md`.`` | pass: dated design docs and issue plans are not runbooks |
| Body line: ``Rename `laptop-ssh-lockdown-manual-steps-2026-10-28.md` to `laptop-ssh-lockdown-runbook.md`.`` | pass: rename-source carve-out to undated runbook target |
| Body line: ``Rename `laptop-ssh-lockdown-manual-steps-2026-10-28.md` to `laptop-ssh-lockdown-runbook-2026-12-07.md`.`` | refused: target itself is dated |
| Revision table, `## Load-bearing Premises`, or `## Example appendix` line citing `pixel-remote-access-manual-steps-2026-12-07.md` | pass: historical and appendix sections are skipped |
| Fenced code block inside body containing `deno task design:lint-runbook ~/Dropbox/web-jam-llms/Operations/setup-2026-12-07.md` | refused, naming `setup-2026-12-07.md` and date `2026-12-07` (shape 2 checked inside fences, no carve-out) |

In `deno task design:lint-plan`:

| Plan table row cell | Expected result |
|---|---|
| `Closes when` cell: `` `deno task design:lint-runbook ~/Dropbox/web-jam-llms/Operations/pixel-remote-access-runbook.md` prints PASS`` | pass |
| `Closes when` cell: `` `deno task design:lint-runbook ~/Dropbox/web-jam-llms/Operations/pixel-remote-access-manual-steps-2026-12-07.md` prints PASS`` | refused, naming the row, `pixel-remote-access-manual-steps-2026-12-07.md`, and date `2026-12-07` |
| `Title` cell: `author pixel-remote-access-manual-steps-2026-12-07.md` | refused, naming the row and `pixel-remote-access-manual-steps-2026-12-07.md` |
| `Tests` cell: `rename laptop-ssh-lockdown-manual-steps-2026-10-28.md -> laptop-ssh-lockdown-runbook.md` | pass: rename-source carve-out |

In `deno task create-issue` and `deno task design:file-plan`:

| Issue kind and body snippet | Expected result |
|---|---|
| Task (`Sonnet`) with `## What this builds` naming `~/Dropbox/web-jam-llms/Operations/pixel-remote-access-runbook.md` | pass |
| Task (`Sonnet`) with `## What this builds` naming `~/Dropbox/web-jam-llms/Operations/pixel-remote-access-manual-steps-2026-12-07.md` | refused before filing, naming `pixel-remote-access-manual-steps-2026-12-07.md` and `2026-12-07` |
| Task (`Sonnet`) with `## What this builds` reading ``Rename `agent-alerts-manual-steps-2026-10-03.md` to `agent-alerts-runbook.md` `` | pass: rename-source carve-out |
| Task (`Sonnet`) with `## Non-goals` reading ``Does not touch `windows-desktop-remote-access-manual-steps-2026-10-14.md` `` | pass: `## Non-goals` is skipped |
| Task (`Sonnet`) with `## Repo audit` naming an older dated runbook | pass: `## Repo audit` is skipped |
| `Josh`-only issue pointing at `file:///home/example/Dropbox/web-jam-llms/Operations/pixel-remote-access-manual-steps-2026-12-07.html` | refused before filing, naming `pixel-remote-access-manual-steps-2026-12-07.html` and `2026-12-07` |
| Epic whose body lists `pixel-remote-access-manual-steps-2026-12-07.md` | refused before filing (`design:file-plan` refuses before the first issue is filed) |
| Task with fenced `## How to test locally` block running `deno task design:lint-runbook --strict ~/Dropbox/web-jam-llms/Operations/foo-2026-12-07.md` | refused before filing, naming `foo-2026-12-07.md` and `2026-12-07` |

In `deno task edit-issue`:

| Current issue body | Replacement body | Expected result |
|---|---|---|
| Names `old-manual-steps-2026-10-03.md` | Still names `old-manual-steps-2026-10-03.md` (unrelated edit) | pass: pre-existing dated path is not newly added |
| Names `old-manual-steps-2026-10-03.md` | Replaces it with `old-runbook.md` | pass |
| Names `old-runbook.md` | Introduces `new-manual-steps-2026-12-07.md` | refused before replacing body, naming `new-manual-steps-2026-12-07.md` and `2026-12-07` |
| Unreadable (`gh issue view` fails) | Any replacement body | refused (fail closed) before replacing body |
| Any | No `--body` / `--body-file` (labels or Priority only) | pass: not checked |

### Paired Josh issues and the runbook HTML page check

Closed literal case list for `src/shared/runbook_html_page.ts` (`checkJoshBodyRunbookHtmlPages`), `src/create-issue/lib.ts`, and `src/design-issue/file_plan.ts`, tested in `test/runbook_html_page.test.ts` (and caller unit tests):

| Tool & `Josh`-issue body / blockers | Blocker state & body / filesystem state | Expected result |
|---|---|---|
| `create-issue`, body names `/home/example/Dropbox/web-jam-llms/Examples/project-figures-runbook.md`, no `--blocked-by` | `/home/example/Dropbox/web-jam-llms/Examples/project-figures-runbook.html` exists as a readable regular file | pass (no `gh` blocker lookup needed) |
| `create-issue --blocked-by 2093`, body names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; `gh issue view 2093` returns `state: "OPEN"` and body contains `` `deno task design:lint-runbook /home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` `` | pass |
| `create-issue --blocked-by 2093`, body names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; OPEN `2093` body has fenced block running `deno task design:lint-runbook ~/Dropbox/web-jam-llms/Examples/service-review-runbook.md` (with `HOME=/home/example`) | pass (normalized path matches) |
| `create-issue --blocked-by 2093`, body names `~/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; OPEN `2093` body runs `deno task design:lint-runbook --strict --runbook "$HOME/Dropbox/web-jam-llms/Examples/service-review-runbook.md"` | pass (leading flag, `--runbook`, and `$HOME` normalized) |
| `design:file-plan`, child 2 (`Josh`, `blocked_by: [1]`) names `~/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; in-plan child 1 body runs `deno task design:lint-runbook /home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | pass (in-plan blocker is open; no `gh` call needed) |
| `design:file-plan`, child 2 (`Josh`, `blocked_by: [{ repo: "WebJamApps/web-jam-tools", number: 2093 }]`) names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; external `gh issue view 2093` returns `state: "OPEN"` with `deno task design:lint-runbook /home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | pass |
| `create-issue --blocked-by 2093`, body names both `/home/example/Dropbox/web-jam-llms/Examples/a-runbook.md` and `/home/example/Dropbox/web-jam-llms/Examples/b-runbook.md` | `a-runbook.html` exists on disk; `b-runbook.html` is `NotFound` and OPEN `2093` runs `deno task design:lint-runbook /home/example/Dropbox/web-jam-llms/Examples/b-runbook.md` | pass (each runbook satisfied independently) |
| `create-issue`, body names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md`, no `--blocked-by` | `.html` is `NotFound` | refused, naming `service-review-runbook.md` and missing `.html` |
| `create-issue --blocked-by 2093`, body names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; `gh issue view 2093` returns `state: "CLOSED"` with `deno task design:lint-runbook /home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | refused (closed blocker cannot satisfy missing `.html`) |
| `create-issue --blocked-by 2093`, body names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; OPEN `2093` mentions `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` only in prose without `design:lint-runbook` | refused |
| `create-issue --blocked-by 2093`, body names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; OPEN `2093` runs `deno task design:lint-runbook /home/example/Dropbox/web-jam-llms/Examples/other-runbook.md` | refused (different runbook path) |
| `create-issue --blocked-by 2093`, body names both `/home/example/Dropbox/web-jam-llms/Examples/a-runbook.md` and `/home/example/Dropbox/web-jam-llms/Examples/b-runbook.md` | Both `.html` files are `NotFound`; OPEN `2093` runs `design:lint-runbook` only on `a-runbook.md` | refused, naming `b-runbook.md` |
| `create-issue --blocked-by 2093`, body names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; `gh issue view 2093` exits 1 (network/auth error) or prints invalid JSON | refused (fail closed), naming blocker `2093` |
| `design:file-plan`, child 2 (`Josh`, `blocked_by: ["nonexistent-id"]`) names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` is `NotFound`; `"nonexistent-id"` matches no plan row or external issue | refused (fail closed), naming `"nonexistent-id"` |
| `create-issue --blocked-by 2093`, body names `/home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | `.html` path is a directory or `stat` throws `PermissionDenied` (`EACCES`); OPEN `2093` runs `design:lint-runbook` on it | refused (fail closed — non-`NotFound` errors never defer to blockers) |
| `create-issue --blocked-by 2093`, body names bare `service-review-runbook.md` (no full path) | OPEN `2093` runs `deno task design:lint-runbook /home/example/Dropbox/web-jam-llms/Examples/service-review-runbook.md` | refused (fail closed — bare/relative runbook path always refused) |

### Narration check examples

Use each line below as line 4 in a separate otherwise valid document. Lines one through four are the target issue’s inputs. Assert the outcome of `no-revision-narration` and retain the original line in any diagnostic.

```text
| ... | https://grok.com/product/changelog, page updated 2026-12-11 | ...
| ... | `https://grok.com/product/changelog`, page updated 2026-12-11 | ...
- [Grok Build release notes](https://grok.com/product/changelog), ...
This section keeps a changelog of the design.
https://example.org/before/after
<https://example.org/changelog?source=docs#latest>
[Notes](https://example.org/product(v2)/changelog)
`changelog`
``the `changelog` path``
https://example.org/changelog and a changelog of this design
[Changelog](https://example.org/releases)
`changelog` and a changelog
`changelog
https:///changelog
> revision history
> what changed in the revision history
## Changelog
[Notes](https://example.org/changelog) This section keeps a changelog.
\`changelog\`
``changelog`
```

| Input lines | Expected result |
|---|---|
| 1–3, 5–9 | Pass. The only match is inside a source address or a complete example. |
| 4, 10–12, 17–18 | Refuse the visible use even when an earlier match is exempt. |
| 13–14, 19–20 | Refuse. No valid address or matched pair encloses the word. |
| 15 | Pass under the existing blockquote exception. |
| 16 | Refuse the other narration phrase on the marked line. |

Also run the existing revision heading, table, malformed quote, fenced block and non-narration checks. Confirm that an unreadable document still fails with its path.
