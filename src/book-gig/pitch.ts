// src/book-gig/pitch.ts — Voice-rule-compliant pitch generator for /book-gig using backend template master

import type {
  CandidateVenue,
  EmailTemplate,
  FirstPitchStage,
  FollowUpStage,
  PitchEmail,
  PitchPreview,
  TargetWeekend,
  TemplateStage,
  TemplateVenueType,
  VenueTweak,
} from "./types.ts";
import { fetchPitchPreviews, type FetchPitchPreviewsOptions } from "./outreach_api.ts";

const FIRST_PITCH_STAGES: FirstPitchStage[] = ["cold", "returning", "upcoming"];

const FOLLOW_UP_STAGE: Record<FirstPitchStage, FollowUpStage> = {
  cold: "second-pitch",
  returning: "second-pitch-returning",
  upcoming: "second-pitch-upcoming",
};

const FOLLOW_UP_STAGES: FollowUpStage[] = Object.values(FOLLOW_UP_STAGE);

/** What the backend writes for [First Pitch Date] when it holds no first-pitch date. */
const FIRST_PITCH_DATE_FALLBACK = "earlier this season";

// A date as the backend formats it, e.g. "Saturday, October 17".
const PITCH_DATE_RE =
  /(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (?:January|February|March|April|May|June|July|August|September|October|November|December) (?:3[01]|[12]\d|[1-9])(?!\d)/g;

export const BANNED_VOICE_WORDS = [
  "exciting",
  "opportunity",
  "passionate",
  "thrilled",
  "reach out",
  "circle back",
  "truly admire",
  "deep connection",
  "great addition",
  "perfect fit",
  "your spot",
  "dear booking manager",
  "dear manager",
];

import { resolveBookingPeriod } from "./parser.ts";
export { resolveBookingPeriod };

export const DEFAULT_TEMPLATES: EmailTemplate[] = [
  {
    type: "PubFestivalBrewery",
    stage: "cold",
    subject:
      "Performance Inquiry: Josh and Maria — Acoustic Duo for [Booking Period] — [Venue Name]",
    introHtml:
      `<p>Hi [Contact Name],</p>\n<p>My name is Josh Sherman — my wife and I play as Josh and Maria, a professional husband-wife acoustic duo based in Salem, VA. We still have a few [Booking Period] dates open and would love to bring our energetic acoustic set to [Venue Name].</p>`,
    bodyHtml:
      `[Custom Body]\n<p>We have [Target Dates] available and are looking to book a 2-3 hour set. We've spent over 12 years performing at festivals, breweries, and venues throughout Southwest Virginia, providing a versatile mix of original Americana and crowd-pleasing covers.</p>\n<p>Beyond the originals, we know how to read a room. We've built our live set across the Roanoke Valley — regular shows at Stave &amp; Cork in Salem, two summers running at the Pete Dye River Course clubhouse in Blacksburg, the Salem farmers market summer after summer, and Music in the Park up in Marion — so we're equally comfortable filling a dance floor on a Saturday night and holding a quiet room at a Sunday brunch. We bring our own PA.</p>\n<p>A few live samples from our set:</p>\n<ul>\n  <li><a href="https://www.web-jam.com/music/songs?id=66a0ec5fd1005f8095f3cef3">Proud Mary (CCR) — live at Olde Salem Brewing</a></li>\n  <li><a href="https://web-jam.com/music/songs?id=69fdcd7a586f5175c6db44a9">I'm Yours (Jason Mraz) — live at Salem Farmers Market</a></li>\n  <li><a href="https://web-jam.com/music/songs?id=6728e8bb25cc2073a9395c4e">Country Roads (John Denver) — live at Gusto's Pizza</a></li>\n  <li><a href="https://web-jam.com/music/songs?id=5f5e6b7d13772f0004a091ad">Misty Rainy Morning (Original)</a></li>\n</ul>\n<p>Our full performance history and music can be found at <a href="https://www.joshandmariamusic.com">joshandmariamusic.com</a>.</p>\n<p>Let me know if any of those dates work — happy to talk through details.</p>\n<p>Best,<br>Josh &amp; Maria<br>540-494-8035<br><a href="https://www.joshandmariamusic.com">joshandmariamusic.com</a></p>`,
    footerPhotoRef: "footer-josh-maria",
  },
  {
    type: "PubFestivalBrewery",
    stage: "returning",
    subject: "Back at [Venue Name] this [Booking Period]? — Josh & Maria",
    introHtml:
      `<p>Hi [Contact Name],</p>\n<p>It's Josh from "Josh and Maria" — we had a blast playing [Venue Name] last time and would love to get back on your calendar.</p>`,
    bodyHtml:
      `[Custom Body]\n<p>We're booking [Booking Period] now and wanted to check with the spots we love first. Any chance [Target Dates] is open? We'd bring the same energetic 2-3 hour acoustic set — originals plus crowd-pleasing covers — and our own PA, as always.</p>\n<p>A couple of live samples:</p>\n<ul>\n  <li><a href="https://www.web-jam.com/music/songs?id=66a0ec5fd1005f8095f3cef3">Proud Mary (CCR) — live at Olde Salem Brewing</a></li>\n  <li><a href="https://www.web-jam.com/music/songs?id=69fdcd7a586f5175c6db44a9">I'm Yours (Jason Mraz) — live at Salem Farmers Market</a></li>\n</ul>\n<p>Thanks again for having us — hope we can make [Booking Period] work.</p>\n<p>Best,<br>Josh &amp; Maria<br>540-494-8035<br><a href="https://www.joshandmariamusic.com">joshandmariamusic.com</a></p>`,
    footerPhotoRef: "footer-josh-maria",
  },
  {
    type: "Originals",
    stage: "cold",
    subject: "Performance Inquiry: Josh and Maria (Original Americana/Roots Duo) — [Venue Name]",
    introHtml:
      `<p>Hi [Contact Name],</p>\n<p>My name is Josh Sherman, and I perform with my wife Maria as the acoustic duo \"Josh and Maria.\" We are a regional act based in Salem, VA, and we are currently booking our [Booking Period] run and would love to be considered for a slot at [Venue Name].</p>`,
    bodyHtml:
      `[Custom Body]\n<p>We have open availability for [Target Dates]. Our sound comes from a shared kitchen table — balancing our own songwriting with a careful selection of covers. We've built a steady regional following with regular shows at Stave &amp; Cork in Salem; two summers running at the Pete Dye River Course clubhouse in Blacksburg; the Salem farmers market summer after summer; and repeat appearances at Music in the Park in Marion. We take care of our audience and the room.</p>\n<p>A few live samples from our repertoire:</p>\n<ul>\n  <li><a href="https://www.web-jam.com/music/songs?id=66a0ec5fd1005f8095f3cef3">Proud Mary (CCR) — live at Olde Salem Brewing</a></li>\n  <li><a href="https://web-jam.com/music/songs?id=6728e8bb25cc2073a9395c4e">Country Roads (John Denver) — live at Gusto's Pizza</a></li>\n  <li><a href="https://web-jam.com/music/songs?id=69fdcc4b586f5175c6db44a9">Dark Light (Original) — live at Salem Farmers Market</a></li>\n</ul>\n<p>Full music links and performance history available at <a href="https://www.joshandmariamusic.com">joshandmariamusic.com</a>.</p>\n<p>Let me know if any of those dates work — happy to talk through details.</p>\n<p>Best,<br>Josh &amp; Maria<br>540-494-8035<br><a href="https://www.joshandmariamusic.com">joshandmariamusic.com</a></p>`,
    footerPhotoRef: "footer-josh-maria",
  },
  {
    type: "Originals",
    stage: "returning",
    subject: "Love to play [Venue Name] again — Josh & Maria",
    introHtml:
      `<p>Hi [Contact Name],</p>\n<p>It's Josh — my wife Maria and I (the husband-wife acoustic duo \"Josh and Maria\") had such a good time the last time we played [Venue Name], and we'd love to come back.</p>`,
    bodyHtml:
      `[Custom Body]\n<p>We're booking our [Booking Period] run now and wanted to check in first with the listening rooms that have been good to us. Could we grab a slot on [Target Dates]? We'd bring fresh originals alongside the close-harmony Americana set you already know.</p>\n<p>A couple of recent live recordings, in case it's helpful:</p>\n<ul>\n  <li><a href="https://web-jam.com/music/songs?id=69fdcc4b586f5175c6db44a7">Dark Light (Original) — live at Salem Farmers Market</a></li>\n  <li><a href="https://web-jam.com/music/songs?id=5f5e6b7d13772f0004a091ad">Misty Rainy Morning (Original)</a></li>\n</ul>\n<p>Thanks again for having us before — hope we can make something work for [Booking Period].</p>\n<p>Best,<br>Josh &amp; Maria<br>540-494-8035<br><a href="https://www.joshandmariamusic.com">joshandmariamusic.com</a></p>`,
    footerPhotoRef: "footer-josh-maria",
  },
  {
    type: "MidRangeCafeBar",
    stage: "cold",
    subject: "Performance Inquiry: Josh and Maria (Husband-Wife Acoustic Duo) — [Venue Name]",
    introHtml:
      `<p>Hi [Contact Name],</p>\n<p>My name is Josh Sherman — my wife Maria and I play as Josh and Maria, an acoustic duo based in Salem, VA. We are currently scheduling [Booking Period] live music and would love to perform at [Venue Name].</p>`,
    bodyHtml:
      `[Custom Body]\n<p>We have [Target Dates] open and offer a 2-3 hour acoustic set tailored for a relaxed dining or listening atmosphere, blending original songs with familiar favorites.</p>\n<p>A couple of live recordings:</p>\n<ul>\n  <li><a href="https://www.web-jam.com/music/songs?id=66a0ec5fd1005f8095f3cef3">Proud Mary (CCR) — live at Olde Salem Brewing</a></li>\n  <li><a href="https://www.web-jam.com/music/songs?id=6728e8bb25cc2073a9395c4e">Country Roads (John Denver) — live at Gusto's Pizza</a></li>\n</ul>\n<p>Full bio and music links available at <a href="https://www.joshandmariamusic.com">joshandmariamusic.com</a>.</p>\n<p>Thanks — Josh Sherman, 540-494-8035</p>`,
    footerPhotoRef: "footer-josh-maria",
  },
  {
    type: "MidRangeCafeBar",
    stage: "returning",
    subject: "Back at [Venue Name]? — Josh & Maria",
    introHtml:
      `<p>Hi [Contact Name],</p>\n<p>It's Josh from "Josh and Maria" — Maria and I really enjoyed our last show at [Venue Name], and we'd love to come back.</p>`,
    bodyHtml:
      `[Custom Body]\n<p>We're lining up our [Booking Period] dates and wanted to check in with our favorite rooms first. Would [Target Dates] work for another evening of harmony-driven Americana — the mix of originals and select covers your crowd seemed to enjoy?</p>\n<p>A couple of live samples as a refresher:</p>\n<ul>\n  <li><a href="https://www.web-jam.com/music/songs?id=66a0ec5fd1005f8095f3cef3">Proud Mary (CCR) — live at Olde Salem Brewing</a></li>\n  <li><a href="https://www.web-jam.com/music/songs?id=6728e8bb25cc2073a9395c4e">Country Roads (John Denver) — live at Gusto's Pizza</a></li>\n</ul>\n<p>Thanks again for having us — hope we can find a date that works.</p>\n<p>Best,<br>Josh &amp; Maria<br>540-494-8035<br><a href="https://www.joshandmariamusic.com">joshandmariamusic.com</a></p>`,
    footerPhotoRef: "footer-josh-maria",
  },
];

export interface RenderPitchOptions {
  contactName?: string;
  personalHook?: string;
  customBody?: string;
  customIntro?: string;
  isReturningVenue?: boolean;
  bookingPeriod?: string;
  templateType?: TemplateVenueType;
  hasConversationIntro?: boolean;
}

/**
 * Validate that email body adheres strictly to Voice Rules in docs/cross-ai-rules.md
 */
export function validateVoiceRules(text: string): { valid: boolean; violations: string[] } {
  const lower = text.toLowerCase();
  const violations: string[] = [];

  for (const banned of BANNED_VOICE_WORDS) {
    if (lower.includes(banned)) {
      violations.push(`Contains banned phrase: "${banned}"`);
    }
  }

  // Check for banned salutations (e.g. "Dear ...")
  if (/^dear\b/i.test(text.trim())) {
    violations.push("Opens with 'Dear' instead of 'Hi' or 'Hi [Name],'");
  }

  // Check for corporate/marketing plural ("we are writing to", "we are confident")
  if (/we\s+are\s+writing\s+to/i.test(text)) {
    violations.push("Contains corporate 'we are writing to'");
  }
  if (/we\s+specialize\s+in/i.test(text)) {
    violations.push("Contains corporate 'we specialize in'");
  }
  if (/we\s+are\s+confident/i.test(text)) {
    violations.push("Contains corporate 'we are confident'");
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}

/**
 * Convert HTML email markup to clean, natural plain text.
 */
export function htmlToPlainText(html: string): string {
  let text = html;

  // Replace <p>...</p> blocks with text and double newline
  text = text.replace(/<p\b[^>]*>(.*?)<\/p>/gis, "$1\n\n");

  // Replace <br\s*/?> with single newline
  text = text.replace(/<br\s*\/?>/gi, "\n");

  // Replace <li>...</li> items with bullet points
  text = text.replace(/<li\b[^>]*>(.*?)<\/li>/gis, "• $1\n");

  // Remove <ul>, <ol>, </ul>, </ol>
  text = text.replace(/<\/?(?:ul|ol)\b[^>]*>/gi, "");

  // Replace <a href="URL">TEXT</a>
  text = text.replace(
    /<a\b[^>]*href=["']([^"']*)["'][^>]*>(.*?)<\/a>/gis,
    (_match, href, anchorText) => {
      const trimmedAnchor = anchorText.trim();
      const trimmedHref = href.trim();
      if (!trimmedAnchor || trimmedAnchor === trimmedHref || trimmedHref.includes(trimmedAnchor)) {
        return trimmedAnchor || trimmedHref;
      }
      return `${trimmedAnchor} (${trimmedHref})`;
    },
  );

  // Decode standard HTML entities
  text = text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");

  // Strip any remaining HTML tags
  text = text.replace(/<[^>]+>/g, "");

  // Clean up whitespace: normalize multiple empty lines to at most 2 newlines
  text = text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}

export function resolveVenueTemplateType(
  venue: CandidateVenue,
  override?: TemplateVenueType,
): TemplateVenueType {
  if (override) return override;
  if (venue.templateOverride) return venue.templateOverride as TemplateVenueType;
  const vt = venue.venueType;
  if (
    vt === "Originals" || vt === "PubFestivalBrewery" || vt === "MidRangeCafeBar" ||
    vt === "OnlineForm"
  ) {
    return vt;
  }
  if (
    vt === "Brewery" || vt === "Pub" || vt === "Festival" || vt === "Bar/Restaurant" ||
    vt === "FarmersMarket"
  ) {
    return "PubFestivalBrewery";
  }
  if (vt === "CoffeeShop" || vt === "Cafe" || vt === "Winery") {
    return "MidRangeCafeBar";
  }
  return "MidRangeCafeBar";
}

/**
 * Resolve the intro HTML a rendered pitch is entitled to use for a given template, stage,
 * and detected conversation context. Extracted so the same set of legitimate, deterministic
 * intro variants is used both by `renderPitch` and by `verifyPitchAgainstTemplate` — the
 * verifier must recognize these canned variants as part of the declared rendering mechanism
 * rather than flagging them as invented text (D-50).
 */
export function resolveIntroHtml(
  template: EmailTemplate,
  stage: TemplateStage,
  conversationContext: ConversationContext,
): string {
  if (conversationContext === "phone") {
    return stage === "returning"
      ? `<p>Hi [Contact Name],</p>\n<p>Following up on our recent phone conversation — it's always great playing for you guys at [Venue Name], and we'd love to return on [Target Dates].</p>`
      : `<p>Hi [Contact Name],</p>\n<p>Following up on our recent phone conversation — wanted to check if [Target Dates] might work for an acoustic set at [Venue Name].</p>`;
  }
  if (conversationContext === "in-person") {
    return stage === "returning"
      ? `<p>Hi [Contact Name],</p>\n<p>Following up on connecting in person — it's always great playing for you guys at [Venue Name], and we'd love to return on [Target Dates].</p>`
      : `<p>Hi [Contact Name],</p>\n<p>Following up on connecting in person — wanted to check if [Target Dates] might work for an acoustic set at [Venue Name].</p>`;
  }
  if (conversationContext === "general") {
    return stage === "returning"
      ? `<p>Hi [Contact Name],</p>\n<p>Following up on our earlier conversation — it's always great playing for you guys at [Venue Name], and we'd love to return on [Target Dates].</p>`
      : `<p>Hi [Contact Name],</p>\n<p>Following up on our earlier conversation — wanted to check if [Target Dates] might work for an acoustic set at [Venue Name].</p>`;
  }
  if (stage === "returning") {
    return template.introHtml?.trim()
      ? template.introHtml
      : `<p>Hi [Contact Name],</p>\n<p>It's Josh from "Josh and Maria" — we had a blast playing [Venue Name] last time and would love to get back on your calendar.</p>`;
  }
  return template.introHtml || "";
}

export type ConversationContext = "phone" | "in-person" | "general" | null;

function parseTouchTimestamp(date: unknown): number {
  if (!date) return 0;
  if (date instanceof Date) {
    const t = date.getTime();
    return Number.isNaN(t) ? 0 : t;
  }
  if (typeof date === "string" || typeof date === "number") {
    const t = new Date(date).getTime();
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
}

export function detectConversationContext(venue: CandidateVenue): ConversationContext {
  if (!Array.isArray(venue.touches) || venue.touches.length === 0) {
    return null;
  }

  const conversationTouches: Array<{
    type: "call" | "visit";
    timestamp: number;
    index: number;
  }> = [];

  for (let i = 0; i < venue.touches.length; i++) {
    const touch = venue.touches[i];
    if (!touch || typeof touch.type !== "string") continue;
    const normalizedType = touch.type.trim().toLowerCase();
    if (normalizedType === "call" || normalizedType === "visit") {
      conversationTouches.push({
        type: normalizedType as "call" | "visit",
        timestamp: parseTouchTimestamp(touch.date),
        index: i,
      });
    }
  }

  if (conversationTouches.length === 0) {
    return null;
  }

  // Deterministic ordering: most recent touch by date first.
  // If dates are tied or absent, prefer the later touch in the array (most recently recorded).
  conversationTouches.sort((a, b) => {
    if (b.timestamp !== a.timestamp) {
      return b.timestamp - a.timestamp;
    }
    return b.index - a.index;
  });

  const selected = conversationTouches[0];
  if (selected.type === "call") {
    return "phone";
  }
  if (selected.type === "visit") {
    return "in-person";
  }

  return null;
}

/** True once the venue holds a pitch for the target weekend, so its next one is a follow-up. */
export function isAlreadyPitched(venue: CandidateVenue): boolean {
  return Boolean(venue.lastPitchDate);
}

/** The opener for a venue's first pitch. A follow-up opens with its own template's line. */
function openerContext(venue: CandidateVenue): ConversationContext {
  return isAlreadyPitched(venue) ? null : detectConversationContext(venue);
}

export function resolveVenueStage(
  venue: CandidateVenue,
  options?: RenderPitchOptions,
): TemplateStage {
  const relationship = resolveRelationshipStage(venue, options);
  return isAlreadyPitched(venue) ? FOLLOW_UP_STAGE[relationship] : relationship;
}

function resolveRelationshipStage(
  venue: CandidateVenue,
  options?: RenderPitchOptions,
): FirstPitchStage {
  if (options?.isReturningVenue) return "returning";
  if (venue.reason?.lastGigDate && venue.reason.lastGigDate !== "never") return "returning";
  if (venue.lastGig && (venue.lastGig.datetime || venue.lastGig.date)) return "returning";
  if (
    venue.priorGigs &&
    (Array.isArray(venue.priorGigs) ? venue.priorGigs.length > 0 : Boolean(venue.priorGigs))
  ) {
    return "returning";
  }
  // No past-gig evidence: a booked venue or a dated next gig is the debut-gig "upcoming" stage.
  if (venue.nextGig && (venue.nextGig.datetime || venue.nextGig.date)) return "upcoming";
  if (venue.bookingStatus === "booked") return "upcoming";
  return "cold";
}

export function synthesizeCustomBodyHook(
  venue: CandidateVenue,
  weekend: TargetWeekend,
  options: RenderPitchOptions = {},
): string {
  const hookText = options.customBody || options.personalHook;
  if (hookText && hookText.trim()) {
    const hook = hookText.trim();
    return hook.startsWith("<p>") ? hook : `<p>${hook}</p>`;
  }

  // Check venue notes for prior touch or booking holds
  const combinedNotes = [
    venue.notes,
    venue.bookingNotes,
    venue.contactNotes,
    venue.priorContactNotes,
  ].filter(Boolean).join(" ");

  if (combinedNotes) {
    const lowerNotes = combinedNotes.toLowerCase();
    if (
      lowerNotes.includes("follow up") ||
      lowerNotes.includes("january") ||
      lowerNotes.includes("2027") ||
      lowerNotes.includes("booked through") ||
      lowerNotes.includes("full for")
    ) {
      return `<p>You mentioned checking back around this time for open dates — we'd love to see if we can get on the calendar for ${weekend.label}.</p>`;
    }
  }

  // Location-based hook (e.g. Lynchburg/Rustburg area)
  const venueCity = (venue.city || "").toLowerCase();
  if (
    venueCity.includes("lynchburg") ||
    venueCity.includes("forest") ||
    venueCity.includes("bedford") ||
    venueCity.includes("rustburg")
  ) {
    return `<p>My son lives in Rustburg, so we're in the area often and would love to play on your stage.</p>`;
  }

  return "";
}

const NEXT_GIG_FALLBACK = "our upcoming show";

/**
 * Value of the [Next Gig Date] token. Mirrors web-jam-back: en-US weekday, long month and day in
 * America/New_York (e.g. "Saturday, October 17"), or "our upcoming show" when no datetime is known.
 * Never guesses a date from `nextGig.date` alone.
 */
export function formatNextGigDate(venue: CandidateVenue): string {
  const raw = venue.nextGig?.datetime;
  if (!raw) return NEXT_GIG_FALLBACK;
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return NEXT_GIG_FALLBACK;
  return d.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "America/New_York",
  });
}

function substituteTokens(
  templateText: string,
  tokens: {
    contactName?: string;
    venueName: string;
    targetDates: string;
    bookingPeriod: string;
    nextGigDate: string;
    firstPitchDate: string;
    customBody?: string;
  },
): string {
  let result = templateText;

  // 1. Replace [Custom Body]
  if (tokens.customBody && tokens.customBody.trim()) {
    result = result.replace(/\[Custom Body\]\r?\n?/gi, `${tokens.customBody.trim()}\n`);
  } else {
    result = result.replace(/\[Custom Body\]\r?\n?/gi, "");
  }

  // 2. Replace [Contact Name]
  if (tokens.contactName && tokens.contactName.trim()) {
    const firstWord = tokens.contactName.trim().split(/\s+/)[0];
    result = result.replace(/\[Contact Name\]/gi, firstWord);
  } else {
    // If no contact name provided, format "Hi [Contact Name]," to "Hi," cleanly
    result = result.replace(/Hi\s+\[Contact Name\],/gi, "Hi,");
    result = result.replace(/\[Contact Name\]/gi, "");
  }

  // 3. Replace [Venue Name]
  result = result.replace(/\[Venue Name\]/gi, tokens.venueName);

  // 4. Replace [Target Dates]
  result = result.replace(/\[Target Dates\]/gi, tokens.targetDates);

  // 5. Replace [Booking Period]
  result = result.replace(/\[Booking Period\]/gi, tokens.bookingPeriod);

  // 6. Replace [Next Gig Date]
  result = result.replace(/\[Next Gig Date\]/gi, () => tokens.nextGigDate);

  // 7. Replace [First Pitch Date]
  result = result.replace(/\[First Pitch Date\]/gi, () => tokens.firstPitchDate);

  return result;
}

function findTemplateIn(
  pool: EmailTemplate[],
  type: string,
  stage: TemplateStage,
): EmailTemplate | undefined {
  return pool.find((t) => t.active !== false && t.type === type && (t.stage || "cold") === stage);
}

/**
 * Render a tailored, voice-rule-compliant pitch email for a candidate venue using template master.
 */
export function renderPitch(
  venue: CandidateVenue,
  weekend: TargetWeekend,
  options: RenderPitchOptions = {},
  templates: EmailTemplate[] = [],
): PitchEmail {
  const to = venue.email || "";
  const secondaryTo = venue.secondaryEmail;

  const type = resolveVenueTemplateType(venue, options.templateType);
  const stage = resolveVenueStage(venue, options);

  // Find matching template from fetched templates or default fallback pool
  const allTemplates = templates && templates.length > 0 ? templates : DEFAULT_TEMPLATES;
  // A follow-up never falls back to another stage, matching the backend's refusal.
  if (isAlreadyPitched(venue) && !findTemplateIn(allTemplates, type, stage)) {
    throw new Error(`no active ${stage} template for type ${type}`);
  }
  const template = findTemplateIn(allTemplates, type, stage) ||
    // Backend findTemplate(): a returning request with no returning variant of the type falls
    // back to that same type's cold template — never to another type's or stage's copy.
    findTemplateIn(allTemplates, type, "cold") ||
    findTemplateIn(DEFAULT_TEMPLATES, type, stage) ||
    findTemplateIn(allTemplates, "MidRangeCafeBar", stage) ||
    findTemplateIn(DEFAULT_TEMPLATES, "MidRangeCafeBar", stage) ||
    DEFAULT_TEMPLATES[0];

  const bookingPeriod = resolveBookingPeriod(weekend, options.bookingPeriod);
  const contactName = options.contactName || venue.contactName || "";

  const conversationContext = openerContext(venue);
  const introHtml = resolveIntroHtml(template, stage, conversationContext);

  const hasConversationIntro = Boolean(conversationContext);
  const customBody = synthesizeCustomBodyHook(venue, weekend, {
    ...options,
    hasConversationIntro,
  });

  const tokens = {
    contactName,
    venueName: venue.name,
    targetDates: weekend.label,
    bookingPeriod,
    nextGigDate: formatNextGigDate(venue),
    firstPitchDate: FIRST_PITCH_DATE_FALLBACK,
    customBody,
  };

  // Build subject line
  let subject = template.subject
    ? substituteTokens(template.subject, tokens)
    : `Performance Inquiry: Josh and Maria — Acoustic Duo for ${bookingPeriod} — ${venue.name}`;
  subject = subject.replace(/\s+/g, " ").trim();

  // Build HTML body
  const intro = introHtml ? substituteTokens(introHtml, tokens) : "";
  const body = template.bodyHtml ? substituteTokens(template.bodyHtml, tokens) : "";
  const footer = templateFooter(template);
  if (footer === null) throw new Error("Invalid template footer photo metadata");
  const htmlBody = `${intro}\n${body}`.trim() + footer;

  // Convert to clean plain text
  const plainTextBody = htmlToPlainText(htmlBody);

  // Validate the rendered body against voice rules
  const validation = validateVoiceRules(plainTextBody);
  if (!validation.valid) {
    throw new Error(`Rendered pitch failed voice rules: ${validation.violations.join("; ")}`);
  }

  return {
    venueId: venue._id,
    venueName: venue.name,
    to,
    secondaryTo,
    contactName: options.contactName || venue.contactName,
    phone: venue.phone,
    subject,
    body: plainTextBody,
    htmlBody,
    templateType: template.type,
    templateStage: template.stage || stage,
  };
}

// --- Template fidelity verification (D-50) --------------------------------------------------
//
// Every rendered email is checked against the canonical stored `Template` record it claims to
// come from (its declared `templateType` / `templateStage`), with variation strictly confined
// to the declared placeholder substitutions. Text that came from neither the template nor a
// declared placeholder is a mismatch and refuses the batch (Step 5, D-50).

export interface TemplateViolation {
  venueId: string;
  venueName: string;
  reason: string;
}

export interface TemplateVerificationResult {
  valid: boolean;
  violations: TemplateViolation[];
}

// Internal marker swapped in for the literal "[Custom Body]" token so its exact insertion
// point — and the whitespace the real substitution logic treats specially around it — can be
// located precisely, without disturbing any of the other declared placeholders.
const CUSTOM_BODY_MARKER = " __BOOK_GIG_CUSTOM_BODY_MARKER__ ";

export const BACKEND_FOOTER_HTML =
  '\n<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin-top:16px;">' +
  '<tr><td style="text-align:center;">' +
  '<img src="cid:footerphoto" width="320" alt="Josh and Maria performing" ' +
  'style="width:320px;max-width:100%;height:auto;border-radius:8px;display:block;margin:0 auto;"></td></tr></table>';

// An explicitly null or invalid CID must never fall back to the legacy photo.
// A template with neither field is useful for local, copy-only renders.
function templateFooter(template: EmailTemplate): string | null {
  const ref = template.footerPhotoRef;
  const hasCid = Object.hasOwn(template, "footerPhotoCid");
  if (!hasCid && !Object.hasOwn(template, "footerPhotoRef")) return "";
  if (typeof ref !== "string" || !ref.trim()) return null;
  if (!hasCid) return BACKEND_FOOTER_HTML;
  const cid = template.footerPhotoCid;
  if (typeof cid !== "string" || !/^footerphoto-[a-f0-9]{64}\.(?:jpg|png)$/.test(cid)) return null;
  return BACKEND_FOOTER_HTML.replace("cid:footerphoto", `cid:${cid}`);
}

export const DARK_WRAPPER_BG = "#121212";
export const DARK_WRAPPER_TEXT = "#f0f0f0";
export const DARK_WRAPPER_LINK = "#4fc3f7";

export const DARK_WRAPPER_START = '<meta name="color-scheme" content="dark">\n' +
  '<meta name="supported-color-schemes" content="dark">\n' +
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${DARK_WRAPPER_BG}" ` +
  `style="background-color:${DARK_WRAPPER_BG};color:${DARK_WRAPPER_TEXT};">\n` +
  `<tr><td style="color:${DARK_WRAPPER_TEXT};">\n`;

export const DARK_WRAPPER_END = "\n</td></tr></table>";

export const BACKEND_DARK_WRAPPER_START = DARK_WRAPPER_START;
export const BACKEND_DARK_WRAPPER_END = DARK_WRAPPER_END;

// Apply inline light link color to ensure contrast >= 4.5:1 against dark background (D-72, #1094).
export function applyInlineLinkColor(html: string): string {
  return html.replace(/<a\b([^>]*)>/gi, (match, attrs) => {
    if (!attrs) return `<a style="color:${DARK_WRAPPER_LINK};">`;
    const styleMatch = attrs.match(/\bstyle="([^"]*)"/i);
    if (styleMatch) {
      if (/(?:^|;)\s*color\s*:/i.test(styleMatch[1])) return match;
      const newStyle = `style="color:${DARK_WRAPPER_LINK};${styleMatch[1]}"`;
      return `<a${attrs.replace(styleMatch[0], () => newStyle)}>`;
    }
    const singleStyleMatch = attrs.match(/\bstyle='([^']*)'/i);
    if (singleStyleMatch) {
      if (/(?:^|;)\s*color\s*:/i.test(singleStyleMatch[1])) return match;
      const newStyle = `style='color:${DARK_WRAPPER_LINK};${singleStyleMatch[1]}'`;
      return `<a${attrs.replace(singleStyleMatch[0], () => newStyle)}>`;
    }
    return `<a style="color:${DARK_WRAPPER_LINK};"${attrs}>`;
  });
}

