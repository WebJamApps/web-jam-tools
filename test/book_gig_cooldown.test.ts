// test/book_gig_cooldown.test.ts — Unit tests for book-gig seasonal cooldown holds (web-jam-tools#878)

import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { parseBookGigArgs } from "../src/book-gig/parser.ts";
import {
  executeClearVenueHold,
  executeVenueHold,
  type HoldVenueRecord,
  parseBookedThroughDate,
  parseHoldField,
  parseResumeBookingDate,
  resolveHoldVenue,
} from "../src/book-gig/cooldown.ts";
import { fetchCandidates, identifyCandidateBadge } from "../src/book-gig/candidates.ts";
import { runBookGigCli } from "../src/book-gig/cli.ts";

// -----------------------------------------------------------------------------
// 1. Argument Parsing Tests
// -----------------------------------------------------------------------------

Deno.test("parseBookGigArgs: parses --hold and --until flags", () => {
  const parsed = parseBookGigArgs(["--hold", "Tequila's", "--until", "2027-01-01"]);
  assertEquals(parsed.mode, "hold");
  assertEquals(parsed.holdVenue, "Tequila's");
  assertEquals(parsed.holdUntil, "2027-01-01");
  assertEquals(parsed.bookedThrough, undefined);
});

Deno.test("parseBookGigArgs: parses --venue and --booked-through flags", () => {
  const parsed = parseBookGigArgs([
    "--venue",
    "Olde Salem Brewing",
    "--booked-through",
    "2026-12-31",
  ]);
  assertEquals(parsed.mode, "hold");
  assertEquals(parsed.holdVenue, "Olde Salem Brewing");
  assertEquals(parsed.holdUntil, undefined);
  assertEquals(parsed.bookedThrough, "2026-12-31");
});

Deno.test("parseBookGigArgs: parses both --until and --booked-through flags", () => {
  const parsed = parseBookGigArgs([
    "--hold",
    "Olde Salem Brewing",
    "--until",
    "2027-01-01",
    "--booked-through",
    "2026-12-31",
  ]);
  assertEquals(parsed.mode, "hold");
  assertEquals(parsed.holdVenue, "Olde Salem Brewing");
  assertEquals(parsed.holdUntil, "2027-01-01");
  assertEquals(parsed.bookedThrough, "2026-12-31");
});

Deno.test("parseBookGigArgs: parses positional venue with --booked-through flag", () => {
  const parsed = parseBookGigArgs(["--booked-through", "2026-12-31", "Olde Salem Brewing"]);
  assertEquals(parsed.mode, "hold");
  assertEquals(parsed.holdVenue, "Olde Salem Brewing");
  assertEquals(parsed.holdUntil, undefined);
  assertEquals(parsed.bookedThrough, "2026-12-31");
});

Deno.test("parseBookGigArgs: parses --hold and --resume with equals syntax", () => {
  const parsed = parseBookGigArgs(["--hold=64b123456789", "--resume=2027-01-01"]);
  assertEquals(parsed.mode, "hold");
  assertEquals(parsed.holdVenue, "64b123456789");
  assertEquals(parsed.holdUntil, "2027-01-01");
});

Deno.test("parseBookGigArgs: parses --resume before --hold", () => {
  const parsed = parseBookGigArgs(["--resume", "2027-01-01", "--hold", "The Spot on Kirk"]);
  assertEquals(parsed.mode, "hold");
  assertEquals(parsed.holdVenue, "The Spot on Kirk");
  assertEquals(parsed.holdUntil, "2027-01-01");
});

Deno.test("parseBookGigArgs: parses positional venue with --until flag", () => {
  const parsed = parseBookGigArgs(["--until", "2027-01-01", "Tequila's"]);
  assertEquals(parsed.mode, "hold");
  assertEquals(parsed.holdVenue, "Tequila's");
  assertEquals(parsed.holdUntil, "2027-01-01");
});

Deno.test("parseBookGigArgs: parses --hold without until as hold mode", () => {
  const parsed = parseBookGigArgs(["--hold", "Tequila's"]);
  assertEquals(parsed.mode, "hold");
  assertEquals(parsed.holdVenue, "Tequila's");
  assertEquals(parsed.holdUntil, undefined);
  assertEquals(parsed.bookedThrough, undefined);
});

