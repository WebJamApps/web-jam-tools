// test/book_gig_april_run.test.ts — the April 2–4, 2027 eligible list carried through both
// approvals, one separate /book-gig invocation per step, against a stateful fake backend.
//
// Design: ~/Dropbox/web-jam-llms/gig-outreach/gig-outreach-design-2026-09-18.md, "Sending the
// April eligible list through both approvals", "What proves the blocker fixed". The counts are
// the dated example's: 211 historically approved venues (193 silent twice-pitched venues and 18
// that since replied, declined or filled), plus 15 eligible first pitches, 13 of them newly
// mined. The expected run is exactly the 208 eligible IDs. Every venue and address is made up.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { runBookGigCli } from "../src/book-gig/cli.ts";
import { BatchDispatchError, dispatchBatchOutreach } from "../src/book-gig/outreach_api.ts";
import { extractRunDataFromHtml } from "../src/book-gig/html.ts";
import { parseBookGigArgs, parseTargetWeekend } from "../src/book-gig/parser.ts";
import { prepareApprovedSend } from "../src/book-gig/run_steps.ts";
import type { CandidateVenue, Gate1ApprovalRecord } from "../src/book-gig/types.ts";
import { CC, FakeOutreachBackend } from "./fixtures/fake_outreach_backend.ts";
import { namingShown } from "./fixtures/shown_list.ts";

const APRIL = "Apr 2-4 2027";
const WEEKEND = parseTargetWeekend(APRIL);
const EXPLICIT = "2027-04-02 to 2027-04-04";
const OLD_APPROVAL = "2026-10-20T12:00:00.000Z";
const FIRST_PITCH = "Friday, October 23";
const EDITED_BODY = "We just added a Saturday matinee if that suits you better.";

const id = (prefix: string, n: number) => `${prefix}${String(n).padStart(22 - prefix.length, "0")}`;
const venue = (vid: string, n: number, extra: Partial<CandidateVenue> = {}): CandidateVenue => ({
  _id: vid,
  name: `Fixture Venue ${vid.slice(0, 2)} ${n}`,
  email: `booking-${vid}@example.invalid`,
  city: "Salem",
  usState: "VA",
  venueType: "PubFestivalBrewery",
  contactName: `Contact${n}`,
  ...extra,
});

/** Each third follow-up is returning, upcoming or cold, so every follow-up stage is drafted. */
function followUp(n: number): CandidateVenue {
  const relation = n % 3 === 0
    ? { reason: { lastGigDate: "2026-01-10" } }
    : n % 3 === 1
    ? { nextGig: { datetime: "2027-06-19T23:00:00.000Z" } }
    : {};
  return venue(id("fu", n), n, { lastPitchDate: "2026-11-01T12:00:00.000Z", ...relation });
}

interface AprilFixture {
  backend: FakeOutreachBackend;
  followUps: CandidateVenue[];
  mined: CandidateVenue[];
  otherFirst: CandidateVenue[];
  dropped: CandidateVenue[];
}

function aprilFixture(sendsPerCall?: number): AprilFixture {
  const followUps = Array.from({ length: 193 }, (_, i) => followUp(i + 1));
  const mined = Array.from(
    { length: 13 },
    (_, i) => venue(id("mn", i + 1), i + 1, { notes: "mined" }),
  );
  const otherFirst = [venue(id("fp", 1), 1), venue(id("fp", 2), 2)];
  // Replied, declined or filled: the backend still lists them, held back, with no draft due.
  const dropped = Array.from({ length: 18 }, (_, i) =>
    venue(id("dr", i + 1), i + 1, {
      lastPitchDate: "2026-11-01T12:00:00.000Z",
      isExcluded: true,
      exclusionReason: "direct-chat",
    }));
  const history = [...followUps, ...dropped].map((v) => v._id);
  const storedGate1: Gate1ApprovalRecord = {
    batchId: "2027-04-02-to-2027-04-04",
    weekend: "2027-04-02-to-2027-04-04",
    venueIds: history,
    activeVenueIds: history,
    venueApprovals: history.map((venueId) => ({ venueId, approvedAt: OLD_APPROVAL })),
    revision: "gate1-rev-old",
    approver: "Josh",
  };
  const firstPitchDates = Object.fromEntries(followUps.map((v) => [v._id, FIRST_PITCH]));
  const backend = new FakeOutreachBackend({
    weekend: WEEKEND,
    // One follow-up is listed twice: the total counts distinct venue IDs.
    candidates: [...followUps, followUps[0], ...mined, ...otherFirst, ...dropped],
    firstPitchDates,
    storedGate1,
    sendsPerCall,
  });
  return { backend, followUps, mined, otherFirst, dropped };
}

