// test/book_gig_real_backend.test.ts — /book-gig against an isolated, real web-jam-back, one
// separate command invocation per step, as Josh runs it, on the full synthetic April set:
// discovery of the 208 eligible venues, venue approval, the review with one edited follow-up,
// copy approval, a real preflight for exactly those 208 with delivery intercepted, then the
// send loop with the backend's mail transport replaced by a recording fake.
//
// Design: ~/Dropbox/web-jam-llms/gig-outreach/gig-outreach-design-2026-09-18.md, "Sending the
// April eligible list through both approvals", "What proves the blocker fixed".
//
// Opt-in, because it needs Docker (mongo:7) and a built web-jam-back checkout at the dev branch
// (npm ci --ignore-scripts && npx tsc -p tsconfig.prod.json):
//   BOOK_GIG_BACKEND_DIR=/path/to/web-jam-back deno test -A test/book_gig_real_backend.test.ts
// Nothing is mailed: the backend's nodemailer is the fake in test/integration/book_gig_backend.

import { assert, assertEquals, assertNotEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl } from "@std/path";
import { BatchDispatchError, dispatchBatchOutreach } from "../src/book-gig/outreach_api.ts";
import { extractRunDataFromHtml } from "../src/book-gig/html.ts";
import { parseTargetWeekend } from "../src/book-gig/parser.ts";
import type { DraftReview, PitchEmail } from "../src/book-gig/types.ts";
import { type Backend, startBackend } from "./integration/book_gig_backend/harness.ts";
import {
  BATCH,
  DROPPED,
  emailOf,
  FOLLOW_UP_STAGE,
  FOLLOW_UPS,
  MINED,
  OLD_APPROVAL,
  OTHER_FIRST,
  pngPhotoCids,
  RUN,
  seedScript,
  V,
} from "./integration/book_gig_backend/fixture.ts";

const BACKEND_DIR = Deno.env.get("BOOK_GIG_BACKEND_DIR");
const CLI = fromFileUrl(new URL("../src/book-gig/cli.ts", import.meta.url));
const APRIL = "Apr 2-4 2027";
const WEEKEND = parseTargetWeekend(APRIL);
const EDIT = "We just added a Saturday matinee if that suits you better.";

interface CliRun {
  code: number;
  output: string;
}

