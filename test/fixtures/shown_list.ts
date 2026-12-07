// test/fixtures/shown_list.ts — serves the weekend report as discovery leaves it: a page whose
// candidate table listed exactly the current eligible venues for the command's weekend and
// location. Gate 1 records only the list Josh was shown, so its tests start from that page.

import { isPitchableCandidate } from "../../src/book-gig/cli.ts";
import { fetchCandidates, filterAndRankCandidates } from "../../src/book-gig/candidates.ts";
import { parseBookGigArgs } from "../../src/book-gig/parser.ts";

/** A stored report page whose run data records the listed eligible IDs. */
export function shownListReport(ids: string[]): string {
  return `<html><body><script id="book-gig-run-data" type="application/json">${
    JSON.stringify({ shownEligibleIds: ids })
  }</script></body></html>`;
}

/** Wraps a mock so GET /outreach/report returns the page discovery would have stored for `args`. */
export function withShownList(fetchFn: typeof fetch, args: string[]): typeof fetch {
  const parsed = parseBookGigArgs(args);
  return async (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    if (url.includes("/outreach/report") && (!init?.method || init.method === "GET")) {
      const raw = await fetchCandidates({ weekend: parsed.weekend! }, fetchFn);
      const listed = filterAndRankCandidates(raw, parsed.location!, {
        targetWeekend: parsed.weekend,
      });
      const ids = [...new Set(listed.filter(isPitchableCandidate).map((c) => String(c._id)))];
      return new Response(shownListReport(ids), { status: 200 });
    }
    return fetchFn(input, init);
  };
}
