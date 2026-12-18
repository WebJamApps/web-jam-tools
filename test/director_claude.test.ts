import { assertEquals, assertThrows } from "@std/assert";
import { claudeArguments, ClaudeEvidence } from "../src/director/claude.ts";

Deno.test("Claude launch and resume preserve independent effort and Ultracode", () => {
  const args = claudeArguments({
    cwd: "/tmp",
    prompt: "continue",
    model: "claude-opus-5-5",
    effort: "high",
    ultracode: true,
    sessionRef: "session-1",
  });
  assertEquals(args.slice(-2), ["--resume", "session-1"]);
  assertEquals(args[args.indexOf("--effort") + 1], "high");
  assertEquals(args[args.indexOf("--settings") + 1], '{"ultracode":true}');
  assertEquals(args.includes("--dangerously-skip-permissions"), false);
  assertThrows(() =>
    claudeArguments({
      cwd: "/tmp",
      prompt: "go",
      model: "m",
      effort: "high",
      ultracode: true,
      sessionRef: " ",
    })
  );
});

Deno.test("Claude session identity requires matching main-stream evidence", () => {
  const evidence = new ClaudeEvidence();
  evidence.accept(
    JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "model" }),
  );
  evidence.accept(
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: "helper",
      message: { model: "other" },
    }),
  );
  evidence.accept(
    JSON.stringify({ type: "assistant", parent_tool_use_id: null, message: { model: "model" } }),
  );
  evidence.accept(JSON.stringify({ type: "result", session_id: "s", modelUsage: { other: {} } }));
  assertEquals(evidence.evidence(0), { exitCode: 0, sessionRef: "s", reportedModel: "model" });
  assertEquals(evidence.evidence(0, "different"), { exitCode: 0 });
  evidence.accept("not json");
  assertEquals(evidence.evidence(0), { exitCode: 0 });
});

Deno.test("missing or conflicting main identity cannot verify a launch", () => {
  const evidence = new ClaudeEvidence();
  evidence.accept(
    JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "expected" }),
  );
  assertEquals(evidence.evidence(0), { exitCode: 0 });
  evidence.accept(
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: { model: "different" },
    }),
  );
  assertEquals(evidence.evidence(0), { exitCode: 0 });
});

Deno.test("deferred and denied tools cannot be mistaken for a completed turn", () => {
  for (
    const result of [
      { stop_reason: "tool_deferred" },
      { stop_reason: "tool_deferred_unavailable" },
      { permission_denials: [{ tool_name: "write" }] },
    ]
  ) {
    const evidence = new ClaudeEvidence();
    evidence.accept(
      JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "m" }),
    );
    evidence.accept(JSON.stringify({ type: "assistant", message: { model: "m" } }));
    evidence.accept(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "s",
        ...result,
      }),
    );
    assertEquals(evidence.outcome(0).turn, "blocked");
  }
});
