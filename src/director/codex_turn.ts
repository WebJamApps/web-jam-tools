/** A native worker turn is terminal only with a matching recorded terminal event. */
export function codexTurnStatus(transcript: string): "finished" | "failed" | "unknown" {
  let active: string | undefined;
  let terminal: "finished" | "failed" | undefined;
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return "unknown";
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return "unknown";
    const row = value as { type?: unknown; payload?: { type?: unknown; turn_id?: unknown } };
    if (row.type !== "event_msg" || !row.payload) continue;
    const event = row.payload;
    if (event.type === "task_started") {
      if (typeof event.turn_id !== "string" || !event.turn_id.trim()) return "unknown";
      active = event.turn_id;
      terminal = undefined;
    } else if (event.type === "task_complete" || event.type === "turn_aborted") {
      if (!active || event.turn_id !== active || terminal) return "unknown";
      terminal = event.type === "task_complete" ? "finished" : "failed";
    }
  }
  return terminal ?? "unknown";
}
