// test/book-gig-template-verification.test.ts — Fixture tests for D-50 template fidelity
// verification: every rendered email must be checked against its stored Template record, with
// variation strictly confined to declared placeholders and the free-form [Custom Body] slot.

import { assertEquals, assertNotEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  BACKEND_DARK_WRAPPER_END,
  BACKEND_DARK_WRAPPER_START,
  BACKEND_FOOTER_HTML,
  DARK_WRAPPER_END,
  DARK_WRAPPER_START,
  renderPitch,
  renderPitchesFromBackend,
  resolveBookingPeriod,
  resolveVenueTemplateType,
  stripDarkWrapper,
  synthesizeCustomBodyHook,
  verificationOptionsFromTweaks,
  verifyBatchAgainstTemplates,
  verifyPitchAgainstTemplate,
  wrapDarkEmail,
} from "../src/book-gig/pitch.ts";
import type {
  CandidateVenue,
  EmailTemplate,
  PitchEmail,
  TargetWeekend,
} from "../src/book-gig/types.ts";

const WEEKEND: TargetWeekend = {
  start: "2026-10-16",
  end: "2026-10-18",
  rawText: "Oct 16-18 2026",
  label: "October 16–18, 2026",
  year: 2026,
  month: 10,
  days: [16, 17, 18],
};

const FIXTURE_TEMPLATE: EmailTemplate = {
  type: "PubFestivalBrewery",
  stage: "cold",
  subject: "Performance Inquiry: Josh and Maria — Acoustic Duo for [Booking Period] — [Venue Name]",
  introHtml:
    `<p>Hi [Contact Name],</p>\n<p>We'd love to bring our acoustic set to [Venue Name].</p>`,
  bodyHtml:
    `[Custom Body]\n<p>We have [Target Dates] available for [Booking Period].</p>\n<p>Thanks for considering us.</p>`,
};

const RETURNING_TEMPLATE: EmailTemplate = {
  type: "PubFestivalBrewery",
  stage: "returning",
  subject: "Back at [Venue Name] this [Booking Period]? — Josh & Maria",
  introHtml: `<p>Hi [Contact Name],</p>\n<p>We had a blast at [Venue Name] last time.</p>`,
  bodyHtml: `[Custom Body]\n<p>We're booking [Booking Period] — is [Target Dates] open?</p>`,
};

const TEMPLATES: EmailTemplate[] = [FIXTURE_TEMPLATE, RETURNING_TEMPLATE];

function coldVenue(overrides: Partial<CandidateVenue> = {}): CandidateVenue {
  return {
    _id: "venue-cold-1",
    name: "The Test Room",
    email: "booking@testroom.example",
    venueType: "PubFestivalBrewery",
    contactName: "Alex",
    ...overrides,
  };
}

function returningVenue(overrides: Partial<CandidateVenue> = {}): CandidateVenue {
  return {
    _id: "venue-returning-1",
    name: "The Return Stage",
    email: "booking@returnstage.example",
    venueType: "PubFestivalBrewery",
    contactName: "Sam",
    reason: { lastGigDate: "2026-01-10" },
    ...overrides,
  };
}

Deno.test("verifyPitchAgainstTemplate: a faithful render with no custom body passes", () => {
  const venue = coldVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);
  const violation = verifyPitchAgainstTemplate(pitch, venue, WEEKEND, {}, TEMPLATES);
  assertEquals(violation, null);
});

Deno.test("verifyPitchAgainstTemplate: a faithful render with a declared custom body passes", () => {
  const venue = coldVenue({ _id: "venue-cold-2" });
  const pitch = renderPitch(venue, WEEKEND, {
    personalHook: "We drove past your marquee last week.",
  }, TEMPLATES);
  const violation = verifyPitchAgainstTemplate(
    pitch,
    venue,
    WEEKEND,
    { personalHook: "We drove past your marquee last week." },
    TEMPLATES,
  );
  assertEquals(violation, null);
  // Sanity: the custom body text really did make it into the rendered email.
  assertEquals(pitch.htmlBody!.includes("We drove past your marquee last week."), true);
});

Deno.test("verifyPitchAgainstTemplate: the backend sanitizes intro and body apart, never across the join", () => {
  // buildPitchEmail sanitizes the intro and the filled body separately, then joins them, so a
  // banned phrase split across the join is left as authored.
  const template: EmailTemplate = {
    type: "PubFestivalBrewery",
    stage: "cold",
    introHtml: "<p>Hi [Contact Name], we can reach ",
    bodyHtml: "out after rehearsal.</p>[Custom Body]<p>Tail</p>",
  };
  const venue = coldVenue({ _id: "venue-join-sanitize", contactName: undefined });
  const pitch = (htmlBody: string): PitchEmail => ({
    venueId: venue._id,
    venueName: venue.name,
    to: venue.email!,
    subject: "Subject",
    body: "",
    htmlBody,
    templateType: "PubFestivalBrewery",
    templateStage: "cold",
  });
  const verify = (html: string) =>
    verifyPitchAgainstTemplate(pitch(html), venue, WEEKEND, {}, [template]);
  assertEquals(verify("<p>Hi there, we can reach out after rehearsal.</p><p>Tail</p>"), null);
  assertNotEquals(verify("<p>Hi there, we can connect after rehearsal.</p><p>Tail</p>"), null);
});

Deno.test("verifyPitchAgainstTemplate: authored whitespace in a backend render is kept, wrapper and footer included", () => {
  // buildPitchEmail never trims: an intro that starts with a newline keeps it, and a markerless
  // body gets the supplied edit appended after a newline, then the footer and the wrapper.
  const template: EmailTemplate = {
    type: "PubFestivalBrewery",
    stage: "cold",
    introHtml: "\n<p>Hi [Contact Name],</p>",
    bodyHtml: "<p>Body</p>",
    footerPhotoRef: "footer-josh-maria",
  };
  const venue = coldVenue({ _id: "venue-whitespace", contactName: undefined });
  const verify = (inner: string) =>
    verifyPitchAgainstTemplate(
      {
        venueId: venue._id,
        venueName: venue.name,
        to: venue.email!,
        subject: "Subject",
        body: "",
        htmlBody: wrapDarkEmail(`${inner}${BACKEND_FOOTER_HTML}`),
        templateType: "PubFestivalBrewery",
        templateStage: "cold",
        customBody: "Note",
      },
      venue,
      WEEKEND,
      {},
      [template],
    );
  assertEquals(verify("\n<p>Hi there,</p><p>Body</p>\n<p>Note</p>"), null);
  assertNotEquals(verify("<p>Hi there,</p><p>Body</p>\n<p>Note</p>"), null);
});

Deno.test("verifyPitchAgainstTemplate: a local render's hook from venue notes or location passes", () => {
  for (
    const venue of [
      coldVenue({ _id: "venue-notes", notes: "Booked through 2027" }),
      coldVenue({ _id: "venue-lynchburg", city: "Lynchburg" }),
    ]
  ) {
    const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);
    const hook = synthesizeCustomBodyHook(venue, WEEKEND);
    assertNotEquals(hook, "");
    assertEquals(pitch.htmlBody!.includes(hook), true);
    assertEquals(verifyPitchAgainstTemplate(pitch, venue, WEEKEND, {}, TEMPLATES), null);
  }
});