async function withIsolatedHome<T>(fn: () => Promise<T>): Promise<T> {
  const originalHome = Deno.env.get("HOME");
  const tempHome = await Deno.makeTempDir();
  const quiet = { log: console.log, warn: console.warn, error: console.error };
  try {
    Deno.env.set("HOME", tempHome);
    console.log = console.warn = console.error = () => {};
    return await fn();
  } finally {
    Object.assign(console, quiet);
    if (originalHome !== undefined) Deno.env.set("HOME", originalHome);
    else Deno.env.delete("HOME");
    await Deno.remove(tempHome, { recursive: true }).catch(() => {});
  }
}

const run = (f: AprilFixture, ...args: string[]) =>
  runBookGigCli(
    [...namingShown(args, f.backend.report), "--no-open"],
    f.backend.fetch,
    () => Promise.resolve(false),
  );

const storedReview = (f: AprilFixture) => extractRunDataFromHtml(f.backend.report!)!.draftReview!;
const edited = (f: AprilFixture) => f.followUps[4];

/** Discovery, Gate 1, review, one edited follow-up and approval of all, each its own invocation. */
async function approveApril(f: AprilFixture) {
  await run(f, APRIL, "all");
  await run(f, "--record-gate1", APRIL, "all");
  await run(f, "--gate2", APRIL);
  await run(f, "--gate2", APRIL, "--tweak-venue", edited(f).name, "--custom-body", EDITED_BODY);
  await run(f, "--record-gate2", APRIL, "--confirm-all");
}

Deno.test("April run: discovery counts exactly the 208 distinct eligible venues", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    const result = await run(f, APRIL, "all");
    const eligible = result.candidates.filter((c) => c.email && !c.isExcluded);
    assertEquals(eligible.length, 208);
    assertEquals(new Set(eligible.map((c) => c._id)).size, 208);
  });
});

Deno.test("April run: Gate 1 approves the 208, renews the 193 and leaves the 18 in the history", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    await run(f, APRIL, "all");
    await run(f, "--record-gate1", APRIL, "all");
    const posted = f.backend.calls("POST", "/outreach/approval/venue-set")[0].body!;
    const run208 = [...f.followUps, ...f.mined, ...f.otherFirst].map((v) => v._id);
    assertEquals(new Set(posted.activeVenueIds as string[]), new Set(run208));
    assertEquals((posted.activeVenueIds as string[]).length, 208);
    assertEquals(
      new Set(posted.reapproveVenueIds as string[]),
      new Set(f.followUps.map((v) => v._id)),
    );
    assertEquals((posted.venueIds as string[]).length, 211 + 15);
    assertEquals(posted.expectedRevision, "gate1-rev-old");

    const times = new Map(f.backend.gate1!.venueApprovals!.map((a) => [a.venueId, a.approvedAt]));
    for (const v of f.dropped) {
      assertEquals(times.get(v._id), OLD_APPROVAL, `${v.name} was renewed`);
    }
    for (const v of f.followUps) assert(times.get(v._id) !== OLD_APPROVAL, `${v.name} not renewed`);
  });
});

