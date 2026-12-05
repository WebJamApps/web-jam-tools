// src/book-gig/candidates.ts — Candidate venue query and geographic filtering for /book-gig

import type {
  CandidateBadgeInfo,
  CandidateVenue,
  ExclusionReason,
  OutreachCampaignRecord,
  TargetLocation,
  TargetWeekend,
} from "./types.ts";
import { resolveBackendConfig } from "./outreach_api.ts";
import { getDefaultLocation, US_STATES } from "./parser.ts";

export const DIRECT_CHAT_REGEX =
  /direct|chat|phone|spoke|talk(ed|ing)?|conversation|call(ed)?|text(ed)?|in\s*person/i;

export interface FetchCandidatesOptions {
  backendUrl?: string;
  token?: string;
  weekend: TargetWeekend;
}

/**
 * Fetch eligible candidate venues from web-jam-back /outreach/candidates
 */
export async function fetchCandidates(
  options: FetchCandidatesOptions,
  fetchFn: typeof fetch = fetch,
): Promise<CandidateVenue[]> {
  const { baseUrl, token } = await resolveBackendConfig(options);
  const targetDatesParam = encodeURIComponent(`${options.weekend.start} to ${options.weekend.end}`);
  const startParam = encodeURIComponent(options.weekend.start);
  const endParam = encodeURIComponent(options.weekend.end);
  const url =
    `${baseUrl}/outreach/candidates?targetDates=${targetDatesParam}&targetWeekend[start]=${startParam}&targetWeekend[end]=${endParam}`;

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  let candidates: CandidateVenue[] = [];
  try {
    const res = await fetchFn(url, { headers });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        candidates = (data as CandidateVenue[]).map((c) => ({
          ...c,
          isExcluded: c.isExcluded ?? false,
          targetWeekend: options.weekend,
          reason: {
            ...c.reason,
            targetWeekend: options.weekend,
          },
        }));
      } else if (data && Array.isArray(data.candidates)) {
        candidates = (data.candidates as CandidateVenue[]).map((c) => ({
          ...c,
          isExcluded: c.isExcluded ?? false,
          targetWeekend: options.weekend,
          reason: {
            ...c.reason,
            targetWeekend: options.weekend,
          },
        }));
      }
      if (data && Array.isArray(data.held)) {
        candidates.push(
          ...(data.held as CandidateVenue[]).map((c) => ({
            ...c,
            isExcluded: true,
            targetWeekend: options.weekend,
            reason: {
              ...c.reason,
              targetWeekend: options.weekend,
            },
          })),
        );
      }
      if (data && Array.isArray(data.excluded)) {
        candidates.push(
          ...(data.excluded as CandidateVenue[]).map((c) => ({
            ...c,
            isExcluded: true,
            targetWeekend: options.weekend,
            reason: {
              ...c.reason,
              targetWeekend: options.weekend,
            },
          })),
        );
      }
    } else {
      console.warn(`[book-gig] Candidates query returned HTTP ${res.status}: ${res.statusText}`);
    }
  } catch (err) {
    console.warn(`[book-gig] Error fetching candidates from ${url}: ${(err as Error).message}`);
  }

  // Enrich candidate pool with venues carrying active holds, spacing constraints, direct-chat, or cooldowns
  // so the terminal candidate table and HTML review artifact display granular reason badges.
  const allVenuesMap = new Map<string, CandidateVenue>();
  try {
    const venueUrl = `${baseUrl}/venue?status=active`;
    const venueRes = await fetchFn(venueUrl, { headers });
    if (venueRes.ok) {
      const venues = await venueRes.json();
      if (Array.isArray(venues)) {
        for (const v of venues) {
          if (v && v._id) allVenuesMap.set(String(v._id), v as CandidateVenue);
        }

        // Enrich existing candidates with venue details (bookingStatus, nextGig, lastGig, distanceKm)
        for (const c of candidates) {
          const v = allVenuesMap.get(String(c._id));
          if (v) {
            if (v.bookingStatus && v.bookingStatus !== "booking") {
              c.bookingStatus = v.bookingStatus;
            }
            if (v.nextGig && !c.nextGig) {
              c.nextGig = v.nextGig;
            }
            if (v.lastGig && !c.lastGig) {
              c.lastGig = v.lastGig;
            }
            if (typeof v.distanceKm === "number" && c.distanceKm === undefined) {
              c.distanceKm = v.distanceKm;
            }
          }
        }

        const candidateIds = new Set(candidates.map((c) => String(c._id)));
        const nowMs = Date.now();
        const weekendStartMs = new Date(options.weekend.start).getTime();

        for (const v of venues) {
          if (!v || !v._id || candidateIds.has(String(v._id))) continue;
          if (v.status === "archived") continue;

          // 1. Contact Hold: active resumeBooking in the future
          if (v.resumeBooking) {
            const rbDate = new Date(v.resumeBooking);
            if (!Number.isNaN(rbDate.getTime()) && rbDate.getTime() > nowMs) {
              const holdBadge = formatResumeBookingBadge(rbDate);
              candidates.push({
                ...v,
                isExcluded: true,
                statusBadge: holdBadge,
                exclusionReason: "seasonal-hold",
                targetWeekend: options.weekend,
                reason: {
                  resumeBooking: v.resumeBooking,
                  statusBadge: holdBadge,
                  exclusionReason: "seasonal-hold",
                  targetWeekend: options.weekend,
                },
              });
              candidateIds.add(String(v._id));
              continue;
            }
          }

          // 1b. Calendar Limit: bookedThrough on or after weekend start
          if (v.bookedThrough) {
            const btDate = new Date(v.bookedThrough);
            if (!Number.isNaN(btDate.getTime()) && btDate.getTime() >= weekendStartMs) {
              const bookedBadge = formatBookedThroughBadge(btDate);
              candidates.push({
                ...v,
                isExcluded: true,
                statusBadge: bookedBadge,
                exclusionReason: "seasonal-hold",
                targetWeekend: options.weekend,
                reason: {
                  bookedThrough: v.bookedThrough,
                  statusBadge: bookedBadge,
                  exclusionReason: "seasonal-hold",
                  targetWeekend: options.weekend,
                },
              });
              candidateIds.add(String(v._id));
              continue;
            }
          }

          // 2. Direct Chat Active: outreachEligible === false AND positive evidence of active direct chat in notes
          const hasDirectChatInNotes = typeof v.notes === "string" &&
            DIRECT_CHAT_REGEX.test(v.notes);
          if (v.outreachEligible === false && hasDirectChatInNotes) {
            candidates.push({
              ...v,
              isExcluded: true,
              statusBadge: "Direct Chat Active",
              exclusionReason: "direct-chat",
              reason: {
                activeDirectChat: true,
                statusBadge: "Direct Chat Active",
                exclusionReason: "direct-chat",
              },
            });
            candidateIds.add(String(v._id));
            continue;
          }

          // 3. Gig Spacing: conflicting gig within gigInterval (default 2 months)
          const gigIntervalMonths = (typeof v.gigInterval === "number" && v.gigInterval > 0)
            ? v.gigInterval
            : 2;
          const lower = new Date(weekendStartMs);
          lower.setMonth(lower.getMonth() - gigIntervalMonths);
          const upper = new Date(weekendStartMs);
          upper.setMonth(upper.getMonth() + gigIntervalMonths);

          const conflictingGig = [v.lastGig, v.nextGig].find((g) => {
            if (!g || !g.datetime) return false;
            const gTime = new Date(g.datetime).getTime();
            return !Number.isNaN(gTime) && gTime > lower.getTime() && gTime < upper.getTime();
          });
          if (conflictingGig) {
            const gFormatted = formatMonthDay(conflictingGig.datetime);
            candidates.push({
              ...v,
              isExcluded: true,
              statusBadge: `Gig Spacing: ${gFormatted} Show`,
              exclusionReason: "gig-spacing",
              conflictingGigDate: conflictingGig.datetime,
              reason: {
                conflictingGigDate: conflictingGig.datetime,
                lastGigDate: conflictingGig.datetime,
                gigIntervalMonths,
                statusBadge: `Gig Spacing: ${gFormatted} Show`,
                exclusionReason: "gig-spacing",
              },
            });
            candidateIds.add(String(v._id));
            continue;
          }
        }
      }
    }
  } catch {
    // Best-effort venue enrichment
  }

  // 4. Cooldown Active: venues pitched within 7-day cooldown window for this weekend
  try {
    const [sentRes, repliedRes] = await Promise.all([
      fetchFn(`${baseUrl}/outreach?status=sent`, { headers }),
      fetchFn(`${baseUrl}/outreach?status=replied`, { headers }),
    ]);
    const campaigns: OutreachCampaignRecord[] = [];
    if (sentRes.ok) {
      const sentData = await sentRes.json();
      if (Array.isArray(sentData)) campaigns.push(...sentData);
    }
    if (repliedRes.ok) {
      const repliedData = await repliedRes.json();
      if (Array.isArray(repliedData)) campaigns.push(...repliedData);
    }

    if (campaigns.length > 0) {
      const nowMs = Date.now();
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      const wStartMs = new Date(options.weekend.start).getTime();
      const wEndMs = new Date(options.weekend.end).getTime();

      for (const camp of campaigns) {
        if (!camp || !camp.venueId) continue;
        const sentDate = camp.sentAt ? new Date(camp.sentAt) : null;
        const repliedDate = camp.repliedAt ? new Date(camp.repliedAt) : null;
        const isReplied = camp.status === "replied";
        const actionDate = (isReplied && repliedDate && !Number.isNaN(repliedDate.getTime()))
          ? repliedDate
          : (sentDate && !Number.isNaN(sentDate.getTime()) ? sentDate : null);

        if (!actionDate) continue;
        const diffMs = nowMs - actionDate.getTime();
        if (diffMs < 0 || diffMs > sevenDaysMs) continue;

        const twStart = camp.targetWeekend?.start
          ? new Date(camp.targetWeekend.start).getTime()
          : null;
        const twEnd = camp.targetWeekend?.end ? new Date(camp.targetWeekend.end).getTime() : null;
        const matchesWeekend =
          (twStart !== null && twEnd !== null && twStart <= wEndMs && twEnd >= wStartMs) ||
          Boolean(
            camp.targetDates &&
              (camp.targetDates.includes(options.weekend.start) ||
                camp.targetDates.includes(options.weekend.label)),
          );

        if (matchesWeekend) {
          const formatted = formatMonthDay(actionDate);
          const badgeAction = isReplied ? "Replied" : "Sent";
          const badgeText = `Cooldown Active: ${badgeAction} ${formatted}`;
          const isoDate = actionDate.toISOString();

          const existing = candidates.find((c) => String(c._id) === String(camp.venueId));
          if (existing) {
            existing.isExcluded = true;
            existing.statusBadge = badgeText;
            existing.exclusionReason = "cooldown";
            if (isReplied) {
              existing.cooldownRepliedDate = isoDate;
            } else {
              existing.cooldownSentDate = isoDate;
            }
            existing.reason = {
              ...existing.reason,
              ...(isReplied ? { cooldownRepliedDate: isoDate } : { cooldownSentDate: isoDate }),
              statusBadge: badgeText,
              exclusionReason: "cooldown",
            };
          } else {
            const v = allVenuesMap.get(String(camp.venueId));
            if (v) {
              candidates.push({
                ...v,
                isExcluded: true,
                statusBadge: badgeText,
                exclusionReason: "cooldown",
                ...(isReplied ? { cooldownRepliedDate: isoDate } : { cooldownSentDate: isoDate }),
                reason: {
                  ...(isReplied ? { cooldownRepliedDate: isoDate } : { cooldownSentDate: isoDate }),
                  statusBadge: badgeText,
                  exclusionReason: "cooldown",
                },
              });
            }
          }
        }
      }
    }
  } catch {
    // Best-effort cooldown enrichment
  }

  return candidates;
}

