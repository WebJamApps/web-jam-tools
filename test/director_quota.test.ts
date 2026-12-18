import { assertEquals } from "@std/assert";
import {
  chooseOpusRoute,
  type OpusCapacityEvidence,
  parseGeminiUsage,
} from "../src/director/quota.ts";

Deno.test("Opus quota fallback chooses only the first verified available route", () => {
  const base: OpusCapacityEvidence = {
    opus: "available",
    neon: "unknown",
    codex: "available",
    reviewer: { model: "Astra", capacity: "available", eligible: true },
    contributors: [],
    allowedModels: ["Opus", "Neon", "Terra"],
  };
  const cases: Array<[Partial<OpusCapacityEvidence>, string, string?]> = [
    [{}, "Opus", "high"],
    [{ opus: "exhausted", neon: "available" }, "Neon", "high"],
    [{ opus: "exhausted", neon: "exhausted" }, "Terra", "xhigh"],
    [{ opus: "unknown", neon: "available" }, "hold"],
    [{ opus: "exhausted", neon: "unknown" }, "hold"],
    [{ opus: "exhausted", neon: "exhausted", codex: "unknown" }, "hold"],
    [{ opus: "exhausted", neon: "available", allowedModels: ["Opus"] }, "hold"],
    [{ opus: "exhausted", neon: "available", explicitChoice: "Opus" }, "hold"],
    [{ opus: "exhausted", neon: "available", contributors: ["Astra"] }, "hold"],
    [{
      opus: "exhausted",
      neon: "available",
      reviewer: { model: "Neon", capacity: "available", eligible: true },
    }, "hold"],
    [{ opus: "exhausted", neon: "available", reviewer: undefined }, "hold"],
  ];
  for (const [changes, expected, effort] of cases) {
    const result = chooseOpusRoute({ ...base, ...changes });
    assertEquals(result.kind === "worker" ? result.model : "hold", expected);
    if (result.kind === "worker") assertEquals(result.effort, effort);
  }
});

Deno.test("Gemini quota parser requires complete fresh buckets and never treats tiny positive balance as capacity", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  const bucket = (window: string, remaining: number) => ({
    window,
    remaining_fraction: remaining,
    reset_time: "2026-12-19T00:00:00Z",
  });
  const usage = (buckets: unknown[]) => ({
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets }] } },
  });
  assertEquals(
    parseGeminiUsage(usage([bucket("weekly", 0.006), bucket("5h", 0.5)]), now).status,
    "unknown",
  );
  assertEquals(parseGeminiUsage(usage([bucket("weekly", 0), bucket("5h", 0.5)]), now), {
    status: "exhausted",
    resetAt: "2026-12-19T00:00:00.000Z",
  });
  assertEquals(parseGeminiUsage(usage([bucket("weekly", 0)]), now).status, "unknown");
  assertEquals(
    parseGeminiUsage(usage([bucket("weekly", 0), { ...bucket("5h", 0.5), disabled: true }]), now)
      .status,
    "unknown",
  );
  assertEquals(
    parseGeminiUsage(
      usage([bucket("weekly", 0), { ...bucket("5h", 0.5), reset_time: "2026-12-17T00:00:00Z" }]),
      now,
    ).status,
    "unknown",
  );
});
