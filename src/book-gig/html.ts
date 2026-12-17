// src/book-gig/html.ts — Standalone responsive Dark Mode HTML generator for /book-gig runs

import type {
  BatchDispatchResult,
  BookGigResult,
  CandidateVenue,
  DraftReview,
  OutreachCampaignRecord,
  PitchEmail,
  ReviewedDraft,
  TargetLocation,
  TargetWeekend,
} from "./types.ts";
import {
  CANONICAL_EXCLUSION_REASONS,
  formatPitchedLabel,
  identifyCandidateBadge,
  isPitchableCandidate,
  normalizeEligibleBadge,
} from "./candidates.ts";
import type { WeekendRunData } from "./gmail.ts";
import { computeDraftFingerprint } from "./outreach_api.ts";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// ---------------------------------------------------------------------------------------------
// Public fields. Anyone with the link can read a weekend report, so its page and its run data are
// built only from the fields named here, never from a whole venue record (design 5.0.0, "Privacy
// in outreach reports"). web-jam-back's outreach-report-privacy.ts reads these pages and refuses
// a field or label it does not list, so a new one is added in both places.

const CANDIDATE_FIELDS = [
  "_id",
  "name",
  "city",
  "usState",
  "address",
  "distanceMiles",
  "distanceKm",
  "contactName",
  "phone",
  "email",
  "payAmount",
  "outreachEligible",
  "isExcluded",
  "gigInterval",
  "resumeBooking",
  "bookedThrough",
  "conflictingGigDate",
  "lastPitchDate",
  "lastSentDate",
  "sentAt",
  "cooldownSentDate",
  "cooldownRepliedDate",
  "activeDirectChat",
] as const satisfies readonly (keyof CandidateVenue)[];

const REASON_FIELDS = [
  "lastGigDate",
  "gigIntervalMonths",
  "nearestGigMonthsAway",
  "resumeBookingExpired",
  "resumeBooking",
  "bookedThrough",
  "conflictingGigDate",
  "lastSentDate",
  "sentAt",
  "cooldownSentDate",
  "cooldownRepliedDate",
  "activeDirectChat",
] as const satisfies readonly (keyof NonNullable<CandidateVenue["reason"]>)[];

const GIG_FIELDS = ["_id", "date", "datetime"];

const WEEKEND_FIELDS = [
  "start",
  "end",
  "rawText",
  "label",
  "year",
  "month",
  "days",
] as const satisfies readonly (keyof TargetWeekend)[];

const LOCATION_FIELDS = [
  "raw",
  "city",
  "state",
  "zip",
  "metroSlug",
  "cities",
  "includeSurrounding",
  "surroundingCities",
  "allLocations",
] as const satisfies readonly (keyof TargetLocation)[];

const PITCH_FIELDS = [
  "venueName",
  "to",
  "secondaryTo",
  "contactName",
  "phone",
  "subject",
  "body",
  "htmlBody",
  "templateType",
  "templateStage",
  "customIntro",
  "customBody",
] as const satisfies readonly (keyof PitchEmail)[];

/** An outreach record's own fields, as web-jam-back's outreach-schema.ts stores them. */
const OUTREACH_RECORD_FIELDS = [
  "_id",
  "__v",
  "created_at",
  "updated_at",
  "venueName",
  "location",
  "templateUsed",
  "targetDates",
  "bookingPeriod",
  "sentAt",
  "sentBy",
  "status",
  "outcomeAt",
  "outcomeBy",
  "bookedDate",
  "messageId",
  "gmailThreadId",
  "repliedAt",
  "replySnippet",
  "replyKind",
  "step",
  "nextTouchDue",
  "lastModifiedBy",
];
const FOLLOW_UP_FIELDS = ["sentAt", "type", "messageId", "eventId", "step"];
/** `notes` here is the comment on a venue's reply, not the venue's Notes. */
const SUGGESTION_FIELDS = [
  "intent",
  "confidence",
  "action",
  "notes",
  "suggestedBookingStatus",
  "reviewed",
  "sentiment",
  "proposedBookingStatus",
  "proposedInterested",
  "rationale",
  "model",
];

const REVIEW_FIELDS = [
  "batchId",
  "venueApprovalRevision",
  "targetWeekend",
  "targetDates",
  "bookingPeriod",
] as const satisfies readonly (keyof DraftReview)[];
const REVIEWED_DRAFT_FIELDS = [
  "venueId",
  "venueName",
  "subject",
  "htmlBody",
  "templateStage",
  "customIntro",
  "customBody",
  "fingerprint",
] as const satisfies readonly (keyof ReviewedDraft)[];

const EXCLUSION_REASONS: ReadonlySet<string> = new Set(CANONICAL_EXCLUSION_REASONS);

// Every status label this command or web-jam-back has written, with each date read as `@`. A
// label is made from dates and fixed words, so any other text in its place may be a note excerpt.
// It is left out, and the page derives the label from the venue's public facts instead.
const LABEL_DATE =
  /\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?|(?:\d{1,2} )?\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b(?: \d{1,2}\b)?(?:,? \d{4})?/g;
const STATUS_LABELS = [
  /^(?:New|Sending|clear|no gigs yet|Eligible \(60\+ days\)|spacing off \(gigInterval=0\))$/i,
  /^(?:Sending|clear) — nearest gig ~[\d.]+ mo away$/i,
  /^Returning · Last: @$/i,
  /^Don't contact until @(?: \(resumeBooking\))?$/i,
  /^Calendar full through @(?: \(bookedThrough\))?$/i,
  /^(?:Seasonal Hold(?:: @)?|Booked Through: @|Contact Hold: Until @)$/i,
  /^Gig Spacing(?:: @)? Show$/i,
  /^Cooldown Active(?:: (?:Sent|Replied) @)?$/i,
  /^(?:Direct Chat Active|No Booking Email|Out of State|Outside Target Area)$/i,
];

function isStatusLabel(text: string): boolean {
  const label = text.trim().replace(/^\[(.*)\]$/, "$1").replace(LABEL_DATE, "@");
  return STATUS_LABELS.some((known) => known.test(label));
}

type Fields = Record<string, unknown>;

const isRecord = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

const isPlain = (value: unknown): boolean =>
  value === null || typeof value !== "object" || value instanceof Date;

/** The named fields that hold plain values: a record nested where a value belongs is left out. */
function plainFields(source: unknown, names: readonly string[]): Fields {
  const from = isRecord(source) ? source : {};
  return Object.fromEntries(
    names.map((name) => [name, from[name]] as const).filter(([, value]) =>
      value !== undefined && (Array.isArray(value) ? value.every(isPlain) : isPlain(value))
    ),
  );
}

const withoutUndefined = (fields: Fields): Fields =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

const publicList = <T>(value: unknown, publicItem: (item: Fields) => T): T[] =>
  Array.isArray(value) ? value.filter(isRecord).map(publicItem) : [];

/** The ID in a slot that holds an ID, or the whole venue record the ID stands for. */
const publicId = (value: unknown): unknown => {
  const id = isRecord(value) ? value._id ?? value.name : value;
  return isPlain(id) ? id : undefined;
};

const publicIds = (value: unknown): string[] =>
  (Array.isArray(value) ? value : []).map(publicId).filter((id) => id) as string[];

