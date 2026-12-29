import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { codexOverride, launchReservations } from "../src/director/codex_reservation_override.ts";
import { claimAssignment, startRun, updateRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  URGENT_SCOPE,
  withDirectorFixture,
} from "./support/director_fixture.ts";

import { earlierIssue as issue, replay } from "./support/director_delivery_fixture.ts";
import { approval, checkIn, iso, json, linkDelivery, offer } from "./fixtures/agent_messages.ts";
const repository = "WebJamApps/web-jam-tools";

async function setup(fx: DirectorFixture) {
  await fx.session(SESSION_A);
  await fx.session(SESSION_B);
  await fx.invocation(SESSION_B, "urgent issues web-jam-back");
  const then = Date.now() + 100;
  const director = fx.options(SESSION_A, {
    now: () => new Date(then + 100),
    allowanceMinimums: { codex: 0.08, "claude-code": 0.16 },
    readAllowanceBalances: () => Promise.resolve({ codex: [0.25], "claude-code": [0.62, 0.9] }),
  });
  const other = fx.options(SESSION_B, {
    allowanceMinimums: { codex: 0.44, "claude-code": 0.1 },
    readAllowanceBalances: () => Promise.resolve({ codex: [1], "claude-code": [1] }),
    now: () => new Date(then - 10),
  });
  const run = await startRun(EPIC_SCOPE, director);
  const prior = await startRun(URGENT_SCOPE, other);
  await claimAssignment(prior.runId, issue(2353), other);
  const read = async (id = run.runId) => {
    const saved = await readRun(id, director);
    if (!("record" in saved)) throw new Error("Missing run");
    return saved.record;
  };
  const challenge = async () =>
    await directorCommand(["challenge-codex-override", run.runId], { director }) as {
      digest: string;
    };
  const attest = async (digest: string) =>
    await directorCommand(["attest-codex-override", run.runId], {
      director,
      assessmentInput: { digest, acceptExistingCodexReservations: true },
    });
  const authorize = async () => {
    await fx.human(
      SESSION_A,
      "Ignore existing Codex reservations for this run. I have a reset.",
      new Date(then),
    );
    await attest((await challenge()).digest);
  };
  return { director, other, run, read, prior, challenge, attest, authorize, then };
}

Deno.test("the locked launch counts new claims and other allowances even with operator consent", () =>
  withDirectorFixture(async (fx) => {
    const { director, run, read, prior, authorize } = await setup(fx);
    const claim = (n: number, codex = [0.25], claude = [0.62, 0.90]) =>
      claimAssignment(run.runId, issue(n), {
        ...director,
        readAllowanceBalances: () => Promise.resolve({ codex, "claude-code": claude }),
      });
    await assertRejects(
      () => claim(2355),
      Error,
      "Insufficient codex capacity in the weekly window: 25% remaining",
    );
    const before = await read(prior.runId);
    await authorize();
    await assertRejects(() => claim(2353), Error, "owned");
    await assertRejects(() => claim(2355, []), Error, "Cannot size");
    await assertRejects(() => claim(2355, [0]), Error, "unavailable");
    await assertRejects(
      () => claim(2355, [0.9, 0.04]),
      Error,
      "Insufficient codex capacity in the secondary window: 4% remaining",
    );
    await assertRejects(
      () => claim(2355, [0.25], [0.2, 0.9]),
      Error,
      "Insufficient claude-code capacity in the 5h window: 20% remaining",
    );
    const race = await Promise.allSettled([claim(2355, [0.11]), claim(2356, [0.11])]);
    assertEquals(race.filter((r) => r.status === "fulfilled").length, 1);
    assertEquals(await read(prior.runId), before);
    const current = await read();
    assertEquals(activeAllowanceReservations([before, current]).minimums.codex, 0.52);
    const effective = await launchReservations(current, director, [before, current]);
    assertEquals(effective.minimums.codex, 0.08);
    assertEquals(effective.minimums["claude-code"], 0.26);
    assertEquals(effective.counts.codex, 2);
  }));

