// src/book-gig/run_steps.ts — the Gate 2 review loop and the approved send, each working on the
// run the current Gate 1 approval names and the drafts its stored review displayed.
//
// Design: ~/Dropbox/web-jam-llms/gig-outreach/gig-outreach-design-2026-09-18.md, "Sending the
// April eligible list through both approvals" and "Step 5: Pitch Copy and GATE 2".

import * as path from "@std/path";
import type {
  BookGigResult,
  CandidateVenue,
  ParsedBookGigArgs,
  PitchEmail,
  TargetLocation,
  TargetWeekend,
  VenueTweak,
} from "./types.ts";
import { fetchCandidates, filterAndRankCandidates } from "./candidates.ts";
import {
  renderPitchesFromBackend,
  resolveVenueTemplateType,
  verificationOptionsFromTweaks,
  verifyBatchAgainstTemplates,
} from "./pitch.ts";
import {
  fetchGate2Approval,
  fetchOutreachRecordsStrict,
  fetchTemplates,
  recordGate2Approval,
} from "./outreach_api.ts";
import { isExplicitWholeBatchApproval } from "./gate2.ts";
import { resolveBookingPeriod } from "./parser.ts";
import { publishAndOpenReport } from "./publish.ts";
import { emailDraftsId, formatShownReport } from "./html.ts";
import {
  buildDraftReview,
  carriedTweaks,
  compareReviewedDrafts,
  comparisonIsClean,
  describeComparison,
  type Gate1Run,
  readGate1Run,
  readStoredDraftReview,
  resolveRunBatchId,
  resolveTweaks,
  reviewForRun,
  reviewShownOnPage,
  runCandidates,
  toReviewedDrafts,
  venuesNotPitchedSinceApproval,
} from "./run_review.ts";

const ALL_LOCATIONS = { allLocations: true } as TargetLocation;

type BrowserOpener = (htmlPath: string) => Promise<boolean>;

/** Every candidate for the weekend, annotated, whatever area Gate 1 searched. */
async function allCandidates(weekend: TargetWeekend, fetchFn: typeof fetch) {
  const raw = await fetchCandidates({ weekend }, fetchFn);
  return filterAndRankCandidates(raw, ALL_LOCATIONS, { targetWeekend: weekend });
}

function refuseSelectionFlags(parsed: ParsedBookGigArgs, step: string): void {
  if (parsed.includeVenues?.length || parsed.excludeVenues?.length) {
    throw new Error(
      `${step} works on the venues approved at Gate 1 for this run. To change the selection, ` +
        `show Josh the list and record it again with --record-gate1, not --venues or --skip.`,
    );
  }
}

function namesOf(ids: string[], candidates: CandidateVenue[]): string {
  const byId = new Map(candidates.map((c) => [String(c._id), c.name]));
  return ids.map((id) => byId.get(id) || id).join(", ");
}

function printRun(batchId: string, run: Gate1Run): void {
  console.log(`Batch ID:        ${batchId}`);
  console.log(`Gate 1 revision: ${run.revision}`);
  console.log(`Run venues:      ${run.runIds.length}`);
}

async function publishAndPrint(
  result: BookGigResult,
  noOpen: boolean | undefined,
  openBrowser: BrowserOpener | undefined,
  fetchFn: typeof fetch,
): Promise<BookGigResult> {
  const published = await publishAndOpenReport(result, { noOpen, openBrowser }, fetchFn);
  const finalResult = published.result;
  for (const line of formatShownReport(finalResult)) console.log(line);
  if (published.htmlPath) {
    const absHtmlPath = path.resolve(published.htmlPath);
    console.log(
      `📁 Local Review HTML Artifact: [${path.basename(absHtmlPath)}](file://${absHtmlPath})`,
    );
    if (published.opened) console.log(`🚀 Automatically opened review artifact in Google Chrome.`);
  }
  return finalResult;
}

/** Merges each new edit over the edit the stored review already carried for that venue. */
function mergeEdits(carried: Map<string, VenueTweak>, added: Map<string, VenueTweak>) {
  const merged = new Map(carried);
  for (const [id, t] of added) {
    const prior = merged.get(id);
    merged.set(id, {
      venueId: id,
      venueName: t.venueName ?? prior?.venueName,
      customIntro: t.customIntro ?? prior?.customIntro,
      customBody: t.customBody ?? prior?.customBody,
    });
  }
  return merged;
}

/**
 * Gate 2 for the run Gate 1 names: renders exactly the run's drafts, carrying the edits the
 * stored review held, and stores the review with the report. With an explicit whole-batch
 * approval it approves the drafts displayed, and only when a fresh render reproduces them.
 */
