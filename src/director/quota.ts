/** Opus quota routing policy. Capacity values must come from fresh verified sources. */
export type Capacity = "available" | "exhausted" | "unknown";
export interface OpusCapacityEvidence {
  opus: Capacity;
  neon: Capacity;
  codex: Capacity;
  reviewer: { model: string; capacity: Capacity; eligible: boolean } | undefined;
  contributors: string[] | undefined;
  allowedModels: string[] | undefined;
  explicitChoice?: string;
  /** Digest of a verified operator restriction. Missing plan choices never populate it. */
  neonExclusion?: string;
}
export type OpusRoute =
  | { kind: "worker"; model: "Opus" | "Neon" | "Terra"; effort: "high" | "xhigh"; reviewer: string }
  | { kind: "hold"; reason: string };

/** Josh's standing Opus → Neon → Terra choice; it grants no broader label permission. */
export function chooseOpusRoute(evidence: OpusCapacityEvidence): OpusRoute {
  if (
    !evidence || !["available", "exhausted", "unknown"].includes(evidence.opus) ||
    !["available", "exhausted", "unknown"].includes(evidence.neon) ||
    !["available", "exhausted", "unknown"].includes(evidence.codex) ||
    !Array.isArray(evidence.contributors) || !Array.isArray(evidence.allowedModels) ||
    (evidence.neonExclusion !== undefined &&
      (typeof evidence.neonExclusion !== "string" ||
        !/^[a-f0-9]{64}$/.test(evidence.neonExclusion) ||
        evidence.neon !== "unknown" || evidence.allowedModels.includes("Neon"))) ||
    !evidence.reviewer || evidence.reviewer.eligible !== true ||
    evidence.reviewer.capacity !== "available" ||
    evidence.reviewer.model !== "Astra" ||
    evidence.contributors.some((model) => typeof model !== "string") ||
    evidence.allowedModels.some((model) => typeof model !== "string")
  ) {
    return { kind: "hold", reason: "Capacity or independent-review evidence is missing" };
  }
  let model: "Opus" | "Neon" | "Terra";
  if (evidence.opus === "available") model = "Opus";
  else if (evidence.opus !== "exhausted") {
    return { kind: "hold", reason: "Opus capacity is unknown" };
  } else if (evidence.neon === "available") model = "Neon";
  else if (!evidence.neonExclusion && evidence.neon !== "exhausted") {
    return { kind: "hold", reason: "Neon capacity is unknown" };
  } else if (evidence.codex === "available") model = "Terra";
  else return { kind: "hold", reason: "Codex capacity is unavailable or unknown" };
  if (evidence.explicitChoice && evidence.explicitChoice !== model) {
    return { kind: "hold", reason: "A task-specific operator choice conflicts with the route" };
  }
  if (!evidence.allowedModels.includes(model)) {
    return { kind: "hold", reason: "The selected worker is outside the run's model scope" };
  }
  if (evidence.contributors.includes(evidence.reviewer.model)) {
    return { kind: "hold", reason: "The reviewer is not independent" };
  }
  return {
    kind: "worker",
    model,
    effort: model === "Terra" ? "xhigh" : "high",
    reviewer: evidence.reviewer.model,
  };
}

/** Parse only the documented Gemini allowance buckets. A positive fraction does not prove capacity. */
export function parseGeminiUsage(
  value: unknown,
  now: Date,
): { status: "exhausted" | "unknown"; resetAt?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { status: "unknown" };
  const response = value as {
    status?: unknown;
    command?: { name?: unknown; data?: { groups?: unknown } };
  };
  if (
    response.status !== "SUCCESS" || response.command?.name !== "usage" ||
    !Array.isArray(response.command.data?.groups) || !Number.isFinite(now.getTime())
  ) return { status: "unknown" };
  const groups = response.command.data.groups.filter((item: unknown) =>
    item && typeof item === "object" && (item as { name?: unknown }).name === "Gemini Models"
  );
  if (groups.length !== 1 || !Array.isArray(groups[0].buckets)) return { status: "unknown" };
  const buckets = groups[0].buckets as Array<Record<string, unknown>>;
  const windows = ["weekly", "5h"].map((name) =>
    buckets.filter((bucket) => bucket && bucket.window === name)
  );
  if (windows.some((items) => items.length !== 1)) return { status: "unknown" };
  const values = windows.map((items) => items[0]);
  if (
    values.some((bucket) =>
      bucket.disabled === true || typeof bucket.remaining_fraction !== "number" ||
      !Number.isFinite(bucket.remaining_fraction) || bucket.remaining_fraction < 0 ||
      bucket.remaining_fraction > 1 || typeof bucket.reset_time !== "string" ||
      !Number.isFinite(Date.parse(bucket.reset_time)) ||
      Date.parse(bucket.reset_time) <= now.getTime()
    )
  ) return { status: "unknown" };
  const empty = values.filter((bucket) => bucket.remaining_fraction === 0);
  if (!empty.length) return { status: "unknown" };
  return {
    status: "exhausted",
    resetAt: new Date(Math.max(...empty.map((bucket) => Date.parse(bucket.reset_time as string))))
      .toISOString(),
  };
}