// -----------------------------------------------------------------------------
// 2. Date Parsing Tests
// -----------------------------------------------------------------------------

Deno.test("parseResumeBookingDate: formats UTC midnight string", () => {
  const res = parseResumeBookingDate("2027-01-01");
  assertEquals(res, "2027-01-01T00:00:00.000Z");
});

Deno.test("parseBookedThroughDate: formats UTC end-of-day string", () => {
  const res = parseBookedThroughDate("2026-12-31");
  assertEquals(res, "2026-12-31T23:59:59.999Z");
});

Deno.test("parseResumeBookingDate & parseBookedThroughDate: handles leap year boundary correctly", () => {
  // Leap day in leap year 2028
  const res1 = parseResumeBookingDate("2028-02-29");
  assertEquals(res1, "2028-02-29T00:00:00.000Z");

  const res2 = parseBookedThroughDate("2028-02-29");
  assertEquals(res2, "2028-02-29T23:59:59.999Z");
});

Deno.test("parseResumeBookingDate & parseBookedThroughDate: throws on invalid calendar dates", () => {
  assertThrows(() => parseResumeBookingDate(""), Error, "Missing required resume date");
  assertThrows(
    () => parseBookedThroughDate(""),
    Error,
    "Missing required date for --booked-through",
  );
  assertThrows(() => parseResumeBookingDate("someday-in-summer"), Error, "Invalid date format");
  assertThrows(() => parseBookedThroughDate("someday-in-summer"), Error, "Invalid date format");
  assertThrows(() => parseResumeBookingDate("2027-02-29"), Error, "Invalid calendar date"); // 2027 is not leap year
  assertThrows(() => parseBookedThroughDate("2027-02-29"), Error, "Invalid calendar date");
  assertThrows(() => parseResumeBookingDate("2027-13-01"), Error, "Month must be 1-12");
  assertThrows(() => parseBookedThroughDate("2027-13-01"), Error, "Month must be 1-12");
  assertThrows(() => parseResumeBookingDate("2027-04-31"), Error, "Invalid calendar date"); // April has 30 days
  assertThrows(() => parseBookedThroughDate("2027-04-31"), Error, "Invalid calendar date");
});

// -----------------------------------------------------------------------------
// 3. resolveHoldVenue Tests
// -----------------------------------------------------------------------------

const mockVenues: HoldVenueRecord[] = [
  { _id: "v-spot", name: "The Spot on Kirk", city: "Roanoke", usState: "VA" },
  { _id: "v-tequila-grill", name: "Tequila's Mexican Grill", city: "Roanoke", usState: "VA" },
  { _id: "v-olde-salem", name: "Olde Salem Brewing Company", city: "Salem", usState: "VA" },
  { _id: "v-chateau", name: "Château Morrisette Winery", city: "Floyd", usState: "VA" },
];

Deno.test("resolveHoldVenue: resolves exact ID match", () => {
  const res = resolveHoldVenue("v-spot", mockVenues);
  assertEquals(res.success, true);
  if (res.success) {
    assertEquals(res.venue._id, "v-spot");
    assertEquals(res.venue.name, "The Spot on Kirk");
  }
});

Deno.test("resolveHoldVenue: resolves exact name match case-insensitively", () => {
  const res = resolveHoldVenue("the spot on kirk", mockVenues);
  assertEquals(res.success, true);
  if (res.success) {
    assertEquals(res.venue._id, "v-spot");
  }
});

Deno.test("resolveHoldVenue: resolves normalized name match (accents / punctuation)", () => {
  // Château vs Chateau
  const res = resolveHoldVenue("Chateau Morrisette Winery", mockVenues);
  assertEquals(res.success, true);
  if (res.success) {
    assertEquals(res.venue._id, "v-chateau");
  }
});

