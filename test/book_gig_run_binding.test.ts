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
import type {
  BookGigResult,
  CandidateVenue,
  OutreachCampaignRecord,
} from "../src/book-gig/types.ts";
import {
  eligibleListId,
  emailDraftsId,
  extractRunDataFromHtml,
  shownOnPage,
  shownReportLink,
} from "../src/book-gig/html.ts";
import { type Gate1Run, venuesNotPitchedSinceApproval } from "../src/book-gig/run_review.ts";
import { publishAndOpenReport } from "../src/book-gig/publish.ts";
import { FakeOutreachBackend } from "./fixtures/fake_outreach_backend.ts";
import { namingShown } from "./fixtures/shown_list.ts";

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
  const run = (...args: string[]) => cli(backend.fetch, ...namingShown(args, backend.report));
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
    const none = await assertRejects(() =>
      run("--record-gate1", APRIL, "all", "--shown-list", "0123456789ab")
    );
    assertStringIncludes((none as Error).message, "no eligible list has been shown");

    await run(APRIL, "all");
    const failing: typeof fetch = (input, init) =>
      String(input).includes("/outreach/report") && (init?.method ?? "GET") === "GET"
        ? Promise.resolve(new Response("upstream down", { status: 502 }))
        : backend.fetch(input, init);
    const failed = await assertRejects(() =>
      cli(failing, "--record-gate1", APRIL, "all", "--shown-list", "0123456789ab")
    );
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

/** The IDs the stored report shows, as the command that published it printed them. */
function shownIds(backend: FakeOutreachBackend): { list: string; drafts: string } {
  const data = extractRunDataFromHtml(backend.report!)!;
  return {
    list: eligibleListId(data.shownEligibleIds!),
    drafts: emailDraftsId(data.shownDrafts!, {
      ...data.draftReview,
      reportPublishId: data.reportPublishId,
    }),
  };
}

Deno.test("Gate 1: an approval names the list Josh was shown and refuses once the report is replaced", async () => {
  await quietly(async () => {
    const { venues, backend, run } = fixture();
    await run(APRIL, "all");
    const seen = shownIds(backend).list;
    assertStringIncludes(backend.report!, `Eligible list ID: <code>${seen}</code>`);

    const unnamed = await assertRejects(() => cli(backend.fetch, "--record-gate1", APRIL, "all"));
    assertStringIncludes((unnamed as Error).message, "name the eligible list ID Josh was shown");

    // Another invocation publishes a revised list while Josh is still reading the first one.
    backend.candidates = [...venues, venue(9)];
    await run(APRIL, "all");
    const replaced = shownIds(backend).list;
    assert(replaced !== seen);
    const err = await assertRejects(() =>
      run("--record-gate1", APRIL, "all", "--shown-list", seen)
    );
    assertStringIncludes(
      (err as Error).message,
      `Josh was shown eligible list ${seen}, but the weekend's report now shows list ${replaced}`,
    );
    assertEquals(backend.calls("POST", "/outreach/approval/venue-set").length, 0);

    await run("--record-gate1", APRIL, "all", "--shown-list", replaced);
    assertEquals(backend.gate1!.activeVenueIds!.length, 3);
  });
});

/** Gate 1 recorded for every venue, then a Gate 2 review published with the first venue edited. */
async function reviewedWithEdit() {
  const { venues, backend, run } = fixture();
  await run(APRIL, "all");
  await run("--record-gate1", APRIL, "all");
  const tweak = (body: string) => ["--tweak-venue", venues[0].name, "--custom-body", body];
  await run("--gate2", APRIL, ...tweak(EDIT));
  return { backend, run, tweak };
}

Deno.test("Gate 2: copy approval names the drafts Josh was shown and refuses a newer edit under the same revision", async () => {
  await quietly(async () => {
    const { backend, run, tweak } = await reviewedWithEdit();
    const seen = shownIds(backend).drafts;
    assertStringIncludes(backend.report!, `Email drafts ID: <code>${seen}</code>`);

    // Another review publishes a different edit under the same Gate 1 revision; its page agrees
    // with its stored review, so only the ID Josh was shown tells the two apart.
    const other = "A different edit Josh has not read.";
    await run("--gate2", APRIL, ...tweak(other));
    const replaced = shownIds(backend).drafts;
    assert(replaced !== seen);

    const unnamed = await assertRejects(() =>
      cli(backend.fetch, "--record-gate2", APRIL, "--confirm-all")
    );
    assertStringIncludes((unnamed as Error).message, "name the email drafts ID Josh was shown");
    const err = await assertRejects(() =>
      run("--record-gate2", APRIL, "--confirm-all", "--shown-drafts", seen)
    );
    assertStringIncludes(
      (err as Error).message,
      `Josh was shown email drafts ${seen}, but the weekend's report now shows drafts ${replaced}`,
    );
    assertEquals(backend.gate2, null);

    await run(
      "--record-gate2",
      APRIL,
      "--confirm-all",
      "--shown-drafts",
      replaced,
    );
    assert(backend.gate2, "approval recorded for the drafts Josh was shown");
  });
});