Deno.test("approval is scoped to the current human message, invocation, run and generation", () =>
  withDirectorFixture(async (fx) => {
    const { director, run, read, prior, challenge, attest, authorize, then } = await setup(fx);
    await assertRejects(challenge);
    await assertRejects(
      () =>
        updateRun(run.runId, (r) => ({ ...r, codexReservationOverride: {} as never }), director),
      Error,
      "Protected",
    );
    await authorize();
    const current = await read(), other = await read(prior.runId);
    await assertRejects(
      () =>
        directorCommand(["attest-codex-override", run.runId], {
          director,
          assessmentInput: { digest: current.codexReservationOverride!.digest, available: true },
        }),
      Error,
      "explicit",
    );
    const approval = await codexOverride(current, director);
    assertEquals(!!approval, true);
    await assertRejects(() => attest("0".repeat(64)), Error, "changed");
    assertEquals(await codexOverride({ ...current, runId: other.runId }, director), undefined);
    assertEquals(
      await codexOverride(
        { ...current, coordinator: { ...current.coordinator, generation: 100 } },
        director,
      ),
      undefined,
    );
    assertEquals(
      await codexOverride(current, { ...director, now: () => new Date(then + 3600000) }),
      undefined,
    );
    await fx.human(SESSION_A, "Cancel the override", new Date(then + 50));
    assertEquals(await codexOverride(current, director), undefined);
    await assertRejects(() => attest(approval!.digest), Error, "changed");
    assertEquals(
      (await launchReservations(current, director, [current, other])).minimums.codex,
      0.44,
    );
  }));

