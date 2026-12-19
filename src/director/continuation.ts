/** Decide whether an existing worker may be prompted again. Missing observations never authorize a retry. */
export type ContinuationObservation =
  | { state: "running" }
  | { state: "complete" }
  | { state: "blocked"; reason: string }
  | { state: "unknown"; reason: string }
  | {
    state: "paused";
    sessionRef: string;
    authorizedWorkRemains: boolean;
    madeProgress: boolean;
    previousPromptWithoutProgress: boolean;
  };

export type ContinuationDecision =
  | { action: "wait" | "advance" }
  | { action: "refuse" | "ask-obstacle"; reason: string }
  | { action: "continue"; sessionRef: string };

export function decideContinuation(observation: ContinuationObservation): ContinuationDecision {
  switch (observation.state) {
    case "running":
      return { action: "wait" };
    case "complete":
      return { action: "advance" };
    case "blocked":
    case "unknown":
      return { action: "refuse", reason: observation.reason || "Evidence is missing" };
    case "paused":
      if (typeof observation.sessionRef !== "string" || !observation.sessionRef.trim()) {
        return { action: "refuse", reason: "Worker session is unknown" };
      }
      if (observation.authorizedWorkRemains !== true) {
        return { action: "refuse", reason: "Remaining work is not authorized" };
      }
      if (
        typeof observation.previousPromptWithoutProgress !== "boolean" ||
        typeof observation.madeProgress !== "boolean"
      ) {
        return { action: "refuse", reason: "Worker progress is unknown" };
      }
      if (observation.previousPromptWithoutProgress && !observation.madeProgress) {
        return { action: "ask-obstacle", reason: "Worker paused again without progress" };
      }
      return { action: "continue", sessionRef: observation.sessionRef };
    default:
      return { action: "refuse", reason: "Worker state is unknown" };
  }
}
