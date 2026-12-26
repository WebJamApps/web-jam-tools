# work-issue — procedural reference

Reference material for `skills/work-issue/SKILL.md`, kept out of the skill so the invoked skill stays under 23,000 bytes. The skill names each section below; read this file by its canonical path, `~/WebJamApps/web-jam-tools/docs/skills/work-issue.md`. Requirements and gates live in the skill and its master design (`~/Dropbox/web-jam-llms/Token_Savings/work-issue-design.md`); this file holds only the steps and commands.

## Codex author lookup

Codex has no typed author, so find the display name that `create-draft-pr.sh --author` accepts:

1. Read `payload.model` from the latest `turn_context` entry in this session's rollout JSONL under `~/.codex/sessions/`. Identify this session by the `session_meta` ID; never select another session's newest file, and never use the default model in `config.toml`.
2. Find that model's accepted display spelling in `ROSTER` in `scripts/create-draft-pr.sh`.
3. Validate the spelling as "Ensure author alignment" in the skill says, then pass the same value in `--author`.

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
