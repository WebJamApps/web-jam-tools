import { assertEquals, assertThrows } from "@std/assert";
import { parseNativeWorkers } from "../src/director/native_capacity.ts";

Deno.test("native capacity uses an unfiltered recent listing and invalidates later starts", () => {
  const timestamp = "2026-12-19T12:00:00Z";
  const events: Array<{ type: string; timestamp?: string; payload: Record<string, unknown> }> = [
    {
      type: "session_meta",
      payload: { id: "session", source: "cli", originator: "codex-tui", thread_source: "user" },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call",
        namespace: "collaboration",
        name: "list_agents",
        status: "completed",
        call_id: "call",
        arguments: "{}",
      },
    },
    {
      type: "response_item",
      timestamp,
      payload: {
        type: "function_call_output",
        call_id: "call",
        output: JSON.stringify({
          agents: [{ agent_name: "/root", agent_status: "running" }, {
            agent_name: "/root/worker",
            agent_status: "running",
          }, { agent_name: "/root/finished", agent_status: { completed: "done" } }],
        }),
      },
    },
  ];
  const text = () => events.map((event) => JSON.stringify(event)).join("\n");
  assertEquals(parseNativeWorkers("session", text(), new Date("2026-12-19T12:00:30Z")), [
    "/root/worker",
  ]);
  events[0].payload.agent_path = "/root/worker";
  assertThrows(
    () => parseNativeWorkers("session", text(), new Date("2026-12-19T12:00:30Z")),
    Error,
    "top-level",
  );
  delete events[0].payload.agent_path;
  events[0].payload.thread_source = "subagent";
  assertThrows(
    () => parseNativeWorkers("session", text(), new Date("2026-12-19T12:00:30Z")),
    Error,
    "top-level",
  );
  events[0].payload.thread_source = "user";
  assertThrows(
    () => parseNativeWorkers("session", text(), new Date("2026-12-19T12:01:01Z")),
    Error,
    "stale",
  );
  events[1].payload.arguments = '{"path_prefix":"worker"}';
  assertThrows(
    () => parseNativeWorkers("session", text(), new Date("2026-12-19T12:00:30Z")),
    Error,
    "filtered",
  );
  events[1].payload.arguments = "{}";
  events.push({
    type: "response_item",
    payload: {
      type: "function_call",
      namespace: "collaboration",
      name: "spawn_agent",
      status: "completed",
      call_id: "new",
      arguments: "{}",
    },
  });
  assertThrows(
    () => parseNativeWorkers("session", text(), new Date("2026-12-19T12:00:30Z")),
    Error,
    "changed",
  );
});