Deno.test("verifyPitchAgainstTemplate: a local hook's placeholders are filled as renderPitch fills them", () => {
  const venue = coldVenue({ _id: "venue-hook-token" });
  const options = { personalHook: "See you on [Target Dates]." };
  const pitch = renderPitch(venue, WEEKEND, options, TEMPLATES);
  assertStringIncludes(pitch.htmlBody!, `<p>See you on ${WEEKEND.label}.</p>`);
  assertEquals(verifyPitchAgainstTemplate(pitch, venue, WEEKEND, options, TEMPLATES), null);
});

Deno.test("verifyPitchAgainstTemplate: a returning-venue render passes against the returning template", () => {
  const venue = returningVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);
  assertEquals(pitch.templateStage, "returning");
  const violation = verifyPitchAgainstTemplate(pitch, venue, WEEKEND, {}, TEMPLATES);
  assertEquals(violation, null);
});

Deno.test("verifyPitchAgainstTemplate: recognizes the deterministic phone-conversation intro variant", () => {
  const venue = returningVenue({
    _id: "venue-phone-1",
    contactNotes: "Called the venue and spoke with the owner about a return date.",
    touches: [{ type: "call" }],
  });
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);
  // Confirm the phone-conversation intro override actually kicked in (diverges from the raw
  // template's own introHtml), so this test is exercising the variant it claims to.
  assertNotEquals(pitch.htmlBody!.includes("We had a blast at"), true);
  const violation = verifyPitchAgainstTemplate(pitch, venue, WEEKEND, {}, TEMPLATES);
  assertEquals(violation, null);
});

Deno.test("verifyPitchAgainstTemplate: catches undeclared invented text spliced into the body", () => {
  const venue = coldVenue({ _id: "venue-cold-3" });
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);

  // Simulate a divergent render: prose was inserted that came from neither the stored
  // template nor a declared placeholder substitution.
  const corrupted: PitchEmail = {
    ...pitch,
    htmlBody: pitch.htmlBody!.replace(
      "Thanks for considering us.",
      "Thanks for considering us. As seen on TV!",
    ),
  };

  const violation = verifyPitchAgainstTemplate(corrupted, venue, WEEKEND, {}, TEMPLATES);
  assertNotEquals(violation, null);
  assertEquals(violation!.reason.includes("diverges from stored template"), true);
});

Deno.test("verifyPitchAgainstTemplate: catches a divergent subject line", () => {
  const venue = coldVenue({ _id: "venue-cold-4" });
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);

  const corrupted: PitchEmail = {
    ...pitch,
    subject: "URGENT: Book us now!!! — " + pitch.subject,
  };

  const violation = verifyPitchAgainstTemplate(corrupted, venue, WEEKEND, {}, TEMPLATES);
  assertNotEquals(violation, null);
  assertEquals(violation!.reason.includes("Subject diverges"), true);
});

Deno.test("verifyPitchAgainstTemplate: refuses when the declared template cannot be found", () => {
  const venue = coldVenue({ _id: "venue-cold-5" });
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);

  const corrupted: PitchEmail = {
    ...pitch,
    // "OnlineForm" has no entry in the fixture pool or in DEFAULT_TEMPLATES, so this claim
    // cannot be resolved to any stored record at all.
    templateType: "OnlineForm",
    templateStage: "cold",
  };

  const violation = verifyPitchAgainstTemplate(corrupted, venue, WEEKEND, {}, TEMPLATES);
  assertNotEquals(violation, null);
  assertEquals(violation!.reason.includes("No stored Template record found"), true);
});

Deno.test("verifyBatchAgainstTemplates: a clean batch passes with no violations", () => {
  const venueA = coldVenue({ _id: "venue-batch-a" });
  const venueB = returningVenue({ _id: "venue-batch-b" });
  const pitchA = renderPitch(venueA, WEEKEND, {}, TEMPLATES);
  const pitchB = renderPitch(venueB, WEEKEND, {}, TEMPLATES);

  const result = verifyBatchAgainstTemplates(
    [pitchA, pitchB],
    [venueA, venueB],
    WEEKEND,
    TEMPLATES,
  );

  assertEquals(result.valid, true);
  assertEquals(result.violations.length, 0);
});

Deno.test("verifyBatchAgainstTemplates: one divergent render refuses the whole batch, naming the venue", () => {
  const venueA = coldVenue({ _id: "venue-batch-c" });
  const venueB = coldVenue({ _id: "venue-batch-d", name: "The Corrupted Room" });
  const pitchA = renderPitch(venueA, WEEKEND, {}, TEMPLATES);
  const pitchB = renderPitch(venueB, WEEKEND, {}, TEMPLATES);

  const corruptedB: PitchEmail = {
    ...pitchB,
    htmlBody: pitchB.htmlBody!.replace(
      "Thanks for considering us.",
      "Thanks for considering us. Limited time offer, act now!",
    ),
  };

  const result = verifyBatchAgainstTemplates(
    [pitchA, corruptedB],
    [venueA, venueB],
    WEEKEND,
    TEMPLATES,
  );

  assertEquals(result.valid, false);
  assertEquals(result.violations.length, 1);
  assertEquals(result.violations[0].venueId, "venue-batch-d");
  assertEquals(result.violations[0].venueName, "The Corrupted Room");
});

Deno.test("resolveVenueTemplateType: falls back to MidRangeCafeBar when venue has no explicit venueType or templateOverride", () => {
  const unclassified = coldVenue({ venueType: undefined, templateOverride: undefined });
  assertEquals(resolveVenueTemplateType(unclassified), "MidRangeCafeBar");

  const coffeeShop = coldVenue({ venueType: "CoffeeShop" as unknown as undefined });
  assertEquals(resolveVenueTemplateType(coffeeShop), "MidRangeCafeBar");

  const brewery = coldVenue({ venueType: "Brewery" as unknown as undefined });
  assertEquals(resolveVenueTemplateType(brewery), "PubFestivalBrewery");

  const override = coldVenue({ templateOverride: "Originals" });
  assertEquals(resolveVenueTemplateType(override), "Originals");
});

