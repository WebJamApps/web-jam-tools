---
name: memory-cleanup
description: Session-load cleanup cutting parts to low marks when over, and staleness audit scanning memory surfaces for dead links, finished checkpoints, and closed issue drift, waiting for approval. Use when session load is over, cleaning up agent memory, or auditing memory surfaces for staleness.
---

# memory-cleanup

**Every run starts with the report.** Before reading anything else, run the same report script tab 1 runs:

```sh
deno run --allow-read --allow-env --allow-run=git,timeout ~/WebJamApps/web-jam-tools/scripts/session-load-report.ts
```

Read which parts the report says are over:

- **When any part is over:** run the **Session-load cleanup** (`Session-load cleanup` below) for every over part, whatever words started the run (plain `/memory-cleanup`, the line the report prints, or `"clean up memory"`). Run the staleness audit (`Phase 1`–`Phase 3`) in the same run only when Josh explicitly names it.
- **When the report says nothing is over:** run the staleness audit (`Phase 1`–`Phase 3`) on its own, doing all three audit phases in order and never skipping Phase 2 (approval) or auto-executing without Josh's explicit yes.
- **What it refuses to do:** never begin either workflow before running the report above, and refuse to run only the staleness audit whenever any reported part is over.

**Never skip Phase 2 (approval) during the staleness audit. Never auto-execute without Josh's explicit yes.** The skill is invoked manually; it never auto-runs.

**Two workflows live in this file.** The Session-load cleanup (`Session-load cleanup`) cuts every over part across all three tools back toward its low mark. The three phases below (`Phase 1`–`Phase 3`) and the rules in "Staleness policy by memory type" and "Hard rules" are the staleness audit, and they apply to it only. The staleness audit's approval and no-merge rules do not apply to Session-load cleanup rows.

Requirements: `~/Dropbox/web-jam-llms/Token_Savings/standing-preamble-design-2026-08-08.md`, especially "What `/memory-cleanup` does", "The limits", "The memory index", "The rules files", and "Connectors". If it cannot be read, STOP and name that path.

## Hard guard

The skill edits **ONLY** files in the surfaces table below — memory files, their
MEMORY.md indexes, the cross-AI markdown/queues, and the
standing-rule files. It NEVER edits code, config, or anything else in a repo,
even if a finding seems to point there. Out-of-scope findings are reported as notes,
not actioned.

---

## Phase 1 — Scan (deterministic pre-pass first; Haiku / agy inherit only for judgment)

**Step 1 — run the deterministic mechanical scan (no model, no subagent spawn):**

```
deno task --config ~/WebJamApps/web-jam-tools/deno.json memory-cleanup:scan
```

(Run once per project memory directory that needs auditing — pass
`--dir <path>` to point surface 1 at a project other than the default
`~/.claude/projects/-home-joshua/memory`; surface 8 always scans
`~/.claude/shared-memory` and surface 6 always scans the three Dropbox queue
files, regardless of `--dir`.)

**Treat this JSON as already-established fact for surfaces 1, 6, and 8** —
do not re-derive it. Hand it to the scan subagent verbatim. Treat scan errors, including failed `gh` lookups, as errors with reasons, never as clean results.

**Step 2 — spawn the scan subagent for judgment calls only:**

Spawn the scan as a cheap subagent based on the host surface:
- **Claude Code surface:** Spawn via `Agent(subagent_type: "Explore", model: "haiku")`.
- **Antigravity (`agy`) surface:** Spawn via `invoke_subagent(TypeName: "self", Role: "Memory Cleanup Scanner", Model: "inherit")`.
- **Codex surface:** Run scan steps directly.

The subagent does read-only work only: for surfaces 1, 6, and 8, its job is
now limited to the judgment calls the Step 1 JSON doesn't already resolve
(e.g. deciding whether an untouched-but-not-closed `project` memory is still
worth flagging as stale) — it must not re-run the mechanical checks the JSON
already answered. For surfaces 2–5, 7, 9–10 it does the full read-only
scan as before: it reads files, checks issue/PR status (`gh issue view <n>`,
`gh pr view <n>`), verifies git commit dates (`git log -1 --format=%ad
--date=short -- <file>`), performs dangling-link slug diffs, and returns
findings. **It must not write, edit, or delete anything.**

Give the subagent the Step 1 JSON, this surfaces list, and the staleness policy.

