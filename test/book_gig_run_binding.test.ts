// test/book_gig_run_binding.test.ts — each approval binds to what Josh was shown, and a send
// confirms a finished run before reporting it: Gate 1 records only the eligible list the report
// page showed, Gate 2 approves only the review the page shows, and a run whose venues all left
// the eligible list is complete only if each was pitched under this approval.
//
// Design: ~/Dropbox/web-jam-llms/gig-outreach/gig-outreach-design-2026-09-18.md, "Sending the
// April eligible list through both approvals" and "Step 6: Dispatch". Every venue is made up.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { runBookGigCli } from "../src/book-gig/cli.ts";
import { parseTargetWeekend } from "../src/book-gig/parser.ts";
import type { CandidateVenue } from "../src/book-gig/types.ts";
import { FakeOutreachBackend } from "./fixtures/fake_outreach_backend.ts";

const APRIL = "Apr 2-4 2027";
const WEEKEND = parseTargetWeekend(APRIL);
const EDIT = "We just added a Saturday matinee if that suits you better.";

const venue = (n: number): CandidateVenue => ({
  _id: `bd${String(n).padStart(22, "0")}`,
  name: `Binding Fixture Venue ${n}`,
  email: `booking-${n}@example.invalid`,
  city: "Salem",
  usState: "VA",
  venueType: "PubFestivalBrewery",
  contactName: `Contact${n}`,
});

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const originalHome = Deno.env.get("HOME");
  const tempHome = await Deno.makeTempDir();
  const saved = { log: console.log, warn: console.warn, error: console.error };
  try {
    Deno.env.set("HOME", tempHome);
    console.log = console.warn = console.error = () => {};
    return await fn();
  } finally {
    Object.assign(console, saved);
    if (originalHome !== undefined) Deno.env.set("HOME", originalHome);
    else Deno.env.delete("HOME");
    await Deno.remove(tempHome, { recursive: true }).catch(() => {});
  }
}

const cli = (fetchFn: typeof fetch, ...args: string[]) =>
  runBookGigCli([...args, "--no-open"], fetchFn, () => Promise.resolve(false));

function fixture(count = 2) {
  const venues = Array.from({ length: count }, (_, i) => venue(i + 1));
  const backend = new FakeOutreachBackend({ weekend: WEEKEND, candidates: [...venues] });
  const run = (...args: string[]) => cli(backend.fetch, ...args);
  return { venues, backend, run };
}

Deno.test("Gate 1: a venue eligible since the list was shown is shown again, not recorded", async () => {
  await quietly(async () => {
    const { venues, backend, run } = fixture();
    await run(APRIL, "all");
    const late = venue(9);
    backend.candidates = [...venues, late];
    const err = await assertRejects(() => run("--record-gate1", APRIL, "all"));
    assertStringIncludes((err as Error).message, "changed since Josh was shown it (1 added");
    assertEquals(backend.gate1, null, "nothing was recorded");

    await run(APRIL, "all");
    await run("--record-gate1", APRIL, "all");
    assertEquals(backend.gate1!.activeVenueIds!.length, 3);
  });
});

Deno.test("Gate 1: a venue gone from the list since it was shown refuses the record", async () => {
  await quietly(async () => {
    const { venues, backend, run } = fixture();
    await run(APRIL, "all");
    backend.candidates = [venues[0]];
    const err = await assertRejects(() => run("--record-gate1", APRIL, "all"));
    assertStringIncludes((err as Error).message, "1 removed");
    assertEquals(backend.calls("POST", "/outreach/approval/venue-set").length, 0);
  });
});

Deno.test("Gate 1: no shown list, or an unreadable one, records nothing", async () => {
  await quietly(async () => {
    const { backend, run } = fixture();
    const none = await assertRejects(() => run("--record-gate1", APRIL, "all"));
    assertStringIncludes((none as Error).message, "no eligible list has been shown");

    await run(APRIL, "all");
    const failing: typeof fetch = (input, init) =>
      String(input).includes("/outreach/report") && (init?.method ?? "GET") === "GET"
        ? Promise.resolve(new Response("upstream down", { status: 502 }))
        : backend.fetch(input, init);
    const failed = await assertRejects(() => cli(failing, "--record-gate1", APRIL, "all"));
    assertStringIncludes((failed as Error).message, "Cannot read the eligible list shown");
    assertEquals(backend.calls("POST", "/outreach/approval/venue-set").length, 0);
  });
});

