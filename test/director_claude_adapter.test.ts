import { assertEquals } from "@std/assert";
import { runClaudeTurn } from "../src/director/claude.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("Claude adapter corroborates a simulated turn against the worker transcript", () =>
  withDirectorFixture(async ({ root }) => {
    const bin = `${root}/bin`, projects = `${root}/.claude/projects/work`;
    await Deno.mkdir(bin, { recursive: true });
    await Deno.mkdir(projects, { recursive: true });
    const session = "fixture-session", model = "claude-sonnet-5-6";
    const stream = [
      { type: "system", subtype: "init", session_id: session, model },
      { type: "assistant", session_id: session, message: { model } },
      { type: "result", subtype: "success", is_error: false, session_id: session },
    ];
    await Deno.writeTextFile(
      `${root}/stream`,
      stream.map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    await Deno.writeTextFile(`${bin}/claude`, `#!/bin/sh\ncat '${root}/stream'\n`);
    await Deno.chmod(`${bin}/claude`, 0o700);
    const transcript = [
      { type: "user", sessionId: session, message: { role: "user", content: "work" } },
      {
        type: "assistant",
        sessionId: session,
        effort: "high",
        perTurnEffort: "high",
        message: { role: "assistant", model },
      },
    ];
    const transcriptPath = `${projects}/${session}.jsonl`;
    await Deno.writeTextFile(
      transcriptPath,
      transcript.map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    const oldPath = Deno.env.get("PATH"), oldHome = Deno.env.get("HOME");
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    Deno.env.set("HOME", root);
    try {
      const starts: unknown[] = [];
      const turn = { cwd: root, prompt: "work", model, effort: "high", ultracode: false };
      const result = await runClaudeTurn({
        ...turn,
        onStart: (event) => {
          starts.push(event);
          return Promise.resolve();
        },
      });
      assertEquals(result.turn, "finished");
      assertEquals(result.evidence.observedEffort, "high");
      assertEquals(starts, [{ sessionRef: session, model }]);
      assertEquals((await runClaudeTurn({ ...turn, effort: "xhigh" })).turn, "unknown");
      assertEquals((await runClaudeTurn({ ...turn, sessionRef: "other" })).turn, "unknown");
      await Deno.writeTextFile(transcriptPath, "malformed\n");
      const missing = await runClaudeTurn(turn);
      assertEquals(missing.turn, "unknown");
      assertEquals(missing.evidence.reportedModel, undefined);
      assertEquals((await runClaudeTurn({ ...turn, cwd: `${root}/missing` })).evidence, {
        notStarted: true,
      });
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
      if (oldHome === undefined) Deno.env.delete("HOME");
      else Deno.env.set("HOME", oldHome);
    }
  }));

Deno.test("Claude 5.6 subprocess receives the exact model and effort", () =>
  withDirectorFixture(async ({ root }) => {
    const bin = `${root}/bin`;
    await Deno.mkdir(bin, { recursive: true });
    await Deno.writeTextFile(`${bin}/claude`, `#!/bin/sh\nprintf '%s\\n' "$@" > '${root}/args'\n`);
    await Deno.chmod(`${bin}/claude`, 0o700);
    const oldPath = Deno.env.get("PATH");
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    try {
      for (
        const model of [
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "claude-fable-5-2",
          "claude-opus-5-6-extra",
        ]
      ) {
        const result = await runClaudeTurn({
          cwd: root,
          prompt: "fixture",
          model,
          effort: "high",
          ultracode: false,
        });
        assertEquals(result.evidence, { notStarted: true });
      }
      for (const model of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]) {
        await runClaudeTurn({
          cwd: root,
          prompt: "fixture",
          model,
          effort: "high",
          ultracode: false,
        });
        const args = (await Deno.readTextFile(`${root}/args`)).trimEnd().split("\n");
        assertEquals(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), [
          "--model",
          model,
        ]);
        assertEquals(args.slice(args.indexOf("--effort"), args.indexOf("--effort") + 2), [
          "--effort",
          "high",
        ]);
      }
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));
