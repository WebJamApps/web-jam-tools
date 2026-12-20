import { assertEquals, assertRejects } from "@std/assert";
import { verifiedWorkerAuthor } from "../src/director/repair_worker.ts";
const id = "a1a1a1a1-1111-4111-8111-111111111111";
Deno.test("worker evidence resolves each surface and rejects a different model", async () => {
  const root = await Deno.makeTempDir();
  try {
    const codex = `${root}/codex`,
      sessions = `${codex}/sessions/2026`,
      home = `${root}/home`,
      project = `${home}/.claude/projects/project`;
    await Deno.mkdir(sessions, { recursive: true });
    await Deno.mkdir(project, { recursive: true });
    const cp = `${sessions}/rollout-${id}.jsonl`;
    await Deno.writeTextFile(
      cp,
      [
        JSON.stringify({ type: "session_meta", payload: { id, source: "exec" } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.1-terra" } }),
      ].join("\n") + "\n",
    );
    const claude = `${project}/${id}.jsonl`;
    await Deno.writeTextFile(
      claude,
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", model: "claude-opus-5-5" },
      }) + "\n",
    );
    const agy = `${root}/agy.jsonl`;
    await Deno.writeTextFile(
      agy,
      JSON.stringify({
        conversationId: id,
        modelName: "gemini-4-hydrogen-high",
        transcriptPath: `${root}/transcript`,
      }) + "\n",
    );
    const vars: Record<string, string> = {
      HOME: home,
      CODEX_HOME: codex,
      AGY_HOOK_RECORD_PATH: agy,
    };
    const opts = {
      env: (name: string) => vars[name],
      readRoster: () => Promise.resolve(["GPT-6.1 Terra", "Claude Opus", "Gemini Hydrogen"]),
    };
    const samples = [{ tool: "codex" as const, model: "gpt-6.1-terra", sessionRef: id }, {
      tool: "claude-code" as const,
      model: "claude-opus-5-5",
      sessionRef: id,
    }, { tool: "agy" as const, model: "gemini-4-hydrogen-high", sessionRef: id }];
    for (const worker of samples) {
      const author = await verifiedWorkerAuthor(worker, opts);
      if (!author.includes(" — ")) throw new Error("No author");
      try {
        await verifiedWorkerAuthor({ ...worker, model: "wrong" }, opts);
        throw new Error("Unexpected acceptance");
      } catch (e) {
        if ((e as Error).message === "Unexpected acceptance") throw e;
      }
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("worker evidence verifies effort, display-name agy records and fails closed on unreadable or mixed records", async () => {
  const root = await Deno.makeTempDir();
  try {
    const codex = `${root}/codex`,
      sessions = `${codex}/sessions/2026`,
      home = `${root}/home`,
      project = `${home}/.claude/projects/project`;
    await Deno.mkdir(sessions, { recursive: true });
    await Deno.mkdir(project, { recursive: true });
    const cp = `${sessions}/rollout-${id}.jsonl`;
    await Deno.writeTextFile(
      cp,
      [
        JSON.stringify({ type: "session_meta", payload: { id, source: "exec" } }),
        JSON.stringify({
          type: "turn_context",
          payload: { model: "gpt-6.1-terra", effort: "high" },
        }),
      ].join("\n") + "\n",
    );
    const claude = `${project}/${id}.jsonl`;
    await Deno.writeTextFile(
      claude,
      [
        JSON.stringify({
          type: "user",
          sessionId: id,
          message: { role: "user", content: "/fix-pr" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: id,
          effort: "high",
          perTurnEffort: "high",
          message: { role: "assistant", model: "claude-opus-5-5" },
        }),
        // Sidechain entry with another model must not override the main session.
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          sessionId: id,
          message: { role: "assistant", model: "claude-haiku-5-5" },
        }),
      ].join("\n") + "\n",
    );
    const agy = `${root}/agy.jsonl`;
    await Deno.writeTextFile(
      agy,
      JSON.stringify({
        conversationId: id,
        modelName: "Gemini 4 Hydrogen (High)",
        transcriptPath: `${root}/transcript`,
      }) + "\n",
    );
    const vars: Record<string, string> = {
      HOME: home,
      CODEX_HOME: codex,
      AGY_HOOK_RECORD_PATH: agy,
    };
    const opts = {
      env: (name: string) => vars[name],
      readRoster: () => Promise.resolve(["GPT-6.1 Terra", "Claude Opus", "Gemini Hydrogen"]),
    };

    // Permitted on all three surfaces with verified effort and agy display name.
    assertEquals(
      await verifiedWorkerAuthor(
        { tool: "codex", model: "gpt-6.1-terra", effort: "high", sessionRef: id },
        opts,
      ),
      "Codex — GPT-6.1 Terra",
    );
    assertEquals(
      await verifiedWorkerAuthor(
        {
          tool: "claude-code",
          model: "claude-opus-5-5",
          effort: "high",
          ultracode: false,
          sessionRef: id,
        },
        opts,
      ),
      "Claude Code — Claude Opus",
    );
    assertEquals(
      await verifiedWorkerAuthor(
        { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high", sessionRef: id },
        opts,
      ),
      "agy — Gemini Hydrogen",
    );

    // Denied: mismatched effort on Codex, Claude Code, and agy.
    await assertRejects(() =>
      verifiedWorkerAuthor(
        { tool: "codex", model: "gpt-6.1-terra", effort: "xhigh", sessionRef: id },
        opts,
      )
    );
    await assertRejects(() =>
      verifiedWorkerAuthor(
        {
          tool: "claude-code",
          model: "claude-opus-5-5",
          effort: "xhigh",
          ultracode: false,
          sessionRef: id,
        },
        opts,
      )
    );
    await assertRejects(() =>
      verifiedWorkerAuthor(
        { tool: "agy", model: "gemini-4-hydrogen-high", effort: "xhigh", sessionRef: id },
        opts,
      )
    );

    // Indeterminate / conflicting: mixed models in agy conversation fail closed.
    await Deno.writeTextFile(
      agy,
      [
        JSON.stringify({
          conversationId: id,
          modelName: "Gemini 4 Hydrogen (High)",
          transcriptPath: `${root}/transcript`,
        }),
        JSON.stringify({
          conversationId: id,
          modelName: "Gemini 4 Neon (High)",
          transcriptPath: `${root}/transcript`,
        }),
      ].join("\n") + "\n",
    );
    await assertRejects(() =>
      verifiedWorkerAuthor(
        { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high", sessionRef: id },
        opts,
      )
    );

    // Indeterminate: AGY_HOOK_RECORD_PATH=off fails closed.
    await assertRejects(() =>
      verifiedWorkerAuthor(
        { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high", sessionRef: id },
        { ...opts, env: (name) => name === "AGY_HOOK_RECORD_PATH" ? "off" : vars[name] },
      )
    );

    // Indeterminate: malformed JSONL in Claude transcript fails closed.
    await Deno.writeTextFile(claude, "{not-valid-json\n", { append: true });
    await assertRejects(() =>
      verifiedWorkerAuthor(
        {
          tool: "claude-code",
          model: "claude-opus-5-5",
          effort: "high",
          ultracode: false,
          sessionRef: id,
        },
        opts,
      )
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
