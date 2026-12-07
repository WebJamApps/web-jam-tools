// src/book-gig/run_review.ts — carries one run's approved venues and reviewed drafts across
// separate /book-gig invocations: Gate 1, the Gate 2 review loop, copy approval and preflight.
//
// Design: ~/Dropbox/web-jam-llms/gig-outreach/gig-outreach-design-2026-09-18.md, "Sending the
// April eligible list through both approvals". The current Gate 1 approval identifies the run,
// and the stored review artifact keeps the complete subject, rendered HTML, per-venue edits and
// fingerprints for that revision, so approving all uses the drafts actually displayed.

import type {
  CandidateVenue,
  DraftReview,
  Gate1ApprovalRecord,
  OutreachCampaignRecord,
  PitchEmail,
  ReviewedDraft,
  TargetWeekend,
  VenueTweak,
} from "./types.ts";
import {
  type BackendConfigOptions,
  computeDraftFingerprint,
  lookupGate1Approval,
} from "./outreach_api.ts";
import { findTweakForCandidate } from "./pitch.ts";
import { extractRunDataFromHtml } from "./html.ts";
import { fetchOutreachReport } from "./publish.ts";

/** The batch both approvals are recorded under: `--batch-id`, or the weekend's own dates. */
export function resolveRunBatchId(weekend: TargetWeekend, batchId?: string): string {
  return (batchId || `${weekend.start}-to-${weekend.end}`).trim();
}

/** `YYYY-MM-DD to YYYY-MM-DD`, the explicit weekend the backend reads pitch history by. */
export function explicitWeekend(weekend: TargetWeekend): string {
  return `${weekend.start} to ${weekend.end}`;
}

export interface Gate1Run {
  record: Gate1ApprovalRecord;
  revision: string;
  /** The distinct venues approved for the current run. */
  runIds: string[];
}

/**
 * Reads the current Gate 1 approval for the batch. Fails closed: a missing approval, a lookup
 * that could not run, or a legacy approval with no revision or run list all refuse, because none
 * of them identifies a run that copy approval and preflight can be bound to.
 */
