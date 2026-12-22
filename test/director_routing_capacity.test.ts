import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import type { DiscoveryScope } from "../src/director/discovery_seam.ts";
import type { RunRecord } from "../src/director/record.ts";
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { heldRun, OTHER_RUN, reservation } from "./support/director_reservation_fixture.ts";
import { chooseOpusRoute } from "../src/director/quota.ts";
import { readAssessedPlan, refreshRoutedPlan } from "../src/director/plan_assessment.ts";
import { githubPickup } from "../src/director/routing.ts";
import { routingCapacity } from "../src/director/routing_capacity.ts";
import { claimRoutingLaunch, startRun, updateRun } from "../src/director/run.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

const REPO = EPIC_SCOPE.repository;
type SavedPlan = {
  minimums: Record<string, number>;
  choices: Array<{ worker: string; effort: string; reviewer: string }>;
};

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

    const trial = async (claimed: number, change: {
      /** The balances after pickup: Neon's five-hour window, and the reviewer's weekly one. */
      gemini?: number;
      codex?: number;
      /** A change to the approved plan after pickup. */
      plan?: (plan: SavedPlan) => void;
      /** A change to the saved claim after pickup. */
      claim?: (run: RunRecord) => void;
      /** Run one check alone: the plan reading or the locked one. Both run by default. */
      only?: "plan" | "lock";
    } = {}) => {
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
      let gemini = claimed, codex = 0.9, launches = 0;
      const director = fx.options(SESSION_A, {
        stateDir: join(fx.root, crypto.randomUUID(), "director"),
        readAllowanceBalances: () =>
          Promise.resolve({ "agy-gemini": [0.95, gemini], codex: [codex] }),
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
              codex: { status: "available" as const, remaining: [codex] },
              "claude-code": { status: "exhausted" as const, remaining: [0] },
              "agy-gemini": { status: "available" as const, remaining: [0.95, gemini] },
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
      const attest = async (estimate: number) => {
        const { digest } = await directorCommand(["challenge-plan", run.runId], options) as {
          digest: string;
        };
        await directorCommand(["attest-plan", run.runId], {
          ...options,
          assessmentInput: {
            digest,
            places: 3,
            minimums: { codex: 0.1, "agy-gemini": estimate },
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
      };
      const claimOf = async () => {
        const saved = await readRun(run.runId, director);
        assert("record" in saved);
        return saved.record;
      };
      await attest(0.12);
      let refusal = "", kept: RunRecord | undefined;
      try {
        const { routeId } = await directorCommand(
          ["prepare-opus-fallback", run.runId, REPO, "2355", "/tmp"],
          options,
        ) as { routeId: string };
        gemini = change.gemini ?? gemini;
        codex = change.codex ?? codex;
        if (change.plan) {
          await updateRun(run.runId, (record) => {
            change.plan!(record.planJudgments as SavedPlan);
            return record;
          }, director);
        }
        if (change.claim) {
          const record = await claimOf();
          change.claim(record);
          await saveRecord(record, director);
        }
        kept = await claimOf();
        if (change.only === "lock") await claimRoutingLaunch(run.runId, routeId, director);
        else if (change.only === "plan") {
          // The label was corrected, so carry the saved plan across it as the launch does.
          const pickup = githubPickup(fx.root, () => Promise.reject(new Error("unused")));
          const source = options.planSource;
          await refreshRoutedPlan(
            run.runId,
            routeId,
            pickup,
            options.discover,
            director,
            source,
          );
          const pending = { runId: run.runId, key, handoffId: kept.assignments[0].handoffs[0].id };
          await readAssessedPlan(run.runId, options.discover, director, source, pending);
        } else await directorCommand(["launch-opus-fallback", run.runId, routeId, "/tmp"], options);
      } catch (error) {
        refusal = (error as Error).message;
        // A refused launch leaves the claim exactly as it was.
        if (kept) assertEquals((await claimOf()).assignments, kept.assignments);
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
      const outcome = (item: Awaited<ReturnType<typeof trial>>) => [
        item.label,
        item.launches,
        item.gemini,
      ];
      const shortfall = "its five-hour window has 41.99% left, 30% is reserved for other work " +
        "and this needs 12%";
      const short = await trial(0.4199);
      assertEquals(outcome(short), ["Opus", 0, 0]);
      assertStringIncludes(short.refusal, shortfall);
      // A balance that drops after the claim stops the launch and keeps the claim.
      for (const only of [undefined, "lock"] as const) {
        const dropped = await trial(0.42, { gemini: 0.4199, only });
        assertEquals(outcome(dropped), ["Neon", 0, 0.12]);
        assertStringIncludes(dropped.refusal, shortfall);
      }
      const review = await trial(0.42, { codex: 0.15 });
      assertEquals(outcome(review), ["Neon", 0, 0.12]);
      assertStringIncludes(
        review.refusal,
        "The independent review must wait. The codex allowance is short: its weekly window has " +
          "15% left, 20% is reserved for other work and this needs 10%",
      );
      // Only the approved claim may count its own cost once, before the lock and under it.
      type Change = NonNullable<Parameters<typeof trial>[1]>;
      const handoff = (run: RunRecord) => run.assignments[0].handoffs[0];
      const changes: Array<[Change, number, string]> = [
        [{ claim: (run) => delete handoff(run).allowanceReservation }, 0, "is missing"],
        [
          {
            gemini: 0.4392,
            claim: (run) => {
              handoff(run).allowanceReservation!.minimums!["agy-gemini"] = 0.2;
            },
          },
          0.2,
          "it reserved agy-gemini 20% and codex 10%, but the current plan approves agy-gemini 12%",
        ],
        [
          {
            claim: (run) => {
              handoff(run).allowanceReservation!.allowances = ["agy-gemini"];
              delete handoff(run).allowanceReservation!.minimums!.codex;
            },
          },
          0.12,
          "it reserved agy-gemini 12%, but",
        ],
        [
          {
            gemini: 0.36,
            plan: (plan) => {
              plan.minimums["agy-gemini"] = 0.05;
            },
          },
          0.12,
          "the current plan approves agy-gemini 5%",
        ],
        ...(["worker", "effort", "reviewer"] as const).map((field): [Change, number, string] => [
          {
            plan: (plan) => {
              plan.choices[0][field] =
                { worker: "Hydrogen", effort: "low", reviewer: "Sol" }[field];
            },
          },
          0.12,
          "no longer approves its worker and reviewer",
        ]),
        [
          {
            claim: (run) => {
              handoff(run).allowanceReservation!.releasedAt = new Date().toISOString();
            },
          },
          0,
          "already released",
        ],
      ];
      for (const [change, held, reason] of changes) {
        for (const only of [undefined, "plan", "lock"] as const) {
          const refused = await trial(0.42, { ...change, only });
          assertEquals(outcome(refused), ["Neon", 0, held], reason);
          assertStringIncludes(refused.refusal, reason);
        }
      }
    } finally {
      Deno.env.set("PATH", path);
    }
  }));
