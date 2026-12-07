import * as path from "@std/path";
import { matchesVenueFilter, parseBookGigArgs } from "./parser.ts";
import {
  assessDensity,
  fetchCandidates,
  filterAndRankCandidates,
  formatCandidateBreakdown,
  formatExcludedAuditSummary,
  formatPitchedLabel,
  isPitchableCandidate,
  renderCandidateTable,
} from "./candidates.ts";
export { formatExcludedAuditSummary, isPitchableCandidate, renderCandidateTable };
import {
  renderPitchesFromBackend,
  verificationOptionsFromTweaks,
  verifyBatchAgainstTemplates,
} from "./pitch.ts";
import { publishAndOpenReport } from "./publish.ts";
import { executeLinkGig } from "./venue_link.ts";
import { executeClearVenueHold, executeVenueHold, parseHoldField } from "./cooldown.ts";
import { prepareApprovedSend, runGate2Review } from "./run_steps.ts";
import { readShownEligibleIds } from "./run_review.ts";
import { eligibleListId, formatShownReport } from "./html.ts";
import {
  BatchDispatchError,
  dispatchBatchOutreach,
  fetchOutreachCampaigns,
  fetchPendingReplies,
  fetchTemplates,
  fetchVenueMap,
  recordGate1Approval,
} from "./outreach_api.ts";
import type {
  BatchDispatchResult,
  BookGigResult,
  CandidateVenue,
  OutreachCampaignRecord,
  TargetLocation,
  TargetWeekend,
} from "./types.ts";

export function matchesWeekend(
  record: OutreachCampaignRecord,
  weekend: TargetWeekend,
): boolean {
  if (record.targetWeekend?.start && record.targetWeekend?.end) {
    const rStart = new Date(record.targetWeekend.start).getTime();
    const rEnd = new Date(record.targetWeekend.end).getTime();
    if (!isNaN(rStart) && !isNaN(rEnd)) {
      const wStart = new Date(weekend.start).getTime();
      const wEnd = new Date(weekend.end).getTime();
      if (rStart <= wEnd && rEnd >= wStart) {
        return true;
      }
    }
  }
  if (record.targetDates) {
    if (
      record.targetDates.includes(weekend.start) ||
      record.targetDates.includes(weekend.label)
    ) {
      return true;
    }
  }
  return false;
}

export function deduplicateCampaignsByVenue(
  campaigns: OutreachCampaignRecord[],
): OutreachCampaignRecord[] {
  const campaignsByVenue = new Map<string, OutreachCampaignRecord>();
  for (const c of campaigns) {
    const key = String(c.venueId || c._id);
    const existing = campaignsByVenue.get(key);
    if (!existing) {
      campaignsByVenue.set(key, c);
    } else {
      const existingSent = existing.sentAt ? new Date(existing.sentAt).getTime() : 0;
      const currentSent = c.sentAt ? new Date(c.sentAt).getTime() : 0;
      const existingTime = isNaN(existingSent) ? 0 : existingSent;
      const currentTime = isNaN(currentSent) ? 0 : currentSent;
      if (currentTime > existingTime) {
        campaignsByVenue.set(key, c);
      }
    }
  }
  return Array.from(campaignsByVenue.values());
}

function printCampaignsTable(campaigns: OutreachCampaignRecord[]): void {
  if (campaigns.length === 0) {
    console.log("  (No active outreach campaigns found)");
    return;
  }

  console.log(
    `┌─────┬──────────────────────────────┬──────────────────────┬────────────────┬────────────┬──────────────────────────────────────┐`,
  );
  console.log(
    `│ #   │ Venue Name                   │ Location             │ Status         │ Sent Date  │ Last Response Snippet                │`,
  );
  console.log(
    `├─────┼──────────────────────────────┼──────────────────────┼────────────────┼────────────┼──────────────────────────────────────┤`,
  );

  campaigns.forEach((c, idx) => {
    const num = String(idx + 1).padEnd(3);
    const name = (c.venueName || c.venueId || "(unknown)").slice(0, 28).padEnd(28);
    const loc = (c.location || "—").slice(0, 20).padEnd(20);
    const status = (c.replyKind === "bounce" ? "bounced" : c.status || "sent").slice(0, 14).padEnd(
      14,
    );
    const sentDate = (
      c.sentAt ? new Date(c.sentAt).toISOString().slice(0, 10) : "—"
    ).slice(0, 10).padEnd(10);
    const snippet = (c.replySnippet || (c.suggestion?.notes ?? "—")).replace(/\r?\n/g, " ").slice(
      0,
      36,
    ).padEnd(36);

    console.log(`│ ${num} │ ${name} │ ${loc} │ ${status} │ ${sentDate} │ ${snippet} │`);
  });

  console.log(
    `└─────┴──────────────────────────────┴──────────────────────┴────────────────┴────────────┴──────────────────────────────────────┘`,
  );
}