Deno.test("Gate 2: a drafts ID shown for an earlier Gate 1 revision refuses a later one with identical copy", async () => {
  await quietly(async () => {
    const { backend, run } = fixture();
    await run(APRIL, "all");
    await run("--record-gate1", APRIL, "all");
    await run("--gate2", APRIL);
    const earlier = shownIds(backend).drafts;
    const earlierRevision = backend.gate1!.revision;

    // Gate 1 is recorded again for the same venues; the copy renders exactly as before.
    await run(APRIL, "all");
    await run("--record-gate1", APRIL, "all");
    assert(backend.gate1!.revision !== earlierRevision, "a new Gate 1 revision");
    await run("--gate2", APRIL);
    const current = shownIds(backend).drafts;
    assert(current !== earlier, "the same copy under a new revision shows a new ID");

    const err = await assertRejects(() =>
      run("--record-gate2", APRIL, "--confirm-all", "--shown-drafts", earlier)
    );
    assertStringIncludes(
      (err as Error).message,
      `Josh was shown email drafts ${earlier}, but the weekend's report now shows drafts ${current}`,
    );
    assertEquals(backend.gate2, null);

    await run("--record-gate2", APRIL, "--confirm-all", "--shown-drafts", current);
    assert(backend.gate2, "approval recorded for the ID shown for this revision");
  });
});

Deno.test("The report link carries the shown IDs and a token for its publish alone", () => {
  const result = {
    mode: "preview",
    candidates: [venue(1)],
    pitches: [],
    reportUrl: "https://www.web-jam.com/outreach/report/2027-04-02-to-2027-04-04",
    reportPublishId: "p1",
  } as unknown as BookGigResult;
  const { shownListId, shownDraftsId } = shownOnPage(result);
  assertEquals(
    shownReportLink(result),
    `${result.reportUrl}?list=${shownListId}&drafts=${shownDraftsId}&v=p1`,
  );
  assertEquals(shownReportLink({ ...result, reportPublishId: undefined }), null);
  assertEquals(eligibleListId(["b", "a"]), eligibleListId(["a", "b"]));
  assert(eligibleListId(["a"]) !== eligibleListId(["a", "b"]));
});

Deno.test("Report link: a link printed before a replacement opens a replaced page, never another run's copy", async () => {
  // A cache stands in for a browser or shared cache: it keeps a page only when the server lets
  // it (a 200 with a public max-age), and every later visit to that URL gets the kept page.
  const backend = new FakeOutreachBackend({ weekend: WEEKEND, candidates: [venue(1), venue(2)] });
  const cache = new Map<string, { status: number; html: string }>();
  const open = async (link: string) => {
    const kept = cache.get(link);
    if (kept) return kept;
    const res = await backend.fetch(link);
    const page = { status: res.status, html: await res.text() };
    if (res.headers.get("Cache-Control")?.startsWith("public")) cache.set(link, page);
    return page;
  };
  const shownDraftsOn = (html: string) =>
    html.match(/Email drafts ID: <code>([0-9a-f]+)<\/code>/)?.[1];
  const publish = async (body: string) => {
    const result = {
      mode: "gate2",
      weekend: WEEKEND,
      candidates: [venue(1)],
      density: { count: 1, isSparse: true },
      pitches: [{ venueId: venue(1)._id, venueName: venue(1).name, subject: "Apr 2-4", body }],
      _alreadyConsolidated: true,
    } as unknown as BookGigResult;
    const { result: published } = await publishAndOpenReport(
      result,
      { noOpen: true, backendUrl: "https://backend.invalid", token: "t" },
      backend.fetch,
    );
    const link = shownReportLink(published)!;
    assert(link, "a published report prints a link");
    assertEquals(new URL(link).searchParams.get("v"), backend.reportPublishToken);
    return { link, drafts: shownOnPage(published).shownDraftsId };
  };

  await quietly(async () => {
    const first = await publish("Copy Josh reads first.");
    const replaced = await publish("Copy another run published.");

    // The first visit to the earlier link comes after the replacement: it says so, and shows no
    // drafts or drafts ID at all, nor is the refusal kept for a later visit.
    const stale = await open(first.link);
    assertEquals(stale.status, 410);
    assertStringIncludes(stale.html, "replaced");
    assertEquals(shownDraftsOn(stale.html), undefined);
    assert(!cache.has(first.link));
    assertEquals(shownDraftsOn((await open(replaced.link)).html), replaced.drafts);

    // Republishing the first copy prints a new link and a new drafts ID; the earlier link still
    // opens the replaced page.
    const republished = await publish("Copy Josh reads first.");
    assert(republished.drafts !== first.drafts, "a republish of the same copy shows a new ID");
    assertEquals((await open(first.link)).status, 410);
    assertEquals(shownDraftsOn((await open(republished.link)).html), republished.drafts);
  });
});

