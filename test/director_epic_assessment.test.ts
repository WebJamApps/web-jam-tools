import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { attestEpic, challengeEpic, epicAgrees } from "../src/director/epic_assessment.ts";
import { resumeRun, startRun } from "../src/director/run.ts";
import { directorCommand } from "../scripts/director.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

Deno.test("Epic assessment is tied to the live issue, design and coordinator", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    const dir = join(fx.env(SESSION_A).HOME, "Dropbox", "web-jam-llms");
    await Deno.mkdir(dir, { recursive: true });
    const design = join(dir, "director-design.md");
    await Deno.writeTextFile(design, "First revision");
    const issue = {
      ref: { repo: EPIC_SCOPE.repository, number: EPIC_SCOPE.epic },
      title: "Director",
      body: `Design: ${design}`,
      state: "open" as const,
      epic: true,
      priority: null,
      labels: [],
    };
    const read = () => Promise.resolve(issue);
    const source = {
      issue: read,
      children: () => Promise.resolve([]),
      blockers: () => Promise.resolve([]),
      openIssues: () => Promise.resolve([]),
      openEpics: () => Promise.resolve([]),
    };
    const args = [run.runId, issue.ref.repo, String(issue.ref.number), design];
    const challenge = await directorCommand(["challenge-epic", ...args], {
      director: options,
      discoverySource: source,
    }) as Awaited<ReturnType<typeof challengeEpic>>;
    await assertRejects(() =>
      directorCommand(["attest-epic", ...args], {
        director: options,
        discoverySource: source,
        assessmentInput: { digest: challenge.digest, agrees: true, extra: true },
      })
    );
    await assertRejects(() =>
      attestEpic(run.runId, issue.ref, design, challenge.digest, false, options, read)
    );
    await directorCommand(["attest-epic", ...args], {
      director: options,
      discoverySource: source,
      assessmentInput: { digest: challenge.digest, agrees: true },
    });
    assertEquals(await epicAgrees(run.runId, issue, options), true);
    const snapshot = await directorCommand(["discover", run.runId], {
      director: options,
      discoverySource: source,
    }) as { selected: typeof issue[] };
    assertEquals(snapshot.selected.map((item) => item.ref), [issue.ref]);
    assertEquals(
      await epicAgrees(run.runId, { ...issue, body: issue.body + " changed" }, options),
      false,
    );
    await Deno.writeTextFile(design, "Second revision");
    assertEquals(await epicAgrees(run.runId, issue, options), false);
    await assertRejects(() =>
      attestEpic(run.runId, issue.ref, design, challenge.digest, true, options, read)
    );
    await Deno.writeTextFile(design, "First revision");
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`);
    const next = fx.options(SESSION_B);
    await resumeRun(run.runId, next);
    assertEquals(await epicAgrees(run.runId, issue, next), true);
    await fx.invocation(SESSION_A, "resume a different run");
    await assertRejects(() => challengeEpic(run.runId, issue.ref, design, options, read));
  }));
