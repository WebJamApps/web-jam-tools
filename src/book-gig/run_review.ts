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
  | { status: "found"; review: DraftReview }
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
  return { status: "found", review };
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
