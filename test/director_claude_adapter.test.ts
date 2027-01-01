import { assertEquals } from "@std/assert";
import { fromFileUrl } from "@std/path";
import { runClaudeTurn } from "../src/director/claude.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("fresh and resumed Claude workers run unattended and sign with their own session only", () =>
  withDirectorFixture(async ({ root }) => {
    const bin = `${root}/bin`;
    await Deno.mkdir(bin);
    const repo = fromFileUrl(new URL("../", import.meta.url));
    const author = "Claude Code — Claude Opus";
    await Deno.writeTextFile(
      `${bin}/claude`,
      `#!/bin/sh
set -eu
test -z "\${CLAUDE_CODE_SESSION_ID:-}"
test "$WJT_UNATTENDED" = 1
if [ "$2" = continue ]; then
  case "$*" in *" --resume worker") ;; *) exit 1 ;; esac
fi
export CLAUDE_CODE_SESSION_ID=worker
echo '{"type":"system","subtype":"init","session_id":"worker","model":"claude-opus-5-6","permissionMode":"auto"}'
if [ "$2" = conflict ]; then export CODEX_THREAD_ID=other; fi
exec "${Deno.execPath()}" run --cached-only --no-prompt --allow-env --config "${repo}deno.json" \
  "${repo}scripts/whoami.ts" --signing-author "${author}" > result 2>&1
`,
      { mode: 0o700 },
    );
    const parent = {
      PATH: `${bin}:${Deno.env.get("PATH")}`,
      CODEX_THREAD_ID: "coordinator",
      CLAUDE_CODE_SESSION_ID: "",
      AGY_CONVERSATION_ID: "",
      AGY_MODEL_NAME: "",
      AGY_TRANSCRIPT_PATH: "",
      WJT_SURFACE: "",
      FORCED_PR_AUTHOR: "",
    };
    const previous = [...Object.keys(parent), "WJT_UNATTENDED"].map((key) =>
      [key, Deno.env.get(key)] as const
    );
    const turn = { cwd: root, model: "claude-opus-5-6", effort: "high", ultracode: false };
    const check = async (prompt: string, sessionRef?: string) => {
      await Deno.writeTextFile(`${root}/result`, "");
      await runClaudeTurn({ ...turn, prompt, sessionRef });
      return (await Deno.readTextFile(`${root}/result`)).trim();
    };
    try {
      Deno.env.delete("WJT_UNATTENDED");
      for (const [key, value] of Object.entries(parent)) Deno.env.set(key, value);
      assertEquals(await check("review"), author);
      assertEquals(Deno.env.get("WJT_UNATTENDED"), undefined);
      assertEquals(Deno.env.get("CODEX_THREAD_ID"), "coordinator");
      Deno.env.delete("CODEX_THREAD_ID");
      Deno.env.set("CLAUDE_CODE_SESSION_ID", "parent");
      assertEquals(await check("continue", "worker"), author);
      assertEquals(Deno.env.get("WJT_UNATTENDED"), undefined);
      assertEquals(Deno.env.get("CLAUDE_CODE_SESSION_ID"), "parent");
      assertEquals(await check("conflict"), "Refusing to sign: two tools claim the session");
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) Deno.env.delete(key);
        else Deno.env.set(key, value);
      }
    }
  }));

Deno.test("Claude adapter corroborates a simulated turn against the worker transcript", () =>
  withDirectorFixture(async ({ root }) => {
    const bin = `${root}/bin`, projects = `${root}/.claude/projects/work`;
    await Deno.mkdir(bin, { recursive: true });
    await Deno.mkdir(projects, { recursive: true });
    const session = "fixture-session", model = "claude-sonnet-5-6";
    const stream = [
      { type: "system", subtype: "init", session_id: session, model, permissionMode: "auto" },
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
      assertEquals(result.evidence.observedPermissionMode, "auto");
      assertEquals(starts, [{ sessionRef: session, model }]);
      assertEquals((await runClaudeTurn({ ...turn, effort: "xhigh" })).turn, "unknown");
      assertEquals((await runClaudeTurn({ ...turn, sessionRef: "other" })).turn, "unknown");
      await Deno.writeTextFile(transcriptPath, "malformed\n");
      const missing = await runClaudeTurn(turn);
      assertEquals(missing.turn, "unknown");
      assertEquals(missing.evidence.reportedModel, undefined);
      assertEquals(missing.evidence.observedPermissionMode, "auto");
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