Deno.test("resolveHoldVenue: rejects substring matches like 'Spot' or 'Tequila' and reports available candidates", () => {
  // "Spot" is a substring of "The Spot on Kirk" but not exact match -> must reject and report candidate
  const res1 = resolveHoldVenue("Spot", mockVenues);
  assertEquals(res1.success, false);
  if (!res1.success) {
    assertStringIncludes(res1.error, 'Venue "Spot" not found by exact ID or name');
    assertEquals(res1.candidates?.length, 1);
    assertEquals(res1.candidates?.[0]._id, "v-spot");
  }

  // "Tequila" is a substring of "Tequila's Mexican Grill" but not exact match -> must reject and report candidate
  const res2 = resolveHoldVenue("Tequila", mockVenues);
  assertEquals(res2.success, false);
  if (!res2.success) {
    assertStringIncludes(res2.error, 'Venue "Tequila" not found by exact ID or name');
    assertEquals(res2.candidates?.length, 1);
    assertEquals(res2.candidates?.[0]._id, "v-tequila-grill");
  }
});

Deno.test("resolveHoldVenue: rejects reverse string containment (query contains venue name)", () => {
  // If query is longer and contains venue name: "The Spot on Kirk with extra words" does NOT match
  const res = resolveHoldVenue("The Spot on Kirk with extra words", mockVenues);
  assertEquals(res.success, false);
  if (!res.success) {
    assertStringIncludes(res.error, "not found in venue database");
  }
});

Deno.test("resolveHoldVenue: reports ambiguous match when multiple venues have the same exact normalized name", () => {
  const ambiguousVenues: HoldVenueRecord[] = [
    { _id: "v1", name: "Tequila's Mexican Grill", city: "Roanoke", usState: "VA" },
    { _id: "v2", name: "Tequila's Mexican Grill", city: "Lynchburg", usState: "VA" },
  ];
  const res = resolveHoldVenue("Tequila's Mexican Grill", ambiguousVenues);
  assertEquals(res.success, false);
  if (!res.success) {
    assertStringIncludes(res.error, "Ambiguous venue query");
    assertEquals(res.candidates?.length, 2);
  }
});

Deno.test("resolveHoldVenue: reports error on unknown venue without candidates", () => {
  const res = resolveHoldVenue("Nonexistent Music Hall", mockVenues);
  assertEquals(res.success, false);
  if (!res.success) {
    assertStringIncludes(res.error, 'Venue "Nonexistent Music Hall" not found in venue database.');
    assertEquals(res.candidates, undefined);
  }
});

// -----------------------------------------------------------------------------
// 4. executeVenueHold Tests
// -----------------------------------------------------------------------------

Deno.test("executeVenueHold: dispatches PATCH with only resumeBooking when untilDate is provided", async () => {
  const calls: { url: string; method: string; body?: unknown }[] = [];

  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    const bodyStr = init?.body ? String(init.body) : undefined;
    const body = bodyStr ? JSON.parse(bodyStr) : undefined;
    calls.push({ url: u, method, body });

    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    if (u.includes("/venue/v-tequila-grill") && method === "PATCH") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            _id: "v-tequila-grill",
            name: "Tequila's Mexican Grill",
            resumeBooking: "2027-01-01T00:00:00.000Z",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  const result = await executeVenueHold(
    "Tequila's Mexican Grill",
    { untilDate: "2027-01-01" },
    { backendUrl: "https://mock.api", token: "test-token" },
    mockFetch,
  );

  assertEquals(result.venueId, "v-tequila-grill");
  assertEquals(result.venueName, "Tequila's Mexican Grill");
  assertEquals(result.resumeBooking, "2027-01-01T00:00:00.000Z");
  assertEquals(result.bookedThrough, undefined);
  assertEquals(result.eligibleDate, "2027-01-01");

  const patchCall = calls.find((c) => c.method === "PATCH");
  assertEquals(Boolean(patchCall), true);
  assertEquals(patchCall?.url, "https://mock.api/venue/v-tequila-grill");
  assertEquals(patchCall?.body, {
    resumeBooking: "2027-01-01T00:00:00.000Z",
  });
});