Deno.test("template footer photos: all 16 legacy and current metadata cases", () => {
  const venue = coldVenue();
  const ref = "template-17";
  const png = `footerphoto-${"a".repeat(64)}.png`;
  const jpg = `footerphoto-${"a".repeat(64)}.jpg`;
  const other = `footerphoto-${"b".repeat(64)}.png`;
  const legacy = "footerphoto";
  const text = "Approved text.";
  const footer = (cid: string) =>
    '\n<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin-top:16px;"><tr><td style="text-align:center;">' +
    `<img src="cid:${cid}" width="320" alt="Josh and Maria performing" style="width:320px;max-width:100%;height:auto;border-radius:8px;display:block;margin:0 auto;"></td></tr></table>`;
  const cases = [
    [ref, undefined, text + footer(legacy), true],
    [ref, png, text + footer(png), true],
    [ref, jpg, text + footer(jpg), true],
    [ref, png, text + footer(other), false],
    [ref, png, text + footer(jpg), false],
    [ref, png, text + footer(legacy), false],
    [ref, undefined, text + footer(png), false],
    [ref, null, text + footer(png), false],
    ["", undefined, text + footer(legacy), false],
    ["", png, text + footer(png), false],
    [ref, png, text, false],
    [ref, png, text + footer(png) + "Extra", false],
    [ref, png, text + footer(png).replace("320", "321"), false],
    [ref, png, "Altered text." + footer(png), false],
    [ref, png, text + footer(png) + "\\n" + footer(png), false],
    [ref, "footerphoto-abc.png", text + footer("footerphoto-abc.png"), false],
  ] as const;
  const base = { ...FIXTURE_TEMPLATE, introHtml: "", bodyHtml: text };
  const pitch = renderPitch(venue, WEEKEND, {}, [base]);
  for (const [i, [footerPhotoRef, cid, htmlBody, expected]] of cases.entries()) {
    const template = {
      ...base,
      footerPhotoRef,
      ...(cid === undefined ? {} : { footerPhotoCid: cid }),
    };
    const result = verifyPitchAgainstTemplate({ ...pitch, htmlBody }, venue, WEEKEND, {}, [
      template,
    ]);
    assertEquals(result === null, expected, `case ${i + 1}: ${result?.reason}`);
  }
});

Deno.test("a different stage cannot supply a mismatched or unverifiable photo", () => {
  const venue = coldVenue();
  const selected = {
    ...FIXTURE_TEMPLATE,
    footerPhotoRef: "template-17",
    footerPhotoCid: `footerphoto-${"a".repeat(64)}.png`,
  };
  const other = {
    ...RETURNING_TEMPLATE,
    footerPhotoRef: "template-18",
    footerPhotoCid: `footerphoto-${"b".repeat(64)}.png`,
  };
  const pitch = renderPitch(venue, WEEKEND, {}, [selected]);
  const verify = (htmlBody: string, templates: EmailTemplate[]) =>
    verifyPitchAgainstTemplate({ ...pitch, htmlBody }, venue, WEEKEND, {}, templates, "backend");
  const html = pitch.htmlBody!;
  assertEquals(verify(wrapDarkEmail(html), [other, selected]), null);
  assertNotEquals(
    verify(html.replace(selected.footerPhotoCid, other.footerPhotoCid), [selected, other]),
    null,
  );
  assertNotEquals(verify(html, [{ ...selected, footerPhotoCid: null }, other]), null);
  assertNotEquals(
    verify(html, [{ ...selected, stage: "returning" }, {
      ...selected,
      footerPhotoCid: other.footerPhotoCid,
    }]),
    null,
  );
  assertNotEquals(verify(html, []), null);
  const copy = renderPitch(venue, WEEKEND, {}, [FIXTURE_TEMPLATE]).htmlBody!;
  assertNotEquals(verify(copy, [FIXTURE_TEMPLATE]), null);
  assertNotEquals(
    verify(copy + BACKEND_FOOTER_HTML, [{ ...selected, footerPhotoCid: null }]),
    null,
  );
  assertNotEquals(verify(html + BACKEND_FOOTER_HTML, [selected, other]), null);
});

Deno.test("verifyPitchAgainstTemplate: accommodates backend footerHtml when template.footerPhotoRef is present", () => {
  const templateWithPhoto: EmailTemplate = {
    ...FIXTURE_TEMPLATE,
    footerPhotoRef: "footer-josh-maria",
  };
  const venue = coldVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, [FIXTURE_TEMPLATE]);

  // Case 1: Backend pitch preview includes BACKEND_FOOTER_HTML
  const pitchWithFooter: PitchEmail = {
    ...pitch,
    htmlBody: `${pitch.htmlBody}${BACKEND_FOOTER_HTML}`,
  };
  const violation = verifyPitchAgainstTemplate(
    pitchWithFooter,
    venue,
    WEEKEND,
    {},
    [templateWithPhoto],
  );
  assertEquals(violation, null);

  // Case 2: The referenced legacy photo must be present.
  const violationLocal = verifyPitchAgainstTemplate(
    pitch,
    venue,
    WEEKEND,
    {},
    [templateWithPhoto],
  );
  assertNotEquals(violationLocal, null);

  // Case 3: Template without footerPhotoRef refuses pitch that carries BACKEND_FOOTER_HTML
  const violationWithoutRef = verifyPitchAgainstTemplate(
    pitchWithFooter,
    venue,
    WEEKEND,
    {},
    [FIXTURE_TEMPLATE],
  );
  assertNotEquals(violationWithoutRef, null);
  assertEquals(
    violationWithoutRef!.reason.includes("diverges from stored template"),
    true,
  );
});

Deno.test("verifyPitchAgainstTemplate: handles 'there' contact name fallback without divergence", () => {
  const venue = coldVenue({ contactName: "" });

  // Render locally (which uses "Hi,")
  const localPitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);
  assertEquals(localPitch.htmlBody!.includes("<p>Hi,</p>"), true);
  assertEquals(verifyPitchAgainstTemplate(localPitch, venue, WEEKEND, {}, TEMPLATES), null);

  // Simulate backend render (which substitutes "there" for [Contact Name], yielding "<p>Hi there,</p>")
  const backendPitch: PitchEmail = {
    ...localPitch,
    htmlBody: localPitch.htmlBody!.replace("<p>Hi,</p>", "<p>Hi there,</p>"),
  };
  assertEquals(verifyPitchAgainstTemplate(backendPitch, venue, WEEKEND, {}, TEMPLATES), null);

  // An invented greeting still fails closed
  const corruptedPitch: PitchEmail = {
    ...localPitch,
    htmlBody: localPitch.htmlBody!.replace("<p>Hi,</p>", "<p>Hi stranger,</p>"),
  };
  const violation = verifyPitchAgainstTemplate(corruptedPitch, venue, WEEKEND, {}, TEMPLATES);
  assertNotEquals(violation, null);
  assertEquals(violation!.reason.includes("diverges from stored template"), true);
});

