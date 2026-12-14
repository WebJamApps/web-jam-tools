// test/fixtures/shown_list.ts — serves the weekend report as discovery leaves it: a page whose
// candidate table listed exactly the current eligible venues for the command's weekend and
// location. Gate 1 records only the list Josh was shown, so its tests start from that page.

import { isPitchableCandidate } from "../../src/book-gig/cli.ts";
import { fetchCandidates, filterAndRankCandidates } from "../../src/book-gig/candidates.ts";
import { parseBookGigArgs } from "../../src/book-gig/parser.ts";
import { eligibleListId, emailDraftsId, extractRunDataFromHtml } from "../../src/book-gig/html.ts";

/** A stored report page whose run data records the listed eligible IDs. */
export function shownListReport(ids: string[]): string {
  return `<html><body><script id="book-gig-run-data" type="application/json">${
    JSON.stringify({ shownEligibleIds: ids })
  }</script></body></html>`;
}

/** The eligible IDs discovery would list for `args`. */
async function discoveredIds(fetchFn: typeof fetch, args: string[]): Promise<string[]> {
  const parsed = parseBookGigArgs(args);
  const raw = await fetchCandidates({ weekend: parsed.weekend! }, fetchFn);
  const listed = filterAndRankCandidates(raw, parsed.location!, {
    targetWeekend: parsed.weekend,
  });
  return [...new Set(listed.filter(isPitchableCandidate).map((c) => String(c._id)))];
}

/** Wraps a mock so GET /outreach/report returns the page discovery would have stored for `args`. */
export function withShownList(fetchFn: typeof fetch, args: string[]): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    if (url.includes("/outreach/report") && (!init?.method || init.method === "GET")) {
      return new Response(shownListReport(await discoveredIds(fetchFn, args)), { status: 200 });
    }
    return fetchFn(input, init);
  };
}

/** `args` naming the eligible list ID of the page `withShownList` serves, as discovery printed it. */
export async function namingDiscoveredList(
  fetchFn: typeof fetch,
  args: string[],
): Promise<string[]> {
  if (!parseBookGigArgs(args).weekend) return args;
  return [...args, "--shown-list", eligibleListId(await discoveredIds(fetchFn, args))];
}

/**
 * `args` naming the IDs the stored report shows, as the command that published it printed them:
 * the eligible list for --record-gate1 and the email drafts for a Gate 2 step. An ID the caller
 * already gives is kept, so a test can name a stale one.
 */
export function namingShown(args: string[], reportHtml: string | null | undefined): string[] {
  const data = reportHtml ? extractRunDataFromHtml(reportHtml) : null;
  const out = [...args];
  if (args.includes("--record-gate1") && !args.includes("--shown-list") && data?.shownEligibleIds) {
    out.push("--shown-list", eligibleListId(data.shownEligibleIds));
  }
  const gate2 = args.includes("--record-gate2") || args.includes("--gate2");
  if (gate2 && !args.includes("--shown-drafts") && data?.shownDrafts) {
    out.push(
      "--shown-drafts",
      emailDraftsId(data.shownDrafts, {
        ...data.draftReview,
        reportPublishId: data.reportPublishId,
      }),
    );
  }
  return out;
}
