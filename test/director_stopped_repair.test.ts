import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import {
  observeNativeContinuation,
  prepareNativeContinuation,
} from "../src/director/native_continue.ts";
import { verifyStoppedRepair } from "../src/director/stopped_repair.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { verifyRepairCheckout } from "../src/director/repair_checkout.ts";
import { verifyDirectorRepair } from "../src/director/repair_context.ts";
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
import { parseRunRecord } from "../src/director/record.ts";
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import {
  codexReviewBudget,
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
    "real-checkout",
    "unavailable-capacity",
    "invalid-worktree",
    "changed-fingerprint",
    "racing-fingerprint",
    "changed-worker-model",
    "missing-spawn",
    "changed-effort",
    "running-turn",
  ] as const
) {
  Deno.test(`native stopped repair revalidates and preserves its checkout (${mode})`, () =>
    withDirectorFixture(async (fx) => {
      const real = mode === "real-checkout";
      const number = real ? 1_000_000_000 + crypto.getRandomValues(new Uint32Array(1))[0] : 7;
      const checkoutPath = `/tmp/fix-pr-${number}`;
      if (real) await Deno.mkdir(checkoutPath); // Exclusive: never take over an existing checkout.
      await using _cleanup = {
        async [Symbol.asyncDispose]() {
          if (real) await Deno.remove(checkoutPath, { recursive: true });
        },
      };
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, "prs web-jam-tools");
      let codex = [0.9];
      const options = fx.options(SESSION_A, {
        allowanceMinimums: { codex: 0.1 },
        readAllowanceBalances: () => Promise.resolve({ codex }),
      });
      const repo = "WebJamApps/web-jam-tools";
      let head = "a".repeat(40), startDigest = "d".repeat(64);
      const oldTip = "b".repeat(40), tip = "c".repeat(40);
      const git = async (cwd: string, args: string[]) => {
        const result = await new Deno.Command("git", {
          cwd,
          args,
          stdin: "null",
          stdout: "piped",
          stderr: "null",
        }).output();
        assert(result.success, `fixture git ${args[0]} failed`);
        return new TextDecoder().decode(result.stdout).trim();
      };
      if (real) {
        const repoPath = join(fx.env(SESSION_A).HOME, "WebJamApps", "web-jam-tools");
        await Deno.mkdir(repoPath, { recursive: true });
        await git(repoPath, ["init", "-b", "dev"]);
        await git(repoPath, ["config", "core.hooksPath", "/dev/null"]);
        await git(repoPath, ["config", "user.name", "Fixture"]);
        await git(repoPath, ["config", "user.email", "fixture@example.invalid"]);
        const origin = `https://github.com/${repo}.git`;
        await git(repoPath, ["remote", "add", "origin", origin]);
        // A more specific fixture rule keeps host URL rewrites from changing its origin.
        await git(repoPath, ["config", `url.${origin}.insteadOf`, origin]);
        await Deno.writeTextFile(join(repoPath, "fixture.txt"), "initial\n");
        await git(repoPath, ["add", "fixture.txt"]);
        await git(repoPath, ["commit", "-m", "fixture"]);
        head = await git(repoPath, ["rev-parse", "HEAD"]);
        await git(repoPath, ["worktree", "add", "-b", `fix-pr/${number}`, checkoutPath, head]);
        startDigest = await worktreeFingerprint(checkoutPath);
      }
      const changedDigest = "e".repeat(64),
        localHead = "f".repeat(40);
      const oldPr = {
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
      const initialSource = {
        // One list leaves the source branch out, so only the claim knows it.
        open: () =>
          Promise.resolve([mode === "initial" ? { ...oldPr, headBranch: undefined } : oldPr]),
        read: () => Promise.resolve(oldPr),
        baseTip: () => Promise.resolve(oldTip),
      };
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
      await refreshPullRequestRun(run.runId, initialSource, options);
      const checkoutClaim = {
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
      await reserveRepairCheckout(run.runId, checkoutClaim, options);
      await advanceRepairCheckout(
        run.runId,
        checkoutClaim.id,
        "reserved",
        "created",
        startDigest,
        options,
      );
      const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
      const handoffId = crypto.randomUUID();
      const start = () =>
        claimPullRequestAction(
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
      if (real) {
        // A checkout whose source branch was never known starts no repair.
        const reserved = await readRun(run.runId, options);
        assert("record" in reserved);
        const unknown = structuredClone(reserved.record), [checkout] = unknown.repairCheckouts!;
        checkout.sourceUnknown = true;
        assertThrows(() => parseRunRecord(unknown, run.runId), Error, "sourceUnknown");
        delete checkout.headBranch;
        await saveRecord(unknown, options);
        await assertRejects(start, Error, "different active checkout claim");
        await saveRecord(reserved.record, options);
      }
      const claim = await start();
      const task = await nativeTaskName(
        handoffId,
        repo,
        number,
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
      if (mode === "changed-worker-model" || mode === "changed-effort") {
        await append(SESSION_B, [{
          type: "turn_context",
          payload: {
            model: mode === "changed-worker-model" ? "gpt-6.2-sol" : worker.model,
            effort: mode === "changed-effort" ? "low" : worker.effort,
            turn_id: "first",
          },
        }]);
      }
      if (mode === "running-turn") await append(SESSION_B, [event("second", "task_started")]);
      if (mode === "missing-spawn") {
        const text = await Deno.readTextFile(fx.sessionPath(SESSION_A));
        await Deno.writeTextFile(
          fx.sessionPath(SESSION_A),
          text.replace('"name":"spawn_agent"', '"name":"other"'),
        );
      }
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
        ...(!real
          ? {
            checkout: () =>
              Promise.resolve({ head: digest === startDigest ? head : localHead, digest }),
          }
          : {}),
        author: () => Promise.resolve("Codex — GPT-6.1 Terra"),
      };
      if (real) {
        const evidence = await verifyStoppedRepair(run.runId, key, options, repair);
        assertEquals(evidence.target.checkout, { head, digest });
        const target = {
          repository: repo,
          assignmentNumber: number,
          assignmentKind: "pr" as const,
          pullRequest: number,
          handoffId,
        };
        const authority = await verifyDirectorRepair(run.runId, target, checkoutPath, options);
        assertEquals(authority.worktree, checkoutPath);
        assertEquals(authority.workerSession, SESSION_B);
        assertEquals(authority.listRequest?.sessionId, SESSION_A);
        assertEquals(authority.listRequest?.generation, 1);
        await assertRejects(() => verifyDirectorRepair(run.runId, target, fx.root, options));
        // The guard needs the whole ownership history, not only the current owner's request.
        const unproven = structuredClone(authority.run);
        unproven.coordinator.generation = 2;
        await saveRecord(unproven, options);
        await assertRejects(
          () => verifyDirectorRepair(run.runId, target, checkoutPath, options),
          Error,
          "history of who coordinated",
        );
        await saveRecord(authority.run, options);
        // The saved pull request has to name the branch that the claim and the target verified.
        const named = structuredClone(authority.run);
        named.assignments[0].handoffs.at(-1)!.verifiedTarget = {
          runId: run.runId,
          coordinatorSessionId: SESSION_A,
          coordinatorGeneration: named.coordinator.generation,
          assignment: key,
          handoffId,
          workerTool: "codex",
          workerModel: worker.model,
          workerSession: SESSION_B,
          workerAuthor: "Codex — GPT-6.2 Sol",
          repository: repo,
          number,
          branch: "feature",
          head,
          baseBranch: "dev",
          reportedBase: oldTip,
          baseTip: oldTip,
          worktree: checkoutPath,
          checkoutBranch: `fix-pr/${number}`,
          localHead: head,
          verifiedAt: new Date().toISOString(),
        };
        await saveRecord(named, options);
        await verifyDirectorRepair(run.runId, target, checkoutPath, options);
        for (const headBranch of ["renamed", "feature..bad", undefined]) {
          const changed = structuredClone(named);
          Object.assign(changed.pullRequests![0].pullRequest, { headBranch });
          await saveRecord(changed, options);
          await assertRejects(
            () => verifyStoppedRepair(run.runId, key, options, repair),
            Error,
            "The saved pull request references cannot be verified",
          );
          await assertRejects(
            () => verifyDirectorRepair(run.runId, target, checkoutPath, options),
            Error,
            "The tracked pull request moved or is outside the run",
          );
        }
        // An older repair saved no branch. A new list neither renames it nor names it later.
        const verify = [
          () => verifyStoppedRepair(run.runId, key, options, repair),
          () => verifyDirectorRepair(run.runId, target, checkoutPath, options),
        ];
        for (const listed of ["feature", undefined]) {
          const older = structuredClone(authority.run);
          older.repairCheckouts!.forEach((item) => delete item.headBranch);
          delete older.assignments[0].prAction!.headBranch;
          Object.assign(older.pullRequests![0].pullRequest, { headBranch: listed });
          await saveRecord(older, options);
          for (const headBranch of ["renamed", "renamed", "feature"]) {
            const open = () => Promise.resolve([{ ...oldPr, headBranch }]);
            await refreshPullRequestRun(run.runId, { ...initialSource, open }, options);
            for (const check of verify) {
              if (listed && headBranch === listed) await check();
              else await assertRejects(check, Error, undefined, `${listed} ${headBranch}`);
            }
          }
        }
        await saveRecord(authority.run, options);
        await assertRejects(() =>
          verifyDirectorRepair(run.runId, target, checkoutPath, {
            ...options,
            expectedGeneration: authority.run.coordinator.generation + 1,
          })
        );
        await assertRejects(() =>
          verifyDirectorRepair(run.runId, target, checkoutPath, {
            ...options,
            expectedWorkerSession: SESSION_C,
          })
        );
        const other = { record: structuredClone(authority.run) };
        other.record.runId = authority.run.runId.replace(
          /[a-f0-9]{8}$/,
          crypto.randomUUID().slice(0, 8),
        );
        other.record.assignments = [structuredClone(authority.assignment)];
        await saveRecord(other.record, options);
        await assertRejects(() => verifyStoppedRepair(run.runId, key, options, repair));
        await assertRejects(() => verifyDirectorRepair(run.runId, target, checkoutPath, options));
        const competing = structuredClone(authority.assignment);
        competing.targetKind = "issue";
        competing.number = number + 1;
        competing.key = `${repo}#${number + 1}`;
        competing.pullRequest!.number = number + 1;
        competing.worktree = `${checkoutPath}/.`;
        other.record.assignments = [competing];
        await saveRecord(other.record, options);
        await assertRejects(() => verifyDirectorRepair(run.runId, target, checkoutPath, options));
        other.record.assignments = [];
        const consumed = authority.run.repairCheckouts!.find((item) => item.status === "consumed")!;
        other.record.repairCheckouts = [{ ...consumed, status: "created" }];
        await saveRecord(other.record, options);
        await assertRejects(() => verifyStoppedRepair(run.runId, key, options, repair));
        await assertRejects(() => verifyDirectorRepair(run.runId, target, checkoutPath, options));
        other.record.repairCheckouts = [];
        await saveRecord(other.record, options);
        assertEquals(await verifyRepairCheckout(repo, number, checkoutPath, head, options), digest);
        await assertRejects(() =>
          verifyRepairCheckout(repo, number, checkoutPath, "f".repeat(40), options)
        );
        let observedHead: string | undefined, observedFormer: string | undefined;
        const proof = { path: checkoutPath, head, digest };
        // Exercise the production queue adapter with a real stopped checkout and a linked issue.
        const linked = structuredClone(authority.run);
        linked.scope = EPIC_SCOPE;
        delete linked.pullRequests;
        const issue = { repo, number: 2355 };
        const issueKey = `${repo.toLowerCase()}#${issue.number}`;
        linked.issues = [{ key: issueKey, status: "outstanding" }];
        linked.selectedIssueRefs = [issue];
        linked.assignments[0].prAction!.linkedIssues = [issueKey];
        const link = {
          issues: [issue],
          repository: repo,
          number,
          head,
          headBranch: "feature",
          headRepository: repo,
          baseBranch: "dev",
          reportedBase: oldTip,
          baseTip: oldTip,
          draft: false,
          owners: [],
        };
        linked.reviewQueue = { limit: 4, issueLinks: [link] };
        let livePr = { ...oldPr };
        const linkedPrs = { ...pullRequests, read: () => Promise.resolve({ ...livePr }) };
        const stopped = () =>
          Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const });
        const linkedQueue = {
          ...githubQueueSource(
            run.runId,
            options,
            linkedPrs,
            stopped,
            true,
            (pr, baseTip) =>
              Promise.resolve({
                activeAuthor: false,
                repairInProgress: false,
                repairAccess: "allowed" as const,
                branch: {
                  head: pr.head,
                  baseBranch: pr.baseBranch,
                  baseTip,
                  reportedBase: pr.base,
                  reportedBaseState: "ancestor" as const,
                  state: "behind" as const,
                },
                version: {
                  head: pr.head,
                  baseBranch: pr.baseBranch,
                  baseTip,
                  state: "not-applicable" as const,
                },
              }),
            undefined,
            undefined,
            proof,
          ),
          issueHistory: () => ({
            read: () =>
              Promise.resolve([{
                repository: repo,
                number,
                state: "open" as const,
                merged: false,
                body: "Part of #2355",
                headRefName: "feature",
                headSha: head,
                headRepository: repo,
                baseRefName: "dev",
              }]),
          }),
        };
        const verifyLinked = () =>
          verifyStoppedRepair(run.runId, key, options, {
            ...repair,
            source: linkedQueue,
            inspectWorker: stopped,
          });
        await saveRecord(linked, options);
        await verifyLinked(); // Target advanced from oldTip to tip.
        linked.assignments[0].prAction!.action = "fix-implementer";
        await saveRecord(linked, options);
        await verifyLinked(); // An advanced base now needs repair ahead of the original fix.
        linked.assignments[0].prAction!.action = "repair-base";
        delete linked.assignments[0].prAction!.linkedIssues;
        await saveRecord(linked, options);
        await verifyLinked(); // A Director-created issue PR can have a verified link too.
        linked.assignments[0].prAction!.linkedIssues = [issueKey];
        await saveRecord(linked, options);
        livePr.draft = true;
        await verifyLinked();
        link.draft = true;
        linked.repairCheckouts!.find((item) => item.status === "consumed")!.draft = true;
        livePr.draft = false;
        await saveRecord(linked, options);
        await verifyLinked();
        linked.selectedIssueRefs = [];
        await saveRecord(linked, options);
        await assertRejects(verifyLinked, Error, "issue link is no longer current");
        linked.selectedIssueRefs = [issue];
        await saveRecord(linked, options);
        livePr = { ...livePr, headBranch: "other" };
        await assertRejects(verifyLinked);
        await saveRecord(authority.run, options);
        const queue = (input = proof, stopped = true, idle = true) =>
          githubQueueSource(
            run.runId,
            options,
            pullRequests,
            () =>
              Promise.resolve({ worker: stopped ? "stopped" : "running", worktree: "unchanged" }),
            true,
            (_pr, _tip, _record, _home, _run, _stopped, claimed, former, claimedHead) => {
              assertEquals(claimed, checkoutPath);
              observedHead = claimedHead;
              observedFormer = former;
              return Promise.resolve({
                activeAuthor: false,
                repairInProgress: false,
                repairAccess: "allowed",
              });
            },
            undefined,
            undefined,
            input,
            undefined,
            undefined,
            async (path, expectedDigest) => {
              // This fixture verifies Git and content independently of host lsof support.
              // checkoutIdle's real, fail-closed scan has its own tests.
              if (!idle) throw new Error("The checkout is not verified idle");
              assertEquals(path, checkoutPath);
              if (await worktreeFingerprint(path) !== expectedDigest) {
                throw new Error("The saved checkout changed");
              }
              return await git(path, ["rev-parse", "--verify", "HEAD^{commit}"]);
            },
          );
        assertEquals((await queue().inspect(repo, number)).activeAuthor, false);
        assertEquals(observedHead, head);
        await Deno.writeTextFile(runPaths(other.record.runId, options).state, "{broken");
        await assertRejects(() => queue().inspect(repo, number));
        await assertRejects(() => verifyStoppedRepair(run.runId, key, options, repair));
        await assertRejects(() => verifyDirectorRepair(run.runId, target, checkoutPath, options));
        await saveRecord(other.record, options);
        const wrongTarget = githubQueueSource(
          run.runId,
          options,
          { ...pullRequests, read: () => Promise.resolve({ ...currentPr, number: number + 1 }) },
        );
        await assertRejects(() => wrongTarget.inspect(repo, number));
        let liveReads = 0;
        const changingTarget = githubQueueSource(
          run.runId,
          options,
          {
            ...pullRequests,
            read: () =>
              Promise.resolve({
                ...currentPr,
                headBranch: ++liveReads === 1 ? "feature" : "changed",
              }),
          },
          () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
          true,
          () => Promise.resolve({ activeAuthor: false }),
        );
        await assertRejects(() => changingTarget.inspect(repo, number));
        const own = await readRun(run.runId, options);
        assert("record" in own);
        const beforeTransfer = structuredClone(own.record);
        own.record.assignments[0].prAction!.worktreeDigest = changedDigest;
        const timestamp = new Date().toISOString();
        own.record.transferIntents = [{
          id: crypto.randomUUID(),
          assignment: key,
          previousHandoffId: crypto.randomUUID(),
          nextHandoffId: handoffId,
          previousSession: SESSION_C,
          originalModel: "claude-opus-5-5",
          previousLabel: "Opus",
          workerLabel: "Terra",
          worktree: checkoutPath,
          pullRequest: number,
          branchHead: head,
          localBranch: `fix-pr/${number}`,
          baseCommit: oldTip,
          worktreeDigest: changedDigest,
          findingsDigest: changedDigest,
          checksDigest: changedDigest,
          pullRequestDigest: changedDigest,
          reviewer: "Astra",
          metadataDigest: changedDigest,
          capacitySourceRef: "fixture",
          capacityObservedAt: timestamp,
          capacityValidUntil: timestamp,
          status: "verified",
          recordedAt: timestamp,
        }];
        await saveRecord(own.record, options);
        assertEquals((await queue().inspect(repo, number)).activeAuthor, false);
        own.record.transferIntents[0].worktreeDigest = "9".repeat(64);
        await saveRecord(own.record, options);
        await assertRejects(() => queue().inspect(repo, number));
        await saveRecord(beforeTransfer, options);
        const unstarted = structuredClone(beforeTransfer);
        unstarted.assignments = [];
        unstarted.repairCheckouts = [{ ...consumed, status: "creating", baseTip: tip }];
        await saveRecord(unstarted, options);
        const creating = githubQueueSource(
          run.runId,
          options,
          pullRequests,
          () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
          true,
          (_pr, _tip, _record, _home, _run, _stopped, claimed) => {
            assertEquals(claimed, checkoutPath);
            return Promise.resolve({ activeAuthor: false });
          },
        );
        assertEquals((await creating.inspect(repo, number)).activeAuthor, false);
        await git(checkoutPath, ["branch", "-m", "different-branch"]);
        assertEquals((await creating.inspect(repo, number)).activeAuthor, true);
        await git(checkoutPath, ["branch", "-m", `fix-pr/${number}`]);
        await saveRecord(beforeTransfer, options);
        const completed = structuredClone(authority.assignment);
        completed.status = "completed";
        completed.endedReason = "Verified PR action result";
        completed.pullRequest!.verifiedHead = head;
        other.record.assignments = [completed];
        await saveRecord(other.record, options);
        assertEquals((await queue().inspect(repo, number)).activeAuthor, false);
        assertEquals(observedFormer, checkoutPath);
        assertEquals((await queue(proof, true, false).inspect(repo, number)).activeAuthor, true);
        other.record.assignments = [];
        await saveRecord(other.record, options);
        await assertRejects(() => queue({ ...proof, head: "f".repeat(40) }).inspect(repo, number));
        await assertRejects(() =>
          queue({ ...proof, digest: "f".repeat(64) }).inspect(repo, number)
        );
        await assertRejects(() =>
          queue({ ...proof, path: `${checkoutPath}-other` }).inspect(repo, number)
        );
        await assertRejects(() => queue(proof, false).inspect(repo, number));
        await git(checkoutPath, ["branch", "-m", "different-branch"]);
        await assertRejects(() => queue().inspect(repo, number));
        await assertRejects(() => verifyStoppedRepair(run.runId, key, options, repair));
        await assertRejects(() => verifyRepairCheckout(repo, number, checkoutPath, head, options));
        await git(checkoutPath, ["branch", "-m", `fix-pr/${number}`]);
        const otherHome = join(fx.root, "other-home");
        const otherRepo = join(otherHome, "WebJamApps", "web-jam-tools");
        await Deno.mkdir(otherRepo, { recursive: true });
        await git(otherRepo, ["init", "-b", "dev"]);
        const foreign = {
          ...options,
          env: (name: string) => name === "HOME" ? otherHome : options.env!(name),
        };
        await assertRejects(() => verifyStoppedRepair(run.runId, key, foreign, repair));
        await assertRejects(() => verifyRepairCheckout(repo, number, checkoutPath, head, foreign));
        await Deno.writeTextFile(join(checkoutPath, "new.txt"), "preserve this change\n");
        await assertRejects(() => queue().inspect(repo, number));
        await assertRejects(() => verifyStoppedRepair(run.runId, key, options, repair));
        assertEquals(
          await Deno.readTextFile(join(checkoutPath, "new.txt")),
          "preserve this change\n",
        );
        return;
      }
      let fingerprintReads = 0;
      const deps = {
        verifyWorktree: () => Promise.resolve(mode !== "invalid-worktree"),
        fingerprint: () => {
          if (mode === "unavailable-capacity") codex = [];
          return Promise.resolve(
            mode === "changed-fingerprint" ||
              (mode === "racing-fingerprint" && ++fingerprintReads > 1)
              ? changedDigest
              : digest,
          );
        },
        repair,
      };
      if (
        [
          "unavailable-capacity",
          "invalid-worktree",
          "changed-fingerprint",
          "racing-fingerprint",
          "changed-worker-model",
          "missing-spawn",
          "changed-effort",
          "running-turn",
        ]
          .includes(mode)
      ) {
        await assertRejects(() =>
          prepareNativeContinuation(run.runId, key, "Continue the repair.", options, deps)
        );
        const refused = await readRun(run.runId, options);
        assert("record" in refused);
        assertEquals(refused.record.assignments[0].continuation?.outcome?.status, "observed");
        assertEquals(refused.record.assignments[0].continuation?.outcome?.attempted, false);
        return;
      }
      if (
        !["initial", "saved-commit", "issue-scope", "target-after", "takeover"].includes(mode)
      ) {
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
      // Replay a pre-notice record. The parent still has the exact preparation, and the
      // worker has the same literal instruction. Neither history alone proves delivery.
      delete saved.record.assignments[0].continuation!.native!.noticeDigest;
      await saveRecord(saved.record, options);
      const legacy = {
        key: prepared.key,
        continuationId: prepared.continuationId,
        target: path,
        prompt: prepared.prompt,
      };
      await append(SESSION_A, [
        {
          type: "event_msg",
          payload: {
            type: "item_completed",
            thread_id: SESSION_A,
            item: {
              type: "CommandExecution",
              id: "legacy-prep",
              status: "completed",
              exit_code: 0,
              aggregated_output: JSON.stringify(legacy),
            },
          },
        },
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
      if (mode === "initial") {
        const parentText = await Deno.readTextFile(fx.sessionPath(SESSION_A));
        const workerText = await Deno.readTextFile(fx.sessionPath(SESSION_B));
        const rows = (text: string) => text.trimEnd().split("\n").map((line) => JSON.parse(line));
        const writeRows = (session: string, entries: unknown[]) =>
          Deno.writeTextFile(
            fx.sessionPath(session),
            entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
          );
        for (const problem of ["missing-output", "duplicate-output", "pending-call"] as const) {
          const events = rows(parentText);
          const index = events.findIndex((entry) => entry.payload?.call_id === "follow");
          const output = events.findIndex((entry) =>
            entry.payload?.type === "function_call_output" && entry.payload.call_id === "follow"
          );
          if (problem === "missing-output") events.splice(output, 1);
          if (problem === "duplicate-output") events.push(structuredClone(events[output]));
          if (problem === "pending-call") events[index].payload.status = "pending";
          await writeRows(SESSION_A, events);
          await assertRejects(() =>
            observeNativeContinuation(run.runId, key, prepared.continuationId, options, deps)
          );
        }
        await Deno.writeTextFile(fx.sessionPath(SESSION_A), parentText);
        for (
          const problem of ["duplicate-metadata", "wrong-recipient", "missing-content"] as const
        ) {
          const events = rows(workerText);
          const metadata = events.find((entry) =>
            entry.type === "inter_agent_communication_metadata"
          );
          const message = events.find((entry) => entry.payload?.type === "agent_message");
          if (problem === "duplicate-metadata") {
            events.splice(events.length - 1, 0, structuredClone(metadata));
          }
          if (problem === "wrong-recipient") message.payload.recipient = "/root/other";
          if (problem === "missing-content") delete message.payload.content;
          await writeRows(SESSION_B, events);
          await assertRejects(() =>
            observeNativeContinuation(run.runId, key, prepared.continuationId, options, deps)
          );
        }
        await Deno.writeTextFile(fx.sessionPath(SESSION_B), workerText);
        await assertRejects(() =>
          observeNativeContinuation(run.runId, key, prepared.continuationId, options, {
            ...deps,
            verifyWorktree: () => Promise.resolve(false),
          })
        );
        await assertRejects(() =>
          observeNativeContinuation(run.runId, key, prepared.continuationId, options, {
            ...deps,
            fingerprint: () => Promise.resolve("unreadable"),
          })
        );
        let reads = 0;
        await assertRejects(() =>
          observeNativeContinuation(run.runId, key, prepared.continuationId, options, {
            ...deps,
            fingerprint: () => Promise.resolve(++reads === 1 ? digest : changedDigest),
          })
        );
        const pending = await readRun(run.runId, options);
        assert("record" in pending);
        assertEquals(pending.record.assignments[0].continuation?.outcome, undefined);
      }
      if (mode === "takeover") {
        await fx.session(SESSION_C);
        await fx.invocation(SESSION_C, `resume ${run.runId}`);
        const takeover = fx.options(SESSION_C, codexReviewBudget());
        await directorCommand(["resume", run.runId], {
          director: takeover,
          queueSource: source,
          stoppedRepairDependencies: repair,
          verifyAgyWorktree: deps.verifyWorktree,
          fingerprint: deps.fingerprint,
          recoveryInspect: () => Promise.resolve({ worker: "stopped", worktree: "changed" }),
        });
        await assertRejects(() =>
          observeNativeContinuation(run.runId, key, prepared.continuationId, takeover, deps)
        );
        const held = await readRun(run.runId, takeover);
        assert("record" in held);
        assertEquals(held.record.recoveryHolds, []);
        assertEquals(held.record.assignments[0].continuation?.outcome?.status, "observed");
        assertEquals(held.record.assignments[0].worktreeDigest, digest);
        assertEquals(
          held.record.assignments[0].handoffs.at(-1)?.verifiedTarget?.coordinatorGeneration,
          1,
        );
        assertEquals(held.record.coordinator.generation, 2);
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
      let names: (string | undefined)[] = [];
      const observe = () =>
        observePrWorktree(run.runId, key, options, {
          pullRequests: {
            ...pullRequests,
            read: () =>
              Promise.resolve(
                names.length ? { ...currentPr, headBranch: names.shift() } : currentPr,
              ),
          },
          stopped: () => Promise.resolve(true),
          head: () => Promise.resolve(localHead),
          verify: () => Promise.resolve(digest),
        });
      for (const answers of [["renamed"], ["feature..bad", undefined], [undefined, "renamed"]]) {
        names = [...answers];
        await assertRejects(observe, Error, undefined, `${answers}`);
      }
      // One answer without the name is read again.
      names = [undefined];
      await observe();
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
