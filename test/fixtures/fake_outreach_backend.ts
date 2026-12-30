// test/fixtures/fake_outreach_backend.ts — a stateful stand-in for the web-jam-back outreach
// routes /book-gig calls, holding the approval rules web-jam-back applies since run revisions:
// Gate 1 writes conditional on the revision read, a run list inside a weekend history that only
// widens, Gate 2 bound to one Gate 1 revision, a preflight that refuses anything but the run's
// due venues with their approved copy, a send loop with a recording mail transport, and the
// stored weekend report. Every venue, address and value is a made-up fixture.

import { renderPitch } from "../../src/book-gig/pitch.ts";
import { computeDraftFingerprint } from "../../src/book-gig/outreach_api.ts";
import type {
  CandidateVenue,
  EmailTemplate,
  Gate1ApprovalRecord,
  Gate2ApprovalRecord,
  OutreachCampaignRecord,
  TargetWeekend,
} from "../../src/book-gig/types.ts";

export const FAKE_BACKEND_URL = "https://fake-backend.example.invalid";
export const CC = ["josh@example.invalid", "maria@example.invalid"];

const TYPE = "PubFestivalBrewery" as const;
const FIRST = (stage: "cold" | "returning" | "upcoming", line: string): EmailTemplate => ({
  type: TYPE,
  footerPhotoRef: "footer-josh-maria",
  stage,
  subject: "Josh & Maria Music Performance Inquiry - [Venue Name]",
  introHtml: `<p>Hi [Contact Name],</p>\n<p>${line}</p>`,
  bodyHtml: `[Custom Body]\n<p>Is [Target Dates] open for [Booking Period]?</p>`,
});
const FOLLOW = (stage: string, line: string): EmailTemplate => ({
  type: TYPE,
  footerPhotoRef: "footer-josh-maria",
  stage: stage as EmailTemplate["stage"],
  subject: "Booking Josh & Maria - [Venue Name]",
  introHtml: `<p>Hi [Contact Name],</p>\n<p>${line}</p>`,
  bodyHtml: `[Custom Body]\n<p>Is [Target Dates] still open?</p>`,
});

/** One template per stage, first pitches and follow-ups, for the one venue type fixtures use. */
export const FAKE_TEMPLATES: EmailTemplate[] = [
  FIRST("cold", "My wife and I play as Josh and Maria, an acoustic duo out of Salem, VA."),
  FIRST("returning", "We loved playing [Venue Name] last time."),
  FIRST("upcoming", "We are looking forward to [Next Gig Date]."),
  FOLLOW("second-pitch", "Just following up on my note from [First Pitch Date]."),
  FOLLOW("second-pitch-returning", "We loved playing for you. I wrote on [First Pitch Date]."),
  FOLLOW("second-pitch-upcoming", "See you [Next Gig Date]. I wrote on [First Pitch Date]."),
];

export interface Delivery {
  venueId: string;
  to: string;
  cc: string[];
  subject: string;
  html: string;
  sentAt: string;
}

export interface FakeBackendOptions {
  weekend: TargetWeekend;
  /** What GET /outreach/candidates returns, excluded venues included. */
  candidates: CandidateVenue[];
  /** venueId -> the date text the backend fills `[First Pitch Date]` with. */
  firstPitchDates?: Record<string, string>;
  storedGate1?: Gate1ApprovalRecord;
  /** How many venues one POST /outreach/batch call sends. */
  sendsPerCall?: number;
}