// Reverse the inline link color added by applyInlineLinkColor when stripping the dark wrapper.
export function stripInlineLinkColor(html: string): string {
  return html.replace(/<a\b([^>]*)>/gi, (match, attrs) => {
    if (!attrs) return match;
    const doubleMatch = attrs.match(/\bstyle="([^"]*)"/i);
    if (doubleMatch) {
      const styleContent = doubleMatch[1];
      if (/^color\s*:\s*#4fc3f7;?\s*$/i.test(styleContent)) {
        return `<a${attrs.replace(/\s*\bstyle="[^"]*"/i, "")}>`;
      }
      if (/^color\s*:\s*#4fc3f7;?\s*/i.test(styleContent)) {
        const remaining = styleContent.replace(/^color\s*:\s*#4fc3f7;?\s*/i, "");
        return `<a${attrs.replace(doubleMatch[0], `style="${remaining}"`)}>`;
      }
    }
    const singleMatch = attrs.match(/\bstyle='([^']*)'/i);
    if (singleMatch) {
      const styleContent = singleMatch[1];
      if (/^color\s*:\s*#4fc3f7;?\s*$/i.test(styleContent)) {
        return `<a${attrs.replace(/\s*\bstyle='[^']*'/i, "")}>`;
      }
      if (/^color\s*:\s*#4fc3f7;?\s*/i.test(styleContent)) {
        const remaining = styleContent.replace(/^color\s*:\s*#4fc3f7;?\s*/i, "");
        return `<a${attrs.replace(singleMatch[0], `style='${remaining}'`)}>`;
      }
    }
    return match;
  });
}

