import { assertEquals } from "@std/assert";
import {
  chooseOpusRoute,
  type OpusCapacityEvidence,
  parseAgyBalances,
  parseAgyClaudeUsage,
  parseAgyGeminiCapacity,
  parseGeminiUsage,
  readAgyClaudeUsage,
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
    [{ opus: "exhausted", allowedModels: ["Terra"] }, "hold"],
    [{ opus: "exhausted", allowedModels: ["Terra"], neonExclusion: "invalid" }, "hold"],
    [{ opus: "exhausted", neonExclusion: "a".repeat(64) }, "hold"],
    [
      { opus: "exhausted", allowedModels: ["Terra"], neonExclusion: "a".repeat(64) },
      "Terra",
      "xhigh",
    ],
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

Deno.test("agy Claude and GPT windows are independent of Gemini and require fresh unambiguous evidence", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  const reset = "2026-12-19T00:00:00Z";
  const bucket = (
    window: string,
    remaining_fraction: number,
    reset_time: string | null = reset,
  ) => ({ window, remaining_fraction, reset_time });
  const usage = (
    claude: unknown[],
    gemini: unknown[] = [bucket("weekly", 0), bucket("5h", 0)],
  ) => ({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          { name: "Gemini Models", buckets: gemini },
          { name: "Claude and GPT models", buckets: claude },
        ],
      },
    },
  });
  assertEquals(parseAgyClaudeUsage(usage([bucket("weekly", 0), bucket("5h", 1, null)]), now), {
    status: "exhausted",
    resetAt: "2026-12-19T00:00:00.000Z",
  });
  const inactive = {
    window: "5h",
    remaining_fraction: 1,
    disabled: true,
    description:
      "You have hit your weekly limit, the 5-hour limit does not currently apply. Your weekly limit will fully refresh later.",
  };
  assertEquals(parseAgyClaudeUsage(usage([bucket("weekly", 0), inactive]), now), {
    status: "exhausted",
    resetAt: "2026-12-19T00:00:00.000Z",
  });
  for (
    const second of [
      { ...inactive, description: "five-hour limit disabled" },
      { ...inactive, remaining_fraction: 0 },
      { ...inactive, reset_time: reset },
    ]
  ) assertEquals(parseAgyClaudeUsage(usage([bucket("weekly", 0), second]), now).status, "unknown");
  assertEquals(
    parseAgyClaudeUsage(usage([bucket("weekly", 0.2), inactive]), now).status,
    "unknown",
  );
  assertEquals(
    parseAgyClaudeUsage(usage([bucket("weekly", 1, null), bucket("5h", 0)]), now).status,
    "exhausted",
  );
  assertEquals(
    parseAgyClaudeUsage(usage([bucket("weekly", 0.2), bucket("5h", 1, null)]), now).status,
    "available",
  );
  for (
    const bad of [
      [bucket("weekly", 1, null)],
      [bucket("weekly", 0), bucket("weekly", 1, null), bucket("5h", 1, null)],
      [bucket("weekly", 0, null), bucket("5h", 1, null)],
      [bucket("weekly", 0.5, null), bucket("5h", 1, null)],
      [bucket("weekly", 0, "2026-12-17T00:00:00Z"), bucket("5h", 1, null)],
      [bucket("weekly", 0), { ...bucket("5h", 1, null), disabled: true }],
    ]
  ) assertEquals(parseAgyClaudeUsage(usage(bad), now).status, "unknown");
  assertEquals(
    parseGeminiUsage(usage([bucket("weekly", 1, null), bucket("5h", 1, null)]), now).status,
    "exhausted",
  );
});

Deno.test("local agy Claude reader executes only the usage command", async () => {
  const root = await Deno.makeTempDir();
  try {
    const path = `${root}/agy`;
    await Deno.writeTextFile(
      path,
      `#!/bin/sh\n[ "$1" = usage ] && [ "$2" = --json ] || exit 2\nprintf '%s\\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Claude and GPT models","buckets":[{"window":"weekly","remaining_fraction":0,"reset_time":"2026-12-19T00:00:00Z"},{"window":"5h","remaining_fraction":1,"reset_time":null}]}]}}}'\n`,
    );
    await Deno.chmod(path, 0o700);
    const result = await readAgyClaudeUsage(
      new Date("2026-12-18T12:00:00Z"),
      (name) => name === "HOME" || name === "PATH" ? root : undefined,
    );
    assertEquals(result, { status: "exhausted", resetAt: "2026-12-19T00:00:00.000Z" });
  } finally {
    await Deno.remove(root, { recursive: true });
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
  assertEquals(
    parseAgyGeminiCapacity(usage([bucket("weekly", 0.006), bucket("5h", 0.5)]), now).status,
    "available",
  );
  const sooner = { ...bucket("5h", 0.5), reset_time: "2026-12-18T13:00:00Z" };
  assertEquals(parseAgyBalances(usage([bucket("weekly", 0.006), sooner]), now).gemini, {
    status: "available",
    weekly: 0.006,
    fiveHour: 0.5,
    resetAt: "2026-12-18T13:00:00.000Z",
  });
  assertEquals(parseGeminiUsage(usage([bucket("weekly", 0), bucket("5h", 0.5)]), now), {
    status: "exhausted",
    resetAt: "2026-12-19T00:00:00.000Z",
  });
  assertEquals(
    parseAgyGeminiCapacity(usage([bucket("weekly", 0), bucket("5h", 0.5)]), now).status,
    "exhausted",
  );
  assertEquals(parseGeminiUsage(usage([bucket("weekly", 0)]), now).status, "unknown");
  assertEquals(parseAgyGeminiCapacity(usage([bucket("weekly", 0)]), now).status, "unknown");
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