// Word boundary matching via string indexing and static regex character testing.
// Avoids dynamic new RegExp (detect-non-literal-regexp / ReDoS rule — AGENTS.md).
function isAlphaNum(char: string | undefined): boolean {
  return Boolean(char && /[a-z0-9]/i.test(char));
}

function matchesWordBoundary(text: string, target: string): boolean {
  if (!text || !target) return false;
  let idx = text.indexOf(target);
  while (idx !== -1) {
    const beforeOk = idx === 0 || !isAlphaNum(text[idx - 1]);
    const afterOk = (idx + target.length === text.length) || !isAlphaNum(text[idx + target.length]);
    if (beforeOk && afterOk) {
      return true;
    }
    idx = text.indexOf(target, idx + 1);
  }
  return false;
}

/**
 * Format a Date or ISO string as "MMM YYYY", e.g. "Jan 2027"
 */
export function formatMonthYear(d: string | Date): string {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  if (typeof d === "string") {
    const trimmed = d.trim();
    if (/^[A-Za-z]{3}\s+\d{4}$/.test(trimmed)) return trimmed;
    const match = trimmed.match(/^(\d{4})-(\d{1,2})/);
    if (match) {
      const year = match[1];
      const monthIdx = parseInt(match[2], 10) - 1;
      if (months[monthIdx]) return `${months[monthIdx]} ${year}`;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return `${months[parsed.getUTCMonth()]} ${parsed.getUTCFullYear()}`;
    }
    return trimmed;
  }
  return `${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Format a Date or ISO string as "MMM D", e.g. "Nov 20", "Oct 10"
 */
export function formatMonthDay(d: string | Date): string {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  if (typeof d === "string") {
    const trimmed = d.trim().replace(/^Sent\s+/i, "");
    if (/^[A-Za-z]{3}\s+\d{1,2}$/.test(trimmed)) return trimmed;
    const match = trimmed.match(/^\d{4}-(\d{1,2})-(\d{1,2})/);
    if (match) {
      const monthIdx = parseInt(match[1], 10) - 1;
      const day = parseInt(match[2], 10);
      if (months[monthIdx]) return `${months[monthIdx]} ${day}`;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return `${months[parsed.getUTCMonth()]} ${parsed.getUTCDate()}`;
    }
    return trimmed;
  }
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/**
 * Format a Date or ISO string as "MMM D, YYYY", e.g. "Dec 12, 2026"
 */
export function formatMonthDayYear(d: string | Date): string {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  if (typeof d === "string") {
    const trimmed = d.trim().replace(/^Sent\s+/i, "");
    if (/^[A-Za-z]{3}\s+\d{1,2},\s+\d{4}$/.test(trimmed)) return trimmed;
    const match = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (match) {
      const year = match[1];
      const monthIdx = parseInt(match[2], 10) - 1;
      const day = parseInt(match[3], 10);
      if (months[monthIdx]) return `${months[monthIdx]} ${day}, ${year}`;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return `${months[parsed.getUTCMonth()]} ${parsed.getUTCDate()}, ${parsed.getUTCFullYear()}`;
    }
    return trimmed;
  }
  if (d instanceof Date && !Number.isNaN(d.getTime())) {
    return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
  }
  return String(d);
}

/**
 * Format a Date or ISO string as "D MMM YYYY", e.g. "1 Jan 2027", "31 Dec 2026".
 */
export function formatDayMonthYear(d: string | Date): string {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  if (typeof d === "string") {
    const trimmed = d.trim();
    if (/^\d{1,2}\s+[A-Za-z]{3}\s+\d{4}$/.test(trimmed)) return trimmed;
    const match = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (match) {
      const year = match[1];
      const monthIdx = parseInt(match[2], 10) - 1;
      const day = parseInt(match[3], 10);
      if (months[monthIdx]) return `${day} ${months[monthIdx]} ${year}`;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return `${parsed.getUTCDate()} ${months[parsed.getUTCMonth()]} ${parsed.getUTCFullYear()}`;
    }
    return trimmed;
  }
  if (d instanceof Date && !Number.isNaN(d.getTime())) {
    return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }
  return String(d);
}

/** Format a resumeBooking exclusion badge naming the field and stored date. */
export function formatResumeBookingBadge(d: string | Date): string {
  return `Don't contact until ${formatDayMonthYear(d)} (resumeBooking)`;
}