// Wrap finished email HTML in the presentation table with dark background and light text
// (D-72, web-jam-back#1094).
export function wrapDarkEmail(html: string): string {
  return `${DARK_WRAPPER_START}${applyInlineLinkColor(html)}${DARK_WRAPPER_END}`;
}

// Strip the backend's dark-mode wrapper presentation table (D-72, web-jam-back#1094),
// returning the inner email HTML with link styling restored to template baseline.
export function stripDarkWrapper(html: string): string {
  let inner = html;
  let wasWrapped = false;
  if (html.startsWith(DARK_WRAPPER_START) && html.endsWith(DARK_WRAPPER_END)) {
    inner = html.slice(DARK_WRAPPER_START.length, html.length - DARK_WRAPPER_END.length);
    wasWrapped = true;
  } else {
    const trimmed = html.trim();
    const start = DARK_WRAPPER_START.trimStart();
    const end = DARK_WRAPPER_END.trimEnd();
    if (trimmed.startsWith(start) && trimmed.endsWith(end)) {
      inner = trimmed.slice(start.length, trimmed.length - end.length)
        .replace(/^\r?\n/, "")
        .replace(/\r?\n$/, "");
      wasWrapped = true;
    }
  }
  if (!wasWrapped) return html;
  return stripInlineLinkColor(inner);
}

