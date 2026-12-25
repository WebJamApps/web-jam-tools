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

Deno.test("a launch that the wrapper refused keeps only the short reason that it gave", () => {
  const refused = (text: string) => {
    const stream = new AgyEvidence();
    stream.noteDiagnostic(text);
    return stream.outcome(1);
  };
  const outcome = { evidence: { exitCode: 1 }, turn: "unknown" as const };
  assertEquals(
    refused("ERROR: Director transfer evidence could not be verified (terminal-busy).\n"),
    { ...outcome, refusal: "terminal-busy" },
  );
  const line = "ERROR: Director transfer evidence could not be verified";
  for (
    const text of [
      "ERROR: evidence could not be verified (/home/me SECRET=1).\n",
      `${line} (some-private-word).\n`,
      `provider said: ${line} (terminal-busy).\n`,
      `${line} (terminal-busy). And more\n`,
    ]
  ) assertEquals(refused(text), outcome, text);
  assertEquals(refused(`Setup\n${line} (allowance).\nEnd\n`), { ...outcome, refusal: "allowance" });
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
