import { assertEquals } from "@std/assert";
import { chooseOpusRoute } from "../src/director/quota.ts";
import { routingCapacity } from "../src/director/routing_capacity.ts";
import { startRun, updateRun } from "../src/director/run.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("fallback uses current assessed choices and separate allowance windows", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A), run = await startRun(EPIC_SCOPE, options);
    await updateRun(
      run.runId,
      (record) => ({ ...record, planJudgments: { digest: "a".repeat(64) } }),
      options,
    );
    const key = `${EPIC_SCOPE.repository.toLowerCase()}#2355`;
    const base = {
      eligible: true,
      reviewerEligible: true,
      workerAvailable: true,
      reviewerAvailable: true,
      reviewer: "Astra",
      minutes: 20,
      uncertain: true,
    };
    const neon = {
      ...base,
      worker: "gemini-4-neon-high",
      tool: "agy" as const,
      effort: "high",
      allowance: "agy-gemini" as const,
    };
    const terra = {
      ...base,
      worker: "gpt-6.1-terra",
      tool: "codex" as const,
      effort: "xhigh",
      allowance: "codex" as const,
    };
    let choices = [neon, terra], gemini: "available" | "exhausted" | "unknown" = "available";
    const plan = () =>
      Promise.resolve({
        places: 2,
        active: [],
        manual: [],
        contributors: { [key]: [] },
        choices: { [key]: choices },
        reviewerSlots: { Astra: 1 },
      });
    const capacity = (allowance: string) =>
      Promise.resolve(
        allowance === "claude-code"
          ? "exhausted" as const
          : allowance === "agy-gemini"
          ? gemini
          : "available" as const,
      );
    const route = async () =>
      chooseOpusRoute((await routingCapacity(run.runId, key, plan, capacity, options)).evidence);
    assertEquals(
      (await route()).kind === "worker" && (await route() as { model: string }).model,
      "Neon",
    );
    gemini = "exhausted";
    assertEquals(
      (await route()).kind === "worker" && (await route() as { model: string }).model,
      "Terra",
    );
    gemini = "unknown";
    assertEquals((await route()).kind, "hold");
    gemini = "available";
    choices = [{ ...neon, workerAvailable: false }, terra];
    assertEquals((await route()).kind, "hold");
  }));