function substituteNonCustomBodyTokens(
  templateText: string,
  tokens: {
    contactName?: string;
    venueName: string;
    targetDates: string;
    bookingPeriod: string;
    nextGigDate: string;
    firstPitchDate: string;
  },
): string {
  // Protect "[Custom Body]" from substituteTokens' own custom-body handling so every other
  // declared placeholder still resolves exactly as it would for a real render.
  const protectedText = templateText.replace(/\[Custom Body\]/gi, CUSTOM_BODY_MARKER);
  return substituteTokens(protectedText, { ...tokens, customBody: undefined });
}

// The stored templates a rendered pitch may legitimately have come from, declared stage first.
// The backend decides the relationship itself from linked gigs (past gig gives returning, else
// upcoming gig gives upcoming, else cold, with returning/upcoming first pitches falling back to
// cold when unauthored), which the local gig-history prediction cannot reproduce — so every
// relationship of the declared type is a candidate. An already pitched venue may match only a
// follow-up stage, so a first pitch drafted for it is refused.
function findDeclaredTemplates(
  pitch: PitchEmail,
  venue: CandidateVenue,
  templates: EmailTemplate[],
): EmailTemplate[] {
  const type = pitch.templateType as TemplateVenueType | undefined;
  if (!type) return [];
  const allowed: TemplateStage[] = isAlreadyPitched(venue) ? FOLLOW_UP_STAGES : FIRST_PITCH_STAGES;
  const declared = pitch.templateStage as TemplateStage;
  const stages = allowed.includes(declared)
    ? [declared, ...allowed.filter((st) => st !== declared)]
    : allowed;
  // Never fill gaps in a server response with the bundled templates.
  return stages.flatMap((stage) =>
    templates.filter((t) => t.active !== false && t.type === type && (t.stage || "cold") === stage)
  );
}