export async function readGate1Run(
  batchId: string,
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<Gate1Run> {
  const lookup = await lookupGate1Approval(batchId, options, fetchFn);
  if (lookup.status === "indeterminate") {
    throw new Error(
      `Cannot read the Gate 1 venue approval for batch '${batchId}': ${lookup.reason}. ` +
        `Nothing was changed; re-run once the backend is reachable.`,
    );
  }
  if (lookup.status === "absent") {
    throw new Error(
      `No Gate 1 venue approval is recorded for batch '${batchId}'. Show Josh the eligible list ` +
        `and record his approval with --record-gate1 first.`,
    );
  }
  const record = lookup.record;
  const revision = typeof record.revision === "string" ? record.revision.trim() : "";
  if (!revision || !Array.isArray(record.activeVenueIds)) {
    throw new Error(
      `The Gate 1 venue approval for batch '${batchId}' was recorded before run revisions, so ` +
        `it names no run. Show Josh the eligible list and record it again with --record-gate1.`,
    );
  }
  const runIds = [...new Set(record.activeVenueIds.map((id) => String(id).trim()))];
  if (runIds.length === 0) {
    throw new Error(`The Gate 1 venue approval for batch '${batchId}' names no venues.`);
  }
  return { record, revision, runIds };
}

/**
 * The run's venues among the current candidates. A run venue that is no longer a pitchable
 * candidate refuses the step, naming it, unless the caller allows it (the send step allows a
 * venue already pitched under this approval, which the backend then leaves out of the batch).
 */
export function runCandidates(
  run: Gate1Run,
  candidates: CandidateVenue[],
): { present: CandidateVenue[]; absentIds: string[] } {
  const byId = new Map<string, CandidateVenue>();
  for (const c of candidates) {
    if (c._id && c.email && !c.isExcluded && !byId.has(String(c._id))) byId.set(String(c._id), c);
  }
  const present: CandidateVenue[] = [];
  const absentIds: string[] = [];
  for (const id of run.runIds) {
    const c = byId.get(id);
    if (c) present.push(c);
    else absentIds.push(id);
  }
  return { present, absentIds };
}

/**
 * web-jam-back's `timestamp` (pitch-eligibility.ts): a Date, string or number with a finite time.
 * Anything else, null included, is unknown rather than the Unix epoch.
 */
export function backendTimestamp(value: unknown): number | null {
  if (!(value instanceof Date) && typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

/** When Gate 1 last approved this venue, or null unless exactly one valid time is recorded. */
function venueApprovedAt(run: Gate1Run, venueId: string): number | null {
  const entries = (run.record.venueApprovals ?? []).filter((a) =>
    String(a.venueId).toLowerCase() === venueId.toLowerCase()
  );
  return entries.length === 1 ? backendTimestamp(entries[0].approvedAt) : null;
}

/**
 * The run venues among `ids` that were not pitched for this weekend since Gate 1 approved them,
 * by the rule web-jam-back's preflight applies (`pitchedSinceApproval` over the records its
 * weekend query returns): such a venue dropped out (a reply, a hold, a filled weekend), so the
 * selection changed and needs a revised approval.
 * - The weekend is the one preflight is sent, its days read as full timestamps; a record counts
 *   when its own range starts no later than the weekend's end and ends no earlier than its start.
 * - The newest valid pitch time must be at or after a valid approval time. An unknown approval
 *   time, or no valid pitch time, counts as dropped: completion is never assumed.
 */
export function venuesNotPitchedSinceApproval(
  run: Gate1Run,
  ids: string[],
  records: OutreachCampaignRecord[],
  weekend: TargetWeekend,
): string[] {
  const weekendStart = backendTimestamp(weekend.start);
  const weekendEnd = backendTimestamp(weekend.end);
  if (weekendStart === null || weekendEnd === null) return [...ids];
  const overlaps = (r: OutreachCampaignRecord) => {
    const start = backendTimestamp(r.targetWeekend?.start);
    const end = backendTimestamp(r.targetWeekend?.end);
    return start !== null && end !== null && start <= weekendEnd && end >= weekendStart;
  };
  return ids.filter((id) => {
    const approvedAt = venueApprovedAt(run, id);
    if (approvedAt === null) return true;
    const times = records
      .filter((r) => String(r.venueId).toLowerCase() === id.toLowerCase() && overlaps(r))
      .map((r) => backendTimestamp(r.sentAt ?? r.created_at))
      .filter((t): t is number => t !== null);
    return times.length === 0 || Math.max(...times) < approvedAt;
  });
}

/**
 * Resolves each requested tweak to exactly one run venue, by id or name, so an edit always
 * lands on the venue named and never on none.
 */
export function resolveTweaks(
  candidates: CandidateVenue[],
  tweaks: VenueTweak[] = [],
): Map<string, VenueTweak> {
  const resolved = new Map<string, VenueTweak>();
  for (const tweak of tweaks) {
    // `--tweak-venue` takes a name or an id; either names exactly one run venue.
    const matches = candidates.filter((c) =>
      findTweakForCandidate(c, [tweak]) === tweak || tweak.venueName === c._id
    );
    const label = tweak.venueName || tweak.venueId || "(unnamed)";
    if (matches.length === 0) {
      throw new Error(`No venue in this run matches the edit for '${label}'.`);
    }
    if (matches.length > 1) {
      throw new Error(
        `The edit for '${label}' matches ${matches.length} venues in this run ` +
          `(${matches.map((c) => c.name).join(", ")}); name the venue by its id.`,
      );
    }
    const c = matches[0];
    const prior = resolved.get(c._id) || {};
    resolved.set(c._id, {
      venueId: c._id,
      venueName: c.name,
      customIntro: tweak.customIntro ?? prior.customIntro,
      customBody: tweak.customBody ?? prior.customBody,
    });
  }
  return resolved;
}

/**
 * The edits a stored review carried for this run, as tweaks keyed by venue id. Only a review of
 * the same batch and Gate 1 revision counts: an edit made for an earlier run is never carried.
 */
export function carriedTweaks(review: DraftReview | null, run: Gate1Run, batchId: string) {
  const tweaks = new Map<string, VenueTweak>();
  if (!review || review.batchId !== batchId || review.venueApprovalRevision !== run.revision) {
    return tweaks;
  }
  const runSet = new Set(run.runIds);
  for (const d of review.drafts) {
    if (!runSet.has(d.venueId) || (!d.customIntro && !d.customBody)) continue;
    tweaks.set(d.venueId, {
      venueId: d.venueId,
      venueName: d.venueName,
      customIntro: d.customIntro,
      customBody: d.customBody,
    });
  }
  return tweaks;
}

/** The fingerprint Gate 2 records for one draft: its subject and the HTML displayed. */
export function draftFingerprint(subject: string, htmlBody: string): string {
  return computeDraftFingerprint({ subject, body: htmlBody });
}

/** The drafts as displayed, each with the explicit edits that produced it and its fingerprint. */
export function toReviewedDrafts(
  pitches: PitchEmail[],
  edits: Map<string, VenueTweak>,
): ReviewedDraft[] {
  return pitches.map((p) => {
    const html = p.htmlBody || p.body;
    const edit = edits.get(String(p.venueId));
    return {
      venueId: String(p.venueId),
      venueName: p.venueName,
      subject: p.subject,
      htmlBody: html,
      ...(p.templateStage ? { templateStage: p.templateStage } : {}),
      ...(edit?.customIntro ? { customIntro: edit.customIntro } : {}),
      ...(edit?.customBody ? { customBody: edit.customBody } : {}),
      fingerprint: draftFingerprint(p.subject, html),
    };
  });
}

export interface DraftComparison {
  changed: ReviewedDraft[];
  missing: ReviewedDraft[];
  extra: ReviewedDraft[];
  duplicated: string[];
}

/**
 * Compares the drafts displayed with a fresh render of the same run. Any difference means the
 * copy Josh would approve is not the copy displayed, so approval waits for a fresh review.
 */
export function compareReviewedDrafts(
  displayed: ReviewedDraft[],
  rendered: ReviewedDraft[],
): DraftComparison {
  const shown = new Map<string, ReviewedDraft>();
  const duplicated: string[] = [];
  for (const d of displayed) {
    if (shown.has(d.venueId)) duplicated.push(d.venueId);
    shown.set(d.venueId, d);
  }
  const fresh = new Map(rendered.map((d) => [d.venueId, d]));
  // A displayed draft whose stored fingerprint does not match its own copy is not trusted either.
  const differs = (d: ReviewedDraft) => {
    const s = shown.get(d.venueId);
    return Boolean(s) &&
      (s!.fingerprint !== d.fingerprint ||
        draftFingerprint(s!.subject, s!.htmlBody) !== s!.fingerprint);
  };
  return {
    changed: rendered.filter(differs),
    missing: rendered.filter((d) => !shown.has(d.venueId)),
    extra: displayed.filter((d) => !fresh.has(d.venueId)),
    duplicated,
  };
}

export function comparisonIsClean(c: DraftComparison): boolean {
  return !c.changed.length && !c.missing.length && !c.extra.length && !c.duplicated.length;
}

/** One line per difference, naming the venue, for the chat and the terminal. */
export function describeComparison(c: DraftComparison): string[] {
  return [
    ...c.changed.map((d) =>
      `  - ${d.venueName} (${d.venueId}): the copy changed since it was displayed`
    ),
    ...c.missing.map((d) => `  - ${d.venueName} (${d.venueId}): not among the drafts displayed`),
    ...c.extra.map((d) => `  - ${d.venueName} (${d.venueId}): displayed but no longer in this run`),
    ...c.duplicated.map((id) => `  - ${id}: displayed more than once`),
  ];
}

export function buildDraftReview(
  batchId: string,
  run: Gate1Run,
  weekend: TargetWeekend,
  bookingPeriod: string,
  drafts: ReviewedDraft[],
): DraftReview {
  return {
    batchId,
    venueApprovalRevision: run.revision,
    targetWeekend: explicitWeekend(weekend),
    targetDates: weekend.label,
    bookingPeriod,
    drafts,
  };
}

export type StoredReviewRead =
  | {
    status: "found";
    review: DraftReview;
    /** The fingerprint of each email card the stored report page shows. */
    shownDrafts?: { venueId: string; fingerprint: string }[];
    /** The publish the stored report page belongs to (D-113). */
    reportPublishId?: string;
  }
  | { status: "none" }
  | { status: "failed"; error: string };

/**
 * Reads the review stored with the weekend's report. Only an absent report or a report with no
 * review means "none"; anything unreadable is "failed", and the caller refuses on it.
 */
export async function readStoredDraftReview(
  weekend: TargetWeekend,
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<StoredReviewRead> {
  const prior = await fetchOutreachReport(`${weekend.start}-to-${weekend.end}`, options, fetchFn);
  if (prior.status === "failed") return { status: "failed", error: prior.error };
  if (prior.status === "none") return { status: "none" };
  const data = extractRunDataFromHtml(prior.html);
  const review = data?.draftReview;
  if (!review) return { status: "none" };
  if (!isDraftReview(review)) {
    return { status: "failed", error: "the stored review is incomplete" };
  }
  return {
    status: "found",
    review,
    shownDrafts: data?.shownDrafts,
    reportPublishId: data?.reportPublishId,
  };
}

/**
 * Whether the stored report page shows exactly the stored review's drafts: the same venues, each
 * card with the review's fingerprint. A later run that replaced the cards, or a report stored
 * before pages recorded their cards, leaves the review unshown, and copy approval refuses it.
 */
export function reviewShownOnPage(read: StoredReviewRead): boolean {
  if (read.status !== "found" || !Array.isArray(read.shownDrafts)) return false;
  const shown = new Map<string, string>();
  for (const d of read.shownDrafts) {
    if (!d || typeof d.venueId !== "string" || shown.has(d.venueId)) return false;
    shown.set(d.venueId, d.fingerprint);
  }
  const drafts = read.review.drafts;
  return shown.size === drafts.length &&
    drafts.every((d) => shown.get(d.venueId) === d.fingerprint);
}

export type ShownListRead =
  | { status: "found"; ids: string[] }
  | { status: "none"; reason: string }
  | { status: "failed"; error: string };

/**
 * The eligible venue IDs the weekend's stored report page listed when Josh was shown it. Gate 1
 * records only that list, so a venue that became eligible since cannot join the run unseen.
 */
export async function readShownEligibleIds(
  weekend: TargetWeekend,
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<ShownListRead> {
  const prior = await fetchOutreachReport(`${weekend.start}-to-${weekend.end}`, options, fetchFn);
  if (prior.status === "failed") return { status: "failed", error: prior.error };
  if (prior.status === "none") {
    return { status: "none", reason: "no eligible list has been shown for this weekend" };
  }
  const ids = extractRunDataFromHtml(prior.html)?.shownEligibleIds;
  if (!ids) {
    return { status: "none", reason: "the weekend's report does not record the list it shows" };
  }
  return { status: "found", ids };
}

function isDraftReview(value: unknown): value is DraftReview {
  const r = value as DraftReview;
  return Boolean(
    r && typeof r.batchId === "string" && typeof r.venueApprovalRevision === "string" &&
      typeof r.targetWeekend === "string" && typeof r.targetDates === "string" &&
      typeof r.bookingPeriod === "string" && Array.isArray(r.drafts) &&
      r.drafts.every((d) =>
        d && typeof d.venueId === "string" && typeof d.subject === "string" &&
        typeof d.htmlBody === "string" && typeof d.fingerprint === "string"
      ),
  );
}

/**
 * The stored review for exactly this run, or the reason there is none. Copy approval and the
 * send step refuse on anything but a review of the same batch, revision and weekend.
 */
export function reviewForRun(
  read: StoredReviewRead,
  run: Gate1Run,
  batchId: string,
  weekend: TargetWeekend,
): { review: DraftReview } | { reason: string } {
  if (read.status === "failed") {
    return { reason: `the stored review could not be read (${read.error})` };
  }
  if (read.status === "none") {
    return { reason: "no review of the drafts is stored for this weekend" };
  }
  const r = read.review;
  if (r.batchId !== batchId || r.venueApprovalRevision !== run.revision) {
    return { reason: "the stored review belongs to an earlier venue approval" };
  }
  if (r.targetWeekend !== explicitWeekend(weekend)) {
    return {
      reason: `the stored review is for ${r.targetWeekend}, not ${explicitWeekend(weekend)}`,
    };
  }
  return { review: r };
}
