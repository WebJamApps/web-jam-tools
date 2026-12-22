import { assert, assertEquals } from "@std/assert";
import { replanRun } from "../src/director/plan_run.ts";
import { startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("whole-run plan uses discovery and saves the next assignment and reason", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    const key = "webjamapps/web-jam-tools#2355";
    const plan = await replanRun(run.runId, discoverFixture, {
      places: 2,
      active: [],
      manual: [],
      contributors: { [key]: [] },
      reviewerSlots: { Astra: 1 },
      choices: {
        [key]: [{
          worker: "claude-opus-5-6",
          tool: "claude-code" as const,
          effort: "high",
          allowance: "claude-code" as const,
          reviewer: "Astra",
          eligible: true,
          reviewerEligible: true,
          workerAvailable: true,
          reviewerAvailable: true,
          minutes: 30,
          uncertain: true,
        }],
      },
    }, options);
    assertEquals(plan[0].status, "candidate");
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals((saved.record.plan as { items: unknown[] }).items, plan);
  }));
