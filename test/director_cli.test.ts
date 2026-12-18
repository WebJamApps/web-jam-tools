import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { readRun } from "../src/director/store.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("CLI starts a run and performs a simulated Claude handoff", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const readiness = {
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Opus"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    };
    const run = await directorCommand([
      "start-epic",
      "WebJamApps/web-jam-tools",
      "2352",
      "Director",
    ], { director }) as { runId: string };
    const args = [
      "dispatch-claude",
      run.runId,
      "WebJamApps/web-jam-tools",
      "2355",
      fx.root,
      "claude-opus-5-5",
      "xhigh",
      "Respect guards.",
    ];
    let calls = 0;
    const options = {
      director,
      readiness,
      discover: discoverFixture,
      launch: (input: { effort: string; ultracode: boolean }) => {
        calls++;
        assertEquals(input.effort, "xhigh");
        assertEquals(input.ultracode, false);
        return Promise.resolve({
          evidence: {
            reportedModel: "claude-opus-5-5",
            sessionRef: "worker",
            observedEffort: "xhigh",
            observedUltracode: "unknown" as const,
          },
          turn: "finished" as const,
        });
      },
    };
    await assertRejects(() => directorCommand(args.with(2, "Other/web-jam-tools"), options));
    assertEquals(calls, 0);
    await directorCommand(args, options);
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.assignments[0].worker.sessionRef, "worker");
    assertEquals(calls, 1);
  }));
