import crypto from "node:crypto";
import { STATUS_CODES } from "node:http";
import type {
  BatchDispatchResult,
  DraftFingerprintItem,
  EmailTemplate,
  Gate1ApprovalRecord,
  Gate2ApprovalRecord,
  OutreachCampaignRecord,
  PitchEmail,
  PitchPreview,
  TargetWeekend,
} from "./types.ts";
import { parseTargetWeekend, resolveBookingPeriod } from "./parser.ts";

export const DEFAULT_BACKEND_URL = "https://webjamsalem.herokuapp.com";

export interface BackendConfigOptions {
  backendUrl?: string;
  token?: string;
}

export interface BackendConfig {
  baseUrl: string;
  token?: string;
}

/**
 * Resolve the backend URL and Bearer token from options, env vars, or local token file.
 */
export async function resolveBackendConfig(
  options: BackendConfigOptions = {},
): Promise<BackendConfig> {
  const baseUrl = (
    options.backendUrl ||
    Deno.env.get("WEB_JAM_BACK_URL") ||
    DEFAULT_BACKEND_URL
  ).replace(/\/+$/, "");

  let token = options.token || Deno.env.get("WEB_JAM_LLM_TOKEN");
  if (!token) {
    try {
      const home = Deno.env.get("HOME");
      if (home) {
        token = (await Deno.readTextFile(`${home}/Dropbox/web-jam-llms/web-jam-llm.token`)).trim();
      }
    } catch {
      // ignore if token file is not accessible
    }
  }

  return { baseUrl, token };
}

export function buildHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

export interface UnsentVenue {
  venueId: string;
  venueName: string;
}

export type BatchDispatchStage = "preflight" | "send";

export class BatchDispatchError extends Error {
  /** All confirmed sends and skips, including any returned by the last call. */
  readonly partialResult: BatchDispatchResult;
  readonly status?: number;
  readonly stage: BatchDispatchStage;
  /** 1-based number of the send call that failed (0 for the pre-flight). */
  readonly callNumber: number;
  /** Every venue not confirmed sent or skipped, by name. */
  readonly unsentVenues: UnsentVenue[];
  readonly dispatchId?: string;

  constructor(
    message: string,
    partialResult: BatchDispatchResult,
    context: {
      status?: number;
      stage: BatchDispatchStage;
      callNumber: number;
      unsentVenues: UnsentVenue[];
      dispatchId?: string;
    },
  ) {
    super(message);
    this.name = "BatchDispatchError";
    this.partialResult = partialResult;
    this.status = context.status;
    this.stage = context.stage;
    this.callNumber = context.callNumber;
    this.unsentVenues = context.unsentVenues;
    this.dispatchId = context.dispatchId;
  }
}

/** Running totals reported after each POST /outreach/batch call. */
export interface DispatchProgress {
  callNumber: number;
  /** Emails sent so far, across all calls. */
  sent: number;
  /** Venues skipped so far, across all calls. */
  skipped: number;
  /** Venues the backend says are still unsent. */
  remaining: number;
}

export interface DispatchBatchOptions extends BackendConfigOptions {
  weekend: TargetWeekend;
  venueIds: string[];
  /** Optional venueId -> venue name map, used to name unsent venues on a refusal. */
  venueNames?: Record<string, string>;
  templateType?: string;
  bookingPeriod?: string;
  customIntro?: string;
  customBody?: string;
  pitches?: PitchEmail[];
  /** The batch the two approvals were recorded under. */
  batchId?: string;
  /** The Gate 1 revision the run was reviewed against; preflight refuses a stale one. */
  venueApprovalRevision?: string;
  onProgress?: (progress: DispatchProgress) => void;
}

interface DispatchReply extends Partial<BatchDispatchResult> {
  message?: string;
  remaining?: number;
  stopped?: { venueId: string; venueName: string; reason: string };
  superseded?: { reason: string; unsentVenues: string[] };
  unsentVenues?: string[];
}

// Only the controller's public fields carry explanations. Never print a raw error body.
async function readDispatchReply(res: Response): Promise<DispatchReply> {
  try {
    const data = await res.json();
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    // A non-JSON refusal still has an HTTP status.
  }
  return {};
}

function refusalReason(res: Response, data: DispatchReply): string {
  return typeof data.message === "string" && data.message.trim()
    ? data.message
    : STATUS_CODES[res.status] || "Request failed";
}

function recordVenueId(record: unknown): string | undefined {
  if (record && typeof record === "object") {
    const id = (record as { venueId?: unknown }).venueId;
    if (typeof id === "string") return id;
  }
  return undefined;
}