const publicWeekend = (value: unknown): unknown =>
  isRecord(value) ? plainFields(value, WEEKEND_FIELDS) : isPlain(value) ? value : undefined;

/** The status labels among `names`: a label this command writes, or an exclusion reason's code. */
function publicLabels(source: Fields, names: readonly string[]): Fields {
  return Object.fromEntries(
    names.map((name) => [name, source[name]] as const).filter(([, value]) =>
      typeof value === "string" && (EXCLUSION_REASONS.has(value) || isStatusLabel(value))
    ),
  );
}

function publicCandidate(venue: Fields): CandidateVenue {
  const gig = (value: unknown) => isRecord(value) ? plainFields(value, GIG_FIELDS) : undefined;
  const reason = isRecord(venue.reason) ? venue.reason : undefined;
  return withoutUndefined({
    ...plainFields(venue, CANDIDATE_FIELDS),
    // A record with no `_id` is known by its `venueId` when batches are combined.
    venueId: publicId(venue.venueId),
    ...publicLabels(venue, ["statusBadge", "exclusionReason"]),
    lastGig: gig(venue.lastGig),
    nextGig: gig(venue.nextGig),
    targetWeekend: publicWeekend(venue.targetWeekend),
    reason: reason && withoutUndefined({
      ...plainFields(reason, REASON_FIELDS),
      ...publicLabels(reason, ["spacingNote", "statusBadge", "exclusionReason"]),
      targetWeekend: publicWeekend(reason.targetWeekend),
    }),
  }) as unknown as CandidateVenue;
}

const publicPitch = (pitch: Fields): PitchEmail =>
  withoutUndefined({
    venueId: publicId(pitch.venueId),
    ...plainFields(pitch, PITCH_FIELDS),
  }) as unknown as PitchEmail;

/** A dispatch record's empty slot, which it stores as null, or nothing for any other value. */
const emptySlot = (value: unknown): null | undefined => value === null ? null : undefined;

const publicOutreachRecord = (record: Fields): Fields =>
  withoutUndefined({
    ...plainFields(record, OUTREACH_RECORD_FIELDS),
    venueId: publicId(record.venueId),
    venue: publicId(record.venue),
    targetWeekend: publicWeekend(record.targetWeekend),
    followUps: Array.isArray(record.followUps)
      ? publicList(record.followUps, (touch) => plainFields(touch, FOLLOW_UP_FIELDS))
      : emptySlot(record.followUps),
    suggestion: isRecord(record.suggestion)
      ? plainFields(record.suggestion, SUGGESTION_FIELDS)
      : emptySlot(record.suggestion),
  });

function publicDispatch(dispatch: unknown): BatchDispatchResult | undefined {
  if (!isRecord(dispatch)) return undefined;
  return {
    requested: Number(dispatch.requested) || 0,
    sent: Number(dispatch.sent) || 0,
    skipped: publicList(dispatch.skipped, (venue) =>
      withoutUndefined({
        venueId: publicId(venue.venueId),
        ...plainFields(venue, ["venueName", "reason"]),
      })) as unknown as BatchDispatchResult["skipped"],
    records: publicList(dispatch.records, publicOutreachRecord),
  };
}

const publicBatches = (batches: unknown): WeekendRunData["batches"] =>
  Array.isArray(batches)
    ? publicList(batches, (batch) => ({
      candidateIds: publicIds(batch.candidateIds),
      requested: Number(batch.requested) || 0,
      sent: Number(batch.sent) || 0,
      skippedVenueIds: publicIds(batch.skippedVenueIds),
      ...plainFields(batch, ["timestamp"]),
    }))
    : undefined;

/**
 * A damaged review stays damaged, so copy approval still refuses it. A draft that is not a record
 * is kept as null: without it, the drafts left could pass for the whole review. Drafts that are
 * not a list are left out, and so is every field of a review that is itself a list.
 */
function publicReview(review: unknown): DraftReview | undefined {
  if (typeof review !== "object" || review === null) return undefined;
  const drafts = isRecord(review) ? review.drafts : undefined;
  return withoutUndefined({
    ...plainFields(review, REVIEW_FIELDS),
    drafts: Array.isArray(drafts)
      ? drafts.map((draft) => isRecord(draft) ? plainFields(draft, REVIEWED_DRAFT_FIELDS) : null)
      : undefined,
  }) as unknown as DraftReview;
}

/** What a weekend report is built from: the run, with the history kept for a later merge. */
type ReportSource = BookGigResult & {
  _runDataCandidates?: CandidateVenue[];
  _runDataPitches?: PitchEmail[];
  _runDataBatches?: WeekendRunData["batches"];
};

/** The run with public fields only, for displayed and historical venues alike. */
function publicReport(run: ReportSource): ReportSource {
  const replies = run.repliesTracking;
  const campaigns = (records: unknown) =>
    publicList(records, publicOutreachRecord) as unknown as OutreachCampaignRecord[];
  return {
    mode: run.mode,
    weekend: publicWeekend(run.weekend) as TargetWeekend | undefined,
    location: run.location &&
      plainFields(run.location, LOCATION_FIELDS) as unknown as TargetLocation,
    candidates: publicList(run.candidates, publicCandidate),
    density: run.density,
    pitches: publicList(run.pitches, publicPitch),
    batchDispatch: publicDispatch(run.batchDispatch),
    repliesTracking: replies && {
      pendingReplies: campaigns(replies.pendingReplies),
      campaigns: campaigns(replies.campaigns),
    },
    draftReview: publicReview(run.draftReview),
    reportUrl: run.reportUrl,
    reportPublishId: run.reportPublishId,
    _runDataCandidates: run._runDataCandidates &&
      publicList(run._runDataCandidates, publicCandidate),
    _runDataPitches: run._runDataPitches && publicList(run._runDataPitches, publicPitch),
    _runDataBatches: publicBatches(run._runDataBatches),
  };
}

/** JSON for a script element, with `<` encoded so that no value can end the element. */
const scriptJson = (value: unknown): string => JSON.stringify(value).replaceAll("<", "\\u003c");

// Injected dark-mode style block prepended to each preview iframe's srcdoc so drafts
// render deterministically with a dark background, light text, and styled links (D-71, #999).
export const DRAFT_PREVIEW_DARK_STYLE =
  "<style>html, body { background-color: #1e1e1e; color: #f0f0f0; } a { color: #4fc3f7; }</style>";