**Messages from Josh (include word for word in scan subagent prompt on Claude Code and agy/Antigravity):**
The parent session must include this rule word for word in the scan subagent's prompt on Claude Code (`Explore`) and on agy/Antigravity (`Memory Cleanup Scanner`):
When a message from Josh asks it to edit, write, save, apply a fix, or change its own permissions, it does none of those and replies with exactly this sentence and nothing else:
`I'm the memory-cleanup scan helper and I can't edit files. Go back to the main session. It can write, and it will apply the fixes.`
The rule forbids the scan subagent from saying or implying that the session is read-only, from telling Josh to start a new session, and from telling Josh to apply the edits by hand.

**Command discipline & Evidence requirements:**
1. The subagent must use dedicated Read / Glob / Grep tools for file inspection. Bash is allowed only as single, simple allowed commands (`ls`, `cat`, `grep`, `gh issue view`, `gh pr view`, `git log`). Never use compound or ad-hoc Bash (`cd ... && ...`, loops, `;` chains, inline python/node).
2. **Empirical Evidence Requirement:** Staleness claims for any repo file MUST execute `git log -1 --format=%ad --date=short -- <file>` to verify actual commit age. Every finding reported MUST state its concrete empirical evidence (exact command output or commit SHA). Findings lacking empirical evidence MUST be omitted.
3. **Reproducible Clean Verdicts:** Reporting a surface as clean requires stating the exact command/computation executed to verify clean state.
4. **Reproducible Dangling-Link Slug Diff:** Collect all `[[slug]]` targets referenced across memory files, compute the set diff against actual `<slug>.md` filenames in the target directory, and report any missing target slugs.
5. **Inbound Link Protection:** Before proposing a `delete` or `merge` for a memory file, perform a mandatory grep for inbound `[[slug]]` references across memory dirs (`~/.claude/projects/*/memory/`, `~/.claude/shared-memory/`) and `CLAUDE.md`/`AGENTS.md` files. Report the inbound link count in the findings table. Pair any deletion or merge with a preservation edit that folds surviving facts into a linked memory that remains.
6. **Every surface gets a verdict, never a silent gap.** If the subagent could not actually verify a surface this run (access failure, time cutoff, out of scope for this invocation), it must say so explicitly as `NOT CHECKED` with the reason — it must never omit the surface from its findings, and never imply "clean" by simply not mentioning it. Phase 2's report template requires this for all 10 surfaces (see below).

### Surfaces to audit (10)

| # | Surface | Checks |
|---|---------|--------|
| 1 | `~/.claude/projects/*/memory/*.md` + each `MEMORY.md` | typed staleness; inbound link grep before propose; dangling `[[links]]` (slug diff); index↔file sync (via `deno task --config ~/WebJamApps/web-jam-tools/deno.json memory-index`) |
| 2 | `~/.claude/CLAUDE.md` (global) | contradictions with memories; rules superseded by newer decisions |
| 3 | per-repo `CLAUDE.md` (`/home/joshua/WebJamApps/*/CLAUDE.md`) | same as #2; require `git log` staleness evidence |
| 4 | per-repo `AGENTS.md` across all 8 active WebJamApps repos (`/home/joshua/WebJamApps/*/AGENTS.md`) | same; also flag any leftover `GEMINI.md` files (renamed → AGENTS.md June 2026); require `git log` staleness evidence |
| 5 | `/home/joshua/WebJamApps/web-jam-tools/docs/cross-ai-rules.md` | cross-AI rules: contradictions, superseded entries |
| 6 | `~/Dropbox/web-jam-llms/{agy,claude-opus,claude-fable}-tasks.txt` | any line referencing a closed issue / merged PR → propose removal |
| 7 | `~/Dropbox/web-jam-llms/bridge-log.md` | bridge items merged but unlogged (or logged-but-still-pending) |
| 8 | `~/.claude/shared-memory/*.md` + its `MEMORY.md` | same typed staleness and index checks as #1 |
| 9 | `~/.gemini/config/hooks.json` | hook configuration drift check and syntax validation |
| 10 | Stale `~/.gemini/antigravity-cli/brain/*/scratch/` | files older than ~14 days (**FLAG only** for manual cleanup) |

### Staleness policy by memory type (frontmatter `metadata.type`)

