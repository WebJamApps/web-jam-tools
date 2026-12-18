import { authorizesForcePush, latestForceImperative } from "../src/director/repair_imperative.ts";
const t = {
  repository: "WebJamApps/tools",
  number: 123,
  branch: "fix/branch",
  uniquePrNumber: true,
  uniqueShortRepository: true,
  uniqueBranch: true,
};
function eq(a: unknown, b: unknown) {
  if (a !== b) throw new Error("Unexpected result");
}
function line(role: string, text: string, id = "msg-1") {
  return JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-18T00:00:00Z",
    payload: {
      type: "message",
      role,
      id,
      internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
      content: [{ type: "input_text", text }],
    },
  });
}
Deno.test("recognizes direct imperative naming one PR or branch", () => {
  for (
    const text of [
      "force push PR 123",
      "please force-push #123",
      "could you please force push the branch fix/branch?",
      "Yes, force push WebJamApps/tools#123",
      "force push https://github.com/WebJamApps/tools/pull/123",
    ]
  ) eq(authorizesForcePush(text, t), true);
  for (
    const text of [
      "do not force push PR 123",
      "the worker said force push PR 123",
      "force push PR 124",
      "force push PR 123 or PR 124",
      "force push",
      "force push branch other",
      "force push other/tools#123",
    ]
  ) eq(authorizesForcePush(text, t), false);
  eq(authorizesForcePush("force push PR 123", { ...t, uniquePrNumber: false }), false);
  eq(authorizesForcePush("force push branch fix/branch", { ...t, uniqueBranch: false }), false);
});
Deno.test("only final human user turn can grant authority", () => {
  eq(
    latestForceImperative(
      [line("user", "force push PR 123"), line("assistant", "force push PR 124")].join("\n"),
      "session",
      t,
    ).messageId,
    "msg-1",
  );
  for (
    const body of [
      line("assistant", "force push PR 123"),
      [line("user", "force push PR 123"), line("user", "do not push")].join("\n"),
      "{broken",
    ]
  ) {
    try {
      latestForceImperative(body, "session", t);
      throw new Error("Expected refusal");
    } catch (error) {
      if ((error as Error).message === "Expected refusal") throw error;
    }
  }
});

Deno.test("injected instructions and missing or mixed provenance cannot authorize a push", () => {
  const entry = (kinds: string[] | undefined) =>
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-18T00:00:00Z",
      payload: {
        type: "message",
        role: "user",
        id: "m",
        content: [{ type: "input_text", text: "force push PR 123" }],
        ...(kinds
          ? { internal_chat_message_metadata_passthrough: { content_item_kinds: kinds } }
          : {}),
      },
    });
  for (
    const kinds of [undefined, ["skills.selected_skill_instructions"], [
      "agents_md.instructions",
      "environments.environment_context",
    ], ["user.text", "skills.selected_skill_instructions"]]
  ) {
    try {
      latestForceImperative(entry(kinds), "session", t);
      throw new Error("Expected refusal");
    } catch (error) {
      if ((error as Error).message === "Expected refusal") throw error;
    }
  }
});
Deno.test("a direct human authorization is durable and single use even under concurrency", async () => {
  const { assertForceImperativeUnused, consumeForceImperative } = await import(
    "../src/director/repair_imperative.ts"
  );
  const { newRunRecord } = await import("../src/director/record.ts");
  const { saveRecord, runPaths, withFileLock } = await import("../src/director/store.ts");
  const root = await Deno.makeTempDir();
  try {
    const runId = "20261218T000000Z-12345678";
    const options = { stateDir: root };
    const record = newRunRecord({
      runId,
      scope: { kind: "urgent", repository: "Owner/Repo", goal: "repair" },
      coordinator: { sessionId: "session", author: "Codex — GPT-6.3 Astra" },
      now: "2026-12-18T00:00:00Z",
    });
    await saveRecord(record, options);
    const event = { sessionId: "session", messageId: "message", timestamp: "2026-12-18T00:00:00Z" };
    const attempt = () =>
      withFileLock(
        runPaths(runId, options).lock,
        () => consumeForceImperative(runId, event, "target", options),
        options,
      );
    const outcomes = await Promise.allSettled([
      attempt(),
      attempt(),
    ]);
    eq(outcomes.filter((item) => item.status === "fulfilled").length, 1);
    eq(outcomes.filter((item) => item.status === "rejected").length, 1);
    await assertForceImperativeUnused(runId, { ...event, messageId: "new-message" }, options);
    await Deno.remove(runPaths(runId, options).state);
    try {
      await assertForceImperativeUnused(runId, event, options);
      throw new Error("Expected refusal");
    } catch (error) {
      if ((error as Error).message === "Expected refusal") throw error;
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