// Mirrors web-jam-back's renderCustomHtml(): free-text customIntro/customBody is HTML-escaped,
// blank-line-separated paragraphs are wrapped in <p>, single newlines become <br>, and no
// template tokens are filled.
export function renderCustomHtml(customText: string): string {
  const escaped = customText.trim()
    .split("&").join("&amp;")
    .split("<").join("&lt;")
    .split(">").join("&gt;")
    .split('"').join("&quot;")
    .split("'").join("&#39;");
  return escaped.split(/\n{2,}/)
    .map((para) => `<p>${para.split("\n").join("<br>")}</p>`)
    .join("\n");
}

// Mirrors web-jam-back's sanitizeTemplateText(), the voice-rule rewrite buildPitchEmail applies.
export function sanitizeTemplateText(text: string): string {
  return text
    .replace(/\breaching out\b/gi, (m) => (m[0] === "R" ? "Connecting" : "connecting"))
    .replace(/\breach out\b/gi, (m) => (m[0] === "R" ? "Connect" : "connect"))
    .replace(/\bperfect fit\b/gi, (m) => (m[0] === "P" ? "Great match" : "great match"));
}

// The wrapper-injected link colour is normalised away on BOTH sides. stripDarkWrapper() already
// removes it from a wrapped render, but the backend deliberately leaves an <a> alone when the
// template already declares a color: of its own. A template using the same link colour as the
// wrapper would therefore keep it in the expectation while the render lost it, and a faithful
// email would be refused as a divergence. Normalising both sides makes the comparison symmetric
// by construction, rather than relying on the strip being a perfect inverse of what was applied.
function sameRender(expected: string, actualHtml: string): boolean {
  return stripInlineLinkColor(stripDarkWrapper(actualHtml)) === stripInlineLinkColor(expected);
}