Deno.test("April run: the review drafts exactly the run with relationship follow-ups, dates and label", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    await run(f, APRIL, "all");
    await run(f, "--record-gate1", APRIL, "all");
    await run(f, "--gate2", APRIL);
    const review = storedReview(f);
    assertEquals(review.drafts.length, 208);
    assertEquals(review.venueApprovalRevision, f.backend.gate1!.revision);
    assertEquals(review.targetWeekend, EXPLICIT);
    assertEquals(review.targetDates, WEEKEND.label);
    const droppedIds = new Set(f.dropped.map((v) => v._id));
    assert(review.drafts.every((d) => !droppedIds.has(d.venueId)), "a dropped venue got a draft");
    for (const q of f.backend.previewQueries) {
      assertEquals(q.get("targetWeekend"), EXPLICIT);
      assertEquals(q.get("targetDates"), WEEKEND.label);
    }

    const byId = new Map(review.drafts.map((d) => [d.venueId, d]));
    const stageOf = (v: CandidateVenue) => byId.get(v._id)!.templateStage;
    assertEquals(stageOf(f.followUps[2]), "second-pitch-returning"); // n = 3
    assertEquals(stageOf(f.followUps[0]), "second-pitch-upcoming"); // n = 1
    assertEquals(stageOf(f.followUps[1]), "second-pitch"); // n = 2
    for (const v of f.followUps) assertStringIncludes(byId.get(v._id)!.htmlBody, FIRST_PITCH);
    for (const v of [...f.mined, ...f.otherFirst]) {
      assertEquals(stageOf(v), "cold");
      assertStringIncludes(byId.get(v._id)!.htmlBody, WEEKEND.label);
    }
  });
});

Deno.test("April run: an edit carries across invocations and approval records the drafts displayed", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    await run(f, APRIL, "all");
    await run(f, "--record-gate1", APRIL, "all");
    await run(f, "--gate2", APRIL);
    const before = storedReview(f);
    await run(f, "--gate2", APRIL, "--tweak-venue", edited(f).name, "--custom-body", EDITED_BODY);
    const after = storedReview(f);
    const changed = after.drafts.filter((d) =>
      before.drafts.find((b) => b.venueId === d.venueId)!.fingerprint !== d.fingerprint
    );
    assertEquals(changed.map((d) => d.venueId), [edited(f)._id]);
    assertEquals(changed[0].customBody, EDITED_BODY);

    // A later review invocation keeps the edit without being told again.
    await run(f, "--gate2", APRIL);
    assertEquals(
      storedReview(f).drafts.find((d) => d.venueId === edited(f)._id)!.customBody,
      EDITED_BODY,
    );

    await run(f, "--record-gate2", APRIL, "--confirm-all");
    const gate2 = f.backend.gate2!;
    assertEquals(gate2.venueApprovalRevision, f.backend.gate1!.revision);
    assertEquals(
      new Map(gate2.draftFingerprints.map((d) => [d.venueId, d.fingerprint])),
      new Map(after.drafts.map((d) => [d.venueId, d.fingerprint])),
    );
  });
});

Deno.test("April run: preflight returns a dispatch ID for the exact 208 and delivery is intercepted", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    await approveApril(f);
    f.backend.blockDelivery = true;
    await assertRejects(() => run(f, "--send", APRIL, "--confirm-drafts"), BatchDispatchError);
    const preflight = f.backend.calls("POST", "/outreach/batch/preflight");
    assertEquals(preflight.length, 1);
    const body = preflight[0].body!;
    assertEquals(new Set(body.venueIds as string[]), new Set(f.backend.runIds()));
    assertEquals((body.venueIds as string[]).length, 208);
    assertEquals(body.venueApprovalRevision, f.backend.gate1!.revision);
    assertEquals(body.batchId, "2027-04-02-to-2027-04-04");
    assertEquals(body.targetDates, WEEKEND.label);
    assertEquals(body.venueCustomizations, [{ venueId: edited(f)._id, customBody: EDITED_BODY }]);
    assertEquals(f.backend.delivered.length, 0);
  });
});

