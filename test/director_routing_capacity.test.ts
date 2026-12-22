import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import type { DiscoveryScope } from "../src/director/discovery_seam.ts";
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { heldRun, OTHER_RUN, reservation } from "./support/director_reservation_fixture.ts";
import { chooseOpusRoute } from "../src/director/quota.ts";
import { routingCapacity } from "../src/director/routing_capacity.ts";
import { startRun, updateRun } from "../src/director/run.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

const REPO = EPIC_SCOPE.repository;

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

Deno.test("a fallback counts its own claim once from preparation through launch", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const key = `${REPO.toLowerCase()}#2355`;
    const bin = join(fx.root, "bin"), issueFile = join(fx.root, "issue.json");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(join(bin, "gh"), `#!/bin/sh\ncat '${issueFile}'\n`, { mode: 0o755 });
    // Stands in for the guarded label edit, which always names Opus and then its replacement.
    await Deno.writeTextFile(
      join(bin, "deno"),
      `#!/bin/sh\nsed -i 's/"Opus"/"Neon"/' '${issueFile}'\n`,
      { mode: 0o755 },
    );
    const readIssue = async () =>
      JSON.parse(await Deno.readTextFile(issueFile)) as { labels: Array<{ name: string }> };
    const labels = async () => (await readIssue()).labels.map((label) => label.name);
    const path = Deno.env.get("PATH")!;

    const trial = async (claimed: number, launched = claimed) => {
      await Deno.writeTextFile(
        issueFile,
        JSON.stringify({
          number: 2355,
          repository_url: `https://api.github.com/repos/${REPO}`,
          state: "open",
          title: "Task",
          body: "Spec",
          user: { login: "author" },
          labels: [{ name: "Opus" }, { name: "Urgent" }],
          assignees: [],
        }),
      );
      let gemini = claimed, launches = 0;
      const director = fx.options(SESSION_A, {
        stateDir: join(fx.root, crypto.randomUUID(), "director"),
        readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [gemini], codex: [0.9] }),
      });
      const run = await startRun(EPIC_SCOPE, director);
      // Another Director holds two reservations of 15%.
      const other = heldRun(reservation({ "agy-gemini": 0.15, codex: 0.1 }));
      const second = structuredClone(other.assignments[0]);
      second.key = `${REPO}#9002`;
      second.number = 9002;
      second.handoffs[0].id = "handoff-2";
      other.assignments.push(second);
      await Deno.mkdir(runPaths(OTHER_RUN, director).dir, { recursive: true });
      await saveRecord(other, director);
      const options = {
        director,
        discover: async (scope: DiscoveryScope) => await discoverWithLabels(await labels())(scope),
        planSource: {
          inspect: () => Promise.resolve("clean" as const),
          nativeWorkers: () => Promise.resolve([]),
          capacities: () =>
            Promise.resolve({
              codex: { status: "available" as const, remaining: [0.9] },
              "claude-code": { status: "exhausted" as const, remaining: [0] },
              "agy-gemini": { status: "available" as const, remaining: [gemini] },
              "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
            }),
        },
        readiness: {
          issue: async () => ({
            state: "OPEN",
            labels: await labels(),
            body: "Spec",
            totalBlockedBy: 0,
            openBlockedBy: 0,
          }),
          blockers: () => Promise.resolve([]),
          existingWork: () => Promise.resolve(false),
          modelLabels: loadModelLabels,
        },
        queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
        toolCapacity: (name: string) =>
          Promise.resolve(name === "claude-code" ? "exhausted" as const : "available" as const),
        reviewRanks: () => Promise.resolve({ neon: 1, astra: 2 }),
        launchAgy: () => {
          launches++;
          return Promise.resolve({ evidence: {}, turn: "unknown" as const });
        },
      };
      const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
        digest: string;
      };
      await directorCommand(["attest-plan", run.runId], {
        ...options,
        assessmentInput: {
          digest: challenge.digest,
          places: 3,
          minimums: { codex: 0.1, "agy-gemini": 0.12 },
          choices: [{
            key,
            worker: "gemini-4-neon-high",
            tool: "agy",
            effort: "high",
            reviewer: "Astra",
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          }],
        },
      });
      let refusal = "";
      try {
        const { routeId } = await directorCommand(
          ["prepare-opus-fallback", run.runId, REPO, "2355", "/tmp"],
          options,
        ) as { routeId: string };
        gemini = launched;
        await directorCommand(["launch-opus-fallback", run.runId, routeId, "/tmp"], options);
      } catch (error) {
        refusal = (error as Error).message;
      }
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      return {
        refused: refusal !== "",
        refusal,
        label: (await labels()).find((name) => name !== "Urgent"),
        launches,
        gemini: Number(
          activeAllowanceReservations([saved.record]).minimums["agy-gemini"].toFixed(6),
        ),
      };
    };
    try {
      Deno.env.set("PATH", `${bin}:${path}`);
      for (const balance of [0.4392, 0.42]) {
        assertEquals(await trial(balance), {
          refused: false,
          refusal: "",
          label: "Neon",
          launches: 1,
          gemini: 0.12,
        });
      }
      const short = await trial(0.4199);
      assertEquals([short.refused, short.label, short.launches, short.gemini], [
        true,
        "Opus",
        0,
        0,
      ]);
      // A balance that drops after the claim stops the launch and keeps the claim.
      const dropped = await trial(0.42, 0.4199);
      assertEquals([dropped.refused, dropped.label, dropped.launches, dropped.gemini], [
        true,
        "Neon",
        0,
        0.12,
      ]);
    } finally {
      Deno.env.set("PATH", path);
    }
  }));