/**
 * web-jam-back's buildPitchEmail: the intro is sanitized on its own; the body has the marker
 * replaced by `slot` (the escaped customBody, or "") and is then sanitized; the two are joined
 * directly. Sanitizing each side alone keeps a phrase from being rewritten across the join. A
 * body with no marker gets the slot appended after a newline, as fillCustomBodyMarker does.
 */
function matchesBackendRender(
  intro: string,
  body: string,
  slot: string,
  actualHtml: string,
): boolean {
  const filledBody = body.includes(CUSTOM_BODY_MARKER)
    ? body.split(CUSTOM_BODY_MARKER).join(slot)
    : slot
    ? `${body}\n${slot}`
    : body;
  // The backend never trims, so authored whitespace at either end is part of the render.
  const expected = `${sanitizeTemplateText(intro)}${sanitizeTemplateText(filledBody)}`;
  return sameRender(expected, actualHtml);
}

/**
 * renderPitch: intro and body are joined with a newline, and the marker and its one trailing
 * newline are replaced by `slot` (the hook, placeholders filled) followed by a newline, or
 * removed when there is no hook.
 */
function matchesLocalRender(intro: string, body: string, slot: string, actualHtml: string) {
  const skeleton = `${intro}\n${body}`.trim();
  const markerIndex = skeleton.indexOf(CUSTOM_BODY_MARKER);
  if (markerIndex === -1) return sameRender(skeleton, actualHtml);
  const prefix = skeleton.slice(0, markerIndex);
  const suffix = skeleton.slice(markerIndex + CUSTOM_BODY_MARKER.length).replace(/^\r?\n/, "");
  return sameRender(`${prefix}${slot ? `${slot}\n` : ""}${suffix}`, actualHtml);
}

/**
 * Verify a single rendered pitch email against the canonical stored Template record it claims
 * to come from. Returns `null` when the email is faithful to that template (fixed prose intact,
 * variation confined to declared placeholders and the free-form `[Custom Body]` slot), or a
 * `TemplateViolation` describing the divergence otherwise.
 */
export function verifyPitchAgainstTemplate(
  pitch: PitchEmail,
  venue: CandidateVenue,
  weekend: TargetWeekend,
  options: RenderPitchOptions = {},
  templates: EmailTemplate[] = DEFAULT_TEMPLATES,
  source: "local" | "backend" = "local",
): TemplateViolation | null {
  const violation = (reason: string): TemplateViolation => ({
    venueId: pitch.venueId,
    venueName: pitch.venueName,
    reason,
  });

  if (!venue || !venue._id) {
    return violation(
      "Candidate venue record is missing or corrupted — cannot verify fidelity.",
    );
  }

  const candidates = findDeclaredTemplates(pitch, venue, templates);
  if (candidates.length === 0) {
    return violation(
      `No stored Template record found matching the declared type "${pitch.templateType}" / stage "${pitch.templateStage}" — cannot verify fidelity.`,
    );
  }

  // The backend can resolve a different relationship than the local prediction.
  // Match the complete suffix first, then bind it to the template whose copy matched.
  const html = stripDarkWrapper(pitch.htmlBody || "");
  const footers = candidates.map(templateFooter);
  const footer = footers.find((value) => value && html.endsWith(value)) ?? "";
  const actualHtml = html.slice(0, html.length - footer.length);
  const photoError =
    "Rendered footer diverges from stored template or its photo cannot be verified.";
  if ((source === "backend" && !footer) || /<img\b[^>]*\bcid:footerphoto/i.test(actualHtml)) {
    return violation(photoError);
  }
  // If identical copy could come from two stages, both must agree on the photo.
  let matched = false;
  let firstReason: string | undefined;
  for (const [index, template] of candidates.entries()) {
    const reason = divergenceFromTemplate(pitch, venue, weekend, options, template, actualHtml);
    if (reason) {
      firstReason ??= reason;
      continue;
    }
    if (footers[index] !== footer) return violation(photoError);
    matched = true;
  }
  return matched ? null : violation(firstReason ?? photoError);
}