export async function runGate2Review(
  parsed: ParsedBookGigArgs,
  fetchFn: typeof fetch,
  openBrowser?: BrowserOpener,
): Promise<BookGigResult> {
  console.log(`\n======================================================`);
  console.log(`  🛡️ book-gig: Gate 2 Pitch Copy Review & Approval`);
  console.log(`======================================================`);
  if (!parsed.weekend) {
    console.error(
      'Usage: deno task book-gig --gate2 "<weekend>" [--tweak-venue <name> --custom-body <text>] | --record-gate2 "<weekend>" --confirm-all',
    );
    throw new Error("Missing target weekend argument for Gate 2 review");
  }
  refuseSelectionFlags(parsed, "Gate 2");
  const weekend = parsed.weekend;
  const approver = parsed.approver || "Josh";
  const batchId = resolveRunBatchId(weekend, parsed.batchId);
  const newTweaks = parsed.tweaks ?? [];
  // Only --confirm-all or a deliberate --notes statement approves; positional text never does.
  const explicitApproval = Boolean(parsed.confirmAll || isExplicitWholeBatchApproval(parsed.notes));
  if (explicitApproval && newTweaks.length > 0) {
    throw new Error(
      "An edit changes the drafts, so it cannot be approved in the same step. Apply the edit, " +
        "let Josh read the updated draft, then approve all.",
    );
  }
  if (!explicitApproval && parsed.recordGate2 && newTweaks.length === 0) {
    throw new Error(
      "Gate 2 approval forbidden: approval cannot be inferred from silence, partial reviews, " +
        "tweak submissions, or venue-list approval. Explicit affirmative whole-batch approval is required.",
    );
  }

  console.log(`Target Weekend:  ${weekend.label} (${weekend.start} to ${weekend.end})`);
  const run = await readGate1Run(batchId, {}, fetchFn);
  printRun(batchId, run);
  console.log(`------------------------------------------------------\n`);

  const candidates = await allCandidates(weekend, fetchFn);
  const { present, absentIds } = runCandidates(run, candidates);
  if (absentIds.length > 0) {
    throw new Error(
      `No longer eligible since this run's Gate 1 approval: ${namesOf(absentIds, candidates)}. ` +
        `Refresh the list, show Josh the revised batch and record it with --record-gate1.`,
    );
  }

  const stored = await readStoredDraftReview(weekend, {}, fetchFn);
  if (stored.status === "failed") {
    throw new Error(
      `Cannot read the stored review for ${weekend.label}: ${stored.error}. Nothing was changed; ` +
        `re-run once the backend is reachable.`,
    );
  }
  const edits = mergeEdits(
    carriedTweaks(stored.status === "found" ? stored.review : null, run, batchId),
    resolveTweaks(present, newTweaks),
  );
  const tweakList = [...edits.values()];
  const bookingPeriod = resolveBookingPeriod(weekend);
  const pitches = await renderPitchesFromBackend(present, weekend, { tweaks: tweakList }, fetchFn);
  await verifyBackendDrafts(pitches, present, weekend, fetchFn, tweakList);
  console.log(`Rendered and verified ${pitches.length} draft(s) for this run.`);
  const review = buildDraftReview(
    batchId,
    run,
    weekend,
    bookingPeriod,
    toReviewedDrafts(pitches, edits),
  );
  const base: BookGigResult = {
    mode: "gate2",
    weekend,
    location: parsed.location,
    candidates: present,
    density: { count: present.length, isSparse: present.length < 3 },
    pitches,
    tweaksApplied: newTweaks.length ? newTweaks : undefined,
  };

  if (!explicitApproval) {
    const shown = await publishAndPrint(
      { ...base, gate2Status: newTweaks.length ? "tweaked" : "holding", draftReview: review },
      parsed.noOpen,
      openBrowser,
      fetchFn,
    );
    if (!shown.reportUrl) {
      throw new Error(
        `The review could not be saved with the weekend's report, so the drafts on screen are ` +
          `not the drafts Josh can approve. Nothing was recorded; re-run --gate2 once the report ` +
          `can be saved.`,
      );
    }
    console.log(`\n🛑 GATE 2 IS HOLDING IN REVIEW LOOP (D-44, D-45):`);
    console.log(`   ${review.drafts.length} draft(s) are displayed in full, edits included.`);
    console.log(
      `   Draft fingerprints are NOT recorded until Josh explicitly approves them all.\n`,
    );
    return shown;
  }

  const forRun = reviewForRun(stored, run, batchId, weekend);
  if ("reason" in forRun) {
    throw new Error(
      `Gate 2 approval refused: ${forRun.reason}. Display this run's drafts with --gate2 and ` +
        `let Josh read them before approving.`,
    );
  }
  if (!reviewShownOnPage(stored)) {
    throw new Error(
      `Gate 2 approval refused: the weekend's report page does not show the stored review's ` +
        `drafts (a later run replaced them, or the review was never saved there). Display this ` +
        `run's drafts with --gate2 and let Josh read them before approving.`,
    );
  }
  const displayed = forRun.review;
  const reportDraftsId = emailDraftsId(displayed.drafts, {
    batchId,
    venueApprovalRevision: run.revision,
    reportPublishId: stored.status === "found" ? stored.reportPublishId : undefined,
  });
  if (!parsed.shownDrafts) {
    throw new Error(
      `Gate 2 approval refused: name the email drafts ID Josh was shown with --shown-drafts <id>. ` +
        `--gate2 prints it after publishing, and the report shows it above the email cards.`,
    );
  }
  if (parsed.shownDrafts !== reportDraftsId) {
    throw new Error(
      `Gate 2 approval refused: Josh was shown email drafts ${parsed.shownDrafts}, but the ` +
        `weekend's report now shows drafts ${reportDraftsId}; another run replaced them. Display ` +
        `this run's drafts with --gate2, let Josh read them, then approve with --shown-drafts ` +
        `<the ID it prints>.`,
    );
  }
  const comparison = compareReviewedDrafts(displayed.drafts, review.drafts);
  if (!comparisonIsClean(comparison)) {
    await publishAndPrint(
      { ...base, gate2Status: "holding", draftReview: review },
      parsed.noOpen,
      openBrowser,
      fetchFn,
    );
    throw new Error(
      `Gate 2 approval refused: the drafts differ from the ones Josh was shown:\n` +
        `${describeComparison(comparison).join("\n")}\nThe current drafts are now displayed; ` +
        `Josh must read them and approve all again.`,
    );
  }

  const gate2Record = await recordGate2Approval(
    {
      batchId,
      weekend,
      draftFingerprints: displayed.drafts.map((d) => ({
        venueId: d.venueId,
        fingerprint: d.fingerprint,
        subject: d.subject,
      })),
      venueApprovalRevision: run.revision,
      approver,
      notes: parsed.notes ||
        `Gate 2 draft copy approval (${displayed.drafts.length} email draft(s) approved)`,
    },
    fetchFn,
  );
  console.log(
    `\n✅ Gate 2 draft copy approval recorded for the ${displayed.drafts.length} draft(s) displayed.`,
  );
  console.log(`  • Batch ID:        ${gate2Record.batchId}`);
  console.log(`  • Gate 1 revision: ${run.revision}`);
  console.log(`\n🛑 Gate 2 authorizes draft email copy and nothing else.\n`);
  return await publishAndPrint(
    { ...base, gate2Record, gate2Status: "approved", draftReview: displayed },
    parsed.noOpen,
    openBrowser,
    fetchFn,
  );
}

