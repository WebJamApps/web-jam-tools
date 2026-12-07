// test/integration/book_gig_backend/fixture.ts — the fictitious April 2–4, 2027 data the
// real-backend /book-gig test seeds: three silent follow-ups (cold, returning, upcoming), one
// newly mined and one other first pitch, and two historically approved venues that since
// replied or filled, with the stored approval naming the follow-ups and the dropped two.

export const BATCH = "2027-04-02-to-2027-04-04";

export const oid = (n: number) => `66000000000000000000${String(n).padStart(4, "0")}`;
export const V = {
  coldFollowUp: { _id: oid(1), name: "Fixture Cold Follow-up Taproom", contact: "Avery" },
  returningFollowUp: { _id: oid(2), name: "Fixture Returning Hall", contact: "Blake" },
  upcomingFollowUp: { _id: oid(3), name: "Fixture Upcoming Cellar", contact: "Casey" },
  mined: { _id: oid(4), name: "Fixture Newly Mined Brewery", contact: "Devon" },
  otherFirst: { _id: oid(5), name: "Fixture First Pitch Cafe", contact: "Emery" },
  replied: { _id: oid(6), name: "Fixture Replied Pub", contact: "Finley" },
  filled: { _id: oid(7), name: "Fixture Filled Saloon", contact: "Gray" },
};
export const FOLLOW_UPS = [V.coldFollowUp, V.returningFollowUp, V.upcomingFollowUp];
export const RUN = [...FOLLOW_UPS, V.mined, V.otherFirst].map((v) => v._id);
export const DROPPED = [V.replied, V.filled].map((v) => v._id);
export const OLD_APPROVAL = "2026-10-20T12:00:00.000Z";
export const emailOf = (id: string) => `booking-${id}@example.invalid`;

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
  const venues = Object.values(V).map((v) => ({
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
  const pitched = (venueId: string, status: string) => ({
    venueId: id(venueId),
    templateUsed: "PubFestivalBrewery",
    targetDates: "April 2–4, 2027",
    targetWeekend: weekend,
    bookingPeriod: "April 2027",
    status,
    sentAt: date("2026-11-01T12:00:00.000Z"),
    step: 1,
  });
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
    db.gigs.insertMany(${
    ejson([
      {
        venue: V.returningFollowUp.name,
        venueId: id(V.returningFollowUp._id),
        datetime: date("2026-01-10T23:00:00.000Z"),
        city: "Salem",
        usState: "VA",
      },
      {
        venue: V.upcomingFollowUp.name,
        venueId: id(V.upcomingFollowUp._id),
        datetime: date("2027-06-19T23:00:00.000Z"),
        city: "Salem",
        usState: "VA",
      },
    ])
  });
    db.outreaches.insertMany(${
    ejson([
      ...FOLLOW_UPS.map((v) => pitched(v._id, "sent")),
      pitched(V.replied._id, "replied"),
      pitched(V.filled._id, "target-filled"),
    ])
  });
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
