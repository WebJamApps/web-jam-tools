import { assertEquals } from "@std/assert";
import {
  runAgyContinuation,
  runAgyPrAction,
  runAgyTransfer,
  runAgyTurn,
  verifyAgySession,
} from "../src/director/agy.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

const model = "gemini-4-neon-high";
const init = JSON.stringify({
  event: "init",
  conversation_id: "saved-session",
  init: { cwd: "/tmp/example-checkout", model, permission_mode: "request-review" },
});
const result = JSON.stringify({
  event: "result",
  result: { conversation_id: "saved-session", status: "SUCCESS" },
});

async function wrapper(root: string, program: string) {
  const dir = `${root}/WebJamApps/web-jam-tools/scripts`;
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(`${dir}/handle-agy-tasks.sh`, program);
}

Deno.test("agy adapter forwards each reserved action and collects a verified turn", () =>
  withDirectorFixture(async ({ root }) => {
    const capture = `${root}/arguments`;
    await wrapper(
      root,
      `printf '%s\\n' "$@" > '${capture}'\nprintf '%s\\n' '${init}' '${result}'\n`,
    );
    const base = { home: root, runId: "run", key: "repo#7", model, cwd: root, prompt: "work" };
    const turn = await runAgyTurn("owner/repo", 7, model, root);
    assertEquals(turn.turn, "finished");
    assertEquals(turn.evidence.reportedModel, model);
    assertEquals((await Deno.readTextFile(capture)).trim().split("\n"), [
      "--director-turn",
      "--no-land",
      "owner/repo#7",
    ]);
    const started: unknown[] = [];
    const pr = await runAgyPrAction({
      ...base,
      handoffId: "handoff",
      onStart: (event) => {
        started.push(event);
        return Promise.resolve();
      },
    });
    assertEquals(pr.turn, "finished");
    assertEquals(started, [{ sessionRef: "saved-session", model, cwd: "/tmp/example-checkout" }]);
    assertEquals((await Deno.readTextFile(capture)).trim().split("\n"), [
      "--director-pr-action",
      "run",
      "repo#7",
      "handoff",
      model,
      "work",
    ]);
    assertEquals(
      (await runAgyContinuation({
        ...base,
        continuationId: "continuation",
        session: "saved-session",
      })).turn,
      "finished",
    );
    assertEquals((await Deno.readTextFile(capture)).trim().split("\n"), [
      "--director-resume",
      "run",
      "repo#7",
      "continuation",
      "saved-session",
      model,
      "work",
    ]);
    assertEquals(
      (await runAgyContinuation({
        ...base,
        continuationId: "continuation",
        session: "different-session",
      })).turn,
      "unknown",
    );
    assertEquals(
      (await runAgyTransfer({ ...base, transferId: "transfer", launchId: "launch" })).turn,
      "finished",
    );
    assertEquals((await Deno.readTextFile(capture)).trim().split("\n"), [
      "--director-transfer",
      "run",
      "repo#7",
      "transfer",
      "launch",
      model,
      "work",
    ]);
  }));

Deno.test("agy adapter holds denied, malformed and unrecordable progress", () =>
  withDirectorFixture(async ({ root }) => {
    const base = { home: root, runId: "run", key: "repo#7", model, cwd: root, prompt: "work" };
    await wrapper(root, `printf '%s\\n' '${init}' '${result}'\nprintf 'permission denied' >&2\n`);
    assertEquals((await runAgyTurn("owner/repo", 7, model, root)).turn, "blocked");
    await wrapper(root, `printf '%s\\n' '${init}' 'not-json' '${result}'\n`);
    assertEquals((await runAgyTurn("owner/repo", 7, model, root)).turn, "unknown");
    await wrapper(root, `printf '%s\\n' '${init}' '${result}'\n`);
    const outcome = await runAgyPrAction({
      ...base,
      handoffId: "handoff",
      onStart: () => Promise.reject(new Error("cannot save progress")),
    });
    assertEquals(outcome.turn, "unknown");
    assertEquals(outcome.evidence.sessionRef, "saved-session");
    assertEquals(
      await runAgyTransfer({ ...base, cwd: `${root}/missing`, transferId: "x", launchId: "y" }),
      {
        evidence: { notStarted: true },
        turn: "failed",
      },
    );
  }));