Deno.test("executeVenueHold: dispatches PATCH with only bookedThrough when bookedThroughDate is provided", async () => {
  const calls: { url: string; method: string; body?: unknown }[] = [];

  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    const bodyStr = init?.body ? String(init.body) : undefined;
    const body = bodyStr ? JSON.parse(bodyStr) : undefined;
    calls.push({ url: u, method, body });

    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    if (u.includes("/venue/v-olde-salem") && method === "PATCH") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            _id: "v-olde-salem",
            name: "Olde Salem Brewing Company",
            bookedThrough: "2026-12-31T23:59:59.999Z",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  const result = await executeVenueHold(
    "Olde Salem Brewing Company",
    { bookedThroughDate: "2026-12-31" },
    { backendUrl: "https://mock.api", token: "test-token" },
    mockFetch,
  );

  assertEquals(result.venueId, "v-olde-salem");
  assertEquals(result.venueName, "Olde Salem Brewing Company");
  assertEquals(result.resumeBooking, undefined);
  assertEquals(result.bookedThrough, "2026-12-31T23:59:59.999Z");

  const patchCall = calls.find((c) => c.method === "PATCH");
  assertEquals(Boolean(patchCall), true);
  assertEquals(patchCall?.url, "https://mock.api/venue/v-olde-salem");
  assertEquals(patchCall?.body, {
    bookedThrough: "2026-12-31T23:59:59.999Z",
  });
});

Deno.test("executeVenueHold: dispatches PATCH with both fields when both dates are provided", async () => {
  const calls: { url: string; method: string; body?: unknown }[] = [];

  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    const bodyStr = init?.body ? String(init.body) : undefined;
    const body = bodyStr ? JSON.parse(bodyStr) : undefined;
    calls.push({ url: u, method, body });

    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    if (u.includes("/venue/v-olde-salem") && method === "PATCH") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            _id: "v-olde-salem",
            name: "Olde Salem Brewing Company",
            resumeBooking: "2027-01-01T00:00:00.000Z",
            bookedThrough: "2026-12-31T23:59:59.999Z",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  const result = await executeVenueHold(
    "Olde Salem Brewing Company",
    { untilDate: "2027-01-01", bookedThroughDate: "2026-12-31" },
    { backendUrl: "https://mock.api", token: "test-token" },
    mockFetch,
  );

  assertEquals(result.venueId, "v-olde-salem");
  assertEquals(result.resumeBooking, "2027-01-01T00:00:00.000Z");
  assertEquals(result.bookedThrough, "2026-12-31T23:59:59.999Z");
  assertEquals(result.eligibleDate, "2027-01-01");

  const patchCall = calls.find((c) => c.method === "PATCH");
  assertEquals(patchCall?.body, {
    resumeBooking: "2027-01-01T00:00:00.000Z",
    bookedThrough: "2026-12-31T23:59:59.999Z",
  });
});

Deno.test("executeVenueHold: throws error on substring query, preventing unconfirmed silent mutation", async () => {
  const calls: { url: string; method: string }[] = [];
  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    calls.push({ url: u, method });
    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  await assertRejects(
    async () => {
      await executeVenueHold(
        "Spot",
        { untilDate: "2027-01-01" },
        { backendUrl: "https://mock.api", token: "test-token" },
        mockFetch,
      );
    },
    Error,
    "The Spot on Kirk",
  );

  const patchCalls = calls.filter((c) => c.method === "PATCH");
  assertEquals(patchCalls.length, 0);
});

Deno.test("executeVenueHold: throws error when no dates are provided", async () => {
  await assertRejects(
    async () => {
      await executeVenueHold("v-spot", {});
    },
    Error,
    "Missing required date for venue hold",
  );
});

