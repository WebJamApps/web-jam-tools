/** Single unified Codex capacity reader for planning, review, dispatch, fallback, recovery and expiry. */
import { readCodexSession } from "../shared/codex_running_model.ts";
import { verifyCoordinator } from "./identity.ts";
import type { DirectorOptions } from "./run.ts";
import type { Capacity } from "./quota.ts";

export const WEEKLY_WINDOW_MINUTES = 10_080;
const FIVE_MINUTES_MS = 5 * 60_000;
const DEFAULT_APP_SERVER_TIMEOUT_MS = 5_000;
const MAX_APP_SERVER_TIMEOUT_MS = 30_000;
const MAX_APP_SERVER_BYTES = 1024 * 1024;
const SAFE_PROVIDER = /^[A-Za-z0-9._-]+$/;

export interface CodexWindow {
  position: "primary" | "secondary";
  usedPercent: number;
  remaining: number;
  durationMinutes: number;
  resetAt: string;
}

export interface CodexCapacitySnapshot {
  status: Capacity;
  remaining: number[];
  windows: CodexWindow[];
  resetAt?: string;
  denied?: boolean;
  source: "session" | "account" | "none";
  /** When the session reported this, which can be minutes before it was read. */
  observedAt?: string;
}

/** When a snapshot stops being evidence: at its first window reset, or once its source is too old. */
export function codexSnapshotEnd(snapshot: CodexCapacitySnapshot): number | undefined {
  const ends = snapshot.windows.map((window) => Date.parse(window.resetAt));
  if (snapshot.observedAt) ends.push(Date.parse(snapshot.observedAt) + FIVE_MINUTES_MS);
  return ends.length ? Math.min(...ends) : undefined;
}

export interface CodexAccountQueryContext {
  codexHome?: string;
  modelProvider?: string;
  timeoutMs?: number;
  env?: (name: string) => string | undefined;
}

interface CacheEntry {
  key: string;
  observedAtMs: number;
  earliestResetMs?: number;
  /** Kept strictly in memory for account-change checks; never exported or persisted. */
  observedAccountId?: string;
  snapshot: CodexCapacitySnapshot;
}

/** In-memory pass-scoped cache for Codex capacity readings. Never persisted to disk or logs. */
export class CodexCapacityCache {
  readonly #entries = new Map<string, CacheEntry>();

  get(key: string, nowMs: number): CodexCapacitySnapshot | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (
      !Number.isFinite(nowMs) || nowMs < entry.observedAtMs ||
      nowMs - entry.observedAtMs > FIVE_MINUTES_MS ||
      (entry.earliestResetMs !== undefined && nowMs >= entry.earliestResetMs)
    ) {
      this.#entries.delete(key);
      return undefined;
    }
    return cloneSnapshot(entry.snapshot);
  }

  set(
    key: string,
    snapshot: CodexCapacitySnapshot,
    nowMs: number,
    observedAccountId?: string,
  ): void {
    const resets = snapshot.windows
      .map((window) => Date.parse(window.resetAt))
      .filter((value) => Number.isFinite(value));
    if (snapshot.resetAt) {
      const parsed = Date.parse(snapshot.resetAt);
      if (Number.isFinite(parsed)) resets.push(parsed);
    }
    this.#entries.set(key, {
      key,
      observedAtMs: snapshot.observedAt ? Date.parse(snapshot.observedAt) : nowMs,
      earliestResetMs: resets.length ? Math.min(...resets) : undefined,
      observedAccountId,
      snapshot: cloneSnapshot(snapshot),
    });
  }

  clear(): void {
    this.#entries.clear();
  }
}

function cloneSnapshot(snapshot: CodexCapacitySnapshot): CodexCapacitySnapshot {
  return {
    ...snapshot,
    remaining: [...snapshot.remaining],
    windows: snapshot.windows.map((window) => ({ ...window })),
  };
}

