// src/book-gig/types.ts — Type definitions for /book-gig skill & CLI

import type { LinkGigResult } from "./venue_link.ts";

export type BookGigMode =
  | "preview"
  | "send"
  | "replies"
  | "link-gig"
  | "hold"
  | "clear-hold"
  | "gate1"
  | "gate2";

export type HoldField = "resumeBooking" | "bookedThrough";

export interface TargetWeekend {
  start: string; // ISO date string (YYYY-MM-DD), usually Friday
  end: string; // ISO date string (YYYY-MM-DD), usually Sunday
  rawText: string;
  label: string; // e.g. "October 16–18, 2026"
  year: number;
  month: number; // 1-12
  days: number[]; // e.g. [16, 17, 18]
}

export interface TargetLocation {
  raw: string;
  city?: string;
  state?: string;
  zip?: string;
  metroSlug?: string;
  cities?: string[];
  includeSurrounding?: boolean;
  surroundingCities?: string[];
  allLocations?: boolean;
}

export type TemplateVenueType =
  | "Originals"
  | "PubFestivalBrewery"
  | "MidRangeCafeBar"
  | "OnlineForm";

/** The stage of a venue's first pitch for a weekend, by its relationship. */
export type FirstPitchStage = "cold" | "returning" | "upcoming";

/** The stage of every repeat pitch for a weekend, one per relationship. */
export type FollowUpStage = "second-pitch" | "second-pitch-returning" | "second-pitch-upcoming";

export type TemplateStage = FirstPitchStage | FollowUpStage;

export interface EmailTemplate {
  _id?: string;
  type: TemplateVenueType;
  stage?: TemplateStage;
  subject?: string;
  introHtml?: string;
  bodyHtml?: string;
  footerPhotoRef?: string;
  /** Server-selected inline image. Only legacy responses omit this field. */
  readonly footerPhotoCid?: string | null;
  active?: boolean;
}

export type ExclusionReason =
  | "seasonal-hold"
  | "gig-spacing"
  | "direct-chat"
  | "cooldown"
  | "no-booking-email"
  | "out-of-state"
  | "outside-target-area";

export interface CandidateBadgeInfo {
  badge: string;
  cssClass: string;
  isExcluded: boolean;
}

export interface CandidateVenue {
  _id: string;
  name: string;
  city?: string;
  usState?: string;
  address?: string;
  email?: string;
  secondaryEmail?: string;
  venueType?: string;
  templateOverride?: string;
  /** @deprecated Dropped in web-jam-tools#897 / web-jam-back#1053; returning status is derived from gig history */
  relationshipStage?: TemplateStage;
  /** Newest pitch for the target weekend, as GET /outreach/candidates serves it; null when never pitched. */
  lastPitchDate?: string | null;
  contactName?: string;
  phone?: string;
  notes?: string;
  bookingNotes?: string;
  contactNotes?: string;
  priorContactNotes?: string;
  touches?: Array<{
    type?: string;
    date?: string | Date;
    note?: string;
    [key: string]: unknown;
  }>;
  priorGigs?: unknown[];
  outreachEligible?: boolean;
  bookingStatus?: string;
  lastGig?: {
    _id?: string;
    date?: string;
    datetime?: string | Date;
    time?: string;
    location?: string;
    venue?: string;
    venueId?: string;
    [key: string]: unknown;
  } | null;
  nextGig?: {
    _id?: string;
    date?: string;
    datetime?: string | Date;
    time?: string;
    location?: string;
    venue?: string;
    venueId?: string;
    [key: string]: unknown;
  } | null;
  gigInterval?: number;
  payAmount?: number;
  resumeBooking?: string | Date | null;
  bookedThrough?: string | Date | null;
  cooldownSentDate?: string | Date | null;
  cooldownRepliedDate?: string | Date | null;
  activeDirectChat?: boolean;
  conflictingGigDate?: string | Date | null;
  lastSentDate?: string | Date | null;
  sentAt?: string | Date | null;
  statusBadge?: string;
  isExcluded?: boolean;
  exclusionReason?: ExclusionReason | string;
  reason?: {
    lastGigDate?: string | null;
    gigIntervalMonths?: number;
    nearestGigMonthsAway?: number | null;
    spacingNote?: string;
    resumeBookingExpired?: boolean;
    resumeBooking?: string | Date | null;
    bookedThrough?: string | Date | null;
    conflictingGigDate?: string | Date | null;
    cooldownSentDate?: string | Date | null;
    cooldownRepliedDate?: string | Date | null;
    lastSentDate?: string | Date | null;
    sentAt?: string | Date | null;
    activeDirectChat?: boolean;
    statusBadge?: string;
    exclusionReason?: ExclusionReason | string;
    targetWeekend?: TargetWeekend | { start: string; end: string } | Date | null;
  };
  targetWeekend?: TargetWeekend | { start: string; end: string } | Date | null;
  distanceMiles?: number;
  distanceKm?: number;
}

