import { assertEquals } from "@std/assert";
import {
  withAgyClaudeCapacity,
  withCodexCapacity,
  withOperatorLimits,
} from "../src/director/capacity_plan.ts";
import type { PlanEvidence } from "../src/director/plan.ts";

Deno.test("fresh agy Claude usage affects only its own planning choices", async () => {
  const common = {
    reviewer: "Astra",
    eligible: true,
    reviewerEligible: true,
    workerAvailable: true,
    reviewerAvailable: true,
    minutes: 10,
    uncertain: true,
    effort: "high",
  };
  const evidence: PlanEvidence = {
    places: 2,
    active: [],
    manual: [],
    contributors: {},
    reviewerSlots: {},
    choices: {
      a: [
        { ...common, worker: "claude-sonnet-5-5-high", tool: "agy", allowance: "agy-claude-gpt" },
        { ...common, worker: "claude-sonnet-5-5", tool: "claude-code", allowance: "claude-code" },
        { ...common, worker: "gemini-4-hydrogen-high", tool: "agy", allowance: "agy-gemini" },
      ],
    },
  };
  for (const status of ["exhausted", "unknown"] as const) {
    const planned = await withAgyClaudeCapacity(evidence, () => Promise.resolve({ status }));
    assertEquals(planned.choices.a.map((choice) => choice.workerAvailable), [false, true, true]);
  }
  const available = await withAgyClaudeCapacity(
    evidence,
    () => Promise.resolve({ status: "available" }),
  );
  assertEquals(available.choices.a.map((choice) => choice.workerAvailable), [true, true, true]);
  assertEquals(evidence.choices.a[0].workerAvailable, true);
  const codexOut = await withCodexCapacity(
    evidence,
    () => Promise.resolve({ status: "exhausted" }),
  );
  assertEquals(codexOut.choices.a.map((choice) => choice.workerAvailable), [true, true, true]);
  assertEquals(codexOut.choices.a.map((choice) => choice.reviewerAvailable), [false, false, false]);
  const reported = await withOperatorLimits(
    evidence,
    (allowance) => Promise.resolve(allowance === "claude-code" ? "exhausted" : "none"),
  );
  assertEquals(reported.choices.a.map((choice) => choice.workerAvailable), [true, false, true]);
});