function unknownSnapshot(): CodexCapacitySnapshot {
  return { status: "unknown", remaining: [], windows: [], source: "none" };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function remainingFraction(usedPercent: number): number {
  const value = (100 - usedPercent) / 100;
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function parseWindow(
  raw: unknown,
  position: "primary" | "secondary",
  format: "session" | "account",
  nowMs: number,
): { window?: CodexWindow; exhaustedReset?: string; invalid: boolean } {
  if (!isPlainObject(raw)) return { invalid: true };
  const used = format === "session" ? raw.used_percent : raw.usedPercent;
  const duration = format === "session" ? raw.window_minutes : raw.windowDurationMins;
  const resets = format === "session" ? raw.resets_at : raw.resetsAt;
  if (
    typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100 ||
    typeof resets !== "number" || !Number.isFinite(resets)
  ) {
    return { invalid: true };
  }
  const resetMs = resets * 1000;
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) {
    return { invalid: true };
  }
  const resetDate = new Date(resetMs);
  if (!Number.isFinite(resetDate.getTime())) {
    return { invalid: true };
  }
  const resetAt = resetDate.toISOString();
  if (duration === undefined && format === "session" && used >= 100) {
    // An older session rollout omitting window_minutes still blocks when exhausted.
    return { exhaustedReset: resetAt, invalid: true };
  }
  if (typeof duration !== "number" || !Number.isSafeInteger(duration) || duration <= 0) {
    return { invalid: true };
  }
  return {
    window: {
      position,
      usedPercent: used,
      remaining: remainingFraction(used),
      durationMinutes: duration,
      resetAt,
    },
    invalid: false,
  };
}

function checkDenialFields(
  limits: Record<string, unknown>,
  format: "session" | "account",
): { denied: boolean; malformed: boolean } {
  const spendKey = format === "session" ? "spend_control_reached" : "spendControlReached";
  const reachedKey = format === "session" ? "rate_limit_reached_type" : "rateLimitReachedType";
  const individualKey = format === "session" ? "individual_limit" : "individualLimit";
  const spend = limits[spendKey];
  if (spend !== undefined && spend !== null && typeof spend !== "boolean") {
    return { denied: false, malformed: true };
  }
  const reached = limits[reachedKey];
  if (reached !== undefined && reached !== null && typeof reached !== "string") {
    return { denied: false, malformed: true };
  }
  const individual = limits[individualKey];
  let individualExhausted = false;
  if (individual !== undefined && individual !== null) {
    if (!isPlainObject(individual)) return { denied: false, malformed: true };
    const used = format === "session" ? individual.used_percent : individual.usedPercent;
    if (typeof used === "number" && Number.isFinite(used) && used >= 100) {
      individualExhausted = true;
    }
  }
  const denied = spend === true || (typeof reached === "string" && reached.trim().length > 0) ||
    individualExhausted;
  return { denied, malformed: false };
}

function evaluateRateLimitEntry(
  limits: Record<string, unknown>,
  format: "session" | "account",
  nowMs: number,
  options: {
    ordinaryUsageAllowed?: boolean | null;
    accountVerified?: boolean;
    explicitDenial?: boolean;
  } = {},
): CodexCapacitySnapshot {
  const denialCheck = checkDenialFields(limits, format);
  const explicitDenial = options.explicitDenial === true || denialCheck.denied;
  const limitId = format === "session" ? limits.limit_id : limits.limitId;
  if (limitId !== "codex") {
    return explicitDenial
      ? { status: "exhausted", remaining: [], windows: [], denied: true, source: format }
      : unknownSnapshot();
  }
  const hasPrimary = Object.hasOwn(limits, "primary");
  const hasSecondary = Object.hasOwn(limits, "secondary");
  if (!hasPrimary || !hasSecondary) {
    return explicitDenial
      ? { status: "exhausted", remaining: [], windows: [], denied: true, source: format }
      : unknownSnapshot();
  }

  const parsedWindows: CodexWindow[] = [];
  const exhaustedResets: number[] = [];
  let hasMalformedWindow = denialCheck.malformed;
  for (
    const [position, raw] of [
      ["primary", limits.primary],
      ["secondary", limits.secondary],
    ] as const
  ) {
    if (raw === null) continue;
    const result = parseWindow(raw, position, format, nowMs);
    if (result.exhaustedReset) exhaustedResets.push(Date.parse(result.exhaustedReset));
    if (result.invalid || !result.window) {
      hasMalformedWindow = true;
      continue;
    }
    parsedWindows.push(result.window);
    if (result.window.usedPercent >= 100) exhaustedResets.push(Date.parse(result.window.resetAt));
  }

  const validExhaustedResets = exhaustedResets.filter((value) => Number.isFinite(value));
  const maxResetDate = validExhaustedResets.length
    ? new Date(Math.max(...validExhaustedResets))
    : undefined;
  const resetAt = maxResetDate && Number.isFinite(maxResetDate.getTime())
    ? maxResetDate.toISOString()
    : undefined;
  const remaining = parsedWindows.map((window) => window.remaining);

  // An exhausted window or explicit denial blocks new work even when another window has room.
  if (explicitDenial || exhaustedResets.length > 0) {
    return {
      status: "exhausted",
      remaining,
      windows: parsedWindows,
      ...(resetAt ? { resetAt } : {}),
      ...(explicitDenial ? { denied: true } : {}),
      source: format,
    };
  }

  if (hasMalformedWindow || parsedWindows.length === 0) return unknownSnapshot();

  if (format === "session") {
    // A session snapshot alone has no `ordinaryUsageAllowed` confirmation; only two valid
    // non-exhausted windows establish availability without querying the local app server.
    if (options.accountVerified === false) return unknownSnapshot();
    if (parsedWindows.length !== 2) return unknownSnapshot();
    return {
      status: "available",
      remaining,
      windows: parsedWindows,
      source: "session",
    };
  }

  // Account reading (`account/rateLimits/read`):
  if (options.ordinaryUsageAllowed !== true || options.accountVerified !== true) {
    return unknownSnapshot();
  }
  if (parsedWindows.length === 2) {
    return {
      status: "available",
      remaining,
      windows: parsedWindows,
      source: "account",
    };
  }
  // A weekly window alone establishes capacity when ordinary use is permitted and the other
  // window field is explicitly null (in either position).
  if (parsedWindows.length === 1 && parsedWindows[0].durationMinutes === WEEKLY_WINDOW_MINUTES) {
    return {
      status: "available",
      remaining,
      windows: parsedWindows,
      source: "account",
    };
  }
  return unknownSnapshot();
}

interface SessionMetadataInfo {
  creatorAccountId?: string;
  accountScoped: boolean;
  modelProvider?: string;
  malformedProvider: boolean;
}

function readSessionMetaInfo(transcript: string): SessionMetadataInfo {
  let meta: Record<string, unknown> | undefined;
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { accountScoped: false, malformedProvider: false };
    }
    if (isPlainObject(parsed) && parsed.type === "session_meta" && isPlainObject(parsed.payload)) {
      meta = parsed.payload;
    }
  }
  if (!meta) return { accountScoped: false, malformedProvider: false };
  const accountScoped = meta.account_scoped === true;
  const creatorAccountId =
    typeof meta.creator_account_id === "string" && meta.creator_account_id.trim().length > 0
      ? meta.creator_account_id.trim()
      : undefined;
  let modelProvider: string | undefined;
  let malformedProvider = false;
  if (meta.model_provider !== undefined && meta.model_provider !== null) {
    if (
      typeof meta.model_provider === "string" && meta.model_provider.trim().length > 0 &&
      SAFE_PROVIDER.test(meta.model_provider.trim())
    ) {
      modelProvider = meta.model_provider.trim();
    } else {
      malformedProvider = true;
    }
  }
  return { creatorAccountId, accountScoped, modelProvider, malformedProvider };
}