/**
 * Dispatch batch outreach pitches to approved candidate venue IDs.
 *
 * Two steps (design Step 6, D-74/D-75/D-76): one POST /outreach/batch/preflight for the whole
 * remaining set (checks both approval gates, sends nothing, returns a dispatch id), then repeated
 * POST /outreach/batch calls carrying only that dispatch id until the reply's `remaining` is 0.
 * The venue list is never sliced on the client. A refusal on the pre-flight sends nothing; a
 * refusal, pause or approval change stops the loop at once. A BatchDispatchError carries what was
 * sent and names every unsent venue.
 */
export async function dispatchBatchOutreach(
  options: DispatchBatchOptions,
  fetchFn: typeof fetch = fetch,
): Promise<BatchDispatchResult> {
  if (!Array.isArray(options.venueIds) || options.venueIds.length === 0) {
    return { requested: 0, sent: 0, skipped: [], records: [] };
  }

  const { baseUrl, token } = await resolveBackendConfig(options);
  const bookingPeriod = options.bookingPeriod || resolveBookingPeriod(options.weekend);
  const targetDates = options.weekend.label || `${options.weekend.start} to ${options.weekend.end}`;

  const aggregate: BatchDispatchResult = {
    requested: options.venueIds.length,
    sent: 0,
    skipped: [],
    records: [],
  };

  const unsentVenues = (reply?: DispatchReply): UnsentVenue[] => {
    const handled = new Set<string>();
    for (const s of aggregate.skipped) if (s.venueId) handled.add(s.venueId);
    for (const r of aggregate.records) {
      const id = recordVenueId(r);
      if (id) handled.add(id);
    }
    const ids = options.venueIds.filter((id) => !handled.has(id));
    // The server names venues in dispatch order. Only pair a complete list with the ids.
    const names = reply?.superseded?.unsentVenues ?? reply?.unsentVenues;
    const stop = reply?.stopped;
    return ids.map((venueId, index) => {
      const name = stop?.venueId === venueId
        ? stop.venueName
        : Array.isArray(names) && names.length === ids.length
        ? names[index]
        : undefined;
      return {
        venueId,
        venueName: options.venueNames?.[venueId] || (typeof name === "string" && name) || venueId,
      };
    });
  };

  const fail = (
    explanation: string,
    context: {
      status?: number;
      stage: BatchDispatchStage;
      callNumber: number;
      dispatchId?: string;
    },
    reply?: DispatchReply,
  ): never => {
    const unsent = unsentVenues(reply);
    const names = unsent.map((v) => v.venueName).join(", ") || "none";
    const msg = `${explanation} Unsent venues: ${names}.`;
    console.error(`[book-gig] Error dispatching outreach batch: ${msg}`);
    throw new BatchDispatchError(msg, aggregate, { ...context, unsentVenues: unsent });
  };

  // Preflight must check the entire approved set before any send. Carry each preview's
  // rendering inputs alongside that set; never split it into separate approvals.
  const pitchByVenueId = new Map((options.pitches || []).map((p) => [p.venueId, p]));
  const venueCustomizations = options.venueIds.flatMap((venueId) => {
    const pitch = pitchByVenueId.get(venueId);
    const customIntro = options.customIntro ?? pitch?.customIntro;
    const customBody = options.customBody ?? pitch?.customBody;
    return customIntro || customBody ? [{ venueId, customIntro, customBody }] : [];
  });

  // Step 1: pre-flight for the whole set. Nothing is sent by this call.
  const preflightPayload: Record<string, unknown> = {
    venueIds: options.venueIds,
    targetDates,
    targetWeekend: { start: options.weekend.start, end: options.weekend.end },
    templateType: options.templateType,
    bookingPeriod,
  };
  if (options.batchId) preflightPayload.batchId = options.batchId;
  if (options.venueApprovalRevision) {
    preflightPayload.venueApprovalRevision = options.venueApprovalRevision;
  }
  if (options.customIntro) preflightPayload.customIntro = options.customIntro;
  if (options.customBody) preflightPayload.customBody = options.customBody;
  if (venueCustomizations.length > 0) preflightPayload.venueCustomizations = venueCustomizations;

  let preflightRes: Response;
  try {
    preflightRes = await fetchFn(`${baseUrl}/outreach/batch/preflight`, {
      method: "POST",
      headers: buildHeaders(token),
      body: JSON.stringify(preflightPayload),
    });
  } catch {
    return fail(
      "Outreach batch pre-flight network error. Nothing was sent.",
      { stage: "preflight", callNumber: 0 },
    );
  }
  if (!preflightRes.ok) {
    const reason = refusalReason(preflightRes, await readDispatchReply(preflightRes));
    return fail(
      `Outreach batch pre-flight refused with HTTP ${preflightRes.status}: ${reason}. ` +
        "Nothing was sent.",
      { status: preflightRes.status, stage: "preflight", callNumber: 0 },
    );
  }
  let dispatchId: string | undefined;
  try {
    const data = await preflightRes.json();
    if (typeof data?.dispatchId === "string" && data.dispatchId.trim()) {
      dispatchId = data.dispatchId.trim();
    }
  } catch {
    // handled below: no usable dispatch id
  }
  if (!dispatchId) {
    return fail(
      "Outreach batch pre-flight returned no dispatchId. Nothing was sent.",
      { status: preflightRes.status, stage: "preflight", callNumber: 0 },
    );
  }

  // Step 2: repeat the send call, carrying only the dispatch id, until nothing remains.
  let callNumber = 0;
  let lastRemaining = Infinity;
  while (true) {
    callNumber++;
    const ctx = { stage: "send" as const, callNumber, dispatchId };
    let res: Response;
    try {
      res = await fetchFn(`${baseUrl}/outreach/batch`, {
        method: "POST",
        headers: buildHeaders(token),
        body: JSON.stringify({ dispatchId }),
      });
    } catch {
      return fail(
        `Outreach batch send call ${callNumber} network error. ` +
          `Sent so far: ${aggregate.sent}. The reply to this call was lost, so venues it may have ` +
          "emailed are listed as unsent. Check Sent mail before any resend.",
        ctx,
      );
    }
    // Even a failed dispatch update can return confirmed progress from this call.
    const data = await readDispatchReply(res);
    aggregate.sent += typeof data.sent === "number" ? data.sent : 0;
    if (Array.isArray(data.skipped)) aggregate.skipped.push(...data.skipped);
    if (Array.isArray(data.records)) aggregate.records.push(...data.records);
    if (typeof data.remaining === "number") {
      options.onProgress?.({
        callNumber,
        sent: aggregate.sent,
        skipped: aggregate.skipped.length,
        remaining: data.remaining,
      });
    }

    const replyContext = { ...ctx, status: res.status };
    if (!res.ok) {
      const summary = res.status >= 500 ? "Sent so far" : "Sent before the refusal";
      const reason = refusalReason(res, data);
      const uncertain = res.status >= 500 && res.status < 600 &&
          !(typeof data.message === "string" && data.message.trim())
        ? ". The reply to this call may have been lost, so venues it may have emailed are " +
          "listed as unsent. Check Sent mail before any resend."
        : "";
      return fail(
        `Outreach batch send call ${callNumber} (HTTP ${res.status}): ${reason}${uncertain}\n${summary}: ${aggregate.sent}.`,
        replyContext,
        data,
      );
    }
    // A warning takes precedence even if the server also returned zero remaining.
    if (data.stopped || data.superseded) {
      const stop = data.stopped;
      const reason = stop?.reason ?? data.superseded?.reason;
      const venue = stop && (stop.venueName || options.venueNames?.[stop.venueId] || stop.venueId);
      const message = stop
        ? (venue ? `Dispatch paused at ${venue}` : "Dispatch paused")
        : "Dispatch ended because an approval changed";
      return fail(
        `${message}: ${typeof reason === "string" ? reason : "Dispatch halted."} ` +
          `Sent so far: ${aggregate.sent}.`,
        replyContext,
        data,
      );
    }
    if (typeof data.remaining !== "number") {
      const problem = Object.keys(data).length
        ? 'reply has no numeric "remaining" count'
        : "response unparseable";
      return fail(
        `Outreach batch send call ${callNumber} ${problem}. Check Sent mail before any resend. ` +
          `Sent so far: ${aggregate.sent}.`,
        replyContext,
      );
    }
    if (data.remaining <= 0) break;
    if (data.remaining >= lastRemaining) {
      return fail(
        `Outreach batch send call ${callNumber} made no progress (${data.remaining} still remaining). ` +
          `Stopping instead of looping. Sent so far: ${aggregate.sent}.`,
        replyContext,
      );
    }
    lastRemaining = data.remaining;
  }
  return aggregate;
}

