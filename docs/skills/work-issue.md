# work-issue — procedural reference

Reference material for `skills/work-issue/SKILL.md`, kept out of the skill so the invoked skill stays under 23,000 bytes. The skill names each section below; read this file by its canonical path, `~/WebJamApps/web-jam-tools/docs/skills/work-issue.md`. Requirements and gates live in the skill and its master design (`~/Dropbox/web-jam-llms/Token_Savings/work-issue-design.md`); this file holds only the steps and commands.

## External-only deliverable procedure

For an issue whose deliverables are strictly external documents, as defined in "External / Dropbox-only deliverables" in the skill. Do these in order:

1. **Leave only the working model's label on the issue.** This path skips `handle-agy-tasks.sh --setup-only`, which otherwise does it, so do it here in one `deno task edit-issue --repo WebJamApps/<Repo> --issue <num>` call: `--remove-label <label>` for every model label other than the working model's, and `--add-label <label>` for the working model's own label when the issue does not already carry it. Keep all non-model labels. When Sonnet works an issue labeled `Sonnet` and `Terra`, remove `Terra`, so Josh can see who did the work and ask Terra to review it. When Sol works an issue labeled only `Opus`, which permits both, remove `Opus` and add `Sol`, so the issue never ends with no model label. Read the labels back with `gh issue view <num> --repo WebJamApps/<Repo> --json labels --jq '[.labels[].name]'` and stop if the working model's label is missing or another model label remains. "Model Label Check & Approval" in the skill still decides whether this model may work the issue.
2. **Set Workflow Status to `In progress`** (see "Setting Workflow Status" below).
3. **Author and edit the external document directly at its target path** (e.g. `~/Dropbox/web-jam-llms/Token_Savings/design-issue-runbook.md`), then run the validators that apply to it (e.g. `deno task design:lint-runbook <path>` or `deno task design:lint-doc <path>`).
4. **Record the work on the issue.** No PR will show it, so work reported only in chat is invisible on GitHub:
   - Check off each acceptance criterion you verified with the `deno task edit-issue ... --body-file <path> --author "<tool — model>"` command of Outcome 1 in the skill (a numbered criterion becomes `- [x]`). Leave an unverified one unchecked.
   - Post a comment with the `deno task post-issue-comment ...` command of Outcome 1 in the skill, giving the deliverable path, what it covers, the checks run and their results, and what is not verified or not done.
   - Set Workflow Status to `In review` (see below).
5. **If the work stops before it is finished**, post a comment saying where it stopped and why.

The skill's own text covers the last step: output the deliverable path, validation logs and verification evidence in chat, and never close the issue.

## Setting Workflow Status

Use option `IFSSO_kgDOBSWASg` for `In progress` or `IFSSO_kgDOBSWASw` for `In review`:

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

## Codex author lookup

Codex has no typed author, so find the display name that `create-draft-pr.sh --author` accepts:

1. Read `payload.model` from the latest `turn_context` entry in this session's rollout JSONL under `~/.codex/sessions/`. Identify this session by the `session_meta` ID; never select another session's newest file, and never use the default model in `config.toml`.
2. Find that model's accepted display spelling in `ROSTER` in `scripts/create-draft-pr.sh`.
3. Validate it with `~/WebJamApps/web-jam-tools/scripts/create-draft-pr.sh --check-author "Codex — <roster spelling>"` before passing the same value in `--author`.

Do not pass the raw API slug as the display name, and do not substitute another model if the roster probe refuses it.

## PR body worked example

A well-formed call (bulleted summary, fenced commands and output):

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