/** Parse the latest fresh `token_count` event in a coordinator Codex transcript. */
export function parseCodexSessionSnapshot(
  transcript: string,
  now: Date,
): CodexCapacitySnapshot {
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return unknownSnapshot();
  let latest: { timestamp?: unknown; payload?: { rate_limits?: unknown } } | undefined;
  let sessionMeta: Record<string, unknown> | undefined;
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return unknownSnapshot();
    }
    if (!isPlainObject(value)) continue;
    if (value.type === "session_meta" && isPlainObject(value.payload)) {
      sessionMeta = value.payload;
      continue;
    }
    if (value.type !== "event_msg" || !isPlainObject(value.payload)) continue;
    if (value.payload.type === "token_count") {
      latest = { timestamp: value.timestamp, payload: value.payload };
    }
  }
  const time = typeof latest?.timestamp === "string" ? Date.parse(latest.timestamp) : NaN;
  if (!Number.isFinite(time) || time > nowMs || nowMs - time > FIVE_MINUTES_MS) {
    return unknownSnapshot();
  }
  const raw = latest?.payload?.rate_limits;
  if (!isPlainObject(raw)) return unknownSnapshot();
  const accountScoped = sessionMeta?.account_scoped === true;
  const hasCreatorAccount = typeof sessionMeta?.creator_account_id === "string" &&
    sessionMeta.creator_account_id.trim().length > 0;
  const snapshot = evaluateRateLimitEntry(raw, "session", nowMs, {
    accountVerified: !accountScoped || hasCreatorAccount,
  });
  return snapshot.source === "none"
    ? snapshot
    : { ...snapshot, observedAt: new Date(time).toISOString() };
}

