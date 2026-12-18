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