Deno.test("executeVenueHold: throws error on ambiguous venue", async () => {
  const ambiguousVenues: HoldVenueRecord[] = [
    { _id: "v1", name: "Tequila's Mexican Grill", city: "Roanoke", usState: "VA" },
    { _id: "v2", name: "Tequila's Mexican Grill", city: "Salem", usState: "VA" },
  ];

  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(ambiguousVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  await assertRejects(
    async () => {
      await executeVenueHold(
        "Tequila's Mexican Grill",
        { untilDate: "2027-01-01" },
        { backendUrl: "https://mock.api", token: "test-token" },
        mockFetch,
      );
    },
    Error,
    "Ambiguous venue query",
  );
});

Deno.test("executeVenueHold: throws error on unknown venue", async () => {
  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  await assertRejects(
    async () => {
      await executeVenueHold(
        "Unknown Venue",
        { untilDate: "2027-01-01" },
        { backendUrl: "https://mock.api", token: "test-token" },
        mockFetch,
      );
    },
    Error,
    'Venue "Unknown Venue" not found',
  );
});

Deno.test("executeVenueHold: throws error when PATCH fails", async () => {
  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    if (u.includes("/venue/v-spot") && method === "PATCH") {
      return Promise.resolve(
        new Response("Internal Server Error", {
          status: 500,
          headers: { "Content-Type": "text/plain" },
        }),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  await assertRejects(
    async () => {
      await executeVenueHold(
        "v-spot",
        { untilDate: "2027-01-01" },
        { backendUrl: "https://mock.api", token: "test-token" },
        mockFetch,
      );
    },
    Error,
    "Failed to update venue v-spot: HTTP 500",
  );
});

// -----------------------------------------------------------------------------
// 5. runBookGigCli Tests in Hold Mode
// -----------------------------------------------------------------------------

Deno.test("runBookGigCli: executes --hold mode with --until successfully", async () => {
  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    if (u.includes("/venue/v-tequila-grill") && method === "PATCH") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            _id: "v-tequila-grill",
            name: "Tequila's Mexican Grill",
            resumeBooking: "2027-01-01T00:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  const res = await runBookGigCli(
    ["--hold", "Tequila's Mexican Grill", "--until", "2027-01-01"],
    mockFetch,
  );
  assertEquals(res.mode, "hold");
  assertEquals(res.holdResult?.venueId, "v-tequila-grill");
  assertEquals(res.holdResult?.venueName, "Tequila's Mexican Grill");
  assertEquals(res.holdResult?.resumeBooking, "2027-01-01T00:00:00.000Z");
  assertEquals(res.holdResult?.bookedThrough, undefined);
  assertEquals(res.holdResult?.eligibleDate, "2027-01-01");
});

Deno.test("runBookGigCli: executes --venue with --booked-through successfully", async () => {
  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    if (u.includes("/venue/v-olde-salem") && method === "PATCH") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            _id: "v-olde-salem",
            name: "Olde Salem Brewing Company",
            bookedThrough: "2026-12-31T23:59:59.999Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  const res = await runBookGigCli(
    ["--venue", "Olde Salem Brewing Company", "--booked-through", "2026-12-31"],
    mockFetch,
  );
  assertEquals(res.mode, "hold");
  assertEquals(res.holdResult?.venueId, "v-olde-salem");
  assertEquals(res.holdResult?.venueName, "Olde Salem Brewing Company");
  assertEquals(res.holdResult?.resumeBooking, undefined);
  assertEquals(res.holdResult?.bookedThrough, "2026-12-31T23:59:59.999Z");
});

Deno.test("runBookGigCli: executes with both --until and --booked-through", async () => {
  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    if (u.includes("/venue/v-olde-salem") && method === "PATCH") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            _id: "v-olde-salem",
            name: "Olde Salem Brewing Company",
            resumeBooking: "2027-01-01T00:00:00.000Z",
            bookedThrough: "2026-12-31T23:59:59.999Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  const res = await runBookGigCli(
    [
      "--hold",
      "Olde Salem Brewing Company",
      "--until",
      "2027-01-01",
      "--booked-through",
      "2026-12-31",
    ],
    mockFetch,
  );
  assertEquals(res.mode, "hold");
  assertEquals(res.holdResult?.venueId, "v-olde-salem");
  assertEquals(res.holdResult?.resumeBooking, "2027-01-01T00:00:00.000Z");
  assertEquals(res.holdResult?.bookedThrough, "2026-12-31T23:59:59.999Z");
});

Deno.test("runBookGigCli: handles --hold with missing resume date", async () => {
  const mockFetch: typeof fetch = () => Promise.resolve(new Response("[]", { status: 200 }));
  await assertRejects(
    async () => {
      await runBookGigCli(["--hold", "Tequila's"], mockFetch);
    },
    Error,
    "Missing resume date for --hold",
  );
});

Deno.test("runBookGigCli: handles --until with missing venue identifier", async () => {
  const mockFetch: typeof fetch = () => Promise.resolve(new Response("[]", { status: 200 }));
  await assertRejects(
    async () => {
      await runBookGigCli(["--until", "2027-01-01"], mockFetch);
    },
    Error,
    "Missing venue identifier for --hold",
  );
});

// -----------------------------------------------------------------------------
// 6. --clear-hold Parsing, Field Validation, and Execution Tests (#990)
// -----------------------------------------------------------------------------