/**
 * Parse a read-only `account/rateLimits/read` response in the coordinator's provider context.
 * Uses `rateLimitsByLimitId.codex` and `ordinaryUsageAllowed`; excludes account IDs from output.
 */
export function parseCodexAccountRateLimits(
  response: unknown,
  now: Date,
  options: { expectedAccountId?: string } = {},
): { snapshot: CodexCapacitySnapshot; accountId?: string } {
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs) || !isPlainObject(response)) {
    return { snapshot: unknownSnapshot() };
  }
  if (!Object.hasOwn(response, "ordinaryUsageAllowed")) {
    return { snapshot: unknownSnapshot() };
  }
  const ordinary = response.ordinaryUsageAllowed;
  if (ordinary !== null && typeof ordinary !== "boolean") {
    return { snapshot: unknownSnapshot() };
  }
  const accountId = typeof response.accountId === "string" && response.accountId.trim().length > 0
    ? response.accountId.trim()
    : undefined;
  const accountVerified = accountId !== undefined &&
    (!options.expectedAccountId || accountId === options.expectedAccountId);
  const explicitDenial = ordinary === false;

  const byId = response.rateLimitsByLimitId;
  if (!isPlainObject(byId) || !Object.hasOwn(byId, "codex") || !isPlainObject(byId.codex)) {
    return {
      snapshot: explicitDenial
        ? { status: "exhausted", remaining: [], windows: [], denied: true, source: "account" }
        : unknownSnapshot(),
      ...(accountId ? { accountId } : {}),
    };
  }
  const codex = byId.codex;
  const snapshot = evaluateRateLimitEntry(codex, "account", nowMs, {
    ordinaryUsageAllowed: ordinary,
    accountVerified,
    explicitDenial,
  });
  return { snapshot, ...(accountId ? { accountId } : {}) };
}

