---
name: venue-mining
description: Mine net-new live-music venues for the gig-outreach DB by sweeping local events publications, artist histories, or venue sites, creating verified records. Use when discovering new live-music venues, running metro sweeps, or enriching venue contact details.
---

# venue-mining

Grow the venue DB (`web-jam-back` Mongo, master) with net-new, verified live-music venues. Historical runs 1–5 live in `runs.md` next to this file (archived; active sweep history is queried via `GET /venue-mining/sweep`). Success metric = net-new venues created, NOT seed-calendar coverage.

## Authoritative design

Before running, read the named sections of `~/Dropbox/web-jam-llms/gig-outreach/gig-outreach-design-2026-09-18.md`. If that path cannot be read, **STOP** and name the full path — never reconstruct its rules from memory:

- `"Finding a booking email"` (and D-49 in Appendix B) — contact discovery routes and probed-domain eligibility.
- `"Automated venueType classification in venue-mining"` — Step 4 heuristics, Step 5 table format, and Step 6 payload (the `ZIP` / `zipCode` column and field in subsections 2 and 3 are not yet implemented in `skills/venue-mining/*.ts`).
- `"Backfilling venueType for existing database venues"` — `deno task venue-tag:backfill-types` workflow.

## Invocation

- `/venue-mining metro <name>` — seedless sweep of one metro's events publication
- `/venue-mining artist <name>` — harvest every venue that artist has played
- `/venue-mining venue <name>` — verify viability + enrich contacts for ONE venue (also the refresh path for an existing DB record)
- `/venue-mining email` (or providing an inbound booking email thread) — process venue contact updates and outreach campaign outcomes from inbound replies

## sources.yaml (registry — same dir as this file)

One entry per metro: `slug, label, driveTier (<1.5h | 1.5-2.5h | 2.5-3.5h)`. The sweep process never edits `sources.yaml`.

- **Cooldown: 6 months.** Evaluated against `GET /venue-mining/sweep?metroSlug=<slug>`. If the latest sweep is under 6 months old, **REFUSE** the sweep and tell Josh when it unlocks — he can explicitly override (`--force`).
- **Re-sweeps are incremental**: only scan issues/listings published since the latest sweep date in the DB, never the full archive again.
- **Publication metadata**: resolved from the metro's newest sweep record, or supplied via `--url` during discovery. Discovering an unswept metro's local events publication (with real archive depth) is step one; national aggregators bot-block (403) and tourism calendars are noise.
- Region is capped at ~3.5h drive from Salem VA. Adding metros = Josh's call.

## Procedure

1. **Resolve source** — look up the metro in `sources.yaml` and query `GET /venue-mining/sweep?metroSlug=<slug>` for cooldown enforcement and publication metadata (or pass `--url` if unswept). When `publication.type` is supported (today, `scenethink`), run `deno task venue-mining:sweep <metro>` for source resolution, cooldown enforcement, harvesting, geographic/non-music filtering, and DB deduplication.
2. **Harvest** (delegate: cheap subagents — see Guardrails) — sweep the publication archive (12-mo for a first sweep, delta-since-lastSwept for re-sweeps), collecting venue names with dates/acts as evidence. Use `deno task venue-mining:sweep` when `publication.type` is supported; when `publication.type` is unsupported or null, fall back to parallel cheap subagents.
3. **Dedupe** — `GET /venue`; match **by name** (never a remembered `_id`). Drop venues already in the DB, active OR archived.
4. **Verify** (delegate: cheap subagents, batched — see Guardrails) — for each new candidate confirm: real venue, recurring live-music programming, size fit (reject theaters/large halls), email + phone + website + **street address**. Look up a website and booking email by every open route:
   - Check the public Google Business / Google Maps listing for its published website URL and exact street address.
   - Follow publication links and links on already-fetched pages (see `"Finding a booking email"` in the design doc).
   - If those come up empty (rate-limited search or social-only results), probe predictable domain variants via `deno task venue-contact:extract` or HTTP probe (see `"Finding a booking email"` for the hospitality TLD list) before falling back to Facebook or phone-only.
   - Collect address in order: (a) venue website (contact/about/footer), (b) Google Business listing, (c) swept publication. For JS-heavy sites, render with Playwright first. Address must be drivable (real street number + street name; no "downtown `<city>`", PO box, or chain HQ mailing address); prefer the exact Google Business address. **If no usable address exists after exhausting these sources, skip the venue and report it to Josh** (see Skipped venues). Note evidence counts (dates sampled, acts) and email source attribution.
   - **Automated `venueType` classification (D-78):** classify each candidate into `PubFestivalBrewery`, `MidRangeCafeBar`, or `Originals` per `"1. Step 4 (Verify/Enrich) Classification Heuristics"` in the design doc (using contextual LLM fallback only on zero or competing keyword matches; leave ambiguous candidates `undefined` for review).