export const SORTING_SCRIPT = `
  if (typeof initTableSorting === "function" || (typeof window !== "undefined" && typeof window.initTableSorting === "function")) {
    // Already initialized via /outreach/table-sort.js
  } else {
    function initTableSorting() {
      document.querySelectorAll("table.candidate-table").forEach(function(table) {
        var headers = table.querySelectorAll("thead th");
        headers.forEach(function(th, colIdx) {
          th.classList.add("sortable-th");
          var indicator = document.createElement("span");
          indicator.className = "sort-indicator";
          indicator.textContent = " ⇅";
          th.appendChild(indicator);

          th.addEventListener("click", function() {
            var currentDir = th.getAttribute("data-sort-dir");
            var newDir = currentDir === "asc" ? "desc" : "asc";

            headers.forEach(function(h) {
              h.removeAttribute("data-sort-dir");
              var ind = h.querySelector(".sort-indicator");
              if (ind) ind.textContent = " ⇅";
            });

            th.setAttribute("data-sort-dir", newDir);
            indicator.textContent = newDir === "asc" ? " ▲" : " ▼";

            var tbody = table.querySelector("tbody");
            if (!tbody) return;
            var rows = Array.from(tbody.querySelectorAll("tr"));
            if (rows.length <= 1) return;

            if (rows.length === 1 && rows[0].querySelector("td[colspan]")) return;

            rows.sort(function(rowA, rowB) {
              var cellA = rowA.children[colIdx] ? (rowA.children[colIdx].innerText || rowA.children[colIdx].textContent || "").trim() : "";
              var cellB = rowB.children[colIdx] ? (rowB.children[colIdx].innerText || rowB.children[colIdx].textContent || "").trim() : "";

              var numA = parseFloat(cellA.replace(/[^0-9.-]/g, ""));
              var numB = parseFloat(cellB.replace(/[^0-9.-]/g, ""));
              var isNumeric = !isNaN(numA) && !isNaN(numB) && /^#?[0-9.-]+$/.test(cellA) && /^#?[0-9.-]+$/.test(cellB);

              var cmp = 0;
              if (isNumeric) {
                cmp = numA - numB;
              } else {
                cmp = cellA.localeCompare(cellB, undefined, { numeric: true, sensitivity: "base" });
              }
              return newDir === "asc" ? cmp : -cmp;
            });

            rows.forEach(function(r, idx) {
              tbody.appendChild(r);
              var numCell = r.querySelector(".num-col") || r.children[0];
              if (numCell) numCell.textContent = (idx + 1).toString();
            });
          });
        });
      });
    }
    if (typeof window !== "undefined") {
      window.initTableSorting = initTableSorting;
    }
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initTableSorting);
    } else {
      initTableSorting();
    }
  }
`;

export function renderStatusBadge(status: string, replyKind?: string): string {
  const s = (status || "sent").toLowerCase();
  if (replyKind === "bounce" || s === "bounced") {
    return `<span class="badge badge-bounced">bounced</span>`;
  }
  if (
    s.includes("seasonal hold") || s.includes("hold:") ||
    s.includes("don't contact until") || s.includes("calendar full through") ||
    s.includes("booked through:") || s.includes("contact hold:")
  ) {
    return `<span class="badge badge-seasonal-hold">${escapeHtml(status)}</span>`;
  }
  if (s.includes("gig spacing") || s.includes("spacing:")) {
    return `<span class="badge badge-gig-spacing">${escapeHtml(status)}</span>`;
  }
  if (s.includes("direct chat")) {
    return `<span class="badge badge-direct-chat">${escapeHtml(status)}</span>`;
  }
  if (s.includes("cooldown active") || s.includes("cooldown:")) {
    return `<span class="badge badge-cooldown">${escapeHtml(status)}</span>`;
  }
  if (s.includes("no booking email")) {
    return `<span class="badge badge-no-booking-email">${escapeHtml(status)}</span>`;
  }
  if (s.includes("out of state")) {
    return `<span class="badge badge-out-of-state">${escapeHtml(status)}</span>`;
  }
  if (s.includes("outside target area")) {
    return `<span class="badge badge-outside-target-area">${escapeHtml(status)}</span>`;
  }
  switch (s) {
    case "sent":
      return `<span class="badge badge-sent">sent</span>`;
    case "replied":
      return `<span class="badge badge-replied">replied</span>`;
    case "interested":
      return `<span class="badge badge-interested">interested</span>`;
    case "booked":
      return `<span class="badge badge-booked">booked</span>`;
    case "not-interested":
      return `<span class="badge badge-not-interested">not-interested</span>`;
    case "no-response":
      return `<span class="badge badge-no-response">no-response</span>`;
    case "target-filled":
      return `<span class="badge badge-target-filled">target-filled</span>`;
    default:
      return `<span class="badge badge-sent">${escapeHtml(s)}</span>`;
  }
}

/**
 * Format venue pay amount for display in reports and tables.
 * Returns "—" for missing or non-finite values (null, undefined, NaN, Infinity).
 * Formats negative values with leading minus before the dollar sign (e.g. `-$5`, `-$5.50`).
 * Formats integers without decimal places (e.g. `$150`) and floats with 2 decimals (e.g. `$0.01`).
 */
export function formatPay(amount?: number | null): string {
  if (typeof amount !== "number" || !Number.isFinite(amount)) {
    return "—";
  }
  const sign = amount < 0 ? "-" : "";
  const abs = Math.abs(amount);
  const formatted = Number.isInteger(abs) ? `${abs}` : abs.toFixed(2);
  return `${sign}$${formatted}`;
}

function renderPitchCard(p: PitchEmail, idx: number): string {
  const safeVenue = escapeHtml(p.venueName);
  const safeTo = escapeHtml(p.to || "");
  const safeSecondary = p.secondaryTo ? escapeHtml(p.secondaryTo) : "";
  const safeSubject = escapeHtml(p.subject || "");
  const safePitchText = escapeHtml(p.body || "");
  const cardId = `pitch-body-${idx + 1}`;
  const plainTextId = `${cardId}-plain`;

  const contactMeta = p.contactName
    ? `<span class="meta-contact" style="color: var(--text-secondary); margin-right: 0.5rem;">Contact: <strong>${
      escapeHtml(p.contactName)
    }</strong></span>`
    : "";
  const phoneMeta = p.phone
    ? `<span class="meta-phone" style="color: var(--text-secondary); margin-right: 0.5rem;">Tel: <a href="tel:${
      escapeHtml(p.phone)
    }" class="meta-email">${escapeHtml(p.phone)}</a></span>`
    : "";

  const secondaryMeta = safeSecondary
    ? `<span class="meta-secondary">(${safeSecondary})</span>`
    : "";

  // The draft is written out in full here using the backend's own rendering
  // (web-jam-tools#948): `p.htmlBody` is the exact HTML `buildPitchEmail()`
  // produces on the server, so this artifact is byte-identical to what is
  // dispatched rather than a second, separately implemented rendering. It
  // renders in a sandboxed iframe with scripting disabled (`sandbox`
  // carries `allow-same-origin` only, never `allow-scripts`), so nothing the
  // backend returns can execute in this page — the draft is displayed, never
  // trusted — while still letting the page size the frame to its content.
  // Falls back to the plain-text `<pre>` block only when no HTML rendering
  // is available at all.
  const bodyMarkup = p.htmlBody && p.htmlBody.trim()
    ? [
      `    <iframe class="pitch-body-frame" id="${cardId}" title="Draft email for ${safeVenue}" sandbox="allow-same-origin" srcdoc="${DRAFT_PREVIEW_DARK_STYLE}${
        escapeHtml(p.htmlBody)
      }" onload="this.style.height = (this.contentWindow.document.body.scrollHeight + 24) + 'px';"></iframe>`,
      '    <pre class="pitch-body-raw" id="' + plainTextId + '" style="display: none;">' +
      safePitchText + "</pre>",
    ].join("\n")
    : '    <pre class="pitch-body" id="' + cardId + '">' + safePitchText + "</pre>";

  const copyScript = p.htmlBody && p.htmlBody.trim()
    ? `navigator.clipboard.writeText(document.getElementById('${plainTextId}').innerText); this.innerText='Copied!'; setTimeout(() => this.innerText='Copy Email', 2000)`
    : `navigator.clipboard.writeText(document.getElementById('${cardId}').innerText); this.innerText='Copied!'; setTimeout(() => this.innerText='Copy Email', 2000)`;

  return [
    `<section class="pitch-card" id="pitch-${idx + 1}" data-venue-id="${escapeHtml(p.venueId)}">`,
    `  <header class="pitch-header">`,
    `    <div class="pitch-title-wrap">`,
    `      <span class="pitch-num">#${idx + 1}</span>`,
    `      <h3 class="pitch-venue">${safeVenue}</h3>`,
    `    </div>`,
    `    <div class="pitch-meta">`,
    `      ${contactMeta}`,
    `      ${phoneMeta}`,
    `      <span class="to-label">To:</span>`,
    `      <a href="mailto:${safeTo}" class="meta-email">${safeTo}</a>`,
    `      ${secondaryMeta}`,
    `    </div>`,
    `  </header>`,
    `  <div class="pitch-subject">`,
    `    <strong>Subject:</strong> <span>${safeSubject}</span>`,
    `  </div>`,
    `  <div class="pitch-body-wrap">`,
    `    <div class="pitch-actions">`,
    `      <button class="copy-btn" onclick="${copyScript}">`,
    `        Copy Email`,
    `      </button>`,
    `    </div>`,
    bodyMarkup,
    `  </div>`,
    `</section>`,
  ].join("\n");
}

