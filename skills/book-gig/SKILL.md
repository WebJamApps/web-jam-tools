---
name: book-gig
description: Identify eligible venues for target performance weekends, filter by spacing, generate voice-rule-compliant pitches, record Gate 1 and Gate 2 approvals, dispatch batches, and track replies. Use when booking gigs, planning venue outreach, or drafting pitches for target performance weekends.
---

# book-gig — Target Performance Weekend Booking Outreach

Automate identifying eligible live-music venues, filtering them against Josh & Maria's performance history (+- 2 months gig-spacing), triggering `venue-mining` when target density is low, generating personalized booking pitches adhering to `docs/cross-ai-rules.md` voice rules, recording Gate 1 venue-set approval (`POST /outreach/approval/venue-set` via `--record-gate1`), holding the Gate 2 draft copy review loop and recording content fingerprints (`POST /outreach/approval/draft-fingerprints` via `--record-gate2`), dispatching approved batches via `POST /outreach/batch` (`--send --confirm-drafts`), and tracking live venue responses and AI suggestions (`--replies`).

## Invocation

- `/book-gig <weekend> [location]` — Discovery & preview mode (drafts pitches, logs candidate table, outputs clickable HTML artifact link, and automatically opens it in Chrome).
- `/book-gig --record-gate1 "<weekend>" [location] --shown-list <id> [--venues "id1,id2"] [--skip "id3"] [--approver "Josh"]` — Gate 1 venue-set approval mode (records server-side approval of the target venue set via `POST /outreach/approval/venue-set` once Josh approves the candidate table; authorizes ONLY the venue set and nothing else).
- `/book-gig --gate2 "<weekend>" [--tweak-venue "<name|id>" --custom-body "<text>"]` — Gate 2 review mode (drafts every venue in the current Gate 1 run, stores the full drafts, edits and fingerprints with the weekend's report, displays them, and holds; an edit given here is kept for later invocations of the same run).
- `/book-gig --record-gate2 "<weekend>" --confirm-all --shown-drafts <id> [--approver "Josh"]` — Gate 2 copy approval mode (records server-side draft fingerprints via `POST /outreach/approval/draft-fingerprints` for exactly the drafts last displayed, bound to the Gate 1 revision, ONLY upon explicit affirmative whole-batch approval via `--confirm-all` or an explicit batch signoff statement; authorizes ONLY draft copy and nothing else).
- `/book-gig --send "<weekend>" --confirm-drafts` — Batch dispatch mode (sends the run the current Gate 1 approval names with the drafts Gate 2 approved, through `POST /outreach/batch/preflight` and `POST /outreach/batch`; outputs the HTML artifact link and opens it in Chrome; refuses unless both approvals exist for the same Gate 1 revision, the stored review is exactly the approved copy, AND `--confirm-drafts` is passed on the command line). `--venues`, `--venue` and `--skip` are refused at Gate 2 and send: the run is chosen only at Gate 1.
- `/book-gig --replies [weekend]` — Response tracking mode (displays live campaign status table and pending replies, outputs HTML artifact link, and opens in Chrome; replies are recorded through `/handle-gmails`).
- `/book-gig --link-gig <venue-name>` — Gig linking mode (resolves single venue by exact normalized name, matches unlinked gig, and writes `venueId` via `PATCH /gig/:id` to correct a wrong new-versus-returning badge per D-26).
- `/book-gig --hold "<venueId|venueName>" --until <YYYY-MM-DD>` — Contact hold mode (sets `resumeBooking` to resume date at UTC midnight via `PATCH /venue/:id`; also accepts `--resume`).
- `/book-gig --booked-through <YYYY-MM-DD> --venue "<venueId|venueName>"` — Booked-through availability mode (sets `bookedThrough` to target date at UTC 23:59:59.999Z via `PATCH /venue/:id`; accepts `--venue` or `--hold`).
- `/book-gig --clear-hold "<venueId|venueName>" --field <resumeBooking|bookedThrough>` — Clear hold mode (clears the named hold field via `PATCH /venue/:id` when an exclusion reveals a wrong hold date).
- **Location Syntax & Flags:**
  - All locations: `/book-gig "<weekend>" all` or `--all` / `--all-locations` sweeps all eligible venues across all locations without distance or metro filtering (also accepts `"all locations"` or `"everywhere"`).
  - Multi-city compound list: `deno task book-gig "Oct 16-18 and Lynchburg, Blacksburg, Martinsville, Salem, Roanoke, and surrounding areas"`
  - Explicit flag: `deno task book-gig "Oct 16-18 2026" --cities "Lynchburg, Blacksburg, Martinsville, Salem, Roanoke"`
  - Supports `--cities`, `--locations`, `--location`, `--all`, or `--all-locations`.
- **Examples:**
  - `deno task book-gig "Oct 16-18 2026" all` — sweep all eligible venues across all locations without distance or metro filtering.
  - `deno task book-gig "Oct 16-18 2026" --all` — sweep all eligible venues across all locations using the `--all` flag.
  - `deno task book-gig "Oct 16-18 2026"` — sweep all venues across the regional driving radius (~3.5h from Salem, VA) and automatically open the Dark Mode HTML artifact in Chrome.
  - `deno task book-gig "Oct 16-18 and Lynchburg, Blacksburg, Martinsville, Salem, Roanoke, and surrounding areas"` — focus on target cities and their surrounding regional communities, excluding non-target metros.
  - `deno task book-gig "Oct 16-18 2026" --no-open` — generate pitches and logs without automatically opening Chrome.
  - `deno task book-gig "Oct 16-18 2026" "Lynchburg, VA"` — focus on Lynchburg, VA and surrounding area.
  - `deno task book-gig --record-gate1 "Oct 16-18 2026" "Lynchburg, VA" --shown-list <id> --venues "id1,id2"` — record Gate 1 target venue-set approval for specific approved candidate venues.
  - `deno task book-gig --record-gate1 "Oct 16-18 2026" --shown-list <id>` — record Gate 1 target venue-set approval for all eligible candidate venues.
  - `deno task book-gig --gate2 "Oct 16-18 2026"` — draft and display every email in the approved run, and hold.
  - `deno task book-gig --gate2 "Oct 16-18 2026" --tweak-venue "Olde Salem" --custom-body "Hi folks..."` — apply one venue's edit, re-render it into the stored review, and hold.
  - `deno task book-gig --record-gate2 "Oct 16-18 2026" --confirm-all --shown-drafts <id>` — record Gate 2 copy approval for exactly the drafts displayed, upon explicit affirmative whole-batch approval.
  - `deno task book-gig --send "Oct 16-18 2026" --confirm-drafts` — dispatch the approved run with the approved drafts.
  - `deno task book-gig --replies "Oct 16-18 2026"` — show campaign status for target weekend.
  - `deno task book-gig --replies` — check all active outreach campaigns across all target dates.
  - `deno task book-gig --link-gig "Olde Salem Brewing"` — link matching gig to venue by exact normalized name.
  - `deno task book-gig --hold "Tequila's" --until 2027-01-01` — place contact hold on venue until Jan 1, 2027 (`resumeBooking`).
  - `deno task book-gig --venue "Olde Salem Brewing" --booked-through 2026-12-31` — record calendar booked solid through Dec 31, 2026 (`bookedThrough`).
  - `deno task book-gig --hold "Olde Salem Brewing" --until 2027-01-01 --booked-through 2026-12-31` — record both contact hold and booked-through date simultaneously.
  - `deno task book-gig --clear-hold "Martin's Downtown Bar & Grill" --field resumeBooking` — clear a wrongly recorded `resumeBooking` date on a venue.
- **Interactive Fallback:** If invoked without arguments (`/book-gig`), prompt Josh interactively for the target weekend and optional location.

## Workflow

```mermaid
graph TD
    A["Invoke /book-gig <weekend> [location]"] --> B["Fetch Candidates from Backend (GET /outreach/candidates)"]
    B --> C["Apply +- 2 Month Gig-Spacing & Eligibility Filter"]
    C --> D{"Candidate Density Assessment"}
    D -- "Sparse (< 3-5 venues)" --> E["Recommend /venue-mining for Metro"]
    E --> B
    D -- "Sufficient Candidates" --> F["Phase 2A: Propose Candidate Table & Target Selection"]
    F --> G["Josh Reviews & Approves Target Candidates"]
    G --> G1["GATE 1: Record Target Venue Set Server-Side (POST /outreach/approval/venue-set)"]
    G1 --> H["Phase 2B: Render Drafts & Dark HTML Artifact Review in Chrome"]
    H --> H1{"Josh Feedback"}
    H1 -- "Tweak Requests" --> H2["Per-Venue Tweak Re-Render (--gate2 --tweak-venue ...)"]
    H2 --> H
    H1 -- "Explicit Whole-Batch Approval" --> I["GATE 2: Record Draft Fingerprints Server-Side (POST /outreach/approval/draft-fingerprints via --confirm-all)"]
    I --> J["Dispatch Outreach Batch (deno task book-gig --send ... --confirm-drafts)"]
    J --> K{"Dual Refusal Gate: CLI & Server Check"}
    K -- "Missing Gate 1, Missing Gate 2, Fingerprint Divergence, or Missing --confirm-drafts" --> K1["REFUSE DISPATCH (Fail Closed)"]
    K -- "Both Gate 1 & Gate 2 Match + CLI --confirm-drafts" --> L["Calls POST /outreach/batch, CCs Josh+Maria, Logs Touches"]
    L --> M["Track Responses (deno task book-gig --replies)"]
    M --> N["Fetches Pending Replies & Renders Status Table"]
```

### 1. Resolve Target Weekend & Location
- Parse natural date ranges (`Oct 16-18 2026`) or ISO strings (`2026-10-16`).
- Parse optional location (City/State e.g. `Lynchburg, VA`, Zipcode e.g. `24502`, or metro slug).

### 2. Candidate Discovery & Gig-Spacing Exclusion
- Calls `web-jam-back` `GET /outreach/candidates?targetDates=...`:
  - Automatically filters to `outreachEligible !== false` venues with valid contact email.
  - Excludes venues that already have active outreach campaigns for the requested weekend.
  - Enforces the **+- 2 month gig-spacing rule** (`excludeUpcomingGigVenues`): excludes any venue where Josh & Maria are performing within 60 days of the target weekend.
  - Sorts and prioritizes venues matching the requested City, State, or Zipcode.

### 3. Density Check & Venue Mining Trigger
- If candidate coverage in the target area is sparse (< 3–5 venues), the skill offers to run `/venue-mining metro <slug>` to harvest net-new venues first.
- New venues are added to MongoDB with verified street addresses and booking emails via `POST /venue`.

### 4. Two-Stage Approval Gate: Gate 1 (target venue set approval) & Gate 2 (draft email review loop and content fingerprint approval)

Batch outreach dispatch is protected by two mandatory, independent, non-fungible hard gates (D-39, D-40, D-41, D-45): Gate 1 (target venue set approval) and Gate 2 (draft email review loop and content fingerprint approval). AI assistants on all surfaces must strictly distinguish between target venue selection and draft copy approval:

#### Phase 2A: Target Venue Set Approval & GATE 1 Recording
- Present candidate proposal tables to Josh in chat, strictly separating actionable targets from excluded audit listings:
  1. **Eligible Candidate Venues for <weekend> (<count>):** Displays only pitchable venues (valid `_id`, booking email, and not marked excluded) that can receive pitch drafts:
     `| # | Venue Name | City, State | Contact | Phone | Booking Email | Spacing Status |`
     A venue already pitched for the weekend shows `Pitched <date>, no reply recorded` as its status. Keep that label word for word in the chat table; it states what the records hold and does not mean the mailbox was checked.
  2. **Excluded / On-Hold Venues (<count>):** Report the CLI-generated categorized audit summary directly (`formatExcludedAuditSummary` output in stdout), which groups excluded venues into distinct categories (Gig Spacing Conflicts, Active Cooldowns, Seasonal Holds, Direct Chat Active, Outside Target Area, etc.) with specific venue names and dates/details (e.g. `Long Way Brewing (Dec 12, 2026 Show)`). Never manually transcribe rows from the ASCII table into chat summaries to prevent misattribution errors.
- Josh reviews candidate eligibility from the primary eligible candidate table and approves or refines the target venue list (e.g. approving specific IDs with `--venues` or skipping with `--skip`, or approving all proposed candidates).
- **GATE 1 RECORDING:** Immediately upon receiving Josh's approval of the target candidate list, the AI assistant MUST record Gate 1 approval server-side:
  - CLI: `deno task book-gig --record-gate1 "<weekend>" [location] --shown-list <id> [--venues "id1,id2"] [--skip "id3"] [--approver "Josh"]`
  - Client API: `recordGate1Approval({ weekend, venueIds, approver: "Josh" })` calling `POST /outreach/approval/venue-set` on `web-jam-back`.
  - Payload: `{ batchId, weekend, targetWeekend, venueIds, activeVenueIds, reapproveVenueIds, expectedRevision, approver, notes, metadata }`; the reply carries the new `revision`.
- **STRICT HARD GATE INVARIANTS (D-39 / D-41):**
  - **Gate 1 authorizes ONLY the target venue set and NOTHING else.**
  - Recording Gate 1 approval does **NOT** authorize draft pitch copy and does **NOT** authorize email dispatch.
  - Approval of draft copy or permission to send must **NEVER** be inferred from candidate list approval or Gate 1 recording.
  - **The run and the weekend history** (requirements: `~/Dropbox/web-jam-llms/gig-outreach/gig-outreach-design-2026-09-18.md`, "Sending the April eligible list through both approvals"): `--record-gate1` first reads the stored approval and prints it beside the run: the history, the run, the new venues, the already pitched venues it renews, and the stored venues kept out of the run. The run (`activeVenueIds`) is exactly the distinct eligible venues Josh approved, counted once each. The history (`venueIds`) keeps every venue ever approved for the weekend; a venue dropped from the run stays in it, is not renewed and gets no draft. An already pitched venue in the run is shown with its pitched label and renewed explicitly (`reapproveVenueIds`), which is what makes it due a follow-up. The write names the revision it read (`expectedRevision`); HTTP 409 means another approval was recorded meanwhile, and the run reads it again. A reply with no `revision` is refused, because copy approval and preflight cannot be bound to it. `--record-gate1` records only the eligible list Josh was shown: the weekend's stored report records the eligible venues its page lists, and when the current list differs, or no list was shown, the step prints the revised list and records nothing. Run discovery to display the revised list, let Josh approve it, then record again. Every publishing step prints the report link and the IDs of what the page shows (`Eligible list ID shown`, `Email drafts ID shown`), and the page shows them above the table and the email cards; the link carries both IDs and that publish's token as `v`, which the command also stores as the report's `publishToken` ("Publish-token check on report links"). While the weekend's report is still that publish, the link opens it; once another run replaces it, the link opens a page saying the report was replaced (HTTP 410) and never shows the newer copy. `--record-gate1` names the eligible list ID from the presentation Josh approved with `--shown-list`, and refuses when it is missing or when another run has since replaced the weekend's report with a different list.
  - **The lookup could not run** — a non-2xx status other than 404, an unparseable body, an expired token, or a dropped connection. **Refused (fails closed)**; no POST is made.
  - **FORBIDDEN ACTION:** AI assistants are **STRICTLY FORBIDDEN** from executing `deno task book-gig --send` when the user approves target candidates or when Gate 1 is recorded. Gate 1 satisfies only the venue-set check; dispatch requires both Gate 1 and an independent Gate 2 draft copy approval record.

#### Phase 2B: Pitch Copy Review Loop & GATE 2 Recording
- Provide the generated pitch previews and clickable Dark Mode HTML review artifact link (automatically opened in Chrome) so Josh can inspect the exact rendered pitch emails:
  - Subject lines, salutations, body copy, and venue contact details.
  - Verification that email drafts strictly conform to `docs/cross-ai-rules.md` **Voice Rules**:
    - First-person singular ("I", "my wife Maria", "my wife and I play as Josh and Maria, an acoustic duo out of Salem, VA").
    - Salutation: `Hi,` or `Hi [Name],` (never "Dear [Title]").
    - Zero banned marketing hype words (`exciting`, `opportunity`, `passionate`, `thrilled`, `reach out`, `circle back`, `truly admire`, `deep connection`, `great addition`, `perfect fit`, `your spot`).
    - Warm coffee-shop conversational tone.
    - Preserves personal hooks (e.g. "son lives in Rustburg" or past performance note).
- **Template Divergence Check (D-50):** Every rendered email is checked against its stored `Template` record before artifact display or Gate 2 approval. Divergence outside declared placeholders refuses the batch. Per-venue customizations must travel through declared custom slots (`[Custom Intro]`, `[Custom Body]`).
- **Repeat Pitch Copy:** A venue already pitched for the weekend gets the follow-up stage of its relationship: `second-pitch-returning` (a past gig), `second-pitch-upcoming` (a booked gig and no past one) or `second-pitch` (neither). The template check accepts these stages and `[First Pitch Date]` and `[Next Gig Date]`. A first pitch drafted for an already pitched venue is a divergence and refuses the batch. A venue the backend returns no draft for (a missing follow-up template is one cause) refuses the run, naming it, and so does a draft returned twice or for a venue not asked for; fix the venue or its template, or change the run at Gate 1 when Josh says to. A follow-up always opens with its template's own line, even when the venue has a call or visit on record; reword one only when Josh asks, through the tweak loop. The preview request carries the weekend's dates beside the readable label so the backend can draft the follow-up.
- **Interactive Tweak Loop (D-44):** Gate 2 is an interactive review loop, not a single yes/no. Josh may request tweaks to individual emails (e.g. `deno task book-gig --gate2 "<weekend>" --tweak-venue "<name|id>" --custom-body "<text>"`). That one email is re-rendered into the review; other venues are untouched. The run holds at Gate 2 and does NOT record fingerprints. An edit must name exactly one venue in the run, and it cannot be given in the same step as the approval.
- **The Review Carried Across Invocations:** `--gate2` drafts exactly the current Gate 1 run, for every location, and stores the full subject, rendered HTML, per-venue edits and fingerprint of each draft, with the batch ID, Gate 1 revision, explicit weekend and readable date label, in the weekend's report. A later invocation of the same run keeps the stored edits. A review stored for an earlier Gate 1 revision carries nothing and cannot be approved. A run venue no longer eligible refuses the step, naming it. If the stored review cannot be read, the step refuses rather than starting over. A review that could not be saved with the report refuses the step, because the drafts on screen are then not the ones approval reads. Copy approval needs the report page to show exactly the stored review's drafts; if a later run replaced them, display the run again with `--gate2` first.
- **What Closes Gate 2 (D-45):** Gate 2 closes ONLY on an explicit affirmative approval of every draft in the batch in its entirety, covering the full text of every email as finally rendered:
  - CLI: `deno task book-gig --record-gate2 "<weekend>" [location] --confirm-all --shown-drafts <id>` (or explicit whole-batch signoff statement in `--notes`).
  - In chat: Unambiguous affirmative approval of the whole set (e.g. "approve all drafts", "approve batch in full", "drafts look good, send them all").
- **What NEVER Closes Gate 2 (Anti-Inference Invariant):**
  - Approval is **NEVER** inferred from the tweak loop going quiet or silence.
  - Approval is **NEVER** inferred from approving a single venue's wording ("Olde Salem looks good").
  - Approval is **NEVER** inferred from approving a sample, subject lines, or summary.
  - Approval is **NEVER** inferred from passing remarks ("looks fine", "ok", "cool").
  - Approval is **NEVER** inferred from Gate 1 / candidate list approval ("I approve the venue list").
  - Approval is **NEVER** inferred from negations, refusals, or questions ("do not approve drafts", "why would I approve?").
- **GATE 2 RECORDING:** Upon explicit whole-batch approval, SHA-256 content fingerprints of every rendered email draft are computed and recorded server-side:
  - CLI: `deno task book-gig --record-gate2 "<weekend>" [location] --confirm-all --shown-drafts <id> [--approver "Josh"]`
  - Client API: `recordGate2Approval({ weekend, approver: "Josh", draftFingerprints, venueApprovalRevision })` calling `POST /outreach/approval/draft-fingerprints` on `web-jam-back`.
  - **What is approved:** the fingerprints of the drafts last displayed, from the stored review. The approval names the email drafts ID printed by the `--gate2` step Josh read with `--shown-drafts`; the ID covers the batch ID, the Gate 1 revision and the publish that showed the drafts, as well as the drafts, so identical copy shown for an earlier revision, or published again after another review replaced it, has a different ID. It refuses when the ID is missing, when it was shown for an earlier revision or an earlier publish, or when another review has since replaced the drafts on the weekend's report, even under the same Gate 1 revision. The drafts are rendered again first; if any changed, is missing, or is extra, nothing is recorded, the current drafts are stored and displayed, and Josh reads them before approving again.
  - **Invalidation:** Any subsequent tweak to copy, or a new Gate 1 revision, invalidates the approval and re-opens Gate 2; the backend refuses a stale revision with HTTP 409.
  - **Independence (D-39 / D-41):** Gate 2 authorizes copy and nothing else. Approving copy does not approve a venue set, and approving a venue set does not approve copy.

### 5. Approved Batch Outreach Dispatch & The Two Refusals (design Step 6 / D-39 / D-48)

Batch outreach dispatch is protected by two distinct, mandatory refusals operating in series:

1. **Command-Line Refusal (CLI Guard):**
   - The `--send` command strictly requires `--confirm-drafts` on the command line:
     - `deno task book-gig --send "<weekend>" --confirm-drafts`
     - The send reads the Gate 1 run, the Gate 2 approval and the stored review, refuses unless all three belong to the same revision and the review is exactly the approved copy, and dispatches the approved drafts without drafting again. It takes no venue selection. When no run venue is still listed as due, the send reads the weekend's pitch records: the run is finished only if each venue was pitched under this approval, by web-jam-back's preflight rule: a valid approval time, a valid pitch time at or after it, and a record whose date range overlaps the weekend by full timestamp. An unknown approval time never counts as finished. A venue that dropped out instead (a reply, a hold, a filled weekend), or a history that cannot be read, refuses the send, naming the venue, and the list goes back to Josh for a revised Gate 1.
   - If `--confirm-drafts` is omitted, the CLI fails closed immediately before touching the network:
     > `Batch outreach dispatch requires explicit draft confirmation via --confirm-drafts.`
   - This prevents agent conflation at the invocation boundary.

2. **Server-Side Backend Refusal (API Guard):**
   - `POST /outreach/batch` on `web-jam-back` verifies both stored approval records against the incoming batch payload:
     1. **Both approvals present and matching:** A valid Gate 1 approval record exists for this batch/weekend, the batch's venues are exactly the run's venues still due a pitch under that approval, and a valid Gate 2 approval record exists whose stored fingerprints match the re-rendered drafts -> **batch sends**.
     2. **Either approval absent, or divergent:** Missing Gate 1 record, missing Gate 2 record, venue set mismatch, or any email draft diverging from its approved fingerprint -> at the whole-batch check (the pre-flight, item 3) **refuses the entire batch in full and sends nothing**. No partial sends: venues that still match are never dispatched on their own. If an approval record changes, or one email stops matching its fingerprint, after the pre-flight passed, the next send call sends nothing and the dispatch ends; emails already sent stay sent and are reported (item 3).
     3. **Lookup or comparison failure:** Cannot read approval records, network error, or verification failure -> **refuses (fails closed)**.

3. **Pre-flight, then Time-Limited Send Calls (Heroku 30s Timeout Protection; web-jam-tools#1107, web-jam-back#1120; design Step 6, D-74/D-75/D-76):**
   - `--send` first calls `POST /outreach/batch/preflight` once for the whole remaining venue set, carrying the batch ID and the Gate 1 revision. The pre-flight checks both approval records, that the batch is exactly the run's venues still due, and every email's fingerprint, and **sends nothing**; a partial or extra batch is refused, and a stale revision gets HTTP 409. On success the backend stores the checked set and returns a `dispatchId`.
   - It then repeats `POST /outreach/batch` carrying only that `dispatchId` (nothing that chooses venues). Each call sends the next unsent venues for about 12 seconds and replies with what it sent, what it skipped and why, and a `remaining` count. `dispatchBatchOutreach` repeats the call until `remaining` is 0, aggregating sent, skipped and records, and the CLI prints running totals (sent so far / skipped so far / remaining) after each call. The venue list is never sliced on the client and there is no fixed chunk size.
   - A pre-flight refusal (HTTP 403 or 500) means no send call is made and nothing goes out; the run reports the refusal reason.
   - A refusal on any send call stops the loop at once and ends the dispatch. Emails already sent stay sent. The run reports how many were sent before the refusal (the partial result is also published to the report) and names every venue left unsent by venue name. Re-running starts a new pre-flight over whatever remains unpitched, so resuming never re-mails a venue.

- **Strict Prohibition for AI Assistants:** AI assistants on all surfaces (Claude Code and agy/Antigravity) are **STRICTLY PROHIBITED** from executing `--send` based on venue list approval alone, without explicit whole-batch draft approval, or without `--confirm-drafts`.
- Dispatches pitch emails to candidate booking contacts, CCs Josh and Maria (`joshua.v.sherman@gmail.com`, `chemmariasherman@gmail.com`), initializes active campaigns in MongoDB (`status: 'sent'`), and logs email touches on venue timelines.

### 6. Live Response Tracking (`--replies`)
- Track replies and campaign progression:
  `deno task book-gig --replies [target-weekend]`
- Displays live campaign status table and pending replies without scanning (replies are recorded through `/handle-gmails`).
- Fetches pending replies (`GET /outreach/replies/pending`) and active campaigns (`GET /outreach`), rendering a status table with live lifecycle badges (`sent`, `replied`, `interested`, `booked`, `not-interested`, `no-response`, `target-filled`), sent dates, and response snippets.
- Highlights pending AI suggestions for review (`intent`, `confidence`, `suggestedAction`).
- **Responsive Dark Mode HTML Artifact & First-Party URLs:** The database-served report at `https://www.web-jam.com/outreach/report/<weekend>` (via `POST`/`GET /outreach/report`) is the only durable copy — a second batch for the same weekend reads it back and merges into it. No file is ever written under `~/Dropbox/`. The run also writes the same rendered HTML to a disposable local scratch file purely so it can open immediately in Chrome; that file is never read back. Outputs both the live web-jam.com URL and the local `file://` link in chat / terminal logs, and automatically launches Google Chrome in the background to display the artifact (with `--no-open` supported for headless/CI runs).

## What It Refuses to Do

| It refuses to | Because |
|---|---|
| Auto-send outreach without explicit draft approval and `--confirm-drafts`, or dispatch based on venue target approval alone (Gate 1) | Two-stage approval gate requires distinct signoff (D-39): Gate 1 authorizes ONLY the target venue set (recorded server-side via `POST /outreach/approval/venue-set`), while Gate 2 authorizes rendered draft copy (recorded server-side via `POST /outreach/approval/draft-fingerprints`). Dispatch requires `--send --confirm-drafts` and fails closed if either gate or `--confirm-drafts` is missing. AI assistants are strictly forbidden from executing `--send` when candidates or venue lists alone are approved. |
| Infer draft copy approval from silence, tweak requests, partial reviews, or venue list approval | D-45: Gate 2 closes ONLY on an explicit affirmative approval of the entire batch in its entirety. Tweak requests, passing remarks ("looks fine"), partial reviews ("venue 1 approved"), silence, negations/refusals, and venue-list approvals are strictly rejected as approvals. |
| Dispatch when rendered copy diverges from stored Template records | D-50: Every rendered email must match its stored Template record with substitutions strictly confined to declared placeholders. Any fixed prose divergence refuses the batch. |
| Dispatch when email drafts diverge from Gate 2 approved fingerprints | design Step 6 / D-39: `POST /outreach/batch/preflight` re-renders each draft and compares SHA-256 content fingerprints against Gate 2's stored record, and each send call re-checks a draft immediately before sending it. Any mismatch at the pre-flight refuses the entire batch in full and sends nothing (no partial sends); a mismatch found later ends the dispatch and reports what was already sent and which venues are unsent. |
| Re-select venues at Gate 2 or send (`--venues`, `--venue`, `--skip`) | The run is chosen once, at Gate 1, and copy approval and preflight are bound to its revision (`~/Dropbox/web-jam-llms/gig-outreach/gig-outreach-design-2026-09-18.md`, "Sending the April eligible list through both approvals"). Changing the run means showing Josh the list and recording Gate 1 again. |
| Approve or send drafts other than the ones displayed for the current Gate 1 revision | The stored review is the copy Josh read. A changed, missing, extra or duplicate draft, a review for an earlier revision, or one that cannot be read refuses the step; nothing is recorded or sent. |
| Record a Gate 1 approval, review or approve drafts, or send, when an approval lookup could not be completed | Fail closed. A non-2xx status, unparseable body, expired token, or dropped connection is indistinguishable from "no approval exists" to the caller, so proceeding would overwrite a prior approval through the backend's upsert on the strength of a failed network call. No POST is made. |
| Pitch venues within +- 2 months of a booked gig | Preserves local audience draw and venue spacing commitments. |
| Pitch venues with active outreach campaigns for that weekend | Prevents embarrassing duplicate outreach to venue managers. |
| Use corporate marketing copy or banned hype words | Violates cross-AI voice rules. Tone must remain genuine and personal. |
| Invent unverified claims or musical genres | Anti-hallucination rule: only state facts given by Josh. |

## Rules moved from AGENTS.md

These rules apply to this skill's kind of work only, so they live here instead of in the
always-loaded `AGENTS.md`.

16. **Never Invert Negative/Unset Flag Semantics & Never Overwrite Qualifying Context:** When
    consuming backend reason or eligibility flags (such as `resumeBookingExpired`), never assume
    `false` means the opposite state is active (`false` indicates no hold was set/expired, not an
    active hold). Client badge logic must inspect explicit positive signals (e.g., future
    `resumeBooking`) and must never overwrite server-authoritative qualifying fields
    (`reason.spacingNote`). Candidate filter/rank pipelines must shallow-clone items rather than
    mutating caller objects in place.

18. **Positive Signal Verification for Compound Inferred States & Date Math Fidelity:**
    - **Positive Signal Verification for Compound Inferred States:** Never infer state from a
      default or ambiguous negative flag alone (e.g. `outreachEligible: false`). Always verify the
      positive qualifying signal (e.g. active conversation evidence in `notes`) required by the
      specification. On systems like `web-jam-back`, negative flags are often unvetted defaults or
      permanent opt-outs rather than active alternative workflows.
    - **Endpoint Query Alignment & Date Math Fidelity:** Client-side enrichment helpers must mirror
      backend filtering sets (e.g. querying both `sent` and `replied` for cooldowns) and
      calendar-month arithmetic (`setMonth` instead of 30-day fixed duration approximations) to
      prevent boundary records from falling through without badges.


## Description Detail & Triggers

Identify eligible venues for target performance weekends, filter by +- 2 months gig spacing, trigger venue-mining when density is sparse, generate voice-rule-compliant pitches, record Gate 1 venue-set approval, hold Gate 2 draft copy review loop and record fingerprints (--record-gate2), dispatch approved batches (--send --confirm-drafts), and track venue replies (--replies). Triggered by /book-gig <weekend> [location], "book gig", or "book gigs".