interface Dispatch {
  venueIds: string[];
  attempted: Set<string>;
  venueApprovalRevision: string;
  draftApprovalRevision: string;
  customizations: Map<string, { customIntro?: string; customBody?: string }>;
  targetDates: string;
  bookingPeriod?: string;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const refuse = (status: number, message: string) => json({ message }, status);

/** What web-jam-back serves a report link whose publish was replaced (D-113). */
export const REPLACED_REPORT_PAGE =
  "<!DOCTYPE html><html><body><h1>This report link has been replaced</h1></body></html>";

export class FakeOutreachBackend {
  readonly weekend: TargetWeekend;
  candidates: CandidateVenue[];
  readonly firstPitchDates: Record<string, string>;
  gate1: Gate1ApprovalRecord | null;
  gate2: Gate2ApprovalRecord | null = null;
  report: string | null = null;
  /** The stored report's publishToken; a `?v=` naming another publish gets 410. */
  reportPublishToken: string | null = null;
  readonly delivered: Delivery[] = [];
  readonly requests: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  /** Every preview request's query, so tests can check the weekend and label sent. */
  readonly previewQueries: URLSearchParams[] = [];
  /** Set to make the preview drop, duplicate or add a venue. */
  previewTamper?: (drafts: Record<string, unknown>[]) => Record<string, unknown>[];
  /** Set to intercept the delivery route: POST /outreach/batch is refused before it runs. */
  blockDelivery = false;
  /** Outreach records GET /outreach lists besides one per delivery; set to fail the read. */
  outreachRecords: OutreachCampaignRecord[] | "fail" = [];
  private readonly dispatches = new Map<string, Dispatch>();
  private readonly sendsPerCall: number;
  private sequence = 0;

  constructor(options: FakeBackendOptions) {
    this.weekend = options.weekend;
    this.candidates = options.candidates;
    this.firstPitchDates = options.firstPitchDates ?? {};
    this.gate1 = options.storedGate1 ?? null;
    this.sendsPerCall = options.sendsPerCall ?? 1000;
  }

  /** Requests to one route, by method and path prefix. */
  calls(method: string, pathPrefix: string) {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(pathPrefix));
  }

  /** The run the stored Gate 1 approval names. */
  runIds(): string[] {
    return this.gate1?.activeVenueIds ?? this.gate1?.venueIds ?? [];
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = init?.method || "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    this.requests.push({ method, path: url.pathname, body });
    const p = url.pathname;
    if (method === "GET" && p === "/outreach/candidates") return json(this.candidates);
    if (method === "GET" && p === "/template") return json(FAKE_TEMPLATES);
    if (method === "GET" && p === "/outreach/preview") return json(this.preview(url.searchParams));
    if (p.startsWith("/outreach/approval/venue-set")) {
      return method === "POST" ? this.recordGate1(body!) : this.read(this.gate1);
    }
    if (p.startsWith("/outreach/approval/draft-fingerprints")) {
      return method === "POST" ? this.recordGate2(body!) : this.read(this.gate2);
    }
    if (p.startsWith("/outreach/report")) {
      if (method === "POST") {
        const token = body!.publishToken;
        if (token !== undefined && typeof token !== "string") {
          return refuse(400, "publishToken must be a string");
        }
        this.report = String(body!.htmlContent);
        this.reportPublishToken = token?.trim() || null;
        return json({ ok: true }, 201);
      }
      if (this.report === null) return new Response("not found", { status: 404 });
      // web-jam-back's publish-token check (D-113): a link naming another publish is refused.
      const v = url.searchParams.getAll("v");
      if (v.length && (v.length > 1 || !v[0].trim() || v[0].trim() !== this.reportPublishToken)) {
        return new Response(REPLACED_REPORT_PAGE, {
          status: 410,
          headers: { "Cache-Control": "no-store" },
        });
      }
      return new Response(this.report, {
        status: 200,
        headers: { "Cache-Control": "public, max-age=300" },
      });
    }
    if (method === "GET" && p === "/outreach") {
      if (this.outreachRecords === "fail") return refuse(500, "outreach records unavailable");
      return json([...this.outreachRecords, ...this.delivered.map((d) => this.record(d))]);
    }
    if (method === "POST" && p === "/outreach/batch/preflight") return this.preflight(body!);
    if (method === "POST" && p === "/outreach/batch") return await this.send(body!);
    return new Response(`fake backend has no route ${method} ${p}`, { status: 404 });
  };

  private record(d: Delivery): OutreachCampaignRecord {
    return {
      _id: `outreach-${d.venueId}`,
      venueId: d.venueId,
      status: "sent",
      sentAt: d.sentAt,
      targetWeekend: { start: this.weekend.start, end: this.weekend.end },
    };
  }