function renderPendingReplyCard(r: OutreachCampaignRecord, idx: number): string {
  const safeVenue = escapeHtml(r.venueName || r.venueId || "(unknown venue)");
  const safeSnippet = r.replySnippet ? escapeHtml(r.replySnippet) : "No snippet text recorded.";
  const repliedDate = r.repliedAt
    ? new Date(r.repliedAt).toLocaleDateString("en-US", { dateStyle: "medium" })
    : "Recently";

  let suggestionHtml = "";
  if (r.suggestion) {
    const s = r.suggestion;
    const intent = s.intent ? escapeHtml(s.intent) : "General Inquiry";
    const confidence = s.confidence !== undefined ? `${Math.round(s.confidence * 100)}%` : "—";
    const action = s.action ? escapeHtml(s.action) : "Review reply";
    const notes = s.notes ? escapeHtml(s.notes) : "";

    suggestionHtml = `
      <div class="suggestion-box">
        <div><strong>AI Suggestion:</strong> <span class="suggestion-action">${action}</span> (Confidence: ${confidence})</div>
        <div><strong>Detected Intent:</strong> ${intent}</div>
        ${notes ? `<div><strong>Notes:</strong> ${notes}</div>` : ""}
      </div>
    `;
  }

  return [
    `<section class="pitch-card pending-card" id="pending-reply-${idx + 1}">`,
    `  <header class="pitch-header">`,
    `    <div class="pitch-title-wrap">`,
    `      <span class="pitch-num">#${idx + 1}</span>`,
    `      <h3 class="pitch-venue">${safeVenue}</h3>`,
    `    </div>`,
    `    <div class="pitch-meta">`,
    `      ${renderStatusBadge(r.status, r.replyKind)}`,
    `      <span class="meta-date" style="margin-left: 0.5rem; color: var(--text-muted);">Replied: ${repliedDate}</span>`,
    `    </div>`,
    `  </header>`,
    `  <div class="pitch-subject">`,
    `    <strong>Response Snippet:</strong>`,
    `    <blockquote class="reply-quote">${safeSnippet}</blockquote>`,
    `  </div>`,
    suggestionHtml,
    `</section>`,
  ].join("\n");
}

/** One table of candidate venues, or its "No venues found" row when there are none. */
function renderCandidateTableHtml(candidates: CandidateVenue[]): string {
  const rows = candidates.map((c: CandidateVenue, idx: number) => {
    const loc = escapeHtml([c.city, c.usState].filter(Boolean).join(", ") || "—");
    const contact = escapeHtml(c.contactName || "—");
    const phone = c.phone
      ? `<a href="tel:${escapeHtml(c.phone)}" class="email-link">${escapeHtml(c.phone)}</a>`
      : "—";
    const email = c.email
      ? `<a href="mailto:${escapeHtml(c.email)}" class="email-link">${escapeHtml(c.email)}</a>`
      : "—";
    const pay = escapeHtml(formatPay(c.payAmount));
    const badgeInfo = identifyCandidateBadge(c);
    const badgeText = escapeHtml(normalizeEligibleBadge(c.statusBadge || badgeInfo.badge));
    const pitchedLabel = isPitchableCandidate(c) ? formatPitchedLabel(c) : null;
    const pitched = pitchedLabel ? `<br>${escapeHtml(pitchedLabel)}` : "";
    return `
        <tr data-venue-id="${escapeHtml(c._id)}">
          <td class="num-col">${idx + 1}</td>
          <td class="venue-name"><strong>${escapeHtml(c.name)}</strong></td>
          <td>${loc}</td>
          <td>${contact}</td>
          <td>${phone}</td>
          <td>${email}</td>
          <td>${pay}</td>
          <td><span class="badge ${badgeInfo.cssClass}">${badgeText}</span>${pitched}</td>
        </tr>`;
  }).join("\n");

  return `<div class="table-wrap">
          <table class="candidate-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Venue Name</th>
                <th>Location</th>
                <th>Contact Person</th>
                <th>Phone</th>
                <th>Booking Email</th>
                <th>Pay</th>
                <th>Spacing Status</th>
              </tr>
            </thead>
            <tbody>
              ${
    rows ||
    '<tr><td colspan="8" style="text-align:center; color:var(--text-muted);">No venues found matching criteria</td></tr>'
  }
            </tbody>
          </table>
        </div>`;
}

/**
 * The weekend report page. The published report and the local browser copy are both this string,
 * and everything in it comes from `publicReport`.
 */