function buildPlan(
  { director, run }: Pick<Awaited<ReturnType<typeof setup>>, "director" | "run">,
  weekly: number,
) {
  const opts = {
    director,
    discover: discoverWithLabels(["Opus"]),
    planSource: {
      nativeWorkers: () => Promise.resolve([]),
      inspect: () => Promise.resolve("clean" as const),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: [weekly] },
          "claude-code": { status: "available" as const, remaining: [0.62, 0.9] },
          "agy-gemini": { status: "unknown" as const, remaining: [] },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
    },
    reviewRanks: () => Promise.resolve({ opus: 5, astra: 6 }),
    toolCapacity: () => Promise.resolve("available" as const),
  };
  return async () => {
    const { digest } = await directorCommand(["challenge-plan", run.runId], opts) as {
      digest: string;
    };
    await directorCommand(["attest-plan", run.runId], {
      ...opts,
      assessmentInput: {
        digest,
        places: 3,
        minimums: director.allowanceMinimums,
        choices: [{
          key: repository.toLowerCase() + "#2355",
          worker: "claude-opus-5-6",
          tool: "claude-code",
          effort: "high",
          reviewer: "Astra",
          minutes: 45,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
    });
    return (await directorCommand(["plan", run.runId], opts) as {
      status: string;
      reason: string;
    }[])[0];
  };
}
Deno.test("planning admits an Opus worker and Astra reviewer at 25% only after consent", () =>
  withDirectorFixture(async (fx) => {
    const { director, run, authorize } = await setup(fx);
    const plan = buildPlan({ director, run }, 0.25);
    assertEquals((await plan()).reason, "Waiting for sufficient codex review capacity");
    await authorize();
    assertEquals((await plan()).status, "candidate");
  }));

Deno.test("missing estimates, stale approvals and later attempts cannot receive the discount", () =>
  withDirectorFixture(async (fx) => {
    const { director, run, prior, read, authorize, then } = await setup(fx);
    await authorize();
    const active = await read(), earlier = await read(prior.runId);
    const handoff = earlier.assignments[0].handoffs[0];
    handoff.intendedAt = new Date(then + 1).toISOString();
    assertEquals((await launchReservations(active, director, [earlier])).minimums.codex, 0.44);
    handoff.intendedAt = new Date(then - 1).toISOString();
    delete handoff.allowanceReservation!.minimums!.codex;
    assertEquals((await launchReservations(active, director, [earlier])).unsized.codex, 1);
    await assertRejects(
      () =>
        directorCommand(["challenge-codex-override", run.runId], {
          director: { ...director, now: () => new Date(then + 300000) },
        }),
      Error,
      "recent direct instruction",
    );
  }));

Deno.test("later attempts on an earlier assignment count in full", () =>
  withDirectorFixture(async (fx) => {
    const { director, prior, read, authorize, then } = await setup(fx);
    await authorize();
    const active = await read(), earlier = await read(prior.runId);
    const assignment = earlier.assignments[0];
    const handoff = assignment.handoffs[0];
    const effective = async () => await launchReservations(active, director, [earlier]);
    // Everything still predates consent, so the earlier reservation is discounted.
    assertEquals((await effective()).minimums.codex, 0);
    // A continuation intended after consent reserves its own, full amount.
    assignment.continuation = {
      id: "continuation-after-consent",
      intendedAt: new Date(then + 1).toISOString(),
      allowanceReservation: {
        allowances: ["codex"],
        minimums: { codex: 0.44 },
        reservedAt: new Date(then + 1).toISOString(),
      },
      priorTurnStatus: "finished",
      priorPrompted: false,
      askObstacle: false,
    };
    assertEquals((await effective()).minimums.codex, 0.44);
    delete assignment.continuation;
    // A reservation refreshed at launch counts in full even though its intent is old.
    handoff.intendedAt = new Date(then - 1).toISOString();
    handoff.allowanceReservation!.reservedAt = new Date(then + 1).toISOString();
    assertEquals((await effective()).minimums.codex, 0.44);
    // Once neither the intent nor the reservation postdates consent, it is discounted.
    handoff.allowanceReservation!.reservedAt = new Date(then - 1).toISOString();
    assertEquals((await effective()).minimums.codex, 0);
  }));

Deno.test("an instruction older than the invocation grants nothing and unsized work keeps the total", () =>
  withDirectorFixture(async (fx) => {
    const { director, run, prior, read, authorize, challenge, then } = await setup(fx);
    const invokedAt = Date.parse((await read()).coordinator.invocation!.timestamp);
    await fx.human(
      SESSION_A,
      "Ignore existing Codex reservations for this run.",
      new Date(invokedAt - 1),
    );
    await assertRejects(challenge, Error, "recent direct instruction");
    await assertRejects(
      () =>
        directorCommand(["attest-codex-override", run.runId], {
          director,
          assessmentInput: { digest: "0".repeat(64), acceptExistingCodexReservations: true },
        }),
      Error,
    );
    await authorize();
    const active = await read(), earlier = await read(prior.runId);
    const unsized = structuredClone(earlier);
    delete unsized.assignments[0].handoffs[0].allowanceReservation!.minimums!.codex;
    const total = await launchReservations(active, director, [earlier, unsized]);
    assertEquals(total.unsized.codex, 1);
    assertEquals(total.minimums.codex, 0.44);
    assertEquals(then > invokedAt, true);
  }));

for (const tool of ["codex", "claude"] as const) {
  for (const kind of ["control", "verified", "clipped"] as const) {
    Deno.test(
      tool + " " + kind + " check-in preserves one approval and one issue claim",
      () =>
        withDirectorFixture(async (fx) => {
          const f = await replay(fx, tool);
          const saved = await f.authorize();
          assertEquals(saved.observedAt, iso(approval));
          assertEquals(saved.expiresAt, iso(approval + 3600000));
          if (kind !== "control") {
            const first = await f.deliver(checkIn, kind === "clipped" ? checkIn : undefined);
            Deno.writeTextFileSync(f.history, json(first), { append: true });
            await f.deliver(checkIn);
            await f.deliver("1");
          }
          const plan = buildPlan(f, 0.37);
          assertEquals((await plan()).status, "candidate");
          await f.deliver(checkIn);
          let starts = 0;
          const launch = async () => {
            await claimAssignment(f.run.runId, issue(2355), f.director);
            starts++;
          };
          await Promise.allSettled([launch(), launch()]);
          await assertRejects(launch);
          await assertRejects(launch);
          assertEquals(starts, 1);
          const active = await f.read();
          assertEquals(active.codexReservationOverride, saved);
          assertEquals(active.assignments.length, 1);
          assertEquals(await f.read(f.priorRecord.runId), f.priorRecord);
          const runs = [f.priorRecord, active];
          assertEquals(activeAllowanceReservations(runs).minimums.codex, 0.64);
          for (const offset of [-1000, 0, 1000]) {
            f.at(approval + 3600000 + offset);
            assertEquals(
              (await launchReservations(active, f.director, runs)).minimums.codex,
              offset < 0 ? 0.1 : 0.64,
            );
          }
        }),
    );
  }

  Deno.test(
    tool + " changed attribution before planning refuses even when the balance fits",
    () =>
      withDirectorFixture(async (fx) => {
        const f = await replay(fx, tool);
        const saved = await f.authorize();
        await f.deliver("1", "1");
        await assertRejects(buildPlan(f, 0.90), Error, "Cannot tell who sent");
        const active = await f.read();
        assertEquals(active.codexReservationOverride, saved);
        assertEquals(active.assignments, []);
      }),
  );
  Deno.test(
    tool + " a changed delivery record for the very same reply invalidates outstanding proof",
    () =>
      withDirectorFixture(async (fx) => {
        const f = await replay(fx, tool);
        await f.say("1", approval);
        const proof = await f.challenge();
        const sent = linkDelivery(tool, SESSION_A, f.path, "1");
        Deno.writeTextFileSync(f.history, json(sent), { append: true });
        await assertRejects(() => f.attest(proof.digest), Error, "Cannot tell who sent");
        const current = await f.read();
        assertEquals(current.codexReservationOverride, undefined);
        assertEquals(current.assignments, []);
      }),
  );
  Deno.test(
    tool + " peer choice neither grants permission nor survives a change before saving",
    () =>
      withDirectorFixture(async (fx) => {
        const f = await replay(fx, tool);
        await f.deliver("1", undefined, approval);
        await assertRejects(f.challenge, Error, "recent direct instruction");
        await f.say("1", offer);
        const proof = await f.challenge();
        await f.deliver("1", "1");
        await assertRejects(() => f.attest(proof.digest), Error, "Cannot tell who sent");
        assertEquals((await f.read()).codexReservationOverride, undefined);
        assertEquals((await f.read()).assignments, []);
      }),
  );

  Deno.test(
    tool + " uncertain choice under lock holds even at 90% and for missing or unknown estimates",
    () =>
      withDirectorFixture(async (fx) => {
        const f = await replay(fx, tool);
        const saved = await f.authorize();
        await assertRejects(
          () =>
            claimAssignment(f.run.runId, issue(2355), {
              ...f.director,
              readAllowanceBalances: async () => {
                await f.deliver("1", "1");
                return { ...await f.director.readAllowanceBalances(), codex: [0.9] };
              },
            }),
          Error,
          "Cannot tell who sent",
        );
        const active = await f.read();
        const unknown = structuredClone(f.priorRecord);
        delete unknown.assignments[0].handoffs[0].allowanceReservation!.minimums!.codex;
        for (const when of [offer, offer + 61000, approval + 3600000]) {
          f.at(when);
          for (const runs of [[], [active], [unknown], [f.priorRecord]]) {
            await assertRejects(
              () => launchReservations(active, f.director, runs),
              Error,
              "Cannot tell who sent",
            );
          }
        }
        assertEquals(active.codexReservationOverride, saved);
        assertEquals(active.assignments, []);
        Deno.removeSync(f.history);
        await assertRejects(() => codexOverride(active, f.director), Error, f.history);
      }),
  );

  for (
    const next of [
      "What is running?",
      "Cancel the override",
      "Do not start this worker",
      "1",
      "resume",
    ]
  ) {
    Deno.test(
      tool + " rechecks the original exception after " + next,
      () =>
        withDirectorFixture(async (fx) => {
          const f = await replay(fx, tool);
          const saved = await f.authorize();
          if (["1", "Do not start this worker", "resume"].includes(next)) await f.deliver("1", "1");
          f.at(offer + 61000);
          if (next === "resume") await f.invoke(next, offer + 61000);
          else await f.say(next, offer + 61000);
          const active = await f.read();
          assertEquals(await codexOverride(active, f.director), undefined);
          assertEquals(active.codexReservationOverride, saved);
          if (next === "1") {
            await f.attest((await f.challenge()).digest);
            const fresh = (await f.read()).codexReservationOverride!;
            assertEquals(fresh.observedAt, iso(offer + 61000));
            assertEquals(fresh.expiresAt, iso(offer + 61000 + 3600000));
          } else {
            await assertRejects(() => claimAssignment(f.run.runId, issue(2355), f.director));
            assertEquals((await f.read()).assignments, []);
          }
        }),
    );
  }
}