Deno.test("April run: touches recorded after copy approval do not change send verification", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    await approveApril(f);
    const review = storedReview(f);
    const [called, visited] = f.mined;
    assertEquals(review.drafts.find((d) => d.venueId === called._id)!.customIntro, undefined);
    assertEquals(review.drafts.find((d) => d.venueId === visited._id)!.customIntro, undefined);
    called.touches = [{ type: "call" }];
    visited.touches = [{ type: "visit" }];

    const prepared = await prepareApprovedSend(
      parseBookGigArgs(["--send", APRIL, "--confirm-drafts"]),
      WEEKEND,
      f.backend.fetch,
    );
    assertEquals(prepared.pitches.length, review.drafts.length);
    for (const pitch of prepared.pitches) {
      const draft = review.drafts.find((d) => d.venueId === pitch.venueId)!;
      assertEquals(pitch.htmlBody, draft.htmlBody);
      assertEquals(pitch.customIntro, draft.customIntro);
      assertEquals(pitch.customBody, draft.customBody);
    }
    assertEquals(f.backend.calls("POST", "/outreach/batch").length, 0);
  });
});

Deno.test("April run: the send loop with a fake transport delivers the reviewed copy to the approved envelopes", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture(50);
    await approveApril(f);
    const result = await run(f, "--send", APRIL, "--confirm-drafts");
    assertEquals(result.batchDispatch!.sent, 208);
    assertEquals(
      f.backend.requests.filter((r) => r.method === "POST" && r.path === "/outreach/batch").length,
      5,
    );
    const review = new Map(storedReview(f).drafts.map((d) => [d.venueId, d]));
    const emails = new Map(f.backend.candidates.map((c) => [c._id, c.email]));
    assertEquals(new Set(f.backend.delivered.map((d) => d.venueId)), new Set(review.keys()));
    for (const d of f.backend.delivered) {
      assertEquals(d.to, emails.get(d.venueId));
      assertEquals(d.cc, CC);
      assertEquals(d.subject, review.get(d.venueId)!.subject);
      assertEquals(d.html, review.get(d.venueId)!.htmlBody);
    }
    assertStringIncludes(
      f.backend.delivered.find((d) => d.venueId === edited(f)._id)!.html,
      EDITED_BODY,
    );
  });
});

Deno.test("April run: preflight rejects a partial batch, an extra historical venue and a stale revision", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    await approveApril(f);
    const revision = f.backend.gate1!.revision!;
    const ids = f.backend.runIds();
    const pitches = storedReview(f).drafts.map((d) => ({ ...d, to: "", body: d.htmlBody }));
    const attempt = (venueIds: string[], venueApprovalRevision: string) =>
      dispatchBatchOutreach(
        {
          weekend: WEEKEND,
          venueIds,
          pitches,
          batchId: "2027-04-02-to-2027-04-04",
          venueApprovalRevision,
        },
        f.backend.fetch,
      );
    const partial = await assertRejects(() => attempt(ids.slice(1), revision), BatchDispatchError);
    assertEquals(partial.status, 403);
    const extra = await assertRejects(
      () => attempt([...ids, f.dropped[0]._id], revision),
      BatchDispatchError,
    );
    assertEquals(extra.status, 403);
    const stale = await assertRejects(() => attempt(ids, "gate1-rev-old"), BatchDispatchError);
    assertEquals(stale.status, 409);
    assertEquals(f.backend.delivered.length, 0);
  });
});

Deno.test("April run: a changed email refuses approval and dispatch until it is reviewed again", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    await run(f, APRIL, "all");
    await run(f, "--record-gate1", APRIL, "all");
    await run(f, "--gate2", APRIL);
    // The backend now renders one email differently from the one Josh was shown.
    const target = f.followUps[7];
    f.backend.candidates = f.backend.candidates.map((c) =>
      c._id === target._id ? { ...c, contactName: "Morgan" } : c
    );
    const err = await assertRejects(() => run(f, "--record-gate2", APRIL, "--confirm-all"));
    assertStringIncludes((err as Error).message, target.name);
    assertEquals(f.backend.gate2, null);

    // Approving the redisplayed drafts works; a changed contact now stops the send before preflight.
    await run(f, "--record-gate2", APRIL, "--confirm-all");
    f.backend.candidates = f.backend.candidates.map((c) =>
      c._id === target._id ? { ...c, contactName: "Riley" } : c
    );
    await assertRejects(
      () => run(f, "--send", APRIL, "--confirm-drafts"),
      Error,
      target.name,
    );
    assertEquals(f.backend.calls("POST", "/outreach/batch/preflight").length, 0);
    assertEquals(f.backend.delivered.length, 0);
  });
});

