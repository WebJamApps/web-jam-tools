import { assertEquals } from "@std/assert";
import { type ContinuationObservation, decideContinuation } from "../src/director/continuation.ts";

Deno.test("paused workers continue only when authorized and identified", () => {
  const paused = {
    state: "paused" as const,
    sessionRef: "session-1",
    authorizedWorkRemains: true,
    madeProgress: true,
    previousPromptWithoutProgress: false,
  };
  assertEquals(decideContinuation(paused), { action: "continue", sessionRef: "session-1" });
  assertEquals(decideContinuation({ ...paused, sessionRef: " " }).action, "refuse");
  assertEquals(decideContinuation({ ...paused, authorizedWorkRemains: false }).action, "refuse");
  assertEquals(
    decideContinuation({ ...paused, madeProgress: false, previousPromptWithoutProgress: true })
      .action,
    "ask-obstacle",
  );
});

Deno.test("running, completed, blocked and unreadable evidence do not trigger a retry", () => {
  assertEquals(decideContinuation({ state: "running" }).action, "wait");
  assertEquals(decideContinuation({ state: "complete" }).action, "advance");
  assertEquals(
    decideContinuation({ state: "blocked", reason: "approval pending" }).action,
    "refuse",
  );
  assertEquals(decideContinuation({ state: "unknown", reason: "unreadable" }).action, "refuse");
});

Deno.test("malformed observations cannot authorize continuation", () => {
  for (
    const evidence of [
      { state: "paused", authorizedWorkRemains: true },
      { state: "paused", sessionRef: "s", authorizedWorkRemains: true },
      { state: "unrecognized" },
    ]
  ) {
    assertEquals(decideContinuation(evidence as ContinuationObservation).action, "refuse");
  }
});
