import { assertEquals } from "@std/assert";
import { AgyEvidence } from "../src/director/agy.ts";

Deno.test("agy stream ties every event to one conversation with normal permission mode", () => {
  const stream = new AgyEvidence();
  stream.accept(
    JSON.stringify({
      event: "init",
      conversation_id: "s",
      init: {
        cwd: "/tmp/agy-worktrees/x",
        model: "gemini-4-hydrogen-high",
        permission_mode: "request-review",
      },
    }),
  );
  assertEquals(stream.started(), {
    sessionRef: "s",
    model: "gemini-4-hydrogen-high",
    cwd: "/tmp/agy-worktrees/x",
  });
  stream.accept(JSON.stringify({ event: "step_update", step_update: { conversation_id: "s" } }));
  stream.accept(
    JSON.stringify({ event: "result", result: { conversation_id: "s", status: "SUCCESS" } }),
  );
  assertEquals(stream.outcome(0), {
    evidence: {
      exitCode: 0,
      sessionRef: "s",
      reportedModel: "gemini-4-hydrogen-high",
      observedEffort: "high",
      observedUltracode: "unknown",
    },
    turn: "finished",
    worktree: "/tmp/agy-worktrees/x",
  });
  stream.noteDiagnostic("Tool request was denied");
  assertEquals(stream.outcome(0).turn, "blocked");
});

Deno.test("agy rejects mismatched conversations, missing result and automatic mode", () => {
  for (
    const event of [
      { event: "step_update", step_update: { conversation_id: "other" } },
      { event: "result", result: { conversation_id: "other", status: "SUCCESS" } },
    ]
  ) {
    const stream = new AgyEvidence();
    stream.accept(
      JSON.stringify({
        event: "init",
        conversation_id: "s",
        init: { cwd: "/tmp/x", model: "m", permission_mode: "request-review" },
      }),
    );
    stream.accept(JSON.stringify(event));
    assertEquals(stream.outcome(0), {
      evidence: { exitCode: 0, sessionRef: "s" },
      turn: "unknown",
    });
  }
  const automatic = new AgyEvidence();
  automatic.accept(
    JSON.stringify({
      event: "init",
      conversation_id: "s",
      init: { cwd: "/tmp/x", model: "m", permission_mode: "auto" },
    }),
  );
  assertEquals(automatic.outcome(0).turn, "unknown");
  assertEquals(automatic.started(), undefined);
});
