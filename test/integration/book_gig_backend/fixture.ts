// test/integration/book_gig_backend/fixture.ts — the fictitious April 2–4, 2027 data the
// real-backend /book-gig test seeds, at the dated example's counts: 211 historically approved
// venues (193 silent venues pitched twice and 18 that since replied, declined or filled) and
// 15 eligible first pitches, 13 of them newly mined. The expected run is exactly the 208
// eligible IDs. Follow-ups cycle through cold, returning (a past gig) and upcoming (a booked
// gig). The named venues below are the ones the test checks one by one.

export const BATCH = "2027-04-02-to-2027-04-04";

// Black and white 1x1 PNGs. Only the bytes change when the photo is replaced.
export async function pngPhotoCids() {
  const photos = [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==",
  ];
  return await Promise.all(photos.map(async (data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return `footerphoto-${digest.toHex()}.png`;
  }));
}

export const oid = (n: number) => `66000000000000000000${String(n).padStart(4, "0")}`;

export type Relation = "cold" | "returning" | "upcoming";
export interface FixtureVenue {
  _id: string;
  name: string;
  contact: string;
  relation?: Relation;
  /** For a dropped venue: the outreach status that took it out of the run. */
  status?: string;
}

let next = 0;
const make = (name: string, extra: Partial<FixtureVenue> = {}): FixtureVenue => {
  next += 1;
  return { _id: oid(next), name, contact: `Contact${next}`, ...extra };
};

export const V = {
  coldFollowUp: make("Fixture Cold Follow-up Taproom", { contact: "Avery", relation: "cold" }),
  returningFollowUp: make("Fixture Returning Hall", { contact: "Blake", relation: "returning" }),
  upcomingFollowUp: make("Fixture Upcoming Cellar", { contact: "Casey", relation: "upcoming" }),
  mined: make("Fixture Newly Mined Brewery", { contact: "Devon" }),
  otherFirst: make("Fixture First Pitch Cafe", { contact: "Emery" }),
  replied: make("Fixture Replied Pub", { contact: "Finley", status: "replied" }),
  filled: make("Fixture Filled Saloon", { contact: "Gray", status: "target-filled" }),
};

const RELATIONS: Relation[] = ["cold", "returning", "upcoming"];
const DROP_STATUSES = ["replied", "not-interested", "target-filled"];

export const FOLLOW_UPS: FixtureVenue[] = [
  V.coldFollowUp,
  V.returningFollowUp,
  V.upcomingFollowUp,
  ...Array.from(
    { length: 190 },
    (_, i) => make(`Fixture Follow-up Venue ${i + 1}`, { relation: RELATIONS[i % 3] }),
  ),
];
export const MINED: FixtureVenue[] = [
  V.mined,
  ...Array.from({ length: 12 }, (_, i) => make(`Fixture Mined Venue ${i + 1}`)),
];
export const OTHER_FIRST: FixtureVenue[] = [V.otherFirst, make("Fixture First Pitch Bistro")];
export const DROPPED_VENUES: FixtureVenue[] = [
  V.replied,
  V.filled,
  ...Array.from(
    { length: 16 },
    (_, i) => make(`Fixture Dropped Venue ${i + 1}`, { status: DROP_STATUSES[i % 3] }),
  ),
];

export const RUN = [...FOLLOW_UPS, ...MINED, ...OTHER_FIRST].map((v) => v._id);
export const DROPPED = DROPPED_VENUES.map((v) => v._id);
export const OLD_APPROVAL = "2026-10-20T12:00:00.000Z";
/** The two earlier pitches of every historically approved venue; the first fills the date. */
export const PITCHES = ["2026-10-15T12:00:00.000Z", "2026-11-01T12:00:00.000Z"];
export const emailOf = (id: string) => `booking-${id}@example.invalid`;

/** The follow-up template stage each relationship takes. */
export const FOLLOW_UP_STAGE: Record<Relation, string> = {
  cold: "second-pitch",
  returning: "second-pitch-returning",
  upcoming: "second-pitch-upcoming",
};

