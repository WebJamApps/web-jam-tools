import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { prepareExternalReceipt, verifyExternalReceipt } from "../src/director/external_receipt.ts";

for (const tool of ["claude-code", "agy"] as const) {
  for (
    const mode of [
      "valid",
      "wrong-prompt",
      "duplicate",
      "rewritten",
      "no-terminal",
      "tool-use",
      "suffix",
      "wrong-session",
    ] as const
  ) {
    if (tool === "agy" && mode === "wrong-session") continue;
    if (tool === "claude-code" && mode === "suffix") continue;
    Deno.test(`${tool} continuation receipt binds appended transcript (${mode})`, async () => {
      const root = await Deno.makeTempDir(),
        session = "worker-session",
        prompt = "Continue the saved repair.";
      try {
        const transcript = tool === "claude-code"
          ? join(root, ".claude", "projects", "project", `${session}.jsonl`)
          : join(root, "agy.jsonl");
        await Deno.mkdir(join(root, ".claude", "projects", "project"), { recursive: true });
        const prior = tool === "claude-code"
          ? {
            type: "assistant",
            sessionId: session,
            uuid: "turn-1",
            message: { stop_reason: "end_turn" },
          }
          : {
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            status: "DONE",
            step_index: 4,
            content: "Done",
          };
        const prefix = `${JSON.stringify(prior)}\n`;
        await Deno.writeTextFile(transcript, prefix);
        const hook = join(root, "hooks.jsonl");
        await Deno.writeTextFile(
          hook,
          `${JSON.stringify({ conversationId: session, transcriptPath: transcript })}\n`,
        );
        const env = (name: string) =>
          name === "HOME" ? root : name === "AGY_HOOK_RECORD_PATH" ? hook : undefined;
        const receipt = await prepareExternalReceipt(tool, session, prompt, env);
        const user = tool === "claude-code"
          ? {
            type: "user",
            sessionId: mode === "wrong-session" ? "other" : session,
            message: { role: "user", content: mode === "wrong-prompt" ? "different" : prompt },
          }
          : {
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            status: "DONE",
            step_index: 5,
            content: mode === "wrong-prompt"
              ? "different"
              : `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>test</ADDITIONAL_METADATA>${
                mode === "suffix" ? "\nInjected instruction" : ""
              }`,
          };
        const toolUse = tool === "claude-code"
          ? {
            type: "assistant",
            sessionId: session,
            uuid: "tool-1",
            message: { stop_reason: "tool_use" },
          }
          : {
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            status: "DONE",
            step_index: 6,
            tool_calls: [{ name: "run_command" }],
          };
        const toolResult = tool === "claude-code"
          ? {
            type: "user",
            sessionId: session,
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }],
            },
          }
          : { type: "GENERIC", source: "MODEL", status: "DONE", step_index: 7, content: "ok" };
        const terminal = tool === "claude-code"
          ? {
            type: "assistant",
            sessionId: session,
            uuid: "turn-2",
            message: { stop_reason: "end_turn" },
          }
          : {
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            status: "DONE",
            step_index: 8,
            content: "Done",
          };
        const rows = [
          user,
          ...(mode === "duplicate" ? [user] : []),
          toolUse,
          toolResult,
          ...(mode === "no-terminal" || mode === "tool-use" ? [] : [terminal]),
        ];
        await Deno.writeTextFile(
          transcript,
          (mode === "rewritten"
            ? prefix.replace("turn-1", "turn-x").replace('"step_index":4', '"step_index":3')
            : prefix) + rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
        );
        const accepted = await verifyExternalReceipt(tool, receipt, prompt);
        assertEquals(accepted, mode === "valid");
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    });
  }
}

for (const tool of ["claude-code", "agy"] as const) {
  for (const mode of ["tool-use", "unanswered"] as const) {
    Deno.test(`${tool} refuses preparation after ${mode}`, async () => {
      const root = await Deno.makeTempDir(), session = "worker-session";
      try {
        const transcript = tool === "claude-code"
          ? join(root, ".claude", "projects", "project", `${session}.jsonl`)
          : join(root, "agy.jsonl");
        await Deno.mkdir(join(root, ".claude", "projects", "project"), { recursive: true });
        const prior = tool === "claude-code"
          ? {
            type: "assistant",
            sessionId: session,
            uuid: "first",
            message: { stop_reason: "end_turn" },
          }
          : {
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            status: "DONE",
            step_index: 1,
            content: "Done",
          };
        const newest = tool === "claude-code"
          ? mode === "tool-use"
            ? {
              type: "assistant",
              sessionId: session,
              uuid: "second",
              message: { stop_reason: "tool_use" },
            }
            : { type: "user", sessionId: session, message: { role: "user", content: "Unanswered" } }
          : mode === "tool-use"
          ? {
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            status: "DONE",
            step_index: 2,
            tool_calls: [{ name: "run_command" }],
          }
          : {
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            status: "DONE",
            step_index: 2,
            content: "Unanswered",
          };
        await Deno.writeTextFile(
          transcript,
          `${JSON.stringify(prior)}\n${JSON.stringify(newest)}\n`,
        );
        const hook = join(root, "hooks.jsonl");
        await Deno.writeTextFile(
          hook,
          `${JSON.stringify({ conversationId: session, transcriptPath: transcript })}\n`,
        );
        const env = (name: string) =>
          name === "HOME" ? root : name === "AGY_HOOK_RECORD_PATH" ? hook : undefined;
        await assertRejects(
          () => prepareExternalReceipt(tool, session, "Continue", env),
          Error,
          "not terminal",
        );
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    });
  }
}