Deno.test("verifyPitchAgainstTemplate: greets first word of multi-word contactName and matches backend (#1007, D-69)", () => {
  const venue = coldVenue({ contactName: "Liza Crowder" });

  // Render locally (which predicts first word "Liza")
  const localPitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);
  assertEquals(localPitch.htmlBody!.includes("<p>Hi Liza,</p>"), true);
  assertEquals(localPitch.htmlBody!.includes("<p>Hi Liza Crowder,</p>"), false);
  assertEquals(verifyPitchAgainstTemplate(localPitch, venue, WEEKEND, {}, TEMPLATES), null);

  // Backend render also greets first word "Hi Liza,"
  const backendHtmlBody =
    `<p>Hi Liza,</p>\n<p>We'd love to bring our acoustic set to The Test Room.</p>\n<p>We have October 16–18, 2026 available for October 2026.</p>\n<p>Thanks for considering us.</p>`;
  const backendPitch: PitchEmail = {
    venueId: venue._id!,
    venueName: venue.name,
    to: venue.email!,
    subject: "Performance Inquiry: Josh and Maria — Acoustic Duo for October 2026 — The Test Room",
    body:
      "Hi Liza,\n\nWe'd love to bring our acoustic set to The Test Room.\n\nWe have October 16–18, 2026 available for October 2026.\n\nThanks for considering us.",
    htmlBody: backendHtmlBody,
    templateType: "PubFestivalBrewery",
    templateStage: "cold",
  };
  assertEquals(verifyPitchAgainstTemplate(backendPitch, venue, WEEKEND, {}, TEMPLATES), null);

  // Stale rendered email containing full name "Hi Liza Crowder," fails verification
  const stalePitch: PitchEmail = {
    ...localPitch,
    htmlBody: localPitch.htmlBody!.replace("<p>Hi Liza,</p>", "<p>Hi Liza Crowder,</p>"),
  };
  const violation = verifyPitchAgainstTemplate(stalePitch, venue, WEEKEND, {}, TEMPLATES);
  assertNotEquals(violation, null);
  assertEquals(violation!.reason.includes("diverges from stored template"), true);
});

Deno.test("verifyPitchAgainstTemplate: fails closed when candidate venue record is missing or corrupted", () => {
  const venue = coldVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);

  // Missing _id
  const corruptedVenue = { ...venue, _id: "" } as CandidateVenue;
  const violation = verifyPitchAgainstTemplate(pitch, corruptedVenue, WEEKEND, {}, TEMPLATES);
  assertNotEquals(violation, null);
  assertEquals(violation!.reason.includes("missing or corrupted"), true);
});

