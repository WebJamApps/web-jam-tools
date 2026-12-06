// test/fixtures/book_gig_preview.ts — the backend's batch preview, for mocked /book-gig runs.
// A venue with no draft refuses the run, so a mock backend has to answer this route.

import { renderPitch } from "../../src/book-gig/pitch.ts";
import type { CandidateVenue, TargetWeekend } from "../../src/book-gig/types.ts";

const WEEKEND: TargetWeekend = {
  start: "2026-10-16",
  end: "2026-10-18",
  rawText: "Oct 16-18 2026",
  label: "October 16–18, 2026",
  year: 2026,
  month: 10,
  days: [16, 17, 18],
};

/** Drafts for the venues a `/outreach/preview` request names, or null for any other request. */
export function previewDrafts(
  requestUrl: string,
  venues: CandidateVenue[],
): Promise<Response> | null {
  if (!requestUrl.includes("/outreach/preview")) return null;
  const ids = (new URL(requestUrl).searchParams.get("venueIds") ?? "").split(",");
  const drafts = venues.filter((v) => ids.includes(v._id)).map((v) => {
    const pitch = renderPitch(v, WEEKEND);
    return {
      venueId: v._id,
      venueName: v.name,
      subject: pitch.subject,
      body: pitch.htmlBody || pitch.body,
    };
  });
  return Promise.resolve(Response.json(drafts));
}