async function cli(backend: Backend, home: string, ...args: string[]): Promise<CliRun> {
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-all", CLI, ...args, "--no-open"],
    env: {
      HOME: home,
      WEB_JAM_BACK_URL: backend.url,
      WEB_JAM_LLM_TOKEN: backend.token,
      NO_COLOR: "1",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  return { code: out.code, output: dec.decode(out.stdout) + dec.decode(out.stderr) };
}

/** The IDs the last publishing invocation printed: what Josh was shown, and what he approves. */
const lastShown: { list?: string; drafts?: string } = {};

async function ok(backend: Backend, home: string, ...args: string[]) {
  const named = [...args];
  if (args.includes("--record-gate1") && lastShown.list) named.push("--shown-list", lastShown.list);
  if (args.includes("--record-gate2") && lastShown.drafts) {
    named.push("--shown-drafts", lastShown.drafts);
  }
  const r = await cli(backend, home, ...named);
  assertEquals(r.code, 0, `book-gig ${named.join(" ")} failed:\n${r.output.slice(-3000)}`);
  lastShown.list = r.output.match(/Eligible list ID shown: (\w+)/)?.[1] ?? lastShown.list;
  lastShown.drafts = r.output.match(/Email drafts ID shown: (\w+)/)?.[1] ?? lastShown.drafts;
  return r;
}

async function readJson(backend: Backend, path: string) {
  const res = await fetch(`${backend.directUrl}${path}`, {
    headers: { Authorization: `Bearer ${backend.token}` },
  });
  assert(res.ok, `GET ${path}: HTTP ${res.status}`);
  return await res.json();
}

async function storedReview(backend: Backend): Promise<DraftReview> {
  const res = await fetch(`${backend.directUrl}/outreach/report/${BATCH}`, {
    headers: { Authorization: `Bearer ${backend.token}` },
  });
  assert(res.ok, `report: HTTP ${res.status}`);
  const text = await res.text();
  let html = text;
  try {
    const parsed = JSON.parse(text);
    html = parsed.htmlContent ?? parsed.report?.htmlContent ?? text;
  } catch { /* already HTML */ }
  const review = extractRunDataFromHtml(html)?.draftReview;
  assert(review, "no review stored with the weekend report");
  return review;
}

const sameSet = (a: string[], b: string[]) => assertEquals([...a].sort(), [...b].sort());

Deno.test({
  name: "real backend: verify current photo metadata before approval and again before delivery",
  ignore: !BACKEND_DIR,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const [original, replacement] = await pngPhotoCids();
    assertNotEquals(original, replacement);
    const backend = await startBackend(BACKEND_DIR!, seedScript());
    const home = await Deno.makeTempDir({ prefix: "book-gig-photo-home-" });
    try {
      // The deployed reader must precede the backend change. Adapt only the two
      // read responses. The approvals, stored review and transport are real fixture routes.
      let current: string | null = original;
      let unavailable = false;
      let corruptOne = false;
      backend.overrideRead = (path, reply) => {
        if (path === "/template" && Array.isArray(reply)) {
          if (unavailable) return new Response(null, { status: 503 });
          return Response.json(reply.map((record) => ({
            ...record,
            footerPhotoCid: record.stage === "cold" ? current : original,
          })));
        }
        if (path === "/outreach/preview" && Array.isArray(reply)) {
          return Response.json(reply.map((draft) => ({
            ...draft,
            body: draft.body.replace(
              'cid:footerphoto"',
              `cid:${corruptOne && draft.venueId === V.mined._id ? replacement : original}"`,
            ),
          })));
        }
      };
      await ok(backend, home, APRIL, "all");
      await ok(backend, home, "--record-gate1", APRIL, "all");
      await ok(backend, home, "--gate2", APRIL);
      const review = await storedReview(backend);
      assertEquals(review.drafts.length, RUN.length);
      for (const draft of review.drafts) assertStringIncludes(draft.htmlBody, `cid:${original}"`);

      await t.step("one mismatched footer refuses the entire copy approval", async () => {
        corruptOne = true;
        const result = await cli(
          backend,
          home,
          "--record-gate2",
          APRIL,
          "--confirm-all",
          "--shown-drafts",
          lastShown.drafts!,
        );
        assertNotEquals(result.code, 0);
        assertStringIncludes(result.output, "1 rendered email(s) diverge");
        assertStringIncludes(result.output, V.mined.name);
        assert(
          !backend.records.some((r) =>
            r.method === "POST" && r.path === "/outreach/approval/draft-fingerprints"
          ),
        );
        assertEquals((await backend.deliveries()).length, 0);
        corruptOne = false;
      });
      await ok(backend, home, "--record-gate2", APRIL, "--confirm-all");
      for (const problem of ["PNG replaced", "unknown identifier", "lookup unavailable"]) {
        await t.step(`${problem} after approval stops the batch before preflight`, async () => {
          current = problem === "PNG replaced" ? replacement : null;
          unavailable = problem === "lookup unavailable";
          const result = await cli(backend, home, "--send", APRIL, "--confirm-drafts");
          assertNotEquals(result.code, 0);
          assertStringIncludes(
            result.output,
            unavailable ? "without stored template metadata" : "footer diverges",
          );
          assert(!backend.records.some((r) => r.path.startsWith("/outreach/batch")));
          assertEquals((await backend.deliveries()).length, 0);
        });
      }
    } finally {
      await backend.stop();
      await Deno.remove(home, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "real backend: separate invocations carry the approved run and reviewed copy to a real preflight",
  ignore: !BACKEND_DIR,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const backend = await startBackend(BACKEND_DIR!, seedScript());
    const home = await Deno.makeTempDir({ prefix: "book-gig-it-home-" });
    try {
      let revision = "";
      let review!: DraftReview;

      await t.step("discovery lists exactly the 208 eligible venues", async () => {
        assertEquals(RUN.length, 208);
        assertEquals(new Set(RUN).size, 208);
        const r = await ok(backend, home, APRIL, "all");
        assertStringIncludes(r.output, `Eligible Candidate Venues for ${WEEKEND.label} (208):`);
      });

      await t.step(
        "venue approval keeps the history, approves the run and renews follow-ups",
        async () => {
          await ok(backend, home, "--record-gate1", APRIL, "all");
          const gate1 = await readJson(backend, `/outreach/approval/venue-set/${BATCH}`);
          revision = gate1.revision;
          assert(revision && revision !== "seeded-revision-1", "a new revision was recorded");
          sameSet(gate1.activeVenueIds.map(String), RUN);
          sameSet(gate1.venueIds.map(String), [...RUN, ...DROPPED]);
          const times = new Map<string, string>(
            gate1.venueApprovals.map((a: { venueId: string; approvedAt: string }) => [
              String(a.venueId),
              a.approvedAt,
            ]),
          );
          for (const id of DROPPED) assertEquals(times.get(id), OLD_APPROVAL, `${id} was renewed`);
          for (const v of FOLLOW_UPS) {
            assertNotEquals(times.get(v._id), OLD_APPROVAL, `${v.name} not renewed`);
          }
        },
      );

      await t.step(
        "the review drafts the run, and an edit carries into the next invocation",
        async () => {
          await ok(backend, home, "--gate2", APRIL);
          const first = await storedReview(backend);
          await ok(
            backend,
            home,
            "--gate2",
            APRIL,
            "--tweak-venue",
            V.coldFollowUp.name,
            "--custom-body",
            EDIT,
          );
          await ok(backend, home, "--gate2", APRIL);
          review = await storedReview(backend);
          sameSet(review.drafts.map((d) => d.venueId), RUN);
          assertEquals(review.venueApprovalRevision, revision);
          assertEquals(review.targetWeekend, "2027-04-02 to 2027-04-04");
          assertEquals(review.targetDates, WEEKEND.label);
          const byId = new Map(review.drafts.map((d) => [d.venueId, d]));
          assertEquals(byId.get(V.coldFollowUp._id)!.templateStage, "second-pitch");
          assertEquals(byId.get(V.returningFollowUp._id)!.templateStage, "second-pitch-returning");
          assertEquals(byId.get(V.upcomingFollowUp._id)!.templateStage, "second-pitch-upcoming");
          for (const v of FOLLOW_UPS) {
            const d = byId.get(v._id)!;
            assertEquals(d.templateStage, FOLLOW_UP_STAGE[v.relation!], v.name);
            assert(!d.htmlBody.includes("[First Pitch Date]"), `${v.name}: date left unfilled`);
            // The first of its two pitches, October 15, not the later one.
            assertStringIncludes(d.htmlBody, "October", v.name);
          }
          for (const v of [...MINED, ...OTHER_FIRST]) {
            assertEquals(byId.get(v._id)!.templateStage, "cold", v.name);
            assertStringIncludes(byId.get(v._id)!.htmlBody, WEEKEND.label);
          }
          const edited = byId.get(V.coldFollowUp._id)!;
          assertEquals(edited.customBody, EDIT);
          assertStringIncludes(edited.htmlBody, EDIT);
          const changed = review.drafts.filter((d) =>
            first.drafts.find((f) => f.venueId === d.venueId)!.fingerprint !== d.fingerprint
          );
          assertEquals(changed.map((d) => d.venueId), [V.coldFollowUp._id]);
        },
      );

      await t.step("copy approval records the fingerprints of the drafts displayed", async () => {
        await ok(backend, home, "--record-gate2", APRIL, "--confirm-all");
        const gate2 = await readJson(backend, `/outreach/approval/draft-fingerprints/${BATCH}`);
        assertEquals(gate2.venueApprovalRevision, revision);
        assertEquals(
          new Map(gate2.draftFingerprints.map((f: { venueId: string; fingerprint: string }) => [
            String(f.venueId),
            f.fingerprint,
          ])),
          new Map(review.drafts.map((d) => [d.venueId, d.fingerprint])),
        );
      });

      await t.step("preflight refuses partial, extra, changed and stale batches", async () => {
        const config = { backendUrl: backend.directUrl, token: backend.token };
        const pitches: PitchEmail[] = review.drafts.map((d) => ({
          venueId: d.venueId,
          venueName: d.venueName,
          to: emailOf(d.venueId),
          subject: d.subject,
          body: d.htmlBody,
          htmlBody: d.htmlBody,
          ...(d.customBody ? { customBody: d.customBody } : {}),
        }));
        const attempt = (
          venueIds: string[],
          venueApprovalRevision: string,
          drafts: PitchEmail[] = pitches,
        ) =>
          dispatchBatchOutreach({
            ...config,
            weekend: WEEKEND,
            venueIds,
            pitches: drafts,
            bookingPeriod: review.bookingPeriod,
            batchId: BATCH,
            venueApprovalRevision,
          }).then(() => "sent", (e) => e);
        const changedCopy = pitches.map((p) =>
          p.venueId === V.coldFollowUp._id ? { ...p, customBody: "Changed after approval." } : p
        );
        for (
          const [label, outcome] of [
            ["partial", await attempt(RUN.slice(1), revision)],
            ["extra", await attempt([...RUN, DROPPED[0]], revision)],
            ["changed", await attempt(RUN, revision, changedCopy)],
            ["stale", await attempt(RUN, "seeded-revision-1")],
          ] as const
        ) {
          assert(outcome instanceof BatchDispatchError, `${label}: not refused (${outcome})`);
          assertEquals(outcome.stage, "preflight", label);
          assert([403, 409].includes(outcome.status ?? 0), `${label}: HTTP ${outcome.status}`);
        }
        assertEquals((await backend.deliveries()).length, 0);
      });

      await t.step(
        "send reaches a real dispatch ID for the exact run and copy; delivery intercepted",
        async () => {
          backend.blockDelivery = true;
          const r = await cli(backend, home, "--send", APRIL, "--confirm-drafts");
          backend.blockDelivery = false;
          assertNotEquals(r.code, 0, "an intercepted delivery ends the send with an error");
          const preflight = backend.records.filter((x) =>
            x.method === "POST" && x.path === "/outreach/batch/preflight" && x.status === 200
          ).at(-1)!;
          assert(preflight, `no successful preflight:\n${r.output.slice(-2000)}`);
          assert(typeof preflight.reply?.dispatchId === "string" && preflight.reply.dispatchId);
          sameSet(preflight.body!.venueIds as string[], RUN);
          assertEquals(preflight.body!.venueApprovalRevision, revision);
          assertEquals(preflight.body!.batchId, BATCH);
          assertEquals(preflight.body!.targetDates, WEEKEND.label);
          assertEquals(preflight.body!.venueCustomizations, [
            { venueId: V.coldFollowUp._id, customBody: EDIT },
          ]);
          assert(backend.records.some((x) => x.path === "/outreach/batch" && x.status === 503));
          assertEquals((await backend.deliveries()).length, 0, "nothing was delivered");
        },
      );

      await t.step(
        "the send loop delivers the reviewed copy to the approved envelopes (fake transport)",
        async () => {
          await ok(backend, home, "--send", APRIL, "--confirm-drafts");
          const mail = await backend.deliveries();
          const byEmail = new Map(review.drafts.map((d) => [emailOf(d.venueId), d]));
          assertEquals(mail.length, 208);
          sameSet(mail.map((m) => String(m.to)), [...byEmail.keys()]);
          const cc = JSON.stringify(mail[0].cc);
          for (const m of mail) {
            const d = byEmail.get(String(m.to))!;
            assertEquals(m.subject, d.subject);
            assertStringIncludes(String(m.html), d.htmlBody);
            assertEquals(JSON.stringify(m.cc), cc);
            assert(!cc.includes(String(m.to)));
          }
          assertStringIncludes(
            String(mail.find((m) => m.to === emailOf(V.coldFollowUp._id))!.html),
            EDIT,
          );
        },
      );

      await t.step(
        "sending again finds every venue pitched under this approval and mails nothing",
        async () => {
          const before = (await backend.deliveries()).length;
          const r = await ok(backend, home, "--send", APRIL, "--confirm-drafts");
          assertStringIncludes(r.output, "Every venue in this run was pitched under this approval");
          assertEquals((await backend.deliveries()).length, before, "nothing was mailed twice");
        },
      );
    } finally {
      await backend.stop();
      await Deno.remove(home, { recursive: true }).catch(() => {});
    }
  },
});