Deno.test("renderPitchesFromBackend: forwards calculated bookingPeriod to fetchPitchPreviews", async () => {
  let requestedUrl = "";
  const mockFetch: typeof fetch = (input) => {
    requestedUrl = typeof input === "string" ? input : (input as Request).url;
    return Promise.resolve(
      new Response(
        JSON.stringify([
          {
            venueId: "venue-cold-1",
            venueName: "The Test Room",
            subject:
              "Performance Inquiry: Josh and Maria — Acoustic Duo for October 2026 — The Test Room",
            body: "<p>Hi there,</p><p>Acoustic Duo</p>",
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
  };

  const venue = coldVenue();
  const pitches = await renderPitchesFromBackend([venue], WEEKEND, {}, mockFetch);

  assertEquals(pitches.length, 1);
  assertStringIncludes(requestedUrl, "bookingPeriod=October+2026");
  assertStringIncludes(requestedUrl, "targetDates=October+16%E2%80%9318%2C+2026");
});

const BACKEND_BODY_EMPTY_SLOT =
  "\n<p>We have October 16–18, 2026 available for October 2026.</p>\n<p>Thanks for considering us.</p>";
const BACKEND_COLD_INTRO =
  "<p>Hi Alex,</p>\n<p>We'd love to bring our acoustic set to The Test Room.</p>";

Deno.test("verifyPitchAgainstTemplate: passes a backend render whose stage differs from the local prediction", () => {
  // Backend rendered the returning template (e.g. the venue has a replied outreach) while the
  // local gig-history prediction still declares cold.
  const venue = coldVenue();
  const returningRender = renderPitch(
    coldVenue({ reason: { lastGigDate: "2026-01-10" } }),
    WEEKEND,
    {},
    TEMPLATES,
  );
  assertEquals(returningRender.templateStage, "returning");
  const declaredCold: PitchEmail = { ...returningRender, templateStage: "cold" };
  assertEquals(verifyPitchAgainstTemplate(declaredCold, venue, WEEKEND, {}, TEMPLATES), null);

  // Backend falls back to the cold template when the type has no returning variant.
  const coldOnly = [FIXTURE_TEMPLATE];
  const returning = returningVenue();
  const coldRender = renderPitch(returning, WEEKEND, {}, coldOnly);
  const declaredReturning: PitchEmail = { ...coldRender, templateStage: "returning" };
  assertEquals(
    verifyPitchAgainstTemplate(declaredReturning, returning, WEEKEND, {}, coldOnly),
    null,
  );

  // Prose matching neither stage is still refused, reported against the declared stage.
  const invented: PitchEmail = {
    ...declaredCold,
    htmlBody: declaredCold.htmlBody!.replace("last time", "at the festival"),
  };
  const violation = verifyPitchAgainstTemplate(invented, venue, WEEKEND, {}, TEMPLATES);
  assertNotEquals(violation, null);
  assertStringIncludes(violation!.reason, "PubFestivalBrewery/cold");
});

Deno.test("renderPitch: falls back to the same type's cold template, never another stage's copy", () => {
  const returningPitch = renderPitch(returningVenue(), WEEKEND, {}, [FIXTURE_TEMPLATE]);
  assertEquals(returningPitch.templateType, "PubFestivalBrewery");
  assertEquals(returningPitch.templateStage, "cold");

  // A cold venue whose pool only holds returning copy must not receive "last time" prose.
  const coldPitch = renderPitch(coldVenue(), WEEKEND, {}, [RETURNING_TEMPLATE]);
  assertEquals(coldPitch.templateStage, "cold");
  assertEquals(coldPitch.htmlBody!.includes("last time"), false);
});

Deno.test("verifyPitchAgainstTemplate: accepts a customIntro rendered the way the backend renders it", () => {
  const venue = coldVenue();
  const base = renderPitch(venue, WEEKEND, {}, TEMPLATES);
  const customIntro = "Hey Alex — Matt's sister said to write.\n\nWe'd love a date.";
  const backendPitch: PitchEmail = {
    ...base,
    htmlBody:
      `<p>Hey Alex — Matt&#39;s sister said to write.</p>\n<p>We&#39;d love a date.</p>${BACKEND_BODY_EMPTY_SLOT}`,
  };
  assertEquals(
    verifyPitchAgainstTemplate(backendPitch, venue, WEEKEND, { customIntro }, TEMPLATES),
    null,
  );

  // The raw, unescaped text is not what the backend sends, so it is refused.
  const rawPitch: PitchEmail = {
    ...base,
    htmlBody: `${customIntro}${BACKEND_BODY_EMPTY_SLOT}`,
  };
  assertNotEquals(
    verifyPitchAgainstTemplate(rawPitch, venue, WEEKEND, { customIntro }, TEMPLATES),
    null,
  );
});

Deno.test("verifyPitchAgainstTemplate: accepts a backend customBody with no newline after the intro", () => {
  const venue = coldVenue();
  const base = renderPitch(venue, WEEKEND, {}, TEMPLATES);
  const backendPitch: PitchEmail = {
    ...base,
    customBody: "We drove past your marquee.",
    htmlBody: `${BACKEND_COLD_INTRO}<p>We drove past your marquee.</p>${BACKEND_BODY_EMPTY_SLOT}`,
  };
  assertEquals(verifyPitchAgainstTemplate(backendPitch, venue, WEEKEND, {}, TEMPLATES), null);
});

Deno.test("verificationOptionsFromTweaks: carries each tweaked venue's customIntro into verification", () => {
  const tweakedVenue = coldVenue({ _id: "venue-tweaked" });
  const plainVenue = coldVenue({ _id: "venue-plain", name: "Plain Room" });
  const options = verificationOptionsFromTweaks([tweakedVenue, plainVenue], [
    { venueId: "venue-tweaked", customIntro: "Hi again!" },
    { venueName: "Plain Room", customBody: "Body only." },
  ]);
  assertEquals(options, { "venue-tweaked": { customIntro: "Hi again!" } });
});

Deno.test("resolveBookingPeriod: recovers month and year from the weekend start when unparsed", () => {
  assertEquals(resolveBookingPeriod(WEEKEND), "October 2026");
  assertEquals(resolveBookingPeriod(WEEKEND, "Fall 2026"), "Fall 2026");
  const unparsed = { ...WEEKEND, year: 0, month: 0, start: "2027-01-08" };
  assertEquals(resolveBookingPeriod(unparsed), "January 2027");
});

Deno.test("stripDarkWrapper: strips exact wrapper start and end correctly", () => {
  const inner = "<p>Hello world</p>";
  const wrapped = `${DARK_WRAPPER_START}${inner}${DARK_WRAPPER_END}`;
  assertEquals(stripDarkWrapper(wrapped), inner);

  // Trimming tolerance
  const padded = `  ${DARK_WRAPPER_START}${inner}${DARK_WRAPPER_END} \n`;
  assertEquals(stripDarkWrapper(padded), inner);

  // Unwrapped string is returned untouched
  assertEquals(stripDarkWrapper(inner), inner);

  // Corrupted / altered wrapper is not stripped
  const corrupted = `<table bgcolor="#000000">${inner}</table>`;
  assertEquals(stripDarkWrapper(corrupted), corrupted);
});

Deno.test("verifyPitchAgainstTemplate: accepts a faithful render wrapped in backend dark-mode markup", () => {
  const venue = coldVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);
  const wrappedPitch: PitchEmail = {
    ...pitch,
    htmlBody: wrapDarkEmail(pitch.htmlBody!),
  };

  const violation = verifyPitchAgainstTemplate(wrappedPitch, venue, WEEKEND, {}, TEMPLATES);
  assertEquals(violation, null);
});

Deno.test("verifyPitchAgainstTemplate: accepts an unwrapped faithful render (backward-compatible)", () => {
  const venue = coldVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);

  // Pitch without wrapper (e.g. older stored draft or local preview) passes cleanly
  const violation = verifyPitchAgainstTemplate(pitch, venue, WEEKEND, {}, TEMPLATES);
  assertEquals(violation, null);
});

Deno.test("verifyPitchAgainstTemplate: handles backend dark wrapper when footer table is also present inside it", () => {
  const templateWithPhoto: EmailTemplate = {
    ...FIXTURE_TEMPLATE,
    footerPhotoRef: "footer-josh-maria",
  };
  const venue = coldVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, [FIXTURE_TEMPLATE]);

  // Backend wrap order: footer is appended first, then whole email is wrapped in dark mode
  const wrappedWithFooter: PitchEmail = {
    ...pitch,
    htmlBody: wrapDarkEmail(`${pitch.htmlBody}${BACKEND_FOOTER_HTML}`),
  };

  const violation = verifyPitchAgainstTemplate(
    wrappedWithFooter,
    venue,
    WEEKEND,
    {},
    [templateWithPhoto],
  );
  assertEquals(violation, null);

  // Unexpected footer inside dark wrapper is still refused if template has no footerPhotoRef
  const violationWithoutRef = verifyPitchAgainstTemplate(
    wrappedWithFooter,
    venue,
    WEEKEND,
    {},
    [FIXTURE_TEMPLATE],
  );
  assertNotEquals(violationWithoutRef, null);
  assertStringIncludes(violationWithoutRef!.reason, "diverges from stored template");
});

Deno.test("verifyPitchAgainstTemplate: refuses batch when inner content diverges despite correct dark wrapper", () => {
  const venue = coldVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);

  const corruptedInner = pitch.htmlBody!.replace(
    "Thanks for considering us.",
    "Thanks for considering us. Invented rogue line here!",
  );
  const wrappedCorrupted: PitchEmail = {
    ...pitch,
    htmlBody: wrapDarkEmail(corruptedInner),
  };

  const violation = verifyPitchAgainstTemplate(wrappedCorrupted, venue, WEEKEND, {}, TEMPLATES);
  assertNotEquals(violation, null);
  assertStringIncludes(violation!.reason, "diverges from stored template");
});

Deno.test("verifyPitchAgainstTemplate: refuses batch when dark wrapper is altered or corrupted", () => {
  const venue = coldVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);

  // Altered wrapper markup (e.g. altered background color or unauthorized attributes)
  const alteredStart = BACKEND_DARK_WRAPPER_START.replace('bgcolor="#121212"', 'bgcolor="#333333"');
  const corruptedPitch: PitchEmail = {
    ...pitch,
    htmlBody: `${alteredStart}${pitch.htmlBody}${BACKEND_DARK_WRAPPER_END}`,
  };

  const violation = verifyPitchAgainstTemplate(corruptedPitch, venue, WEEKEND, {}, TEMPLATES);
  assertNotEquals(violation, null);
  assertStringIncludes(violation!.reason, "diverges from stored template");
});

Deno.test("verifyBatchAgainstTemplates: batch with dark-wrapped emails passes verification", () => {
  const venueA = coldVenue({ _id: "venue-batch-dark-a" });
  const venueB = returningVenue({ _id: "venue-batch-dark-b" });
  const pitchA = renderPitch(venueA, WEEKEND, {}, TEMPLATES);
  const pitchB = renderPitch(venueB, WEEKEND, {}, TEMPLATES);

  const wrappedA: PitchEmail = { ...pitchA, htmlBody: wrapDarkEmail(pitchA.htmlBody!) };
  const wrappedB: PitchEmail = { ...pitchB, htmlBody: wrapDarkEmail(pitchB.htmlBody!) };

  const result = verifyBatchAgainstTemplates(
    [wrappedA, wrappedB],
    [venueA, venueB],
    WEEKEND,
    TEMPLATES,
  );

  assertEquals(result.valid, true);
  assertEquals(result.violations.length, 0);
});

Deno.test("stripDarkWrapper: normalizes inline link colors added by dark wrapper back to baseline", () => {
  const innerWithLinks = '<p>Check <a href="https://example.com">our site</a> for details.</p>';
  const wrapped = wrapDarkEmail(innerWithLinks);
  assertStringIncludes(wrapped, 'style="color:#4fc3f7;"');
  assertEquals(stripDarkWrapper(wrapped), innerWithLinks);
});