function divergenceFromTemplate(
  pitch: PitchEmail,
  venue: CandidateVenue,
  weekend: TargetWeekend,
  options: RenderPitchOptions,
  template: EmailTemplate,
  actualHtml: string,
): string | null {
  const stage: TemplateStage = template.stage || "cold";
  const conversationContext = openerContext(venue);
  const bookingPeriod = resolveBookingPeriod(weekend, options.bookingPeriod);
  const contactName = options.contactName || venue.contactName || pitch.contactName || "";

  const tokens = {
    contactName,
    venueName: venue.name || pitch.venueName,
    targetDates: weekend.label,
    bookingPeriod,
    nextGigDate: formatNextGigDate(venue),
  };

  // The backend fills a missing contact name with "there"; the local renderer drops it.
  const contactNames = contactName.trim() ? [contactName] : [contactName, "there"];

  // Candidates carry no first-pitch date, so the [First Pitch Date] slot is confined to a date
  // in the backend's format, or its fallback phrase, as read from the rendered email.
  const renderedDates = `${pitch.subject}\n${pitch.htmlBody || ""}`.match(PITCH_DATE_RE) ?? [];
  const firstPitchDates = new Set([FIRST_PITCH_DATE_FALLBACK, ...renderedDates]);

  const tokenVariants = contactNames.flatMap((name) =>
    [...firstPitchDates].map((firstPitchDate) => ({
      ...tokens,
      contactName: name,
      firstPitchDate,
    }))
  );

  // Subject carries no [Custom Body] slot: it must equal the declared template exactly.
  if (template.subject) {
    const expectedSubjects = tokenVariants.map((tks) =>
      substituteNonCustomBodyTokens(template.subject!, tks).replace(/\s+/g, " ").trim()
    );
    if (!expectedSubjects.includes(pitch.subject)) {
      return `Subject diverges from stored template "${template.type}/${stage}": expected "${
        expectedSubjects[0]
      }", got "${pitch.subject}".`;
    }
  }

  // Legitimate intros: a customIntro replaces the template intro outright and is rendered as
  // escaped free text (no tokens filled), exactly as the backend does. Otherwise the
  // conversation-context intro, the base intro, or the stored introHtml as authored.
  const introVariants: { html: string; fillTokens: boolean }[] = [];
  if (options.customIntro && options.customIntro.trim()) {
    introVariants.push({ html: renderCustomHtml(options.customIntro), fillTokens: false });
  } else {
    const intros = [
      resolveIntroHtml(template, stage, conversationContext),
      resolveIntroHtml(template, stage, null),
      template.introHtml || "",
    ];
    for (const html of intros) {
      if (!introVariants.some((v) => v.html === html)) {
        introVariants.push({ html, fillTokens: true });
      }
    }
  }

  // The copy each renderer puts in the [Custom Body] slot. web-jam-back inserts the customBody
  // its tweak sent (carried on the draft), escaped by renderCustomHtml, or nothing. The local
  // renderer inserts the hook synthesizeCustomBodyHook makes from the options, the venue's notes
  // or its location, exactly as renderPitch does, given the same customBody; the backend
  // inserts its edit after filling placeholders, so none are filled in it.
  const customBody = (options.customBody || pitch.customBody || "").trim();
  const backendSlot = customBody ? renderCustomHtml(customBody) : "";
  const localHook = synthesizeCustomBodyHook(venue, weekend, {
    ...options,
    customBody: customBody || undefined,
    hasConversationIntro: Boolean(conversationContext),
  }).trim();

  for (const intro of introVariants) {
    for (const tks of tokenVariants) {
      const introResolved = intro.fillTokens
        ? substituteNonCustomBodyTokens(intro.html, tks)
        : intro.html;
      const bodyResolved = template.bodyHtml
        ? substituteNonCustomBodyTokens(template.bodyHtml, tks)
        : "";
      // Each renderer's join, marker and sanitizer rules are applied together, never mixed.
      // renderPitch inserts the hook, then fills the placeholders, the hook's own included.
      const localSlot = substituteTokens(localHook, { ...tks, customBody: undefined });
      if (
        matchesBackendRender(introResolved, bodyResolved, backendSlot, actualHtml) ||
        matchesLocalRender(introResolved, bodyResolved, localSlot, actualHtml)
      ) {
        return null;
      }
    }
  }

  if ((template.bodyHtml || "").indexOf("[Custom Body]") === -1) {
    // No declared [Custom Body] slot in this template: the fixed prose must match exactly.
    return `Rendered body diverges from stored template "${template.type}/${stage}" outside its declared placeholders.`;
  }
  return `Rendered body diverges from stored template "${template.type}/${stage}" outside its declared placeholders (Custom Body slot excepted).`;
}

/**
 * Verify every rendered pitch in a batch against its stored template. Any single divergence
 * refuses the whole batch on the same terms as a broken fingerprint (D-50) — never a partial
 * send of only the venues that still match.
 */
export function verifyBatchAgainstTemplates(
  pitches: PitchEmail[],
  venues: CandidateVenue[],
  weekend: TargetWeekend,
  templates: EmailTemplate[] = DEFAULT_TEMPLATES,
  optionsByVenueId: Record<string, RenderPitchOptions> = {},
  source: "local" | "backend" = "local",
): TemplateVerificationResult {
  const venueById = new Map(venues.map((v) => [v._id, v]));
  const violations: TemplateViolation[] = [];

  for (const pitch of pitches) {
    const venue = venueById.get(pitch.venueId);
    if (!venue) {
      violations.push({
        venueId: pitch.venueId,
        venueName: pitch.venueName,
        reason: "No matching candidate venue found to verify this pitch against its template.",
      });
      continue;
    }
    const violation = verifyPitchAgainstTemplate(
      pitch,
      venue,
      weekend,
      optionsByVenueId[pitch.venueId] || {},
      templates,
      source,
    );
    if (violation) violations.push(violation);
  }

  return { valid: violations.length === 0, violations };
}

export interface RenderPitchesFromBackendOptions extends
  Omit<
    FetchPitchPreviewsOptions,
    "venueIds" | "targetDates" | "targetWeekend" | "templateType"
  > {
  templateType?: TemplateVenueType;
  tweaks?: VenueTweak[] | Map<string, VenueTweak>;
  templates?: EmailTemplate[];
}

export function findTweakForCandidate(
  c: CandidateVenue,
  tweaks?: VenueTweak[] | Map<string, VenueTweak>,
): VenueTweak | undefined {
  if (!tweaks) return undefined;
  if (tweaks instanceof Map) {
    if (c._id && tweaks.has(String(c._id))) return tweaks.get(String(c._id));
    for (const [key, tweak] of tweaks.entries()) {
      if (
        (tweak.venueId && tweak.venueId === c._id) ||
        (tweak.venueName && tweak.venueName.toLowerCase() === c.name.toLowerCase()) ||
        key.toLowerCase() === c.name.toLowerCase() ||
        key === c._id
      ) {
        return tweak;
      }
    }
    return undefined;
  }
  if (Array.isArray(tweaks)) {
    return tweaks.find(
      (t) =>
        (t.venueId && t.venueId === c._id) ||
        (t.venueName && t.venueName.toLowerCase() === c.name.toLowerCase()),
    );
  }
  return undefined;
}

/**
 * Resolve the conversation intro for a venue with structured touches (call or visit)
 * as plain text suitable for forwarding as `customIntro` to the backend renderer (web-jam-tools#995).
 * The backend `renderCustomHtml` escapes HTML and wraps blank-line-separated paragraphs
 * in `<p>...</p>`, matching the output of `renderPitch()` byte-for-byte.
 */
export function resolveConversationIntro(
  venue: CandidateVenue,
  weekend: TargetWeekend,
  options: RenderPitchOptions = {},
  templates: EmailTemplate[] = [],
): string | undefined {
  const context = openerContext(venue);
  if (!context) return undefined;

  const stage = resolveVenueStage(venue, options);
  const type = resolveVenueTemplateType(venue, options.templateType);
  const allTemplates = templates && templates.length > 0 ? templates : DEFAULT_TEMPLATES;
  const template = findTemplateIn(allTemplates, type, stage) ||
    findTemplateIn(allTemplates, type, "cold") ||
    findTemplateIn(DEFAULT_TEMPLATES, type, stage) ||
    findTemplateIn(allTemplates, "MidRangeCafeBar", stage) ||
    findTemplateIn(DEFAULT_TEMPLATES, "MidRangeCafeBar", stage) ||
    DEFAULT_TEMPLATES[0];

  const introHtml = resolveIntroHtml(template, stage, context);
  const bookingPeriod = resolveBookingPeriod(weekend, options.bookingPeriod);

  const personalizedHtml = substituteTokens(introHtml, {
    contactName: options.contactName || venue.contactName || "",
    venueName: venue.name,
    targetDates: weekend.label,
    bookingPeriod,
    nextGigDate: formatNextGigDate(venue),
    firstPitchDate: FIRST_PITCH_DATE_FALLBACK,
  });

  return htmlToPlainText(personalizedHtml);
}