/** Query local `codex app-server --stdio` with read-only `account/rateLimits/read`. Never mutates state. */
export async function queryCodexAppServerRateLimits(
  context: CodexAccountQueryContext = {},
): Promise<unknown> {
  const env = context.env ?? ((name: string) => Deno.env.get(name));
  const safeEnv: Record<string, string> = {};
  for (
    const name of [
      "HOME",
      "PATH",
      "USER",
      "CODEX_HOME",
      "TMPDIR",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
    ]
  ) {
    const value = env(name);
    if (value !== undefined) safeEnv[name] = value;
  }
  if (context.codexHome) safeEnv.CODEX_HOME = context.codexHome;
  if (!safeEnv.HOME || !safeEnv.PATH) return undefined;

  const args = ["app-server"];
  if (context.modelProvider !== undefined) {
    if (!SAFE_PROVIDER.test(context.modelProvider)) return undefined;
    args.push("-c", `model_provider=${JSON.stringify(context.modelProvider)}`);
  }
  args.push("--stdio");

  const rawTimeout = context.timeoutMs ?? DEFAULT_APP_SERVER_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 50
    ? Math.min(rawTimeout, MAX_APP_SERVER_TIMEOUT_MS)
    : DEFAULT_APP_SERVER_TIMEOUT_MS;

  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("codex", {
      args,
      clearEnv: true,
      env: safeEnv,
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
  } catch {
    return undefined;
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const writer = child.stdin.getWriter();
  const reader = child.stdout.getReader();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const killChild = () => {
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
  };

  try {
    const work = async (): Promise<unknown> => {
      let buffer = "";
      let totalBytes = 0;

      const send = async (message: unknown) => {
        await writer.write(encoder.encode(JSON.stringify(message) + "\n"));
      };

      const readResponse = async (expectedId: number): Promise<Record<string, unknown>> => {
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            const parsed: unknown = JSON.parse(line);
            if (isPlainObject(parsed) && parsed.id === expectedId) return parsed;
            continue;
          }
          const chunk = await reader.read();
          if (chunk.done) throw new Error("EOF");
          totalBytes += chunk.value.length;
          if (totalBytes > MAX_APP_SERVER_BYTES) throw new Error("Response too large");
          buffer += decoder.decode(chunk.value, { stream: true });
        }
      };

      await send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "web-jam-tools-director", title: null, version: "1.0.0" },
          capabilities: { experimentalApi: false, requestAttestation: false },
        },
      });
      const init = await readResponse(1);
      if ("error" in init && init.error !== undefined) return undefined;

      await send({ jsonrpc: "2.0", method: "initialized" });
      await send({
        jsonrpc: "2.0",
        id: 2,
        method: "account/rateLimits/read",
        params: { excludeResetCreditDetails: true },
      });
      const reply = await readResponse(2);
      if ("error" in reply && reply.error !== undefined) return undefined;
      return reply.result;
    };

    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        killChild();
        resolve(undefined);
      }, timeoutMs);
    });

    return await Promise.race([work(), timeout]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (!timedOut) {
      try {
        await writer.close();
      } catch { /* ignore */ }
    }
    try {
      writer.releaseLock();
    } catch { /* ignore */ }
    try {
      await reader.cancel();
    } catch { /* ignore */ }
    try {
      reader.releaseLock();
    } catch { /* ignore */ }
    killChild();
    try {
      await child.status;
    } catch { /* ignore */ }
  }
}

function safeEnv(env: (name: string) => string | undefined, name: string): string {
  try {
    return env(name) ?? "";
  } catch {
    return "";
  }
}

function terminalIdentity(env: (name: string) => string | undefined): string {
  const tmux = safeEnv(env, "TMUX");
  const pane = safeEnv(env, "TMUX_PANE");
  if (tmux || pane) return `tmux:${tmux}:${pane}`;
  const tty = safeEnv(env, "TTY");
  const termSession = safeEnv(env, "TERM_SESSION_ID");
  return `tty:${tty}:${termSession}`;
}

/**
 * Single authoritative Codex capacity check for the verified coordinator.
 * Checks a Codex coordinator's own fresh session first; when that cannot establish capacity,
 * queries the local read-only Codex app server before returning unknown. A Claude Code coordinator
 * has no Codex session, so it always asks for the local account that its Codex workers use.
 */