Deno.test("Gate 2: a later run that replaced the page's drafts refuses approval of the older review", async () => {
  await quietly(async () => {
    const { venues, backend, run } = fixture();
    await run(APRIL, "all");
    await run("--record-gate1", APRIL, "all");
    await run("--gate2", APRIL, "--tweak-venue", venues[0].name, "--custom-body", EDIT);
    // Discovery shows unedited drafts; the edited review stays in the report's data.
    await run(APRIL, "all");
    const err = await assertRejects(() => run("--record-gate2", APRIL, "--confirm-all"));
    assertStringIncludes((err as Error).message, "does not show the stored review's drafts");
    assertEquals(backend.gate2, null);

    await run("--gate2", APRIL);
    await run("--record-gate2", APRIL, "--confirm-all");
    assert(backend.gate2, "approval recorded once the page shows the review");
  });
});

Deno.test("Gate 2: a review the report could not save is not approvable", async () => {
  await quietly(async () => {
    const { backend, run } = fixture();
    await run(APRIL, "all");
    await run("--record-gate1", APRIL, "all");
    const unsaved: typeof fetch = (input, init) =>
      String(input).includes("/outreach/report") && init?.method === "POST"
        ? Promise.resolve(new Response("disk full", { status: 500 }))
        : backend.fetch(input, init);
    const err = await assertRejects(() => cli(unsaved, "--gate2", APRIL));
    assertStringIncludes((err as Error).message, "could not be saved");
    const approve = await assertRejects(() => run("--record-gate2", APRIL, "--confirm-all"));
    assertStringIncludes((approve as Error).message, "Gate 2 approval refused");
    assertEquals(backend.gate2, null);
  });
});

async function approved(count: number) {
  const f = fixture(count);
  await f.run(APRIL, "all");
  await f.run("--record-gate1", APRIL, "all");
  await f.run("--gate2", APRIL);
  await f.run("--record-gate2", APRIL, "--confirm-all");
  return f;
}

Deno.test("Send: an approved venue that dropped out before send is refused by name", async () => {
  await quietly(async () => {
    const { venues, backend, run } = await approved(1);
    // A reply recorded on the earlier pitch: the backend no longer lists the venue.
    backend.candidates = [];
    backend.outreachRecords = [{
      _id: "earlier-pitch",
      venueId: venues[0]._id,
      status: "replied",
      sentAt: "2026-11-01T12:00:00.000Z",
      targetWeekend: { start: WEEKEND.start, end: WEEKEND.end },
    }];
    const err = await assertRejects(() => run("--send", APRIL, "--confirm-drafts"));
    assertStringIncludes((err as Error).message, "no longer due a pitch");
    assertStringIncludes((err as Error).message, venues[0].name);
    assertEquals(backend.calls("POST", "/outreach/batch/preflight").length, 0);
    assertEquals(backend.delivered.length, 0);
  });
});

Deno.test("Send: a run whose venues were all pitched under this approval finishes", async () => {
  await quietly(async () => {
    const { backend, run } = await approved(2);
    await run("--send", APRIL, "--confirm-drafts");
    assertEquals(backend.delivered.length, 2);
    // The backend stops listing venues just pitched.
    backend.candidates = [];
    const preflights = backend.calls("POST", "/outreach/batch/preflight").length;
    await run("--send", APRIL, "--confirm-drafts");
    assertEquals(backend.calls("POST", "/outreach/batch/preflight").length, preflights);
    assertEquals(backend.delivered.length, 2, "nothing was mailed twice");
  });
});

Deno.test("Send: an unreadable pitch history refuses an empty run instead of reporting it done", async () => {
  await quietly(async () => {
    const { backend, run } = await approved(1);
    backend.candidates = [];
    backend.outreachRecords = "fail";
    const err = await assertRejects(() => run("--send", APRIL, "--confirm-drafts"));
    assertStringIncludes((err as Error).message, "could not be read to confirm the run finished");
    assertEquals(backend.delivered.length, 0);
  });
});