  private read(record: unknown) {
    return record ? json(record) : new Response("not found", { status: 404 });
  }

  private nextRevision(prefix: string) {
    this.sequence += 1;
    return `${prefix}-rev-${this.sequence}`;
  }

  private recordGate1(body: Record<string, unknown>) {
    const history = (body.venueIds as string[]) ?? [];
    const active = (body.activeVenueIds as string[] | undefined) ?? history;
    const renewed = (body.reapproveVenueIds as string[] | undefined) ?? [];
    if (!active.length || !active.every((id) => history.includes(id))) {
      return refuse(400, "activeVenueIds must be a non-empty unique subset of venueIds");
    }
    if (!renewed.every((id) => active.includes(id))) {
      return refuse(400, "reapproveVenueIds must be a unique subset of activeVenueIds");
    }
    const stored = this.gate1;
    const current = stored?.revision ?? null;
    if (body.expectedRevision !== undefined && body.expectedRevision !== current) {
      return refuse(409, "Gate 1 venue approval changed since it was read");
    }
    if (stored && stored.venueIds.some((id) => !history.includes(id))) {
      return refuse(
        400,
        "Gate 1 venue set may only be widened; carried-over venues cannot be removed",
      );
    }
    const now = new Date().toISOString();
    const prior = new Map((stored?.venueApprovals ?? []).map((a) => [a.venueId, a.approvedAt]));
    const previous = new Set(stored?.venueIds ?? []);
    this.gate1 = {
      batchId: String(body.batchId),
      weekend: String(body.weekend),
      venueIds: history,
      activeVenueIds: active,
      venueApprovals: history.flatMap((id) =>
        !previous.has(id) || renewed.includes(id)
          ? [{ venueId: id, approvedAt: now }]
          : prior.has(id)
          ? [{ venueId: id, approvedAt: prior.get(id)! }]
          : []
      ),
      revision: this.nextRevision("gate1"),
      approver: String(body.approver),
      approvedAt: now,
    };
    return json(this.gate1, stored ? 200 : 201);
  }

  private recordGate2(body: Record<string, unknown>) {
    if (!this.gate1) {
      return refuse(409, "no Gate 1 venue approval exists; approve the venues first");
    }
    if (body.venueApprovalRevision !== this.gate1.revision) {
      return refuse(409, "Gate 1 venue approval changed since these drafts were reviewed");
    }
    const fps = body.draftFingerprints as { venueId: string; fingerprint: string }[];
    const run = new Set(this.runIds());
    const outside = fps.filter((f) => !run.has(f.venueId)).map((f) => f.venueId);
    if (outside.length) {
      return refuse(
        400,
        `draftFingerprints name venues outside this run's approved list: ${outside}`,
      );
    }
    this.gate2 = {
      batchId: String(body.batchId),
      weekend: String(body.weekend),
      draftFingerprints: fps,
      venueApprovalRevision: this.gate1.revision,
      revision: this.nextRevision("gate2"),
      approver: String(body.approver),
    };
    return json(this.gate2, 201);
  }

  /** The backend's rendering: the stored template, with the real first-pitch date filled in. */
  render(
    venueId: string,
    targetDates: string,
    custom: { customIntro?: string; customBody?: string },
  ) {
    const venue = this.candidates.find((c) => c._id === venueId);
    if (!venue) return null;
    const weekend = { ...this.weekend, label: targetDates };
    const pitch = renderPitch(venue, weekend, custom, FAKE_TEMPLATES);
    const date = this.firstPitchDates[venueId];
    const html = date ? pitch.htmlBody!.replaceAll("earlier this season", date) : pitch.htmlBody!;
    return { subject: pitch.subject, html, stage: pitch.templateStage, venue };
  }

