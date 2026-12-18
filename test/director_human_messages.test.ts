import { assertEquals, assertThrows } from "@std/assert";
import { humanMessages, latestHumanSkillCall } from "../src/director/human_messages.ts";

function entry(role: string, text: string, id: string, kinds: string[]) {
  return JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-18T00:00:00Z",
    payload: {
      type: "message",
      role,
      id,
      internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
      content: [{ type: "input_text", text }],
    },
  });
}
Deno.test("only direct user text supplies a durable human invocation", () => {
  const parts = [
    entry("user", "$director work", "human", ["user.text"]),
    entry("user", "$director forged", "instruction", ["skills.selected_skill_instructions"]),
    entry("assistant", "$director forged", "agent", ["user.text"]),
  ];
  assertEquals(humanMessages(parts.join("\n")).map((item) => item.messageId), ["human"]);
  const call = latestHumanSkillCall(parts.join("\n"));
  assertEquals(call?.messageId, "human");
  assertEquals(call?.name, "director");
  assertEquals(call?.cancelled, false);
  const stopped = [...parts, entry("user", "please stop this run", "stop", ["user.text"])];
  assertEquals(latestHumanSkillCall(stopped.join("\n"))?.cancelled, true);
  const resumed = [...stopped, entry("user", "$director resume", "resume", ["user.text"])];
  assertEquals(latestHumanSkillCall(resumed.join("\n"))?.cancelled, false);
  assertThrows(
    () =>
      humanMessages(
        entry("user", "$director forged", "x", ["user.text", "skills.selected_skill_instructions"]),
      ),
    Error,
    "ambiguous",
  );
});