/** Re-read the server metadata even for an approved send. The stored HTML stays unchanged. */
export async function verifyBackendDrafts(
  pitches: PitchEmail[],
  venues: CandidateVenue[],
  weekend: TargetWeekend,
  fetchFn: typeof fetch,
  tweaks?: VenueTweak[] | Map<string, VenueTweak>,
  source: "preview" | "approved" = "preview",
) {
  if (!pitches.length) return;
  const templates = await fetchTemplates({}, fetchFn);
  if (!templates.length) {
    throw new Error("Batch refused: cannot verify footer photos without stored template metadata.");
  }
  const verification = verifyBatchAgainstTemplates(
    pitches,
    venues,
    weekend,
    templates,
    source === "approved"
      ? Object.fromEntries(pitches.map((pitch) => [pitch.venueId, {
        customIntro: pitch.customIntro,
        customBody: pitch.customBody,
      }]))
      : verificationOptionsFromTweaks(venues, tweaks, weekend, templates),
    "backend",
  );
  if (!verification.valid) {
    const details = verification.violations
      .map((v) => `  - ${v.venueName} (${v.venueId}): ${v.reason}`)
      .join("\n");
    throw new Error(
      `Batch refused: ${verification.violations.length} rendered email(s) diverge from ` +
        `their stored Template record outside declared placeholders:\n${details}`,
    );
  }
}

export interface ApprovedSend {
  batchId: string;
  run: Gate1Run;
  /** The weekend with the readable label the reviewed copy used. */
  weekend: TargetWeekend;
  bookingPeriod: string;
  /** The run's venues still due, in run order. */
  venueIds: string[];
  venueNames: Record<string, string>;
  /** The approved drafts, with the edits each was rendered with. */
  pitches: PitchEmail[];
}

