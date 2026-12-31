/** The helpers that a Claude Code coordinator still runs count towards its terminal's places. */
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { claudeHelpers } from "../src/director/claude_session.ts";
import { readNativeListing } from "../src/director/native_capacity.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

const notice = (id: string, status?: string) =>
  `<task-notification>\n<task-id>${id}</task-id>\n` +
  (status ? `<status>${status}</status>\n` : "<event>Still going</event>\n") +
  "</task-notification>";

Deno.test("a Claude Code session lists each helper from its launch to its final notice", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const listed = async () =>
      Object.keys(await readNativeListing(SESSION_A, claude.options())).sort();
    const launch = async (toolUseResult: Record<string, unknown>, name = "Agent") => {
      const id = `toolu_${crypto.randomUUID()}`;
      await claude.reply([{ type: "tool_use", id, name, input: {} }]);
      await claude.result(id, toolUseResult);
    };
    const queued = (prompt: string) =>
      claude.row({
        type: "attachment",
        attachment: { type: "queued_command", prompt, commandMode: "task-notification" },
      });
    assertEquals(await listed(), ["/root"]);
    await launch({ status: "async_launched", agentId: "a1" });
    await launch({ status: "async_launched", taskId: "w1", runId: "wf_1" }, "Workflow");
    await launch({ status: "completed", agentId: "a2" });
    assertEquals(await listed(), ["/root", "helper:a1", "helper:w1"]);
    // Neither a progress notice, nor a notice that somebody typed or a helper saw, ends one.
    await queued(notice("a1"));
    await claude.say(notice("a1", "completed"));
    await claude.row({
      type: "user",
      isSidechain: true,
      origin: { kind: "task-notification" },
      message: { role: "user", content: notice("a1", "completed") },
    });
    assertEquals(await listed(), ["/root", "helper:a1", "helper:w1"]);
    await queued(notice("a1", "completed"));
    await claude.row({
      type: "user",
      origin: { kind: "task-notification" },
      message: { role: "user", content: [{ type: "text", text: notice("w1", "killed") }] },
    });
    assertEquals(await listed(), ["/root"]);
    // A message can start a finished helper again.
    await launch(
      { success: true, message: "Resumed", resumedAgentId: "a1", revivedAgentId: "a1" },
      "SendMessage",
    );
    assertEquals(await listed(), ["/root", "helper:a1"]);
    await queued(notice("a1", "stopped"));
    assertEquals(await listed(), ["/root"]);
  }));

Deno.test("a foreground helper counts only while the newest reply waits for it", () => {
  const call = (id: string, message: string, name = "Agent") => ({
    type: "assistant",
    message: {
      id: message,
      role: "assistant",
      model: "claude-opus-5-6",
      content: [{ type: "tool_use" as const, id, name, input: {} }],
    },
  });
  const answer = (tool_use_id: string) => ({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result" as const, tool_use_id }] },
  });
  const helpers = (...rows: unknown[]) =>
    Object.keys(claudeHelpers({ rows: rows as never })).slice(1);
  // Parallel calls of one reply are saved as rows of one message.
  const parallel = [call("t1", "m1"), call("t2", "m1"), call("t3", "m1", "Bash")];
  assertEquals(helpers(...parallel), ["helper:t1", "helper:t2"]);
  assertEquals(helpers(...parallel, answer("t1")), ["helper:t2"]);
  assertEquals(helpers(...parallel, call("t4", "m2", "Bash")), []);
  assertThrows(
    () => helpers({ type: "user", toolUseResult: { status: "async_launched" }, message: {} }),
    Error,
    "cannot be read",
  );
});

Deno.test("another session's helpers are never read as the coordinator's", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start();
    await assertRejects(() => readNativeListing(SESSION_B, claude.options()));
    // A Codex coordinator still needs its own listing.
    await fx.session(SESSION_B);
    await assertRejects(
      () => readNativeListing(SESSION_B, fx.options(SESSION_B)),
      Error,
      "fresh native agent listing",
    );
  }));