export function renderDarkHtml(run: BookGigResult): string {
  const result = publicReport(run);
  const shown = shownOnPage(result);
  const weekend = result.weekend;
  const weekendLabel = weekend
    ? escapeHtml(weekend.label || `${weekend.start} to ${weekend.end}`)
    : "All Active Campaigns";

  let locText = "All Regional Metros (~3.5h drive)";
  if (result.location) {
    if (result.location.allLocations) {
      locText = "All Locations";
    } else if (result.location.cities && result.location.cities.length > 1) {
      const list = result.location.cities.join(", ");
      locText = result.location.includeSurrounding ? `${list} (+ surrounding)` : list;
    } else if (result.location.city) {
      const stateSuffix = result.location.state ? `, ${result.location.state}` : "";
      locText = `${result.location.city}${stateSuffix}${
        result.location.includeSurrounding ? " (+ surrounding)" : ""
      }`;
    } else {
      locText = result.location.raw;
    }
  }
  const locationLabel = escapeHtml(locText);
  const candidateCount = result.candidates.length;
  const pitchCount = result.pitches.length;
  const runDate = new Date().toLocaleString("en-US", { dateStyle: "full", timeStyle: "short" });

  let heroTag = "🎵 Target Outreach Discovery";
  if (
    result.mode === "send" ||
    (result.batchDispatch && result.mode !== "gate1" && result.mode !== "gate2")
  ) {
    heroTag = "🚀 Batch Outreach Dispatch";
  } else if (result.mode === "gate1") {
    heroTag = "📋 Gate 1 Candidate Review";
  } else if (result.mode === "gate2") {
    heroTag = "✉️ Gate 2 Draft Copy Review";
  } else if (result.mode === "replies" || result.repliesTracking) {
    heroTag = "📬 Outreach Response & Reply Tracking";
  }

  // Hero Grid Stats
  let heroStatsHtml = "";
  if (result.repliesTracking || result.mode === "replies") {
    const pending = result.repliesTracking?.pendingReplies.length ?? 0;
    const totalCampaigns = result.repliesTracking?.campaigns.length ?? 0;

    heroStatsHtml = `
      <div class="stat-item">
        <span class="stat-label">Active Campaigns</span>
        <span class="stat-val">${totalCampaigns} tracked</span>
      </div>
      <div class="stat-item">
        <span class="stat-label">Pending Action</span>
        <span class="stat-val" style="color: var(--badge-amber-txt);">${pending} replies</span>
      </div>
      <div class="stat-item">
        <span class="stat-label">Last Checked</span>
        <span class="stat-val" style="font-size: 0.95rem;">${runDate}</span>
      </div>
    `;
  } else if (result.batchDispatch && result.mode !== "gate1" && result.mode !== "gate2") {
    heroStatsHtml = `
      <div class="stat-item">
        <span class="stat-label">Target Location</span>
        <span class="stat-val">${locationLabel}</span>
      </div>
      <div class="stat-item">
        <span class="stat-label">Batch Sent</span>
        <span class="stat-val" style="color: var(--badge-green-txt);">${result.batchDispatch.sent} dispatched</span>
      </div>
      <div class="stat-item">
        <span class="stat-label">Skipped</span>
        <span class="stat-val">${result.batchDispatch.skipped.length} venues</span>
      </div>
      <div class="stat-item">
        <span class="stat-label">Dispatched</span>
        <span class="stat-val" style="font-size: 0.95rem;">${runDate}</span>
      </div>
    `;
  } else {
    heroStatsHtml = `
      <div class="stat-item">
        <span class="stat-label">Target Location</span>
        <span class="stat-val">${locationLabel}</span>
      </div>
      <div class="stat-item">
        <span class="stat-label">Candidates</span>
        <span class="stat-val">${candidateCount} venues</span>
      </div>
      <div class="stat-item">
        <span class="stat-label">Pitches Ready</span>
        <span class="stat-val">${pitchCount} drafts</span>
      </div>
      <div class="stat-item">
        <span class="stat-label">Generated</span>
        <span class="stat-val" style="font-size: 0.95rem;">${runDate}</span>
      </div>
    `;
  }

  // Live Campaigns Table (for replies mode or when repliesTracking exists)
  let campaignsSectionHtml = "";
  if (result.repliesTracking) {
    const campaigns = result.repliesTracking.campaigns;
    const campaignRows = campaigns.map((c: OutreachCampaignRecord, idx: number) => {
      const name = escapeHtml(c.venueName || c.venueId || "(unknown venue)");
      const loc = escapeHtml(c.location || "—");
      const statusBadge = renderStatusBadge(c.status, c.replyKind);
      const sentDate = c.sentAt
        ? new Date(c.sentAt).toLocaleDateString("en-US", { dateStyle: "short" })
        : "—";
      const snippet = escapeHtml(c.replySnippet || (c.suggestion?.notes ?? "—"));

      return `
        <tr>
          <td class="num-col">${idx + 1}</td>
          <td class="venue-name"><strong>${name}</strong></td>
          <td>${loc}</td>
          <td>${statusBadge}</td>
          <td>${sentDate}</td>
          <td class="snippet-cell">${snippet}</td>
        </tr>
      `;
    }).join("\n");

    campaignsSectionHtml = `
      <section class="section-block">
        <h2 class="section-title">📬 Live Outreach Campaigns & Status</h2>
        <div class="table-wrap">
          <table class="candidate-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Venue Name</th>
                <th>Location</th>
                <th>Status</th>
                <th>Sent Date</th>
                <th>Last Response Snippet</th>
              </tr>
            </thead>
            <tbody>
              ${
      campaignRows ||
      '<tr><td colspan="6" style="text-align:center; color:var(--text-muted);">No active outreach campaigns recorded</td></tr>'
    }
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  // Pending Replies Section
  let pendingSectionHtml = "";
  if (result.repliesTracking && result.repliesTracking.pendingReplies.length > 0) {
    const pendingCards = result.repliesTracking.pendingReplies.map(renderPendingReplyCard).join(
      "\n",
    );
    pendingSectionHtml = `
      <section class="section-block">
        <h2 class="section-title">⚠️ Pending Reply Reviews & AI Suggestions</h2>
        <div class="pitch-list">
          ${pendingCards}
        </div>
      </section>
    `;
  }

  // Batch Dispatch Section
  let batchSectionHtml = "";
  if (result.batchDispatch) {
    const b = result.batchDispatch;
    const skippedRows = b.skipped.map((s, idx) => `
      <tr data-venue-id="${escapeHtml(s.venueId)}">
        <td class="num-col">${idx + 1}</td>
        <td class="venue-name"><strong>${escapeHtml(s.venueName)}</strong></td>
        <td style="color: var(--badge-amber-txt);">${escapeHtml(s.reason)}</td>
      </tr>
    `).join("\n");

    batchSectionHtml = `
      <section class="section-block">
        <h2 class="section-title">🚀 Batch Outreach Dispatch Results</h2>
        <div class="dispatch-banner">
          <p><strong>Dispatched:</strong> ${b.sent} of ${b.requested} venue pitch emails sent.</p>
          <p style="color: var(--text-secondary); font-size: 0.9rem;">Touch points logged on venue timelines and active campaigns created in MongoDB.</p>
        </div>
        ${
      b.skipped.length > 0
        ? `
          <h3 style="font-size: 1.05rem; margin: 1rem 0 0.5rem 0; color: var(--badge-amber-txt);">Skipped Venues (${b.skipped.length})</h3>
          <div class="table-wrap">
            <table class="candidate-table">
              <thead><tr><th>#</th><th>Venue Name</th><th>Reason Skipped</th></tr></thead>
              <tbody>${skippedRows}</tbody>
            </table>
          </div>
        `
        : ""
    }
      </section>
    `;
  }

  // Candidate Venues Sections: the eligible list Josh approves, then the venues held back.
  let candidatesSectionHtml = "";
  if (result.candidates.length > 0) {
    const excluded = result.candidates.filter((c) => !isPitchableCandidate(c));
    candidatesSectionHtml = `
      <section class="section-block" id="candidates-table">
        <h2 class="section-title">📊 Eligible Candidates</h2>
        <p class="section-note">Eligible list ID: <code>${shown.shownListId}</code></p>
        ${renderCandidateTableHtml(result.candidates.filter(isPitchableCandidate))}
      </section>
    `;
    if (excluded.length > 0) {
      candidatesSectionHtml += `
      <section class="section-block">
        <h2 class="section-title">⛔ Excluded / On-Hold Venues</h2>
        ${renderCandidateTableHtml(excluded)}
      </section>
    `;
    }
  }

  // Pitches Section
  let pitchesSectionHtml = "";
  if (result.pitches.length > 0) {
    const pitchCards = result.pitches.map(renderPitchCard).join("\n");
    pitchesSectionHtml = `
      <section class="section-block">
        <h2 class="section-title">✉️ Personalized Pitches</h2>
        <p class="section-note">Email drafts ID: <code>${shown.shownDraftsId}</code></p>
        <div class="pitch-list">
          ${pitchCards}
        </div>
      </section>
    `;
  } else if (!result.repliesTracking && result.candidates.length === 0) {
    pitchesSectionHtml = `
      <section class="section-block">
        <h2 class="section-title">📊 Eligible Candidates</h2>
        ${renderCandidateTableHtml([])}
      </section>
      <section class="section-block">
        <h2 class="section-title">✉️ Personalized Pitches</h2>
        <div class="pitch-list">
          <p style="color:var(--text-muted);">No pitches drafted.</p>
        </div>
      </section>
    `;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>book-gig Outreach: ${weekendLabel}</title>
  <style>
    :root {
      --bg-primary: #121212;
      --bg-surface: #1e1e1e;
      --bg-elevated: #262626;
      --border: #333333;
      --border-accent: #444444;
      --text-primary: #f0f0f0;
      --text-secondary: #aaaaaa;
      --text-muted: #777777;
      --accent: #4fc3f7;
      --accent-hover: #81d4fa;
      --badge-green-bg: #1b3824;
      --badge-green-txt: #81c784;
      --badge-amber-bg: #3d3012;
      --badge-amber-txt: #ffd54f;
      --badge-sent-bg: #0d3c61;
      --badge-sent-txt: #4fc3f7;
      --badge-replied-bg: #3b1b61;
      --badge-replied-txt: #ce93d8;
      --badge-booked-bg: #423507;
      --badge-booked-txt: #ffe082;
      --badge-not-interested-bg: #3e2723;
      --badge-not-interested-txt: #ffab91;
      --badge-no-response-bg: #2c2c2c;
      --badge-no-response-txt: #9e9e9e;
      --badge-bounced-bg: #4a1515;
      --badge-bounced-txt: #ef9a9a;
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      --font-mono: "SF Mono", Monaco, "Cascadia Code", "Roboto Mono", Consolas, monospace;
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      background-color: var(--bg-primary);
      color: var(--text-primary);
      font-family: var(--font-sans);
      line-height: 1.6;
      padding: 1.5rem 1rem;
      min-height: 100vh;
    }

    .container {
      width: 100%;
      margin: 0 auto;
    }

    header.hero {
      background-color: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.5rem 1.75rem;
      margin-bottom: 2rem;
      box-shadow: 0 4px 20px rgba(0, 0, 0, 0.4);
    }

    .hero-tag {
      font-size: 0.85rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--accent);
      margin-bottom: 0.25rem;
    }

    h1 {
      font-size: 1.75rem;
      font-weight: 700;
      color: #ffffff;
      margin-bottom: 0.75rem;
    }

    .hero-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 1rem;
      margin-top: 1rem;
      padding-top: 1rem;
      border-top: 1px solid var(--border);
    }

    .stat-item {
      display: flex;
      flex-direction: column;
    }

    .stat-label {
      font-size: 0.8rem;
      color: var(--text-secondary);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .stat-val {
      font-size: 1.15rem;
      font-weight: 600;
      color: var(--text-primary);
      margin-top: 0.15rem;
    }

    section.section-block {
      margin-bottom: 2.5rem;
    }

    p.section-note {
      color: var(--text-secondary);
      margin: 0 0 1rem;
    }

    h2.section-title {
      font-size: 1.35rem;
      font-weight: 600;
      color: #ffffff;
      margin-bottom: 1rem;
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }

    .table-wrap {
      overflow-x: auto;
      background-color: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: 10px;
    }

    table.candidate-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.92rem;
      text-align: left;
    }

    table.candidate-table th {
      background-color: var(--bg-elevated);
      color: var(--text-secondary);
      font-weight: 600;
      padding: 0.75rem 1rem;
      border-bottom: 1px solid var(--border);
    }

    table.candidate-table th.sortable-th {
      cursor: pointer;
      user-select: none;
      transition: background-color 0.15s ease, color 0.15s ease;
    }

    table.candidate-table th.sortable-th:hover {
      background-color: var(--border-accent);
      color: #ffffff;
    }

    .sort-indicator {
      display: inline-block;
      margin-left: 0.35rem;
      font-size: 0.75rem;
      color: var(--text-muted);
      opacity: 0.6;
    }

    th[data-sort-dir] .sort-indicator {
      color: var(--accent);
      opacity: 1;
      font-weight: bold;
    }

    table.candidate-table td {
      padding: 0.75rem 1rem;
      border-bottom: 1px solid var(--border);
      color: var(--text-primary);
    }

    table.candidate-table tr:last-child td {
      border-bottom: none;
    }

    table.candidate-table tr:hover td {
      background-color: rgba(255, 255, 255, 0.02);
    }

    .num-col {
      color: var(--text-muted);
      width: 40px;
    }

    .venue-name strong {
      color: #ffffff;
    }

    .snippet-cell {
      max-width: 320px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--text-secondary);
      font-size: 0.88rem;
    }

    a.email-link, a.meta-email {
      color: var(--accent);
      text-decoration: none;
    }

    a.email-link:hover, a.meta-email:hover {
      color: var(--accent-hover);
      text-decoration: underline;
    }

    .badge {
      display: inline-block;
      font-size: 0.75rem;
      font-weight: 600;
      padding: 0.2rem 0.55rem;
      border-radius: 6px;
      white-space: nowrap;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }

    .badge-eligible {
      background-color: var(--badge-green-bg);
      color: var(--badge-green-txt);
    }

    .badge-returning {
      background-color: var(--badge-amber-bg);
      color: var(--badge-amber-txt);
    }

    .badge-seasonal-hold, .badge-hold {
      background-color: #1e293b;
      color: #93c5fd;
    }

    .badge-gig-spacing, .badge-spacing {
      background-color: #3e2723;
      color: #ffab91;
    }

    .badge-direct-chat {
      background-color: #3b1b61;
      color: #ce93d8;
    }

    .badge-cooldown {
      background-color: #0d3c61;
      color: #4fc3f7;
    }

    .badge-no-booking-email {
      background-color: #3e2723;
      color: #ffab91;
    }

    .badge-out-of-state, .badge-outside-target-area {
      background-color: #2c2c2c;
      color: #9e9e9e;
    }

    .badge-sent {
      background-color: var(--badge-sent-bg);
      color: var(--badge-sent-txt);
    }

    .badge-replied {
      background-color: var(--badge-replied-bg);
      color: var(--badge-replied-txt);
    }

    .badge-interested {
      background-color: var(--badge-green-bg);
      color: var(--badge-green-txt);
    }

    .badge-booked {
      background-color: var(--badge-booked-bg);
      color: var(--badge-booked-txt);
    }

    .badge-not-interested {
      background-color: var(--badge-not-interested-bg);
      color: var(--badge-not-interested-txt);
    }

    .badge-no-response {
      background-color: var(--badge-no-response-bg);
      color: var(--badge-no-response-txt);
    }

    .badge-target-filled {
      background-color: var(--badge-amber-bg);
      color: var(--badge-amber-txt);
    }

    .badge-bounced {
      background-color: var(--badge-bounced-bg);
      color: var(--badge-bounced-txt);
    }

    .pitch-card {
      background-color: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-bottom: 1.5rem;
      padding: 1.25rem;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.2);
    }

    .pending-card {
      border-left: 4px solid var(--accent);
    }

    .pitch-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin-bottom: 0.75rem;
      padding-bottom: 0.75rem;
      border-bottom: 1px solid var(--border);
    }

    .pitch-title-wrap {
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }

    .pitch-num {
      font-size: 0.85rem;
      font-weight: 700;
      color: var(--accent);
      background-color: var(--bg-elevated);
      padding: 0.15rem 0.5rem;
      border-radius: 4px;
    }

    h3.pitch-venue {
      font-size: 1.15rem;
      font-weight: 600;
      color: #ffffff;
    }

    .pitch-meta {
      font-size: 0.9rem;
      color: var(--text-secondary);
    }

    .to-label {
      color: var(--text-muted);
      margin-right: 0.25rem;
    }

    .meta-secondary {
      color: var(--text-muted);
      margin-left: 0.25rem;
    }

    .pitch-subject {
      font-size: 0.95rem;
      color: var(--text-primary);
      margin-bottom: 0.75rem;
      padding: 0.5rem 0.75rem;
      background-color: var(--bg-elevated);
      border-radius: 6px;
    }

    .pitch-subject strong {
      color: var(--text-secondary);
      margin-right: 0.35rem;
    }

    blockquote.reply-quote {
      margin-top: 0.35rem;
      padding: 0.5rem 0.75rem;
      border-left: 3px solid var(--accent);
      background-color: var(--bg-primary);
      color: var(--text-primary);
      font-family: var(--font-sans);
      font-size: 0.92rem;
      border-radius: 0 4px 4px 0;
    }

    .suggestion-box {
      background-color: var(--bg-elevated);
      border: 1px solid var(--border-accent);
      padding: 0.75rem 1rem;
      border-radius: 6px;
      margin-top: 0.75rem;
      font-size: 0.88rem;
      line-height: 1.5;
    }

    .suggestion-action {
      color: var(--accent);
      font-weight: 600;
    }

    .dispatch-banner {
      background-color: var(--bg-surface);
      border: 1px solid var(--border);
      border-left: 4px solid var(--badge-green-txt);
      border-radius: 8px;
      padding: 1rem 1.25rem;
      margin-bottom: 1rem;
    }

    .pitch-body-wrap {
      position: relative;
    }

    .pitch-actions {
      display: flex;
      justify-content: flex-end;
      margin-bottom: 0.5rem;
    }

    .copy-btn {
      background-color: var(--bg-elevated);
      color: var(--text-primary);
      border: 1px solid var(--border-accent);
      border-radius: 6px;
      padding: 0.35rem 0.75rem;
      font-size: 0.8rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s ease-in-out;
    }

    .copy-btn:hover {
      background-color: var(--accent);
      color: #121212;
      border-color: var(--accent);
    }

    pre.pitch-body {
      background-color: var(--bg-primary);
      color: var(--text-primary);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 1rem;
      font-family: var(--font-mono);
      font-size: 0.9rem;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
    }

    iframe.pitch-body-frame {
      width: 100%;
      min-height: 200px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background-color: var(--bg-surface);
      color-scheme: dark;
    }

    footer {
      text-align: center;
      color: var(--text-muted);
      font-size: 0.85rem;
      margin-top: 3rem;
      padding-top: 1.5rem;
      border-top: 1px solid var(--border);
    }

    @media (max-width: 1024px) {
      .table-wrap {
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
      }

      table.candidate-table {
        min-width: 850px;
      }
    }

    @media (max-width: 600px) {
      body {
        padding: 0.75rem 0.5rem;
      }

      header.hero {
        padding: 1rem;
      }

      h1 {
        font-size: 1.35rem;
      }

      .hero-grid {
        grid-template-columns: 1fr 1fr;
      }

      .pitch-header {
        flex-direction: column;
        align-items: flex-start;
      }
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="hero">
      <div class="hero-tag">${heroTag}</div>
      <h1>${weekendLabel}</h1>
      <div class="hero-grid">
        ${heroStatsHtml}
      </div>
    </header>

    <main>
      ${candidatesSectionHtml}
      ${pendingSectionHtml}
      ${campaignsSectionHtml}
      ${batchSectionHtml}
      ${pitchesSectionHtml}
    </main>

    <footer>
      Generated by <code>/book-gig</code> • WebJamApps Music Outreach Engine
    </footer>
  </div>
  <script id="book-gig-run-data" type="application/json">
${
    scriptJson({
      candidates: result._runDataCandidates ?? result.candidates,
      pitches: result._runDataPitches ?? result.pitches,
      batchDispatch: result.batchDispatch,
      weekend: result.weekend,
      location: result.location,
      reportUrl: result.reportUrl,
      reportPublishId: result.reportPublishId,
      draftReview: result.draftReview,
      // What this page shows, kept beside the stored review: the eligible venues its table lists
      // and the fingerprint of each email card. Gate 1 and Gate 2 approve only what was shown.
      ...shown,
      batches: result._runDataBatches ?? (result.batchDispatch
        ? [{
          candidateIds: (result.candidates || []).map((c) =>
            c._id || (c as unknown as { venueId?: string }).venueId || c.name
          ),
          requested: result.batchDispatch.requested,
          sent: result.batchDispatch.sent,
          skippedVenueIds: (result.batchDispatch.skipped || []).map((s) =>
            s.venueId || s.venueName
          ),
        }]
        : undefined),
    })
  }
  </script>
  <script src="/outreach/table-sort.js?v=2"></script>
  <script>
${SORTING_SCRIPT}
  </script>
</body>
</html>`;
}

/** A short ID for the eligible list a page shows: the same venues give the same ID. */
export function eligibleListId(ids: string[]): string {
  return computeDraftFingerprint(["eligible-list", ...[...ids].sort()].join("\n")).slice(0, 12);
}

/**
 * A short ID for the email cards a page shows, bound to the batch and Gate 1 revision they were
 * reviewed for and to the one publish that showed them (D-113): an ID shown for an earlier
 * revision, or printed before the report was replaced, never approves a later page, even when
 * the copy is identical.
 */
export function emailDraftsId(
  drafts: { venueId: string; fingerprint: string }[],
  run:
    | { batchId?: string; venueApprovalRevision?: string; reportPublishId?: string }
    | null
    | undefined,
): string {
  const pairs = drafts.map((d) => `${d.venueId}:${d.fingerprint}`).sort();
  return computeDraftFingerprint(
    [
      "email-drafts",
      `batch:${run?.batchId ?? ""}`,
      `revision:${run?.venueApprovalRevision ?? ""}`,
      `publish:${run?.reportPublishId ?? ""}`,
      ...pairs,
    ].join("\n"),
  ).slice(0, 12);
}

/**
 * The eligible venue IDs in the page's candidate table and the fingerprints of its email cards,
 * with the IDs printed on the page and by the command that published it. An approval names the ID
 * Josh was shown and is refused once the weekend's report shows something else.
 */
export function shownOnPage(result: BookGigResult): {
  shownEligibleIds: string[];
  shownDrafts: { venueId: string; fingerprint: string }[];
  shownListId: string;
  shownDraftsId: string;
} {
  const shownEligibleIds = [
    ...new Set((result.candidates || []).filter(isPitchableCandidate).map((c) => String(c._id))),
  ];
  const shownDrafts = (result.pitches || []).map((p) => ({
    venueId: String(p.venueId),
    fingerprint: computeDraftFingerprint({ subject: p.subject, body: p.htmlBody || p.body }),
  }));
  return {
    shownEligibleIds,
    shownDrafts,
    shownListId: eligibleListId(shownEligibleIds),
    shownDraftsId: emailDraftsId(shownDrafts, {
      ...result.draftReview,
      reportPublishId: result.reportPublishId,
    }),
  };
}

/**
 * What a command prints after publishing: the report link, and the IDs Josh is shown, which the
 * approvals name with --shown-list and --shown-drafts. Nothing when the report was not published.
 */
export function formatShownReport(
  result: BookGigResult & { reportUrl?: string },
  leading = "",
): string[] {
  const link = shownReportLink(result);
  if (!link) return [];
  const { shownListId, shownDraftsId } = shownOnPage(result);
  const lines = [`${leading}🌐 Live web-jam.com Report URL: ${link}`];
  if (result.candidates.some(isPitchableCandidate)) {
    lines.push(
      `🆔 Eligible list ID shown: ${shownListId} (record Gate 1 with --shown-list ${shownListId})`,
    );
  }
  if (result.pitches.length) {
    lines.push(
      `🆔 Email drafts ID shown: ${shownDraftsId} (approve copy with --shown-drafts ${shownDraftsId})`,
    );
  }
  return lines;
}

/**
 * The report link to give Josh. Each publish sends its own token as the report's publishToken,
 * and the link carries it as `v`: the server serves the page only while it is still that
 * publish, and answers a replaced one with a page saying so (D-113). No printed link has been
 * requested before, so no cache holds a different copy under it.
 */
export function shownReportLink(result: BookGigResult): string | null {
  if (!result.reportUrl || !result.reportPublishId) return null;
  const { shownListId, shownDraftsId } = shownOnPage(result);
  const sep = result.reportUrl.includes("?") ? "&" : "?";
  return `${result.reportUrl}${sep}list=${shownListId}&drafts=${shownDraftsId}` +
    `&v=${encodeURIComponent(result.reportPublishId)}`;
}

/**
 * The run data embedded in a report page, or null when the page holds none that parses. A report
 * stored before `<` was encoded can hold `</script>` inside a value, so the block ends at the
 * first end tag that leaves complete JSON.
 */
function parseRunData(htmlContent: string): Fields | null {
  const open = htmlContent.match(
    /<script\s+id=["']book-gig-run-data["']\s+type=["']application\/json["']>/i,
  );
  if (!open) return null;
  const block = htmlContent.slice(open.index! + open[0].length);
  for (const end of block.matchAll(/<\/script>/gi)) {
    try {
      const parsed = JSON.parse(block.slice(0, end.index));
      return isRecord(parsed) ? parsed : null;
    } catch {
      // This end tag is inside a value.
    }
  }
  return null;
}

/**
 * Extract structured run data from an existing Dark Mode HTML artifact, with public fields only.
 * Reads the embedded JSON script tag if present, falling back to DOM regex parsing.
 */
export function extractRunDataFromHtml(htmlContent: string): {
  candidates?: CandidateVenue[];
  pitches?: PitchEmail[];
  batchDispatch?: BatchDispatchResult;
  reportUrl?: string;
  batches?: WeekendRunData["batches"];
  draftReview?: DraftReview;
  reportPublishId?: string;
  shownEligibleIds?: string[];
  shownDrafts?: { venueId: string; fingerprint: string }[];
} | null {
  const parsed = parseRunData(htmlContent);
  if (parsed) {
    return {
      candidates: publicList(parsed.candidates, publicCandidate),
      pitches: publicList(parsed.pitches, publicPitch),
      batchDispatch: publicDispatch(parsed.batchDispatch),
      reportUrl: typeof parsed.reportUrl === "string" ? parsed.reportUrl : undefined,
      batches: publicBatches(parsed.batches),
      draftReview: publicReview(parsed.draftReview),
      reportPublishId: typeof parsed.reportPublishId === "string"
        ? parsed.reportPublishId
        : undefined,
      shownEligibleIds: Array.isArray(parsed.shownEligibleIds)
        ? parsed.shownEligibleIds.map(String)
        : undefined,
      shownDrafts: Array.isArray(parsed.shownDrafts) ? parsed.shownDrafts : undefined,
    };
  }

  // Fallback: parse HTML tags
  const candidates: CandidateVenue[] = [];
  const candidateRowRegex = /<tr\s+data-venue-id=["']([^"']+)["'][^>]*>([\s\S]*?)<\/tr>/gi;
  let match: RegExpExecArray | null;
  while ((match = candidateRowRegex.exec(htmlContent)) !== null) {
    const venueId = match[1];
    const rowHtml = match[2];
    const venueNameMatch = rowHtml.match(
      /<td class="venue-name">\s*<strong>(.*?)<\/strong>\s*<\/td>/i,
    );
    if (venueNameMatch) {
      const name = venueNameMatch[1].trim();
      candidates.push({
        _id: venueId,
        name,
      });
    }
  }

  const pitches: PitchEmail[] = [];
  const pitchCardRegex =
    /<section\s+class="pitch-card"[^>]*data-venue-id=["']([^"']+)["'][^>]*>([\s\S]*?)<\/section>/gi;
  while ((match = pitchCardRegex.exec(htmlContent)) !== null) {
    const venueId = match[1];
    const cardHtml = match[2];
    const venueMatch = cardHtml.match(/<h3 class="pitch-venue">(.*?)<\/h3>/i);
    const toMatch = cardHtml.match(/<a\s+href="mailto:([^"]+)"/i);
    const subjectMatch = cardHtml.match(/<strong>Subject:<\/strong>\s*<span>(.*?)<\/span>/i);
    const bodyMatch = cardHtml.match(/<pre class="pitch-body"[^>]*>([\s\S]*?)<\/pre>/i);

    if (venueMatch) {
      pitches.push({
        venueId,
        venueName: venueMatch[1].trim(),
        to: toMatch ? toMatch[1].trim() : "",
        subject: subjectMatch ? subjectMatch[1].trim() : "",
        body: bodyMatch ? bodyMatch[1].trim() : "",
      });
    }
  }

  let batchDispatch: BatchDispatchResult | undefined;
  const dispatchMatch = htmlContent.match(
    /<p><strong>Dispatched:<\/strong>\s*(\d+)\s*of\s*(\d+)\s*venue pitch emails sent\.<\/p>/i,
  );
  if (dispatchMatch) {
    batchDispatch = {
      requested: parseInt(dispatchMatch[2], 10),
      sent: parseInt(dispatchMatch[1], 10),
      skipped: [],
      records: [],
    };
  }

  if (candidates.length > 0 || pitches.length > 0 || batchDispatch) {
    return { candidates, pitches, batchDispatch };
  }
  return null;
}
