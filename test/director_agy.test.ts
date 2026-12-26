import { assertEquals } from "@std/assert";
import { AgyEvidence, noteDiagnostics } from "../src/director/agy.ts";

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

Deno.test("a diagnostic line counts once it is complete", async () => {
  const line = "ERROR: Director transfer evidence could not be verified (allowance).";
  const noted = async (...chunks: string[]) => {
    const stream = new AgyEvidence();
    await noteDiagnostics(
      ReadableStream.from(chunks.map((chunk) => new TextEncoder().encode(chunk))),
      stream,
    );
    return stream.outcome(1).refusal;
  };
  assertEquals(await noted(line, " Something else\n"), undefined);
  assertEquals(await noted("x".repeat(5_000), line, "\n"), undefined);
  assertEquals(await noted(line.slice(0, 20), line.slice(20)), "allowance");
  assertEquals(await noted(`Setup\n${line}`, "\nEnd"), "allowance");
});

Deno.test("a denial counts wherever a long diagnostic line is split", async () => {
  const turn = async (...chunks: string[]) => {
    const stream = new AgyEvidence();
    for (
      const event of [
        {
          event: "init",
          conversation_id: "s",
          init: { cwd: "/tmp/x", model: "m", permission_mode: "request-review" },
        },
        { event: "result", result: { conversation_id: "s", status: "SUCCESS" } },
      ]
    ) stream.accept(JSON.stringify(event));
    await noteDiagnostics(
      ReadableStream.from(chunks.map((chunk) => new TextEncoder().encode(chunk))),
      stream,
    );
    return stream.outcome(0).turn;
  };
  const long = "x".repeat(3_000);
  assertEquals(await turn(`permission denied ${long}\n`), "blocked");
  assertEquals(await turn("permission denied ", long, "\n"), "blocked");
  assertEquals(await turn(long, " permission den", "ied", "\n"), "blocked");
  assertEquals(await turn(`${long} permission den`, `ied ${long}`, "\n"), "blocked");
  assertEquals(await turn(`${long} needs permission`, " after a review\n"), "blocked");
  // Half a word is not the word.
  assertEquals(await turn(`${long} denied`, "ly\n"), "finished");
  assertEquals(await turn(`${long} un`, "denied\n"), "finished");
  assertEquals(await turn(`${long} undenied ${"y".repeat(249)}`, "\n"), "finished");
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