/**
 * Fetch pending unreviewed replies and bounces via GET /outreach/replies/pending
 */
export async function fetchPendingReplies(
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<OutreachCampaignRecord[]> {
  const { baseUrl, token } = await resolveBackendConfig(options);
  const url = `${baseUrl}/outreach/replies/pending`;

  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: buildHeaders(token),
    });

    if (!res.ok) {
      console.warn(
        `[book-gig] pending replies query returned HTTP ${res.status}: ${res.statusText}`,
      );
      return [];
    }

    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn(`[book-gig] Error fetching pending replies: ${(err as Error).message}`);
    return [];
  }
}

/**
 * Fetch all outreach campaign records via GET /outreach (supports venueId / status filters)
 */
export async function fetchOutreachCampaigns(
  options: BackendConfigOptions & { venueId?: string; status?: string } = {},
  fetchFn: typeof fetch = fetch,
): Promise<OutreachCampaignRecord[]> {
  const { baseUrl, token } = await resolveBackendConfig(options);
  const params = new URLSearchParams();
  if (options.venueId) params.set("venueId", options.venueId);
  if (options.status) params.set("status", options.status);
  const queryStr = params.toString();
  const url = `${baseUrl}/outreach${queryStr ? `?${queryStr}` : ""}`;

  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: buildHeaders(token),
    });

    if (!res.ok) {
      console.warn(`[book-gig] outreach list query returned HTTP ${res.status}: ${res.statusText}`);
      return [];
    }

    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn(`[book-gig] Error fetching outreach list: ${(err as Error).message}`);
    return [];
  }
}