Deno.test("Gate 2: a drafts ID printed before a replacement never approves the same copy republished", async () => {
  await quietly(async () => {
    const { backend, run, tweak } = await reviewedWithEdit();
    const original = shownIds(backend).drafts;

    // Another review replaces the page, then the original copy is published again under the same
    // Gate 1 revision.
    await run("--gate2", APRIL, ...tweak("An intervening edit Josh has not read."));
    await run("--gate2", APRIL, ...tweak(EDIT));
    const republished = shownIds(backend).drafts;
    assert(republished !== original, "the republished page shows a new drafts ID");

    const err = await assertRejects(() =>
      run("--record-gate2", APRIL, "--confirm-all", "--shown-drafts", original)
    );
    assertStringIncludes(
      (err as Error).message,
      `Josh was shown email drafts ${original}, but the weekend's report now shows drafts ${republished}`,
    );
    assertEquals(backend.gate2, null);

    await run("--record-gate2", APRIL, "--confirm-all", "--shown-drafts", republished);
    assert(backend.gate2, "approval recorded for the ID printed with the current page");
  });
});

const gate1Run = (approvedAt: unknown, id = venue(1)._id) =>
  ({
    revision: "r1",
    record: { venueApprovals: [{ venueId: id, approvedAt }] },
  }) as unknown as Gate1Run;
const pitch = (sentAt: unknown, start: string, end: string) =>
  ({
    venueId: venue(1)._id,
    status: "sent",
    sentAt,
    targetWeekend: { start, end },
  }) as unknown as OutreachCampaignRecord;
const APPROVED = "2026-12-01T12:00:00.000Z";
const AFTER = "2026-12-02T12:00:00.000Z";

Deno.test("Completion check: the backend's timestamp and overlap rules decide a finished run", () => {
  const id = venue(1)._id;
  const inWeekend = pitch(AFTER, WEEKEND.start, WEEKEND.end);
  assertEquals(venuesNotPitchedSinceApproval(gate1Run(APPROVED), [id], [inWeekend], WEEKEND), []);
  // Venue IDs match regardless of case, as the backend's history lookup does.
  assertEquals(
    venuesNotPitchedSinceApproval(gate1Run(APPROVED, id.toUpperCase()), [id], [inWeekend], WEEKEND),
    [],
  );

  // An unknown approval time is never the Unix epoch: an earlier pitch does not finish the run.
  for (const unknown of [null, undefined, "not a date", {}]) {
    const early = pitch("2026-11-01T12:00:00.000Z", WEEKEND.start, WEEKEND.end);
    assertEquals(venuesNotPitchedSinceApproval(gate1Run(unknown), [id], [early], WEEKEND), [id]);
  }

  // A range starting later on the day the weekend ends does not overlap, as on the server.
  const sameDayLater = pitch(AFTER, `${WEEKEND.end}T18:00:00.000Z`, `${WEEKEND.end}T23:00:00.000Z`);
  assertEquals(venuesNotPitchedSinceApproval(gate1Run(APPROVED), [id], [sameDayLater], WEEKEND), [
    id,
  ]);
  // One ending earlier on the day the weekend starts overlaps only at its start instant.
  const endsAtStart = pitch(AFTER, "2027-03-30", WEEKEND.start);
  assertEquals(venuesNotPitchedSinceApproval(gate1Run(APPROVED), [id], [endsAtStart], WEEKEND), []);
  const endsBefore = pitch(AFTER, "2027-03-30", "2027-04-01T23:59:59.000Z");
  assertEquals(venuesNotPitchedSinceApproval(gate1Run(APPROVED), [id], [endsBefore], WEEKEND), [
    id,
  ]);

  // An unreadable pitch time is left out of the newest pitch, not treated as epoch.
  const unreadable = pitch("garbage", WEEKEND.start, WEEKEND.end);
  assertEquals(
    venuesNotPitchedSinceApproval(gate1Run(APPROVED), [id], [unreadable, inWeekend], WEEKEND),
    [],
  );
  assertEquals(venuesNotPitchedSinceApproval(gate1Run(APPROVED), [id], [unreadable], WEEKEND), [
    id,
  ]);
});
