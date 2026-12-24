/** A native worker turn is terminal only with a matching recorded terminal event. */
export function codexTurnStatus(transcript: string): "finished" | "failed" | "unknown" {
  return codexTurnEvidence(transcript).status;
}

/** The terminal identifier lets a continuation distinguish its new turn from the previous one. */
export function codexTurnEvidence(transcript: string): {
  status: "finished" | "failed" | "unknown";
  turnId?: string;
} {
  let active: string | undefined;
  let terminal: "finished" | "failed" | undefined;
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return { status: "unknown" };
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return { status: "unknown" };
    const row = value as {
      type?: unknown;
      payload?: { type?: unknown; turn_id?: unknown; error?: unknown };
    };
    if (row.type !== "event_msg" || !row.payload) continue;
    const event = row.payload;
    if (event.type === "task_started") {
      if (typeof event.turn_id !== "string" || !event.turn_id.trim()) return { status: "unknown" };
      active = event.turn_id;
      terminal = undefined;
    } else if (event.type === "task_complete" || event.type === "turn_aborted") {
      if (!active || event.turn_id !== active || terminal) return { status: "unknown" };
      // A turn that a usage limit or another error ended is also written as complete.
      terminal = event.type === "task_complete" && !event.error ? "finished" : "failed";
    }
  }
  return terminal && active ? { status: terminal, turnId: active } : { status: "unknown" };
}