export function formatLocationDisplay(location?: TargetLocation): string {
  if (!location) return "All Regional Metros (~3.5h drive)";
  if (location.allLocations) return "All Locations";
  if (location.cities && location.cities.length > 1) {
    const list = location.cities.join(", ");
    return location.includeSurrounding ? `${list} (and surrounding regional areas)` : list;
  }
  if (location.city && location.includeSurrounding) {
    return `${location.city}${
      location.state ? `, ${location.state}` : ""
    } (and surrounding regional areas)`;
  }
  if (location.city && location.state) {
    return `${location.city}, ${location.state}`;
  }
  return location.raw;
}

/**
 * Gate 1 records only the eligible list Josh was shown. Refuses when the command names no shown
 * list ID, when the weekend's report has since been replaced with another list, or when the
 * shown list cannot be read or differs from the current one, printing the revised list for a
 * fresh approval.
 */
async function refuseUnlessListShown(
  eligible: CandidateVenue[],
  listed: CandidateVenue[],
  weekend: TargetWeekend,
  namedListId: string | undefined,
  fetchFn: typeof fetch,
): Promise<void> {
  if (!namedListId) {
    throw new Error(
      `Gate 1 refused: name the eligible list ID Josh was shown with --shown-list <id>. ` +
        `Discovery prints it after publishing, and the report shows it above the table. ` +
        `Nothing was recorded.`,
    );
  }
  const shown = await readShownEligibleIds(weekend, {}, fetchFn);
  if (shown.status === "failed") {
    throw new Error(
      `Cannot read the eligible list shown for ${weekend.label}: ${shown.error}. Nothing was ` +
        `recorded; re-run once the backend is reachable.`,
    );
  }
  if (shown.status === "none") {
    throw new Error(
      `Gate 1 refused: ${shown.reason}. Run discovery for ${weekend.label} so Josh sees the ` +
        `eligible list, then record his approval with --record-gate1.`,
    );
  }
  const reportListId = eligibleListId(shown.ids);
  if (namedListId !== reportListId) {
    throw new Error(
      `Gate 1 refused: Josh was shown eligible list ${namedListId}, but the weekend's report now ` +
        `shows list ${reportListId}; another run replaced it. Run discovery for ${weekend.label} ` +
        `to display the current list, let Josh approve it, then record it with --record-gate1 ` +
        `--shown-list <the ID it prints>. Nothing was recorded.`,
    );
  }
  const shownIds = new Set(shown.ids);
  const currentIds = new Set(eligible.map((c) => String(c._id)));
  const added = eligible.filter((c) => !shownIds.has(String(c._id)));
  const removed = shown.ids.filter((id) => !currentIds.has(id));
  if (added.length === 0 && removed.length === 0) return;
  console.log(`\nThe eligible list for ${weekend.label} changed since Josh was shown it.`);
  if (added.length) console.log(`  Now eligible: ${added.map((c) => c.name).join(", ")}`);
  if (removed.length) {
    const names = new Map(listed.map((c) => [String(c._id), c.name]));
    console.log(`  No longer eligible: ${removed.map((id) => names.get(id) || id).join(", ")}`);
  }
  console.log(`\nRevised eligible list (${eligible.length}):`);
  console.log(renderCandidateTable(eligible));
  throw new Error(
    `Gate 1 refused: the eligible list changed since Josh was shown it (${added.length} added, ` +
      `${removed.length} removed). Run discovery for ${weekend.label} to display the revised list, ` +
      `let Josh approve it, then record it with --record-gate1. Nothing was recorded.`,
  );
}