Deno.test("held agy identities remain verifiable but cannot start or resume a provider", () =>
  withDirectorFixture(async ({ root }) => {
    const capture = `${root}/starts`, transcript = `${root}/transcript`, record = `${root}/record`;
    await wrapper(root, `echo started >> '${capture}'`);
    const model = "claude-opus-5-5-high";
    await Deno.writeTextFile(transcript, "fixture");
    await Deno.writeTextFile(
      record,
      JSON.stringify({
        conversationId: "session",
        modelName: model,
        transcriptPath: transcript,
      }),
    );
    assertEquals(await verifyAgySession("session", model, record), true);
    const input = { home: root, runId: "run", key: "repo#7", model, cwd: root, prompt: "work" };
    for (
      const result of [
        await runAgyTurn("owner/repo", 7, model, root),
        await runAgyContinuation({ ...input, continuationId: "id", session: "session" }),
        await runAgyPrAction({ ...input, handoffId: "id" }),
        await runAgyTransfer({ ...input, transferId: "id", launchId: "y" }),
      ]
    ) assertEquals(result.evidence, { notStarted: true });
    assertEquals(
      await Deno.stat(capture).then(() => true, (e) => {
        if (e instanceof Deno.errors.NotFound) return false;
        throw e;
      }),
      false,
    );
  }));

Deno.test("agy session verification requires one transcript and the matching allowed model", () =>
  withDirectorFixture(async ({ root }) => {
    const transcript = `${root}/transcript`, record = `${root}/record`;
    await Deno.writeTextFile(transcript, "fixture");
    const entry = { conversationId: "saved-session", modelName: model, transcriptPath: transcript };
    await Deno.writeTextFile(record, JSON.stringify(entry) + "\n");
    assertEquals(await verifyAgySession("saved-session", model, record), true);
    assertEquals(await verifyAgySession("other", model, record), false);
    assertEquals(await verifyAgySession("saved-session", "claude-opus-5-5-high", record), false);
    await Deno.writeTextFile(record, JSON.stringify({ ...entry, modelName: "other" }) + "\n");
    assertEquals(await verifyAgySession("saved-session", model, record), false);
    await Deno.writeTextFile(
      record,
      [entry, { ...entry, transcriptPath: `${root}/other` }]
        .map((item) => JSON.stringify(item)).join("\n"),
    );
    assertEquals(await verifyAgySession("saved-session", model, record), false);
  }));

Deno.test("runAgyPrAction spawns /bin/bash instead of a bash earlier on PATH", () =>
  withDirectorFixture(async ({ root }) => {
    const bin = `${root}/bin`, decoy = `${root}/decoy-hit`, capture = `${root}/arguments`;
    await Deno.mkdir(bin, { recursive: true });
    await Deno.writeTextFile(
      `${bin}/bash`,
      `#!/bin/sh\necho hit > '${decoy}'\nexit 99\n`,
      { mode: 0o755 },
    );
    await wrapper(
      root,
      `printf '%s\\n' "$@" > '${capture}'\nprintf '%s\\n' '${init}' '${result}'\n`,
    );
    const previousPath = Deno.env.get("PATH");
    Deno.env.set("PATH", previousPath ? `${bin}:${previousPath}` : bin);
    try {
      const outcome = await runAgyPrAction({
        home: root,
        runId: "run",
        key: "repo#7",
        handoffId: "handoff",
        model,
        cwd: root,
        prompt: "work",
      });
      assertEquals(outcome.turn, "finished");
      assertEquals(
        await Deno.stat(decoy).then(() => true, (e) => {
          if (e instanceof Deno.errors.NotFound) return false;
          throw e;
        }),
        false,
      );
    } finally {
      if (previousPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", previousPath);
    }
  }));