Deno.test("verifyPitchAgainstTemplate: accepts dark-wrapped emails with links modified by applyInlineLinkColor", () => {
  const templateWithLinks: EmailTemplate = {
    type: "MidRangeCafeBar",
    stage: "cold",
    subject: "Performance Inquiry — Josh and Maria",
    introHtml: "<p>Hi [Contact Name],</p>",
    bodyHtml:
      '<p>Samples at <a href="https://joshandmariamusic.com">joshandmariamusic.com</a>.</p>',
  };
  const venue = coldVenue({ venueType: "MidRangeCafeBar" });
  const basePitch = renderPitch(venue, WEEKEND, {}, [templateWithLinks]);
  const wrappedPitch: PitchEmail = {
    ...basePitch,
    htmlBody: wrapDarkEmail(basePitch.htmlBody!),
  };

  const violation = verifyPitchAgainstTemplate(wrappedPitch, venue, WEEKEND, {}, [
    templateWithLinks,
  ]);
  assertEquals(violation, null);

  // Divergent link text inside dark wrapper is still caught and refused
  const corruptedInner = basePitch.htmlBody!.replace(
    'href="https://joshandmariamusic.com"',
    'href="https://roguesite.example.com"',
  );
  const corruptedWrapped: PitchEmail = {
    ...basePitch,
    htmlBody: wrapDarkEmail(corruptedInner),
  };
  const violationCorrupted = verifyPitchAgainstTemplate(corruptedWrapped, venue, WEEKEND, {}, [
    templateWithLinks,
  ]);
  assertNotEquals(violationCorrupted, null);
  assertStringIncludes(violationCorrupted!.reason, "diverges from stored template");
});

Deno.test("verifyPitchAgainstTemplate: accepts a faithful render whose template already styles a link with the wrapper link colour", () => {
  // Regression guard. The backend leaves an <a> alone when the template already declares a color:
  // of its own, so removing that colour from the rendered side alone dropped it from the render
  // while the skeleton kept it — refusing an email that is in fact faithful. #4fc3f7 is this repo's
  // own accent colour (src/book-gig/html.ts), so a template styling a link for dark mode lands on
  // exactly this value.
  const templateWithWrapperColourLink: EmailTemplate = {
    ...FIXTURE_TEMPLATE,
    bodyHtml:
      `[Custom Body]\n<p>Hear us at <a href="https://joshandmariamusic.com" style="color:#4fc3f7;">our site</a>.</p>\n<p>Thanks for considering us.</p>`,
  };
  const venue = coldVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, [templateWithWrapperColourLink]);
  const wrapped: PitchEmail = { ...pitch, htmlBody: wrapDarkEmail(pitch.htmlBody!) };

  const violation = verifyPitchAgainstTemplate(wrapped, venue, WEEKEND, {}, [
    templateWithWrapperColourLink,
  ]);
  assertEquals(violation, null);

  // A real divergence inside that same template is still refused — the fix narrows nothing.
  const diverged: PitchEmail = {
    ...pitch,
    htmlBody: wrapDarkEmail(
      pitch.htmlBody!.replace("Thanks for considering us.", "Invented text."),
    ),
  };
  const divergedViolation = verifyPitchAgainstTemplate(diverged, venue, WEEKEND, {}, [
    templateWithWrapperColourLink,
  ]);
  assertNotEquals(divergedViolation, null);
});

const UPCOMING_TEMPLATE: EmailTemplate = {
  type: "PubFestivalBrewery",
  stage: "upcoming",
  subject: "Looking forward to [Next Gig Date] at [Venue Name]",
  introHtml:
    `<p>Hi [Contact Name],</p>\n<p>We can't wait to play [Venue Name] on [Next Gig Date].</p>`,
  bodyHtml: `[Custom Body]\n<p>Is [Target Dates] open for [Booking Period] too?</p>`,
};

const UPCOMING_TEMPLATES: EmailTemplate[] = [...TEMPLATES, UPCOMING_TEMPLATE];

function upcomingVenue(overrides: Partial<CandidateVenue> = {}): CandidateVenue {
  return {
    _id: "venue-upcoming-1",
    name: "The Debut Hall",
    email: "booking@debuthall.example",
    venueType: "PubFestivalBrewery",
    contactName: "Dana",
    nextGig: { datetime: "2099-10-17T23:00:00.000Z" },
    ...overrides,
  };
}

Deno.test("verifyPitchAgainstTemplate: a faithful upcoming render passes and an altered date is refused", () => {
  const venue = upcomingVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, UPCOMING_TEMPLATES);
  assertEquals(pitch.templateStage, "upcoming");
  assertStringIncludes(pitch.subject, "Saturday, October 17");
  assertEquals(verifyPitchAgainstTemplate(pitch, venue, WEEKEND, {}, UPCOMING_TEMPLATES), null);

  const alteredSubject: PitchEmail = {
    ...pitch,
    subject: pitch.subject.replace("Saturday, October 17", "Friday, October 16"),
  };
  assertNotEquals(
    verifyPitchAgainstTemplate(alteredSubject, venue, WEEKEND, {}, UPCOMING_TEMPLATES),
    null,
  );

  const alteredBody: PitchEmail = {
    ...pitch,
    htmlBody: (pitch.htmlBody ?? "").replace("Saturday, October 17", "Friday, October 16"),
  };
  assertNotEquals(
    verifyPitchAgainstTemplate(alteredBody, venue, WEEKEND, {}, UPCOMING_TEMPLATES),
    null,
  );
});

Deno.test("verifyPitchAgainstTemplate: an upcoming pitch showing a real date is refused when the candidate has no nextGig.datetime", () => {
  const withDate = upcomingVenue();
  const pitch = renderPitch(withDate, WEEKEND, {}, UPCOMING_TEMPLATES);

  const noDatetime = upcomingVenue({ nextGig: { date: "2099-10-17" } });
  assertNotEquals(
    verifyPitchAgainstTemplate(pitch, noDatetime, WEEKEND, {}, UPCOMING_TEMPLATES),
    null,
  );
  const noNextGig = upcomingVenue({ nextGig: null, bookingStatus: "booked" });
  assertNotEquals(
    verifyPitchAgainstTemplate(pitch, noNextGig, WEEKEND, {}, UPCOMING_TEMPLATES),
    null,
  );

  // A pitch rendered with the fallback text for an unknown date does verify against that venue.
  const fallbackPitch = renderPitch(noNextGig, WEEKEND, {}, UPCOMING_TEMPLATES);
  assertStringIncludes(fallbackPitch.subject, "our upcoming show");
  assertEquals(
    verifyPitchAgainstTemplate(fallbackPitch, noNextGig, WEEKEND, {}, UPCOMING_TEMPLATES),
    null,
  );
});

Deno.test("verifyPitchAgainstTemplate: a pitch declared cold still matches the stored upcoming template through the three-stage candidate list", () => {
  // The pitch is declared cold, but all three stages are candidates in findDeclaredTemplates, so the stored upcoming template still matches.
  const venue = upcomingVenue({ nextGig: { datetime: "2099-10-17T23:00:00.000Z" } });
  const rendered = renderPitch(venue, WEEKEND, {}, UPCOMING_TEMPLATES);
  const declaredCold: PitchEmail = { ...rendered, templateStage: "cold" };
  // Declared stage first, but all three stages are candidates, so the upcoming template still matches.
  assertEquals(
    verifyPitchAgainstTemplate(declaredCold, venue, WEEKEND, {}, UPCOMING_TEMPLATES),
    null,
  );
});