/** Positive balance in both current Gemini windows is evidence, not a work-size estimate. */
export function parseAgyGeminiCapacity(
  value: unknown,
  now: Date,
): { status: Capacity; resetAt?: string } {
  if (
    !value || typeof value !== "object" || Array.isArray(value) || !Number.isFinite(now.getTime())
  ) return { status: "unknown" };
  const response = value as {
    status?: unknown;
    command?: { name?: unknown; data?: { groups?: unknown } };
  };
  if (
    response.status !== "SUCCESS" || response.command?.name !== "usage" ||
    !Array.isArray(response.command.data?.groups)
  ) return { status: "unknown" };
  const groups = response.command.data.groups.filter((item: unknown) =>
    item && typeof item === "object" && (item as { name?: unknown }).name === "Gemini Models"
  );
  if (groups.length !== 1 || !Array.isArray(groups[0].buckets)) return { status: "unknown" };
  const buckets = groups[0].buckets as Array<Record<string, unknown>>;
  const windows = ["weekly", "5h"].map((name) =>
    buckets.filter((bucket) => bucket && bucket.window === name)
  );
  if (windows.some((items) => items.length !== 1)) return { status: "unknown" };
  const values = windows.map((items) => items[0]);
  for (const bucket of values) {
    const fraction = bucket.remaining_fraction;
    if (
      (bucket.disabled !== undefined && bucket.disabled !== false) ||
      typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1
    ) return { status: "unknown" };
    if (fraction === 1 && bucket.reset_time === null) continue;
    if (
      typeof bucket.reset_time !== "string" || !Number.isFinite(Date.parse(bucket.reset_time)) ||
      Date.parse(bucket.reset_time) <= now.getTime()
    ) return { status: "unknown" };
  }
  const empty = values.filter((bucket) => bucket.remaining_fraction === 0);
  return empty.length
    ? {
      status: "exhausted",
      resetAt: new Date(Math.max(...empty.map((bucket) => Date.parse(bucket.reset_time as string))))
        .toISOString(),
    }
    : { status: "available" };
}

/** The two windows of the separate agy Claude/GPT group must both be usable. */
export function parseAgyClaudeUsage(
  value: unknown,
  now: Date,
): { status: Capacity; resetAt?: string } {
  if (
    !value || typeof value !== "object" || Array.isArray(value) || !Number.isFinite(now.getTime())
  ) {
    return { status: "unknown" };
  }
  const response = value as {
    status?: unknown;
    command?: { name?: unknown; data?: { groups?: unknown } };
  };
  if (
    response.status !== "SUCCESS" || response.command?.name !== "usage" ||
    !Array.isArray(response.command.data?.groups)
  ) return { status: "unknown" };
  const groups = response.command.data.groups.filter((item: unknown) =>
    item && typeof item === "object" &&
    (item as { name?: unknown }).name === "Claude and GPT models"
  );
  if (groups.length !== 1 || !Array.isArray(groups[0].buckets)) return { status: "unknown" };
  const buckets = groups[0].buckets as Array<Record<string, unknown>>;
  const windows = ["weekly", "5h"].map((name) =>
    buckets.filter((bucket) => bucket && bucket.window === name)
  );
  if (windows.some((items) => items.length !== 1)) return { status: "unknown" };
  const values = windows.map((items) => items[0]);
  const weekly = values[0], fiveHour = values[1];
  if (fiveHour.disabled === true) {
    const description = fiveHour.description;
    const confirmsInactive = typeof description === "string" && description.startsWith(
      "You have hit your weekly limit, the 5-hour limit does not currently apply.",
    );
    const reset = weekly.reset_time;
    if (
      !confirmsInactive || fiveHour.remaining_fraction !== 1 ||
      (fiveHour.reset_time !== undefined && fiveHour.reset_time !== null) ||
      (weekly.disabled !== undefined && weekly.disabled !== false) ||
      weekly.remaining_fraction !== 0 || typeof reset !== "string" ||
      !Number.isFinite(Date.parse(reset)) || Date.parse(reset) <= now.getTime()
    ) return { status: "unknown" };
    return { status: "exhausted", resetAt: new Date(reset).toISOString() };
  }
  for (const bucket of values) {
    const fraction = bucket.remaining_fraction;
    if (
      (bucket.disabled !== undefined && bucket.disabled !== false) ||
      typeof fraction !== "number" || !Number.isFinite(fraction) ||
      fraction < 0 || fraction > 1
    ) return { status: "unknown" };
    if (fraction === 1 && bucket.reset_time === null) continue;
    if (
      typeof bucket.reset_time !== "string" || !Number.isFinite(Date.parse(bucket.reset_time)) ||
      Date.parse(bucket.reset_time) <= now.getTime()
    ) return { status: "unknown" };
  }
  const empty = values.filter((bucket) => bucket.remaining_fraction === 0);
  if (!empty.length) return { status: "available" };
  return {
    status: "exhausted",
    resetAt: new Date(Math.max(...empty.map((bucket) => Date.parse(bucket.reset_time as string))))
      .toISOString(),
  };
}

