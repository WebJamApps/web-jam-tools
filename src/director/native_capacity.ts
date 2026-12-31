/** Read a recent, unfiltered native agent listing from the verified coordinator session. */
import { readCodexSession } from "../shared/codex_running_model.ts";
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";
import { claudeHelpers, readClaudeRecord } from "./claude_session.ts";
import type { DirectorOptions } from "./run.ts";

function parseListingEvidence(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("The native agent listing is malformed");
  }
}

export type NativeAgentStatus = "running" | "idle" | "completed" | "failed";
export type NativeListing = Record<string, NativeAgentStatus>;

export async function readNativeListing(
  sessionId: string,
  options: DirectorOptions = {},
): Promise<NativeListing> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  if (!env("CODEX_THREAD_ID") && env("CLAUDE_CODE_SESSION_ID") === sessionId) {
    return claudeHelpers(await readClaudeRecord(sessionId, env));
  }
  const session = await readCodexSession(options);
  if (session.threadId !== sessionId) throw new Error("Coordinator session changed");
  return parseNativeListing(sessionId, session.text, options.now?.() ?? new Date());
}

export async function readNativeWorkers(
  sessionId: string,
  options: DirectorOptions = {},
): Promise<string[]> {
  const listing = await readNativeListing(sessionId, options);
  return Object.entries(listing).filter(([name, status]) =>
    name !== "/root" && (status === "running" || status === "idle")
  )
    .map(([name]) => name).sort();
}

export function parseNativeWorkers(sessionId: string, text: string, time: Date): string[] {
  const listing = parseNativeListing(sessionId, text, time);
  return Object.entries(listing).filter(([name, status]) =>
    name !== "/root" && (status === "running" || status === "idle")
  )
    .map(([name]) => name).sort();
}

/** Parse the same fresh listing for an exact worker's running/idle state. */
export function parseNativeListing(
  sessionId: string,
  text: string,
  time: Date,
): NativeListing {
  const events = text.split("\n").filter((line) => line.trim()).map((line) =>
    parseListingEvidence(line) as Record<string, unknown>
  );
  const meta = events.find((event) => event.type === "session_meta")?.payload as
    | Record<string, unknown>
    | undefined;
  if (
    !meta || meta.id !== sessionId || !isHumanStartedCodexMeta(meta) ||
    (meta.agent_path !== undefined && meta.agent_path !== "/root")
  ) {
    throw new Error("The coordinator is not the verified top-level session");
  }
  const coordinatorPath = "/root";
  const callIndex = events.findLastIndex((event) => {
    const payload = event.payload as Record<string, unknown> | undefined;
    return event.type === "response_item" && payload?.type === "function_call" &&
      payload.namespace === "collaboration" && payload.name === "list_agents";
  });
  if (callIndex < 0) throw new Error("A fresh native agent listing is required");
  const call = events[callIndex].payload as Record<string, unknown>;
  if (
    call.status !== "completed" || typeof call.call_id !== "string" ||
    typeof call.arguments !== "string" ||
    JSON.stringify(parseListingEvidence(call.arguments)) !== "{}"
  ) throw new Error("The native agent listing is filtered or incomplete");
  const matches = events.map((event, index) => ({ event, index })).filter(({ event, index }) => {
    const payload = event.payload as Record<string, unknown> | undefined;
    return index > callIndex && event.type === "response_item" &&
      payload?.type === "function_call_output" && payload.call_id === call.call_id;
  });
  if (matches.length !== 1 || typeof matches[0].event.timestamp !== "string") {
    throw new Error("The native agent listing is unavailable");
  }
  const at = Date.parse(matches[0].event.timestamp as string), now = time.getTime();
  if (!Number.isFinite(at) || at > now || now - at > 60_000) {
    throw new Error("The native agent listing is stale");
  }
  if (
    events.slice(matches[0].index + 1).some((event) => {
      const payload = event.payload as Record<string, unknown> | undefined;
      return payload?.type === "function_call" && payload.namespace === "collaboration" &&
        ["spawn_agent", "followup_task", "interrupt_agent"].includes(String(payload.name));
    })
  ) throw new Error("Native agent activity changed after the listing");
  const output = matches[0].event.payload as Record<string, unknown>;
  if (typeof output.output !== "string") throw new Error("The native agent listing is malformed");
  const parsed = parseListingEvidence(output.output);
  if (
    !parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
    !Array.isArray((parsed as Record<string, unknown>).agents)
  ) throw new Error("The native agent listing is malformed");
  const names = new Set<string>(),
    states: Record<string, "running" | "idle" | "completed" | "failed"> = {};
  for (const raw of (parsed as { agents: unknown[] }).agents) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("The native agent listing is malformed");
    }
    const item = raw as Record<string, unknown>;
    if (
      typeof item.agent_name !== "string" || !item.agent_name.startsWith("/root") ||
      names.has(item.agent_name)
    ) throw new Error("The native agent listing is ambiguous");
    names.add(item.agent_name);
    if (typeof item.agent_status === "string") {
      if (!["running", "idle"].includes(item.agent_status)) {
        throw new Error("The native agent status is unknown");
      }
      states[item.agent_name] = item.agent_status as "running" | "idle";
    } else if (
      !item.agent_status || typeof item.agent_status !== "object" ||
      Array.isArray(item.agent_status) ||
      Object.keys(item.agent_status).length !== 1 ||
      !["completed", "failed"].some((key) => Object.hasOwn(item.agent_status!, key))
    ) throw new Error("The native agent status is unknown");
    else {states[item.agent_name] = Object.hasOwn(item.agent_status, "completed")
        ? "completed"
        : "failed";}
  }
  if (!names.has(coordinatorPath)) {
    throw new Error("The coordinator is absent from its native agent listing");
  }
  return states;
}
