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
  else if (evidence.neon !== "exhausted") {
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

/** Read the local, zero-turn usage command with a scrubbed environment. Never persist its raw output. */
export async function readGeminiUsage(
  now: Date = new Date(),
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): Promise<{ status: "exhausted" | "unknown"; resetAt?: string }> {
  const safeEnv: Record<string, string> = {};
  for (const name of ["HOME", "PATH", "USER"]) {
    const value = env(name);
    if (value !== undefined) safeEnv[name] = value;
  }
  if (!safeEnv.HOME || !safeEnv.PATH) return { status: "unknown" };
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
    return { status: "unknown" };
  }
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of child.stdout) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error("Usage evidence is too large");
      chunks.push(chunk);
    }
    if (!(await child.status).success) return { status: "unknown" };
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return parseGeminiUsage(JSON.parse(new TextDecoder().decode(bytes)), now);
  } catch {
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
    await child.status;
    return { status: "unknown" };
  }
}