Deno.test("verifyPitchAgainstTemplate: an upcoming pitch is still refused with no stored template for its type", () => {
  const venue = upcomingVenue();
  const pitch = renderPitch(venue, WEEKEND, {}, UPCOMING_TEMPLATES);
  const orphan: PitchEmail = { ...pitch, templateType: undefined };
  assertNotEquals(
    verifyPitchAgainstTemplate(orphan, venue, WEEKEND, {}, UPCOMING_TEMPLATES),
    null,
  );
});

// --- Follow-up stages for a venue already pitched for the weekend ---

const FOLLOW_UP_TEMPLATES: EmailTemplate[] = ([
  ["second-pitch", "Just following up on my note from [First Pitch Date]."],
  ["second-pitch-returning", "We loved playing for you. I wrote on [First Pitch Date]."],
  ["second-pitch-upcoming", "See you [Next Gig Date]. I wrote on [First Pitch Date]."],
] as const).map(([stage, line]) => ({
  type: "PubFestivalBrewery",
  stage,
  subject: "Following up — [Venue Name]",
  introHtml: `<p>Hi [Contact Name],</p>\n<p>${line}</p>`,
  bodyHtml: `[Custom Body]\n<p>Is [Target Dates] open?</p>`,
}));

const FOLLOW_UP_VENUES = {
  "second-pitch": coldVenue({ lastPitchDate: "2026-09-20T12:00:00.000Z" }),
  "second-pitch-returning": returningVenue({ lastPitchDate: "2026-09-20T12:00:00.000Z" }),
  "second-pitch-upcoming": coldVenue({
    lastPitchDate: "2026-09-20T12:00:00.000Z",
    nextGig: { datetime: "2099-10-17T23:00:00.000Z" },
  }),
};

/** The backend's rendering: the local renderer's fallback date replaced by the real one. */
function followUpPitch(venue: CandidateVenue, firstPitchDate: string): PitchEmail {
  const rendered = renderPitch(venue, WEEKEND, {}, FOLLOW_UP_TEMPLATES);
  return {
    ...rendered,
    htmlBody: rendered.htmlBody!.replaceAll("earlier this season", firstPitchDate),
  };
}

for (const [stage, venue] of Object.entries(FOLLOW_UP_VENUES)) {
  Deno.test(`verifyPitchAgainstTemplate: a ${stage} follow-up passes against its template`, () => {
    for (const date of ["Wednesday, September 2", "earlier this season"]) {
      const pitch = followUpPitch(venue, date);
      assertEquals(pitch.templateStage, stage);
      assertStringIncludes(pitch.htmlBody!, date);
      assertEquals(
        verifyPitchAgainstTemplate(pitch, venue, WEEKEND, {}, FOLLOW_UP_TEMPLATES),
        null,
      );
    }
  });

  Deno.test(`verifyPitchAgainstTemplate: a ${stage} follow-up refuses free text in the date slot`, () => {
    for (const text of ["last Tuesday", "Wednesday, September 2 and you never replied", ""]) {
      const pitch = followUpPitch(venue, text);
      assertNotEquals(
        verifyPitchAgainstTemplate(pitch, venue, WEEKEND, {}, FOLLOW_UP_TEMPLATES),
        null,
      );
    }
  });
}

Deno.test("verifyPitchAgainstTemplate: a never-pitched venue refuses follow-up copy", () => {
  const followUp = followUpPitch(FOLLOW_UP_VENUES["second-pitch"], "Wednesday, September 2");
  const violation = verifyPitchAgainstTemplate(
    { ...followUp, templateStage: "cold" },
    coldVenue(),
    WEEKEND,
    {},
    [...TEMPLATES, ...FOLLOW_UP_TEMPLATES],
  );
  assertNotEquals(violation, null);
});

Deno.test("verifyPitchAgainstTemplate: an already pitched venue refuses a first pitch", () => {
  for (const venue of [coldVenue(), returningVenue()]) {
    const firstPitch = renderPitch(venue, WEEKEND, {}, TEMPLATES);
    const pitched = { ...venue, lastPitchDate: "2026-09-20T12:00:00.000Z" };
    for (const templateStage of [firstPitch.templateStage, "second-pitch"]) {
      for (const templates of [TEMPLATES, [...TEMPLATES, ...FOLLOW_UP_TEMPLATES]]) {
        const pitch = { ...firstPitch, templateStage };
        assertNotEquals(
          verifyPitchAgainstTemplate(pitch, pitched, WEEKEND, {}, templates),
          null,
        );
      }
    }
  }
});

Deno.test("renderPitchesFromBackend: every preview carries the weekend dates beside the label", async () => {
  const urls: URL[] = [];
  const fetchFn = ((input: string | URL | Request) => {
    urls.push(new URL(String(input)));
    const ids = urls.at(-1)!.searchParams.get("venueIds")!.split(",");
    return Promise.resolve(
      Response.json(ids.map((venueId) => ({ venueId, venueName: "", subject: "", body: "" }))),
    );
  }) as typeof fetch;

  await renderPitchesFromBackend(
    [coldVenue(), returningVenue()],
    WEEKEND,
    {
      backendUrl: "http://backend.test",
      token: "test-token",
      tweaks: [{ venueId: "venue-cold-1", customBody: "A tweak." }],
    },
    fetchFn,
  );

  assertEquals(urls.length, 2);
  for (const url of urls) {
    assertEquals(url.searchParams.get("targetWeekend"), "2026-10-16 to 2026-10-18");
    assertEquals(url.searchParams.get("targetDates"), WEEKEND.label);
  }
});

Deno.test("renderPitchesFromBackend: refuses a venue the backend returns no draft for", async () => {
  const pitched = { ...returningVenue(), lastPitchDate: "2026-09-20T12:00:00.000Z" };
  const fresh = coldVenue();
  const fetchFn = (() => Promise.resolve(new Response("[]", { status: 200 }))) as typeof fetch;

  const err = await assertRejects(() =>
    renderPitchesFromBackend(
      [pitched, fresh],
      WEEKEND,
      { backendUrl: "http://backend.test", token: "test-token" },
      fetchFn,
    )
  );
  const message = (err as Error).message;
  assertStringIncludes(message, "no draft for 2 venue(s)");
  assertStringIncludes(
    message,
    `${pitched.name} (${pitched._id}): type PubFestivalBrewery, follow-up stage second-pitch-returning`,
  );
  assertStringIncludes(message, `${fresh.name} (${fresh._id}): type PubFestivalBrewery`);
  assertStringIncludes(message, "--exclude");
});

