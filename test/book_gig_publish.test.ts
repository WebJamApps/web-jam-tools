// test/book_gig_publish.test.ts — Unit tests for publishing outreach HTML reports to web-jam-back

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  fetchOutreachReport,
  formatReportPayload,
  publishAndOpenReport,
  publishOutreachReport,
  WEB_JAM_REPORT_BASE_URL,
  writeScratchReportHtml,
} from "../src/book-gig/publish.ts";
import { DEFAULT_TEMPLATES } from "../src/book-gig/pitch.ts";
import { previewDrafts } from "./fixtures/book_gig_preview.ts";
import { runBookGigCli } from "../src/book-gig/cli.ts";
import {
  eligibleListId,
  emailDraftsId,
  extractRunDataFromHtml,
  renderDarkHtml,
  shownOnPage,
  shownReportLink,
} from "../src/book-gig/html.ts";
import {
  draftFingerprint,
  readStoredDraftReview,
  reviewShownOnPage,
} from "../src/book-gig/run_review.ts";
import type {
  BookGigResult,
  CandidateVenue,
  DraftReview,
  PitchEmail,
  TargetWeekend,
} from "../src/book-gig/types.ts";

const sampleWeekend: TargetWeekend = {
  start: "2026-10-16",
  end: "2026-10-18",
  rawText: "Oct 16-18 2026",
  label: "October 16–18, 2026",
  year: 2026,
  month: 10,
  days: [16, 17, 18],
};

const sampleResult: BookGigResult = {
  mode: "preview",
  weekend: sampleWeekend,
  location: { raw: "Lynchburg, VA", city: "Lynchburg", state: "VA" },
  candidates: [
    {
      _id: "v1",
      name: "The Glass House",
      city: "Lynchburg",
      usState: "VA",
      email: "booking@glasshouse.com",
    },
    {
      _id: "v2",
      name: "Three Roads Brewing",
      city: "Lynchburg",
      usState: "VA",
      email: "music@3roads.com",
    },
  ],
  density: { count: 2, isSparse: false },
  pitches: [],
  batchDispatch: { requested: 2, sent: 2, skipped: [], records: [] },
};

Deno.test("formatReportPayload: formats weekend slug, title, candidate/dispatch counts and metadata", () => {
  const html = "<html><body><h1>Review</h1></body></html>";
  const payload = formatReportPayload(sampleResult, html);

  assertEquals(payload.weekend, "2026-10-16-to-2026-10-18");
  assertEquals(payload.title, "Gig Outreach Review: October 16–18, 2026");
  assertEquals(payload.htmlContent, html);
  assertEquals(payload.candidatesCount, 2);
  assertEquals(payload.dispatchedCount, 2);
  assertEquals(payload.metadata?.mode, "preview");
  assertEquals(payload.metadata?.location, "Lynchburg, VA");
  assert(typeof payload.metadata?.timestamp === "string");
});

Deno.test("formatReportPayload: handles fallback when weekend is undefined (replies mode)", () => {
  const repliesResult: BookGigResult = {
    mode: "replies",
    candidates: [],
    density: { count: 0, isSparse: false },
    pitches: [],
  };

  const payload = formatReportPayload(repliesResult, "<p>Replies</p>");
  assertStringIncludes(payload.weekend, "replies-");
  assertEquals(payload.title, "Gig Outreach Run Report");
  assertEquals(payload.candidatesCount, 0);
  assertEquals(payload.dispatchedCount, 0);
});

Deno.test("publishOutreachReport: successful POST returns canonical URL and status 201", async () => {
  const mockFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url.includes("/outreach/report") && init?.method === "POST") {
      const body = JSON.parse(init.body as string);
      assertEquals(body.weekend, "2026-10-16-to-2026-10-18");
      assertEquals(body.candidatesCount, 2);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            message: "Report saved successfully",
            report: { weekend: body.weekend, _id: "rep123" },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  };

  const res = await publishOutreachReport(
    sampleResult,
    "<html><body>Report</body></html>",
    { backendUrl: "https://mock-backend.web-jam.com", token: "test-token" },
    mockFetch,
  );

  assertEquals(res.success, true);
  assertEquals(res.url, `${WEB_JAM_REPORT_BASE_URL}/2026-10-16-to-2026-10-18`);
  assertEquals(res.weekend, "2026-10-16-to-2026-10-18");
  assertEquals(res.statusCode, 201);
});