export const template = (stage: string, line: string) => ({
  type: "PubFestivalBrewery",
  stage,
  subject: stage.startsWith("second-pitch")
    ? "Following up - Josh & Maria at [Venue Name]"
    : "Josh & Maria Music Performance Inquiry - [Venue Name]",
  introHtml: `<p>Hi [Contact Name],</p>\n<p>${line}</p>`,
  bodyHtml: "[Custom Body]\n<p>Is [Target Dates] open for [Booking Period]?</p>\n" +
    "<p>Best,<br>Josh &amp; Maria</p>",
  footerPhotoRef: "footer-josh-maria",
  active: true,
});

/** Fictitious venues, all six templates, past and upcoming gigs, pitch history, approval. */
export function seedScript(): string {
  const ejson = (v: unknown) => `EJSON.parse(${JSON.stringify(JSON.stringify(v))})`;
  const id = (hex: string) => ({ $oid: hex });
  const date = (iso: string) => ({ $date: iso });
  const all = [...FOLLOW_UPS, ...MINED, ...OTHER_FIRST, ...DROPPED_VENUES];
  const venues = all.map((v) => ({
    _id: id(v._id),
    name: v.name,
    contactName: v.contact,
    email: emailOf(v._id),
    city: "Salem",
    usState: "VA",
    venueType: "PubFestivalBrewery",
    status: "active",
    outreachEligible: true,
    bookingStatus: "booking",
  }));
  const weekend = {
    start: date("2027-04-02T00:00:00.000Z"),
    end: date("2027-04-04T00:00:00.000Z"),
  };
  const pitched = (venueId: string, status: string, sentAt: string, step: number) => ({
    venueId: id(venueId),
    templateUsed: "PubFestivalBrewery",
    targetDates: "April 2–4, 2027",
    targetWeekend: weekend,
    bookingPeriod: "April 2027",
    status,
    sentAt: date(sentAt),
    step,
  });
  const gig = (v: FixtureVenue, iso: string) => ({
    venue: v.name,
    venueId: id(v._id),
    datetime: date(iso),
    city: "Salem",
    usState: "VA",
  });
  const gigs = FOLLOW_UPS.flatMap((v) =>
    v.relation === "returning"
      ? [gig(v, "2026-01-10T23:00:00.000Z")]
      : v.relation === "upcoming"
      ? [gig(v, "2027-06-19T23:00:00.000Z")]
      : []
  );
  const outreaches = [
    ...FOLLOW_UPS.flatMap((v) => PITCHES.map((at, i) => pitched(v._id, "sent", at, i + 1))),
    ...DROPPED_VENUES.flatMap((v) => [
      pitched(v._id, "sent", PITCHES[0], 1),
      pitched(v._id, v.status!, PITCHES[1], 2),
    ]),
  ];
  const history = [...FOLLOW_UPS.map((v) => v._id), ...DROPPED];
  return `
    db.venues.insertMany(${ejson(venues)});
    db.templates.insertMany(${
    ejson([
      template("cold", "My wife and I play as Josh and Maria, an acoustic duo from Salem, VA."),
      template("returning", "We loved playing [Venue Name] last time."),
      template("upcoming", "We are looking forward to [Next Gig Date]."),
      template("second-pitch", "Just following up on my note from [First Pitch Date]."),
      template(
        "second-pitch-returning",
        "We loved playing for you. I wrote on [First Pitch Date].",
      ),
      template("second-pitch-upcoming", "See you [Next Gig Date]. I wrote on [First Pitch Date]."),
    ])
  });
    db.gigs.insertMany(${ejson(gigs)});
    db.outreaches.insertMany(${ejson(outreaches)});
    db.outreachvenueapprovals.insertOne(${
    ejson({
      batchId: BATCH,
      weekend: BATCH,
      targetWeekend: weekend,
      approver: "Josh",
      approvedAt: date(OLD_APPROVAL),
      venueIds: history.map(id),
      activeVenueIds: history.map(id),
      venueApprovals: history.map((v) => ({ venueId: id(v), approvedAt: date(OLD_APPROVAL) })),
      revision: "seeded-revision-1",
    })
  });
  `;
}