async function refuseDroppedVenues(
  run: Gate1Run,
  ids: string[],
  weekend: TargetWeekend,
  draftById: Map<string, { venueName: string }>,
  fetchFn: typeof fetch,
): Promise<void> {
  let records;
  try {
    records = await fetchOutreachRecordsStrict({}, fetchFn);
  } catch (err) {
    throw new Error(
      `Batch dispatch refused: no venue in this run is still listed as due, and the weekend's ` +
        `pitch records could not be read to confirm the run finished (${
          (err as Error).message
        }). ` +
        `Nothing was sent.`,
    );
  }
  const dropped = venuesNotPitchedSinceApproval(run, ids, records, weekend);
  if (dropped.length > 0) {
    const names = dropped.map((id) => draftById.get(id)?.venueName || id).join(", ");
    throw new Error(
      `Batch dispatch refused: no longer due a pitch since this run's Gate 1 approval: ${names}. ` +
        `Refresh the list, show Josh the revised batch and record it with --record-gate1. ` +
        `Nothing was sent.`,
    );
  }
}

/**
 * Everything the send step carries into preflight: the run's revision, its venues still due,
 * and the approved drafts with their edits. Refuses unless the copy approval belongs to this
 * run's Gate 1 revision and the stored review is exactly the copy approved.
 */
export async function prepareApprovedSend(
  parsed: ParsedBookGigArgs,
  weekend: TargetWeekend,
  fetchFn: typeof fetch,
): Promise<ApprovedSend> {
  refuseSelectionFlags(parsed, "Sending");
  const batchId = resolveRunBatchId(weekend, parsed.batchId);
  const run = await readGate1Run(batchId, {}, fetchFn);
  printRun(batchId, run);

  const gate2 = await fetchGate2Approval(batchId, {}, fetchFn);
  if (!gate2) {
    throw new Error(
      `Batch dispatch refused: no Gate 2 copy approval could be read for batch '${batchId}'. ` +
        `Nothing was sent.`,
    );
  }
  if (gate2.venueApprovalRevision !== run.revision) {
    throw new Error(
      `Batch dispatch refused: the Gate 2 copy approval belongs to an earlier venue approval. ` +
        `Display this run's drafts with --gate2 and have Josh approve them all again. Nothing was sent.`,
    );
  }
  const forRun = reviewForRun(
    await readStoredDraftReview(weekend, {}, fetchFn),
    run,
    batchId,
    weekend,
  );
  if ("reason" in forRun) {
    throw new Error(`Batch dispatch refused: ${forRun.reason}. Nothing was sent.`);
  }
  const review = forRun.review;
  const approved = new Map(gate2.draftFingerprints.map((f) => [String(f.venueId), f.fingerprint]));
  const unapproved = review.drafts.filter((d) => approved.get(d.venueId) !== d.fingerprint);
  if (unapproved.length > 0 || approved.size !== review.drafts.length) {
    throw new Error(
      `Batch dispatch refused: the stored review is not the copy Josh approved` +
        (unapproved.length ? ` (${unapproved.map((d) => d.venueName).join(", ")})` : "") +
        `. Nothing was sent.`,
    );
  }

  // A run venue no longer a candidate was pitched under this approval or dropped out; the
  // preflight leaves out the first and refuses the second, naming it.
  const candidates = await allCandidates(weekend, fetchFn);
  const { present, absentIds } = runCandidates(run, candidates);
  const draftById = new Map(review.drafts.map((d) => [d.venueId, d]));
  if (present.length === 0) {
    // With nothing left to preflight, the client makes the server's check itself: the run is
    // complete only if every venue was pitched under this approval (design, "Step 6: Dispatch").
    await refuseDroppedVenues(run, absentIds, weekend, draftById, fetchFn);
  }
  const undrafted = present.filter((c) => !draftById.has(c._id));
  if (undrafted.length > 0) {
    throw new Error(
      `Batch dispatch refused: no approved draft for ${undrafted.map((c) => c.name).join(", ")}. ` +
        `Nothing was sent.`,
    );
  }
  const due = present;
  const venueNames: Record<string, string> = {};
  const pitches: PitchEmail[] = due.map((c) => {
    const d = draftById.get(c._id)!;
    venueNames[c._id] = d.venueName;
    return {
      venueId: d.venueId,
      venueName: d.venueName,
      to: c.email || "",
      subject: d.subject,
      body: d.htmlBody,
      htmlBody: d.htmlBody,
      templateType: resolveVenueTemplateType(c),
      ...(d.templateStage ? { templateStage: d.templateStage } : {}),
      ...(d.customIntro ? { customIntro: d.customIntro } : {}),
      ...(d.customBody ? { customBody: d.customBody } : {}),
    };
  });
  const reviewedWeekend = { ...weekend, label: review.targetDates };
  // Approved copy must be verified with the inputs saved on that copy, not a new opener
  // synthesized from touches recorded after approval.
  await verifyBackendDrafts(pitches, due, reviewedWeekend, fetchFn, undefined, "approved");
  return {
    batchId,
    run,
    weekend: reviewedWeekend,
    bookingPeriod: review.bookingPeriod,
    venueIds: due.map((c) => c._id),
    venueNames,
    pitches,
  };
}