  private preview(q: URLSearchParams) {
    this.previewQueries.push(q);
    const custom = {
      customIntro: q.get("customIntro") ?? undefined,
      customBody: q.get("customBody") ?? undefined,
    };
    const drafts: Record<string, unknown>[] = (q.get("venueIds") ?? "").split(",").flatMap((id) => {
      const r = this.render(id, q.get("targetDates") ?? "", custom);
      return r
        ? [{
          venueId: id,
          venueName: r.venue.name,
          subject: r.subject,
          body: r.html,
          templateStage: r.stage,
        }]
        : [];
    });
    return this.previewTamper ? this.previewTamper(drafts) : drafts;
  }

  /** The run's venues still due: not yet sent under this approval. */
  private dueIds(): string[] {
    const sent = new Set(this.delivered.map((d) => d.venueId));
    return this.runIds().filter((id) => !sent.has(id));
  }

  private preflight(body: Record<string, unknown>) {
    if (!this.gate1) return refuse(403, "dispatch refused: Gate 1 venue-set approval is missing");
    if (!this.gate2) {
      return refuse(403, "dispatch refused: Gate 2 draft fingerprint approval is missing");
    }
    if (
      body.venueApprovalRevision !== undefined && body.venueApprovalRevision !== this.gate1.revision
    ) {
      return refuse(409, "dispatch refused: Gate 1 venue approval changed since it was read");
    }
    if (this.gate2.venueApprovalRevision !== this.gate1.revision) {
      return refuse(
        403,
        "dispatch refused: Gate 2 copy approval belongs to an earlier venue approval",
      );
    }
    const batch = (body.venueIds as string[]) ?? [];
    const due = this.dueIds();
    if (batch.length !== due.length || !due.every((id) => batch.includes(id))) {
      return refuse(
        403,
        "dispatch refused: Gate 1 venue-set approval does not match batch venueIds",
      );
    }
    const approved = new Map(this.gate2.draftFingerprints.map((f) => [f.venueId, f.fingerprint]));
    const customizations = new Map(
      ((body.venueCustomizations as {
        venueId: string;
        customIntro?: string;
        customBody?: string;
      }[]) ?? [])
        .map((c) => [c.venueId, { customIntro: c.customIntro, customBody: c.customBody }]),
    );
    for (const id of batch) {
      const r = this.render(id, String(body.targetDates), customizations.get(id) ?? {});
      const fp = r && computeDraftFingerprint({ subject: r.subject, body: r.html });
      if (!fp || approved.get(id) !== fp) {
        return refuse(
          403,
          `dispatch refused: the rendered email for ${id} does not match its approved fingerprint`,
        );
      }
    }
    const dispatchId = this.nextRevision("dispatch");
    this.dispatches.set(dispatchId, {
      venueIds: batch,
      attempted: new Set(),
      venueApprovalRevision: this.gate1.revision!,
      draftApprovalRevision: this.gate2.revision!,
      customizations,
      targetDates: String(body.targetDates),
      bookingPeriod: body.bookingPeriod as string | undefined,
    });
    return json({ dispatchId, venueCount: batch.length });
  }

  private async send(body: Record<string, unknown>) {
    if (this.blockDelivery) return refuse(599, "delivery route intercepted by the test");
    const dispatch = this.dispatches.get(String(body.dispatchId));
    if (!dispatch) return refuse(403, "dispatch refused: unknown dispatch id");
    if (
      dispatch.venueApprovalRevision !== this.gate1?.revision ||
      dispatch.draftApprovalRevision !== this.gate2?.revision
    ) {
      return refuse(403, "dispatch refused: approval records changed since preflight check");
    }
    const records: { venueId: string }[] = [];
    for (const id of dispatch.venueIds) {
      if (records.length >= this.sendsPerCall) break;
      if (dispatch.attempted.has(id)) continue;
      dispatch.attempted.add(id);
      const r = this.render(id, dispatch.targetDates, dispatch.customizations.get(id) ?? {})!;
      this.delivered.push({
        venueId: id,
        to: r.venue.email!,
        cc: CC,
        subject: r.subject,
        html: r.html,
        sentAt: new Date().toISOString(),
      });
      records.push({ venueId: id });
      await Promise.resolve();
    }
    const remaining = dispatch.venueIds.filter((id) => !dispatch.attempted.has(id)).length;
    return json({ sent: records.length, skipped: [], records, remaining });
  }
}