Deno.test("April run: a newer venue approval makes the review and copy approval stale", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    await run(f, APRIL, "all");
    await run(f, "--record-gate1", APRIL, "all");
    await run(f, "--gate2", APRIL);
    await run(f, "--record-gate1", APRIL, "all");
    const err = await assertRejects(() => run(f, "--record-gate2", APRIL, "--confirm-all"));
    assertStringIncludes((err as Error).message, "earlier venue approval");

    await run(f, "--gate2", APRIL);
    await run(f, "--record-gate2", APRIL, "--confirm-all");
    await run(f, "--record-gate1", APRIL, "all");
    const send = await assertRejects(() => run(f, "--send", APRIL, "--confirm-drafts"));
    assertStringIncludes((send as Error).message, "earlier venue approval");
    assertEquals(f.backend.calls("POST", "/outreach/batch/preflight").length, 0);
  });
});

Deno.test("April run: missing, duplicate and unrequested previews prevent copy approval", async () => {
  for (
    const [label, tamper] of [
      ["missing", (d: Record<string, unknown>[]) => d.slice(1)],
      ["duplicate", (d: Record<string, unknown>[]) => [...d, d[0]]],
      [
        "unrequested",
        (d: Record<string, unknown>[]) => [...d, { ...d[0], venueId: "ffffffffffffffffffffff" }],
      ],
    ] as const
  ) {
    await withIsolatedHome(async () => {
      const f = aprilFixture();
      await run(f, APRIL, "all");
      await run(f, "--record-gate1", APRIL, "all");
      f.backend.previewTamper = tamper;
      await assertRejects(() => run(f, "--gate2", APRIL), Error, undefined, label);
      assertEquals(
        extractRunDataFromHtml(f.backend.report!)?.draftReview,
        undefined,
        `${label}: a review was stored`,
      );
    });
  }
});

Deno.test("April run: a failed approval lookup stops every step without writing", async () => {
  await withIsolatedHome(async () => {
    const f = aprilFixture();
    const failing: typeof fetch = (input, init) =>
      String(input).includes("/outreach/approval/venue-set/") && (init?.method ?? "GET") === "GET"
        ? Promise.resolve(new Response("upstream down", { status: 502 }))
        : f.backend.fetch(input, init);
    const cli = (...args: string[]) =>
      runBookGigCli([...args, "--no-open"], failing, () => Promise.resolve(false));
    for (
      const args of [["--record-gate1", APRIL, "all"], ["--gate2", APRIL], [
        "--send",
        APRIL,
        "--confirm-drafts",
      ]]
    ) {
      await assertRejects(() => cli(...args));
    }
    assertEquals(f.backend.requests.filter((r) => r.method === "POST").length, 0);
  });
});

Deno.test("A different weekend uses its own eligible count", async () => {
  await withIsolatedHome(async () => {
    const may = parseTargetWeekend("May 7-9 2027");
    const venues = Array.from({ length: 7 }, (_, i) => venue(id("my", i + 1), i + 1));
    const backend = new FakeOutreachBackend({ weekend: may, candidates: venues });
    await runBookGigCli(
      ["May 7-9 2027", "all", "--no-open"],
      backend.fetch,
      () => Promise.resolve(false),
    );
    await runBookGigCli(
      namingShown(["--record-gate1", "May 7-9 2027", "all", "--no-open"], backend.report),
      backend.fetch,
      () => Promise.resolve(false),
    );
    assertEquals(backend.gate1!.activeVenueIds!.length, 7);
    assertEquals(
      backend.calls("POST", "/outreach/approval/venue-set")[0].body!.expectedRevision,
      null,
    );
  });
});