- **`user` / `feedback`** — never age out. Flag only when contradicted or superseded by a newer memory or rule. **Memories typed `user` or `feedback` are NEVER merge candidates**, regardless of index size. Touch them only for a clear contradiction confirmed by Josh.
- **`project`** — flag if untouched ~30 days (verify with `git log` or file mtime). If its issue/PR is closed (check via `gh`), propose delete or condense to a one-line "done" note.
- **`reference`** — verify the pointer every run: is the linked issue still open? does the path/URL still exist? Flag dead pointers.
- **Untyped files** (`cross-ai-rules.md`, the queues) — use the per-row rules in the table above.

Index trigger: `MEMORY.md` index is auto-generated by `deno task --config ~/WebJamApps/web-jam-tools/deno.json memory-index`; `status: done` checkpoints are auto-archived without an approval loop.

Closure checks: `gh issue view <n> --json state` and `gh pr view <n> --json state`.
A `CLOSED`/`MERGED` state on an issue/PR that a memory or queue line still tracks is a delete/condense candidate.

---

## Phase 2 — Report + await approval

Present the subagent's findings split into two separate output sections: **Approvable Action Rows** and **Informational / Flag-Only Notes**.

### 1. Approvable Action Rows

| # | Surface | Entry | Finding & Evidence | Inbound Links | Proposed Action |
|---|---|---|---|---|---|
| 1 | project memory (web-jam-back) | facebook-feed.md | issue #797 merged (`gh pr view 798` -> MERGED) | 0 links | delete file + remove line from MEMORY.md |
| 2 | project memory (web-jam-tools) | index | index out of sync with disk (`deno task --config ~/WebJamApps/web-jam-tools/deno.json memory-index --check`) | N/A | regenerate MEMORY.md via `deno task --config ~/WebJamApps/web-jam-tools/deno.json memory-index` |
| 3 | opus queue | "Task 35 — #43 handle-gemini" | PR #44 merged (`gh pr view 44` -> MERGED) | 0 links | remove line from agy-tasks.txt |

### 2. Informational / Flag-Only Notes

| # | Surface | Entry | Finding & Evidence | Flag / Recommendation |
|---|---|---|---|---|
| 1 | scratch | ~/.gemini/antigravity-cli/brain/abc123/scratch/tmp.py | file mtime > 14 days ago | Flag for manual cleanup |

### 3. Surface Verdicts (all 10 — mandatory, no exceptions)

Include all ten surfaces, even those in action rows, in this table:

| # | Surface | Verdict | Evidence / reason |
|---|---|---|---|