5. **Propose in chat** — ONE phone-readable table with complete evidence columns (`#`, `Venue Name`, `City, ST`, `Type`, `Address`, `Booking Email`, `Email Source`, `Phone`, `Website`, `Status`), formatted per `"2. Step 5 (Propose in Chat) Proposal Table"` in the design doc (the `ZIP` / `zipCode` column and field shown in subsections 2 and 3 are not yet implemented in `skills/venue-mining/*.ts`). Josh approves a subset and can adjust any `venueType` inline before saving. Show addresses exactly as sourced (backend normalizes them).
6. **Create** — ONE batched script call issuing `POST /venue` upserts (single approval click). Include provenance in `notes` (publication, sweep date, issue ref), `outreachEligible` per Eligibility rule below, and vetted/edited `venueType` (so venues with verified emails enter `Pitch-Ready` rather than `Needs Type` on `https://web-jam.com/admin/venues`). **Every venue MUST have a street address** — no placeholder, no `"TBD"`. Show the server-returned address when confirming creation.
7. **Record sweep** — for `metro` sweeps, run:
   ```sh
   deno task venue-mining:record-sweep \
     --metro <slug> \
     --swept-at <YYYY-MM-DD> \
     --pub-name "<name>" \
     --pub-url "<url>" \
     [--pub-api "<api>"] \
     [--pub-type <type>] \
     --venues-created <N> \
     [--coverage-area "town1,town2,..."] \
     [--exclude-keywords "kw1,kw2,..."] \
     --notes "<notes>"
   ```
   Pass the publication, coverage area, and exclude keywords this run actually used (printed under `Source:`). Omitted values copy from the previous sweep (api/type only if URL is unchanged). **The run is not done until this prints "Sweep recorded".** On `"NOT recorded"` or `"already recorded"`, report the error and retry command to Josh — never report the run as complete. `artist` and `venue` modes do NOT record a sweep, and no PR/commit/edit to `runs.md` or `sources.yaml` is needed.

## Skipped venues (real candidates dropped for lack of address)

If a real, recurring live-music venue lacks a usable address after exhausting website + Google Business + publication sources, report it to Josh under **Skipped venues**:

- Venue name + city
- Sources already checked (so Josh doesn't repeat work)
- Links to help finish the lookup: website URL and Facebook page URL if visible (linking is fine; scraping is not)

Josh supplies the address via `/venue-mining venue <name>`, and the agent creates the record once the address is sourced.

## Hand back venues with no reachable email

Every run ends with an explicit hand-back list of venues left without a viable email (never a silent blank):

- Venue name + city
- **Why**: `web form only` / `phone only` / `Facebook only` / `login-walled`
- Phone number, if found
- Website URL and **Facebook page URL** if visible (linking only; never scrape)

These venues keep `outreachEligible: false` until a real email exists. **Record the Facebook page URL in the venue's `notes` field** as a dated line (there is no `facebookUrl` field yet — that is `web-jam-back#895`).

## Enrichment for existing venues (`venue` seed mode)

Source the SAME field set as a new venue (**street address, email, phone, website**) via website (Playwright-render empty shells), Google Business metadata, domain probing, and publication. **Write back EVERY field sourced that is currently empty or wrong** in one `PATCH /venue/<_id>` per venue (partial merge — omitted fields stay untouched). Hold back only genuinely uncertain values (e.g. conflicting addresses); never invent values.

## Email response handling mode (inbound booking replies)

When Josh provides an inbound booking email reply or thread (never scrape the inbox or send unassisted):

1. **Venue contact updates (`PATCH /venue/<_id>`)**: propose newly sourced `contactName`, `secondaryEmail`, dated `notes` (booking policies, lead times, PA specs), `phone`/`website`/`address`, and `outreachEligible` (e.g. `false` if they stopped hosting live music).
2. **Outreach outcome updates (`PUT /outreach/<_id>`)**: locate the outreach record and propose `"target-filled"` (with `targetWeekend`: `"YYYY-MM-DD"`), `"not-interested"`, or `"booked"`.
3. **Approval & boundaries**: present all proposed updates together in a phone-readable table for Josh's review first. Executing `PATCH /venue/<_id>` and `PUT /outreach/<_id>` requires an active session approval token covering `/venue/*` and `/outreach/*` (or `/outreach/:id`). Direct dispatch (`POST /outreach/batch`, `POST /outreach/pitch`) remains strictly blocked.

## Eligibility rule (settled 2026-07-02, reconciled with D-49)

- **Source strength governs `outreachEligible`** (full rule in `"Finding a booking email"` and D-49 in the design doc):
  - **Published link** (venue website, Google Maps / Business listing, swept publication): viable booking/general email (`booking@` or `info@`) → `outreachEligible: true`.
  - **Probed domain**: viable email from an unlinked/probed domain flips `outreachEligible: true` **only** under the D-49 self-identification test in the design doc or Josh's explicit approval during review; otherwise `outreachEligible: false`.
  - **Wrong-purpose inbox** (`catering@`, events-form-only, `private-parties@`) or no email → `outreachEligible: false`; note why.
- Apply identically in `venue` seed mode (flip `true` when sourcing a viable email; flip `false` with a note if dead/wrong-purpose).
- **NEVER pitch.** No `POST /outreach/*`, no template sends. Flipping `outreachEligible` marks a venue pitchable; it never sends anything.

## Guardrails

- **NEVER scrape Facebook.** Linking FB pages in skipped/hand-back reports is fine; scraping is not. FB-only leads → report.
- **Street address is REQUIRED for every `POST /venue`.** No placeholders, no `"TBD"`, no null — skip and report instead. Never invent an address.
- `POST /venue` only for NEW venues (dedupes by email else name+city; duplicates on null city). Fix existing records with `PATCH /venue/<_id>`. `DELETE` archives.
- **Send addresses as typed**; the backend (`web-jam-back#987`) normalizes them. Confirm creates using the server-returned value.
- API: `https://webjamsalem.herokuapp.com`, Bearer token at `~/WebJamApps/web-jam-llms/web-jam-llm.token`. Batch venue writes from the main session.
- **Delegation:** harvest/verify run on cheap subagents with self-contained prompts; the main session resolves the source, reviews output, talks to Josh, and performs batched writes:
  - **Claude Code surface:** `Agent` tool with `model: "haiku"`.
  - **Antigravity (`agy`) surface:** `invoke_subagent` with `Model: "inherit"`.
- **Backend Mutation Guard & Outreach Boundary (`web-jam-tools#1021`):** All HTTP mutations (`POST`, `PATCH`, `PUT`, `DELETE`) against `https://webjamsalem.herokuapp.com` are guarded by `hooks/block-backend-mutation.sh`.
  - **Venue writes require approval:** `POST /venue` and `PATCH /venue/:id` require an active approval token minted via `deno task backend-approval-token` (default `~/.claude/state/backend-approval-token.json`, override `BACKEND_APPROVAL_TOKEN_PATH` / `VENUE_APPROVAL_TOKEN_PATH`), approved by Josh. Ad-hoc ungated `fetch()` or `curl` is refused.
  - **Strict skill boundary:** Outreach endpoints (`/outreach/*`) and outreach task invocations (`book-gig`, `outreach:check-replies`, `outreach:preview`) are unconditionally blocked during venue-mining tasks (`web-jam-tools#1021 "hooks/backend-guard: guard production backend mutations and enforce venue-mining skill boundaries"`).
  - **Authorized outreach outcome updates:** Only in email response handling mode, `PUT /outreach/:id` (`target-filled`, `not-interested`, `booked`) is allowed with an active approval token covering `/outreach/*` or `/outreach/:id`. Direct dispatch (`POST /outreach/batch`, `POST /outreach/pitch`, pitch generation) remains strictly blocked.

## POST /venue example payload (with required address and venueType)

```json
{
  "name": "Starr Hill Brewing",
  "city": "Roanoke",
  "usState": "VA",
  "address": "2027 Mountain Ave SE",
  "email": "events@starrhill.com",
  "phone": "+1-540-555-0123",
  "website": "https://starrhill.com",
  "venueType": "PubFestivalBrewery",
  "outreachEligible": true,
  "notes": "First sweep of Roanoke Rambler, 2026-07-19. Issue wjt#208."
}
```

Every field except `phone` is expected; `phone` may be null if not found. The `address` and `venueType` fields are mandatory.

## Rules moved from AGENTS.md

These rules apply only to this skill's work:

- **Three-Outcome Fail-Closed Harvesting & Sweeps:** External data sweeps and calendar harvesters enforce explicit three-outcome logic:
  - _Cooldown Gates:_ (1) ready → proceed; (2) locked → refuse with duration remaining, exit 1; (3) unparseable/error date → fail closed (locked; requires `--force`).
  - _Data Sources:_ (1) HTTP 200 + valid JSON → process; (2) non-200, network failure, or unparseable payload → fail closed, exit 1; (3) unsupported or missing publication type → fail closed, exit 1.
  - _Database Deduplication:_ (1) valid array response → deduplicate; (2) failure, timeout, or non-array → fail closed, exit 1; (3) explicit bypass (`--no-dedup`) → proceed without DB call and label output as not deduplicated.
- **Word-Boundary Matching on Entity Classification:** Entity filtering keywords (non-venues, large halls, theaters) must use word boundaries (regex or whitespace padding), never naive substring `includes()`, preventing false positives (e.g. "Macarena Grill" matching "arena"). Shared lists keep portable generic keywords (`theater`, `theatre`, `pavilion`, `amphitheater`); venue-specific proper nouns stay in local registry configs.
- **Clean Project Boundary Isolation:** Pipelines scoped to one project (e.g. live acoustic duo booking) must never add side-channel leads or bifurcations for other brands/ensembles (e.g. TimShermanMusic). Drop unfit venues cleanly at the boundary.
- **Propose-Then-Apply Backfill CLI Discipline:** Bulk tag-classification CLIs (e.g. `deno task venue-tag:backfill-types`) default to dry-run preview without DB writes. Require explicit `--apply` (affirmative only on `true`, `yes`, `1`, bare flag; fail closed on malformed/negative values), explicit `--overwrite` opt-in so existing values persist by default, and fail closed on network/validation errors.
- **Strict Physical Address Validation & Placeholder Rejection:** Reject bare non-empty strings as physical addresses. Reject placeholders (`TBD`, `N/A`, `None`, `Pending`, `Unknown`, `-`), all PO Box variants (`P. O. Box 42`, `P.O. Box`, `PO Box`, `Post Office Box`), and downtown-only strings (including `Downtown Roanoke, VA 24011`). Route candidates without drivable street addresses to the skipped pool; payload builders fail closed.
- **No Silent Default Classification in Categorization Pipelines:** Never silently default ambiguous, competing, or zero keyword matches (e.g. to `MidRangeCafeBar`) without an explicit contextual resolver or configured fallback. Leave ambiguous candidates `undefined` for review; payload builders throw rather than persist defaults. Preserve user edits across verification/ingestion cycles.
- **Batch Proposal Evidence Table Completeness:** Always render complete evidence columns (`Address`, `Email Source`, `Website`, `Type`, `Booking Email`, `Phone`, `Status`) by default rather than a truncated summary.

## Description Detail & Triggers

Mine net-new live-music venues for the gig-outreach DB from per-metro local events publications. Three seed modes — metro (seedless sweep), artist (harvest every venue an artist played), venue (verify/enrich one venue, incl. refreshing a DB record). Propose→Josh-approves→create via POST /venue (requires street address for every venue); auto-flip outreachEligible only on a viable booking/general email from a published source (venue site, Google Maps/Business listing, swept publication) — a probed/invented domain requires self-identification per D-49 in the gig-outreach design; NEVER pitches, NEVER scrapes Facebook. Metro registry lives in sources.yaml next to this file; sweep history, cooldowns, publications, coverage areas and exclude keywords live in the backend sweep-history API. Triggered by /venue-mining <metro|artist|venue> <name>, or Josh saying "mine venues", "venue sweep", "find venues in <metro>".
