import { assertEquals } from "@std/assert";
import { codexTurnStatus } from "../src/director/codex_turn.ts";

Deno.test("native turn completion must match the latest start", () => {
  const event = (type: string, turn_id: string) =>
    JSON.stringify({ type: "event_msg", payload: { type, turn_id } });
  const start = event("task_started", "one");
  assertEquals(codexTurnStatus(start), "unknown");
  assertEquals(codexTurnStatus([start, event("task_complete", "one")].join("\n")), "finished");
  assertEquals(codexTurnStatus([start, event("turn_aborted", "one")].join("\n")), "failed");
  assertEquals(codexTurnStatus([start, event("task_complete", "other")].join("\n")), "unknown");
  assertEquals(
    codexTurnStatus(
      [start, event("task_complete", "one"), event("task_started", "two")].join("\n"),
    ),
    "unknown",
  );
  assertEquals(codexTurnStatus([start, event("task_complete", "one"), "{"].join("\n")), "unknown");
});