/**
 * Every outreach record via GET /outreach, failing closed: a failed or malformed read throws,
 * because the send step decides from these whether a run finished or a venue dropped out.
 */
export async function fetchOutreachRecordsStrict(
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<OutreachCampaignRecord[]> {
  const { baseUrl, token } = await resolveBackendConfig(options);
  const res = await fetchFn(`${baseUrl}/outreach`, { method: "GET", headers: buildHeaders(token) });
  if (!res.ok) throw new Error(`GET /outreach returned HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error("GET /outreach did not return a list of records");
  return data;
}

/**
 * Fetch venue directory from GET /venue to build an ID-to-metadata mapping.
 */
export async function fetchVenueMap(
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<Map<string, { name: string; city?: string; usState?: string }>> {
  const { baseUrl, token } = await resolveBackendConfig(options);
  const url = `${baseUrl}/venue`;
  const map = new Map<string, { name: string; city?: string; usState?: string }>();

  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: buildHeaders(token),
    });

    if (!res.ok) {
      return map;
    }

    const data = await res.json();
    if (Array.isArray(data)) {
      for (const v of data) {
        if (v && v._id) {
          map.set(String(v._id), {
            name: v.name || "",
            city: v.city,
            usState: v.usState,
          });
        }
      }
    }
  } catch {
    // Best-effort mapping; swallow errors
  }

  return map;
}

export interface FetchPitchPreviewsOptions extends BackendConfigOptions {
  venueIds: string[];
  templateType?: string;
  targetDates?: string;
  /** `YYYY-MM-DD to YYYY-MM-DD`; tells the backend which weekend's pitch history to read. */
  targetWeekend?: string;
  bookingPeriod?: string;
  customBody?: string;
  customIntro?: string;
}

/**
 * Fetch the backend's own rendering of each venue's pitch draft via the batch
 * form of GET /outreach/preview?venueIds=id1,id2,... (web-jam-tools#948).
 *
 * This calls the exact function (`buildPitchEmail`) that composes what
 * `POST /outreach/batch` mails, so the subject/body returned here are
 * byte-identical to the dispatched email rather than a second, separately
 * implemented rendering that can drift from it (design doc load-bearing
 * premise 17). Venue ids the backend cannot resolve are simply absent from
 * the returned array rather than causing the whole request to fail.
 */
export async function fetchPitchPreviews(
  options: FetchPitchPreviewsOptions,
  fetchFn: typeof fetch = fetch,
): Promise<PitchPreview[]> {
  if (!Array.isArray(options.venueIds) || options.venueIds.length === 0) {
    return [];
  }

  const { baseUrl, token } = await resolveBackendConfig(options);
  const params = new URLSearchParams();
  params.set("venueIds", options.venueIds.join(","));
  if (options.templateType) params.set("templateType", options.templateType);
  if (options.targetDates) params.set("targetDates", options.targetDates);
  if (options.targetWeekend) params.set("targetWeekend", options.targetWeekend);
  if (options.bookingPeriod) params.set("bookingPeriod", options.bookingPeriod);
  if (options.customBody) params.set("customBody", options.customBody);
  if (options.customIntro) params.set("customIntro", options.customIntro);
  const url = `${baseUrl}/outreach/preview?${params.toString()}`;

  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: buildHeaders(token),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.warn(`[book-gig] pitch preview query returned HTTP ${res.status}: ${errText}`);
      return [];
    }

    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn(`[book-gig] Error fetching pitch previews: ${(err as Error).message}`);
    return [];
  }
}

/**
 * Fetch active email templates via GET /template
 */
export async function fetchTemplates(
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<EmailTemplate[]> {
  const { baseUrl, token } = await resolveBackendConfig(options);
  const url = `${baseUrl}/template`;

  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: buildHeaders(token),
    });

    if (!res.ok) {
      console.warn(`[book-gig] template query returned HTTP ${res.status}: ${res.statusText}`);
      return [];
    }

    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn(`[book-gig] Error fetching email templates: ${(err as Error).message}`);
    return [];
  }
}

export interface RecordGate1ApprovalOptions extends BackendConfigOptions {
  batchId?: string;
  weekend: TargetWeekend | string;
  targetWeekend?: {
    start: string | Date;
    end: string | Date;
  };
  /** The venues Josh approved for this run: the current eligible selection. */
  venueIds: string[];
  /**
   * The selected venues already pitched for the weekend. Each one the stored approval already
   * holds is renewed explicitly (`reapproveVenueIds`), so it becomes due a repeat pitch.
   */
  pitchedVenueIds?: string[];
  approver?: string;
  notes?: string;
  metadata?: Record<string, unknown>;
  /** Called with how the requested set relates to the stored one, before the write. */
  onRevision?: (outcome: Gate1RevisionOutcome) => void;
}

/**
 * How a requested Gate 1 venue set relates to the one already stored for the batch.
 *
 * - `new` — nothing was stored for this batch yet.
 * - `identical` — same set; re-recording is an idempotent no-op.
 * - `widening` — every stored venue is still present and at least one was added (D-54 allows it).
 * - `non-widening` — a stored venue was removed or replaced (D-54 refuses it).
 */
export type Gate1RevisionOutcome = "new" | "identical" | "widening" | "non-widening";

/**
 * Classify a requested venue set against the stored one (D-54).
 *
 * Compares by set membership, so ordering and duplicates never make an otherwise identical
 * set look like a revision.
 */
export function classifyGate1Revision(
  storedIds: string[],
  requestedIds: string[],
): Gate1RevisionOutcome {
  const stored = new Set(storedIds.map(String));
  const requested = new Set(requestedIds.map(String));

  if (stored.size === 0) return "new";

  // Any stored venue missing from the request is a removal or a replacement, not a widening.
  const keepsEveryStoredVenue = [...stored].every((id) => requested.has(id));
  if (!keepsEveryStoredVenue) return "non-widening";

  return requested.size === stored.size ? "identical" : "widening";
}

/**
 * Record Gate 1 target venue-set approval via POST /outreach/approval/venue-set
 * (Authorizes ONLY the target venue set and nothing else; independent of Gate 2 copy approval).
 */
export async function recordGate1Approval(
  options: RecordGate1ApprovalOptions,
  fetchFn: typeof fetch = fetch,
): Promise<Gate1ApprovalRecord> {
  if (!Array.isArray(options.venueIds) || options.venueIds.length === 0) {
    throw new Error("venueIds must be a non-empty array of venue IDs");
  }

  let weekendStr: string;
  let targetWeekend = options.targetWeekend;

  if (typeof options.weekend === "string") {
    const parsed = parseTargetWeekend(options.weekend.trim());
    weekendStr = `${parsed.start}-to-${parsed.end}`;
    if (!targetWeekend) {
      targetWeekend = { start: parsed.start, end: parsed.end };
    }
  } else {
    weekendStr = `${options.weekend.start}-to-${options.weekend.end}`;
    if (!targetWeekend) {
      targetWeekend = { start: options.weekend.start, end: options.weekend.end };
    }
  }

  const batchId = (options.batchId || weekendStr).trim();
  const approver = (options.approver || "Josh").trim();

  // The backend upserts Gate 1 approval records on batchId/weekend (web-jam-back#1078
  // "model/outreach: record the venue-set approval and the per-email draft fingerprints
  // as two independent batch approvals"), so a second --record-gate1 run for the same
  // weekend rewrites whatever is stored — exactly what web-jam-back#1079 "model/outreach:
  // refuse batch dispatch unless both approvals exist and match this batch" checks dispatch
  // against. The write is conditional on the revision read here, and the stored set is the
  // weekend's history, so this client posts the union and names the run (design 4.15.1).
  const lookup = await lookupGate1Approval(batchId, options, fetchFn);

  // The lookup could not determine whether a prior approval exists. Refuse
  // (fail closed) WITHOUT posting. Proceeding here would replace an approval through the
  // backend's upsert on the strength of a failed network call.
  if (lookup.status === "indeterminate") {
    throw new Error(
      `Cannot determine whether a Gate 1 venue-set approval already exists for batch ` +
        `'${batchId}': ${lookup.reason}. Refusing to record — an approval that cannot be read ` +
        `cannot be safely revised, and recording anyway would silently overwrite it through the ` +
        `backend's upsert on the weekend key. Re-run once the backend is reachable.`,
    );
  }

  // The run is the distinct current selection. The stored set is the weekend's history: the
  // backend lets it only widen, so the clients post the union and name the run separately
  // (design 4.15.1, "Approving all eligible venues"). A historical venue left out of this run —
  // one that replied, declined or filled the weekend — stays in the history and is not renewed.
  const runIds = [...new Set(options.venueIds.map(String))];
  const stored = lookup.status === "found" ? lookup.record : null;
  const storedIds = [...new Set((stored?.venueIds || []).map(String))];
  const storedSet = new Set(storedIds);
  const historyIds = [...storedIds, ...runIds.filter((id) => !storedSet.has(id))];
  const pitched = new Set((options.pitchedVenueIds || []).map(String));
  const renewedIds = runIds.filter((id) => storedSet.has(id) && pitched.has(id));
  // The revision this client read, or null when it read none; the server refuses a stale one.
  const expectedRevision = stored && typeof stored.revision === "string" && stored.revision
    ? stored.revision
    : null;
  const revision = classifyGate1Revision(storedIds, historyIds);

  if (stored) {
    // Print the stored set beside the new one BEFORE writing, so the change is visible rather
    // than implicit (design Step 4, "An approved venue set can be widened afterwards").
    const runSet = new Set(runIds);
    const added = runIds.filter((id) => !storedSet.has(id));
    const leftOut = storedIds.filter((id) => !runSet.has(id));
    console.log(`\n📋 Stored Gate 1 venue approval for batch '${batchId}' beside this run:`);
    console.log(`  • Stored weekend history: ${storedIds.length} venue(s)`);
    console.log(`  • This run:               ${runIds.length} venue(s)`);
    console.log(`  • New to the weekend:     ${added.length} — ${added.join(", ") || "none"}`);
    console.log(
      `  • Renewed for a repeat:   ${renewedIds.length} — ${renewedIds.join(", ") || "none"}`,
    );
    console.log(
      `  • Kept in the history, not in this run: ${leftOut.length} — ${
        leftOut.join(", ") || "none"
      }`,
    );
  }

  options.onRevision?.(revision);

  const payload: Record<string, unknown> = {
    batchId,
    weekend: weekendStr,
    venueIds: historyIds,
    activeVenueIds: runIds,
    reapproveVenueIds: renewedIds,
    expectedRevision,
    approver,
  };

  if (targetWeekend) {
    payload.targetWeekend = {
      start: targetWeekend.start instanceof Date
        ? targetWeekend.start.toISOString()
        : targetWeekend.start,
      end: targetWeekend.end instanceof Date ? targetWeekend.end.toISOString() : targetWeekend.end,
    };
  }

  if (options.notes !== undefined) {
    payload.notes = options.notes;
  }

  if (options.metadata !== undefined) {
    payload.metadata = options.metadata;
  }

  const { baseUrl, token } = await resolveBackendConfig(options);
  const url = `${baseUrl}/outreach/approval/venue-set`;

  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: buildHeaders(token),
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      if (res.status === 409) {
        throw new Error(
          `Gate 1 venue-set approval returned HTTP 409: ${errText}. Another approval was recorded ` +
            `since this run read it; nothing was recorded. Show Josh the list again and re-run ` +
            `--record-gate1 once he approves it.`,
        );
      }
      throw new Error(`Gate 1 venue-set approval returned HTTP ${res.status}: ${errText}`);
    }

    const data = await res.json() as Gate1ApprovalRecord;
    if (typeof data?.revision !== "string" || !data.revision) {
      throw new Error(
        `Gate 1 venue-set approval for batch '${batchId}' came back with no revision, so copy ` +
          `approval and preflight cannot be bound to it. The backend predates run revisions ` +
          `(web-jam-back#1299 "Outreach approvals: preserve weekend history and authorize this ` +
          `run's recipients and reviewed drafts").`,
      );
    }
    return data;
  } catch (err) {
    console.error(`[book-gig] Error recording Gate 1 approval: ${(err as Error).message}`);
    throw err;
  }
}