/** Format a bookedThrough exclusion badge naming the field and stored date. */
export function formatBookedThroughBadge(d: string | Date): string {
  return `Calendar full through ${formatDayMonthYear(d)} (bookedThrough)`;
}

export function badgeCssToExclusionReason(cssClass: string): ExclusionReason | undefined {
  switch (cssClass) {
    case "badge-seasonal-hold":
      return "seasonal-hold";
    case "badge-gig-spacing":
      return "gig-spacing";
    case "badge-direct-chat":
      return "direct-chat";
    case "badge-cooldown":
      return "cooldown";
    case "badge-no-booking-email":
      return "no-booking-email";
    case "badge-out-of-state":
      return "out-of-state";
    case "badge-outside-target-area":
      return "outside-target-area";
    default:
      return undefined;
  }
}

/**
 * Normalizes an eligible candidate spacing badge from legacy 'clear — ...' to 'Sending — ...'.
 */
export function normalizeEligibleBadge(badge: string): string {
  if (/^clear\s*[—–-]\s*/i.test(badge)) {
    return badge.replace(/^clear\s*[—–-]\s*/i, "Sending — ");
  }
  if (/^clear$/i.test(badge.trim())) {
    return "Sending";
  }
  return badge;
}

/**
 * The Gate 1 label for a venue already pitched for the target weekend, or null when it holds no
 * readable last-pitch date. It states what the records hold and nothing more.
 */
export function formatPitchedLabel(v: CandidateVenue): string | null {
  if (!v.lastPitchDate) return null;
  const date = new Date(v.lastPitchDate);
  if (Number.isNaN(date.getTime())) return null;
  const formatted = date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  });
  return `Pitched ${formatted}, no reply recorded`;
}

/**
 * Identify eligibility status badge and exclusion reasoning for a candidate venue
 */
