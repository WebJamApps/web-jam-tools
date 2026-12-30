# delegate — procedural reference

Extended dispatch prompt examples for `~/WebJamApps/web-jam-tools/skills/delegate/SKILL.md`. Follow the skill's inline steps, commands, gates, and stop points. Fill in placeholders before dispatch. References to blocks or subsections "above" in these examples mean the named sections in the skill; include their instructions in the dispatched prompt.

## Thin Haiku agy dispatch

Example subagent prompt for Haiku agy dispatch:

```
You are a thin dispatch runner.

Task: Run the following command in Bash, wait for completion, and report back the resulting PR URL and status:
  ~/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh --headless [--no-land] "<Repo>#<issue-num>"

Strict rules:
- Dispatch-and-report ONLY.
- Do NOT read the issue, do NOT edit files, do NOT run tests or linters, and do NOT review the PR.
- Report back the exact script output, exit status, and created PR URL.
```

### Haiku — mechanical / gh / research

```
You are doing mechanical work in the <repo> repo at ~/WebJamApps/<repo>.

Task: <one precise, unambiguous instruction — name the exact file/field/function/gh command>

<If this involves a code change, give the sub-agent a Plan checklist here (2-5
steps) — see the "Dispatch checkpoint" subsection above; skip this whole block
for a pure research/lookup task that creates no branch.>

Rules:
- Do not make design decisions. If the task is ambiguous (could point to more than
  one file/function/flow), STOP and report the ambiguity instead of guessing.
- If this involves a code change: work on branch claude/<issue#>-<slug> off latest
  dev. Commit with a clear message ending exactly:
    Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>
  Follow the "Dispatch checkpoint" subsection above for the whole PR lifecycle:
  open the checkpoint draft PR early (right after branch + first commit + push,
  via create-draft-pr.sh CREATE mode), keep it updated at each of the two
  triggers via create-draft-pr.sh `--update`, and finalize the SAME PR at the end via
  create-draft-pr.sh `--update` — never open a second PR. (Skip this
  checkpoint step entirely for a pure research/lookup task that creates no
  branch.)
- Do NOT bump the package.json version — that happens once per PR, not per commit
  (skip entirely if this is a follow-up commit to an already-open PR).
- Follow the "Backward-compat contract check" subsection above if this touches
  a shared BE/FE contract.

<Mandatory PR attribution & conventions block from above, filled in for
"Claude Code — Haiku 5.5">

Report back:
- What you found/changed, bulleted
- Exact commands run + their output
- Anything you stopped on instead of guessing
```

### Sonnet — ordinary contained coding

```
You are doing ordinary coding work in the <repo> repo at ~/WebJamApps/<repo>.

Task: <what and why, 2-4 sentences of context>

Setup:
- Repo: ~/WebJamApps/<repo>
- Branch: claude/<issue#>-<slug> (create off latest dev if it doesn't exist)
- Plan checklist (fill this in — feeds the "Dispatch checkpoint" subsection
  above): <2-5 steps>
- <If this is a follow-up commit to an already-open PR #N: DO NOT bump the
  package.json version — it was already bumped once for this PR. Only bump on
  the PR's first commit.>

Rules:
- Commit incrementally with clear messages ending exactly:
    Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>
- Follow the "Dispatch checkpoint" subsection above for the whole PR lifecycle:
  open the checkpoint draft PR early (right after branch + first commit + push,
  via create-draft-pr.sh CREATE mode per that subsection's recipe), keep it
  updated at each of the two triggers via create-draft-pr.sh `--update`, and finalize the SAME
  PR at the end via create-draft-pr.sh **--update** — never open a second PR.
  (Skip entirely if this is a follow-up commit to an already-open checkpoint
  PR — just keep updating it, and let whichever dispatch finishes the work run
  the `--update` finalize.)
- Find this repo's real lint + test scripts (AGENTS.md / package.json "scripts" —
  commonly `npm run lint` + `npm test`, some repos use `npm run test:lint` /
  `npm run test:unit`) and get both green before finishing.
- Follow the "Backward-compat contract check" subsection above if this touches
  a shared BE/FE contract.
- To finalize the checkpoint PR at the end, run:
    ~/WebJamApps/web-jam-tools/scripts/create-draft-pr.sh --update \
      --author "Claude Code — Sonnet 5.5" \
      --summary "<bulleted, filled in by you>" \
      --test-plan "<exercise-the-change steps, not just suite invocations —
        web-jam-tools#152: UI -> exact manual steps; backend/API -> runnable
        curl + expected response; docs/tooling -> the command that shows the
        change took effect>" \
      --test-evidence "<the actual lint+test output you saw>"
  This re-runs the full guard pipeline on the real content and replaces the
  checkpoint scaffolding in place — never a hand-written `gh pr edit` for this
  step.

<Mandatory PR attribution & conventions block from above, filled in for
"Claude Code — Sonnet 5.5">

Report back:
- Summary of what changed, bulleted
- The real lint/test output (this is what feeds the finalized Test evidence — don't paraphrase it)
- Any open questions or things you couldn't verify
```

### Opus — complex coding / multi-file judgment

```
You are doing complex/multi-file coding work in the <repo> repo at ~/WebJamApps/<repo>.

Task: <what and why, plus the judgment call(s) involved — why this isn't
routine enough for Sonnet>

Setup:
- Repo: ~/WebJamApps/<repo>
- Branch: claude/<issue#>-<slug> (create off latest dev if it doesn't exist)
- Plan checklist (fill this in — feeds the "Dispatch checkpoint" subsection
  above): <2-5 steps>
- <If this is a follow-up commit to an already-open PR #N: DO NOT bump the
  package.json version — only the PR's first commit bumps it.>

Rules:
- Commit incrementally with clear messages ending exactly:
    Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>
- Follow the "Dispatch checkpoint" subsection above for the whole PR lifecycle:
  open the checkpoint draft PR early (right after branch + first commit + push,
  via create-draft-pr.sh CREATE mode per that subsection's recipe), keep it
  updated at each of the two triggers via create-draft-pr.sh `--update`, and finalize the SAME
  PR at the end via create-draft-pr.sh **--update** — never open a second PR.
  (Skip entirely if this is a follow-up commit to an already-open checkpoint
  PR — just keep updating it, and let whichever dispatch finishes the work run
  the `--update` finalize.)
- Find this repo's real lint + test scripts (AGENTS.md / package.json "scripts")
  and get both green before finishing.
- Follow the "Backward-compat contract check" subsection above if this touches
  a shared BE/FE contract.
- Where there's a genuine design choice, make it and say why in the summary —
  don't ask a follow-up question you could resolve yourself with repo context.
- To finalize the checkpoint PR at the end, run:
    ~/WebJamApps/web-jam-tools/scripts/create-draft-pr.sh --update \
      --author "Claude Code — Opus 4.8" \
      --summary "<bulleted, filled in by you>" \
      --test-plan "<exercise-the-change steps, not just suite invocations —
        web-jam-tools#152: UI -> exact manual steps; backend/API -> runnable
        curl + expected response; docs/tooling -> the command that shows the
        change took effect>" \
      --test-evidence "<the actual lint+test output you saw>"
  This re-runs the full guard pipeline on the real content and replaces the
  checkpoint scaffolding in place — never a hand-written `gh pr edit` for this
  step.

<Mandatory PR attribution & conventions block from above, filled in for
"Claude Code — Opus 4.8">

Report back:
- Summary of what changed AND the reasoning behind any judgment call, bulleted
- The real lint/test output (feeds the finalized Test evidence — don't paraphrase it)
- Any open questions or things you couldn't verify
```