Deno.test("parseBookGigArgs: parses --clear-hold and --field flags", () => {
  const parsed1 = parseBookGigArgs([
    "--clear-hold",
    "Martin's Downtown Bar & Grill",
    "--field",
    "resumeBooking",
  ]);
  assertEquals(parsed1.mode, "clear-hold");
  assertEquals(parsed1.holdVenue, "Martin's Downtown Bar & Grill");
  assertEquals(parsed1.clearHoldField, "resumeBooking");

  const parsed2 = parseBookGigArgs([
    "--clear-hold=v-olde-salem",
    "--field=bookedThrough",
  ]);
  assertEquals(parsed2.mode, "clear-hold");
  assertEquals(parsed2.holdVenue, "v-olde-salem");
  assertEquals(parsed2.clearHoldField, "bookedThrough");

  const parsed3 = parseBookGigArgs([
    "--clear-hold",
    "--venue",
    "The Spot on Kirk",
    "--field",
    "resumeBooking",
  ]);
  assertEquals(parsed3.mode, "clear-hold");
  assertEquals(parsed3.holdVenue, "The Spot on Kirk");
  assertEquals(parsed3.clearHoldField, "resumeBooking");
});

Deno.test("parseHoldField: accepts resumeBooking or bookedThrough and rejects invalid/missing fields (#990)", () => {
  assertEquals(parseHoldField("resumeBooking"), "resumeBooking");
  assertEquals(parseHoldField("bookedThrough"), "bookedThrough");
  assertThrows(() => parseHoldField(undefined), Error, "Missing required --field");
  assertThrows(() => parseHoldField(""), Error, "Missing required --field");
  assertThrows(() => parseHoldField("invalidField"), Error, 'Invalid hold field "invalidField"');
});