/** Each venue once, by `_id`, keeping the first; a venue with no id is kept as listed. */
export function distinctById<T extends CandidateVenue>(candidates: T[]): T[] {
  const seen = new Set<string>();
  return candidates.filter((c) => {
    if (!c._id) return true;
    const id = String(c._id);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export async function runBookGigCli(
  args: string[],
  fetchFn: typeof fetch = fetch,
  openBrowserImpl?: (htmlPath: string) => Promise<boolean>,
): Promise<BookGigResult> {
  const parsed = parseBookGigArgs(args);

  // -------------------------------------------------------------------------
  // Mode: Replies & Response Tracking (--replies)
  // -------------------------------------------------------------------------
  if (parsed.mode === "replies") {
    console.log(`\n======================================================`);
    console.log(`  📬 book-gig: Outreach Response & Reply Tracking`);
    console.log(`======================================================`);
    if (parsed.weekend) {
      console.log(
        `Target Weekend Filter: ${parsed.weekend.label} (${parsed.weekend.start} to ${parsed.weekend.end})`,
      );
    } else {
      console.log(`Scope: All Active Campaigns`);
    }
    console.log(`------------------------------------------------------\n`);

    // 1. Fetch pending replies & active campaigns
    console.log(`Fetching live outreach records and venue metadata...`);
    const [pendingReplies, rawCampaigns, venueMap] = await Promise.all([
      fetchPendingReplies({}, fetchFn),
      fetchOutreachCampaigns({}, fetchFn),
      fetchVenueMap({}, fetchFn),
    ]);

    // 3. Enrich campaigns with venue names and locations
    const enrichRecord = (r: OutreachCampaignRecord): OutreachCampaignRecord => {
      const v = venueMap.get(String(r.venueId));
      return {
        ...r,
        venueName: v?.name || r.venueName || "(unknown venue)",
        location: [v?.city, v?.usState].filter(Boolean).join(", ") || r.location || "—",
      };
    };

    let campaigns = rawCampaigns.map(enrichRecord);
    let enrichedPending = pendingReplies.map(enrichRecord);

    // Filter by target weekend if specified
    if (parsed.weekend) {
      campaigns = campaigns.filter((c) => matchesWeekend(c, parsed.weekend!));
      enrichedPending = enrichedPending.filter((p) => matchesWeekend(p, parsed.weekend!));
      campaigns = deduplicateCampaignsByVenue(campaigns);
    }

    // 4. Output campaigns table
    console.log(`\nLive Outreach Campaigns:`);
    printCampaignsTable(campaigns);

    // 5. Output pending reply reviews if any
    if (enrichedPending.length > 0) {
      console.log(`\n⚠️  Pending Reply Reviews & AI Suggestions (${enrichedPending.length}):`);
      for (const p of enrichedPending) {
        const snippetText = p.replySnippet
          ? `"${p.replySnippet.replace(/\r?\n/g, " ").slice(0, 80)}"`
          : "—";
        console.log(`  • ${p.venueName} [${p.status}]: ${snippetText}`);
        if (p.suggestion) {
          const conf = p.suggestion.confidence !== undefined
            ? ` (Confidence: ${Math.round(p.suggestion.confidence * 100)}%)`
            : "";
          console.log(
            `    👉 Suggestion: ${p.suggestion.action || "Review"} [Intent: ${
              p.suggestion.intent || "General"
            }]${conf}`,
          );
        }
      }
    }

    const result: BookGigResult = {
      mode: "replies",
      weekend: parsed.weekend,
      location: parsed.location,
      candidates: [],
      density: { count: 0, isSparse: false },
      pitches: [],
      repliesTracking: {
        pendingReplies: enrichedPending,
        campaigns,
        targetWeekend: parsed.weekend,
      },
    };

    // 6. Publish the merged report to web-jam-back (the sole durable copy) and open the
    // disposable scratch HTML in Chrome for immediate review.
    const published = await publishAndOpenReport(
      result,
      { noOpen: parsed.noOpen, openBrowser: openBrowserImpl },
      fetchFn,
    );
    const finalResult = published.result;
    for (const line of formatShownReport(finalResult, "\n")) console.log(line);
    if (published.htmlPath) {
      const absHtmlPath = path.resolve(published.htmlPath);
      console.log(
        `📁 Local Review HTML Artifact: [${
          path.basename(published.htmlPath)
        }](file://${absHtmlPath})`,
      );
      console.log(`📁 File URL: file://${absHtmlPath}`);
      if (published.opened) {
        console.log(`🚀 Automatically opened live campaign artifact in Google Chrome.`);
      }
    }

    return finalResult;
  }

  // -------------------------------------------------------------------------
  // Mode: Link Gig to Venue (--link-gig <venue-name>)
  // -------------------------------------------------------------------------
  if (parsed.mode === "link-gig") {
    console.log(`\n======================================================`);
    console.log(`  🔗 book-gig: Link Gig to Venue`);
    console.log(`======================================================`);
    const venueName = parsed.linkVenueName;
    if (!venueName) {
      console.error("Error: Missing required venue name for --link-gig.");
      console.error("Usage: deno task book-gig --link-gig <venue-name>");
      throw new Error("Missing venue name for --link-gig");
    }
    console.log(`Target Venue: "${venueName}"`);
    console.log(`------------------------------------------------------\n`);

    const linkResult = await executeLinkGig(venueName, {}, fetchFn);
    console.log(`[book-gig] ${linkResult.message}`);

    return {
      mode: "link-gig",
      linkGig: linkResult,
      candidates: [],
      density: { count: 0, isSparse: false },
      pitches: [],
    };
  }

  // -------------------------------------------------------------------------
  // Mode: Seasonal Cooldown Hold & Availability Dates
  // -------------------------------------------------------------------------
  if (parsed.mode === "hold") {
    console.log(`\n======================================================`);
    console.log(`  🛑 book-gig: Venue Hold & Availability Configuration`);
    console.log(`======================================================`);
    const venueQuery = parsed.holdVenue;
    if (!venueQuery) {
      console.error("Error: Missing required venue identifier for --hold.");
      console.error(
        'Usage: deno task book-gig --hold "<venueId|venueName>" --until <YYYY-MM-DD> [--booked-through <YYYY-MM-DD>]',
      );
      console.error(
        '       deno task book-gig --venue "<venueId|venueName>" --booked-through <YYYY-MM-DD>',
      );
      throw new Error("Missing venue identifier for --hold");
    }
    const untilDate = parsed.holdUntil;
    const bookedThrough = parsed.bookedThrough;
    if (!untilDate && !bookedThrough) {
      console.error("Error: Missing required date for --hold.");
      console.error(
        "Specify --until <YYYY-MM-DD> (for resumeBooking) and/or --booked-through <YYYY-MM-DD> (for bookedThrough).",
      );
      throw new Error(
        "Missing resume date for --hold. Specify --until <YYYY-MM-DD> or --booked-through <YYYY-MM-DD>.",
      );
    }
    console.log(`Target Venue: "${venueQuery}"`);
    if (untilDate) {
      console.log(`Resume Date:  "${untilDate}" (resumeBooking)`);
    }
    if (bookedThrough) {
      console.log(`Booked Date:  "${bookedThrough}" (bookedThrough)`);
    }
    console.log(`------------------------------------------------------\n`);

    const holdResult = await executeVenueHold(
      venueQuery,
      { untilDate, bookedThroughDate: bookedThrough },
      {},
      fetchFn,
    );
    console.log(`[book-gig] Confirmed venue hold update for "${holdResult.venueName}":`);
    console.log(`  • Venue ID:         ${holdResult.venueId}`);
    if (holdResult.resumeBooking) {
      console.log(`  • resumeBooking:    ${holdResult.resumeBooking}`);
    }
    if (holdResult.bookedThrough) {
      console.log(`  • bookedThrough:    ${holdResult.bookedThrough}`);
    }
    if (holdResult.eligibleDate) {
      console.log(`  • Next Eligible:    ${holdResult.eligibleDate}`);
    }

    return {
      mode: "hold",
      holdResult,
      candidates: [],
      density: { count: 0, isSparse: false },
      pitches: [],
    };
  }

  // -------------------------------------------------------------------------
  // Mode: Clear Venue Hold Field (--clear-hold <venueId|venueName> --field <field>)
  // -------------------------------------------------------------------------
  if (parsed.mode === "clear-hold") {
    console.log(`\n======================================================`);
    console.log(`  🧹 book-gig: Clear Venue Hold Date`);
    console.log(`======================================================`);
    const venueQuery = parsed.holdVenue;
    if (!venueQuery) {
      console.error("Error: Missing required venue identifier for --clear-hold.");
      console.error(
        'Usage: deno task book-gig --clear-hold "<venueId|venueName>" --field <resumeBooking|bookedThrough>',
      );
      throw new Error("Missing venue identifier for --clear-hold");
    }
    const validField = parseHoldField(parsed.clearHoldField);
    console.log(`Target Venue: "${venueQuery}"`);
    console.log(`Clear Field:  ${validField}`);
    console.log(`------------------------------------------------------\n`);

    const clearHoldResult = await executeClearVenueHold(venueQuery, validField, {}, fetchFn);
    console.log(`[book-gig] ${clearHoldResult.message}`);
    console.log(`  • Venue ID:         ${clearHoldResult.venueId}`);
    console.log(`  • Cleared Field:    ${clearHoldResult.clearedField}`);
    if (clearHoldResult.previousValue) {
      console.log(`  • Previous Value:   ${clearHoldResult.previousValue}`);
    }

    return {
      mode: "clear-hold",
      clearHoldResult,
      candidates: [],
      density: { count: 0, isSparse: false },
      pitches: [],
    };
  }

  // -------------------------------------------------------------------------
  // Mode: Record Gate 1 Venue-Set Approval (--record-gate1 / --gate1)
  // -------------------------------------------------------------------------
  if (parsed.mode === "gate1") {
    console.log(`\n======================================================`);
    console.log(`  🛡️ book-gig: Record Gate 1 Venue-Set Approval`);
    console.log(`======================================================`);
    if (!parsed.weekend) {
      console.error("Error: Missing required target weekend for Gate 1 approval.");
      console.error(
        'Usage: deno task book-gig --record-gate1 "<weekend>" [location] --shown-list <id> [--venues <ids>] [--skip <ids>] [--approver <name>] [--notes <notes>]',
      );
      throw new Error("Missing target weekend argument for Gate 1 approval");
    }

    const weekend = parsed.weekend;
    const location = parsed.location;
    const approver = parsed.approver || "Josh";

    console.log(`Target Weekend:  ${weekend.label} (${weekend.start} to ${weekend.end})`);
    console.log(`Target Location: ${formatLocationDisplay(location)}`);
    console.log(`Approver:        ${approver}`);
    console.log(`------------------------------------------------------\n`);

    // 1. Fetch eligible candidates from web-jam-back
    console.log(`Fetching candidate venues from backend...`);
    const rawCandidates = await fetchCandidates({ weekend }, fetchFn);
    const candidates = filterAndRankCandidates(rawCandidates, location, {
      targetWeekend: weekend,
    });

    // 2. Resolve approved venue IDs from exactly the list Josh was shown: the eligible venues
    // the weekend's report page lists. A different current list is shown again, never recorded.
    // The run is the distinct venue IDs selected: a venue the backend listed twice counts once.
    let eligibleVenues = distinctById(candidates.filter(isPitchableCandidate));
    await refuseUnlessListShown(eligibleVenues, candidates, weekend, parsed.shownList, fetchFn);

    if (parsed.includeVenues && parsed.includeVenues.length > 0) {
      const unmatched = parsed.includeVenues.filter(
        (filterEntry) => !eligibleVenues.some((c) => matchesVenueFilter(c, [filterEntry])),
      );
      if (unmatched.length > 0) {
        console.error(
          `\n⚠️  No eligible candidate venues matched --venues filter: ${unmatched.join(", ")}`,
        );
        throw new Error(
          `No eligible candidate venues matched --venues filter: ${unmatched.join(", ")}`,
        );
      }
      eligibleVenues = eligibleVenues.filter((c) => matchesVenueFilter(c, parsed.includeVenues!));
    }

    if (parsed.excludeVenues && parsed.excludeVenues.length > 0) {
      eligibleVenues = eligibleVenues.filter((c) => !matchesVenueFilter(c, parsed.excludeVenues!));
    }

    const venueIds = eligibleVenues.map((c) => c._id);
    const density = assessDensity(eligibleVenues, location);

    if (venueIds.length === 0) {
      console.error(`\n⚠️  No eligible candidate venues found to approve for ${weekend.label}.`);
      throw new Error("No eligible candidate venues found to approve for Gate 1");
    }

    // Each selected venue already pitched for the weekend is shown with its label and renewed
    // explicitly, so it becomes due a repeat pitch (design, "Pitching a venue again").
    const pitchedVenues = eligibleVenues.filter((c) => formatPitchedLabel(c) !== null);
    if (pitchedVenues.length > 0) {
      console.log(`Already pitched for ${weekend.label}, approved again in this run:`);
      for (const c of pitchedVenues) console.log(`  • ${c.name}: ${formatPitchedLabel(c)}`);
    }

    console.log(`Recording Gate 1 approval for ${venueIds.length} candidate venue(s)...`);

    const gate1Record = await recordGate1Approval(
      {
        batchId: parsed.batchId,
        weekend,
        venueIds,
        pitchedVenueIds: pitchedVenues.map((c) => c._id),
        approver,
        notes: parsed.notes || `Gate 1 venue-set approval (${venueIds.length} venues approved)`,
      },
      fetchFn,
    );

    console.log(`\n✅ Gate 1 venue approval recorded for this run (${venueIds.length} venue(s)).`);
    console.log(`  • Batch ID:     ${gate1Record.batchId}`);
    if (gate1Record._id) {
      console.log(`  • Approval ID:  ${gate1Record._id}`);
    }
    console.log(`  • Approved At:  ${gate1Record.approvedAt || new Date().toISOString()}`);
    console.log(`  • Approver:     ${gate1Record.approver}`);
    console.log(`  • Revision:     ${gate1Record.revision}`);
    console.log(`  • Venue Count:  ${venueIds.length}`);

    console.log(`\n🛑 IMPORTANT INVARIANT (D-39 / D-41):`);
    console.log(`   Gate 1 authorizes ONLY the target venue set and NOTHING else.`);
    console.log(`   It does NOT authorize pitch copy and does NOT authorize email dispatch.`);
    console.log(
      `   Next step: Review rendered draft emails in the Dark Mode HTML artifact (Gate 2).`,
    );
    console.log(
      `   Outreach dispatch (--send --confirm-drafts) may ONLY be invoked after explicit Gate 2 copy approval.\n`,
    );

    return {
      mode: "gate1",
      weekend,
      location,
      includeVenues: parsed.includeVenues,
      excludeVenues: parsed.excludeVenues,
      candidates: eligibleVenues,
      density,
      pitches: [],
      gate1Record,
    };
  }

  // -------------------------------------------------------------------------
  // Mode: Record Gate 2 Pitch Copy Approval & Review Loop (--record-gate2 / --gate2)
  // -------------------------------------------------------------------------
  if (parsed.mode === "gate2") {
    return await runGate2Review(parsed, fetchFn, openBrowserImpl);
  }

  // -------------------------------------------------------------------------
  // Discovery & Batch Send Modes
  // -------------------------------------------------------------------------
  if (!parsed.weekend) {
    console.error(
      "Usage: deno task book-gig [--send [--confirm-drafts]|--record-gate1|--record-gate2 [--confirm-all]|--replies|--link-gig <venue>|--hold <venue> --until <date>|--booked-through <date>] <target-weekend> [location] [--venues <ids>] [--skip <ids>]",
    );
    console.error("Examples:");
    console.error('  deno task book-gig "Oct 16-18 2026" "Lynchburg, VA"');
    console.error(
      '  deno task book-gig --record-gate1 "Oct 16-18 2026" "Lynchburg, VA" --venues "v1,v2"',
    );
    console.error('  deno task book-gig --record-gate1 "Oct 16-18 2026"');
    console.error(
      '  deno task book-gig --record-gate2 "Oct 16-18 2026" "Lynchburg, VA" --confirm-all',
    );
    console.error(
      '  deno task book-gig --record-gate2 "Oct 16-18 2026" --tweak-venue "Olde Salem" --custom-body "Hi folks..."',
    );
    console.error('  deno task book-gig --send "Oct 16-18 2026" "Lynchburg, VA" --confirm-drafts');
    console.error(
      '  deno task book-gig --send "Oct 16-18 2026" "Lynchburg, VA" --confirm-drafts --venues "v1,v2"',
    );
    console.error(
      '  deno task book-gig --send "Oct 16-18 2026" "Lynchburg, VA" --confirm-drafts --skip "v3"',
    );
    console.error('  deno task book-gig --replies "Oct 16-18 2026"');
    console.error("  deno task book-gig --replies");
    console.error('  deno task book-gig --link-gig "Olde Salem Brewing"');
    console.error('  deno task book-gig --hold "Tequila\'s" --until 2027-01-01');
    console.error('  deno task book-gig --venue "Olde Salem Brewing" --booked-through 2026-12-31');
    throw new Error("Missing target weekend argument");
  }

  const weekend = parsed.weekend;
  const location = parsed.location;
  const isSendMode = parsed.mode === "send";

  if (isSendMode && !parsed.confirmDrafts) {
    console.error(
      "Please review the rendered pitch drafts and Dark Mode HTML artifact first.",
    );
    console.error(
      'Usage: deno task book-gig --send "<weekend>" [location] --confirm-drafts [--venues <ids>]',
    );
    throw new Error(
      "Batch outreach dispatch requires explicit draft confirmation via --confirm-drafts.",
    );
  }

  console.log(`\n======================================================`);
  if (isSendMode) {
    console.log(`  🚀 book-gig: Batch Outreach Dispatch`);
  } else {
    console.log(`  🎵 book-gig: Target Outreach Discovery`);
  }
  console.log(`======================================================`);
  console.log(`Target Weekend:  ${weekend.label} (${weekend.start} to ${weekend.end})`);
  console.log(`Target Location: ${formatLocationDisplay(location)}`);
  console.log(`------------------------------------------------------\n`);

  // A send dispatches the run the current Gate 1 approval names, with the drafts Josh approved;
  // it never re-selects venues or re-renders copy (design 4.15.0).
  const approvedSend = isSendMode ? await prepareApprovedSend(parsed, weekend, fetchFn) : undefined;

  // 1. Fetch eligible candidates from web-jam-back
  console.log(`Fetching candidate venues from backend...`);
  const rawCandidates = await fetchCandidates({ weekend }, fetchFn);

  // 2. Filter & rank by location; the total counts each distinct venue once.
  const candidates = distinctById(filterAndRankCandidates(rawCandidates, location, {
    targetWeekend: weekend,
  }));
  const density = assessDensity(candidates, location);
  console.log(formatCandidateBreakdown(candidates));

  // 3. Output candidate table
  const pitchableCandidates = candidates.filter(isPitchableCandidate);
  const excludedCandidates = candidates.filter((c) => !isPitchableCandidate(c));

  console.log(`\nEligible Candidate Venues for ${weekend.label} (${pitchableCandidates.length}):`);
  console.log(renderCandidateTable(pitchableCandidates));

  if (excludedCandidates.length > 0) {
    console.log(`\nExcluded / On-Hold Venues (${excludedCandidates.length}):`);
    console.log(renderCandidateTable(excludedCandidates));
    console.log(`\n${formatExcludedAuditSummary(excludedCandidates)}`);
  }

  // 4. Check density and offer venue-mining recommendation
  if (density.isSparse) {
    console.log(`\n⚠️  Low candidate density (${density.count} venue(s) found).`);
    if (density.suggestedMetro) {
      console.log(
        `👉 Recommendation: Run \`/venue-mining metro ${density.suggestedMetro}\` to discover net-new venues for this region!`,
      );
    }
  }

  // 5. Render pitches for candidates with valid email using the backend's own
  // rendering (web-jam-tools#948) — the same `buildPitchEmail()` function that
  // composes what gets mailed, so the draft copy in the review artifact is
  // byte-identical to what is dispatched rather than a second, separately
  // implemented rendering that can drift from it. A send carries the approved drafts instead.
  // A venue left out of the run is not drafted, so --exclude gets past a venue with no draft.
  const pitches = approvedSend ? approvedSend.pitches : await renderPitchesFromBackend(
    candidates.filter((c) => !matchesVenueFilter(c, parsed.excludeVenues ?? [])),
    weekend,
    { tweaks: parsed.tweaks },
    fetchFn,
  );

  if (!approvedSend) {
    console.log(`\nDrafted ${pitches.length} personalized pitch email(s) via backend rendering.`);

    // 5b. Verify every rendered email against its stored template before Gate 2 artifact
    // emission — a divergence outside declared placeholders refuses the batch (D-50).
    const templates = await fetchTemplates({}, fetchFn);
    const templateVerification = verifyBatchAgainstTemplates(
      pitches,
      candidates,
      weekend,
      templates,
      verificationOptionsFromTweaks(candidates, parsed.tweaks, weekend, templates),
    );
    if (!templateVerification.valid) {
      const details = templateVerification.violations
        .map((v) => `  - ${v.venueName} (${v.venueId}): ${v.reason}`)
        .join("\n");
      throw new Error(
        `Batch refused: ${templateVerification.violations.length} rendered email(s) diverge from ` +
          `their stored Template record outside declared placeholders:\n${details}`,
      );
    }
    console.log(`✅ Every rendered email verified against its stored template — no divergence.`);
  }
  let batchDispatch: BatchDispatchResult | undefined;
  let dispatchError: BatchDispatchError | undefined;

  // 6. If in --send mode, pre-flight the whole batch, then dispatch it via POST /outreach/batch
  if (approvedSend) {
    const venueIds = approvedSend.venueIds;

    if (venueIds.length === 0) {
      console.log(
        `\n✅ Every venue in this run was pitched under this approval; nothing left to send.`,
      );
      batchDispatch = { requested: 0, sent: 0, skipped: [], records: [] };
    } else {
      console.log(
        `\nChecking the whole batch of ${venueIds.length} approved venue(s) before sending ` +
          `(pre-flight), then dispatching until none remain...`,
      );
      const venueNames = approvedSend.venueNames;
      try {
        batchDispatch = await dispatchBatchOutreach(
          {
            weekend: approvedSend.weekend,
            venueIds,
            venueNames,
            pitches,
            bookingPeriod: approvedSend.bookingPeriod,
            batchId: approvedSend.batchId,
            venueApprovalRevision: approvedSend.run.revision,
            onProgress: (p) => {
              console.log(
                `  → Send call ${p.callNumber}: ${p.sent} sent so far, ` +
                  `${p.skipped} skipped so far, ${p.remaining} remaining`,
              );
            },
          },
          fetchFn,
        );

        console.log(`\n📤 Batch Outreach Dispatch Summary:`);
        console.log(`  • Requested: ${batchDispatch.requested}`);
        console.log(`  • Successfully Dispatched: ${batchDispatch.sent}`);
        console.log(`  • Skipped: ${batchDispatch.skipped.length}`);

        if (batchDispatch.skipped.length > 0) {
          for (const s of batchDispatch.skipped) {
            console.log(`    - ${s.venueName}: ${s.reason}`);
          }
        }

        console.log(
          `\n✅ Email touches recorded on venue timelines and active campaigns created in MongoDB.`,
        );
        console.log(
          `📧 Each pitch CC'd Josh & Maria (joshua.v.sherman@gmail.com, chemmariasherman@gmail.com).`,
        );
      } catch (err) {
        if (!(err instanceof BatchDispatchError)) {
          console.error(`❌ Batch dispatch failed: ${(err as Error).message}`);
          throw err;
        }
        // A send-call refusal ends the dispatch (design: "What dispatch refuses"). Emails already
        // sent stay sent, so the partial result goes into the published report (step 7) before the
        // error is rethrown at the end; the report is the durable record of what went out.
        console.error(`\n❌ Batch dispatch halted: ${err.message}`);
        if (err.stage === "preflight") {
          // The pre-flight sends nothing, so there is no partial result to record.
          console.log(
            `\n📤 Pre-flight refused. Nothing was sent. Unsent venues (${err.unsentVenues.length}):`,
          );
          for (const v of err.unsentVenues) console.log(`    - ${v.venueName}`);
          throw err;
        }
        dispatchError = err;
        batchDispatch = err.partialResult;
        console.log(
          `\n📤 Dispatch stopped. Emails sent before the stop: ${err.partialResult.sent}`,
        );
        console.log(`  • Skipped: ${err.partialResult.skipped.length}`);
        console.log(`  • Unsent venues (${err.unsentVenues.length}):`);
        for (const v of err.unsentVenues) console.log(`    - ${v.venueName}`);
      }
    }
  }

  const result: BookGigResult = {
    mode: parsed.mode,
    weekend,
    location,
    includeVenues: parsed.includeVenues,
    excludeVenues: parsed.excludeVenues,
    confirmDrafts: parsed.confirmDrafts,
    candidates,
    density,
    pitches,
    batchDispatch,
    tweaksApplied: parsed.tweaks,
  };

  // 7. Publish the merged report to web-jam-back (the sole durable copy) and open the
  // disposable scratch HTML in Chrome for immediate review.
  let published: Awaited<ReturnType<typeof publishAndOpenReport>>;
  try {
    published = await publishAndOpenReport(
      result,
      { noOpen: parsed.noOpen, openBrowser: openBrowserImpl },
      fetchFn,
    );
  } catch (publishErr) {
    // The dispatch refusal is the primary failure; do not let a failed publish mask it.
    if (dispatchError) {
      console.error(
        `❌ Could not publish the partial-dispatch report: ${(publishErr as Error).message}`,
      );
      throw dispatchError;
    }
    throw publishErr;
  }
  const finalResult = published.result;
  for (const line of formatShownReport(finalResult)) console.log(line);
  if (published.htmlPath) {
    const absHtmlPath = path.resolve(published.htmlPath);
    console.log(
      `📁 Local Review HTML Artifact: [${
        path.basename(published.htmlPath)
      }](file://${absHtmlPath})`,
    );
    console.log(`📁 File URL: file://${absHtmlPath}`);
    if (published.opened) {
      console.log(`🚀 Automatically opened review artifact in Google Chrome.`);
    }
  }

  if (dispatchError) throw dispatchError;
  return finalResult;
}

if (import.meta.main) {
  try {
    await runBookGigCli(Deno.args);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    Deno.exit(1);
  }
}
