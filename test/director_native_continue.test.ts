import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  observeNativeContinuation,
  prepareNativeContinuation,
} from "../src/director/native_continue.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import {
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

for (const outcome of ["finished", "failed"] as const) {
  Deno.test(`native continuation binds the exact saved worker, prompt and ${outcome} terminal turn`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const options = fx.options(SESSION_A), run = await startRun(EPIC_SCOPE, options);
      const worker = { tool: "codex" as const, model: "gpt-6.2-sol", effort: "high" };
      const claim = await claimAssignment(run.runId, {
        repository: EPIC_SCOPE.repository,
        number: 2355,
        skill: "work-issue",
        worker,
      }, options);
      const task = await nativeTaskName(
        claim.handoffId,
        EPIC_SCOPE.repository,
        2355,
        "work-issue",
        worker.model,
        worker.effort,
      );
      const path = `/root/${task}`;
      await fx.session(SESSION_B, {
        model: worker.model,
        meta: {
          source: { subagent: { thread_spawn: { parent_thread_id: SESSION_A, agent_path: path } } },
        },
      });
      const append = (session: string, entries: unknown[]) =>
        Deno.writeTextFile(
          fx.sessionPath(session),
          entries.map((item) => JSON.stringify(item)).join("\n") + "\n",
          { append: true },
        );
      const event = (id: string, type: string) => ({
        type: "event_msg",
        payload: { type, turn_id: id },
      });
      await append(SESSION_B, [
        event("first", "task_started"),
        {
          type: "turn_context",
          payload: { model: worker.model, effort: worker.effort, turn_id: "first" },
        },
        event("first", "task_complete"),
      ]);
      await append(SESSION_A, [
        {
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "spawn_agent",
            call_id: "spawn",
            arguments: JSON.stringify({ task_name: task }),
          },
        },
        {
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "spawn",
            output: JSON.stringify({ task_name: path }),
          },
        },
      ]);
      let listing = 0;
      async function list(status: unknown = { completed: "finished" }) {
        const call = `list-${listing++}`;
        await append(SESSION_A, [
          {
            type: "response_item",
            payload: {
              type: "function_call",
              namespace: "collaboration",
              name: "list_agents",
              status: "completed",
              call_id: call,
              arguments: "{}",
            },
          },
          {
            type: "response_item",
            timestamp: new Date().toISOString(),
            payload: {
              type: "function_call_output",
              call_id: call,
              output: JSON.stringify({
                agents: [{ agent_name: "/root", agent_status: "running" }, {
                  agent_name: path,
                  agent_status: status,
                }],
              }),
            },
          },
        ]);
      }
      await list();
      await recordOutcome(run.runId, claim.key, claim.handoffId, {
        reportedModel: worker.model,
        sessionRef: SESSION_B,
        observedEffort: worker.effort,
        turnStatus: "finished",
      }, options);
      await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
        worktree: fx.root,
        worktreeDigest: "a".repeat(64),
      }, options);
      let digest = "a".repeat(64);
      const deps = {
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(digest),
        capacity: () => Promise.resolve("available" as const),
      };
      const prepared = await prepareNativeContinuation(
        run.runId,
        claim.key,
        "Continue the saved work.",
        options,
        deps,
      );
      assertEquals(prepared.target, path);
      await assertRejects(() =>
        prepareNativeContinuation(run.runId, claim.key, "duplicate", options, deps)
      );
      await assertRejects(
        () =>
          observeNativeContinuation(run.runId, claim.key, prepared.continuationId, options, deps),
        Error,
        "unverified",
      );
      await append(SESSION_A, [
        {
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "followup_task",
            status: "completed",
            call_id: "follow",
            arguments: JSON.stringify({ target: path, message: prepared.prompt }),
          },
        },
        {
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "follow",
            output: "",
          },
        },
      ]);
      await list();
      await assertRejects(
        () =>
          observeNativeContinuation(run.runId, claim.key, prepared.continuationId, options, deps),
        Error,
        "unverified",
      );
      await append(SESSION_B, [event("second", "task_started"), {
        type: "turn_context",
        payload: { model: worker.model, effort: worker.effort, turn_id: "second" },
      }, event("second", "task_complete")]);
      await assertRejects(
        () =>
          observeNativeContinuation(run.runId, claim.key, prepared.continuationId, options, deps),
        Error,
        "unverified",
      );
      await append(SESSION_B, [
        event("third", "task_started"),
        {
          type: "turn_context",
          payload: { model: worker.model, effort: worker.effort, turn_id: "third" },
        },
        { type: "inter_agent_communication_metadata", payload: { trigger_turn: "follow" } },
        {
          type: "response_item",
          payload: {
            type: "agent_message",
            author: "/root/other",
            recipient: path,
            internal_chat_message_metadata_passthrough: { turn_id: "third" },
            content: [{ type: "input_text", text: "wrapper" }, {
              type: "encrypted_content",
              encrypted_content: prepared.prompt,
            }],
          },
        },
        event("third", "task_complete"),
      ]);
      await assertRejects(
        () =>
          observeNativeContinuation(run.runId, claim.key, prepared.continuationId, options, deps),
        Error,
        "unverified",
      );
      await append(SESSION_B, [
        event("fourth", "task_started"),
        {
          type: "turn_context",
          payload: { model: worker.model, effort: worker.effort, turn_id: "fourth" },
        },
        { type: "inter_agent_communication_metadata", payload: { trigger_turn: "follow" } },
        {
          type: "response_item",
          payload: {
            type: "agent_message",
            author: "/root",
            recipient: path,
            internal_chat_message_metadata_passthrough: { turn_id: "fourth" },
            content: [{ type: "input_text", text: "wrapper" }, {
              type: "encrypted_content",
              encrypted_content: prepared.prompt,
            }],
          },
        },
        event("fourth", outcome === "finished" ? "task_complete" : "turn_aborted"),
      ]);
      if (outcome === "failed") await list({ failed: "failed" });
      digest = "b".repeat(64);
      await observeNativeContinuation(run.runId, claim.key, prepared.continuationId, options, deps);
      const saved = await readRun(run.runId, options);
      assert("record" in saved);
      assertEquals(saved.record.assignments[0].continuation?.outcome?.observableChange, true);
      assertEquals(saved.record.assignments[0].continuation?.outcome?.turnStatus, outcome);
      assertEquals(saved.record.assignments[0].worktreeDigest, digest);
      await assertRejects(() =>
        observeNativeContinuation(run.runId, claim.key, prepared.continuationId, options, deps)
      );
    }));
}
