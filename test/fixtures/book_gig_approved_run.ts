// test/fixtures/book_gig_approved_run.ts — the approval routes a mocked /book-gig send needs.
// A send dispatches the run the current Gate 1 approval names with the drafts Gate 2 approved,
// so a mock backend answers the Gate 1 lookup (with the revision and run list), records and
// returns Gate 2, and stores the weekend report the review is kept in between invocations.

import { DEFAULT_TEMPLATES } from "../../src/book-gig/pitch.ts";
import { runBookGigCli } from "../../src/book-gig/cli.ts";

export const RUN_REVISION = "rev-1";

/** A route handler for the approval and report routes, or null for any other request. */
export function approvedRunRoutes(
  runIds: string[],
  reportPosts: Record<string, unknown>[] = [],
  batchId = "2026-10-16-to-2026-10-18",
) {
  let report: string | null = null;
  let gate2: Record<string, unknown> | null = null;
  const json = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));
  return (url: string, init?: RequestInit): Promise<Response> | null => {
    if (url.endsWith("/template")) return json(DEFAULT_TEMPLATES);
    const post = init?.method === "POST";
    if (url.includes("/outreach/approval/venue-set")) {
      return json({
        batchId,
        venueIds: runIds,
        activeVenueIds: runIds,
        revision: RUN_REVISION,
        approver: "Josh",
      });
    }
    if (url.includes("/outreach/approval/draft-fingerprints")) {
      if (post) {
        gate2 = { ...JSON.parse(String(init.body)), revision: "gate2-rev-1" };
        return json(gate2, 201);
      }
      return gate2 ? json(gate2) : Promise.resolve(new Response("not found", { status: 404 }));
    }
    if (url.includes("/outreach/report")) {
      if (post) {
        const body = JSON.parse(String(init.body));
        reportPosts.push(body);
        report = body.htmlContent;
        return json({ success: true, url: "https://web-jam.com/report/1" });
      }
      return Promise.resolve(
        report === null ? new Response("not found", { status: 404 }) : new Response(report),
      );
    }
    return null;
  };
}

/**
 * Josh reads the run's drafts in one invocation and approves them all in the next, naming the
 * email drafts ID the first one printed.
 */
export async function approveRun(fetchFn: typeof fetch, weekend = "Oct 16-18 2026") {
  const quiet = { log: console.log, warn: console.warn };
  const printed: string[] = [];
  console.log = (...args: unknown[]) => printed.push(args.map(String).join(" "));
  console.warn = () => {};
  try {
    const opener = () => Promise.resolve(false);
    await runBookGigCli(["--gate2", weekend, "--no-open"], fetchFn, opener);
    const shown = printed.join("\n").match(/Email drafts ID shown: (\w+)/)?.[1] ?? "none-printed";
    await runBookGigCli(
      ["--record-gate2", weekend, "--confirm-all", "--shown-drafts", shown, "--no-open"],
      fetchFn,
      opener,
    );
  } finally {
    Object.assign(console, quiet);
  }
}