Deno.test("executeClearVenueHold & runBookGigCli: Outcome 1 — clears field via PATCH and venue re-fetches eligible (#990)", async () => {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const storedVenue: HoldVenueRecord & { email: string; city: string; usState: string } = {
    _id: "v-martins",
    name: "Martin's Downtown Bar & Grill",
    city: "Roanoke",
    usState: "VA",
    email: "booking@martins.com",
    resumeBooking: "2027-01-01T00:00:00.000Z",
    bookedThrough: "2026-12-31T23:59:59.999Z",
  };
  let eligibleInBackend = false;

  const mockFetch: typeof fetch = (url, init) => {
    const u = String(url);
    const method = init?.method || "GET";
    const bodyStr = init?.body ? String(init.body) : undefined;
    const body = bodyStr ? JSON.parse(bodyStr) : undefined;
    calls.push({ url: u, method, body });

    if (u.includes("/outreach/candidates") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(eligibleInBackend ? [storedVenue] : []), { status: 200 }),
      );
    }
    if (u.includes("/outreach?status=") && method === "GET") {
      return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
    }
    if (u.includes("/venue/v-martins") && method === "PATCH") {
      if (body && "resumeBooking" in body) {
        storedVenue.resumeBooking = body.resumeBooking;
        eligibleInBackend = true;
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ...storedVenue }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    if (u.includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify([storedVenue]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  const weekend = {
    start: "2027-01-08",
    end: "2027-01-10",
    rawText: "Jan 8-10 2027",
    label: "January 8–10, 2027",
    year: 2027,
    month: 1,
    days: [8, 9, 10],
  };

  // Keep the hold active for both reads so only the PATCH can clear it.
  const refDate = new Date("2026-09-13T12:00:00Z");
  const fetchAtRefDate = async () => {
    const now = Date.now;
    try {
      Date.now = () => refDate.getTime();
      return await fetchCandidates(
        { weekend, backendUrl: "https://mock.api", token: "t" },
        mockFetch,
      );
    } finally {
      Date.now = now;
    }
  };

  // Before clearing: venue is excluded with resumeBooking message
  const before = await fetchAtRefDate();
  assertEquals(before.length, 1);
  assertEquals(before[0].isExcluded, true);
  assertEquals(
    identifyCandidateBadge(before[0], refDate, weekend).badge,
    "Don't contact until 1 Jan 2027 (resumeBooking)",
  );

  // Clear resumeBooking via CLI
  const cliRes = await runBookGigCli(
    ["--clear-hold", "Martin's Downtown Bar & Grill", "--field", "resumeBooking"],
    mockFetch,
  );
  assertEquals(cliRes.mode, "clear-hold");
  assertEquals(cliRes.clearHoldResult?.venueId, "v-martins");
  assertEquals(cliRes.clearHoldResult?.clearedField, "resumeBooking");
  assertEquals(cliRes.clearHoldResult?.previousValue, "2027-01-01T00:00:00.000Z");

  const patchCall = calls.find((c) => c.method === "PATCH");
  assertEquals(patchCall?.url.endsWith("/venue/v-martins"), true);
  assertEquals(patchCall?.body, { resumeBooking: null });

  // After clearing: venue re-fetches eligible without the resumeBooking exclusion
  const after = await fetchAtRefDate();
  assertEquals(after.length, 1);
  assertEquals(after[0].isExcluded, false);
  assertEquals(identifyCandidateBadge(after[0], refDate, weekend).isExcluded, false);
});

Deno.test("executeClearVenueHold: Outcome 2 — refuses when venue cannot be found by name or id (#990)", async () => {
  const calls: { method: string }[] = [];
  const mockFetch: typeof fetch = (url, init) => {
    const method = init?.method || "GET";
    calls.push({ method });
    if (String(url).includes("/venue") && method === "GET") {
      return Promise.resolve(
        new Response(JSON.stringify(mockVenues), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  };

  await assertRejects(
    async () => {
      await executeClearVenueHold(
        "Missing Tavern",
        "bookedThrough",
        { backendUrl: "https://mock.api", token: "test-token" },
        mockFetch,
      );
    },
    Error,
    'Venue "Missing Tavern" not found',
  );
  assertEquals(calls.filter((c) => c.method === "PATCH").length, 0);
});

Deno.test("executeClearVenueHold: Outcome 3 — refuses when PATCH fails (non-2xx, network error, unparseable response) (#990)", async () => {
  const makeGetOkThenPatch = (patchHandler: () => Promise<Response>): typeof fetch => {
    return (url, init) => {
      const u = String(url);
      const method = init?.method || "GET";
      if (u.includes("/venue") && method === "GET") {
        return Promise.resolve(
          new Response(JSON.stringify(mockVenues), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (u.includes("/venue/v-spot") && method === "PATCH") {
        return patchHandler();
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
  };

  // (a) Non-2xx response
  await assertRejects(
    async () => {
      await executeClearVenueHold(
        "v-spot",
        "resumeBooking",
        { backendUrl: "https://mock.api", token: "test-token" },
        makeGetOkThenPatch(() => Promise.resolve(new Response("Server Error", { status: 500 }))),
      );
    },
    Error,
    "Failed to clear resumeBooking on venue v-spot: HTTP 500",
  );

  // (b) Network error
  await assertRejects(
    async () => {
      await executeClearVenueHold(
        "v-spot",
        "bookedThrough",
        { backendUrl: "https://mock.api", token: "test-token" },
        makeGetOkThenPatch(() => Promise.reject(new Error("ECONNRESET"))),
      );
    },
    Error,
    "ECONNRESET",
  );

  // (c) Unparseable response on HTTP 200
  await assertRejects(
    async () => {
      await executeClearVenueHold(
        "v-spot",
        "resumeBooking",
        { backendUrl: "https://mock.api", token: "test-token" },
        makeGetOkThenPatch(() => Promise.resolve(new Response("not-valid-json", { status: 200 }))),
      );
    },
    Error,
    "unparseable response",
  );
});

Deno.test("runBookGigCli: refuses --clear-hold without venue or without --field (#990)", async () => {
  const mockFetch: typeof fetch = () => Promise.resolve(new Response("[]", { status: 200 }));

  await assertRejects(
    async () => {
      await runBookGigCli(["--clear-hold", "--field", "resumeBooking"], mockFetch);
    },
    Error,
    "Missing venue identifier for --clear-hold",
  );

  await assertRejects(
    async () => {
      await runBookGigCli(["--clear-hold", "The Spot on Kirk"], mockFetch);
    },
    Error,
    "Missing required --field for --clear-hold",
  );
});
