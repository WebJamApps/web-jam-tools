import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import {
  codexOverride,
  launchReservations,
  readLaunchReservations,
} from "../src/director/codex_reservation_override.ts";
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
import {
  endOriginal,
  heldRun,
  proceed,
  release,
  reservation,
  TERRA,
} from "./support/director_reservation_fixture.ts";

const repository = "WebJamApps/web-jam-tools";
const issue = (number: number) => ({
  repository,
  number,
  skill: "work-issue" as const,
  worker: {
    tool: "claude-code" as const,
    model: "claude-opus-5-6",
    effort: "high",
    ultracode: false,
  },
});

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
    await assertRejects(() => claim(2355), Error, "Remaining codex");
    const before = await read(prior.runId);
    await authorize();
    await assertRejects(() => claim(2353), Error, "owned");
    await assertRejects(() => claim(2355, []), Error, "Cannot size");
    await assertRejects(() => claim(2355, [0]), Error, "unavailable");
    await assertRejects(() => claim(2355, [0.9, 0.04]), Error, "Remaining codex");
    await assertRejects(() => claim(2355, [0.25], [0.2, 0.9]), Error, "Remaining claude-code");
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

Deno.test("planning admits an Opus worker and Astra reviewer at 25% only after consent", () =>
  withDirectorFixture(async (fx) => {
    const { director, run, authorize } = await setup(fx);
    const opts = {
      director,
      discover: discoverWithLabels(["Opus"]),
      planSource: {
        nativeWorkers: () => Promise.resolve([]),
        inspect: () => Promise.resolve("clean" as const),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.25] },
            "claude-code": { status: "available" as const, remaining: [0.62, 0.9] },
            "agy-gemini": { status: "unknown" as const, remaining: [] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
      reviewRanks: () => Promise.resolve({ opus: 5, astra: 6 }),
      toolCapacity: () => Promise.resolve("available" as const),
    };
    const plan = async () => {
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

Deno.test("consent covers an earlier worker seen running until a later attempt joins it", () =>
  withDirectorFixture(async (fx) => {
    const { director, read, authorize, then } = await setup(fx);
    const released = endOriginal(
      release(heldRun(reservation({ codex: 0.15 }), TERRA), ["codex"]),
    );
    const codex = async (earlier: typeof released, live: boolean) => {
      const reserved = await readLaunchReservations(await read(), director, {
        coordinatorSessionId: SESSION_A,
        runs: [earlier],
        nativeListing: {},
        externalJobs: live ? [{ id: "pid:9999", tool: "codex", handoffId: "handoff-1" }] : [],
      });
      return [reserved.counts.codex, Number(reserved.minimums.codex.toFixed(6))];
    };
    assertEquals(await codex(released, false), [0, 0]);
    assertEquals(await codex(released, true), [1, 0.15]);
    await authorize();
    // The commitment stays visible; only the amount compared with the windows is discounted.
    assertEquals(await codex(released, true), [1, 0]);
    const at = new Date(then + 1).toISOString();
    const later = proceed(
      released,
      "continuation-1",
      { ...reservation({ codex: 0.1 }), reservedAt: at },
      at,
    );
    assertEquals(await codex(later, false), [1, 0.1]);
    assertEquals(await codex(later, true), [2, 0.25]);
  }));