export interface PitchEmail {
  venueId: string;
  venueName: string;
  to: string;
  secondaryTo?: string;
  contactName?: string;
  phone?: string;
  subject: string;
  body: string;
  htmlBody?: string;
  templateType?: string;
  templateStage?: string;
  customIntro?: string;
  customBody?: string;
}

export interface BatchDispatchSkipped {
  venueId: string;
  venueName: string;
  reason: string;
}

export interface BatchDispatchResult {
  requested: number;
  sent: number;
  skipped: BatchDispatchSkipped[];
  records: unknown[];
}

export interface OutreachSuggestion {
  intent?: string;
  confidence?: number;
  action?: string;
  notes?: string;
  suggestedBookingStatus?: string;
  reviewed?: boolean;
}

export interface OutreachCampaignRecord {
  _id: string;
  venueId: string;
  venueName?: string;
  location?: string;
  targetDates?: string;
  targetWeekend?: {
    start: string | Date;
    end: string | Date;
  };
  sentAt?: string | Date;
  created_at?: string | Date;
  status: string; // 'sent' | 'replied' | 'interested' | 'booked' | 'not-interested' | 'no-response' | 'target-filled'
  replySnippet?: string;
  repliedAt?: string | Date;
  replyKind?: string;
  suggestion?: OutreachSuggestion;
  step?: number;
  templateUsed?: string;
  bookingPeriod?: string;
  gmailThreadId?: string;
  messageId?: string;
}

export interface RepliesTrackingResult {
  pendingReplies: OutreachCampaignRecord[];
  campaigns: OutreachCampaignRecord[];
  targetWeekend?: TargetWeekend;
}

export interface VenueHoldResult {
  venueId: string;
  venueName: string;
  resumeBooking?: string;
  bookedThrough?: string;
  eligibleDate?: string;
  message: string;
}

export interface ClearVenueHoldResult {
  venueId: string;
  venueName: string;
  clearedField: HoldField;
  previousValue?: string;
  message: string;
}

export interface PitchPreview {
  venueId: string;
  venueName: string;
  subject: string;
  /**
   * The rendered email HTML, exactly as returned by the backend's
   * `buildPitchEmail()` via `GET /outreach/preview` (web-jam-tools#948) — the
   * same function `POST /outreach/batch` mails through, so this is
   * byte-identical to what is dispatched rather than a second rendering.
   */
  body: string;
}

export interface Gate1ApprovalRecord {
  _id?: string;
  batchId: string;
  weekend?: string;
  targetWeekend?: {
    start: string | Date;
    end: string | Date;
  };
  /** Every venue ever approved for the weekend: the run's history, only ever widened. */
  venueIds: string[];
  /** The venues approved for the current run (design 4.15.1); absent on a legacy record. */
  activeVenueIds?: string[];
  /** Server-generated revision of this approval; absent on a legacy record. */
  revision?: string;
  /** Per-venue approval times, the newest approval of each venue for the weekend. */
  venueApprovals?: { venueId: string; approvedAt: string | Date }[];
  approver: string;
  approvedAt?: string | Date;
  notes?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string | Date;
  updatedAt?: string | Date;
}