/** Read the local, zero-turn usage command with a scrubbed environment. Never persist raw output. */
async function readAgyUsage<T>(
  parse: (value: unknown, now: Date) => T,
  unknown: T,
  now: Date,
  env: (name: string) => string | undefined,
): Promise<T> {
  const safeEnv: Record<string, string> = {};
  for (const name of ["HOME", "PATH", "USER"]) {
    const value = env(name);
    if (value !== undefined) safeEnv[name] = value;
  }
  if (!safeEnv.HOME || !safeEnv.PATH) return unknown;
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("agy", {
      args: ["usage", "--json"],
      clearEnv: true,
      env: safeEnv,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
  } catch {
    return unknown;
  }
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of child.stdout) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error("Usage evidence is too large");
      chunks.push(chunk);
    }
    if (!(await child.status).success) return unknown;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return parse(JSON.parse(new TextDecoder().decode(bytes)), now);
  } catch {
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
    await child.status;
    return unknown;
  }
}

export function readGeminiUsage(
  now: Date = new Date(),
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): Promise<{ status: "exhausted" | "unknown"; resetAt?: string }> {
  return readAgyUsage(parseGeminiUsage, { status: "unknown" }, now, env);
}

export function readAgyClaudeUsage(
  now: Date = new Date(),
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): Promise<{ status: Capacity; resetAt?: string }> {
  return readAgyUsage(parseAgyClaudeUsage, { status: "unknown" }, now, env);
}

export function readAgyGeminiCapacity(
  now: Date = new Date(),
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): Promise<{ status: Capacity; resetAt?: string }> {
  return readAgyUsage(parseAgyGeminiCapacity, { status: "unknown" }, now, env);
}

export interface AgyBalanceSnapshot {
  status: Capacity;
  weekly?: number;
  fiveHour?: number;
  /** When the first of the two windows resets, which ends this reading. */
  resetAt?: string;
}

/** Expose only validated remaining fractions, never the raw provider response. */
export function parseAgyBalances(
  value: unknown,
  now: Date,
): { gemini: AgyBalanceSnapshot; claude: AgyBalanceSnapshot } {
  const groups = (value as { command?: { data?: { groups?: unknown } } } | null)?.command?.data
    ?.groups;
  const snapshot = (name: string, status: Capacity): AgyBalanceSnapshot => {
    if (status === "unknown" || !Array.isArray(groups)) return { status };
    const matching = groups.filter((item: unknown) =>
      item && typeof item === "object" && (item as { name?: unknown }).name === name
    );
    if (matching.length !== 1 || !Array.isArray(matching[0].buckets)) return { status: "unknown" };
    const buckets = matching[0].buckets as Array<Record<string, unknown>>;
    const read = (window: string) => {
      const found = buckets.filter((bucket) => bucket && bucket.window === window);
      return found.length === 1 && typeof found[0].remaining_fraction === "number" &&
          Number.isFinite(found[0].remaining_fraction) && found[0].remaining_fraction >= 0 &&
          found[0].remaining_fraction <= 1
        ? found[0].remaining_fraction as number
        : undefined;
    };
    const weekly = read("weekly"), fiveHour = read("5h");
    if (weekly === undefined || fiveHour === undefined) return { status: "unknown" };
    const resets = buckets.flatMap((bucket) => {
      const at = ["weekly", "5h"].includes(String(bucket?.window)) &&
          typeof bucket.reset_time === "string"
        ? Date.parse(bucket.reset_time)
        : NaN;
      return Number.isFinite(at) ? [at] : [];
    });
    return {
      status,
      weekly,
      fiveHour,
      ...(resets.length ? { resetAt: new Date(Math.min(...resets)).toISOString() } : {}),
    };
  };
  return {
    gemini: snapshot("Gemini Models", parseAgyGeminiCapacity(value, now).status),
    claude: snapshot("Claude and GPT models", parseAgyClaudeUsage(value, now).status),
  };
}

export function readAgyBalances(
  now: Date = new Date(),
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): Promise<{ gemini: AgyBalanceSnapshot; claude: AgyBalanceSnapshot }> {
  return readAgyUsage(
    parseAgyBalances,
    { gemini: { status: "unknown" }, claude: { status: "unknown" } },
    now,
    env,
  );
}