export function identifyCandidateBadge(
  v: CandidateVenue,
  referenceDate: Date = new Date(),
  targetWeekend?: TargetWeekend | { start: string; end: string } | Date,
): CandidateBadgeInfo {
  if (v.statusBadge) {
    const sb = v.statusBadge;
    if (
      sb.includes("Seasonal Hold") || sb.includes("Hold:") ||
      sb.includes("Booked Through:") || sb.includes("Contact Hold:") ||
      sb.includes("Don't contact until") || sb.includes("Calendar full through")
    ) {
      return { badge: sb, cssClass: "badge-seasonal-hold", isExcluded: true };
    }
    if (sb.includes("Gig Spacing") || sb.includes("Spacing:")) {
      return { badge: sb, cssClass: "badge-gig-spacing", isExcluded: true };
    }
    if (sb.includes("Direct Chat")) {
      return { badge: sb, cssClass: "badge-direct-chat", isExcluded: true };
    }
    if (sb.includes("Cooldown Active") || sb.includes("Cooldown:")) {
      return { badge: sb, cssClass: "badge-cooldown", isExcluded: true };
    }
    if (sb.includes("No Booking Email")) {
      return { badge: sb, cssClass: "badge-no-booking-email", isExcluded: true };
    }
    if (sb.includes("Out of State")) {
      return { badge: sb, cssClass: "badge-out-of-state", isExcluded: true };
    }
    if (sb.includes("Outside Target Area")) {
      return { badge: sb, cssClass: "badge-outside-target-area", isExcluded: true };
    }
    if (sb.startsWith("Returning")) {
      return { badge: sb, cssClass: "badge-returning", isExcluded: false };
    }
    return { badge: normalizeEligibleBadge(sb), cssClass: "badge-eligible", isExcluded: false };
  }

  if (v.exclusionReason === "no-booking-email") {
    return { badge: "No Booking Email", cssClass: "badge-no-booking-email", isExcluded: true };
  }
  if (v.exclusionReason === "out-of-state") {
    return { badge: "Out of State", cssClass: "badge-out-of-state", isExcluded: true };
  }
  if (v.exclusionReason === "outside-target-area") {
    return {
      badge: "Outside Target Area",
      cssClass: "badge-outside-target-area",
      isExcluded: true,
    };
  }

  const nowMs = referenceDate.getTime();
  const weekendOpt = targetWeekend ?? v.targetWeekend ?? v.reason?.targetWeekend;
  let targetWeekendStartMs: number | undefined;
  if (weekendOpt) {
    if (weekendOpt instanceof Date) {
      targetWeekendStartMs = weekendOpt.getTime();
    } else if (typeof weekendOpt.start === "string") {
      const parsedStart = new Date(weekendOpt.start).getTime();
      if (!Number.isNaN(parsedStart)) {
        targetWeekendStartMs = parsedStart;
      }
    }
  }

  // 1. Contact Hold: venues with active resumeBooking in the future
  const resumeBookingVal = v.resumeBooking ?? v.reason?.resumeBooking;
  if (resumeBookingVal) {
    const rDate = typeof resumeBookingVal === "string"
      ? new Date(resumeBookingVal)
      : resumeBookingVal;
    if (!Number.isNaN(rDate.getTime()) && rDate.getTime() > nowMs) {
      return {
        badge: formatResumeBookingBadge(rDate),
        cssClass: "badge-seasonal-hold",
        isExcluded: true,
      };
    }
  }

  // 1b. Calendar Limit: venues with bookedThrough on or after target weekend
  const bookedThroughVal = v.bookedThrough ?? v.reason?.bookedThrough;
  if (bookedThroughVal) {
    const btDate = typeof bookedThroughVal === "string"
      ? new Date(bookedThroughVal)
      : bookedThroughVal;
    const comparisonMs = targetWeekendStartMs ?? nowMs;
    if (!Number.isNaN(btDate.getTime()) && btDate.getTime() >= comparisonMs) {
      return {
        badge: formatBookedThroughBadge(btDate),
        cssClass: "badge-seasonal-hold",
        isExcluded: true,
      };
    }
  }

  if (v.exclusionReason === "seasonal-hold") {
    return { badge: "Seasonal Hold", cssClass: "badge-seasonal-hold", isExcluded: true };
  }

  // 2. Gig Spacing: venues excluded by the ±2 month gig window
  const conflictingGigDate = v.conflictingGigDate ?? v.reason?.conflictingGigDate;
  if (conflictingGigDate) {
    const formatted = formatMonthDay(conflictingGigDate);
    return {
      badge: `Gig Spacing: ${formatted} Show`,
      cssClass: "badge-gig-spacing",
      isExcluded: true,
    };
  }
  if (v.exclusionReason === "gig-spacing" || v.reason?.exclusionReason?.includes("Gig Spacing")) {
    const formatted = v.reason?.lastGigDate ? formatMonthDay(v.reason.lastGigDate) : "";
    return {
      badge: formatted ? `Gig Spacing: ${formatted} Show` : "Gig Spacing Show",
      cssClass: "badge-gig-spacing",
      isExcluded: true,
    };
  }
  if (
    v.reason?.spacingNote &&
    (v.reason.spacingNote.includes("Show") ||
      v.reason.spacingNote.toLowerCase().includes("gig spacing") ||
      v.reason.spacingNote.toLowerCase().includes("conflict"))
  ) {
    const match = v.reason.spacingNote.match(/\b([A-Za-z]{3}\s+\d{1,2}|\d{4}-\d{2}-\d{2})\b/);
    const formatted = match ? formatMonthDay(match[1]) : "";
    return {
      badge: formatted ? `Gig Spacing: ${formatted} Show` : v.reason.spacingNote,
      cssClass: "badge-gig-spacing",
      isExcluded: true,
    };
  }
  if (
    v.reason?.nearestGigMonthsAway !== null &&
    v.reason?.nearestGigMonthsAway !== undefined &&
    v.reason.nearestGigMonthsAway < (v.gigInterval || 2) &&
    v.reason?.lastGigDate
  ) {
    const formatted = formatMonthDay(v.reason.lastGigDate);
    return {
      badge: `Gig Spacing: ${formatted} Show`,
      cssClass: "badge-gig-spacing",
      isExcluded: true,
    };
  }

  // 3. Direct Chat Active: outreachEligible: false with active direct conversation notes
  const hasDirectChatNotes = Boolean(
    (typeof v.notes === "string" && DIRECT_CHAT_REGEX.test(v.notes)) ||
      (typeof v.bookingNotes === "string" && DIRECT_CHAT_REGEX.test(v.bookingNotes)),
  );
  if (
    v.activeDirectChat ||
    v.reason?.activeDirectChat ||
    v.exclusionReason === "direct-chat" ||
    (v.outreachEligible === false && hasDirectChatNotes)
  ) {
    return {
      badge: "Direct Chat Active",
      cssClass: "badge-direct-chat",
      isExcluded: true,
    };
  }

  // 4. Cooldown Active: venues pitched within the 7-day cooldown window
  const cooldownRepliedVal = v.cooldownRepliedDate ?? v.reason?.cooldownRepliedDate;
  if (cooldownRepliedVal) {
    const formatted = formatMonthDay(cooldownRepliedVal);
    return {
      badge: `Cooldown Active: Replied ${formatted}`,
      cssClass: "badge-cooldown",
      isExcluded: true,
    };
  }
  const cooldownSentVal = v.cooldownSentDate ??
    v.reason?.cooldownSentDate ??
    v.lastSentDate ??
    v.reason?.lastSentDate;
  if (cooldownSentVal) {
    const formatted = formatMonthDay(cooldownSentVal);
    return {
      badge: `Cooldown Active: Sent ${formatted}`,
      cssClass: "badge-cooldown",
      isExcluded: true,
    };
  }
  const sentAtVal = v.sentAt ?? v.reason?.sentAt;
  if (sentAtVal) {
    const sentDate = typeof sentAtVal === "string" ? new Date(sentAtVal) : sentAtVal;
    if (!Number.isNaN(sentDate.getTime())) {
      const diffMs = nowMs - sentDate.getTime();
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      if (diffMs >= 0 && diffMs <= sevenDaysMs) {
        const formatted = formatMonthDay(sentDate);
        return {
          badge: `Cooldown Active: Sent ${formatted}`,
          cssClass: "badge-cooldown",
          isExcluded: true,
        };
      }
    }
  }
  if (v.exclusionReason === "cooldown") {
    return {
      badge: "Cooldown Active",
      cssClass: "badge-cooldown",
      isExcluded: true,
    };
  }

  // 5. Eligible: Returning or New
  if (v.reason?.lastGigDate && v.reason.lastGigDate !== "never") {
    let gigYear: number | undefined;
    if ((v.reason.lastGigDate as unknown) instanceof Date) {
      gigYear = ((v.reason.lastGigDate as unknown) as Date).getUTCFullYear();
    } else if (typeof v.reason.lastGigDate === "string") {
      const match = v.reason.lastGigDate.match(/^(\d{4})/);
      if (match) {
        gigYear = parseInt(match[1], 10);
      } else {
        const parsed = new Date(v.reason.lastGigDate);
        if (!Number.isNaN(parsed.getTime())) {
          gigYear = parsed.getUTCFullYear();
        }
      }
    }
    const refYear = referenceDate.getUTCFullYear();
    const formatted = gigYear && gigYear !== refYear
      ? formatMonthDayYear(v.reason.lastGigDate)
      : formatMonthDay(v.reason.lastGigDate);
    return {
      badge: `Returning · Last: ${formatted}`,
      cssClass: "badge-returning",
      isExcluded: false,
    };
  }

  return {
    badge: normalizeEligibleBadge(v.reason?.spacingNote || "New"),
    cssClass: "badge-eligible",
    isExcluded: false,
  };
}