export interface DraftFingerprintItem {
  venueId: string;
  fingerprint: string;
  subject?: string;
}

export interface Gate2ApprovalRecord {
  _id?: string;
  batchId: string;
  weekend?: string;
  targetWeekend?: {
    start: string | Date;
    end: string | Date;
  };
  draftFingerprints: DraftFingerprintItem[];
  /** The Gate 1 revision this copy approval is bound to (design 4.15.1). */
  venueApprovalRevision?: string;
  revision?: string;
  approver: string;
  approvedAt?: string | Date;
  notes?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string | Date;
  updatedAt?: string | Date;
}

/** One draft exactly as the review artifact displayed it, with the edits that produced it. */
export interface ReviewedDraft {
  venueId: string;
  venueName: string;
  subject: string;
  /** The backend's rendered HTML, or its plain text when it rendered none. */
  htmlBody: string;
  templateStage?: string;
  customIntro?: string;
  customBody?: string;
  fingerprint: string;
}

/**
 * The drafts a Gate 2 review displayed for one Gate 1 revision of a run. It rides in the stored
 * report's run data, so a later invocation approves exactly what was displayed (design 4.15.0,
 * "Sending the April eligible list through both approvals").
 */
export interface DraftReview {
  batchId: string;
  venueApprovalRevision: string;
  /** `YYYY-MM-DD to YYYY-MM-DD`. */
  targetWeekend: string;
  /** The readable date label the copy uses, such as `Apr 2-4`. */
  targetDates: string;
  bookingPeriod: string;
  drafts: ReviewedDraft[];
}

export interface VenueTweak {
  venueId?: string;
  venueName?: string;
  customBody?: string;
  customIntro?: string;
  notes?: string;
}

export interface ParsedBookGigArgs {
  mode: BookGigMode;
  weekend?: TargetWeekend;
  location?: TargetLocation;
  includeVenues?: string[];
  excludeVenues?: string[];
  confirmDrafts?: boolean;
  noOpen?: boolean;
  linkVenueName?: string;
  holdVenue?: string;
  holdUntil?: string;
  bookedThrough?: string;
  clearHoldField?: string;
  approver?: string;
  notes?: string;
  batchId?: string;
  /** The eligible list ID Josh was shown, which --record-gate1 must name. */
  shownList?: string;
  /** The email drafts ID Josh was shown, which copy approval must name. */
  shownDrafts?: string;
  tweakVenue?: string;
  customBody?: string;
  customIntro?: string;
  tweaks?: VenueTweak[];
  confirmAll?: boolean;
  recordGate2?: boolean;
  rawArgs: string;
}

export interface BookGigResult {
  mode: BookGigMode;
  weekend?: TargetWeekend;
  location?: TargetLocation;
  includeVenues?: string[];
  excludeVenues?: string[];
  confirmDrafts?: boolean;
  candidates: CandidateVenue[];
  density: {
    count: number;
    isSparse: boolean;
    suggestedMetro?: string;
  };
  pitches: PitchEmail[];
  batchDispatch?: BatchDispatchResult;
  repliesTracking?: RepliesTrackingResult;
  linkGig?: LinkGigResult;
  holdResult?: VenueHoldResult;
  clearHoldResult?: ClearVenueHoldResult;
  gate1Record?: Gate1ApprovalRecord;
  gate2Record?: Gate2ApprovalRecord;
  tweaksApplied?: VenueTweak[];
  gate2Status?: "holding" | "tweaked" | "approved";
  /** The drafts a Gate 2 review displayed, carried in the stored report for a later approval. */
  draftReview?: DraftReview;
  htmlPath?: string;
  reportUrl?: string;
  /** Set only by a successful publish; makes the printed report link unique to that publish. */
  reportPublishId?: string;
  openedBrowser?: boolean;
}