export async function readCodexSnapshot(
  options: DirectorOptions = {},
): Promise<CodexCapacitySnapshot> {
  const now = options.now?.() ?? new Date();
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return unknownSnapshot();

  const identity = await verifyCoordinator(options);
  const session = identity.tool === "codex" ? await readCodexSession(options) : undefined;
  if (session && session.threadId !== identity.sessionId) return unknownSnapshot();

  const meta: Partial<SessionMetadataInfo> = session ? readSessionMetaInfo(session.text) : {};
  if (meta.malformedProvider) return unknownSnapshot();

  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const codexHome = env("CODEX_HOME") || (env("HOME") ? `${env("HOME")}/.codex` : "");
  const terminal = terminalIdentity(env);
  const cacheKey = JSON.stringify({
    sessionId: identity.sessionId,
    codexHome,
    modelProvider: meta.modelProvider ?? "",
    expectedAccountId: meta.creatorAccountId ?? "",
    terminal,
    allowance: "codex",
  });

  const cached = options.codexCapacityCache?.get(cacheKey, nowMs);
  if (cached) return cached;

  const sessionSnapshot = session && parseCodexSessionSnapshot(session.text, now);
  if (sessionSnapshot?.status === "available" || sessionSnapshot?.status === "exhausted") {
    options.codexCapacityCache?.set(cacheKey, sessionSnapshot, nowMs, meta.creatorAccountId);
    return sessionSnapshot;
  }

  // If the session declares account_scoped=true without creator_account_id, the account is
  // unverified; still check app server so explicit denials or exhausted windows block work.
  const readAccount = options.readCodexAccount ?? queryCodexAppServerRateLimits;
  let rawAccount: unknown;
  try {
    rawAccount = await readAccount({
      codexHome: codexHome || undefined,
      modelProvider: meta.modelProvider,
      timeoutMs: options.codexAppServerTimeoutMs,
      env,
    });
  } catch {
    rawAccount = undefined;
  }
  const parsed = parseCodexAccountRateLimits(rawAccount, now, {
    expectedAccountId: meta.accountScoped
      ? (meta.creatorAccountId ?? "\0unverified")
      : meta.creatorAccountId,
  });
  options.codexCapacityCache?.set(cacheKey, parsed.snapshot, nowMs, parsed.accountId);
  return parsed.snapshot;
}

/** Status + reset time using the single unified session parser. */
export function parseCodexCapacity(
  transcript: string,
  now: Date,
): { status: Capacity; resetAt?: string } {
  const snapshot = parseCodexSessionSnapshot(transcript, now);
  return snapshot.resetAt
    ? { status: snapshot.status, resetAt: snapshot.resetAt }
    : { status: snapshot.status };
}

/** Status + remaining fractions using the exact same unified session parser. */
export function parseCodexBalances(
  transcript: string,
  now: Date,
): { status: Capacity; remaining: number[] } {
  const snapshot = parseCodexSessionSnapshot(transcript, now);
  return { status: snapshot.status, remaining: snapshot.remaining };
}

/** Status + reset time using the single unified coordinator Codex capacity reader. */
export async function readCodexCapacity(
  options: DirectorOptions = {},
): Promise<{ status: Capacity; resetAt?: string }> {
  const snapshot = await readCodexSnapshot(options);
  return snapshot.resetAt
    ? { status: snapshot.status, resetAt: snapshot.resetAt }
    : { status: snapshot.status };
}

/** Status + remaining fractions using the exact same unified coordinator Codex capacity reader. */
export async function readCodexBalances(
  options: DirectorOptions = {},
): Promise<{ status: Capacity; remaining: number[] }> {
  const snapshot = await readCodexSnapshot(options);
  return { status: snapshot.status, remaining: snapshot.remaining };
}
