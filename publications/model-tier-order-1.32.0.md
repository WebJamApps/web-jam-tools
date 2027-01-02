# Model tier order

**WebJamApps · Public edition · 1.32.0 · December 31, 2026**

An issue label answers “Who can take this work?” A pull request signature answers
“Who actually did it?” The difference matters when choosing an independent reviewer.

For example, a 40-line change to a permission check goes to the top coding lane even
though it is small. If Astra takes the assignment, the issue changes to `Astra` and
the draft records Astra as its author. The reviewer must be independent and rank at
least as high as every contributor under review. The original issue label cannot
qualify a reviewer.

| Decision | Where to look |
| --- | --- |
| Which model can handle the task? | [Triage](#triage-which-label-an-issue-gets) and [models on hold](#models-on-hold) |
| Which combinations can be filed? | [Model-label cases](#model-label-cases) and [the filing workflow](design-issue-2.56.0.md#the-model-label-rule) |
| Who can review or repair the work? | [How the order is used](#how-the-order-is-used) and [handoffs](#applying-a-quota-fallback) |
| What changes with effort? | [High and xhigh](#high-and-xhigh) and [local repair evidence](#evidence-from-local-repairs) |
| How did the policy change? | [Revision history](#revision-history) |

This edition describes the design as of December 31. Some changes were still rolling out.
Scores, prices and availability reflect the measurements and assumptions recorded at the time.
Director is the coordinator that assigns issues and tracks reviews. A rung measures review
rank. A lane groups the workers eligible for a kind of task. The operator is the person
who authorizes the work. Examples use `Human` for a manual assignment.

Private discussions, decision logs, account details and machine records are omitted.
The [issue design](design-issue-2.56.0.md) describes how the filing tools apply this policy.
For current operations, consult the installed skills and the operator’s instructions.

## The tier order

The following line is compatibility input for the installed rank parser. Read it with the versioned rows below, including the Opus 5.6 promotion and the Hydrogen migration.

**Luna → Haiku → Terra = Sonnet → Hydrogen → Sol = Opus → Astra = Neon = Carbon → Fable**

The table gives the intended ranks, weakest first. The installed coordinator reads a compact rank list alongside the active label list. During [the Helium migration](#replacing-the-hydrogen-label), update both together. Move Opus to the architect rung when readers support 5.6 and [the holds](#models-on-hold). Resolve the single Sonnet label by [version and tool](#sonnet-and-helium-on-rung-4). Test each change independently and together.

Opus, Astra and Neon are the team’s architects. Carbon shares their review rank as an on-demand specialist. Opus retains the hardest coding assignments. An active Astra session can also take that work. The table retains [held models](#models-on-hold) for past contributions.

**For a new assignment**, compare the High and xhigh scores within v5.1 and use [Claude 5.6](#claude-56-across-team-workflows) and the [paired coding, time and cost results](#high-and-xhigh). The High scores from v5.0.1 and v5.0.2 document the basis for earlier placements. A change of Index version changes the test mix, so compare effort within a version. The other benchmark and usage columns retain their original settings.

| Rung | Label | Model | Runs on | Baseline effort | Capacity pool | Index v5.0 High | [Index v5.1 High → xhigh](#high-and-xhigh) | Terminal-Bench 4.0 (Artificial Analysis) | Terminal-Bench 4.0 (official leaderboard) | DeepSWE v1.1 | FrontierCode 1.1 | FrontierCode-AA 2.0 | Price per 1M tokens (in / out) | Tokens on v5.0 | Cost per v5.0 task |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `Luna` | GPT-6 Luna | Codex | high | Codex | 21 | 19 → 21 | 4.5% | 16.36% | 66.6% | 42.4% | 18.6% | $0.10 / $0.50 | 40.5M | $0.07 |
| 2 | `Haiku` | Claude Haiku 5.5 | Claude Code | high | Anthropic | 30 | 26 → 31 | 21.7% | 40.00% | — | 46.4% | 23.2% | $0.10 / $0.50 | 89.8M | $0.16 |
| 3 | `Terra` | GPT-6.1 Terra | Codex | high | Codex | 42 | 38 → 41 | 41.9% | 51.82% | — | — | 37.5% | $1 / $5 | 20.6M | $0.26 |
| 3 | `Sonnet` | Claude Sonnet 5.5 | agy | high | Google Claude/GPT allowance | 42 | 38 → 46 | 43.9% | 61.82% | 71.0% | 52.1% | 25.7% | $2 / $10 | 54.7M | $1.64 |
| 4 | `Sonnet` | Claude Sonnet 5.6 | Claude Code | high | Anthropic | — | 54 → 57 | — | — | — | — | 52.4% | — | — | — |
| 4 | `Helium` | Gemini Helium | agy | high | Google (Gemini allowance) | — | 50 → 55 | — | — | — | — | 37.1% | — | — | — |
| 5 | `Sol` | GPT-6.2 Sol (on hold) | Codex | high | Codex | 55 | 51 → 52 | — | — | — | — | — | $2 / $10 | 22.7M | $0.56 |
| 6 | `Opus` | Claude Opus 5.6 | Claude Code | high | Anthropic | — | 61 → 62 | — | — | — | — | 53.2% | — | — | — |
| 6 | `Astra` | GPT-6.3 Astra | Codex | high | Codex | 61 | 58 → 59 | — | — | — | — | 45.0% | $8 / $40 | — | — |
| 6 | `Neon` | Gemini 4 Neon | agy | high | Google (Gemini allowance) | 60 | 57 → 59 | 61.6% | — | — | — | 43.3% | $3 / $15 | 123M | $3.74 |
| 6 | `Carbon` | Gemini 4 Carbon | agy | high | Google (Gemini allowance) | 60 | 55 → — | 65.2% | — | — | — | 40.6% | $4 / $20 | 205M | $7.76 |
| 7 | `Fable` | Claude Fable 5.2 (permanent hold) | Claude Code | high | Anthropic | 62 | 58 → 59 | 59.6% | — | 74.3% | — | 49.1% | $8 / $40 | 85.3M | $9.08 |

High is the comparison baseline. See [Choosing reasoning effort](#choosing-reasoning-effort) and [Antigravity’s two quota groups](#helium-on-the-shared-lane-and-antigravitys-two-quota-buckets).

### How to read the scores

Each column is a different test, so the columns do not have to agree with each other.

- **Index** is the Artificial Analysis Intelligence Index (version 5.0.1 for the November 13 sweep, updated to version 5.0.2 by November 25 with Terminal-Bench 4.1 replacing 4.0): one number, out of 100, that blends nine separate tests. Some are coding (Terminal-Bench and FrontierCode-AA 2.0). The rest cover knowledge, reasoning, science, office work and document reading. One independent company runs every model through the same nine tests, so it is the fairest single comparison and the broad guide to the order. The v5.0 column uses the baseline effort. Each v5.1 pair uses the two settings in its heading. Haiku 5.5 scores 25 at medium, the effort it runs at unless it is set, and 30 at high. At maximum effort Opus scores 59, GPT-6.3 Astra 64, GPT-6.2 Sol 57 and Sonnet 55.
- **Terminal-Bench 4.0** gives the model real jobs to finish in a command line, such as building, fixing and configuring software, and counts the share it finishes. It has two columns. The first is Artificial Analysis's own run of every model at high effort with one agent harness, the same run that feeds the Index. The second is the official Terminal-Bench leaderboard, where each model runs at maximum effort inside its maker's own coding tool. A re-scored version 4.1 of that board was released on 2026-11-09 and moves no rung (on Artificial Analysis's v5.0.2 Terminal-Bench 4.1 run at high effort, Carbon scores 66.2%, Neon 63.6%, Astra 64.1%, Fable 60.1%, Sol 58.1% and Opus 56.1%).
- **DeepSWE v1.1** gives the model long changes across many files in real open-source projects and counts the share it gets right. Each figure is the model maker's own report.
- **FrontierCode** asks whether the pull request the model writes is good enough to merge: correct, tested, in scope and readable. It has two columns: version 1.1, which Cognition publishes, and Artificial Analysis's own version 2.0 run at high effort, which feeds the Index. The two versions score on different scales, so a figure is compared only with others in its own column.

**Why a model can have a higher Index and a lower score elsewhere.** The Index averages nine kinds of work, and a coding column measures one. GPT-6.2 Sol scores 5 points above GPT-6.1 Sol on the Index and 3 points below it on Artificial Analysis's Coding Agent Index. Carbon leads Rung 6 on Terminal-Bench while trailing Astra and Neon on FrontierCode-AA 2.0. Sonnet at high ties Terra on the Index while it tops Sol and Astra on the official leaderboard at maximum effort. The coding columns were also run at different effort settings and with different tools around the model, and a gap of one or two points is inside the noise. So no single column decides a rung: the Index at the effort the team runs sets the broad order, and the coding tests settle the close calls.

**Why some cells are empty, and which cells carry a caution.** A dash indicates an empty cell. The notes here explain coverage where it differs across models. Haiku 5.5 has no DeepSWE score. Its official-leaderboard figure is at maximum effort and its FrontierCode 1.1 figure at maximum effort, the only Haiku row that board carries. GPT-6.1 Terra has no DeepSWE or FrontierCode 1.1 score. For Helium the measured pair uses Index v5.1 and Terminal-Bench 4.1. Gemini 4 Carbon has no official-leaderboard, DeepSWE or FrontierCode 1.1 score. Its Artificial Analysis Terminal-Bench 4.0 score (65.2%) is reported in DeepMind's model card and Artificial Analysis's v5.0.2 comparison lists its Terminal-Bench 4.1 score at 66.2% and FrontierCode-AA 2.0 at 40.6%. Claude Fable 5.2 has no official-leaderboard or FrontierCode 1.1 score. The GPT-6.2 Sol row omits the high-effort scores for Artificial Analysis’s Terminal-Bench 4.0 run (its v5.0.2 high-effort scores are 58.1% on Terminal-Bench 4.1 and 40.2% on FrontierCode-AA 2.0). The Neon and Carbon rows take their high-effort scores from Artificial Analysis’s side-by-side comparisons, and the Astra row from its model page. Its OpenAI provider table publishes the high-effort cost per task for Sol. GPT-6.3 Astra was released on 2026-12-11: Artificial Analysis gives its high-effort Terminal-Bench 4.1 score (64.1%) but no Terminal-Bench 4.0 run, and 14k output tokens per task at high but no whole-Index token total or cost per task at high, so those cells are empty. Artificial Analysis marks its Sonnet, Opus and Fable rows "Default Fallback": Anthropic's safety fallback, which routes a small share of flagged requests to another Claude model, was on during the run, so those figures describe the routed service.

### How to read the token columns

The last three columns show how much work each model takes to get its v5.0 Index score, at the effort the row names. All three come from Artificial Analysis, which runs every model through the same nine tests.

- **Price per 1M tokens** is the maker's list price for a million tokens read (in) and a million tokens written (out).
- **Tokens used on the Index** is how many tokens the model wrote to finish all nine tests. Fewer means the model gets to its answer with less work.
- **Cost per Index task** is the average bill for one test task at list prices. It counts every token read and written across every step the model takes, so it is the closest single figure to what one piece of work costs.

**What the columns show.** A low price per token does not make a model cheap to run. Carbon writes 205M output tokens at $4 / $20 per million tokens and takes 38.1 minutes per task, so a task costs $7.76 on Carbon — more than twice Neon's $3.74 (123M tokens, 14.7 minutes) from the same Gemini allowance. Terra, Sol and Astra write the fewest tokens, about half of what Sonnet 5.5 and Opus 5.5 write or less: a task costs $0.26 on Terra, while GPT-6.2 Sol writes 22.7M tokens at high for $0.56 per task and GPT-6.3 Astra writes 14k output tokens per task at high against Sol's 20.2k. Sonnet 5.5 writes 54.7M tokens for $1.64 a task, about half of what Opus 5.5 costs ($3.46). Haiku writes 89.8M tokens, twice what Luna writes, and at $0.16 a task it still costs a fraction of any model above it.

List prices make benchmark runs comparable. To plan a subscription workload, check the remaining allowance on the tool itself.

### Claude 5.6 across team workflows

Use Claude Opus 5.6 and Claude Sonnet 5.6 in Claude Code wherever the team selects Opus or Sonnet. Keep the existing family labels. Carry the selected version through helpers, issue work, reviews, repairs and retries. Preserve the original author and version of completed work.

For Sonnet on agy, see [version and rank](#sonnet-and-helium-on-rung-4) and [the separate allowance](#using-the-agy-claude-allowance-in-director). Check [Models on hold](#models-on-hold) before selecting any tool.

For coordinator eligibility, invocation and authority, follow [Starting Director with Astra or Opus](../skills/director/design.md#starting-director-with-astra-or-opus).

The Claude Code identifiers are `claude-opus-5-6` and `claude-sonnet-5-6`. Use the exact ID for an automated launch. Verify the observed version on return. Retain the operator’s effort choice under [Choosing reasoning effort](#choosing-reasoning-effort). Resolve reviewer identity under [Identity and tier](pr-review-2.14.0.md#identity-and-tier).

Exercise a new issue, helper, draft, review, fix, quota transfer and restart with each exact ID. Check labels, signed authors and observed versions. Preserve a stopped 5.5 worker’s evidence and verify its outcome before assigning a successor. Never relabel that turn as 5.6. Reject an unexpected model before crediting a result. Check a positive balance for each held choice and confirm that planning, reservation and the final launch all exclude it.

The table reads **High → xhigh**. Each profile reports the same tests and units as [High and xhigh](#high-and-xhigh). The cost estimates use API list prices. They cannot tell us how many tasks fit the Claude Code allowance.

| Model | Index v5.1 | Terminal-Bench 4.1 | FrontierCode-AA 2.0 | Output tokens per task | Minutes per task | USD per task |
|---|---|---|---|---|---|---|
| [Opus 5.6](https://artificialanalysis.ai/models/claude-opus-5-6) | 61 → 62 | 67.7% → 68.7% | 53.2% → 53.2% | 44.8k → 68.2k | 5.7 → 8.7 | $2.20 → $3.48 |
| [Sonnet 5.6](https://artificialanalysis.ai/models/claude-sonnet-5-6) | 54 → 57 | 57.1% → 61.6% | 52.4% → 51.1% | 56.7k → 100.2k | 5.9 → 10.4 | $1.42 → $2.83 |

For 5.6, Opus High leads Sonnet xhigh by 6.1 percentage points on terminal tasks and 2.1 on code changes. It finishes 4.7 minutes sooner at $0.63 less per benchmark task. Sonnet High costs the least of the four settings.

### Sonnet and Helium on Rung 4

Sonnet 5.6 in Claude Code can take [everyday and shared coding](#triage-which-label-an-issue-gets). Helium in Antigravity and Sonnet 5.6 can independently review each other’s work. Apply [the reviewer table](#how-the-order-is-used) for defaults and check every contributor. Terra remains on Rung 3. A shared assignment stays at Rung 4 when Sonnet takes it.

**One Sonnet label, two ranks.** Resolve the verified tool and version before matching a family name. Use Terra’s rank for agy `claude-sonnet-5-5-high` and for historical Sonnet 5.5 contributions. Use Helium’s rank for Claude Code `claude-sonnet-5-6`. Read the rank from the named peer in the [tier order](#the-tier-order). Keep the single GitHub label `Sonnet`. Preserve the tool and version from signed authorship and the verified handoff through planning, review, repairs and recovery. When the version affects eligibility and the evidence cannot establish it, resolve the missing evidence before dispatch.

**Review by rank.** Determine whether the reviewer contributed using [Identity and tier](pr-review-2.14.0.md#identity-and-tier). Apply [the reviewer table](#how-the-order-is-used) to the eligible candidates. Test each Sonnet version against Helium and Terra in both directions, then check both versions against each other under [the model-switch cases](pr-review-2.14.0.md#validation-of-model-switch-eligibility).

**Keep the scope after pickup.** File bounded work with `Helium`. A verified Claude Code Sonnet 5.6 worker may take it directly. Keep the original scope with the assignment when the [working label](#issue-labels-follow-the-working-model) changes to `Sonnet`. On a fresh pickup, check the issue requirements against [triage](#triage-which-label-an-issue-gets). A Sonnet label alone never downgrades bounded work to everyday coding. Test a restart after relabeling, a repair, an ordinary Terra issue and a Helium-only instruction. Confirm neither Terra nor agy Sonnet inherits shared work through the family label. Honor the [standing fallback](#helium-quota-fallback) separately.

**Opus 5.5 reference scores.** The row uses the [tier table](#the-tier-order) columns and the original review rank.

| Rung | Label | Model | Runs on | Baseline effort | Capacity pool | Index v5.0 High | [Index v5.1 High → xhigh](#high-and-xhigh) | Terminal-Bench 4.0 (Artificial Analysis) | Terminal-Bench 4.0 (official leaderboard) | DeepSWE v1.1 | FrontierCode 1.1 | FrontierCode-AA 2.0 | Price per 1M tokens (in / out) | Tokens on v5.0 | Cost per v5.0 task |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 5 | `Opus` | Claude Opus 5.5 | Claude Code or agy | high | Anthropic on Claude Code. Google Claude/GPT allowance on agy | 52 | 48 → 54 | 56.6% | 64.85% | 74.2% | 54.6% | 35.9% | $4 / $20 | 56.1M | $3.46 |

### High and xhigh

Read each pair **High → xhigh**. For both current Claude releases see [Claude 5.6](#claude-56-across-team-workflows). The [tier table](#the-tier-order) gives the broad Index score. This table shows two coding tests, output tokens, time and list price per Index task. The token links open each model’s effort breakdown. Each k represents a thousand output tokens. List cost includes input and output, so it does not scale directly with the output column. Each model name links to the paired Artificial Analysis results checked December 18–19, 2026. All pairs use Index v5.1, Terminal-Bench 4.1 and FrontierCode-AA 2.0. Carbon has only a High measurement in this pair. A dash means no corresponding result.

| Model and source | Terminal-Bench 4.1 | FrontierCode-AA 2.0 | Output tokens per task | Minutes per task | USD per task |
|---|---|---|---|---|---|
| [GPT-6 Luna](https://artificialanalysis.ai/models/comparisons/claude-haiku-5-5-vs-gpt-6-luna) | 5.1% → 8.1% | 18.6% → 18.4% | [40.7k → 52.7k](https://artificialanalysis.ai/models/gpt-6-luna) | 5.2 → 6.9 | $0.11 → $0.16 |
| [Claude Haiku 5.5](https://artificialanalysis.ai/models/comparisons/claude-haiku-5-5-vs-gpt-6-luna) | 22.7% → 28.8% | 23.2% → 29.9% | [109k → 164k](https://artificialanalysis.ai/models/claude-haiku-5-5) | 7.7 → 11.4 | $0.84 → $1.33 |
| [GPT-6.1 Terra](https://artificialanalysis.ai/models/comparisons/claude-sonnet-5-5-vs-gpt-6-1-terra) | 42.9% → 46.5% | 37.5% → 36.9% | [20.5k → 30.2k](https://artificialanalysis.ai/models/gpt-6-1-terra) | 6.2 → 10.1 | $0.31 → $0.46 |
| [Claude Sonnet 5.5](https://artificialanalysis.ai/models/comparisons/claude-sonnet-5-5-vs-gpt-6-1-terra) | 43.9% → 56.6% | 25.5% → 35.6% | [73.1k → 152k](https://artificialanalysis.ai/models/claude-sonnet-5-5) | 8.1 → 17.7 | $1.98 → $4.96 |
| [Gemini Helium](https://artificialanalysis.ai/models/comparisons/gemini-helium-vs-gemini-4-hydrogen) | 58.1% → 61.6% | 37.1% → 40.2% | [97k → 166k](https://artificialanalysis.ai/models/gemini-helium) | 6.6 → 11.2 | $2.28 → $3.80 |
| [GPT-6.2 Sol](https://artificialanalysis.ai/models/comparisons/gpt-6-3-astra-vs-gpt-6-2-sol) | 58.1% → 55.1% | 40.2% → 42.8% | [23.9k → 27.9k](https://artificialanalysis.ai/models/gpt-6-2-sol) | 6.3 → 7.6 | $0.65 → $0.73 |
| [Claude Opus 5.5](https://artificialanalysis.ai/models/comparisons/claude-opus-5-5-vs-claude-fable-5-2) | 56.1% → 59.6% | 35.9% → 44.2% | [72.9k → 125k](https://artificialanalysis.ai/models/claude-opus-5-5) | 11.1 → 18.7 | $4.17 → $7.40 |
| [GPT-6.3 Astra](https://artificialanalysis.ai/models/comparisons/gpt-6-3-astra-vs-gpt-6-2-sol) | 64.1% → 66.7% | 45.0% → 44.6% | [17.1k → 23.9k](https://artificialanalysis.ai/models/gpt-6-3-astra) | 4.9 → 7.0 | $2.39 → $3.37 |
| [Gemini 4 Neon](https://artificialanalysis.ai/models/comparisons/gemini-4-neon-vs-gemini-4-carbon) | 63.6% → 65.2% | 43.3% → 44.4% | [103k → 158k](https://artificialanalysis.ai/models/gemini-4-neon) | 13.7 → 21.5 | $4.39 → $7.52 |
| [Gemini 4 Carbon](https://artificialanalysis.ai/models/comparisons/gemini-4-neon-vs-gemini-4-carbon) | 66.2% → — | 40.6% → — | [134k → —](https://artificialanalysis.ai/models/gemini-4-carbon) | 26.8 → — | $8.80 → — |
| [Claude Fable 5.2](https://artificialanalysis.ai/models/comparisons/claude-opus-5-5-vs-claude-fable-5-2) | 60.1% → 61.6% | 49.1% → 47.6% | [122k → 199k](https://artificialanalysis.ai/models/claude-fable-5-2) | 18.5 → 30.1 | $11.00 → $18.26 |

**Terra and Sonnet 5.5.** At High they tie on the v5.1 Index. At xhigh Sonnet leads by five Index points and 10.1 percentage points on Terminal-Bench. Terra’s FrontierCode lead narrows from 12.0 points to 1.3. For command-line work the stronger published result favors Sonnet xhigh. For a repair with a clear test and a short deadline, Terra’s lower time per task makes it worth considering. The small FrontierCode gap gives little reason to favor either model for PR quality. The benchmark measures neither Ultracode nor subscription consumption.

**Opus High or Sonnet xhigh.** The design favors Opus High when choosing between these settings. For 5.5, in [the direct comparison](https://artificialanalysis.ai/models/comparisons/claude-opus-5-5-vs-claude-sonnet-5-5), Opus High costs about 16% less per task and finishes about 37% sooner. Both coding scores are within half a percentage point. Sonnet High remains the lower-cost choice for routine work. [Triage](#triage-which-label-an-issue-gets) and [assignment rules](#how-the-order-is-used) determine who may take the issue.

**Astra or Sol.** Astra High scores above Sol at either effort on both coding tests. It generates fewer output tokens per benchmark task but costs more at API prices. Both use the same Codex allowance. The benchmark cannot establish which consumes less of that allowance per approved change. Independent review still requires a second eligible model.

**Astra or Fable.** At xhigh they tie on the [v5.1 Index](https://artificialanalysis.ai/models/comparisons/gpt-6-3-astra-vs-claude-fable-5-2). Astra leads on Terminal-Bench by 5.1 percentage points. Fable leads on FrontierCode by 3.0 points. Astra’s xhigh task costs about 18% of Fable’s at list prices. Moving Astra alone from High to xhigh raises output by about 40% for mixed coding results. See [Models on hold](#models-on-hold).

**Extra reasoning costs time.** All ten measured pairs take longer at xhigh. Five improve on both coding tests. Luna, Terra, Astra and Fable score lower on FrontierCode at xhigh, and Sol scores lower on Terminal-Bench. The measurements describe individual runs and give no guarantee for a particular issue.

### Gemini Helium in Antigravity

Every skill and workflow recognizes Gemini Helium when the operator selects it in agy. The same identity follows a task from selection through any allowed handoff, review, repair and restart. Claude Code and Codex recognize Helium as an agy participant. A skill’s action permissions stay the same. See [Choosing reasoning effort](#choosing-reasoning-effort), [Starting helpers](#starting-helpers) and [Signing from agy’s model record](#signing-from-agys-model-record). Use [the reviewer table](#how-the-order-is-used) for each author.

Check the same Helium identity at launch, in the session record, in an inherited helper, after a retry and on resume. Exercise [issue filing](design-issue-2.56.0.md#phase-3-filing), [backlog grooming](../skills/backlog-groom/SKILL.md), [work setup](../skills/work-issue/SKILL.md), a signed draft, an independent review, a repair and a [Gmail](../skills/handle-gmails/SKILL.md) run. In each permitted role, confirm that the selected model reaches the action and the resulting attribution agrees with the session. Repeat a disallowed action to check that recognizing the model grants no extra permission.

Use [Verifying the Helium rollout](#verifying-the-helium-rollout) to connect these workflow checks to the repository migration.

Exercise [Choosing the Urgent queue](../skills/director/design.md#choosing-the-urgent-queue) with a Helium label filter, then with a Helium-only instruction. Check recovery after a label change, reviewer contention and an exhausted allowance against that section.

The [Antigravity CLI](https://antigravity.google/docs/models/#gemini-helium) offers Low, Medium, High and xhigh. Its context limit is 512K. [The provider](https://antigravity.google/docs/plans/#baseline-quota) counts Helium, Hydrogen, Neon and Carbon against the same Gemini allowance. A change between them cannot restore exhausted capacity.

[Google’s migration guide](https://aistudio.google.com/docs/whats-new-gemini-helium#migrate-from-gemini-4-hydrogen) identifies Helium as Hydrogen’s successor for coding and subagent work. The [developer guide](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-helium) recommends it for focused edits and parallel tasks. [Antigravity](https://antigravity.google/docs/models/) still offers both models. Google publishes service retirement dates separately in its [API schedule](https://aistudio.google.com/docs/deprecations).

### Replacing the Hydrogen label

Helium replaces Hydrogen for new work. Retire Hydrogen from launchers, saved defaults, worker and reviewer selection, active model labels and new signatures. Read existing Hydrogen signatures as a distinct historical Rung 4 contributor. Never credit Helium for Hydrogen’s work.

1. Use the repositories in the label schema. Create or verify `Helium` in each through the label workflow. Keep `Hydrogen` until open assignments have moved. A rename would give closed items the new label too.
2. Coordinate the switch with [the tier order](#the-tier-order). Install support for the new identity across all readers before dispatching it. Replace Hydrogen with Helium in the installed rank list and generated active model list together. Check the exact set of names and every reviewer pair in a staged copy first. During a mixed installation, keep the previous matching pair readable until the new one is verified. Refuse an unexpected mismatch. Preserve original identities and prior reviews when resuming saved work.
3. Enumerate every page of open issues labeled `Hydrogen`, excluding pull requests. Recheck the state, labels and owner immediately before each [guarded label edit](#issue-labels-follow-the-working-model). Coordinate with any active owner before transferring work. Replace only `Hydrogen` with `Helium` in one edit, preserving every unrelated label including `Human`. Verify the complete set. Skip closed issues and completed changes on restart. Reconcile changed or uncertain assignments before retrying.
4. Rescan each repository for missed, reopened or newly labeled open issues. Once none remain and the replacements are verified, delete the `Hydrogen` label in that repository and verify its absence. Closed issues and pull requests lose that label without receiving Helium. Leave bodies, signatures, comments and issue states intact.
5. Exercise an interrupted run, a new issue between pages, a closure before editing, a partially completed repository and a failed readback. A retry must not relabel a closed item, repeat a verified change or delete a label while open issues still need it. A saved filter for a retired label must never broaden into an unfiltered queue.

### Verifying the Helium rollout

Keep the rollout open until every native child closes and the related work has been checked against the installed tools. Use [label rules](#replacing-the-hydrogen-label). For each repository, report the installed revision, the initial inventory, changed and held assignments, verified label set and final rescan. Include repositories with zero transfers. Reconcile existing Helium labels and unrelated drift before crediting the result.

1. **Check the shared workflows together.** Trace the installed rank and label readers through the playbook, worker selection, reviewer choice, plan validation, filing preview and the approved memory workflow for each tool. Exercise [Gemini Helium in Antigravity](#gemini-helium-in-antigravity) and confirm that a forbidden write stays forbidden. Check inherited helper identity during venue research with local data and the Gmail choice without sending mail. Preserve the original author of completed work.
2. **Follow one real assignment through the controlled trial.** Start with an existing prerequisite draft using [Director’s issue links](../skills/director/design.md#existing-pull-requests-for-selected-issues). Verify the selected worker against the observed tool, model, effort and signed draft. Follow [the linked reservation trial](../skills/director/design.md#recognizing-the-reservation-just-made) through a changed target, a restart and a current independent review. Match the reviewer actually observed and the signed result to the same head and target. Verify one completed review for that revision and zero duplicate implementations.
3. **Account for restrictions.** Apply [the selection rules](#applying-a-quota-fallback) throughout. Use simulated providers for repeatable regression checks. A fixture, an assigned label or an alternate worker cannot establish that a live Helium handoff succeeded. Keep the applicable live check open until the required participants are authorized and observed. A held assignment leaves independent verification available.

The model workflow maintainers own this check when the shared readers change. A mismatch leaves the affected repository or workflow unverified. Director owns [review and notification](../skills/director/design.md#review-and-notification) and [Codex delivery evidence](../skills/director/design.md#verifying-a-codex-follow-up).

### Coding work in the terminal

The [Antigravity CLI and Codex results](https://artificialanalysis.ai/agents/coding-agents/comparisons/antigravity-cli-vs-codex) measure how a model works inside the coding tool. The Coding Agent Index v2.1 combines the quality of proposed code changes, completion of terminal tasks and answers to questions about a repository. Those are the three columns after the index. The broader Intelligence Index includes other kinds of work and uses a different test setup.

| Model and tool | Coding index | Code changes | Terminal tasks | Repository questions | Tokens per task | Minutes per task | USD per task |
|---|---|---|---|---|---|---|---|
| Helium in agy | 47 → 50 | 35 → 40 | 60 → 60 | 46 → 51 | 4.85M → 6.36M | 13.4 → 15.0 | $1.27 → $1.73 |
| Hydrogen in agy | 50 → 52 | 38 → 37 | 59 → 60 | 55 → 60 | 9.31M → 18.5M | 19.8 → 32.1 | $2.24 → $4.45 |
| Neon in agy | 55 → 59 | 41 → 43 | 65 → 65 | 59 → 68 | 7.87M → 13.8M | 23.4 → 30.5 | $4.10 → $6.86 |
| GPT-6.2 Sol in Codex | 47 → 50 | 38 → 40 | 54 → 58 | 51 → 51 | 2.96M → 3.26M | 10.6 → 12.6 | $0.76 → $0.90 |

Read **High → xhigh**. The token column counts the benchmark’s tokens per task. The preceding table counts output alone. Helium xhigh ties Hydrogen High on the coding index and finishes 4.8 minutes sooner on average. Helium scores two points higher on code changes and four points lower on repository questions. Moving Helium from High to xhigh adds 1.6 minutes and $0.46 per task at list prices. These results leave [local repair rates](#evidence-from-local-repairs) and actual subscription use to be measured separately.

### Evidence from local repairs

| Work | Settings | Observed result | Limit |
|---|---|---|---|
| Director ownership and recovery | Terra 6.1 xhigh repairs, Astra 6.3 xhigh reviews | Three pushes followed by independent reviews. Open findings fell from 13 to 3 to 1 to 0. The signed approval took 28 minutes 47 seconds from worker startup. | One inherited repair. The original implementation was by Opus. |
| Work-issue instructions | Sonnet 5.5 xhigh with Ultracode on | One workflow returned two Sonnet xhigh helper results. The author reported restoring more missing instructions than the single review finding named. | Different work, no comparison with Ultracode off and no subsequent independent verdict at sampling. |
| Two Opus repairs on one pull request | Opus 5.5 xhigh with Ultracode on | Two review rounds. Helpers produced 83,496 of 113,744 output tokens (73.4%). | Different initial and subsequent reviewers. The session as a whole covered several tasks. No matched run with Ultracode off. |

Compare similar tasks by size, inherited findings, reviewer and tests. Group Opus runs by [effort](#choosing-reasoning-effort) and [Ultracode](#when-to-use-ultracode) independently. For each verified combination, compare time to approval, repair rounds, confirmed additional defects, CI failures and confirmed approval clicks. Count input, cache reads, cache writes and output for the worker and its helpers. Distinguish an enabled setting, a workflow that launched and helpers that returned. Keep gaps visible. Use comparable runs before drawing conclusions about either setting.

### Choosing reasoning effort

The operator may choose any effort the tool offers for an approved model, including in a one-shot command, at launch, on resume or during a session. No hook or workflow may block, prompt for a release, require a restart or silently change that selection. Effort never changes eligibility, labels, signatures, review independence or action permissions.

Preserve the choice through retries, inherited helpers, installation and drift checks. For automatic selection, start with High. [The tier order](#the-tier-order) uses that baseline. See [High and xhigh](#high-and-xhigh) for paired measurements.

For Director, decide separately for coordination, implementation, review and repair. Choose xhigh where a mistake could compromise permissions, credentials, data integrity or recovery. Also choose xhigh for a repair if the reviewer reproduces the same defect after an attempted fix. A new finding alone does not qualify. If the automatic choice is unavailable, record the supported setting and reason. If the operator requested an unavailable setting, tell the operator before dispatch. Verify the ordinary case, a sensitive review, a repeated defect, a new finding and an explicit choice on retry.

### Starting helpers

Each workflow decides when to start a helper and which model does the work. See [Which model does the fix](../skills/fix-pr/design.md#which-model-does-the-fix) and [Which model does the run](../skills/backlog-groom/SKILL.md). For effort see [Choosing reasoning effort](#choosing-reasoning-effort).

| Tool | Native helper mechanism |
|---|---|
| Claude Code | Pass the requested model to the Agent tool. |
| Codex | Name the requested model in the `collaboration.spawn_agent` request. |
| agy | Use `invoke_subagent` with `Model: "inherit"` to run on the parent’s model, or pass an exact active, non-held Gemini display name offered by `invoke_subagent` (currently `"Gemini Helium (<Effort>)"`, `"Gemini Neon (<Effort>)"` or `"Gemini Carbon (<Effort>)"`, mapped explicitly to `gemini-helium-<effort>`, `gemini-4-neon-<effort>` and `gemini-4-carbon-<effort>` because `invoke_subagent` and live `agy --model` omit `"4"` in Neon and Carbon display names while `agy` records standard runtime slugs and `hooks/lib/check_agy_model.ts` keeps versioned display stems). Test native-helper mapping across Low, Medium, High, supported XHigh (`Gemini Helium (XHigh)`, `Gemini Neon (XHigh)`), unavailable effort (`Gemini Carbon (XHigh)` refused) and same-family effort change (`Neon High` delegating to `Neon Low`). Reject retired (`Hydrogen`), held (`Opus` on agy, `Fable`, `Sol`) and banned (`flash`, `flash_lite`, `pro`, `Orchestrator`) names directly in runtime callers rather than assuming the unbuilt `lint:skills` check below. The API cannot select a Claude or Codex model by name. See [One Helium level](#one-helium-level) for the skill checks and [Sonnet work inside agy](#sonnet-work-inside-agy) for the separate work-issue process. |

### When to use Ultracode

**Keep Dynamic workflows available in Claude Code. Start ordinary sessions with Ultracode off.** The operator can select it independently of [effort](#choosing-reasoning-effort). For Director, the policy permits automatic use only for a specific investigation with independent checks that could uncover different omissions and enough available places for the helpers. Check both conditions again when work resumes. When everyone needs the same conversation or must wait for the previous answer, keep the work in one session.

Claude Code can already call a helper with Ultracode off. A dynamic workflow lets Claude write a short program that divides the work, runs helpers and combines their findings. Each helper has room to investigate without filling the main conversation with intermediate results. The benefit is broader coverage. The costs include coordinating the work, checking overlapping or incomplete findings and using more of the Claude Code allowance. A hard question with one chain of reasoning is a reason to consider [effort](#choosing-reasoning-effort). Ultracode does not change anyone’s position in the tier order.

| Work | Best starting point | What the choice buys |
|---|---|---|
| Design research across repositories | One requested workflow for the inventory | For a public song list, one helper can trace which fields the company server publishes while another checks which fields the artist player reads. Compare both lists with the proxy and ask for file and line evidence. A missing report leaves a gap to check. |
| A large migration or a disputed bug | One requested workflow for independent checks | One helper can look for overlooked callers while another checks test coverage or tries to disprove the suspected cause. Keep the edits together once the evidence agrees. |
| A series of broad, independent audits | Session Ultracode if the operator wants it for the whole series | Claude can plan another workflow for each substantial request. This saves repeated setup but can also spend the allowance again on a follow-up. |
| A small issue, a failing test or a version conflict | Ordinary session | One person can follow the failing case through the change and rerun the test. Splitting this work repeats setup and adds handoffs. |
| A formal pull request review or fix | The existing review or fix skill | Extra opinions do not establish independent authorship. Keep the review range, verdict and guarded post together. For a fix with Ultracode, see [Which model does the fix](../skills/fix-pr/design.md#which-model-does-the-fix). |
| Design approvals and backlog changes | The existing skill | A workflow has no general pause for a human decision between stages. Return findings before a decision. Leave approval and any resulting writes with the skill. |

**Did it improve coding results?** [StackChief’s controlled coding comparison](https://stackchief.com/blog/Best%20Claude%20Code%20Settings%202026:%20Effort,%20Models,%20Ultracode%20Benchmarked) held Opus 5.5 at medium effort for six tasks with three runs per setting. Only four tasks triggered workflows.

| Measure | Off | On |
|---|---|---|
| Runs passing the hidden tests | 18 of 18 | 18 of 18 |
| Workflows launched | 0 runs | 12 runs |
| Median usage on the four tasks that triggered workflows | Reference | 2.9× the tokens, 2.2× the time and 3.0× the list cost |

The reviewers caught the same half-cent rounding defect in all three runs of one task. Of the twelve workflow runs, five changed code, one added a test and six found nothing. This supports using independent checks to catch omissions outside a test suite. It gives no measured pass-rate gain and no estimate of the effect on Sonnet xhigh. [Anthropic’s research](https://www.anthropic.com/engineering/multi-agent-research-system) covers parallel searches on a different system. For [local repairs](#evidence-from-local-repairs), count additional confirmed defects and compare the time and tokens spent finding them.

**One request or a session.** In an interactive Claude Code prompt, “use a workflow” requests help for that task. With the keyword trigger enabled, typing the bare word `ultracode` also opts in for that prompt. Backticks let you discuss the word without triggering it. The [session toggle](https://code.claude.com/docs/en/model-config#adjust-effort-level) in `/effort` and the commands `/effort ultracode` and `/effort ultracode off` preserve the selected effort. The launch flag `--effort ultracode` also selects `xhigh`. To retain High at launch, use the separate [Ultracode setting](https://code.claude.com/docs/en/settings-reference#ultracode) with the chosen effort. The [workflow view](https://code.claude.com/docs/en/workflows#watch-the-run) in `/workflows` shows progress and lets the operator stop a run.

**Limits matter.** Count all running jobs against the session limit before launching helpers. When the available slots cannot be respected, use the ordinary session. Session Ultracode suppresses the large-workflow warning and skips the first launch prompt in Auto permission mode. The [workflow guide](https://code.claude.com/docs/en/workflows) explains these exceptions. The skill defines which work its helpers may do. Choosing Ultracode leaves spending, editing, posting and approval rights unchanged.

### Builds in Auto mode

Keep Auto mode active. Before launching a build, the session that received the request separates local work from any production verification. Selecting helpers grants no additional access. Leave the permission settings unchanged.

**Local work.** Give build helpers the verified worktree, the edits to make and the local checks to run with synthetic data. Keep production requests, credentials and live records out of the build. For a report privacy fix, for example, test access with invented reports and accounts. A test that contacts production belongs with the live checks even when the command runs locally.

**Live checks.** The original session performs only the authorized, read-only checks the task calls for. Keep sensitive data out of the results. Record the outcome of each required check alongside the local results in the conversation. If a required check is blocked, identify it and leave the work incomplete. Independent local work can still finish. A passing local test cannot stand in for a required live check.

**A refusal.** Stop the denied action and report the tool, the scope of the refusal and the reason it returned. If Claude Code refuses a whole workflow before launch, none of its stages ran through that call. Name a cause only when the evidence identifies it. Never switch modes, change tools or divide a refused request to retry it.

The skill maintainer keeps that division of work in the build instructions. The original session checks the assignments before launch and the results before reporting completion. If it combines the two jobs, a single refusal can still stop both. Claude Code can also refuse a local build on its own.

## How the order is used

1. **Routing.** The architect who conducts the design follows [Architects for design-issue](#architects-for-design-issue). An implementation issue's model label names the lane that builds it. Opus can work either top coding label. Astra in Codex can also take that work under [Working a Sol or Opus issue on Astra](#working-a-sol-or-opus-issue-on-astra). Apply [Models on hold](#models-on-hold) before offering work. Use [version-specific eligibility](#sonnet-and-helium-on-rung-4) for Sonnet. Terra and both Sonnet versions can work everyday issues. `Carbon` is an on-demand agy specialist the operator chooses explicitly. No extra model labels or label-override approval are needed to choose within a multi-model lane, and no hook or skill may require them. Multiple labels are optional. How the filing tools apply model labels is designed in [The model-label rule](design-issue-2.56.0.md#the-model-label-rule). Work goes to the cheapest tier that can do the job right the first time. The triage table below names the label for each kind of work.
   The valid shared-lane label set is `["Helium"]`. The valid everyday-lane label sets are `["Terra"]`, `["Sonnet"]` and `["Terra","Sonnet"]`, independent of order, and each permits the everyday workers. The valid top-lane label sets are `["Sol"]`, `["Opus"]` and `["Sol","Opus"]`, independent of order. Other known model labels (`Luna`, `Haiku`, `Astra`, `Neon`, `Carbon`) remain single-label choices. A set holding `Fable` can pass label validation without activating Fable. The mixed-lane refusal applies to sets without `Fable`. An unknown label never becomes permission to work the issue. The shared schema and issue-create guard accept these sets without an escalation reason, except that a set holding `Fable` needs one.
2. **The issue names the model working it.** Once an agent starts work on an issue, the issue's model labels become the one label of the model doing the work, so the issue shows who took it and a second lane does not start it. "Issue labels follow the working model" below says how.
3. **Review.** Use the actual author to pick the default reviewer. For automatic review, apply [Named-model eligibility](pr-review-2.14.0.md#named-model-eligibility) for identity, contributions, independence and the commit range. Require a rank at least as high as each contributor in that range. Recheck after a handoff or repair. Follow the operator’s direct review requests under the same policy. For a usage limit see [Applying a quota fallback](#applying-a-quota-fallback).

   | Author | Default reviewer |
   |---|---|
   | Luna, Haiku | Terra, through `$pr-review` in Codex. Sonnet when the Codex allowance runs short |
   | Terra | Helium through `/pr-review` in agy. Sonnet is the second choice |
   | Sonnet | Helium through `/pr-review` in agy. The operator may name Opus for a particular review |
   | Helium | Opus through `/pr-review` in Claude Code. Sonnet 5.6 is eligible for independent peer review |
   | Hydrogen (historical work) | Astra through `$pr-review` in Codex. Opus through Claude Code is the second choice |
   | Sol (existing work) | Astra through `$pr-review` in Codex. Opus through `/pr-review` in Claude Code is the second choice |
   | Opus | Neon through `/pr-review` in agy. The operator may choose to review it personally |
   | Astra | Claude Opus 5.6 through `/pr-review` in Claude Code |
   | Neon | Astra through `$pr-review` in Codex, or the operator |
   | Carbon | Astra through `$pr-review` in Codex, or Neon through `/pr-review` in agy, or the operator |
   | Fable (existing work) | The operator |

   **Second review after fixes.** Keep the Astra row for every repaired head of an Astra-authored PR. Otherwise use the row of the highest-ranked contributor whose changes still need review. For a tie, consider the reviewers common to the tied rows in the order listed for the earliest outstanding contribution. Check independence and rank against everyone in the range. If the Astra row applies, keep its designated reviewer even during a Claude outage. Do not substitute Neon automatically. Hold only that assignment when the designated reviewer is unavailable or the rows have no common eligible choice. Keep unrelated work moving. Apply the same [independence and contribution checks](pr-review-2.14.0.md#named-model-eligibility) before assignment. If the designated reviewer cannot review independently, follow [Keeping a reviewer available](pr-review-2.14.0.md#keeping-a-reviewer-available).

   **Routing trials.** A Terra repair on an Astra PR keeps the Astra row. Repeat with Claude unavailable and Neon available. Verify a hold. On a reviewed Terra PR with an outstanding Sonnet fix, use the Sonnet row. Add an unreviewed Astra behavioral change and verify the Astra row governs even if a later lower-ranked contributor also edits the branch. The original author remains Terra for [the repair target check](../skills/fix-pr/design.md#protecting-the-reviewer-before-a-repair). After an independent review covers the Astra fix, a fresh Terra-only change returns to the Terra row. In a separate trial add equally ranked contributors with no common reviewer and verify a hold.

4. **Fixing.** [Which model does the fix](../skills/fix-pr/design.md#which-model-does-the-fix) governs fix assignment, and [The comment](../skills/fix-pr/design.md#the-comment) specifies the signed record of the fix. [Reviewing another model’s fixes to a pull request you wrote](pr-review-2.14.0.md#reviewing-another-models-fixes-to-a-pull-request-you-wrote) governs the commit range for a subsequent review.
5. **The shared rung.** [Sonnet 5.6 and Helium](#sonnet-and-helium-on-rung-4) share Rung 4. Earlier Sol contributions count at Rung 5.
6. **Everyday coding.** Terra and agy Sonnet 5.5 share Rung 3. Claude Code Sonnet 5.6 retains everyday eligibility.
7. **The architect rung.** Opus, Astra, Neon and Carbon share Rung 6. Each can review an independent peer under item 3. Keep the defaults in the table. The operator selects Carbon explicitly. For work assignments see item 1. For coordinator privileges see [Starting Director with Astra or Opus](../skills/director/design.md#starting-director-with-astra-or-opus).

## What it refuses to do

| It refuses to | Because |
|---|---|
| let the new-model check stop a session from starting | a failed scan or question shows one warning line, as the other start-of-session reminders do |
| ask about an older version, an effort level, or a model already offered when the check first ran | only newer models are asked about |
| let a model review a pull request written by a model on a higher rung | the reviewer rule: a weaker model never reviews a stronger model's work |
| choose a held model as a worker, reviewer, helper, coordinator or fallback | [Models on hold](#models-on-hold) governs availability regardless of labels, saved preferences or quota |
| pick Carbon automatically for any default coding, design, recording or review lane | Carbon costs $7.76 and 38.1 minutes per Index task on the shared Gemini allowance — over twice Neon's cost and 2.6× slower — so it stays an on-demand specialist the operator chooses explicitly |
| place a model by its maker's own positioning | every placement rests on a published score |
| post a pull request comment whose `🤖 Work by` footer names a model that is not on the author roster | a model does not reliably know which model it is. The check also refuses when it cannot run, so a broken check never lets a comment through |
| file an automated issue without a verified `🤖 Authored by` footer | A shared GitHub account alone cannot identify the model that wrote the issue. |
| plan bounded work as an everyday assignment | Follow [triage](#triage-which-label-an-issue-gets) and verify the version at pickup. |
| file work above the triage table's size line `Terra` or `Sonnet` | "Why size moves everyday work" below |
| label high-consequence security/guard/parser, credential/external-mutation, financial/tax, or >350-line coding `Terra`, `Sonnet`, or `Helium` | high-consequence and adversarial work belongs on the `Sol` / `Opus` top coding lane to prevent multi-round rework |
| override the setting described in [Choosing reasoning effort](#choosing-reasoning-effort) | a comparison setting does not authorize a guard to change the running session |
| let agy launch Gemini 3.8 Flash, Gemini 4 Argon or Gemini 4 Hydrogen | retired models remain readable for attribution only |
| let a command start agy on a model outside [The agy model guard](#the-agy-model-guard) by putting another command in front of `agy` | a guard that reads only the first word of a command is passed by `timeout 180 agy …` |
| map the `Sol` label to `gpt-6.1-sol` or `gpt-6-sol`, or the `Astra` label to `gpt-6.2-astra` or `gpt-6-astra` | Keep prior signatures readable without starting an obsolete version. |
| let Helium review a Sol or Opus contribution | Both contributors rank above Helium. |
| label a pull request with the issue's model label, or with a name the model typed | the label says who wrote the pull request, and it comes from the author the script already checked against the roster |
| require an extra model label, a switch or a model override for an eligible top coding assignment | The issue already authorizes the workers in [How the order is used](#how-the-order-is-used), item 1. |
| require extra model labels or a label-override approval for Terra or Sonnet to work an everyday issue carrying either of those labels | A single everyday label permits Terra and both versions of Sonnet for everyday work. |
| leave multiple model labels on an issue once an agent has started it | the issue tracks the model actually doing the work |
| lose a pull request because its model label could not be added | the pull request is opened first, and a missing label is reported after |

## The rules that shape it

### Triage: which label an issue gets

An issue gets the label of the cheapest lane that can do it right the first time. A pull request that comes back from review is not cheap: every round is another review and another fix.

| Kind of work | Label |
|---|---|
| Mechanical one-off: a typo, a one-line change, a single-field data fix, a link update | `Luna` or `Haiku` |
| Everyday coding of about 150 non-test changed lines or fewer: screens, styling, wording, skill text, documentation, configuration, small contained features | `Terra` or `Sonnet`. Terra and both Sonnet versions qualify |
| Shared-lane coding: bounded CLI/workflow tools, standard linters, reporting scripts, test runners, straightforward backend/frontend features, and ordinary coding of about 150 to 350 non-test changed lines without high-consequence risk | `Helium` for planning. Helium or Sonnet 5.6 can implement it |
| High-consequence or hardest coding (adversarial hooks/guards/parsers, credential/auth/external-mutation paths, financial/tax math, uncloseable case lists, or coding over about 350 non-test changed lines) | `Opus` for automatic assignment. For eligible workers see [How the order is used](#how-the-order-is-used), item 1. |
| Design-issue runs | See [Architects for design-issue](#architects-for-design-issue) |
| Recording | `Neon` in Antigravity |
| On-demand agy specialist (tough multi-step CLI/system debugging, >512K-context sessions, or deep investigative tasks the operator chooses explicitly) | `Carbon` in Antigravity (explicitly selected. No escalation reason required) |

Coding belongs on the **top coding lane (`Sol` or `Opus`)** when **any** one of these holds:

- **Security/safety guards and command parsers:** it changes a hook, guard, permission rule, delegation gate, shell/command parser, secret/PII scanner, or guarded push/deploy path (`hooks/*`, `hooks/lib/*`, `scripts/push.ts`, `scripts/install-hooks.sh` permission/hook rules, `scripts/gh-write/*`);
- **Credential/auth, irreversible external mutation, or financial/tax math:** it changes login, OAuth, CORS, credential handling, email/outreach send paths, database writes/migrations, or accounting/tax/rustledger calculations (`src/accounting/*`);
- **Open-ended or high-coherence scope:** its case list cannot be closed when the issue is written, or its non-test changed-line estimate exceeds about 350 lines.

Bounded logic that does **not** trigger the `Sol` / `Opus` criteria above — such as standard `design:lint-*` rules, `render_design_doc`, `coverage-check`, `ubuntu-health`, `backlog-groom` ranking, `book-gig` reporting/UI, and ordinary >150–350 line features — stays on the **shared lane** under [Sonnet and Helium on Rung 4](#sonnet-and-helium-on-rung-4). Mechanical enforcement of the `Sol` / `Opus` path and size floor in the Gate 2 plan linter and filing commands is specified in [The model-label rule](design-issue-2.56.0.md#the-model-label-rule).

This section owns the operational triage table. The `file-issue`, `design-issue`, `delegate` and `backlog-groom` skills point at it and carry no label list of their own. See [What it checks](../skills/backlog-groom/SKILL.md) for the backlog audit.

See [Sizing](design-issue-2.56.0.md#sizing) for the definition of non-test lines and how the tools verify the estimate.

Which labels need a written reason is set in "How the order is used", item 1: only a set holding `Fable` needs a reason.

**Why the split.** Use the [paired coding results](#high-and-xhigh) alongside local review history. The measurement behind the split was taken on the everyday lane's model of 2026-09 and 2026-10, Gemini 3.8 Flash: in the last 70 pull requests of each of three repos, 34 of 57 reviewed Flash pull requests drew a changes-requested review, and of the 81 findings that had to be fixed, 68 were real defects, 36 of them wrong behaviour or logic and 16 a broken build, a security problem or a data-safety problem.

**Why size moves everyday work.** Across the 132 everyday-lane pull requests reviewed from 2026-09-15 to 2026-11-05, all written by Gemini 3.8 Flash, 86 were sent back, and the share follows size rather than kind of work: 37% of those under 150 non-test changed lines against 84% to 100% at 150 or more, while backend, tools, guards and screens each sat between 63% and 73%. Sol's pull requests of 150 to 599 non-test lines were sent back 6 times in 23, at 0.39 fix rounds each. Replaying those 132 pull requests with the larger work on the shared lane, and that lane's work split at 600 lines, gives 145 pull requests, 67 fix rounds and 212 review sittings, against 132, 133 and 265 as they were worked. Terra and Sonnet have no reviewed pull requests of that size yet, so the line stands on that measurement.

**Why the everyday lane is Terra and Sonnet.** Terra draws on Codex, Sonnet 5.6 shares Claude Code capacity with Opus and agy Sonnet 5.5 can spend its [separate allowance](#using-the-agy-claude-allowance-in-director).

**Why Helium works the shared lane.** It can handle focused tasks on the Gemini allowance while leaving Codex and Claude capacity for other assignments. See [Coding work in the terminal](#coding-work-in-the-terminal) for the time, token and quality trade-offs.

### Why each model sits where it does

Every placement rests on a published score. The Artificial Analysis Intelligence Index is the one independent measure that covers every model at a named reasoning effort, so it sets the broad order at the High comparison setting, and the coding tests settle the close calls.

- **Luna is the lowest rung.** Luna trails Haiku on the index (21 against 30), on Artificial Analysis's Terminal-Bench (4.5% against 21.7%) and on FrontierCode 2.0 (18.6% against 23.2%).
- **Haiku sits above Luna and below the everyday rung.** Haiku 5.5 trails Terra and Sonnet 5.5 on the index (30 against 42) and on Artificial Analysis's Terminal-Bench (21.7% against 41.9% and 43.9%).
- **Terra and agy Sonnet 5.5 share Rung 3.** The [High comparisons](#high-and-xhigh) place both at 38 on Index v5.1. Terra leads on FrontierCode and Sonnet 5.5 leads on Terminal-Bench.
- **Sonnet 5.6 and Helium share Rung 4.** At High, [Sonnet 5.6](#claude-56-across-team-workflows) leads [Helium](#high-and-xhigh) on FrontierCode by 15.3 percentage points (52.4% against 37.1%). Helium leads by one point on Terminal-Bench (58.1% against 57.1%). They use separate allowances. Sonnet shares Claude Code capacity with Opus.
- **Opus shares the architect rung.** At High, [Opus 5.6](#claude-56-across-team-workflows) scores 67.7% on Terminal-Bench and 53.2% on FrontierCode. It leads both Astra and Neon on these measures. The common rank permits independent reviews across tools. [Triage](#triage-which-label-an-issue-gets) keeps Opus on high-consequence implementation.
- **Historical Rung 5.** GPT-6.2 Sol scores 55 on the index at high, 3 points above Opus 5.5’s 52 and 5 above GPT-6.1 Sol's 50, at the same price as GPT-6.1 Sol. Its Coding Agent Index on Artificial Analysis, run in Codex at maximum effort, is 3 points below GPT-6.1 Sol's, most of it a 14-point fall on a test of answering questions about a codebase, and GPT-6.1 Sol trailed Opus 5.5 on Artificial Analysis's Terminal-Bench (51.5% against 56.6%). It originally shared a rung with Opus 5.5.
- **Astra, Neon and Carbon share the architect rung.** GPT-6.3 Astra scores 61 on the index at high and Neon and Carbon 60, a gap inside the noise. Fable's 62 is one point above Astra. Among these three, Carbon leads the rung on Terminal-Bench (65.2% on 4.0 and 66.2% on 4.1) and CritPt v2 (69.0%), Neon leads on AutomationBench-AA (79.2%) and GDP.pdf (33.4%), and Astra leads on FrontierCode-AA 2.0 (45.0%) and Terminal-Bench-Science (78.1%). Carbon and Neon share the Antigravity `Gemini Models` allowance, where Carbon burns about twice Neon's quota per task ($7.76 against $3.74) and takes 38.1 minutes against Neon's 14.7, so Neon keeps default agy design runs and recording while Carbon stays an on-demand specialist the operator chooses explicitly. Astra draws on Codex capacity alongside Sol.
- **Historical Rung 7.** Fable 5.2 scores 62 on the index at high and 49.1% on FrontierCode-AA 2.0. It costs $9.08 per benchmark task, with the original test mix. See [Models on hold](#models-on-hold).

### One Helium level

Use [Choosing reasoning effort](#choosing-reasoning-effort) for Helium. The selected effort does not create another label.

- **Delegation on Helium.** After the operator says go, a Helium session works directly or uses [Starting helpers](#starting-helpers). The subagent type `flash` runs Gemini 3.8 Flash, which the session guard refuses. No skill or playbook starts a helper as `flash`, `flash_lite` or `pro`.
- **Recording and REAPER work.** The recording assignment follows the triage table.

`deno task lint:skills` is required to hold the first point (implementation pending in `src/skills-lint/lint_skills.ts`, and `docs/ai-team-playbook.md` retains an obsolete `Model: "flash"` note to be removed; until that lint rule lands, runtime callers such as `fix-pr` enforce their own approved model allowlist directly). Once implemented, it fails a skill whose text names `flash`, `flash_lite`
or `pro` as an agy helper's model, written as `Model: "<type>"` with the key in any capitalisation,
or as ``model `<type>` ``, and names the file and the line. `model: "haiku"` and the other Claude
Code subagent models are not agy helper types and pass. The literal cases it is required to pass:

| Line in a skill | Result |
|---|---|
| ``- **Antigravity (`agy`) surface:** `invoke_subagent` with `Model: "flash"`.`` | fails, naming the file and line |
| ``- **Antigravity (`agy`) surface:** `invoke_subagent` with `Model: "flash_lite"`.`` | fails |
| ``- **Antigravity (`agy`) surface:** `invoke_subagent` with `Model: "pro"`.`` | fails |
| ``itself or hands it to a subagent at the same level (`invoke_subagent`, model `flash`) for`` | fails |
| ``to parallel cheap subagents (Antigravity / agy: `invoke_subagent` with `model: "FLASH"`)`` | fails |
| ``- **Antigravity (`agy`) surface:** `invoke_subagent` with `Model: "inherit"`.`` | passes |
| ``Spawn via `invoke_subagent(TypeName: "self", Role: "Memory Cleanup Scanner", Model: "inherit")` `` | passes |
| ``- **Claude Code surface:** `Agent` tool with `model: "haiku"`.`` | passes |
| ``The subagent type `flash` runs Gemini 3.8 Flash.`` | passes — not written as a model |
| a skill file that cannot be read | fails, naming the file |

There is no `Flash` label. The open issues that carried it take the everyday lane's labels, or the shared lane's when the triage table puts them there, and the label is then deleted from every repository. The `🤖 Work by` and `🤖 Authored by` footers keep the record of what Gemini 3.8 Flash wrote. Text
that records what happened keeps the names it happened with. Text that tells an agent what to do
never names Gemini 3.8 Flash as a working model or `Flash` as a label to apply.

### Models on hold

Fable is on permanent hold because of cost. Sol is on hold until a newer version becomes available. Evaluate that release under [When a new model ships](#when-a-new-model-ships). Opus on agy is on hold for now. Preserve its settings. This tool-specific hold leaves [agy Sonnet](#using-the-agy-claude-allowance-in-director) available.

Exclude held choices before ranking coordinators, workers, helpers, reviewers and replacements. Recheck before reservation, dispatch, retry and resume. Neither a named task, an edit grant, a saved assignment, a historical rank, an issue label nor a quota reset lifts a hold. Preserve records, original authorship and work already in progress. Let an in-flight command finish and verify its outcome before assigning a successor.

### Opus can implement directly

Opus can implement the assignments in [How the order is used](#how-the-order-is-used), item 1. The separate delegation rules still govern helper use.

### Architects for design-issue

The operator can start an architect design session with Claude Opus 5.6 in Claude Code, GPT-6.3 Astra in Codex or Gemini 4 Neon in Antigravity. A direct invocation follows [The design-issue workflow](design-issue-2.56.0.md#the-model-conducting-the-design).

Astra shares Codex capacity with Sol, Terra and Luna. Neon shares the Gemini allowance with Helium. Opus shares Claude Code capacity with Sonnet and Haiku. When the operator accepts a design run, the reminder provides the command for the chosen session.

### Recording in Antigravity

Neon handles recording work, including the REAPER workflow and analysis of audio or video takes. The model accepts audio and video. Attaching a WAV or other supported file in an Antigravity CLI prompt lets Neon analyze the take. Choose Neon for recording work explicitly, since Helium remains the general agy default.

### Helium on the shared lane and Antigravity's two quota buckets

In this design, agy divides its models into two quota groups, each with a weekly limit and a five-hour limit:

- **`Gemini Models`** covers Gemini 4 Neon, Gemini 4 Carbon and Gemini Helium.
- **`Claude and GPT models`:** Claude Opus 5.5, Claude Sonnet 5.5 and GPT-OSS 120B.

Helium is available for shared coding without a named-only restriction or cost confirmation. See [How the order is used](#how-the-order-is-used) for worker and reviewer selection.

Use measured balances to plan work. Benchmark token counts and list prices cannot establish how much of either allowance a Helium task will use.

Read both groups and their two windows with `agy usage --json`.

### One Carbon level

For Carbon’s model identity see [The agy model guard](#the-agy-model-guard). For its settings see [Choosing reasoning effort](#choosing-reasoning-effort). `Orchestrator (Carbon)` (`gemini-pro-orchestrator`) is a different identity and remains excluded.

Carbon is selected explicitly by the operator (through the interactive switcher, `--model`, `AGY_MODELS='Gemini 4 Carbon (High)'`, or labeling an issue `Carbon`) for tasks where its Terminal-Bench 4.1 edge (66.2%), full 1M Antigravity context window (versus Neon's 512K in Antigravity), or exhaustive long-horizon deliberation justifies its $7.76/task cost and 38.1-minute turnaround on the shared Gemini allowance.

### Working a Sol or Opus issue on Astra

When the operator names an eligible issue with `$work-issue` in a GPT-6.3 Astra session, Astra implements it directly. The issue can carry `Sol`, `Opus` or both because those labels already describe the same coding assignment. Codex keeps the active model, asks no model or cost question and starts no helper to change models. Other approvals and the [checks before setup](../skills/work-issue/SKILL.md) still apply.

**Selection.** Use the same rule for a named issue, a child the operator selects and an eligible resume. Inspecting an epic or checking completion changes no labels. Without an issue number, follow Picking up work. No other issue changes when Astra takes one.

**Eligibility.** Check the recorded worker against the current issue at setup. After validation, `canWorkModelLabels` also accepts Astra when the set of distinct model labels is nonempty and every member belongs to `TOP_MODEL_LABELS`. Keep the top label set and filing validation unchanged. A lone `Astra` still permits Astra alone. This permission works in one direction and grants nothing by rank. Apply the existing Fable rule to sets containing `Fable` and [Claiming an existing mixed-lane issue](#claiming-an-existing-mixed-lane-issue) to forbidden combinations. An unknown or retired model never supplies a match.

**Attribution.** Follow [Issue labels follow the working model](#issue-labels-follow-the-working-model). A claim touches only model labels and leaves the issue author, priority and dependencies intact. An Astra implementation produces a draft signed `🤖 Work by Codex — GPT-6.3 Astra` and labeled `Astra`. Select the independent reviewer from [How the order is used](#how-the-order-is-used), item 3, using the contributors in the [review range](pr-review-2.14.0.md#reviewing-another-models-fixes-to-a-pull-request-you-wrote). A prior Sol assignment cannot make Astra its own reviewer. A later fix keeps its own credit.

**Cases.** Exercise each input independently with a recorded Codex session and simulated issue reads and edits. Use GPT-6.3 Astra High unless the row names a different worker. The examples assume all other checks pass unless stated.

| Issue or action | Expected result |
|---|---|
| `["Sol","bug"]` | Proceed directly. Replace Sol with Astra in one guarded edit and verify `["Astra","bug"]`. |
| `["Opus"]` | Proceed directly and verify `["Astra"]`. |
| `["Sol","Opus"]` and `["Opus","Sol","bug"]` | Proceed directly for each order. Verify Astra alone among the model labels and retain bug where present. |
| `["Astra","bug"]` on resume | Proceed without a label write or a model question. |
| `["Astra"]` with Sol or Opus as worker | No automatic claim by either worker. |
| `["Sol"]` with Neon or Carbon as worker | No automatic claim by rank. |
| `["Helium"]`, `["Terra"]`, `["Sonnet"]`, `["Fable"]`, `["Sol","Fable"]` | No new permission. Follow the existing assignment rules. |
| `["Sol","Helium"]` and `["Astra","Sol"]` | Refuse the first before any edit. In the second, Astra is explicitly present and may keep only Astra. Neither pair passes filing. |
| `[]`, `["Human"]`, `["sol"]`, `["Sol","Argon"]` | No automatic claim. A manual task stays with the operator. A retired label stops setup. |
| `["Sol"]` with a missing session record or a recorded `gpt-6.2-astra` | Stop before editing even if a typed author names GPT-6.3 Astra. |
| `["Sol","bug"]` with an unreadable issue, failed edit, unreadable result, stale Sol label or missing bug label | Stop before creating or resuming a branch or starting external work. Name the issue and failure. |
| A selected child labeled `Sol` with an open blocker | No claim or branch. Repeat the checks when the child becomes startable. |
| An external document task labeled `Sol` | Verify the same label replacement before editing the document. No branch or pull request. |
| Astra implements a Sol issue and opens the draft | Verify the Astra signature and label. Select the reviewer under [How the order is used](#how-the-order-is-used), item 3. |
| An existing draft carries Sol’s signature | Keep Sol’s authorship and apply the same table to that author. |

### Issue labels follow the working model

An issue starts with its planned assignment. When an agent takes it, only the working model’s label remains among the model labels. For example, an issue labeled `Sol` that Opus takes becomes labeled `Opus`. See [How the order is used](#how-the-order-is-used), item 1, for who can take each assignment.

- **When.** Repository work records the worker during `/work-issue` setup through `scripts/handle-agy-tasks.sh --setup-only <Repo>#<num>` before branch creation or resumption. For an external document alone, the skill applies the same eligibility, guarded edit and full label check before work begins, without a branch or pull request.
- **Where the name comes from.** Use the draft pull request’s checked author. Claude Code passes `--author`. See [Signing from agy’s model record](#signing-from-agys-model-record) and the verified Codex identity for the other tools. [Author roster](#author-roster) pairs each entry with its label.
- **How.** Through `deno task edit-issue`, the guarded route for issue edits. Labels that are not model labels stay.
- **When the label cannot be set.** Setup stops before the branch is created and names the issue, so no lane starts work that the issue does not show.
- **An existing issue carries a forbidden combination of current model labels.** Apply "Claiming an existing mixed-lane issue" before treating this as an override.
- **When the working model differs from the issue's label.** An eligible worker proceeds directly. For work outside the permitted assignments, `/work-issue` asks the operator before overriding a model label. A refusal to read or verify an issue or its worker is a reason to stop.
- **Setup command arguments.** Passing `--author` (or any other flag) after `<Repo>#<num>` used to be silently dropped because the setup script stopped reading flags at the first non-flag token, leaving Claude Code runs without an author and breaking issue relabeling. To prevent silent drops, `scripts/handle-agy-tasks.sh` parses all of its flags (`--headless`, `-H`, `--setup-only`, `--dry-run`, `--land`, `--no-land`, `--repo <Name>`, `--repo=<Name>`, `--author <Author>`, `--author=<Author>`) in any order, whether before or after `<Repo>#<num>`, and refuses any unknown flag (any unrecognized token beginning with `-`), missing or empty flag value (including `--repo=` or `--author=`), or extra positional argument beyond the single `<Repo>#<num>` before any GitHub or git call (exit `1`), naming the offending argument on stderr. Its usage line lists `[--author <Author>]` beside the other options (`Usage: handle-agy-tasks.sh [--headless|-H] [--setup-only|--dry-run] [--land] [--no-land] [--repo <Name>] [--author <Author>] <Repo>#<issue-num>`). `skills/work-issue/SKILL.md` shows the full Claude Code setup call with `--author "Claude Code — <model>"` (noting that agy and Codex omit `--author` because they resolve their recorded session/conversation identity, and that flags work before or after `<Repo>#<num>`).

The setup argument parser is built and tested against this closed literal case table (where `Repo#fixture` stands for a valid `<Repo>#<num>` fixture with a positive issue number):

| Literal invocation (`scripts/handle-agy-tasks.sh ...`) | Result |
|---|---|
| `--setup-only --author "Claude Code — Opus" Repo#fixture` | accepted. Setup records `Opus` |
| `--setup-only Repo#fixture --author "Claude Code — Opus"` | accepted. Setup records `Opus` |
| `Repo#fixture --setup-only --author="Claude Code — Opus"` | accepted. Setup records `Opus` |
| `--setup-only Repo#fixture --repo TargetRepo --no-land` | accepted. Sets target repo override `TargetRepo` and `NO_LAND=1` |
| `--setup-only Repo#fixture stray-arg` | refused (exit `1`). Stderr names `stray-arg`. No branch created |
| `--setup-only Repo#fixture --bogus` | refused (exit `1`). Stderr names `--bogus`. No branch created |
| `--setup-only --bogus Repo#fixture` | refused (exit `1`). Stderr names `--bogus`. No branch created |
| `--setup-only Repo#fixture --author` and `--setup-only Repo#fixture --author=` | refused (exit `1`). Stderr names `--author`. No branch created |
| `--setup-only Repo#fixture --repo` and `--setup-only Repo#fixture --repo=` | refused (exit `1`). Stderr names `--repo`. No branch created |
| `--setup-only` (missing issue argument) | refused (exit `1`). Stderr prints usage line containing `--author` |

### Director assignment examples

For each worker, choose the independent reviewer from [How the order is used](#how-the-order-is-used), item 3. Apply [triage](#triage-which-label-an-issue-gets), [effort](#choosing-reasoning-effort) and [Ultracode](#when-to-use-ultracode). For the order of work and reviewer availability see [Planning the whole Epic](../skills/director/design.md#planning-the-whole-epic).

| Work | Worker | Allowance consideration |
|---|---|---|
| Small, contained change | Follow [Claude preferences at pickup](#claude-preferences-at-pickup) for covered labels. | Account for the worker and reviewer together. |
| Bounded feature or workflow | Helium or Sonnet 5.6 | Check [Helium quota fallback](#helium-quota-fallback) when Gemini runs out. |
| Difficult change with a clear test | Opus, with the [High versus Sonnet xhigh comparison](#claude-56-across-team-workflows) in mind | Check [Opus quota fallback](#opus-quota-fallback) before dispatch and on a limit. |
| Hard Codex work that [Astra can take](#working-a-sol-or-opus-issue-on-astra) | Astra | Confirm review capacity first. |

For the cost of reaching approval, see [Evidence from local repairs](#evidence-from-local-repairs).

#### Claude preferences at pickup

For new Director implementation work, apply the operator’s explicit model or tool restrictions first. Once the [planned assignment is current](#correcting-a-stale-assignment-at-pickup), use the first available choice in the applicable row.

| Incoming model labels | First choice | If unavailable |
|---|---|---|
| `Terra` alone or with `Sonnet` on everyday work | Sonnet 5.6 in Claude Code or Sonnet 5.5 High on agy under [the allowance rule](#using-the-agy-claude-allowance-in-director) | Terra through Codex |
| `Luna` alone | Haiku through Claude Code | Luna through Codex |

Available means the tool supports the requested settings, its current allowance covers the planned work and an [independent reviewer](#how-the-order-is-used) is available. Compare eligible Sonnet versions by the work and review capacity available on each tool when [planning the whole Epic](../skills/director/design.md#planning-the-whole-epic). Skip an unverified Claude option. If no choice qualifies, follow [Usage limits](../skills/director/design.md#usage-limits). Keep the existing [effort](#choosing-reasoning-effort) and [Ultracode](#when-to-use-ultracode) decisions.

The operator authorizes both preferences at pickup. Use [ordinary setup](#issue-labels-follow-the-working-model) for Sonnet. Luna and Haiku remain separate single-label assignments. For Haiku, first claim the unstarted Luna issue and record the planned change in the [run record](../skills/director/design.md#recovery-after-interruptions). Recheck scope, eligibility, ownership and capacity, use the [guarded label update](#issue-labels-follow-the-working-model) to replace Luna with Haiku and verify the complete label set before setup. Preserve all other labels. An uncertain edit requires reconciliation before retry. If capacity disappears before launch, restore the original assignment only after verifying the same claim, unchanged issue and absence of work. A Haiku label by itself gives Luna no permission.

Keep tracking a selected issue through this change under [Choosing the Urgent queue](../skills/director/design.md#choosing-the-urgent-queue). Do not switch a worker already underway or override a recorded [quota fallback](#applying-a-quota-fallback), repair or explicit user choice. Do not ask the operator again for either standing preference.

Verify each row with capacity available, exhausted and unknown. Test an available agy Sonnet balance with Claude Code exhausted, the reverse, a Codex-only run, a busy reviewer, an issue with a human step, a restart after relabeling and a capacity change during setup. Confirm a single owner and one launch. Check that the original queue still tracks the issue and unrelated assignments stay untouched.

#### Using the agy Claude allowance in Director

Use **Sonnet 5.5 High** on agy for eligible everyday work and reviews. This spends the [Claude and GPT allowance](#helium-on-the-shared-lane-and-antigravitys-two-quota-buckets). First apply [Models on hold](#models-on-hold).

Read the two windows under [Antigravity’s quota groups](#helium-on-the-shared-lane-and-antigravitys-two-quota-buckets). Track this weekly allowance separately from Claude Code and Gemini. Check both windows against the proposed assignment. For reports, missing balances and resets follow [How long a usage report applies](../skills/director/design.md#how-long-a-usage-report-applies). When Claude Code runs out, keep checking this allowance for [eligible assignments](#claude-preferences-at-pickup).

Follow [Sonnet work inside agy](#sonnet-work-inside-agy) and [Choosing reasoning effort](#choosing-reasoning-effort). If the task calls for a setting the tool cannot supply, keep that constraint in the [plan](../skills/director/design.md#planning-the-whole-epic). An available allowance alone cannot change [eligibility](#how-the-order-is-used) or justify moving active work.

#### Choosing a replacement or repair worker for Director

Apply [review eligibility](#how-the-order-is-used) to the entire proposed handoff. For each proposed repair, apply the [Fix PR target check](../skills/fix-pr/design.md#protecting-the-reviewer-before-a-repair) before reserving a worker or publisher. Skip a disallowed candidate and try the next permitted assignment. Hold just this repair if none qualifies or the evidence is inconclusive. Leave the original issue assignment intact and follow [Which model does the fix](../skills/fix-pr/design.md#which-model-does-the-fix).

- For [small Suggestions](../skills/director/design.md#small-fixes-for-suggestions), choose the least expensive available worker qualified for the actual change using [triage](#triage-which-label-an-issue-gets).
- For a [post-merge repair](../skills/director/design.md#after-each-merge) involving a rebase, conflict or version adjustment, prefer the least expensive qualified choice among Luna, Haiku and Helium. Reassess a conflict that turns out to be more complex.
- For interrupted work, use the original assignment’s [Helium](#helium-quota-fallback) or [Opus](#opus-quota-fallback) fallback when applicable.

#### Helium quota fallback

**Helium → Opus High → Terra xhigh** is the operator’s standing order for Director implementation and repair work that starts with Helium. Apply [the handoff checks](#applying-a-quota-fallback) at pickup and whenever a worker runs out. An explicit restriction for the run or issue takes precedence.

| Verified situation | Worker | Independent review |
|---|---|---|
| The Gemini allowance covers the work | Helium on agy | [Item 3](#how-the-order-is-used) |
| Gemini is exhausted and Opus is permitted with capacity | Opus High on Claude Code | [Item 3](#how-the-order-is-used) |
| Gemini is exhausted, Opus is out of quota or excluded for this repair, and the remaining pair fits | Terra 6.1 xhigh on Codex, including retries | [Item 3](#how-the-order-is-used) |
| A required balance is unknown, no permitted worker is available or review cannot be arranged | Hold this assignment under [Usage limits](../skills/director/design.md#usage-limits) | Keep its review history |

Neon shares [Helium’s Gemini allowance](#helium-on-the-shared-lane-and-antigravitys-two-quota-buckets). An Opus handoff from Helium stays on this path through a second limit or restart. If the previous worker has stopped and Gemini capacity has returned, reassess the table using current balances.

**Repair fallback trial.** Exhaust Gemini during a Helium repair of an Astra pull request. Give Claude Code spare capacity but no exception under [the target check](../skills/fix-pr/design.md#protecting-the-reviewer-before-a-repair). Expect zero Opus repair attempts. Evaluate the Terra xhigh worker with the reviewer from [item 3](#how-the-order-is-used). Verify no reservation if the pair cannot run. Repeat with an eligible non-Astra target and verify the first permitted worker is considered.

Test a fresh Helium issue and a paused repair. Exhaust Gemini, then Claude Code. Interrupt a label update, resume and verify the selected effort, an independent reviewer and a single owner. Repeat with missing usage data and with a named-model restriction.

#### Opus quota fallback

**Opus → Neon → Terra xhigh** is the operator’s standing choice for Director implementation and repair assignments. Apply the first matching row at pickup and after a worker reaches a limit. An explicit choice for a particular run or issue takes precedence. A run limited to named models stays within that set. For automatic routing, assess Opus capacity on Claude Code. Apply [the agy allowance rule](#using-the-agy-claude-allowance-in-director) separately.

| Verified situation | Worker | Independent review | Next action |
|---|---|---|---|
| Opus has capacity for new work | Opus | [Item 3](#how-the-order-is-used) | Apply [effort](#choosing-reasoning-effort) and [Ultracode](#when-to-use-ultracode). |
| Opus is out and Neon has capacity | Neon through Antigravity | [Item 3](#how-the-order-is-used) | Apply the supported [Antigravity setting](#the-agy-model-guard). |
| Opus and Neon are both out and Codex has capacity for the work and review | Terra 6.1 xhigh | [Item 3](#how-the-order-is-used) | Reserve capacity for the review before committing the worker. The effort applies to the Terra assignment and its retries. |
| A required allowance is unknown, no suitable worker remains or an independent review cannot be arranged | Keep the affected assignment pending | Preserve review history | Use [Usage limits](../skills/director/design.md#usage-limits) and continue independent work. |

Follow [Applying a quota fallback](#applying-a-quota-fallback) for each transition.

#### Applying a quota fallback

For every repair path, at initial selection, each fallback, restart and reassignment, apply [worker selection](#choosing-a-replacement-or-repair-worker-for-director) and the [Fix PR target check](../skills/fix-pr/design.md#protecting-the-reviewer-before-a-repair) to the proposed team, including the publisher, before reserving work. Skip excluded choices even with spare quota. A reviewer hold in [item 3](#how-the-order-is-used) takes precedence over the general replacement steps below.

Use a verified provider limit or a current operator report under [How long a usage report applies](../skills/director/design.md#how-long-a-usage-report-applies). A warning or generic failure alone cannot establish exhaustion. Use [review eligibility](#how-the-order-is-used) across all contributors. If Neon was the reviewer and becomes a contributor, reserve an eligible replacement first. Keep the coordinator, worker and reviewer decisions separate.

Check the worker and reviewer against the allowances their tools spend. Apply an outage report to the affected allowance. For Claude, follow [Using the agy Claude allowance in Director](#using-the-agy-claude-allowance-in-director). Budget both roles under [Counting a reservation once](../skills/director/design.md#counting-a-reservation-once). A different model on an exhausted allowance cannot solve the shortage.

If only the reviewer is unavailable, keep the eligible worker and check the listed second choice first, then compare other permitted independent reviewers. If the worker is unavailable, apply the standing worker choices first and reassess the reviewer for the resulting work. Honor explicit restrictions, named-only models and authorized quota exceptions. Compare the remaining eligible pairs under [Planning the whole Epic](../skills/director/design.md#planning-the-whole-epic), including expected time and token use through repairs and approval. Reserve capacity for both roles before dispatch. If no permitted pair fits, follow [Usage limits](../skills/director/design.md#usage-limits) for that assignment and keep independent work moving.

Test a Claude Code outage with Gemini and Codex available. Give agy weekly Claude capacity but an empty five-hour window, then refresh with capacity in both windows. Check the next eligible pickup and the existing active assignment separately. Cover a worker losing capacity and a reviewer losing capacity separately. Repeat with one remaining allowance, a contributor who would otherwise qualify as reviewer, an unknown balance and a reset during active work. Confirm that a reset reopens choices for pending work without displacing an active owner.

The choices in [Helium quota fallback](#helium-quota-fallback) and [Opus quota fallback](#opus-quota-fallback) carry the operator’s authorization for the affected work. Never request the same choice again merely because setup needs a different model label. Before a new implementation, check the current scope, dependencies, existing work and ownership. Record the original assignment, reason, selected worker and reviewer. At pickup use [the guarded label update](#issue-labels-follow-the-working-model) for that issue alone, verify the complete result and run normal setup. A missing or changed claim or failed readback stops dispatch. This is a capacity decision, separate from [correcting a stale assignment](#correcting-a-stale-assignment-at-pickup). The shared model eligibility rule stays intact.

For work underway, apply the [Director handoff](../skills/director/design.md#continuing-a-delegated-repair). Use the original assignment from that record to choose the table at the next limit. A reset alone never displaces a working agent. For a repair follow [the repair assignment rule](#choosing-a-replacement-or-repair-worker-for-director).

Exercise the rows with a new issue, a paused repair, a second exhaustion after handoff, a changed branch, a reviewer who becomes a contributor, an unrelated label, stale capacity evidence and a restart between label write and readback. Confirm one owner, the actual worker’s signature and no duplicate approval.

### Correcting a stale assignment at pickup

Starting a Director run authorizes its coordinator to correct an outdated planned model on unclaimed work within that run. Plan against the [whole Epic](../skills/director/design.md#planning-the-whole-epic). Change a label only when the selected worker is ready to take the issue.

1. Read the current issue, design and explicit instructions. Apply [triage](#triage-which-label-an-issue-gets) to the work as it stands. A clear mismatch between the work and the planned model permits correction. A different price, an exhausted allowance or a preferred worker alone does not establish a stale label.
2. Confirm the issue is in scope, ready and unclaimed. Check the live labels, branches, worktrees, pull requests and run ownership. Preserve the operator’s explicit choices, restricted models, active assignments and human steps. Leave the assignment untouched if evidence is missing, conflicting or has changed. Ask the operator only for a decision needed to proceed.
3. Record the target, old model labels, selected worker and reason in the [run record](../skills/director/design.md#recovery-after-interruptions). Recheck the claim and current labels before the [guarded update](#issue-labels-follow-the-working-model). Verify the new model and preservation of all unrelated labels and assignees. A failed or ambiguous update stops dispatch. After interruption reconcile the live state before retrying.
4. Run normal work setup against the verified assignment. This authority ends at the boundary of the initiating run. A worker cannot use a delegated message as independent permission to change assignments. Standalone work keeps the usual [eligibility checks](#how-the-order-is-used).

Test a clearly misclassified guard change, an unchanged ordinary assignment, a human choice, existing work, an unrelated issue, a concurrent claim and a failed readback. Only the first case needs a correction. In every case preserve the human assignment and history.

### Claiming an existing mixed-lane issue

During work setup, if the sole label violation is a forbidden combination of current model labels, Deno checks whether the verified working model's own label is on the issue. If present, setup proceeds without asking the operator and uses the existing guarded edit and read-back in “Issue labels follow the working model”. If absent, setup refuses before editing labels or creating a branch, naming the issue and its model labels. Sharing a lane with a listed model grants no claim in this case. That refusal is a model working outside its lane, so `/work-issue` handles it as "When the working model differs from the issue's label" says for any other lane: it asks the operator before overruling the labels.

This decision belongs to work setup. The plan and issue filing commands still validate the proposed label set before creating an issue. For a valid existing set, the lane permissions in “How the order is used” apply. A retired label anywhere in the set is refused first, as the shared label check already does, and an unreadable issue follows the existing refusal path. `skills/work-issue/SKILL.md`, "Model Label Check & Approval", points to this section so an agent whose label is on a mixed set does not ask the operator.

| Existing labels | Working model | Expected result |
|---|---|---|
| `["Sonnet","Helium"]` | `Sonnet` | Keep Sonnet alone without a question. |
| `["Helium","Sonnet","bug"]` | `Helium` | Keep Helium and bug without a question. |
| `["Sonnet","Helium"]` | `Terra` | Refuse before edit or branch. |
| `["Helium","Sonnet"]` | `Sol` | Refuse before edit or branch. |
| `["Terra","Sonnet","Helium"]` | `Terra` | Keep Terra alone without a question. |
| `["Sonnet","Helium","Opus"]` | `Opus` | Keep Opus alone without a question. |
| `["Sonnet"]` | `Terra` | Apply the approved everyday-lane rule. |
| `["Sonnet","Argon"]` | `Sonnet` | Refuse the retired label. |
| `["Sonnet","Helium","Argon"]` | `Sonnet` | Refuse the retired label before any claim. |
| `["Sonnet","Helium"]` offered to the issue filer | `Sonnet` | Refuse the combination. |
| `["Sonnet","Helium","bug"]` read back as `["Sonnet"]` | `Sonnet` | Refuse branch creation because the edit lost a non-model label. |

### The agy model guard

The table and command cases below check model recognition. Apply [Models on hold](#models-on-hold) separately before starting work. A held Opus entry remains available for reading history. For effort apply [Choosing reasoning effort](#choosing-reasoning-effort). The shared table in `hooks/lib/check_agy_model.ts` supplies the session check, command parser, launcher and signing lookup, with a read-only lookup for shell callers. Its label is the key into [Author roster](#author-roster).

| Exact slug stem | Exact display stem | Label |
|---|---|---|
| `gemini-4-neon` | `Gemini 4 Neon` | `Neon` |
| `gemini-helium` | `Gemini Helium` | `Helium` |
| `gemini-4-carbon` | `Gemini 4 Carbon` | `Carbon` |
| `claude-sonnet-5-5` | `Claude Sonnet 5.5` | `Sonnet` |
| `claude-opus-5-5` | `Claude Opus 5.5` | `Opus` |

Match a whole stem followed by one effort suffix. The CLI’s vocabulary is `-none`, `-low`, `-medium`, `-high`, `-xhigh`, `-max`. Display equivalents are ` (None)`, ` (Low)`, ` (Medium)`, ` (High)`, ` (XHigh)`, ` (Max)`. Recognize these combinations without claiming that the provider offers every one. Agy controls what can actually run. An effort added to another approved model needs no new model approval. Do not match a prefix, a different version, an orchestrator or trailing text. Preserve the existing exact roster aliases in the signing reader only. No live model-list request on a tool call.

**Running session.** On every tool call check the actual model against the table above. The shim has no reliable indication of who chose the effort. Never infer that from a terminal, prompt, missing unattended flag or previous call. Keep the workflow switch available for mistaken refusals. It grants no identity or action permission. Leave missing-model handling and all independent guards intact.

**Launch.** The default chain contains only Helium. Operator inputs include the picker, a typed shell command and an explicit `AGY_MODELS` selection. The interactive tab reads the saved setting. Use the selection for probes and retries without appending fallback entries. The general launcher selects Neon for architect and recording work only when requested. Carbon remains an explicit choice. When Helium is unavailable, follow [Helium quota fallback](#helium-quota-fallback) for Director work.

**Automated selection.** Enforce the automation rule in [Choosing reasoning effort](#choosing-reasoning-effort) at launch only. The unattended task launcher supplies an explicit model and effort so a saved picker setting cannot become an autonomous choice. The Bash guard checks agent-issued commands, including `--model`, `--model=`, `--effort`, `--effort=` and each member of an inline `AGY_MODELS` chain. Preserve existing handling of commands naming neither option. Keep diagnostic subcommands and prompt text separate from flags. A command the operator types interactively bypasses this hook. The guard has no authority over an outside script, the resulting session or a signing operation.

For the delegation hook’s treatment of an agy call, see The delegation gate’s Bash writes.

The command check finds `agy` wherever a command runs it, not only as the first word: a command that puts `timeout`, `nice`, `nohup`, `env`, `command`, `exec`, `time` or `sudo` in front of `agy`, or that passes agy to `bash -c` or `sh -c`, is checked the same way.

These are literal **agent-generated** commands without an operator choice. The tests pass them to the launch checker without starting agy. The named choice and running-session cases below exercise different entry points.

| Literal command | Expected |
|---|---|
| `agy --model gemini-4-carbon-high -p="x"` | allow |
| `agy --model "Gemini 4 Carbon (High)" -p="x"` | allow |
| `AGY_MODELS='Gemini 4 Carbon (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"` | allow |
| `timeout 180 agy --model=gemini-4-carbon-high -p="x"` | allow |
| `agy --model gemini-4-carbon-low -p="x"` | refuse |
| `agy --model gemini-4-carbon-medium -p="x"` | refuse |
| `agy --model "Gemini 4 Carbon (Medium)" -p="x"` | refuse |
| `agy --model gemini-pro-orchestrator -p="x"` | refuse |
| `agy --model "Orchestrator (Carbon)" -p="x"` | refuse |
| `agy --model gemini-4-argon-high -p="x"` | refuse |
| `agy --model "Gemini 4 Argon (High)" -p="x"` | refuse |
| `AGY_MODELS='Gemini 4 Argon (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"` | refuse |
| `agy --model gemini-4-argon-low -p="x"` | refuse |
| `agy --model gemini-4-argon-medium -p="x"` | refuse |
| `agy --model gemini-pro-orchestrator-argon -p="x"` | refuse |
| `agy --model "Orchestrator (Argon)" -p="x"` | refuse |
| `agy --model gemini-4-neon-high -p="x"` | allow |
| `agy --model "Gemini 4 Neon (High)" -p="x"` | allow |
| `timeout 180 agy --model=gemini-4-neon-high -p="x"` | allow |
| `agy --model gemini-4-neon-low -p="x"` | refuse |
| `agy --model gemini-4-neon-medium -p="x"` | refuse |
| `agy --model gemini-4-neon-xhigh -p="x"` | refuse |
| `agy --model "Gemini 4 Neon (XHigh)" -p="x"` | refuse |
| `agy --model gemini-pro-orchestrator-neon -p="x"` | refuse |
| `agy --model "Orchestrator (Neon)" -p="x"` | refuse |
| `agy --model gemini-helium-high -p="x"` | allow |
| `agy --model gemini-4-hydrogen-high -p="x"` | refuse |
| `agy --model "Gemini Helium (High)" -p="x"` | allow |
| `AGY_MODELS='Gemini Helium (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"` | allow |
| `timeout 180 agy --model gemini-helium-high -p="x"` | allow |
| `agy -p="x"` | allow |
| `agy --print "x"` | allow |
| `agy --prompt=x` | allow |
| `agy -p /config` | allow |
| `agy -p "/permissions"` | allow |
| `agy --output-format json -p="/usage"` | allow |
| `agy models` | allow |
| `agy --model gemini-helium-low -p="x"` | refuse |
| `agy --model gemini-helium-medium -p="x"` | refuse |
| `agy --model gemini-helium-xhigh -p="x"` | refuse |
| `agy --model "Gemini Helium (XHigh)" -p="x"` | refuse |
| `agy --model gemini-3.8-flash-high -p="x"` | refuse |
| `agy --model "Gemini 3.8 Flash (High)" -p="x"` | refuse |
| `agy --model gemini-3.8-flash-tiered -p="x"` | refuse |
| `AGY_MODELS='Gemini 3.8 Flash (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"` | refuse |
| `agy --model gemini-pro-orchestrator-g1-pro -p="x"` | refuse |
| `nohup agy --model gemini-3.8-flash-high -p="x"` | refuse |
| `agy --model claude-sonnet-5-5-high -p="x"` | allow |
| `agy --model "Claude Sonnet 5.5 (High)" -p="x"` | allow |
| `AGY_MODELS='Claude Sonnet 5.5 (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"` | allow |
| `timeout 180 agy --model claude-sonnet-5-5-high -p="x"` | allow |
| `nohup agy --model "Claude Sonnet 5.5 (High)" -p="x"` | allow |
| `agy --model claude-sonnet-5-5-low -p="x"` | refuse |
| `agy --model claude-sonnet-5-5-medium -p="x"` | refuse |
| `agy --model "Claude Sonnet 5.5 (Medium)" -p="x"` | refuse |
| `agy --model claude-opus-5-5-high -p="x"` | allow |
| `agy --model "Claude Opus 5.5 (High)" -p="x"` | allow |
| `AGY_MODELS='Claude Opus 5.5 (High)' scripts/handle-agy-tasks.sh --headless "web-jam-tools#fixture"` | allow |
| `timeout 180 agy --model=claude-opus-5-5-high -p="x"` | allow |
| `agy --model claude-opus-5-5-low -p="x"` | refuse |
| `agy --model claude-opus-5-5-medium -p="x"` | refuse |
| `agy --model "Claude Opus 5.5 (Medium)" -p="x"` | refuse |
| `agy --model gpt-oss-120b-medium -p="x"` | refuse |
| `nice agy --model claude-sonnet-5-5-medium -p="x"` | refuse |
| `env FOO=1 agy --model claude-sonnet-5-5-low -p="x"` | refuse |
| `command agy --model claude-sonnet-5-5-low -p="x"` | refuse |
| `exec agy --model claude-sonnet-5-5-low -p="x"` | refuse |
| `time agy --model claude-sonnet-5-5-low -p="x"` | refuse |
| `sudo agy --model claude-sonnet-5-5-low -p="x"` | refuse |
| `bash -c 'agy --model claude-sonnet-5-5-low -p="x"'` | refuse |
| `sh -c "agy --model claude-sonnet-5-5-low -p=x"` | refuse |
| `/opt/tools/bin/agy --model claude-sonnet-5-5-low -p="x"` | refuse |
| `agy --model gemini-4-neon-high --effort xhigh -p x` | refuse |
| `agy --effort=low --model=gemini-helium-high -p x` | refuse |
| `agy --effort high --model gemini-4-neon-high -p x` | allow |
| `agy --effort` | refuse |
| `agy --effort=high --effort=medium -p x` | refuse |
| `agy --model gemini-4-neon-high -p "explain --effort low"` | allow |
| `env AGY_MODELS='Gemini Helium (High)\|Gemini 4 Neon (XHigh)' scripts/handle-agy-tasks.sh -H web-jam-tools#fixture` | refuse |
| `bash -c 'agy --model=gemini-4-neon-xhigh -p x'` | refuse |

**Operator and session cases.** Exercise each slug below through the session checker and shim with both `read_file` and `run_command`. Check the corresponding display string as a launcher input and recorded author alias. Each row yields the entry for its label in [Author roster](#author-roster). The first five rows cover 17 selections for the active families. The last row checks recognition independently of availability.

Display inputs for the launcher and signing fixtures include `Gemini 4 Neon (Low)`, `Gemini 4 Neon (Medium)`, `Gemini 4 Neon (High)`, `Gemini 4 Neon (XHigh)`, `Gemini Helium (Low)`, `Gemini Helium (Medium)`, `Gemini Helium (High)`, `Gemini Helium (XHigh)`, `Gemini 4 Carbon (Low)`, `Gemini 4 Carbon (Medium)`, `Gemini 4 Carbon (High)`, `Claude Sonnet 5.5 (Low)`, `Claude Sonnet 5.5 (Medium)`, `Claude Sonnet 5.5 (High)`, `Claude Opus 5.5 (Low)`, `Claude Opus 5.5 (Medium)`, `Claude Opus 5.5 (High)`.

| Model | Literal accepted slugs |
|---|---|
| Gemini 4 Neon | `gemini-4-neon-low`, `gemini-4-neon-medium`, `gemini-4-neon-high`, `gemini-4-neon-xhigh` |
| Gemini Helium | `gemini-helium-low`, `gemini-helium-medium`, `gemini-helium-high`, `gemini-helium-xhigh` |
| Gemini 4 Carbon | `gemini-4-carbon-low`, `gemini-4-carbon-medium`, `gemini-4-carbon-high` |
| Claude Sonnet 5.5 | `claude-sonnet-5-5-low`, `claude-sonnet-5-5-medium`, `claude-sonnet-5-5-high` |
| Claude Opus 5.5 | `claude-opus-5-5-low`, `claude-opus-5-5-medium`, `claude-opus-5-5-high` |
| Compatibility fixtures | `gemini-4-carbon-xhigh`, `claude-sonnet-5-5-xhigh`, `claude-opus-5-5-xhigh`, `gemini-4-neon-none`, `gemini-4-neon-max` |

An operator launching with `AGY_MODELS='Gemini 4 Neon (XHigh)'` or `AGY_MODELS=gemini-4-neon-xhigh` gets one selection. Check the launcher’s preflight and final footer against the same named model. A bare task defaults to Helium High. A switch from `gemini-4-neon-high` to `gemini-4-neon-xhigh` works on the very next call with the switch absent or expired. A switch from Helium to Neon uses the new verified identity even with a stale launch author. No hook reinstall is needed for existing registrations.

Reject `gemini-4-neon-xhigh-extra`, `gemini-4-neon-high-low`, `gemini-4-neon-`, `gemini-4-neonish-high`, `gemini-4.1-neon-high`, `gemini-4-neon-XHigh`, `Gemini 4 Neon (XHigh) extra`, `gemini-4-argon-high`, `gemini-4-argon-xhigh`, `gemini-4-argon-low`, `gemini-4-argon-medium`, `gemini-pro-orchestrator-argon`, `gemini-pro-orchestrator`, `gemini-pro-orchestrator-neon`, `gemini-3.8-flash-high`, `gemini-3.8-flash-tiered`, `gemini-3.9-flash-high`, `gemini-pro-orchestrator-g1-pro` and `gpt-oss-120b-medium`. A helper started as `inherit` retains the selected model. A helper reporting the retired Flash slug stays refused. Unknown evidence follows the hooks design. Preserve its existing guard registration and the separate human process for restoring a missing link.

### Sonnet work inside agy

Select Sonnet 5.5 High under [Using the agy Claude allowance in Director](#using-the-agy-claude-allowance-in-director). Enforce [the Rung 3 limit](#sonnet-and-helium-on-rung-4) on every handoff.

For issue eligibility see [How the order is used](#how-the-order-is-used). When the operator chooses Sonnet for work-issue in an agy session on another model, work-issue starts Sonnet as a second agy process through `scripts/handle-agy-tasks.sh --headless`, with `AGY_MODELS` set to the Sonnet display name from [The agy model guard](#the-agy-model-guard) at the effort specified by [Choosing reasoning effort](#choosing-reasoning-effort). The wrapper supplies the named repository and issue and creates the isolated worktree through its existing setup. Sonnet work selected inside agy stays inside agy. No Anthropic-billed Claude Code helper is substituted.

The native API limitation in [Starting helpers](#starting-helpers) explains the second process. The parent reports that process’s result. A failed helper stops and reports without starting a different model. The implementation preserves the caller’s approved work-issue scope and distinguishes a command-started helper from the operator’s own interactive conversation for approval-sensitive commands. It never manufactures a human skill call in the child. For a fix-pr run, see [Which model does the fix](../skills/fix-pr/design.md#which-model-does-the-fix).

A short task can consume capacity even when it produces no findings. Check actual usage before assigning another worker.

### Gmail model choice

Model selection leaves the existing rules for connections, cost confirmation and mail permissions in force.

### Reasoning effort on Codex

For Codex sessions and helpers see [Choosing reasoning effort](#choosing-reasoning-effort). For GPT-6.2 Sol, medium to high adds two index points (53 to 55), and the level above high adds one while writing 33.3M tokens against 22.7M. For GPT-6.3 Astra, the level above high adds one (61 to 62) while writing 20.2k output tokens per task against 14k. For Terra, high scores 42 on the index at $0.26 a task, against 38 at medium for $0.17 and 45 at the level above for $0.40. A helper that a Codex session starts on another model runs at medium unless a setting says otherwise, so `agents.default_subagent_reasoning_effort` in the Codex configuration supplies the helper default.

The operator chooses the Codex model. The installer leaves `model` alone and applies [Choosing reasoning effort](#choosing-reasoning-effort) to `model_reasoning_effort` and the helper setting in the Codex configuration. Choosing a model inside Codex can change the saved default for later sessions. Taking an issue leaves those settings alone. See the verified Codex identity for attribution.

### Reasoning effort on Claude Code

For Claude Code sessions and helpers see [Choosing reasoning effort](#choosing-reasoning-effort). Haiku 5.5 otherwise defaults to Medium (Index 25 against 30 for High, at $0.09 against $0.12 per task). Set the Haiku default only when the effort key is absent. Preserve all other keys. A malformed settings object still fails the existing validation. Keep the launch notification hook without overlaying a fixed effort on the saved setting. Test `{"claude-haiku-5-5":{"effortLevel":"medium","customSetting":7}}`, `{"claude-haiku-5-5":{"effortLevel":"high"}}`, `{}` and `{"claude-haiku-5-5":"wrong"}` as the model settings. Expect preservation for the first two, a High default on install for the third and a validation error without replacement for the fourth.

### Label-to-model names

The label-to-model setting maps each Codex label to the model name Codex uses, independently of effort:

| Label | Codex model name |
|---|---|
| `Luna` | `gpt-6-luna` |
| `Terra` | `gpt-6.1-terra` |
| `Sol` | `gpt-6.2-sol` |
| `Astra` | `gpt-6.3-astra` |

### Author roster

The roster preserves identities for attribution. Enforce [Models on hold](#models-on-hold) for all new assignments. The author roster in `scripts/create-draft-pr.sh` is the one list of model names a `🤖 Work by` footer may carry, and it holds an entry for each model in the order:

| Label | Roster entry |
|---|---|
| `Haiku` | `Claude Haiku 5.5` |
| `Luna` | `GPT-6 Luna` |
| `Terra` | `GPT-6.1 Terra` |
| `Sonnet` | `Claude Sonnet 5.5` on agy, `Claude Sonnet 5.6` in Claude Code |
| `Sol` | `GPT-6.2 Sol` |
| `Astra` | `GPT-6.3 Astra` |
| `Helium` | `Gemini Helium` |
| `Neon` | `Gemini Neon` |
| `Carbon` | `Gemini Carbon` |
| `Opus` | `Claude Opus` |
| `Fable` | `Claude Fable 5.2` |

Keep existing Sonnet signatures under their original tool and version. Verify the actual version when signing new work under [the Sonnet rule](#sonnet-and-helium-on-rung-4). Keep `Claude Opus` as the family signature. Check the [observed version](#claude-56-across-team-workflows) separately.

A footer is checked wherever work is signed. `scripts/create-draft-pr.sh` refuses a pull request body whose author is not on the roster, and `deno task post-pr-comment` refuses a pull request comment whose footer names a model that is not on it. A comment with no footer is posted with no check. The roster stays in that one script. Nothing copies it. A model that leaves the team leaves the roster, so no new work is signed with it, and `pr-review` still reads the name on work signed before: `Gemini Hydrogen` and `Gemini Hydrogen (High)` follow [Replacing the Hydrogen label](#replacing-the-hydrogen-label). `Gemini Flash` and `Gemini Flash (High)` read as Gemini 3.8 Flash, an author below the everyday rung whose open pull requests Terra or Sonnet review. `Gemini Argon` and `Gemini Argon (High)` read as Gemini 4 Argon, a past Rung 4 author whose pull requests Opus reviews. Older Claude Haiku signatures still identify Haiku. `GPT-6.1 Sol`, `GPT-6 Astra` and `GPT-6.2 Astra` left the roster when the team moved to GPT-6.2 Sol and then to GPT-6.3 Astra, and read as Sol and Astra on work signed before. A Codex session still running `gpt-6.1-sol`, `gpt-6-astra` or `gpt-6.2-astra`, or an agy session still running `gemini-4-argon-high`, matches no entry and refuses to sign. For agy inputs see [Signing from agy’s model record](#signing-from-agys-model-record). For Codex inputs see the verified Codex identity. The [Pull request label](#pull-request-label) uses the roster table above.

### Signing from agy’s model record

Use the model verified by the hook for the current command. The `running-model` task needs read access to the directory that holds the identity records.

The model must resolve to exactly one entry in [Author roster](#author-roster). Both `scripts/running-model.ts` and the author passed by `scripts/handle-agy-tasks.sh` use this mapping. A supplied name or launcher setting cannot override the verified author.

Verify the complete raw model, conversation and transcript before using [The agy model guard](#the-agy-model-guard) to find the label. Two observations of the same family at different efforts still conflict if they claim to describe the same call. A new complete call can replace the previous observation.

For `gemini-4-neon-xhigh`, expect `agy — Gemini Neon` on Work by, Authored by, Fixed by and Reviewed by lines and `Neon` as the model label. The same result holds for `Gemini 4 Neon (XHigh)` as verified display input. Keep the exact raw selection in the conversation evidence. Apply the mapping before validating the footer. An arbitrary typed suffix never supplies evidence. Changing effort cannot make Neon an independent reviewer of Neon’s work.

Use isolated fixtures and simulated remotes. Check plain push, the authorized [fix push](../skills/fix-pr/design.md#the-push) with [its signed comment](../skills/fix-pr/design.md#the-comment), draft creation, issue setup and authorship, guarded review and follow-up comment. Repeat with a missing identity, a different transcript, a stale High record paired with an XHigh call, a conflicting tool, a retired model and two matching roster entries. Check that releasing the session guard cannot make an unknown model sign. Preserve the independent review, push and fix authorization checks.

Exercise the hook verification cases through the signing commands. Check each label in [The agy model guard](#the-agy-model-guard) against [Author roster](#author-roster). On verification or author resolution failure, stop before any remote write, including a plain push.

The checked author supplies the draft pull request, comments, reviews and [issue author](#issue-author). Read-only roster queries remain independent of a live record so the resolver can read the roster without calling itself.

Attribution instructions in the application repositories point at this shared recorded-model mechanism instead of naming one agy model or repeating an editable list of models. The playbook and skills link to [routing](#how-the-order-is-used) and [triage](#triage-which-label-an-issue-gets) here. A maintainer changing the roster, label vocabulary or agy allowlist updates its readers in the same dependency chain. Missed readers refuse valid work or misattribute it, so schema/guard/author support lands before skills or labels depend on the new values.

### Pull request label

A draft pull request carries the label of the model that wrote it, so the pull request list shows who wrote what without opening each one.

- **Which label.** The label the table above gives the roster entry the pull request is signed with. A pull request signed `Codex — GPT-6.2 Sol` is labeled `Sol`. It is the model that did the work, which is not always the model the issue was labeled for.
- **When.** Once, when `scripts/create-draft-pr.sh` opens the pull request. Every tool opens its draft pull requests through that script, so one change covers all three. Running the script again to update the pull request leaves its labels alone.
- **Where the name comes from.** The same author the script has already checked against the roster and written into the `🤖 Work by` line, so the label and the signature cannot disagree.
- **A later fix by another model adds no label.** The comment that fix leaves names the model that made it, and one label on a pull request reads cleanly in the list.
- **A label the repository does not have.** The pull request is opened first. When the label cannot be added, the script then stops with an error that names the label and the repository, so a missing label never costs the pull request.
- **Every repository has every model label.** The labels in the table above are created in each of the eight active repositories, through the label list in `skills/fix-labels/labels.yaml`.
- **Every description fits GitHub.** GitHub refuses a label description over 100 characters, so every description in `skills/fix-labels/labels.yaml` is 100 characters or fewer, and a test in the repository's suite fails, naming the label, when one is longer. A description that cannot merge is never proposed by `/fix-labels`.

The label is for reading the list. The signature stays the record that the review skill and the footer checks read.

### Issue author

The issue footer identifies the model that wrote or last rewrote the content. GitHub records the filing account. The model label names the worker. Those roles can belong to different people or models. End the issue body with one line.

`🤖 Authored by agy — Gemini Helium`

The line names the tool and the model, in the same form as the `🤖 Work by` footer on a pull request, and the model must be on the author roster.

- **Filing.** `deno task create-issue` takes the author as `--author`, checks it against the roster and writes the footer as the last line of the body. It refuses to file when the author is missing or is not on the roster.
- **Every route.** An issue can also be filed with `gh issue create` or the GitHub connector. The issue-create hook already checks the body on all three routes, and it refuses a body that does not end with a footer naming a model on the roster.
- **Rewriting.** `deno task edit-issue` takes the author as `--author` and checks it against the roster the same way. When it replaces a body, it writes the footer with the editing model's name in place of the earlier one. An issue Helium filed and Opus rewrote ends with `🤖 Authored by Claude Code — Opus`.

An issue the operator files by hand in GitHub carries no footer, and neither does any issue filed before this check exists. The operator uses the footer to decide which issues to have a stronger model read before the work starts.

### When a new model ships

Before changing the order, repeat these checks for the candidate and its nearest peers.

| Question | Evidence to collect |
| --- | --- |
| Can the intended tool run it? | Compare the [discovery results](#noticing-new-models) with the exact version and effort observed at launch and on resume. |
| Where does it rank? | Compare the same Index version and effort, then check both [coding benchmarks](#high-and-xhigh). Leave missing measurements blank and flag differences in test conditions. |
| What does a completed task cost? | Compare elapsed time, output tokens and list cost. Track [local repair rounds](#evidence-from-local-repairs) separately and check which workers share capacity. |
| Can the team assign it safely? | Test a valid and a refused claim, the signed draft, an independent review, a handoff and a restart. Preserve attribution for historical versions. |

Record the placement in the design. Update the playbook, reviewer rules and author roster together.

Compare the best Grok result with the everyday rung at each reassessment. If it meets the threshold, report the model and score for a possible design review. A qualifying score alone grants no assignment.

### Noticing new models

Scan all three tools weekly. At the next interactive Claude Code session, offer each new model for evaluation.

**The weekly scan.** `deno task check-new-models --scan` reads the model list of each tool:

- **Codex:** `codex debug models`, keeping only models whose `visibility` is `list`.
- **agy:** `agy models`, one slug and display name per line.
- **Claude Code:** Anthropic's public models page, `https://platform.claude.com/docs/en/docs/about-claude/models/overview.md`, which needs no login or key. Claude Code has no command that lists models.

Install one scheduled scan. Catch up at startup if more than seven days have passed. If a tool is unavailable, report the gap and continue with the other two.

**What counts as newer.** Each model name is read as a maker, a family and a version: `gpt-6.1-sol` is OpenAI, Sol, 6.1. `claude-opus-5-5` is Anthropic, Opus, 5.5. `gemini-4-argon-high` is Google, Argon, 4. Drop the agy effort suffixes defined in [The agy model guard](#the-agy-model-guard) before comparing families and versions. The same family on two tools is one family: Opus on agy and on Anthropic's page is one model. A model is newer when its family has never been seen, or when its version is higher than the highest version of that family seen before, comparing version parts as numbers. Older versions, models already offered when the scan first runs, and models the operator already has on the team are never asked about. The first scan records every family and version the three tools offer that day and asks nothing.

The scanner reads names through this closed set of cases:

| Input the scanner sees | Read as | On a first scan | Later, with that day's lists already recorded |
|---|---|---|---|
| Codex `gpt-6.1-sol` | OpenAI, Sol, 6.1 | recorded | not new |
| Codex `gpt-6.2-sol` | OpenAI, Sol, 6.2 | recorded | new: higher than 6.1 |
| Codex `gpt-6-sol` | OpenAI, Sol, 6 | recorded | not new: lower than 6.1 |
| Codex `gpt-5.6-terra` then `gpt-6.1-terra` | OpenAI, Terra, 5.6 then 6.1 | recorded | `gpt-6.1-terra` new: higher than 5.6 |
| Codex `gpt-6.10-sol` | OpenAI, Sol, 6.10 | recorded | new: 6.10 is higher than 6.2 |
| Codex `gpt-7-nova` | OpenAI, Nova, 7 | recorded | new: family never seen |
| Codex `gpt-6-chat-thinking` with `visibility` `hide` | not read | ignored | ignored |
| Codex `codex-auto-review` with `visibility` `hide` | not read | ignored | ignored |
| agy `gemini-4-argon-high`, `gemini-4-argon-medium`, `gemini-4-argon-low` | Google, Argon, 4, once | recorded | not new |
| agy `gemini-4-argon-xhigh` | Google, Argon, 4 | recorded | not new: an effort level |
| agy `gemini-4.1-argon-high` | Google, Argon, 4.1 | recorded | new: higher than 4 |
| agy `claude-opus-5-5-high` | Anthropic, Opus, 5.5 | recorded | not new: the same model as Anthropic's `claude-opus-5-5` |
| agy `gpt-oss-120b-medium` | OpenAI, GPT-OSS 120B, no version | recorded | not new while that name is listed. A different name such as `gpt-oss-200b-medium` is a family never seen |
| Anthropic `claude-fable-5-1` | Anthropic, Fable, 5.1 | recorded | not new |
| Anthropic `claude-opus-5-6` | Anthropic, Opus, 5.6 | recorded | new: higher than 5.5 |
| Anthropic `claude-models-on-google-cloud` | not a model name | ignored | ignored |
| Anthropic `claude-prompting-best-practices` | not a model name | ignored | ignored |

**The question in Claude Code.** At startup, check for pending candidates. Present each candidate and its source in the first reply.

Record the operator’s choice for each candidate.

- **Run it now.** Provide the design command for the chosen architect and candidate. Remove the accepted candidate from reminders.
- **Skip for a week.** The model is not asked about until seven days have passed, and is asked about again after that, until the operator accepts it.
- **Remind me tomorrow.** Ask on the next day the tool starts.
- **Remind me next time.** Ask at the next startup. An unanswered question stays pending.

**Scan state.** Record the highest version seen per family, the last scan time, each pending candidate and the expiration of each reminder.

## Model-label cases

The following cases specify the label decisions under “How the order is used”, item 1. Passing a label check gives no assignment to a [held model](#models-on-hold). The filing tools consume them as specified in [The model-label rule](design-issue-2.56.0.md#the-model-label-rule).

| Literal labels | Reason | Result |
|---|---|---|
| `["Terra"]` | none | pass |
| `["Sol"]` | none | pass |
| `["Sonnet"]` | none | pass |
| `["Argon"]` | none | refuse no known model label |
| `["Helium"]` | none | pass |
| `["Hydrogen"]` or `["Hydrogen","Helium"]` | none | refuse the retired label |
| `["Terra","Sonnet"]` | none | pass |
| `["Sonnet","Terra"]` | none | pass |
| `["Sol","Argon"]` | none | refuse no known model label |
| `["Sol","Helium"]` | none | refuse forbidden combination, mixes the top and shared lanes |
| `["Argon","Helium"]` | none | refuse no known model label |
| `["Sol","Argon","Helium"]` | none | refuse no known model label |
| `["Helium","Argon","Sol"]` | none | refuse no known model label |
| `["Sonnet","Sonnet"]` | none | pass, duplicates count once |
| `["Sonnet"]` | three spaces | pass. No Sonnet reason is required |
| `["Flash"]` | none | refuse no known model label |
| `["Opus"]` | none | pass |
| `["Astra"]` | none | pass as one model label |
| `["Astra","Sol"]` | none | refuse forbidden combination |
| `["Opus","Astra"]` | none | refuse forbidden combination |
| `["Sol","Opus","Astra"]` | none | refuse forbidden combination |
| `["Neon"]` | none | pass |
| `["Carbon"]` | none | pass |
| `["Carbon"]` | three spaces | pass |
| `["Neon","Carbon"]` | none | refuse forbidden combination |
| `["Sol","Carbon"]` | none | refuse forbidden combination |
| `["Carbon","Fable"]` | `x` | pass when the operator has added Fable |
| `["Opus"]` | three spaces | pass |
| `["Fable"]` | none | refuse, a reason is required |
| `["Fable"]` | `x` | pass |
| `["Opus","Fable"]` | `x` | pass label validation only. Fable remains on hold |
| `["Fable","Opus"]` | none | refuse, a reason is required |
| `["Fable","Sonnet"]` | `x` | pass when the operator has added Fable |
| `["Fable","Human"]` | `x` | pass |
| `["fable"]` | `x` | refuse case mismatch |
| `["Needs Design","Opus"]` | `closed case list is unavailable` | pass |
| `["Sonnet","Sol"]` | `x` | refuse forbidden combination |
| `["Terra","Helium"]` | `x` | refuse forbidden combination |
| `["Sol","Opus"]` | none | pass, the top coding lane |
| `["Helium","Astra"]` | `x` | refuse forbidden combination |
| `["Sonnet","Sol","Opus"]` | `x` | refuse forbidden combination |
| `[]` | none | refuse no model label |
| `["Human"]` | none | pass, manual step |
| `["Sonnet / Sol"]` | none | refuse no literal model label of that name |
| `["sonnet"]` | none | refuse case mismatch |
| `["Bogus"]` | none | refuse no known model label |

## Claude Code, agy and Codex

| Mechanism | Claude Code | agy (Antigravity) | Codex |
|---|---|---|---|
| [Claude 5.6 across team workflows](#claude-56-across-team-workflows) | [Claude Code selection](#claude-56-across-team-workflows) | [Sonnet work inside agy](#sonnet-work-inside-agy) | [Director handoff](../skills/director/design.md#continuing-a-delegated-repair) |
| Claiming an existing mixed-lane issue | The shared Deno setup applies "Claiming an existing mixed-lane issue". | Same check using the recorded agy model | Same check using the recorded Codex model |
| The tier order text | [The tier order](#the-tier-order) | Same source | Same source |
| [Effort comparisons](#high-and-xhigh) | Read the paired scores and distinguish [Ultracode](#when-to-use-ultracode) from effort. | Same comparisons. Use only settings the tool offers. | Same comparisons. The [repair observations](#evidence-from-local-repairs) distinguish worker from reviewer. |
| [Correcting a stale assignment at pickup](#correcting-a-stale-assignment-at-pickup) | Worker checks the verified assignment during setup. | Same worker checks. | Only the initiating Director coordinator can use the run authority. |
| Model labels | GitHub labels, read with `gh` | GitHub labels, read with `gh` | GitHub labels, read with `gh` |
| Reviewer rule | [Assignment](#how-the-order-is-used) and [eligibility](pr-review-2.14.0.md#named-model-eligibility) | Same sources | Same sources |
| Label-to-model names | [How the order is used](#how-the-order-is-used) | [The agy model guard](#the-agy-model-guard) | [Label-to-model names](#label-to-model-names) |
| Everyday coding | [How the order is used](#how-the-order-is-used) | [Sonnet allowance](#using-the-agy-claude-allowance-in-director) | [How the order is used](#how-the-order-is-used) |
| [Independent review by author](#how-the-order-is-used), item 3 | `/pr-review` with the selected Claude reviewer | `/pr-review` with the selected agy reviewer | `$pr-review` with the selected Codex reviewer |
| Helium defaults and helpers | Not applicable | [The agy model guard](#the-agy-model-guard) and [Starting helpers](#starting-helpers) | Not applicable |
| Carbon selection | Not applicable | [One Carbon level](#one-carbon-level) | Not applicable |
| Shared coding and review | [Sonnet eligibility](#sonnet-and-helium-on-rung-4) | [Helium eligibility](#sonnet-and-helium-on-rung-4) | [Review ranking](#how-the-order-is-used) |
| Top coding assignments | [How the order is used](#how-the-order-is-used) | See [Models on hold](#models-on-hold) | See [Working a Sol or Opus issue on Astra](#working-a-sol-or-opus-issue-on-astra) |
| Choosing parallel research | [When to use Ultracode](#when-to-use-ultracode) describes the optional Claude Code control. | Use [Starting helpers](#starting-helpers) when the skill allows it. | Use [Starting helpers](#starting-helpers) when the skill allows it. |
| Build permissions | Apply [Builds in Auto mode](#builds-in-auto-mode) when planning the workflow. | Apply the same division of work in the selected mode, including when one session does both jobs. | Apply the same division of work in the selected mode, with or without helpers. |
| Reasoning effort | [Reasoning effort on Claude Code](#reasoning-effort-on-claude-code) | [Choosing reasoning effort](#choosing-reasoning-effort) | [Reasoning effort on Codex](#reasoning-effort-on-codex) |
| The agy model guard | `hooks/block-agy-non-flash-model.sh` checks every Bash command that starts agy, wrapped or not | `hooks/agy-model-guard.sh` checks the running session's model on every tool call, through `agy-hook-shim.sh` | Director checks the agy model, effort and allowance before handing work to agy |
| Issue labels follow the working model | `scripts/handle-agy-tasks.sh --setup-only` accepts `--author` and all other flags before or after `<Repo>#<num>`, refuses unknown flags or extra arguments naming them, and `skills/work-issue/SKILL.md` shows the full Claude Code call (content-only change behind existing symlinks) | The same script and symlinked skill, accepting flags in any order and using [Signing from agy’s model record](#signing-from-agys-model-record) | The same script and symlinked skill, accepting flags in any order and using the verified Codex identity |
| Triage table | [Triage: which label an issue gets](#triage-which-label-an-issue-gets) | Same source | Same source |
| Author roster check | [Author roster](#author-roster) | Same source | Same source |
| Pull request label | See [Pull request label](#pull-request-label) | The same script using [Signing from agy’s model record](#signing-from-agys-model-record) | The same script using the verified Codex identity |
| Issue author footer | Issue creation and editing commands and the issue-create hook | Same checks | Same checks |
| Design sessions | [Architects for design-issue](#architects-for-design-issue) | Same section | Same section |
| Director access | [Starting Director with Astra or Opus](../skills/director/design.md#starting-director-with-astra-or-opus) | Same section | Same section |
| Recording | See “Recording in Antigravity” | Neon handles recording and takes | See “Recording in Antigravity” |
| Sonnet work selected within agy | Claude Code keeps its own Sonnet path | [Sonnet work inside agy](#sonnet-work-inside-agy) | An eligible Codex session works directly without launching agy |
| Signatures from the recorded model | Existing Claude session/helper handling | [Signing from agy’s model record](#signing-from-agys-model-record) | the verified Codex identity |
| Noticing new models | Read the public models page and present reminders here. | Read `agy models`. | Read `codex debug models`. |
| Availability | [Models on hold](#models-on-hold) | Same section | Same section |
| [Verifying the Helium rollout](#verifying-the-helium-rollout) | Check observed Claude Code roles and independent review. | Check Helium and inherited helper identity. | Check the queue, installed readers and handoff records. |
| Gmail model choice | [Gmail model choice and connections](../skills/handle-gmails/SKILL.md) | Same Gmail design | Same Gmail design. The installer includes the skill |

## Revision history

| Version | Date | Change |
| --- | --- | --- |
| 1.0.0 | 2026-10-02 | Established the cross-tool order and separated everyday routing from capability. |
| 1.1.0 | 2026-10-02 | Checked signed comments against the author roster. |
| 1.1.1 | 2026-10-03 | Added the Codex review skill to installation guidance. |
| 1.2.0 | 2026-10-10 | Updated Haiku and the comparison effort. |
| 1.3.0 | 2026-10-10 | Derived draft labels from verified signatures. |
| 1.4.0 | 2026-10-15 | Allowed more than one eligible label for demanding coding work. |
| 1.4.1 | 2026-10-15 | Documented how filing tools consume labels. |
| 1.5.0 | 2026-10-16 | Added Argon and consolidated Flash effort settings. |
| 1.5.1 | 2026-10-16 | Corrected the default reviewer for Flash. |
| 1.6.0 | 2026-10-17 | Revised agy selection and shared coding eligibility. |
| 1.7.0 | 2026-10-26 | Added Terra and expanded everyday coding choices. |
| 1.7.1 | 2026-10-26 | Introduced periodic discovery of new models. |
| 1.8.0 | 2026-11-06 | Added the 150-line guideline using review outcomes. |
| 1.8.1 | 2026-11-06 | Updated the rework measurement tools. |
| 1.9.0 | 2026-11-12 | Added the Fable tier. |
| 1.10.0 | 2026-11-13 | Rechecked benchmarks and added Hydrogen. |
| 1.11.0 | 2026-11-14 | Required agy helpers to inherit the selected model. |
| 1.12.0 | 2026-11-17 | Isolated model evidence by conversation. |
| 1.13.0 | 2026-11-19 | Updated the Codex roster and historical ranks. |
| 1.14.0 | 2026-11-20 | Added Neon and expanded architect choices. |
| 1.15.0 | 2026-11-21 | Specified explicit Opus selection on agy. |
| 1.16.0 | 2026-11-22 | Distinguished bounded coding from high-consequence work. |
| 1.17.0 | 2026-11-25 | Added Carbon as an on-demand specialist. |
| 1.18.0 | 2026-11-26 | Preserved author options through work setup. |
| 1.19.0 | 2026-12-05 | Defined how an existing mixed assignment may be claimed. |
| 1.20.0 | 2026-12-12 | Updated Astra and added a threshold for evaluating new candidates. |
| 1.21.0 | 2026-12-14 | Allowed active Astra sessions to take eligible top coding work. |
| 1.22.0 | 2026-12-15 | Unified agy author verification. |
| 1.23.0 | 2026-12-16 | Separated operator effort choices from automated launches. |
| 1.24.0 | 2026-12-17 | Documented when independent helper workflows are useful. |
| 1.25.0 | 2026-12-18 | Separated local builds from authorized live checks. |
| 1.26.0 | 2026-12-18 | Compared effort, coding results, time and cost for Director assignments. |
| 1.27.0 | 2026-12-19 | Specified the separate Claude allowance in agy. |
| 1.28.0 | 2026-12-19 | Added capacity-aware pickup and handoffs. |
| 1.29.0 | 2026-12-19 | Introduced Helium and the Hydrogen migration. |
| 1.30.0 | 2026-12-21 | Updated Claude versions, rank resolution, coordinator eligibility and holds. |
| 1.31.0 | 2026-12-24 | Added rollout checks for independent review after a target change. |
| 1.32.0 | 2026-12-31 | Updated [reviewer selection](#how-the-order-is-used) and [repair fallback](#applying-a-quota-fallback). Clarified the [rank input](#the-tier-order) and [triage source](#triage-which-label-an-issue-gets). |
| 1.33.0 | 2026-12-31 | Allowed agy helpers to run on a named Gemini model and verify its effort. Separated the [helper lint rule](#one-helium-level) from runtime checks. Modified [Starting helpers](#starting-helpers). |