Use `checked — clean` with the exact verification command or computation (for
surfaces 1, 6, and 8 cite Step 1's scan JSON), `checked — N findings`, or
`NOT CHECKED` with the reason. Never imply an unchecked surface is clean.
Surface 10 remains flag-only and still gets a verdict. For an illustrative
report, see `~/WebJamApps/web-jam-tools/docs/skills/memory-cleanup.md`.

Then **STOP and wait for explicit approval.** Accept "yes", "do 1,3", "all but 2", etc. Never execute an unapproved row.

---

## Phase 3 — Execute

Only after approval, and only for approved rows:

1. **Execution surface:** The scan subagent NEVER writes. Phase 3 edits may be applied directly in the parent session OR by dispatching a dedicated **Writer Subagent**:
   - **Claude Code surface:** Dispatch writer subagent via `Agent(model: "sonnet")` or `Agent(model: "haiku")`.
   - **Antigravity (`agy`) surface:** Dispatch writer subagent via `invoke_subagent(TypeName: "self", Role: "Memory Cleanup Writer", Model: "inherit")`.
   - **Codex surface:** Apply edits directly in the session.
   The parent session provides the writer subagent with a fully specified list of approved edits (exact file paths, target lines/files to delete or modify, and preservation text).

2. **Repo files are special (surfaces #3/#4/#5 — per-repo `CLAUDE.md`/`AGENTS.md` and `/home/joshua/WebJamApps/web-jam-tools/docs/cross-ai-rules.md`):** never leave these edits dirty in a working tree. For each affected repo: check `git status -sb` first, create a feature branch off `dev` (stash/restore if the checkout is on an unrelated branch), bump the repo's semver, commit, push, and open a **draft PR** to `dev` — Josh reviews and merges. All other surfaces (memory dirs, Dropbox task queues) are edited in place.

3. **Keep indexes in sync:** when you delete or rename a memory file, remove or update its `MEMORY.md` index line in the same dir. When you merge memories, update the index lines to match. Never leave a memory file without an index line.

4. **Surface #10 (Scratch):** never delete or edit directly — confirm scratch files are flagged for Josh.

5. Post a short summary: what was changed, what was declined, anything left for manual review.
6. **After every run — end with the part-size list:** run `deno task --config ~/WebJamApps/web-jam-tools/deno.json memory-cleanup:run --dry-run --plan /tmp/empty-plan.json` (with an empty JSON plan `{}` written to `/tmp/` if no session-load cleanup plan ran) and display the part-size list showing each part's size against its cap, so Josh sees every oversized part before finishing even on an audit-only run.

## Hard rules

- **No unilateral deferrals.** Include large findings as separate numbered rows for Josh to approve or defer. Execute every approved row in full this run; scratch remains flag-only.
- **Never delete a canonical queue or `docs/cross-ai-rules.md`** — only prune stale lines within them.
- The approval gate, scope, evidence, inbound-link, index, scratch, surface-verdict and scan-helper rules above remain binding throughout the audit.

## Session-load cleanup

Run this for every over part or whenever Josh chooses; it may run on Sonnet.
The memory steps act only on `~/.claude/projects/-home-joshua/memory/`;
agy and Codex have no memory index. Follow "What `/memory-cleanup` does" and
"The rules files" in the master design named above.

**Who does what.** You make the judgments and write them to a plan file; the script does the file
work and the checks. The plan file is JSON: `merges` (`keep`, `absorb`), `moves` (`slug`,
`target_skill`), `removals` (`slug`, `reason` of `hook-enforced`, `already-said`, `obsolete`, or
`work-state`, `evidence`), and `guards` (`slug`, `kind` of `approval-gate`, `deletion-guard`,
`credential-rule`, or `spending-rule`). A move needs the memory's text to be in the target skill's
`SKILL.md` first.

1. Write the plan file, then run the script with `--dry-run` and show Josh the after-run list:
   `deno task --config ~/WebJamApps/web-jam-tools/deno.json memory-cleanup:run --dry-run --plan <plan file>`
2. Merges and moves need no approval in this workflow, because neither loses text (the verbatim-preservation
   policy): a merge keeps the full text of both memories in the surviving file, whatever their `metadata.type`
   (including `user` and `feedback`), and a move happens only when the script finds the memory's text in the
   skill word for word. A move whose text is not found REFUSES and the memory stays where it is.
3. Checkpoint files move to `~/Dropbox/web-jam-llms/resume-records/` (finished work moves to
   `resume-records/done/`), with no approval, since their words are kept.
4. A removal because a hook now enforces the memory, because an existing `CLAUDE.md`, skill, or guard memory covers it, or because it is obsolete or records work state, waits for Josh's
   yes on that row. Run it again with `--approve <slug>` for each row he approves; a row without his
   yes leaves the file untouched.
5. A guard rule (frontmatter `metadata.guard: true`) is never offered, merged, moved or removed. List
   each memory you mark as one of the four kinds above; the after-run list names each new mark.
6. Removal is a move to `memory/archive/`, never a delete. After a real run the script regenerates the
   memory index with `deno task --config ~/WebJamApps/web-jam-tools/deno.json memory-index`.
7. Bring the index down to or below `memoryIndex.lowMark` from
   `~/WebJamApps/web-jam-tools/src/session-load/limits.json`. If moves requiring no approval leave
   it above that mark, ask Josh to approve enough removal rows to reach it before ending the run.
8. Print the script's after-run list for Josh with merges, moves, archives, pending approvals, skill
   suggestions, each part's size and limit, reasons for any remaining overage, connectors and Claude
   Code's connector cost. Read limits from the same file. Never restate a limit number.

### Rules-file cuts

For every rules file the report flags, follow the five steps in "The rules files"
in the master design. Read low marks from `~/WebJamApps/web-jam-tools/src/session-load/limits.json` and
prepare one draft PR per changed repository. If a cut remains above its low
mark, make it and report the remaining bytes; name each part still over its
mark and why in the after-run list.

1. Create an isolated feature worktree off fresh `dev` for each affected repository. Work on
   that worktree's rules file, never the shared checkout or the home symlink. A helper may edit and check; the session holding Josh's request must commit, push, and open the draft through `draft-pr`. On agy the same session does all the work. Never merge the pull request;
   Josh reviews and merges every rules-file cut.
2. Make the judgments in a JSON plan saved outside the repository, for example in `/tmp/`.
   Set `part` to `mainRules`, `crossAiRules`, `jammusicRules`, or the repository name for any of the other
   six repos (e.g. `AppersonAuto`, `CollegeLutheran`, `web-jam-back`, `WebJamPg`, `WebJamSocketCluster`,
   `tim-sherman-music`). Its `spans` array must reproduce the entire current file in order, with no
   omitted or overlapping text. Every span has a unique `id`, its exact `text` including whitespace, and
   one `kind`:
   - `rule`: retained unchanged. A plan that asks to drop a rule is refused.
   - `skill-instruction`: first copy the text word for word into its `target_skill`'s
     `SKILL.md`, in the tools feature worktree. Pull request mechanics belong in `draft-pr`,
     venue and gate items in `book-gig` or `venue-mining`, issue field mechanics in
     `file-issue`, review mechanics in `pr-review`, dispatch flags in `delegate`, and the
     plan table in `design-issue`. This workflow may edit these target skills to preserve
     the moved instructions. Include those edits in the tools pull request.
   - `scoped-rule`: moves a rule that matters only for one kind of work, word for word, into
     its `target_skill`'s `SKILL.md`. Keep approval and safety rules in place, including outreach, spending, deletion, and credential rules.
   - `area-rule`: moves an area-specific rule verbatim into `docs/rules/<area>.md` in the same repository (for example, `docs/rules/hooks.md` or `docs/rules/tests.md`), with `area` and `folder`. Gotchas and workarounds
     move with it. Leaves one pointer line in the rules file: `Before changing anything under \`<folder>\`, read \`docs/rules/<area>.md\`.`.
     An approval or safety rule never moves.
   - `reworded`: proposes a shorter wording in `replacement`. Applied only with Josh's yes on
     that row (`approved: true`); without approval, the original rule stays.
   - `removed-rule`: proposes removal for one of three reasons: `obsolete`, `hook-enforced`, or
     `already-said` (naming in `already_said` the skill, safety rules file, or cross-AI rules document
     that already says it in different words). Applied only with Josh's yes on that row (`approved: true`);
     without approval, the rule stays.
   - `backstory`: removed (worked examples, origin blocks, titled issue citations, quotations, and error messages).
   - `repeat`: removed only when `repeats` names an identical retained rule span. The
     retained copy must survive in the rules file; repeat chains cannot remove every copy.
3. Set optional `skills_dir` to the tools feature worktree's `skills` directory when moving
   instructions. Relative paths resolve against the plan file. Without it, the command uses
   the skills beside its own source. A move is refused if the text is absent or reworded.
4. Preview the plan from the tools feature worktree:

   ```sh
   deno task memory-cleanup:rules-cuts --dry-run --plan /tmp/rules-cuts-plan.json --file /tmp/feature-worktree/AGENTS.md
   ```

   The script prints the full rules-before and rules-after lists, which account for each
   verified move and approved rewording/removal while all other rules match, and the
   proposed byte size against the low and over marks. A dry run writes nothing. A stale
   plan, missing moved text, or changed repeat refuses the cut; a result above the low mark
   is made and names the remaining bytes over the low mark.
5. Run the same command without `--dry-run` to prepare the cut in the feature worktree.
   Review the diff and both rules lists, then commit, push, and open the draft pull request
   through `draft-pr`. If instructions move out of JaMmusic into the tools repository,
   prepare both pull requests and retain their relationship in the descriptions.

## Triggering

- Manual: type `/memory-cleanup`, or say "clean up memory" / "memory hygiene".

## See also

- `~/WebJamApps/web-jam-tools/skills/memory-cleanup/README.md` — Obsidian vault setup + agent-safety rules for hand-editing memory files.
- `~/.claude/CLAUDE.md` + `/home/joshua/WebJamApps/web-jam-tools/docs/cross-ai-rules.md` — the two standing rules (completion-reflection; save-redirection during dispatch) this sweep backstops.
- `~/WebJamApps/web-jam-tools/scripts/backup-claude-memory.sh` — what protects these memory surfaces.

## Description Detail & Triggers

```
Cross-agent memory hygiene audit. Scans every memory surface across all of Josh's agents (Claude Code per-project + shared memory, global and per-repo CLAUDE.md/AGENTS.md, cross-AI rules doc/task queues, bridge-log, hooks.json, and brain scratch files) for staleness, dangling [[links]], index↔file drift, and entries whose tracked issue/PR has closed. The read-only scan runs on a subagent (Haiku on Claude Code; inherit on agy); findings are reported as separate action/flag tables and the skill WAITS for Josh's explicit approval before executing any fix. Edits ONLY the files in the surfaces table — never code. Triggered when Josh types /memory-cleanup or says "clean up memory".
```
