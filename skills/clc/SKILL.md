---
name: clc
description: Help with College Lutheran team materials and board work outside the website.
---
Requirements: `~/Dropbox/web-jam-llms/CollegeLutheran/clc-vision-and-action-design.md`. If this skill and that design ever disagree, stop and tell Josh; never pick one.

# College Lutheran work

Use `/clc` in Claude Code or agy, and `$clc` in Codex. Read the current requirements document
before doing the work. If it is missing or unreadable, stop and tell Josh the path; do not guess.
Consult "Where Things Live", "The rules", "The Kanban board", and "What the team produces" for
the task and its boundaries.

## Documents

Draft and revise team or congregation materials in `~/Dropbox/web-jam-llms/CollegeLutheran/`.
Depending on the request, these may include surveys, agendas, handouts, glossaries, summaries of
accomplishments, monthly money layouts, and blurbs for the Tuesday Update. Follow the design's
privacy and wording rules. Keep private details and credentials out of GitHub. Do not access the
separate shared team folder or send materials to others; Josh handles sharing.

## Board

For new work from meeting notes, append appropriately worded stories to
`~/Dropbox/web-jam-llms/CollegeLutheran/vision-and-action-clickup-board.json` using the existing
schema and stable slugs. Avoid duplicating cards already added directly in ClickUp. From the
`web-jam-tools` clone, preview the proposed additions with:

```sh
deno task clc:clickup-setup
```

Review the preview and apply the reviewed changes with:

```sh
deno task clc:clickup-setup --apply
```

Keep the private state record and credentials out of GitHub and logs. If the tool refuses or a
create is pending, follow the recovery instructions in the design and setup runbook; do not clear
state or guess at a pending item's identity.

## Website ideas

Route website feature ideas to the `CollegeLutheran` repository and its website design. Website
implementation and deployment belong there, outside this skill's non-website work.
