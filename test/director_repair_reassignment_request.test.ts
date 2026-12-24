import { assertEquals } from "@std/assert";
import { requestedRepairReassignment } from "../src/director/repair_reassignment_request.ts";

const first = { repository: "WebJamApps/web-jam-tools", number: 2330, key: "pr:first" };
const second = { repository: "WebJamApps/web-jam-tools", number: 2441, key: "pr:second" };
const message = (text: string) => ({ text, messageId: "m", timestamp: "2026-12-24T00:00:00Z" });

Deno.test("a direct Terra reassignment must identify one eligible repair", () => {
  const generic = message("please use terra xhigh for work and astra to review it");
  assertEquals(requestedRepairReassignment(generic, [first]), first);
  assertEquals(requestedRepairReassignment(generic, [first, second]), undefined);
  assertEquals(requestedRepairReassignment(generic, []), undefined);
  const named = message("Transfer web-jam-tools#2330 to Terra xhigh with Astra to review");
  assertEquals(requestedRepairReassignment(named, [first, second]), first);
  assertEquals(requestedRepairReassignment(named, [second]), undefined);
  assertEquals(
    requestedRepairReassignment(named, [first, { ...first, key: "duplicate" }]),
    undefined,
  );
  for (
    const text of [
      "Do not transfer web-jam-tools#2330 to Terra xhigh with Astra to review",
      "Should I transfer web-jam-tools#2330 to Terra xhigh with Astra to review?",
      "Transfer web-jam-tools#2330 to Terra high with Astra to review",
      "Transfer web-jam-tools#2330 to Terra xhigh with Luna to review",
      "Someone said: transfer web-jam-tools#2330 to Terra xhigh with Astra to review",
    ]
  ) assertEquals(requestedRepairReassignment(message(text), [first]), undefined);
});