/**
 * Filter and rank candidate venues based on target location (City, State, Zip, or Metro)
 */
export function filterAndRankCandidates(
  candidates: CandidateVenue[],
  location?: TargetLocation,
  options?: {
    referenceDate?: Date;
    targetWeekend?: TargetWeekend | { start: string; end: string } | Date;
  },
): CandidateVenue[] {
  if (!candidates || candidates.length === 0) return [];
  const targetLoc = location || getDefaultLocation();
  const refDate = options?.referenceDate ?? new Date();
  const targetWeekend = options?.targetWeekend;

  const targetCities = (targetLoc.cities && targetLoc.cities.length > 0)
    ? targetLoc.cities.map((c) => c.toLowerCase())
    : (targetLoc.city ? [targetLoc.city.toLowerCase()] : []);
  const surroundingCities = (targetLoc.surroundingCities || []).map((c) => c.toLowerCase());
  const locZip = targetLoc.zip;
  const locMetro = targetLoc.metroSlug?.toLowerCase();
  const locState = targetLoc.state?.toUpperCase();
  const hasMultiCityOrSurrounding = (targetLoc.cities && targetLoc.cities.length > 1) ||
    Boolean(targetLoc.includeSurrounding);

  const exactMatches: CandidateVenue[] = [];
  const surroundingMatches: CandidateVenue[] = [];
  const excludedMatches: CandidateVenue[] = [];

  for (const v of candidates) {
    // Populate granular status badge and reasoning on shallow-cloned venue (immutability)
    const badgeInfo = identifyCandidateBadge(v, refDate, targetWeekend);
    let isExcludedVenue = Boolean(v.isExcluded || badgeInfo.isExcluded);
    let reasonFromBadge = badgeCssToExclusionReason(badgeInfo.cssClass);
    let resolvedStatusBadge = normalizeEligibleBadge(v.statusBadge || badgeInfo.badge);

    // Check no-booking-email: in-area or non-excluded venues missing email
    if (!isExcludedVenue && (!v.email || !v.email.trim())) {
      isExcludedVenue = true;
      reasonFromBadge = "no-booking-email";
      resolvedStatusBadge = "No Booking Email";
    }

    const resolvedExclusionReason = v.exclusionReason ||
      (isExcludedVenue ? reasonFromBadge : undefined);

    const vCopy: CandidateVenue = {
      ...v,
      statusBadge: resolvedStatusBadge,
      isExcluded: isExcludedVenue,
      targetWeekend: v.targetWeekend ?? targetWeekend,
      ...(resolvedExclusionReason ? { exclusionReason: resolvedExclusionReason } : {}),
      reason: {
        ...v.reason,
        statusBadge: resolvedStatusBadge,
        targetWeekend: v.reason?.targetWeekend ?? targetWeekend,
        ...(isExcludedVenue
          ? {
            exclusionReason: v.reason?.exclusionReason ||
              (resolvedExclusionReason === "no-booking-email"
                ? "No Booking Email"
                : badgeInfo.badge),
          }
          : {}),
      },
    };

    if (targetLoc.allLocations) {
      exactMatches.push(vCopy);
      continue;
    }

    const vCity = (vCopy.city || "").toLowerCase().trim();
    const vAddr = (vCopy.address || "").toLowerCase();
    let vState = (vCopy.usState || "").toUpperCase().trim();
    if (!vState && vCopy.address) {
      const stateMatch = vCopy.address.match(/\b([A-Z]{2})\b(?:\s+\d{5})?$/i);
      if (stateMatch && US_STATES.has(stateMatch[1].toUpperCase())) {
        vState = stateMatch[1].toUpperCase();
      }
    }

    // If target location has a specific state and venue is in a different state, retain with named reason
    if (locState && vState && vState !== locState) {
      const outOfStateVenue: CandidateVenue = {
        ...vCopy,
        isExcluded: true,
        exclusionReason: "out-of-state",
        statusBadge: "Out of State",
        reason: {
          ...vCopy.reason,
          exclusionReason: "out-of-state",
          statusBadge: "Out of State",
        },
      };
      excludedMatches.push(outOfStateVenue);
      continue;
    }

    let isExact = false;

    // 1. Check exact zipcode match
    if (locZip && (vAddr.includes(locZip) || vAddr.endsWith(locZip))) {
      isExact = true;
    }

    // 2. Check exact city match across target cities
    if (!isExact && targetCities.length > 0) {
      for (const tc of targetCities) {
        if (vCity === tc || matchesWordBoundary(vCity, tc) || matchesWordBoundary(vAddr, tc)) {
          isExact = true;
          break;
        }
      }
    }

    // 3. Check metro slug proximity if single city/metro
    if (
      !isExact && !hasMultiCityOrSurrounding && locMetro &&
      (vCity.includes(locMetro) || locMetro.includes(vCity))
    ) {
      isExact = true;
    }

    if (isExact) {
      exactMatches.push(vCopy);
      continue;
    }

    // 4. Check surrounding areas match
    let isSurrounding = false;
    if (surroundingCities.length > 0) {
      for (const sc of surroundingCities) {
        if (vCity === sc || matchesWordBoundary(vCity, sc) || matchesWordBoundary(vAddr, sc)) {
          isSurrounding = true;
          break;
        }
      }
    }

    if (isSurrounding) {
      surroundingMatches.push(vCopy);
      continue;
    }

    // 5. Fall-through: venue does not match target or surrounding areas
    const hasPreExistingExclusion = Boolean(
      (vCopy.isExcluded || vCopy.exclusionReason) &&
        vCopy.exclusionReason !== "outside-target-area" &&
        vCopy.exclusionReason !== "out-of-state" &&
        vCopy.statusBadge !== "Outside Target Area" &&
        vCopy.statusBadge !== "[Outside Target Area]" &&
        vCopy.statusBadge !== "Out of State" &&
        vCopy.statusBadge !== "[Out of State]",
    );

    const outsideAreaVenue: CandidateVenue = {
      ...vCopy,
      isExcluded: true,
      exclusionReason: hasPreExistingExclusion ? vCopy.exclusionReason : "outside-target-area",
      statusBadge: hasPreExistingExclusion ? vCopy.statusBadge : "Outside Target Area",
      reason: {
        ...vCopy.reason,
        exclusionReason: hasPreExistingExclusion
          ? (vCopy.reason?.exclusionReason || vCopy.exclusionReason)
          : "outside-target-area",
        statusBadge: hasPreExistingExclusion
          ? (vCopy.reason?.statusBadge || vCopy.statusBadge)
          : "Outside Target Area",
      },
    };
    excludedMatches.push(outsideAreaVenue);
  }

  // Exact matches first, then neighboring surrounding matches, then excluded matches
  return [
    ...exactMatches.sort((a, b) => a.name.localeCompare(b.name)),
    ...surroundingMatches.sort((a, b) => a.name.localeCompare(b.name)),
    ...excludedMatches.sort((a, b) => a.name.localeCompare(b.name)),
  ];
}

