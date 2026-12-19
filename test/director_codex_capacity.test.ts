import { assertEquals } from "@std/assert";
import {
  parseCodexBalances,
  parseCodexCapacity,
  readCodexCapacity,
} from "../src/director/codex_capacity.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("Codex capacity requires recent, complete current allowance windows", async () => {
  const now = new Date("2026-12-19T12:00:00.000Z");
  const event = (used: number, timestamp = "2026-12-19T11:59:00.000Z") => ({
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      rate_limits: {
        limit_id: "codex",
        primary: { used_percent: used, resets_at: Date.parse("2026-12-19T13:00:00Z") / 1000 },
        secondary: null,
      },
    },
  });
  assertEquals(parseCodexCapacity(JSON.stringify(event(42)), now), { status: "available" });
  assertEquals(parseCodexBalances(JSON.stringify(event(42)), now), {
    status: "unknown",
    remaining: [],
  });
  assertEquals(parseCodexBalances(JSON.stringify(event(100)), now).status, "exhausted");
  assertEquals(parseCodexCapacity(JSON.stringify(event(100)), now), {
    status: "exhausted",
    resetAt: "2026-12-19T13:00:00.000Z",
  });
  assertEquals(parseCodexCapacity(JSON.stringify(event(42, "2026-12-19T11:00:00.000Z")), now), {
    status: "unknown",
  });
  assertEquals(parseCodexCapacity(JSON.stringify(event(42)) + "\n{", now), { status: "unknown" });
  const wrong = event(42);
  wrong.payload.rate_limits.limit_id = "premium";
  assertEquals(parseCodexCapacity(JSON.stringify(wrong), now), { status: "unknown" });
  await withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await Deno.writeTextFile(fx.sessionPath(SESSION_A), JSON.stringify(event(42)) + "\n", {
      append: true,
    });
    assertEquals(await readCodexCapacity(fx.options(SESSION_A, { now: () => now })), {
      status: "available",
    });
  });
});