/**
 * Outcome of a Gate 1 approval lookup, keeping "no prior approval exists" distinct from
 * "I could not find out" (D-54, web-jam-tools#959 "book-gig: provide a deliberate path to
 * revise an already-recorded Gate 1 venue-set approval").
 *
 * `fetchGate1Approval` collapses the last two into `null`, which is safe for a caller that
 * only wants to display a record but NOT for the re-record guard: the backend upserts on the
 * weekend key, so treating an unreadable lookup as "absent" silently replaces a prior
 * approval. Guard callers must use `lookupGate1Approval` and refuse on `indeterminate`.
 */
export type Gate1ApprovalLookup =
  | { status: "found"; record: Gate1ApprovalRecord }
  | { status: "absent" }
  | { status: "indeterminate"; reason: string };

/**
 * Look up the Gate 1 venue-set approval for a batch via
 * GET /outreach/approval/venue-set/:batchId, distinguishing all three outcomes.
 *
 * Only a genuine HTTP 404 means "absent". Every other failure — a non-2xx status, an
 * unparseable body, an expired token, a dropped connection — is `indeterminate`, because the
 * caller cannot tell from it whether a prior approval exists.
 */
export async function lookupGate1Approval(
  batchIdOrWeekend: string,
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<Gate1ApprovalLookup> {
  const { baseUrl, token } = await resolveBackendConfig(options);
  const cleanId = encodeURIComponent(batchIdOrWeekend.trim());
  const url = `${baseUrl}/outreach/approval/venue-set/${cleanId}`;

  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: buildHeaders(token),
    });

    if (res.status === 404) {
      return { status: "absent" };
    }

    if (!res.ok) {
      const errText = await res.text();
      return {
        status: "indeterminate",
        reason: `lookup returned HTTP ${res.status}: ${errText}`,
      };
    }

    try {
      const data = await res.json();
      return { status: "found", record: data as Gate1ApprovalRecord };
    } catch (err) {
      return {
        status: "indeterminate",
        reason: `lookup returned an unparseable response body: ${(err as Error).message}`,
      };
    }
  } catch (err) {
    return {
      status: "indeterminate",
      reason: `lookup could not be completed: ${(err as Error).message}`,
    };
  }
}