/**
 * Evaluates whether a candidate venue is eligible to be pitched.
 * Matches dispatch eligibility: must have an _id, a non-empty email, and not be excluded.
 */
export function isPitchableCandidate<
  T extends { _id?: string | null; email?: string | null; isExcluded?: boolean | null },
>(
  c: T,
): c is T & { _id: string; email: string } {
  return Boolean(c._id && c.email && !c.isExcluded);
}

/**
 * Render candidate table for terminal display with colored status badges
 */
export function renderCandidateTable(
  candidates: CandidateVenue[],
  options?: { color?: boolean; referenceDate?: Date },
): string {
  if (!candidates || candidates.length === 0) {
    return "  (No eligible venues found matching criteria)";
  }

  const useColor = options?.color ?? true;
  const refDate = options?.referenceDate ?? new Date();

  const lines: string[] = [];
  lines.push(
    `┌─────┬──────────────────────────┬──────────────────┬──────────────────┬────────────────┬──────────────────────────┬────────────────────────────────────────────────────┐`,
  );
  lines.push(
    `│ #   │ Venue Name               │ Location         │ Contact          │ Phone          │ Email                    │ Spacing Status                                     │`,
  );
  lines.push(
    `├─────┼──────────────────────────┼──────────────────┼──────────────────┼────────────────┼──────────────────────────┼────────────────────────────────────────────────────┤`,
  );

  candidates.forEach((c, idx) => {
    const num = String(idx + 1).padEnd(3);
    const name = c.name.slice(0, 24).padEnd(24);
    const loc = `${c.city || ""}, ${c.usState || ""}`.slice(0, 16).padEnd(16);
    const contact = (c.contactName || "—").slice(0, 16).padEnd(16);
    const phone = (c.phone || "—").slice(0, 14).padEnd(14);
    const email = (c.email || "—").slice(0, 24).padEnd(24);

    const badgeInfo = identifyCandidateBadge(c, refDate);
    let rawBadge = normalizeEligibleBadge(c.statusBadge || badgeInfo.badge);
    if (
      (c.isExcluded || !isPitchableCandidate(c)) &&
      (rawBadge === "New" || rawBadge.startsWith("Clear") || rawBadge.startsWith("Sending") ||
        rawBadge.startsWith("Returning") ||
        rawBadge === "no gigs yet")
    ) {
      rawBadge = (badgeInfo.isExcluded && badgeInfo.badge)
        ? badgeInfo.badge
        : (c.exclusionReason || "Excluded");
    }
    let badgeCol: string;
    const colWidth = 50;
    if (useColor) {
      let colorCode = "\x1b[32m"; // default green
      if (badgeInfo.cssClass === "badge-seasonal-hold") colorCode = "\x1b[36m"; // cyan
      else if (badgeInfo.cssClass === "badge-gig-spacing") colorCode = "\x1b[31m"; // red
      else if (badgeInfo.cssClass === "badge-direct-chat") colorCode = "\x1b[35m"; // magenta
      else if (badgeInfo.cssClass === "badge-cooldown") colorCode = "\x1b[34m"; // blue
      else if (badgeInfo.cssClass === "badge-returning") colorCode = "\x1b[33m"; // yellow
      else if (badgeInfo.cssClass === "badge-no-booking-email") colorCode = "\x1b[31m"; // red
      else if (badgeInfo.cssClass === "badge-out-of-state") colorCode = "\x1b[90m"; // gray
      else if (badgeInfo.cssClass === "badge-outside-target-area") colorCode = "\x1b[90m"; // gray
      else if (c.isExcluded || !isPitchableCandidate(c)) colorCode = "\x1b[90m"; // gray

      const visible = rawBadge.slice(0, colWidth);
      const padding = " ".repeat(Math.max(0, colWidth - visible.length));
      badgeCol = `${colorCode}${visible}\x1b[0m${padding}`;
    } else {
      badgeCol = rawBadge.slice(0, colWidth).padEnd(colWidth);
    }

    lines.push(`│ ${num} │ ${name} │ ${loc} │ ${contact} │ ${phone} │ ${email} │ ${badgeCol} │`);

    // The status stays above: the relationship decides which follow-up the venue is sent.
    const pitchedLabel = isPitchableCandidate(c) ? formatPitchedLabel(c) : null;
    if (pitchedLabel) {
      const blank = [3, 24, 16, 16, 14, 24].map((width) => " ".repeat(width)).join(" │ ");
      lines.push(`│ ${blank} │ ${pitchedLabel.slice(0, colWidth).padEnd(colWidth)} │`);
    }
  });

  lines.push(
    `└─────┴──────────────────────────┴──────────────────┴──────────────────┴────────────────┴──────────────────────────┴────────────────────────────────────────────────────┘`,
  );

  return lines.join("\n");
}

