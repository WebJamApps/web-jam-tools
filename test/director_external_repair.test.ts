import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import { resumeAgy, resumeClaude } from "../src/director/dispatch.ts";
import { runCodexExecTurn } from "../src/director/codex_exec.ts";
import { resumeCodex } from "../src/director/codex_worker.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import {
  advanceRepairCheckout,
  claimPullRequestAction,
  consumePrLaunch,
  recordAssignmentProgress,
  recordOutcome,
  refreshPullRequestRun,
  reserveRepairCheckout,
  startRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { CodexCli } from "./support/codex_exec_fixture.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

for (const tool of ["claude-code", "agy", "codex"] as const) {
  for (
    const mode of [
      "live",
      "pre-resume",
      "pre-tool",
      "pre-unanswered",
      "delivered",
      "invalid-receipt",
      "takeover",
      "wrong-permission-mode",
    ] as const
  ) {
    if (mode === "wrong-permission-mode" && tool !== "claude-code") continue;
    Deno.test(`${tool} delivered repair continuation recovers through a hold (${mode})`, () =>
      withDirectorFixture(async (fx) => {
        const cli = await CodexCli.install(fx);
        const number = tool === "codex"
          ? 1_000_000_000 + crypto.getRandomValues(new Uint32Array(1))[0]
          : 7;
        const checkoutPath = `/tmp/fix-pr-${number}`;
        // A Codex session is matched to a real folder. Never take over an existing one.
        if (tool === "codex") await Deno.mkdir(checkoutPath);
        await using _cleanup = {
          async [Symbol.asyncDispose]() {
            if (tool === "codex") await Deno.remove(checkoutPath, { recursive: true });
          },
        };
        await fx.session(SESSION_A);
        await fx.invocation(SESSION_A, "prs web-jam-tools");
        const options = fx.options(SESSION_A, {
          readAllowanceBalances: () =>
            Promise.resolve({ codex: [0.9], "claude-code": [0.9], "agy-gemini": [0.9] }),
          allowanceMinimums: { codex: 0.1, "claude-code": 0.1, "agy-gemini": 0.1 },
        });
        const repo = "WebJamApps/web-jam-tools",
          head = "a".repeat(40),
          oldTip = "b".repeat(40),
          tip = "c".repeat(40);
        const startDigest = "d".repeat(64),
          afterDigest = "e".repeat(64),
          localHead = "f".repeat(40);
        let digest = startDigest;
        const pr = {
          repository: repo,
          number,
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
        const initial = {
          open: () => Promise.resolve([pr]),
          read: () => Promise.resolve(pr),
          baseTip: () => Promise.resolve(oldTip),
        };
        const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
        await refreshPullRequestRun(run.runId, initial, options);
        const checkout = {
          id: crypto.randomUUID(),
          repository: repo,
          number,
          head,
          headBranch: "feature",
          baseBranch: "dev",
          baseTip: oldTip,
          path: checkoutPath,
          status: "reserved" as const,
        };
        await reserveRepairCheckout(run.runId, checkout, options);
        await advanceRepairCheckout(
          run.runId,
          checkout.id,
          "reserved",
          "created",
          startDigest,
          options,
        );
        const worker = tool === "claude-code"
          ? { tool, model: "claude-sonnet-5-6", effort: "high", ultracode: false }
          : tool === "codex"
          ? { tool, model: "gpt-6.1-terra", effort: "high" }
          : { tool, model: "gemini-4-hydrogen-high", effort: "high" };
        const handoffId = crypto.randomUUID();
        const handoff = await claimPullRequestAction(
          run.runId,
          {
            repository: repo,
            number,
            targetKind: "pr",
            pullRequest: { number },
            skill: "fix-pr",
            worker,
            prAction: {
              head,
              baseBranch: "dev",
              baseTip: oldTip,
              promptDigest: await invocationDigest("Wait for the target."),
              worktree: checkout.path,
              worktreeDigest: startDigest,
              action: "repair-base",
              reviewer: "Astra",
            },
          },
          handoffId,
          options,
        );
        await consumePrLaunch(
          run.runId,
          handoff.key,
          handoffId,
          tool,
          worker.model,
          handoff.record.assignments[0].prAction!,
          options,
        );
        const codexTurn = (prompt: string, sessionRef?: string) =>
          runCodexExecTurn(
            { cwd: checkoutPath, prompt, model: worker.model, effort: "high", sessionRef },
            cli.env(SESSION_A),
          );
        const unfinished = mode === "pre-tool" || mode === "pre-unanswered";
        if (tool === "codex" && unfinished) await cli.next({ end: "never" });
        const session = tool === "codex"
          ? (await codexTurn("Wait for the target.")).evidence.sessionRef!
          : "worker-session";
        await cli.next({ prompt: mode === "invalid-receipt" ? "different" : undefined });
        await recordOutcome(run.runId, handoff.key, handoffId, {
          reportedModel: worker.model,
          sessionRef: session,
          observedEffort: "high",
          observedUltracode: "unknown",
          turnStatus: "finished",
        }, options);
        await recordAssignmentProgress(run.runId, handoff.key, handoffId, {
          worktree: checkout.path,
          worktreeDigest: startDigest,
        }, options);
        const pullRequests = {
          ...initial,
          baseTip: () => Promise.resolve(tip),
          compare: (_repo: string, left: string, right: string) =>
            Promise.resolve({
              base_commit: { sha: left },
              merge_base_commit: { sha: right === head ? "2".repeat(40) : left },
              status: right === head ? "diverged" : "ahead",
            }),
        };
        const source = {
          pullRequests,
          inspect: () =>
            Promise.resolve({
              pullRequest: pr,
              currentBaseTip: tip,
              activeAuthor: false,
              repairInProgress: false,
              repairAccess: "allowed" as const,
              branch: {
                head,
                baseBranch: "dev",
                baseTip: tip,
                reportedBase: oldTip,
                reportedBaseState: "ancestor" as const,
                state: "behind" as const,
              },
              version: { head, baseBranch: "dev", baseTip: tip, state: "not-applicable" as const },
            }),
        };
        const repair = {
          source,
          inspectWorker: () =>
            Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const }),
          checkout: () =>
            Promise.resolve({ head: digest === startDigest ? head : localHead, digest }),
          author: () =>
            Promise.resolve(
              tool === "agy"
                ? "agy — Gemini Hydrogen"
                : tool === "codex"
                ? "Codex — GPT-6.1 Terra"
                : "Claude Code — Sonnet 5.5",
            ),
        };
        const home = fx.env(SESSION_A).HOME;
        const transcript = tool === "claude-code"
          ? join(home, ".claude", "projects", "project", `${session}.jsonl`)
          : join(fx.root, "agy-transcript.jsonl");
        await Deno.mkdir(join(home, ".claude", "projects", "project"), { recursive: true });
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
            step_index: 4,
            content: "Done",
          };
        await Deno.writeTextFile(transcript, `${JSON.stringify(prior)}\n`);
        if (tool !== "codex" && unfinished) {
          const latest = tool === "claude-code"
            ? mode === "pre-tool"
              ? {
                type: "assistant",
                sessionId: session,
                uuid: "tool",
                message: { stop_reason: "tool_use" },
              }
              : {
                type: "user",
                sessionId: session,
                message: { role: "user", content: "Unanswered" },
              }
            : mode === "pre-tool"
            ? {
              type: "PLANNER_RESPONSE",
              source: "MODEL",
              status: "DONE",
              step_index: 5,
              tool_calls: [{ name: "run_command" }],
            }
            : {
              type: "USER_INPUT",
              source: "USER_EXPLICIT",
              status: "DONE",
              step_index: 5,
              content: "Unanswered",
            };
          await Deno.writeTextFile(transcript, `${JSON.stringify(latest)}\n`, { append: true });
        }
        const hook = join(fx.root, "agy-hooks.jsonl");
        await Deno.writeTextFile(
          hook,
          `${JSON.stringify({ conversationId: session, transcriptPath: transcript })}\n`,
        );
        fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = hook;
        let launches = 0, verifiedTurn: string | undefined;
        const deliverThenLoseResponse = async (prompt: string) => {
          launches++;
          const record = await readRun(run.runId, options);
          assert("record" in record);
          assert(record.record.assignments[0].continuation?.external);
          if (tool === "codex") {
            ({ verifiedTurn } = (await codexTurn(prompt, session)).evidence);
          }
          const user = tool === "claude-code"
            ? {
              type: "user",
              sessionId: session,
              message: { role: "user", content: mode === "invalid-receipt" ? "different" : prompt },
            }
            : {
              type: "USER_INPUT",
              source: "USER_EXPLICIT",
              status: "DONE",
              step_index: 5,
              content: mode === "invalid-receipt"
                ? "different"
                : `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
            };
          const end = tool === "claude-code"
            ? {
              type: "assistant",
              sessionId: session,
              uuid: "second",
              message: { stop_reason: "end_turn" },
            }
            : {
              type: "PLANNER_RESPONSE",
              source: "MODEL",
              status: "DONE",
              step_index: 6,
              content: "Done",
            };
          await Deno.writeTextFile(
            transcript,
            `${JSON.stringify(user)}\n${JSON.stringify(end)}\n`,
            { append: true },
          );
          digest = afterDigest;
          if (!["live", "pre-resume", "wrong-permission-mode"].includes(mode)) {
            throw new Error("simulated lost response");
          }
        };
        const common = {
          director: options,
          repair,
          capacity: () => Promise.resolve("available" as const),
          // A stopped turn leaves no finished session record to verify.
          verifySession: () => Promise.resolve(mode !== "wrong-permission-mode" || launches === 0),
          isIdle: () => Promise.resolve(true),
          verifyWorktree: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve(digest),
        };
        if (mode === "pre-resume") {
          await directorCommand(["resume", run.runId], {
            director: options,
            queueSource: source,
            recoveryInspect: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
          });
          const initialRecovery = await readRun(run.runId, options);
          assert("record" in initialRecovery);
          assertEquals(initialRecovery.record.recoveryHolds, []);
        }
        const resumeWorker = () =>
          tool === "codex"
            ? resumeCodex(run.runId, handoff.key, "Continue the saved repair.", {
              ...common,
              launch: async (turn) => {
                await deliverThenLoseResponse(turn.prompt);
                return {
                  evidence: { reportedModel: worker.model, sessionRef: session, verifiedTurn },
                  turn: "finished",
                };
              },
            })
            : tool === "claude-code"
            ? resumeClaude(run.runId, handoff.key, "Continue the saved repair.", {
              ...common,
              worktreeExists: () => Promise.resolve(true),
              launch: async (turn) => {
                await deliverThenLoseResponse(turn.prompt);
                if (mode === "wrong-permission-mode") {
                  return {
                    evidence: {
                      exitCode: 137,
                      sessionRef: session,
                      observedPermissionMode: "acceptEdits",
                    },
                    turn: "unknown",
                  };
                }
                return {
                  evidence: {
                    reportedModel: worker.model,
                    sessionRef: session,
                    observedEffort: "high",
                    observedUltracode: "unknown",
                  },
                  turn: "finished",
                };
              },
            })
            : resumeAgy(run.runId, handoff.key, "Continue the saved repair.", {
              ...common,
              realPath: (path) => Promise.resolve(String(path)),
              launch: async (turn) => {
                await deliverThenLoseResponse(turn.prompt);
                return {
                  evidence: {
                    reportedModel: worker.model,
                    sessionRef: session,
                    observedEffort: "high",
                  },
                  turn: "finished",
                  worktree: checkout.path,
                };
              },
            });
        if (unfinished) {
          await assertRejects(
            resumeWorker,
            Error,
            tool === "codex" ? "has not ended" : "not terminal",
          );
          assertEquals(launches, 0);
          return;
        }
        await resumeWorker();
        if (mode === "live" || mode === "pre-resume") {
          const saved = await readRun(run.runId, options);
          assert("record" in saved);
          assertEquals(saved.record.assignments[0].continuation?.outcome?.status, "observed");
          assertEquals(saved.record.assignments[0].worktreeDigest, afterDigest);
          return;
        }
        if (mode === "wrong-permission-mode") {
          const heldId = async () => {
            const read = await readRun(run.runId, options);
            assert("record" in read);
            const { id, outcome } = read.record.assignments[0].continuation!;
            assertEquals(outcome!.status, "uncertain");
            assertEquals(outcome!.observedPermissionMode, "acceptEdits");
            assertStringIncludes(outcome!.reason, "acceptEdits mode");
            return id;
          };
          // A receipt proves delivery. It says nothing about the mode, so the work stays held.
          await directorCommand(
            ["observe-external-continuation", run.runId, handoff.key, await heldId()],
            {
              director: options,
              fingerprint: () => Promise.resolve(digest),
              stoppedRepairDependencies: repair,
              externalObservationDependencies: {
                claudeSettings: () => Promise.resolve({ effort: "high", ultracode: "unknown" }),
              },
            },
          );
          await heldId();
          return;
        }
        let currentOptions = options;
        if (mode === "takeover") {
          await fx.session(SESSION_B);
          await fx.invocation(SESSION_B, `resume ${run.runId}`);
          fx.env(SESSION_B).AGY_HOOK_RECORD_PATH = hook;
          currentOptions = fx.options(SESSION_B, {
            readAllowanceBalances: options.readAllowanceBalances,
            allowanceMinimums: options.allowanceMinimums,
          });
        }
        await directorCommand(["resume", run.runId], {
          director: currentOptions,
          queueSource: source,
          recoveryInspect: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
        });
        const held = await readRun(run.runId, currentOptions);
        assert("record" in held);
        assert(held.record.recoveryHolds?.includes(handoff.key.toLowerCase()));
        if (mode === "delivered") {
          held.record.recoveryHolds!.push(`pr:${repo.toLowerCase()}#8`);
          await saveRecord(held.record, currentOptions);
        }
        const continuationId = held.record.assignments[0].continuation!.id;
        const external = held.record.assignments[0].continuation!.external;
        assert(external);
        await assertRejects(() =>
          directorCommand(
            ["observe-codex-continuation", run.runId, handoff.key, continuationId],
            { director: currentOptions },
          )
        );
        const observe = () =>
          directorCommand(
            ["observe-external-continuation", run.runId, handoff.key, continuationId],
            {
              director: currentOptions,
              fingerprint: () => Promise.resolve(digest),
              stoppedRepairDependencies: repair,
              externalObservationDependencies: {
                claudeSettings: () => Promise.resolve({ effort: "high", ultracode: "unknown" }),
                agySession: () => Promise.resolve(true),
              },
            },
          );
        if (mode !== "delivered") {
          await assertRejects(observe);
        } else {
          await observe();
        }
        const after = await readRun(run.runId, currentOptions);
        assert("record" in after);
        assertEquals(after.record.assignments[0].continuation?.native, undefined);
        assertEquals(after.record.assignments[0].continuation?.external, external);
        assertEquals(
          after.record.assignments[0].continuation?.outcome?.status,
          mode === "delivered" ? "observed" : "uncertain",
        );
        if (mode === "delivered") {
          assertEquals(after.record.recoveryHolds, [`pr:${repo.toLowerCase()}#8`]);
        } else assert(after.record.recoveryHolds?.includes(handoff.key.toLowerCase()));
        if (mode === "delivered") {
          await directorCommand(["resume", run.runId], {
            director: currentOptions,
            queueSource: source,
            recoveryInspect: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
          });
          const repeated = await readRun(run.runId, currentOptions);
          assert("record" in repeated);
          assertEquals(repeated.record.recoveryHolds, [`pr:${repo.toLowerCase()}#8`]);
        }
        // Control: issue continuation recovery refuses PR repair assignments; observe-external-continuation owns PR repairs.
        if (mode === "invalid-receipt") {
          await assertRejects(
            () =>
              directorCommand(
                ["recover-issue-continuation", run.runId, handoff.key, continuationId],
                { director: currentOptions },
              ),
            Error,
            "No unresolved external issue continuation",
          );
        }
      }));
  }
}