/**
 * Fetch Gate 1 target venue-set approval record via GET /outreach/approval/venue-set/:batchId.
 *
 * Returns `null` both when no approval exists and when the lookup could not be completed.
 * Use `lookupGate1Approval` instead wherever that distinction decides whether to write.
 */
export async function fetchGate1Approval(
  batchIdOrWeekend: string,
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<Gate1ApprovalRecord | null> {
  const lookup = await lookupGate1Approval(batchIdOrWeekend, options, fetchFn);

  if (lookup.status === "found") {
    return lookup.record;
  }

  if (lookup.status === "indeterminate") {
    console.warn(`[book-gig] fetchGate1Approval could not determine state: ${lookup.reason}`);
  }

  return null;
}

/**
 * Compute SHA-256 draft content fingerprint (matching web-jam-back's computeDraftFingerprint, D-39, D-41).
 */
export function computeDraftFingerprint(
  content: string | { subject?: string; body?: string },
): string {
  const normalized = typeof content === "string"
    ? content.trim()
    : `${(content.subject || "").trim()}\n\n${(content.body || "").trim()}`;
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

export interface RecordGate2ApprovalOptions extends BackendConfigOptions {
  batchId?: string;
  weekend: TargetWeekend | string;
  targetWeekend?: {
    start: string | Date;
    end: string | Date;
  };
  draftFingerprints: DraftFingerprintItem[];
  /** The Gate 1 revision the drafts were reviewed against; the server refuses a stale one. */
  venueApprovalRevision: string;
  approver?: string;
  notes?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Record Gate 2 draft copy approval via POST /outreach/approval/draft-fingerprints
 * (Authorizes ONLY the draft copy via content fingerprints and nothing else; independent of Gate 1 venue-set approval).
 */
export async function recordGate2Approval(
  options: RecordGate2ApprovalOptions,
  fetchFn: typeof fetch = fetch,
): Promise<Gate2ApprovalRecord> {
  if (!Array.isArray(options.draftFingerprints) || options.draftFingerprints.length === 0) {
    throw new Error("draftFingerprints must be a non-empty array");
  }

  for (const fp of options.draftFingerprints) {
    if (!fp.venueId || typeof fp.venueId !== "string" || !fp.venueId.trim()) {
      throw new Error(`invalid venueId in draftFingerprints: '${fp.venueId}'`);
    }
    if (!fp.fingerprint || typeof fp.fingerprint !== "string" || !fp.fingerprint.trim()) {
      throw new Error(`fingerprint is required for venueId '${fp.venueId}'`);
    }
  }

  let weekendStr: string;
  let targetWeekend = options.targetWeekend;

  if (typeof options.weekend === "string") {
    const parsed = parseTargetWeekend(options.weekend.trim());
    weekendStr = `${parsed.start}-to-${parsed.end}`;
    if (!targetWeekend) {
      targetWeekend = { start: parsed.start, end: parsed.end };
    }
  } else {
    weekendStr = `${options.weekend.start}-to-${options.weekend.end}`;
    if (!targetWeekend) {
      targetWeekend = { start: options.weekend.start, end: options.weekend.end };
    }
  }

  const batchId = (options.batchId || weekendStr).trim();
  const approver = (options.approver || "Josh").trim();
  const venueApprovalRevision = (options.venueApprovalRevision || "").trim();
  if (!venueApprovalRevision) {
    throw new Error(
      `Gate 2 copy approval for batch '${batchId}' needs the Gate 1 revision the drafts were ` +
        `reviewed against; nothing was recorded.`,
    );
  }

  // A fresh approval of the displayed drafts replaces this run's earlier fingerprints, even when
  // the weekend already holds a copy approval; the server binds it to the Gate 1 revision and
  // refuses one that is stale (design, "Step 5: Pitch Copy and GATE 2").
  const payload: Record<string, unknown> = {
    batchId,
    weekend: weekendStr,
    draftFingerprints: options.draftFingerprints,
    venueApprovalRevision,
    approver,
  };

  if (targetWeekend) {
    payload.targetWeekend = {
      start: targetWeekend.start instanceof Date
        ? targetWeekend.start.toISOString()
        : targetWeekend.start,
      end: targetWeekend.end instanceof Date ? targetWeekend.end.toISOString() : targetWeekend.end,
    };
  }

  if (options.notes !== undefined) {
    payload.notes = options.notes;
  }

  if (options.metadata !== undefined) {
    payload.metadata = options.metadata;
  }

  const { baseUrl, token } = await resolveBackendConfig(options);
  const url = `${baseUrl}/outreach/approval/draft-fingerprints`;

  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: buildHeaders(token),
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      const reload = res.status === 409
        ? ". The venue approval changed since these drafts were reviewed; nothing was recorded. " +
          "Review the drafts again for the current approval"
        : "";
      throw new Error(
        `Gate 2 draft copy approval returned HTTP ${res.status}: ${errText}${reload}`,
      );
    }

    const data = await res.json();
    return data as Gate2ApprovalRecord;
  } catch (err) {
    if ((err as Error).message.includes("Gate 2 draft copy approval returned HTTP")) {
      throw err;
    }
    throw new Error(`Failed to record Gate 2 draft copy approval: ${(err as Error).message}`);
  }
}

/**
 * Fetch Gate 2 draft copy approval record via GET /outreach/approval/draft-fingerprints/:batchId
 */
export async function fetchGate2Approval(
  batchIdOrWeekend: string,
  options: BackendConfigOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<Gate2ApprovalRecord | null> {
  const { baseUrl, token } = await resolveBackendConfig(options);
  const cleanId = encodeURIComponent(batchIdOrWeekend.trim());
  const url = `${baseUrl}/outreach/approval/draft-fingerprints/${cleanId}`;

  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: buildHeaders(token),
    });

    if (res.status === 404) {
      return null;
    }

    if (!res.ok) {
      const errText = await res.text();
      console.warn(`[book-gig] fetchGate2Approval returned HTTP ${res.status}: ${errText}`);
      return null;
    }

    const data = await res.json();
    return data as Gate2ApprovalRecord;
  } catch (err) {
    console.warn(`[book-gig] Error fetching Gate 2 approval: ${(err as Error).message}`);
    return null;
  }
}