/**
 * Assess candidate density to determine if /venue-mining should be recommended
 */
export function assessDensity(
  candidates: CandidateVenue[],
  location?: TargetLocation,
  threshold = 3,
): {
  count: number;
  isSparse: boolean;
  suggestedMetro?: string;
} {
  const count = candidates.filter((c) => !c.isExcluded).length;
  const isSparse = count < threshold;

  let suggestedMetro = location?.metroSlug;
  if (!suggestedMetro && location?.city) {
    suggestedMetro = location.city.toLowerCase().replace(/\s+/g, "-");
  }

  return {
    count,
    isSparse,
    suggestedMetro,
  };
}

export interface CandidateBreakdown {
  total: number;
  pitchable: number;
  byReason: Record<ExclusionReason, number>;
}

export const CANONICAL_EXCLUSION_REASONS: ExclusionReason[] = [
  "out-of-state",
  "outside-target-area",
  "seasonal-hold",
  "no-booking-email",
  "gig-spacing",
  "direct-chat",
  "cooldown",
];

/**
 * Summarizes candidates into pitchable count and granular exclusion reason counts.
 * Guarantees pitchable + sum(byReason) === total.
 */
export function getCandidateBreakdown(candidates: CandidateVenue[]): CandidateBreakdown {
  const breakdown: CandidateBreakdown = {
    total: candidates.length,
    pitchable: 0,
    byReason: {
      "out-of-state": 0,
      "outside-target-area": 0,
      "seasonal-hold": 0,
      "no-booking-email": 0,
      "gig-spacing": 0,
      "direct-chat": 0,
      "cooldown": 0,
    },
  };

  for (const c of candidates) {
    if (isPitchableCandidate(c)) {
      breakdown.pitchable++;
    } else {
      const reason = (c.exclusionReason as ExclusionReason) || "outside-target-area";
      if (reason in breakdown.byReason) {
        breakdown.byReason[reason]++;
      } else {
        breakdown.byReason["outside-target-area"]++;
      }
    }
  }

  return breakdown;
}

/**
 * Formats discovery breakdown log string:
 * "Backend returned 42 total venues evaluated (15 pitchable, 12 out-of-state, 7 outside-target-area, ...)."
 */
export function formatCandidateBreakdown(candidates: CandidateVenue[]): string {
  const b = getCandidateBreakdown(candidates);
  const parts = [`${b.pitchable} pitchable`];

  for (const r of CANONICAL_EXCLUSION_REASONS) {
    const count = b.byReason[r];
    if (count > 0) {
      parts.push(`${count} ${r}`);
    }
  }

  return `Backend returned ${b.total} total venues evaluated (${parts.join(", ")}).`;
}

const RECORDED_REASON_CATEGORY: Record<string, string> = {
  "gig-spacing": "Gig Spacing Conflicts",
  "cooldown": "Active Cooldowns",
  "seasonal-hold": "Seasonal Holds",
  "direct-chat": "Direct Chat Active",
  "no-booking-email": "No Booking Email",
  "outside-target-area": "Outside Target Area",
  "out-of-state": "Out of State",
};

const BADGE_CATEGORY: Array<[string, string]> = [
  ["Gig Spacing", "Gig Spacing Conflicts"],
  ["Spacing:", "Gig Spacing Conflicts"],
  ["Cooldown", "Active Cooldowns"],
  ["Seasonal Hold", "Seasonal Holds"],
  ["Hold:", "Seasonal Holds"],
  ["Booked Through:", "Seasonal Holds"],
  ["Contact Hold:", "Seasonal Holds"],
  ["Don't contact until", "Seasonal Holds"],
  ["Calendar full through", "Seasonal Holds"],
  ["Direct Chat", "Direct Chat Active"],
  ["No Booking Email", "No Booking Email"],
  ["Outside Target Area", "Outside Target Area"],
  ["Out of State", "Out of State"],
];

const COOLDOWN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The audit category for an excluded venue. Its recorded exclusion reason decides, then its status
 * badge — the two the candidate table printed beside this summary shows — and only when neither
 * names a category do its date fields, so the summary never files a venue differently from the
 * table: a seasonal hold pitched months ago stays a seasonal hold, not an active cooldown. A bare
 * `sentAt` counts as a cooldown only inside the same 7-day window identifyCandidateBadge uses.
 */
function excludedCategory(c: CandidateVenue, nowMs: number): string {
  for (const recorded of [c.exclusionReason, c.reason?.exclusionReason]) {
    if (recorded && RECORDED_REASON_CATEGORY[recorded]) return RECORDED_REASON_CATEGORY[recorded];
  }
  for (const badge of [c.statusBadge, c.reason?.statusBadge, c.reason?.exclusionReason]) {
    if (!badge) continue;
    const hit = BADGE_CATEGORY.find(([text]) => badge.includes(text));
    if (hit) return hit[1];
  }
  if (c.conflictingGigDate) return "Gig Spacing Conflicts";
  const sentAt = c.sentAt ? new Date(c.sentAt).getTime() : NaN;
  const sentInWindow = !Number.isNaN(sentAt) && nowMs - sentAt >= 0 &&
    nowMs - sentAt <= COOLDOWN_WINDOW_MS;
  if (c.cooldownSentDate || c.cooldownRepliedDate || c.lastSentDate || sentInWindow) {
    return "Active Cooldowns";
  }
  if (c.resumeBooking || c.bookedThrough) return "Seasonal Holds";
  if (c.activeDirectChat || c.reason?.activeDirectChat) return "Direct Chat Active";
  if (!c.email || !c.email.trim()) return "No Booking Email";
  return "Other Excluded";
}