Deno.test("publishOutreachReport: handles HTTP error response gracefully without throwing", async () => {
  const mockFetch: typeof fetch = (_input, _init) => {
    return Promise.resolve(
      new Response(JSON.stringify({ message: "Internal server error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );
  };

  const res = await publishOutreachReport(
    sampleResult,
    "<html><body>Report</body></html>",
    { backendUrl: "https://mock-backend.web-jam.com" },
    mockFetch,
  );

  assertEquals(res.success, false);
  assertEquals(res.statusCode, 500);
  assert(res.error?.includes("500"));
});

Deno.test("publishOutreachReport: handles network throw gracefully without throwing", async () => {
  const mockFetch: typeof fetch = (_input, _init) => {
    return Promise.reject(new Error("Network connection refused"));
  };

  const res = await publishOutreachReport(
    sampleResult,
    "<html><body>Report</body></html>",
    { backendUrl: "https://mock-backend.web-jam.com" },
    mockFetch,
  );

  assertEquals(res.success, false);
  assertEquals(res.error, "Network connection refused");
});

Deno.test("fetchOutreachReport: returns the stored HTML on success", async () => {
  const mockFetch: typeof fetch = (input) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    assertStringIncludes(url, "/outreach/report/2026-10-16-to-2026-10-18");
    return Promise.resolve(
      new Response("<html><body>Prior report</body></html>", { status: 200 }),
    );
  };

  const read = await fetchOutreachReport(
    "2026-10-16-to-2026-10-18",
    { backendUrl: "https://mock-backend.web-jam.com" },
    mockFetch,
  );
  assertEquals(read.status, "found");
  assertStringIncludes(read.status === "found" ? read.html : "", "Prior report");
});

Deno.test("fetchOutreachReport: reports none on 404 (no report exists yet)", async () => {
  const mockFetch: typeof fetch = () => Promise.resolve(new Response("Not Found", { status: 404 }));
  const read = await fetchOutreachReport(
    "2026-10-16-to-2026-10-18",
    { backendUrl: "https://mock-backend.web-jam.com" },
    mockFetch,
  );
  assertEquals(read, { status: "none" });
});

Deno.test("fetchOutreachReport: reports failed (not none) on a non-404 HTTP error", async () => {
  const mockFetch: typeof fetch = () =>
    Promise.resolve(new Response("Server Error", { status: 500 }));
  const read = await fetchOutreachReport(
    "2026-10-16-to-2026-10-18",
    { backendUrl: "https://mock-backend.web-jam.com" },
    mockFetch,
  );
  assertEquals(read, { status: "failed", error: "HTTP 500" });
});

Deno.test("fetchOutreachReport: reports failed (never throws) when the fetch itself fails", async () => {
  const mockFetch: typeof fetch = () => Promise.reject(new Error("network down"));
  const read = await fetchOutreachReport(
    "2026-10-16-to-2026-10-18",
    { backendUrl: "https://mock-backend.web-jam.com" },
    mockFetch,
  );
  assertEquals(read, { status: "failed", error: "network down" });
});

Deno.test("publishAndOpenReport: never posts over the stored report when reading it fails", async () => {
  const failedReads: Array<[string, () => Promise<Response>]> = [
    ["HTTP 500", () => Promise.resolve(new Response("Server Error", { status: 500 }))],
    ["network error", () => Promise.reject(new Error("network down"))],
    [
      "no run data",
      () => Promise.resolve(new Response("<html><body>Maintenance</body></html>", { status: 200 })),
    ],
  ];
  for (const [label, readPriorReport] of failedReads) {
    const scratchDir = await Deno.makeTempDir({ prefix: "book_gig_scratch_fail_" });
    try {
      let posted = false;
      const mockFetch: typeof fetch = (input, init) => {
        const url = typeof input === "string" ? input : (input as Request).url;
        if (url.includes("/outreach/report/") && (!init || init.method === "GET")) {
          return readPriorReport();
        }
        if (url.endsWith("/outreach/report") && init?.method === "POST") {
          posted = true;
          return Promise.resolve(
            new Response(JSON.stringify({ message: "Saved" }), { status: 201 }),
          );
        }
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      };

      const { result, htmlPath } = await publishAndOpenReport(
        { ...sampleResult, mode: "send" },
        { backendUrl: "https://mock-backend.web-jam.com", scratchDir, noOpen: true },
        mockFetch,
      );

      assertEquals(posted, false, `${label}: must not POST over a stored report it could not read`);
      assertEquals(result.reportUrl, undefined, label);
      assert(htmlPath !== null, label);
      assertStringIncludes(await Deno.readTextFile(htmlPath!), "The Glass House");
    } finally {
      await Deno.remove(scratchDir, { recursive: true });
    }
  }
});

Deno.test("writeScratchReportHtml: reuses one fixed scratch directory so runs overwrite instead of piling up", async () => {
  const tmpRoot = await Deno.makeTempDir({ prefix: "book_gig_tmpdir_" });
  const originalTmpdir = Deno.env.get("TMPDIR");
  Deno.env.set("TMPDIR", tmpRoot);
  try {
    const first = await writeScratchReportHtml("<html>first</html>", "2026-10-16-to-2026-10-18");
    const second = await writeScratchReportHtml("<html>second</html>", "2026-10-16-to-2026-10-18");
    assertEquals(first, `${tmpRoot}/book-gig-review/book-gig-run-2026-10-16-to-2026-10-18.html`);
    assertEquals(second, first);
    assertEquals(await Deno.readTextFile(second), "<html>second</html>");
  } finally {
    if (originalTmpdir === undefined) Deno.env.delete("TMPDIR");
    else Deno.env.set("TMPDIR", originalTmpdir);
    await Deno.remove(tmpRoot, { recursive: true });
  }
});

Deno.test("publishAndOpenReport: unrecorded pitch warning survives a failed publication", async () => {
  const scratchDir = await Deno.makeTempDir();
  try {
    const skipped = [{
      venueId: "v2",
      venueName: "Three Roads Brewing",
      reason:
        "The mail service accepted this pitch, but its outreach record could not be saved. Check Sent mail before any resend.",
    }];
    let submitted = "";
    const { result, htmlPath } = await publishAndOpenReport(
      {
        ...sampleResult,
        mode: "send",
        batchDispatch: { requested: 2, sent: 1, records: [{ venueId: "v1" }], skipped },
      },
      { scratchDir, noOpen: true },
      (_url, init) => {
        if (init?.method !== "POST") return Promise.resolve(new Response(null, { status: 404 }));
        submitted = JSON.parse(String(init.body)).htmlContent;
        return Promise.resolve(new Response("Report could not be saved.", { status: 500 }));
      },
    );
    assertEquals(result.reportUrl, undefined);
    assert(htmlPath);
    const local = await Deno.readTextFile(htmlPath);
    assertEquals(submitted, local);
    const visible = local.split('<script id="book-gig-run-data"')[0];
    assertStringIncludes(visible, skipped[0].reason);
    assertEquals(extractRunDataFromHtml(local)?.batchDispatch?.skipped, skipped);
  } finally {
    await Deno.remove(scratchDir, { recursive: true });
  }
});

Deno.test("publishAndOpenReport: writes a disposable scratch HTML file (never Dropbox) and includes the Web Report URL", async () => {
  const scratchDir = await Deno.makeTempDir({ prefix: "book_gig_scratch_" });
  try {
    const mockFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/outreach/report/") && (!init || init.method === "GET")) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      if (url.endsWith("/outreach/report") && init?.method === "POST") {
        return Promise.resolve(
          new Response(JSON.stringify({ message: "Created" }), { status: 201 }),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    };

    const { result, htmlPath } = await publishAndOpenReport(
      sampleResult,
      {
        backendUrl: "https://mock-backend.web-jam.com",
        scratchDir,
        noOpen: true,
      },
      mockFetch,
    );

    assertEquals(result.reportUrl, `${WEB_JAM_REPORT_BASE_URL}/2026-10-16-to-2026-10-18`);
    assert(htmlPath !== null);
    assertStringIncludes(htmlPath!, scratchDir);
    assert(!htmlPath!.includes("Dropbox"));

    const scratchContent = await Deno.readTextFile(htmlPath!);
    assertStringIncludes(scratchContent, "The Glass House");
  } finally {
    await Deno.remove(scratchDir, { recursive: true });
  }
});

Deno.test("publishAndOpenReport: a second dispatch batch for the same weekend accumulates into the stored report (#955)", async () => {
  const scratchDir = await Deno.makeTempDir({ prefix: "book_gig_scratch2_" });
  try {
    let storedHtml: string | null = null;

    const mockFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/outreach/report/") && (!init || init.method === "GET")) {
        return Promise.resolve(
          storedHtml === null
            ? new Response("Not Found", { status: 404 })
            : new Response(storedHtml, { status: 200 }),
        );
      }
      if (url.endsWith("/outreach/report") && init?.method === "POST") {
        const body = JSON.parse(init.body as string);
        storedHtml = body.htmlContent;
        return Promise.resolve(
          new Response(JSON.stringify({ message: "Saved" }), { status: 201 }),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    };

    const batch1: BookGigResult = {
      mode: "send",
      weekend: sampleWeekend,
      candidates: [sampleResult.candidates[0]],
      density: { count: 1, isSparse: true },
      pitches: [],
      batchDispatch: {
        requested: 1,
        sent: 1,
        skipped: [],
        records: [{ _id: "outreach-1", venueId: "v1" }],
      },
    };
    const batch2: BookGigResult = {
      mode: "send",
      weekend: sampleWeekend,
      candidates: [sampleResult.candidates[1]],
      density: { count: 1, isSparse: true },
      pitches: [],
      batchDispatch: {
        requested: 1,
        sent: 1,
        skipped: [],
        records: [{ _id: "outreach-2", venueId: "v2" }],
      },
    };

    await publishAndOpenReport(
      batch1,
      { backendUrl: "https://mock-backend.web-jam.com", scratchDir, noOpen: true },
      mockFetch,
    );
    const { result: mergedResult } = await publishAndOpenReport(
      batch2,
      { backendUrl: "https://mock-backend.web-jam.com", scratchDir, noOpen: true },
      mockFetch,
    );

    assertEquals(mergedResult.candidates.length, 2);
    assertEquals(mergedResult.batchDispatch?.requested, 2);
    assertEquals(mergedResult.batchDispatch?.sent, 2);
    assert(storedHtml !== null);
    assertStringIncludes(storedHtml!, "The Glass House");
    assertStringIncludes(storedHtml!, "Three Roads Brewing");

    // Reading the merged result back from the stored report proves accumulation lives
    // in the database, not in a local file.
    const readBack = await fetchOutreachReport(
      "2026-10-16-to-2026-10-18",
      { backendUrl: "https://mock-backend.web-jam.com" },
      mockFetch,
    );
    const readBackHtml = readBack.status === "found" ? readBack.html : "";
    assertStringIncludes(readBackHtml, "The Glass House");
    assertStringIncludes(readBackHtml, "Three Roads Brewing");

    // Publishing an already-stored batch again must not inflate the tally: the stored report
    // keeps the batch history mergeWeekendRuns checks for duplicates (#876).
    const { result: republished } = await publishAndOpenReport(
      batch2,
      { backendUrl: "https://mock-backend.web-jam.com", scratchDir, noOpen: true },
      mockFetch,
    );
    assertEquals(republished.batchDispatch?.requested, 2);
    assertEquals(republished.batchDispatch?.sent, 2);
  } finally {
    await Deno.remove(scratchDir, { recursive: true });
  }
});

Deno.test("runBookGigCli: publishes HTML report and populates result.reportUrl", async () => {
  let reportPublished = false;

  const mockFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    const drafts = previewDrafts(String(url), [{
      _id: "v1",
      name: "The Glass House",
      email: "booking@glasshouse.com",
    }]);
    if (drafts) return drafts;
    if (url.includes("/outreach/candidates")) {
      return Promise.resolve(
        new Response(
          JSON.stringify([
            {
              _id: "v1",
              name: "The Glass House",
              city: "Lynchburg",
              usState: "VA",
              email: "booking@glasshouse.com",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    if (url.includes("/template")) {
      return Promise.resolve(
        new Response(JSON.stringify(DEFAULT_TEMPLATES), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    if (url.includes("/outreach/report/") && init?.method === "GET") {
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    }
    if (url.includes("/outreach/report") && init?.method === "POST") {
      reportPublished = true;
      return Promise.resolve(
        new Response(JSON.stringify({ message: "Created" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  };

  const res = await runBookGigCli(
    ["Oct 16-18 2026", "Lynchburg, VA", "--no-open"],
    mockFetch,
  );

  assertEquals(reportPublished, true);
  assertEquals(
    res.reportUrl,
    `${WEB_JAM_REPORT_BASE_URL}/2026-10-16-to-2026-10-18`,
  );
});

Deno.test("runBookGigCli: falls back cleanly without crashing when publish fails", async () => {
  const mockFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    const drafts = previewDrafts(String(url), [{
      _id: "v1",
      name: "The Glass House",
      email: "booking@glasshouse.com",
    }]);
    if (drafts) return drafts;
    if (url.includes("/outreach/candidates")) {
      return Promise.resolve(
        new Response(
          JSON.stringify([
            {
              _id: "v1",
              name: "The Glass House",
              city: "Lynchburg",
              usState: "VA",
              email: "booking@glasshouse.com",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    if (url.includes("/template")) {
      return Promise.resolve(
        new Response(JSON.stringify(DEFAULT_TEMPLATES), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    if (url.includes("/outreach/report") && init?.method === "POST") {
      return Promise.resolve(
        new Response(JSON.stringify({ message: "Upload failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  };

  const res = await runBookGigCli(
    ["Oct 16-18 2026", "Lynchburg, VA", "--no-open"],
    mockFetch,
  );

  assertEquals(res.reportUrl, undefined);
  assert(res.htmlPath !== undefined);
});

// ---------------------------------------------------------------------------------------------
// Private venue notes stay out of weekend reports (#2122). Every venue here is made up, and each
// private field carries its own PRIVATE- marker.

const MIGRATED_DATE_LINE = "Last verified: 2026-05-01";

const privateFields = {
  notes: `PRIVATE-A phone only </script><script>alert(1)</script>\n${MIGRATED_DATE_LINE}`,
  bookingNotes: "PRIVATE-B",
  contactNotes: "PRIVATE-C",
  priorContactNotes: "PRIVATE-D",
  touches: [{ type: "call", date: "2026-07-20", note: "PRIVATE-E" }],
};

/** A whole venue record, with a gig whose own venue is another whole record. */
const privateVenue = (id: string, extra: Partial<CandidateVenue> = {}): CandidateVenue => ({
  _id: id,
  name: `Fixture Hall ${id}`,
  city: "Salem",
  usState: "VA",
  email: `booking-${id}@example.invalid`,
  contactName: `Contact ${id}`,
  phone: "540-555-0100",
  payAmount: 150,
  ...privateFields,
  lastGig: {
    _id: `gig-${id}`,
    datetime: "2026-02-14T00:00:00.000Z",
    venueId: { _id: id, ...privateFields } as unknown as string,
  },
  ...extra,
});

const draftFor = (id: string): PitchEmail => ({
  venueId: id,
  venueName: `Fixture Hall ${id}`,
  to: `booking-${id}@example.invalid`,
  subject: `Music at Fixture Hall ${id}`,
  body: `Hi ${id}`,
  htmlBody: `<p>Hi ${id}, these notes are part of the email.</p>`,
});

const reviewOf = (ids: string[]): DraftReview => ({
  batchId: "2026-10-16-to-2026-10-18",
  venueApprovalRevision: "rev-1",
  targetWeekend: "2026-10-16 to 2026-10-18",
  targetDates: "Oct 16-18",
  bookingPeriod: "October",
  drafts: ids.map((id) => {
    const { subject, htmlBody } = draftFor(id);
    return {
      venueId: id,
      venueName: `Fixture Hall ${id}`,
      subject,
      htmlBody: htmlBody!,
      fingerprint: draftFingerprint(subject, htmlBody!),
    };
  }),
});

const SENT_BATCH = { candidateIds: ["sent-1", "sent-2"], requested: 2, sent: 1 };

/** A report stored before this change: whole venue records, and `<` left as it is. */
const oldStoredReport = (): string =>
  `<!DOCTYPE html><html><body><script id="book-gig-run-data" type="application/json">\n${
    JSON.stringify({
      candidates: [privateVenue("sent-1"), privateVenue("sent-2")],
      pitches: [{ ...draftFor("sent-1"), venueId: privateVenue("sent-1") }],
      batchDispatch: {
        requested: 2,
        sent: 1,
        skipped: [{
          venueId: privateVenue("sent-2"),
          venueName: "Fixture Hall sent-2",
          reason: "already pitched",
        }],
        records: [{
          _id: "outreach-1",
          venueId: privateVenue("sent-1"),
          venueName: "Fixture Hall sent-1",
          status: "replied",
          messageId: "<message-1@example.invalid>",
          suggestion: { intent: "booking", notes: "REPLY-COMMENT" },
        }],
      },
      draftReview: reviewOf(["sent-1"]),
      batches: [{
        ...SENT_BATCH,
        candidateIds: SENT_BATCH.candidateIds.map((id) => privateVenue(id)),
        skippedVenueIds: [privateVenue("sent-2")],
      }],
    })
  }\n  </script></body></html>`;

/** Publishes `run` over the stored report, returning the POST body and the local browser copy. */
async function publishOver(stored: string | null, run: BookGigResult) {
  const scratchDir = await Deno.makeTempDir({ prefix: "book_gig_private_notes_" });
  let posted = "";
  const mockFetch: typeof fetch = (_input, init) => {
    if (init?.method === "POST") {
      posted = init.body as string;
      return Promise.resolve(new Response("{}", { status: 201 }));
    }
    return Promise.resolve(
      stored === null ? new Response("", { status: 404 }) : new Response(stored, { status: 200 }),
    );
  };
  try {
    const { result, htmlPath } = await publishAndOpenReport(run, {
      backendUrl: "https://mock-backend.web-jam.com",
      scratchDir,
      noOpen: true,
    }, mockFetch);
    const html = JSON.parse(posted).htmlContent as string;
    return { result, posted, html, localCopy: await Deno.readTextFile(htmlPath!) };
  } finally {
    await Deno.remove(scratchDir, { recursive: true });
  }
}

const runDataText = (html: string): string =>
  html.match(/<script id="book-gig-run-data" type="application\/json">\n(.*)\n {2}<\/script>/)![1];

for (const mode of ["send", "gate2", "preview"] as const) {
  Deno.test(`publishAndOpenReport: a combined ${mode} report holds no private venue notes (#2122)`, async () => {
    const venues = [privateVenue("new-1"), privateVenue("new-2")];
    const run: BookGigResult = {
      mode,
      weekend: sampleWeekend,
      location: { raw: "all", allLocations: false },
      candidates: [...venues, privateVenue("held-1", { isExcluded: true })],
      density: { count: 2, isSparse: true },
      pitches: venues.map((v) => draftFor(v._id)),
      ...(mode === "gate2" ? { draftReview: reviewOf(["new-1", "new-2"]) } : {}),
      ...(mode === "send"
        ? {
          batchDispatch: {
            requested: 2,
            sent: 2,
            skipped: [],
            records: venues.map((v) => ({ _id: `outreach-${v._id}`, venueId: v })),
          },
        }
        : {}),
    };
    const { result, posted, html, localCopy } = await publishOver(oldStoredReport(), run);

    // Nothing private in the page, its run data, the local copy or the whole POST body.
    assertEquals(localCopy, html, "the browser opens the page that was published");
    for (const [place, text] of Object.entries({ page: html, post: posted })) {
      for (const marker of ["PRIVATE-", "phone only", "alert(1)", MIGRATED_DATE_LINE]) {
        assertEquals(text.includes(marker), false, `${marker} in the ${place}`);
      }
    }
    assertEquals(runDataText(html).includes("<"), false, "no value can end the data block");
    const allKeys = new Set<string>();
    const data = JSON.parse(runDataText(html), (key, value) => {
      allKeys.add(key);
      return value;
    });
    for (const field of ["bookingNotes", "contactNotes", "priorContactNotes", "touches"]) {
      assertEquals(allKeys.has(field), false, field);
    }
    for (const c of data.candidates) assertEquals("notes" in c, false, c._id);

    // The public facts, the earlier batch and its dispatch record, reply comment included.
    const ids = data.candidates.map((c: CandidateVenue) => c._id);
    for (const id of ["sent-1", "new-1", "new-2", "held-1"]) assert(ids.includes(id), id);
    const fresh = data.candidates.find((c: CandidateVenue) => c._id === "new-1");
    assertEquals(fresh.payAmount, 150);
    assertEquals(fresh.contactName, "Contact new-1");
    assertEquals(fresh.lastGig, { _id: "gig-new-1", datetime: "2026-02-14T00:00:00.000Z" });
    assertEquals(data.batches[0], { ...SENT_BATCH, skippedVenueIds: ["sent-2"] });
    assertEquals(data.batchDispatch.skipped[0], {
      venueId: "sent-2",
      venueName: "Fixture Hall sent-2",
      reason: "already pitched",
    });
    assertEquals(data.batchDispatch.records[0], {
      _id: "outreach-1",
      venueId: "sent-1",
      venueName: "Fixture Hall sent-1",
      status: "replied",
      messageId: "<message-1@example.invalid>",
      suggestion: { intent: "booking", notes: "REPLY-COMMENT" },
    });
    assertEquals(data.batchDispatch.sent, mode === "send" ? 3 : 1);

    // The reviewed emails, word for word.
    assertEquals(data.draftReview, reviewOf(mode === "gate2" ? ["new-1", "new-2"] : ["sent-1"]));
    for (const id of ["sent-1", "new-1", "new-2"]) {
      assertEquals(data.pitches.find((p: PitchEmail) => p.venueId === id), draftFor(id));
    }

    // What the approvals bind to: the eligible list, the fingerprints, the publish and its link.
    assertEquals(data.shownEligibleIds.filter((id: string) => id.startsWith("new-")), [
      "new-1",
      "new-2",
    ]);
    assertEquals(data.shownEligibleIds.includes("held-1"), false);
    assertEquals(data.shownListId, eligibleListId(data.shownEligibleIds));
    const newDrafts = reviewOf(["new-1", "new-2"]).drafts.map(({ venueId, fingerprint }) => ({
      venueId,
      fingerprint,
    }));
    assertEquals(
      data.shownDrafts.filter((d: { venueId: string }) => d.venueId.startsWith("new-")),
      newDrafts,
    );
    assertEquals(data.reportPublishId, JSON.parse(posted).publishToken);
    assertEquals(
      data.shownDraftsId,
      emailDraftsId(data.shownDrafts, {
        ...data.draftReview,
        reportPublishId: data.reportPublishId,
      }),
    );
    // The command prints the same IDs and link from its own copy of the run.
    const { shownListId, shownDraftsId } = shownOnPage(result);
    assertEquals([shownListId, shownDraftsId], [data.shownListId, data.shownDraftsId]);
    assertEquals(
      shownReportLink(result),
      `${WEB_JAM_REPORT_BASE_URL}/2026-10-16-to-2026-10-18?list=${data.shownListId}` +
        `&drafts=${data.shownDraftsId}&v=${data.reportPublishId}`,
    );
  });
}

Deno.test("renderDarkHtml: the first report of a weekend holds no private venue notes (#2122)", async () => {
  const { posted, html } = await publishOver(null, {
    ...sampleResult,
    mode: "preview",
    batchDispatch: undefined,
    candidates: [privateVenue("new-1"), privateVenue("held-1", { isExcluded: true })],
  });
  assertEquals(posted.includes("PRIVATE-"), false);
  assertEquals(posted.includes(MIGRATED_DATE_LINE), false);
  assertEquals(extractRunDataFromHtml(html)?.shownEligibleIds, ["new-1"]);
});

Deno.test("renderDarkHtml: eligible and excluded venues are in separately labelled sections (#2122)", () => {
  const section = (html: string, title: string) =>
    html.split('<section class="section-block"').find((part) => part.includes(title)) ?? "";
  const eligible = privateVenue("new-1");
  // Outside the target area, and eligible because Josh named it.
  const chosenOutside = privateVenue("far-1", { city: "Asheville", usState: "NC" });
  const held = privateVenue("held-1", {
    isExcluded: true,
    exclusionReason: "out-of-state",
    statusBadge: "Out of State",
  });
  const page = (candidates: CandidateVenue[]) =>
    renderDarkHtml({ ...sampleResult, batchDispatch: undefined, candidates });

  const html = page([held, eligible, chosenOutside]);
  const eligibleSection = section(html, "📊 Eligible Candidates");
  const excludedSection = section(html, "⛔ Excluded / On-Hold Venues");
  assertStringIncludes(eligibleSection, 'id="candidates-table"');
  assertStringIncludes(eligibleSection, eligibleListId(["new-1", "far-1"]));
  const rowIds = (part: string) =>
    [...part.matchAll(/<tr data-venue-id="([^"]*)">/g)].map((m) => m[1]);
  assertEquals(rowIds(eligibleSection), ["new-1", "far-1"]);
  assertEquals(rowIds(excludedSection), ["held-1"]);
  assertStringIncludes(excludedSection, "Out of State");

  assertEquals(page([eligible]).includes("Excluded / On-Hold Venues"), false);
  assertStringIncludes(
    section(page([held]), "📊 Eligible Candidates"),
    "No venues found matching criteria",
  );
});

Deno.test("renderDarkHtml: a status is built from public facts, never from text in a label's place (#2122)", () => {
  const html = renderDarkHtml({
    ...sampleResult,
    batchDispatch: undefined,
    candidates: [
      privateVenue("v1", {
        isExcluded: true,
        statusBadge: "PRIVATE-F owner asked for May 2027",
        exclusionReason: "PRIVATE-G",
        resumeBooking: "2999-01-01T00:00:00.000Z",
        reason: { spacingNote: "PRIVATE-H", statusBadge: "New PRIVATE-I" },
      }),
      privateVenue("v2", { reason: { spacingNote: "clear — nearest gig ~3.5 mo away" } }),
      privateVenue("v3", { isExcluded: true, statusBadge: "[Gig Spacing: Nov 20 Show]" }),
      // A whole record where a date belongs is not a date.
      privateVenue("v4", { lastPitchDate: privateFields as unknown as string }),
    ],
  });
  assertEquals(html.includes("PRIVATE-"), false);
  assertStringIncludes(html, "Don&#039;t contact until 1 Jan 2999 (resumeBooking)");
  assertStringIncludes(html, "Sending — nearest gig ~3.5 mo away");
  assertStringIncludes(html, "[Gig Spacing: Nov 20 Show]");
});

Deno.test("renderDarkHtml: escapes text in the page and round-trips it in the run data (#2122)", () => {
  const name = `O'Malley's </script><img src=x onerror="alert(1)"> & Sons`;
  const pitch = { ...draftFor("v1"), venueName: name, customIntro: "</script><b>Hi</b>" };
  const html = renderDarkHtml({
    ...sampleResult,
    batchDispatch: undefined,
    candidates: [{ _id: "v1", name, email: "a@example.invalid" }],
    pitches: [pitch],
  });
  assertEquals(html.includes("<img"), false);
  // The run data, the sorting link and the sorting script, each with its own end tag.
  assertEquals(html.match(/<script/g)?.length, 3);
  assertEquals(html.match(/<\/script>/g)?.length, 3);
  const data = extractRunDataFromHtml(html);
  assertEquals(data?.candidates?.[0].name, name);
  assertEquals(data?.pitches, [pitch]);
});

Deno.test("renderDarkHtml: a reply comment is kept, and a campaign's venue notes are not (#2122)", () => {
  const campaign = {
    _id: "c1",
    venueId: privateVenue("v1") as unknown as string,
    venueName: "Fixture Hall v1",
    status: "replied",
    replySnippet: "We would love to host you!",
    suggestion: { intent: "booking", action: "Reply", notes: "REPLY-COMMENT" },
  };
  const html = renderDarkHtml({
    ...sampleResult,
    mode: "replies",
    batchDispatch: undefined,
    candidates: [],
    repliesTracking: { pendingReplies: [campaign], campaigns: [campaign] },
  });
  assertStringIncludes(html, "<strong>Notes:</strong> REPLY-COMMENT");
  assertStringIncludes(html, "We would love to host you!");
  assertEquals(html.includes("PRIVATE-"), false);
});

Deno.test("publishAndOpenReport: a dispatch record keeps its whole history (#2122)", async () => {
  // Every field web-jam-back stores, with the latest editor not the sender.
  const sent = {
    _id: "outreach-new-1",
    __v: 0,
    created_at: "2026-07-20T14:00:01.000Z",
    updated_at: "2026-07-20T14:00:01.000Z",
    venueId: "new-1",
    templateUsed: "cold",
    targetDates: "Oct 16-18",
    targetWeekend: { start: "2026-10-16T00:00:00.000Z", end: "2026-10-18T00:00:00.000Z" },
    bookingPeriod: "October",
    sentAt: "2026-07-20T14:00:00.000Z",
    sentBy: "sending-agent",
    lastModifiedBy: "later-editor",
    status: "sent",
    messageId: "<message-new-1@example.invalid>",
    repliedAt: null,
    replyKind: null,
    suggestion: null,
    followUps: [],
    step: 1,
    nextTouchDue: null,
  };
  const replied = {
    ...sent,
    _id: "outreach-new-2",
    __v: 3,
    venueId: "new-2",
    status: "booked",
    outcomeAt: "2026-07-29T14:00:00.000Z",
    outcomeBy: "booking-editor",
    bookedDate: "2026-10-17T00:00:00.000Z",
    gmailThreadId: "thread-2",
    repliedAt: "2026-07-28T14:00:00.000Z",
    replySnippet: "We would love to host you!",
    suggestion: {
      sentiment: "positive",
      proposedBookingStatus: "booked",
      proposedInterested: true,
      rationale: "They offered a date",
      model: "reply-model",
      reviewed: true,
    },
    followUps: [{ sentAt: "2026-07-25T14:00:00.000Z", type: "call", eventId: "event-2", step: 2 }],
  };
  const legacy = { ...sent, _id: "outreach-new-3", venueId: "new-3", followUps: null };
  const records = [sent, replied, legacy];
  const batchDispatch = {
    requested: 3,
    sent: 3,
    skipped: [],
    // As stored, but with private venue fields on the record and in its venue's place.
    records: records.map((r) => ({ ...r, ...privateFields, venueId: privateVenue(r.venueId) })),
  };
  const run: BookGigResult = {
    ...sampleResult,
    candidates: records.map((r) => privateVenue(r.venueId)),
    batchDispatch,
  };
  const discovery: BookGigResult = { ...run, mode: "preview", batchDispatch: undefined };
  const oldReport = `<script id="book-gig-run-data" type="application/json">${
    JSON.stringify({ candidates: run.candidates, pitches: [], batchDispatch }).replaceAll(
      "</",
      "<\\/",
    )
  }</script>`;

  const freshSend = (await publishOver(null, { ...run, mode: "send" })).html;
  for (
    const [report, html] of Object.entries({
      "a fresh send": freshSend,
      "a discovery run over that send": (await publishOver(freshSend, discovery)).html,
      "a discovery run over an older report": (await publishOver(oldReport, discovery)).html,
    })
  ) {
    assertEquals(JSON.parse(runDataText(html)).batchDispatch.records, records, report);
    assertEquals(html.includes("PRIVATE-"), false, report);
  }
});

Deno.test("readStoredDraftReview: a damaged stored review is refused, also after a merge (#2122)", async () => {
  const review = reviewOf(["v1"]);
  const [draft] = review.drafts;
  const { fingerprint: _, ...unsigned } = draft;
  // A report showing the one valid draft's email card, so only the review itself can refuse it.
  const page = (draftReview: unknown) =>
    `<script id="book-gig-run-data" type="application/json">${
      JSON.stringify({
        candidates: [{ _id: "v1", name: draft.venueName }],
        pitches: [draftFor("v1")],
        shownDrafts: [{ venueId: "v1", fingerprint: draft.fingerprint }],
        draftReview,
      }).replaceAll("</", "<\\/")
    }</script>`;
  const read = (html: string) =>
    readStoredDraftReview(
      sampleWeekend,
      { backendUrl: "https://mock-backend.web-jam.com" },
      () => Promise.resolve(new Response(html, { status: 200 })),
    );
  const discovery: BookGigResult = { ...sampleResult, batchDispatch: undefined };

  const intact = await read(page(review));
  assert(intact.status === "found");
  assertEquals(intact.review, review);
  assertEquals(reviewShownOnPage(intact), true);
  const merged = await read((await publishOver(page(review), discovery)).html);
  assert(merged.status === "found");
  assertEquals(merged.review, review);

  const damaged: Record<string, unknown> = {
    "an empty draft beside a valid one": { ...review, drafts: [draft, null] },
    "text beside a valid draft": { ...review, drafts: [draft, "PRIVATE-A"] },
    "a list beside a valid draft": { ...review, drafts: [draft, [draft]] },
    "a venue record beside a valid draft": { ...review, drafts: [draft, privateVenue("v2")] },
    "a draft with no fingerprint": { ...review, drafts: [draft, unsigned] },
    "a venue record in a draft's ID": {
      ...review,
      drafts: [{ ...draft, venueId: privateVenue("v1") }],
    },
    "drafts that are not a list": { ...review, drafts: "gone" },
    "a review that is a list": [review],
  };
  for (const [damage, draftReview] of Object.entries(damaged)) {
    const stored = page(draftReview);
    const { html } = await publishOver(stored, discovery);
    assertEquals(html.includes("PRIVATE-"), false, damage);
    for (const report of [stored, html]) {
      assertEquals(
        await read(report),
        { status: "failed", error: "the stored review is incomplete" },
        damage,
      );
    }
  }
});