// Closed template fidelity verification case list (design "Template fidelity matching against
// backend rendering", D-111): web-jam-back joins introHtml + bodyHtml directly and removes only
// the literal [Custom Body] marker, so a template with no line break after the marker must pass.
const BACKEND_JOIN_CASES: {
  bodyHtml: string;
  customBody: string;
  actualHtml: string;
  pass: boolean;
}[] = [
  {
    bodyHtml: "[Custom Body]\n<p>Body</p>",
    customBody: "",
    actualHtml: "<p>Hi there,</p>\n<p>Body</p>",
    pass: true,
  },
  {
    bodyHtml: "[Custom Body]<p>Body</p>",
    customBody: "",
    actualHtml: "<p>Hi there,</p><p>Body</p>",
    pass: true,
  },
  {
    bodyHtml: "[Custom Body]\n<p>Body</p>",
    customBody: "Note",
    actualHtml: "<p>Hi there,</p><p>Note</p>\n<p>Body</p>",
    pass: true,
  },
  {
    bodyHtml: "[Custom Body]<p>Body</p>",
    customBody: "Note",
    actualHtml: "<p>Hi there,</p><p>Note</p><p>Body</p>",
    pass: true,
  },
  {
    bodyHtml: "<p>Lead</p>[Custom Body]<p>Tail</p>",
    customBody: "",
    actualHtml: "<p>Hi there,</p><p>Lead</p><p>Tail</p>",
    pass: true,
  },
  {
    bodyHtml: "<p>Body</p>",
    customBody: "",
    actualHtml: "<p>Hi there,</p><p>Body</p>",
    pass: true,
  },
  {
    bodyHtml: "[Custom Body]<p>Body</p>",
    customBody: "",
    actualHtml: "<p>Hi there,</p><p>Invented</p>",
    pass: false,
  },
  {
    bodyHtml: "[Custom Body]<p>Body</p>",
    customBody: "Note",
    actualHtml: "<p>Hi there,</p><p>Note</p><p>Changed</p>",
    pass: false,
  },
  // A mid-body marker followed by an authored newline: the backend keeps that newline, the local
  // renderer drops it but joins intro and body with a newline. Output with neither came from
  // no renderer.
  {
    bodyHtml: "<p>Lead</p>[Custom Body]\n<p>Tail</p>",
    customBody: "",
    actualHtml: "<p>Hi there,</p><p>Lead</p>\n<p>Tail</p>",
    pass: true,
  },
  {
    bodyHtml: "<p>Lead</p>[Custom Body]\n<p>Tail</p>",
    customBody: "",
    actualHtml: "<p>Hi,</p>\n<p>Lead</p><p>Tail</p>",
    pass: true,
  },
  {
    bodyHtml: "<p>Lead</p>[Custom Body]\n<p>Tail</p>",
    customBody: "",
    actualHtml: "<p>Hi there,</p><p>Lead</p><p>Tail</p>",
    pass: false,
  },
  // Copy at a mid-body marker is accepted only when the render was given a custom body.
  {
    bodyHtml: "<p>Lead</p>[Custom Body]<p>Tail</p>",
    customBody: "Note",
    actualHtml: "<p>Hi there,</p><p>Lead</p><p>Note</p><p>Tail</p>",
    pass: true,
  },
  {
    bodyHtml: "<p>Lead</p>[Custom Body]<p>Tail</p>",
    customBody: "",
    actualHtml: "<p>Hi there,</p><p>Lead</p><p>Unrequested</p><p>Tail</p>",
    pass: false,
  },
  // The slot holds the supplied custom body, escaped as the backend escapes it: a preview that
  // dropped the edit or changed it is refused.
  {
    bodyHtml: "<p>Lead</p>[Custom Body]<p>Tail</p>",
    customBody: "Tom & Jerry's",
    actualHtml: "<p>Hi there,</p><p>Lead</p><p>Tom &amp; Jerry&#39;s</p><p>Tail</p>",
    pass: true,
  },
  {
    bodyHtml: "<p>Lead</p>[Custom Body]<p>Tail</p>",
    customBody: "Note",
    actualHtml: "<p>Hi there,</p><p>Lead</p><p>Tail</p>",
    pass: false,
  },
  {
    bodyHtml: "<p>Lead</p>[Custom Body]<p>Tail</p>",
    customBody: "Note",
    actualHtml: "<p>Hi there,</p><p>Lead</p><p>A different paragraph</p><p>Tail</p>",
    pass: false,
  },
  // A body with no marker: the backend appends the supplied edit after the body, and nothing
  // when none was supplied.
  {
    bodyHtml: "<p>Body</p>",
    customBody: "Note",
    actualHtml: "<p>Hi there,</p><p>Body</p>\n<p>Note</p>",
    pass: true,
  },
  {
    bodyHtml: "<p>Body</p>",
    customBody: "",
    actualHtml: "<p>Hi there,</p><p>Body</p>\n<p>Note</p>",
    pass: false,
  },
  {
    bodyHtml: "<p>Body</p>",
    customBody: "Note",
    actualHtml: "<p>Hi there,</p><p>Body</p>",
    pass: false,
  },
  // The backend runs its voice-rule sanitizer over the body after inserting the edit.
  {
    bodyHtml: "<p>Lead</p>[Custom Body]<p>Tail</p>",
    customBody: "Reaching out because Friday is open.",
    actualHtml: "<p>Hi there,</p><p>Lead</p><p>Connecting because Friday is open.</p><p>Tail</p>",
    pass: true,
  },
  {
    bodyHtml: "<p>Lead</p>[Custom Body]<p>Tail</p>",
    customBody: "Reaching out because Friday is open.",
    actualHtml: "<p>Hi there,</p><p>Lead</p><p>Reaching out because Friday is open.</p><p>Tail</p>",
    pass: false,
  },
];

for (const c of BACKEND_JOIN_CASES) {
  const label = `${JSON.stringify(c.bodyHtml)} / customBody ${JSON.stringify(c.customBody)}`;
  Deno.test(
    `verifyPitchAgainstTemplate: backend direct join ${label} ${c.pass ? "passes" : "is refused"}`,
    () => {
      const template: EmailTemplate = {
        type: "PubFestivalBrewery",
        stage: "cold",
        introHtml: "<p>Hi [Contact Name],</p>",
        bodyHtml: c.bodyHtml,
      };
      const venue = coldVenue({ _id: "venue-join-1", contactName: undefined });
      const pitch: PitchEmail = {
        venueId: venue._id,
        venueName: venue.name,
        to: venue.email!,
        subject: "Subject",
        body: "",
        htmlBody: c.actualHtml,
        templateType: "PubFestivalBrewery",
        templateStage: "cold",
        customBody: c.customBody || undefined,
      };
      const violation = verifyPitchAgainstTemplate(pitch, venue, WEEKEND, {}, [template]);
      if (c.pass) {
        assertEquals(violation, null);
        // Wrapped in the backend's dark-mode markup, the same email is judged identically.
        const wrapped = { ...pitch, htmlBody: wrapDarkEmail(c.actualHtml) };
        assertEquals(verifyPitchAgainstTemplate(wrapped, venue, WEEKEND, {}, [template]), null);
      } else {
        assertNotEquals(violation, null);
        assertStringIncludes(violation!.reason, "diverges from stored template");
      }
    },
  );
}
