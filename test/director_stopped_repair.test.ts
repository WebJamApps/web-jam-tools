import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import {
  observeNativeContinuation,
  prepareNativeContinuation,
} from "../src/director/native_continue.ts";
import { verifyStoppedRepair } from "../src/director/stopped_repair.ts";
import { observePrWorktree } from "../src/director/pr_worktree_progress.ts";
import {
  advanceRepairCheckout,
  claimPullRequestAction,
  recordAssignmentProgress,
  recordOutcome,
  refreshPullRequestRun,
  reserveRepairCheckout,
  startRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";

for (
  const mode of [
    "initial",
    "saved-commit",
    "issue-scope",
    "target-after",
    "takeover",
    "changed-head",
    "protected-branch",
    "diverged",
    "unknown-worker",
  ] as const
) {
  Deno.test(`native stopped repair revalidates and preserves its checkout (${mode})`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, "prs web-jam-tools");
      const options = fx.options(SESSION_A), repo = "WebJamApps/web-jam-tools";
      const head = "a".repeat(40), oldTip = "b".repeat(40), tip = "c".repeat(40);
      const startDigest = "d".repeat(64),
        changedDigest = "e".repeat(64),
        localHead = "f".repeat(40);
      const oldPr = {
        repository: repo,
        number: 7,
        title: "PR",
        state: "open" as const,
        draft: false,
        owner: "author",
        headRepository: repo,
        headBranch: "feature",
        head,
        base: oldTip,
        baseBranch: "dev",
      };
      const initialSource = {
        open: () => Promise.resolve([oldPr]),
        read: () => Promise.resolve(oldPr),
        baseTip: () => Promise.resolve(oldTip),
      };
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
      await refreshPullRequestRun(run.runId, initialSource, options);
      const checkoutClaim = {
        id: crypto.randomUUID(),
        repository: repo,
        number: 7,
        head,
        headBranch: "feature",
        baseBranch: "dev",
        baseTip: oldTip,
        path: "/tmp/fix-pr-7",
        status: "reserved" as const,
      };
      await reserveRepairCheckout(run.runId, checkoutClaim, options);
      await advanceRepairCheckout(
        run.runId,
        checkoutClaim.id,
        "reserved",
        "created",
        startDigest,
        options,
      );
      const worker = { tool: "codex" as const, model: "gpt-6.2-sol", effort: "high" };
      const handoffId = crypto.randomUUID();
      const claim = await claimPullRequestAction(
        run.runId,
        {
          repository: repo,
          number: 7,
          targetKind: "pr",
          pullRequest: { number: 7 },
          skill: "fix-pr",
          worker,
          prAction: {
            head,
            baseBranch: "dev",
            baseTip: oldTip,
            worktree: checkoutClaim.path,
            worktreeDigest: startDigest,
            promptDigest: "9".repeat(64),
            action: "repair-base",
            reviewer: "Astra",
          },
        },
        handoffId,
        options,
      );
      const task = await nativeTaskName(
        handoffId,
        repo,
        7,
        "fix-pr",
        worker.model,
        worker.effort,
        "9".repeat(64),
      );
      const path = `/root/${task}`;
      await fx.session(SESSION_B, {
        model: worker.model,
        meta: {
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: SESSION_A,
                agent_path: path,
              },
            },
          },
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
      await append(SESSION_B, [event("first", "task_started"), {
        type: "turn_context",
        payload: { model: worker.model, effort: worker.effort, turn_id: "first" },
      }, event("first", "task_complete")]);
      await append(SESSION_A, [{
        type: "response_item",
        payload: {
          type: "function_call",
          namespace: "collaboration",
          name: "spawn_agent",
          call_id: "spawn",
          arguments: JSON.stringify({ task_name: task }),
        },
      }, {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "spawn",
          output: JSON.stringify({ task_name: path }),
        },
      }, {
        type: "response_item",
        payload: {
          type: "function_call",
          namespace: "collaboration",
          name: "list_agents",
          status: "completed",
          call_id: "list",
          arguments: "{}",
        },
      }, {
        type: "response_item",
        timestamp: new Date().toISOString(),
        payload: {
          type: "function_call_output",
          call_id: "list",
          output: JSON.stringify({
            agents: [{ agent_name: "/root", agent_status: "running" }, {
              agent_name: path,
              agent_status: { completed: "finished" },
            }],
          }),
        },
      }]);
      await recordOutcome(run.runId, claim.key, handoffId, {
        reportedModel: worker.model,
        sessionRef: SESSION_B,
        observedEffort: worker.effort,
        turnStatus: "finished",
      }, options);
      let digest = mode === "saved-commit" ? changedDigest : startDigest;
      await recordAssignmentProgress(run.runId, claim.key, handoffId, {
        worktree: checkoutClaim.path,
        worktreeDigest: digest,
      }, options);
      let key = claim.key;
      if (mode === "initial") {
        const fixtureRecord = await readRun(run.runId, options);
        assert("record" in fixtureRecord);
        fixtureRecord.record.assignments[0].pullRequest!.reportedBase = "3".repeat(40);
        await saveRecord(fixtureRecord.record, options);
      }
      if (mode === "issue-scope") {
        const fixtureRecord = await readRun(run.runId, options);
        assert("record" in fixtureRecord);
        fixtureRecord.record.scope = EPIC_SCOPE;
        fixtureRecord.record.assignments[0].targetKind = "issue";
        fixtureRecord.record.assignments[0].number = 42;
        fixtureRecord.record.assignments[0].key = `${repo}#42`;
        delete fixtureRecord.record.pullRequests;
        key = `${repo}#42`;
        await saveRecord(fixtureRecord.record, options);
      }
      const currentPr = {
        ...oldPr,
        head: mode === "changed-head" ? "1".repeat(40) : head,
        headBranch: mode === "protected-branch" ? "main" : "feature",
      };
      let liveTip = tip;
      const pullRequests = {
        ...initialSource,
        read: () => Promise.resolve(currentPr),
        baseTip: () => Promise.resolve(liveTip),
        compare: (_repo: string, left: string, right: string) =>
          Promise.resolve({
            base_commit: { sha: left },
            merge_base_commit: {
              sha: right === head ? "2".repeat(40) : mode === "diverged" ? "2".repeat(40) : left,
            },
            status: right === head || mode === "diverged" ? "diverged" : "ahead",
          }),
      };
      const source = {
        pullRequests,
        inspect: () =>
          Promise.resolve({
            pullRequest: currentPr,
            currentBaseTip: liveTip,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: {
              head: currentPr.head,
              baseBranch: "dev",
              baseTip: liveTip,
              reportedBase: oldTip,
              reportedBaseState: "ancestor" as const,
              state: "behind" as const,
            },
            version: {
              head: currentPr.head,
              baseBranch: "dev",
              baseTip: liveTip,
              state: "not-applicable" as const,
            },
          }),
      };
      const repair = {
        source,
        inspectWorker: () =>
          Promise.resolve({
            worker: mode === "unknown-worker" ? "unknown" as const : "stopped" as const,
            worktree: "unchanged" as const,
          }),
        checkout: () =>
          Promise.resolve({ head: digest === startDigest ? head : localHead, digest }),
        author: () => Promise.resolve("Codex — GPT-6.2 Sol"),
      };
      const deps = {
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(digest),
        capacity: () => Promise.resolve("available" as const),
        repair,
      };
      if (!["initial", "saved-commit", "issue-scope", "target-after", "takeover"].includes(mode)) {
        await assertRejects(() => verifyStoppedRepair(run.runId, key, options, repair));
        return;
      }
      const prepared = await prepareNativeContinuation(
        run.runId,
        key,
        "Continue the repair.",
        options,
        deps,
      );
      assertEquals(prepared.target, path);
      assertStringIncludes(prepared.prompt, tip);
      let saved = await readRun(run.runId, options);
      assert("record" in saved);
      assertEquals(saved.record.assignments[0].prAction?.baseTip, tip);
      if (mode === "initial") {
        assertEquals(saved.record.assignments[0].handoffs.at(-1)?.previousReportedBases, [
          "3".repeat(40),
        ]);
      }
      assertEquals(
        saved.record.assignments[0].handoffs.at(-1)?.verifiedTarget?.localHead,
        mode === "saved-commit" ? localHead : head,
      );
      assertEquals(saved.record.repairCheckouts?.map((item) => item.baseTip), [oldTip, tip]);
      await assertRejects(() => prepareNativeContinuation(run.runId, key, "again", options, deps));
      await assertRejects(() =>
        observeNativeContinuation(run.runId, key, prepared.continuationId, options, deps)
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
          payload: { type: "function_call_output", call_id: "follow", output: "" },
        },
        {
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "list_agents",
            status: "completed",
            call_id: "list2",
            arguments: "{}",
          },
        },
        {
          type: "response_item",
          timestamp: new Date().toISOString(),
          payload: {
            type: "function_call_output",
            call_id: "list2",
            output: JSON.stringify({
              agents: [{ agent_name: "/root", agent_status: "running" }, {
                agent_name: path,
                agent_status: { completed: "finished" },
              }],
            }),
          },
        },
      ]);
      await append(SESSION_B, [
        event("second", "task_started"),
        {
          type: "turn_context",
          payload: { model: worker.model, effort: worker.effort, turn_id: "second" },
        },
        { type: "inter_agent_communication_metadata", payload: { trigger_turn: "follow" } },
        {
          type: "response_item",
          payload: {
            type: "agent_message",
            author: "/root",
            recipient: path,
            internal_chat_message_metadata_passthrough: { turn_id: "second" },
            content: [{ type: "input_text", text: "wrapper" }, {
              type: "encrypted_content",
              encrypted_content: prepared.prompt,
            }],
          },
        },
        event("second", "task_complete"),
      ]);
      digest = "8".repeat(64);
      if (mode === "takeover") {
        await fx.session(SESSION_C);
        await fx.invocation(SESSION_C, `resume ${run.runId}`);
        const takeover = fx.options(SESSION_C);
        await directorCommand(["resume", run.runId], {
          director: takeover,
          queueSource: source,
          recoveryInspect: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
        });
        await assertRejects(() =>
          observeNativeContinuation(run.runId, key, prepared.continuationId, takeover, deps)
        );
        const held = await readRun(run.runId, takeover);
        assert("record" in held);
        assert(held.record.recoveryHolds?.includes(key.toLowerCase()));
        return;
      }
      if (mode === "target-after") {
        liveTip = "7".repeat(40);
        await assertRejects(() =>
          observeNativeContinuation(run.runId, key, prepared.continuationId, options, deps)
        );
        const stillPending = await readRun(run.runId, options);
        assert("record" in stillPending);
        assertEquals(stillPending.record.assignments[0].continuation?.outcome, undefined);
        return;
      }
      if (mode === "initial") {
        const resumed = await directorCommand(["resume", run.runId], {
          director: options,
          queueSource: source,
          recoveryInspect: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
        }) as { kind: string };
        assertEquals(resumed.kind, "reconciled");
        const held = await readRun(run.runId, options);
        assert("record" in held);
        assert(held.record.recoveryHolds?.includes(claim.key.toLowerCase()));
      }
      await observeNativeContinuation(run.runId, key, prepared.continuationId, options, deps);
      saved = await readRun(run.runId, options);
      assert("record" in saved);
      assertEquals(saved.record.assignments[0].worktreeDigest, digest);
      assertEquals(saved.record.assignments[0].continuation?.outcome?.status, "observed");
      if (mode === "initial") assertEquals(saved.record.recoveryHolds, []);
      await observePrWorktree(run.runId, key, options, {
        pullRequests,
        stopped: () => Promise.resolve(true),
        head: () => Promise.resolve(localHead),
        verify: () => Promise.resolve(digest),
      });
      if (mode === "initial") {
        const next = await prepareNativeContinuation(
          run.runId,
          claim.key,
          "Continue from the saved step.",
          options,
          deps,
        );
        assertEquals(next.target, path);
        const nextRecord = await readRun(run.runId, options);
        assert("record" in nextRecord);
        assertEquals(
          nextRecord.record.assignments[0].handoffs.at(-1)?.previousVerifiedTargets?.length,
          1,
        );
        assertEquals(
          nextRecord.record.assignments[0].handoffs.at(-1)?.previousVerifiedTargets?.[0].baseTip,
          tip,
        );
      }
    }));
}