/**
 * Render every eligible candidate's pitch draft using the backend's own
 * rendering (`buildPitchEmail`, via the batch form of `GET /outreach/preview`)
 * rather than the local template renderer above (web-jam-tools#948). The
 * subject and HTML body returned here are byte-identical to what
 * `POST /outreach/batch` will mail, because both paths call the same backend
 * function — see the design doc's load-bearing premise 17.
 *
 * If `options.tweaks` contains custom slot modifications for specific venues,
 * or if a candidate has a structured conversation touch (call/visit) selecting
 * a conversation opener, those venues are rendered with their custom slots (e.g. `customIntro`),
 * while untweaked venues without conversation context are batched together cleanly.
 *
 * Eligibility mirrors the local pool used elsewhere in the CLI: a candidate
 * needs an `_id` and a booking `email`, and must not be `isExcluded`. A venue
 * the backend cannot resolve or render is silently absent from the result
 * (`fetchPitchPreviews` already logs a warning for the request as a whole)
 * rather than falling back to a local rendering that could diverge from the
 * copy that actually gets dispatched.
 */
export async function renderPitchesFromBackend(
  candidates: CandidateVenue[],
  weekend: TargetWeekend,
  options: RenderPitchesFromBackendOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<PitchEmail[]> {
  const eligible = candidates.filter((c) => c._id && c.email && !c.isExcluded);
  if (eligible.length === 0) return [];

  const bookingPeriod = resolveBookingPeriod(weekend, options.bookingPeriod);
  // The readable label is the email copy; the backend cannot parse it, so the dates go beside it
  // and an already pitched venue is drafted its follow-up.
  const targetWeekend = `${weekend.start} to ${weekend.end}`;

  const standardCandidates: CandidateVenue[] = [];
  const previewPromises: Promise<PitchPreview[]>[] = [];

  for (const c of eligible) {
    const tweak = findTweakForCandidate(c, options.tweaks);
    const customIntro = tweak?.customIntro ||
      resolveConversationIntro(c, weekend, options, options.templates);
    const customBody = tweak?.customBody;

    if (customIntro || customBody) {
      previewPromises.push(
        fetchPitchPreviews(
          {
            backendUrl: options.backendUrl,
            token: options.token,
            venueIds: [c._id],
            templateType: options.templateType,
            targetDates: weekend.label,
            targetWeekend,
            bookingPeriod,
            customBody,
            customIntro,
          },
          fetchFn,
        ),
      );
    } else {
      standardCandidates.push(c);
    }
  }

  if (standardCandidates.length > 0) {
    previewPromises.push(
      fetchPitchPreviews(
        {
          backendUrl: options.backendUrl,
          token: options.token,
          venueIds: standardCandidates.map((c) => c._id),
          templateType: options.templateType,
          targetDates: weekend.label,
          targetWeekend,
          bookingPeriod,
        },
        fetchFn,
      ),
    );
  }

  const previewArrays = await Promise.all(previewPromises);
  const previews = previewArrays.flat();
  // A preview for a venue nobody asked for, or two previews for one venue, leaves no single
  // draft that is the one reviewed; refuse rather than pick one (design 4.15.0).
  const requested = new Set(eligible.map((c) => String(c._id)));
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  const unrequested = new Set<string>();
  for (const p of previews) {
    const id = String(p.venueId);
    if (!requested.has(id)) unrequested.add(id);
    else if (seen.has(id)) duplicated.add(id);
    seen.add(id);
  }
  if (duplicated.size > 0 || unrequested.size > 0) {
    throw new Error(
      `Batch refused: the backend's previews do not match the venues requested` +
        (duplicated.size ? `; more than one draft for: ${[...duplicated].join(", ")}` : "") +
        (unrequested.size ? `; drafts nobody requested for: ${[...unrequested].join(", ")}` : "") +
        `. No draft can be approved until the previews match one-for-one.`,
    );
  }
  const previewByVenueId = new Map(previews.map((p) => [String(p.venueId), p]));

  // The batch preview leaves out a venue it cannot render without saying why. Refuse rather than
  // let a venue disappear from the drafts.
  const missing = eligible.filter((c) => !previewByVenueId.has(String(c._id)));
  if (missing.length > 0) {
    const details = missing.map((c) => {
      const type = resolveVenueTemplateType(c, options.templateType);
      const venue = `  - ${c.name} (${c._id}): type ${type}`;
      if (!isAlreadyPitched(c)) return venue;
      const stage = resolveVenueStage(c);
      return `${venue}, follow-up stage ${stage} (check for an active ${stage} template)`;
    });
    throw new Error(
      `Batch refused: the backend returned no draft for ${missing.length} venue(s):\n` +
        `${details.join("\n")}\nFix the venue or its template, or leave it out with --exclude.`,
    );
  }

  const pitches: PitchEmail[] = [];
  for (const c of eligible) {
    const preview = previewByVenueId.get(String(c._id))!;
    const tweak = findTweakForCandidate(c, options.tweaks);
    const customIntro = tweak?.customIntro ||
      resolveConversationIntro(c, weekend, options, options.templates);
    const customBody = tweak?.customBody;

    pitches.push({
      venueId: c._id,
      venueName: preview.venueName || c.name,
      to: c.email || "",
      secondaryTo: c.secondaryEmail,
      contactName: c.contactName,
      phone: c.phone,
      subject: preview.subject,
      body: htmlToPlainText(preview.body || ""),
      htmlBody: preview.body || "",
      templateType: resolveVenueTemplateType(c, options.templateType),
      templateStage: resolveVenueStage(c, options),
      customIntro,
      customBody,
    });
  }
  return pitches;
}

/**
 * Per-venue verification options for a batch rendered with `tweaks`: a tweaked venue's preview
 * was rendered with its `customIntro`, so its fidelity check must expect that intro rather than
 * the template's own. Similarly, touch-derived conversation openers (call/visit) are forwarded as
 * `customIntro` to the backend renderer, so verification must check against the escaped custom intro
 * rather than unescaped template tokens.
 */
export function verificationOptionsFromTweaks(
  candidates: CandidateVenue[],
  tweaks?: VenueTweak[] | Map<string, VenueTweak>,
  weekend?: TargetWeekend,
  templates: EmailTemplate[] = [],
  options: RenderPitchOptions = {},
): Record<string, RenderPitchOptions> {
  const byVenueId: Record<string, RenderPitchOptions> = {};
  for (const c of candidates) {
    if (!c._id) continue;
    const tweak = findTweakForCandidate(c, tweaks);
    const customIntro = tweak?.customIntro ||
      (weekend ? resolveConversationIntro(c, weekend, options, templates) : undefined);
    if (customIntro) {
      byVenueId[c._id] = { customIntro };
    }
  }
  return byVenueId;
}