function classifyExcludedCandidate(
  c: CandidateVenue,
  nowMs: number,
): { category: string; line: string } {
  const badge = c.statusBadge || "";
  const category = excludedCategory(c, nowMs);

  // 1. Gig Spacing Conflicts
  if (category === "Gig Spacing Conflicts") {
    let detail = "";
    if (c.conflictingGigDate) {
      detail = `${formatMonthDayYear(c.conflictingGigDate)} Show`;
    } else if (c.reason?.lastGigDate) {
      detail = `${formatMonthDayYear(c.reason.lastGigDate)} Show`;
    } else if (badge.includes("Gig Spacing:")) {
      detail = badge.replace(/^\[?Gig Spacing:\s*/i, "").replace(/\]?$/, "").trim();
    } else if (c.reason?.spacingNote) {
      detail = c.reason.spacingNote;
    } else {
      detail = "Gig Spacing Conflict";
    }
    return {
      category: "Gig Spacing Conflicts",
      line: `${c.name} (${detail})`,
    };
  }

  // 2. Active Cooldowns
  if (category === "Active Cooldowns") {
    let detail = "";
    if (badge.includes("Cooldown Active:")) {
      detail = badge.replace(/^\[?Cooldown Active:\s*/i, "").replace(/\]?$/, "").trim();
    } else if (c.cooldownRepliedDate || c.reason?.cooldownRepliedDate) {
      const d = c.cooldownRepliedDate || c.reason?.cooldownRepliedDate;
      detail = `Replied ${formatMonthDay(d!)}`;
    } else if (c.cooldownSentDate || c.reason?.cooldownSentDate || c.lastSentDate || c.sentAt) {
      const d = c.cooldownSentDate || c.reason?.cooldownSentDate || c.lastSentDate || c.sentAt;
      detail = `Sent ${formatMonthDay(d!)}`;
    } else {
      detail = "Cooldown Active";
    }
    return {
      category: "Active Cooldowns",
      line: `${c.name} (${detail})`,
    };
  }

  // 3. Seasonal Holds
  if (category === "Seasonal Holds") {
    let detail = "";
    if (badge.includes("Don't contact until") || badge.includes("Calendar full through")) {
      detail = badge.replace(/^\[?/, "").replace(/\]?$/, "").trim();
    } else if (badge.includes("Seasonal Hold:")) {
      detail = badge.replace(/^\[?Seasonal Hold:\s*/i, "").replace(/\]?$/, "").trim();
    } else if (badge.includes("Booked Through:")) {
      detail = badge.replace(/^\[?Booked Through:\s*/i, "").replace(/\]?$/, "").trim();
    } else if (badge.includes("Contact Hold:")) {
      detail = badge.replace(/^\[?Contact Hold:\s*(?:Until\s*)?/i, "").replace(/\]?$/, "").trim();
    } else if (c.resumeBooking || c.reason?.resumeBooking) {
      const d = c.resumeBooking || c.reason?.resumeBooking;
      detail = formatResumeBookingBadge(d!);
    } else if (c.bookedThrough || c.reason?.bookedThrough) {
      const d = c.bookedThrough || c.reason?.bookedThrough;
      detail = formatBookedThroughBadge(d!);
    } else {
      detail = "Seasonal Hold";
    }
    return {
      category: "Seasonal Holds",
      line: `${c.name} (${detail})`,
    };
  }

  // 4. Direct Chat Active
  if (category === "Direct Chat Active") {
    return {
      category: "Direct Chat Active",
      line: `${c.name} (Direct Chat Active)`,
    };
  }

  // 5. No Booking Email
  if (category === "No Booking Email") {
    return {
      category: "No Booking Email",
      line: `${c.name} (No Booking Email)`,
    };
  }

  // 6. Outside Target Area
  if (category === "Outside Target Area") {
    const loc = c.city ? `${c.city}${c.usState ? `, ${c.usState}` : ""}` : "Outside Target Area";
    return {
      category: "Outside Target Area",
      line: `${c.name} (${loc})`,
    };
  }

  // 7. Out of State
  if (category === "Out of State") {
    const loc = c.city ? `${c.city}${c.usState ? `, ${c.usState}` : ""}` : "Out of State";
    return {
      category: "Out of State",
      line: `${c.name} (${loc})`,
    };
  }

  // 8. Other Excluded
  return {
    category: "Other Excluded",
    line: `${c.name} (${c.statusBadge || c.exclusionReason || "Excluded"})`,
  };
}

/**
 * Formats a deterministic categorized audit summary of excluded candidate venues.
 * Groups venues into distinct canonical categories (Gig Spacing Conflicts, Active Cooldowns,
 * Seasonal Holds, Direct Chat Active, No Booking Email, Outside Target Area, Out of State)
 * and lists venue names alongside their specific exclusion notes or dates.
 */
export function formatExcludedAuditSummary(
  excludedCandidates: CandidateVenue[],
  now: Date = new Date(),
): string {
  if (!excludedCandidates || excludedCandidates.length === 0) {
    return "Excluded Candidate Audit Summary: None";
  }

  const categoryOrder = [
    "Gig Spacing Conflicts",
    "Active Cooldowns",
    "Seasonal Holds",
    "Direct Chat Active",
    "No Booking Email",
    "Outside Target Area",
    "Out of State",
    "Other Excluded",
  ];

  const grouped = new Map<string, string[]>();
  for (const cat of categoryOrder) {
    grouped.set(cat, []);
  }

  for (const c of excludedCandidates) {
    const { category, line } = classifyExcludedCandidate(c, now.getTime());
    const list = grouped.get(category);
    if (list) {
      list.push(line);
    } else {
      grouped.set(category, [line]);
    }
  }

  const lines: string[] = [
    `Excluded Candidate Audit Summary (${excludedCandidates.length} total):`,
  ];

  for (const cat of categoryOrder) {
    const items = grouped.get(cat);
    if (!items || items.length === 0) continue;
    items.sort((a, b) => a.localeCompare(b));
    lines.push(`  • ${cat} (${items.length}):`);
    for (const item of items) {
      lines.push(`    - ${item}`);
    }
  }

  return lines.join("\n");
}
