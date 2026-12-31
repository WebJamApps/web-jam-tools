import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { verifyAgyResume } from "../src/director/agy_resume_guard.ts";
import { verifyAndConsumeAgyPr } from "../src/director/agy_pr_guard.ts";
import { dispatchAgy, resumeAgy } from "../src/director/dispatch.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import { parseAgyClaudeUsage } from "../src/director/quota.ts";
import {
  claimAssignment,
  claimContinuation,
  recordAssignmentProgress,
  recordContinuationLaunch,
  recordOutcome,
  recordQuestion,
  resumeRun,
  startRun,
} from "../src/director/run.ts";
import { ownershipLockPath, readRun, saveRecord, withFileLock } from "../src/director/store.ts";
import { countTerminalLiveJobs } from "../src/director/terminal_capacity.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

Deno.test("agy wrapper launch guards reject held Claude models before consuming authority", async () => {
  for (const model of ["claude-sonnet-5-5", "claude-opus-5-5-high", "claude-sonnet-5-6-high", ""]) {
    assertEquals(await verifyAgyResume("run", "key", "continuation", "session", model, "/"), false);
    assertEquals(await verifyAndConsumeAgyPr("run", "key", "handoff", model, "prompt", "/"), false);
  }
});

Deno.test("agy Sonnet needs two fresh windows before dispatch and continuation", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    let windows: number[] = [];
    const director = fx.options(SESSION_A, {
      allowanceMinimums: { "agy-claude-gpt": 0.1, codex: 0.1 },
      readAllowanceBalances: () =>
        Promise.resolve({
          "agy-claude-gpt": windows,
          codex: [0.5],
          "agy-gemini": [0, 0],
          "claude-code": [0, 0],
        }),
    });
    const run = await startRun(EPIC_SCOPE, director);
    const request = {
      repository: "WebJamApps/web-jam-tools",
      number: 2355,
      skill: "work-issue" as const,
      worker: { tool: "agy" as const, model: "claude-sonnet-5-5-high", effort: "high" },
    };
    const readiness = {
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Sonnet"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    };
    const now = new Date("2026-12-23T01:00Z");
    let reset = "2026-12-24T01:00Z";
    let launches = 0;
    const options = {
      readiness,
      discover: discoverWithLabels(["Sonnet"]),
      beforeLaunch: () => Promise.resolve(),
      director,
      agyClaudeUsage: () =>
        Promise.resolve(parseAgyClaudeUsage({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [{
                name: "Claude and GPT models",
                buckets: windows.map((remaining_fraction, i) => ({
                  window: i === 0 ? "weekly" : "5h",
                  remaining_fraction,
                  reset_time: reset,
                })),
              }],
            },
          },
        }, now)),
      verifyWorktree: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve("a".repeat(64)),
      launch: () => {
        launches++;
        return Promise.resolve({
          evidence: {
            reportedModel: request.worker.model,
            sessionRef: "conversation-1",
            exitCode: 0,
          },
          turn: "finished" as const,
          worktree: fx.root,
        });
      },
    };
    for (const denied of [[], [0.5], [0, 0.5], [0.5, 0], [0.5, 0.05]]) {
      windows = denied;
      await assertRejects(() => dispatchAgy(run.runId, request, options));
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(saved.record.assignments.length, 0);
    }
    windows = [0.5, 0.5];
    reset = now.toISOString();
    await assertRejects(() => dispatchAgy(run.runId, request, options));
    assertEquals(launches, 0);
    reset = "2026-12-24T01:00Z";
    const claim = await dispatchAgy(run.runId, request, options);
    assertEquals(launches, 1);
    const before = await readRun(run.runId, director);
    assert("record" in before);
    assertEquals(before.record.assignments[0].handoffs[0].allowanceReservation?.allowances, [
      "agy-claude-gpt",
      "codex",
    ]);
    windows = [0.5, 0];
    await assertRejects(() => resumeAgy(run.runId, claim.key, "Continue", { director }));
    assertEquals(launches, 1);
    assertEquals(await readRun(run.runId, director), before);
    windows = [0.5, 0.5];
    await resumeAgy(run.runId, claim.key, "Continue", {
      ...options,
      verifySession: () => Promise.resolve(true),
      isIdle: () => Promise.resolve(true),
    });
    assertEquals(launches, 2);
  }));

Deno.test("agy resume guard binds coordinator, reservation, session, model and worktree", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9, 0.9], codex: [0.9, 0.9] }),
      allowanceMinimums: { "agy-gemini": 0.1, codex: 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, director);
    const request = {
      repository: "WebJamApps/web-jam-tools",
      number: 2355,
      skill: "work-issue" as const,
      worker: { tool: "agy" as const, model: "gemini-4-hydrogen-high", effort: "high" },
    };
    const readiness = {
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Hydrogen"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    };
    const result = await dispatchAgy(run.runId, request, {
      readiness,
      discover: discoverWithLabels(["Hydrogen"]),
      beforeLaunch: () => Promise.resolve(),
      director,
      verifyWorktree: () => Promise.resolve(true),
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: request.worker.model,
            sessionRef: "conversation-1",
            exitCode: 0,
          },
          turn: "finished",
          worktree: fx.root,
        }),
    });
    const transcript = join(fx.root, "transcript.jsonl");
    const records = join(fx.root, "hook.jsonl");
    await Deno.writeTextFile(transcript, "{}\n");
    const entry = {
      conversationId: "conversation-1",
      modelName: request.worker.model,
      transcriptPath: transcript,
    };
    await Deno.writeTextFile(records, JSON.stringify(entry) + "\n");
    fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = records;
    const beforeClaim = await readRun(run.runId, director);
    for (const count of [0, 1, 12]) {
      await assertRejects(
        () =>
          claimContinuation(run.runId, result.key, {
            ...director,
            readTerminalOrigin: () => Promise.resolve(undefined),
            readExternalJobs: () =>
              Promise.resolve(Array.from({ length: count }, (_, i) => ({ id: `possible-${i}` }))),
          }),
        Error,
        "Terminal origin",
      );
      assertEquals(await readRun(run.runId, director), beforeClaim);
    }
    const claim = await claimContinuation(run.runId, result.key, director);
    const check = (id: string, session: string, model: string, cwd: string) =>
      verifyAgyResume(run.runId, result.key, id, session, model, cwd, director);
    const savedOrigin = await readRun(run.runId, director);
    assert("record" in savedOrigin);
    for (
      const readTerminalOrigin of [
        () => Promise.resolve({ kind: "session" as const, id: "session:elsewhere" }),
        () => Promise.reject(new Error("private failure")),
      ]
    ) {
      assertEquals(
        await verifyAgyResume(
          run.runId,
          result.key,
          claim.continuationId,
          "conversation-1",
          request.worker.model,
          fx.root,
          { ...director, readTerminalOrigin, recordLaunchState: true },
        ),
        false,
      );
      assertEquals(await readRun(run.runId, director), savedOrigin);
    }
    const legacy = structuredClone(savedOrigin.record);
    delete legacy.assignments[0].continuation!.terminalOrigin;
    await saveRecord(legacy, director);
    const count = await countTerminalLiveJobs({
      currentTerminal: await director.readTerminalOrigin!(),
      coordinatorSessionId: SESSION_A,
      runs: [legacy],
      nativeListing: { "/root": "running" },
    });
    assertEquals(count.jobs.length, 0);
    assertEquals(count.uncertainJobs.length, 1);
    const uncertain = structuredClone(legacy);
    uncertain.assignments[0].continuation!.outcome = {
      status: "uncertain",
      recordedAt: new Date().toISOString(),
      reason: "No delivery evidence",
      attempted: true,
    };
    const afterUnknownOutcome = await countTerminalLiveJobs({
      currentTerminal: await director.readTerminalOrigin!(),
      coordinatorSessionId: SESSION_A,
      runs: [uncertain],
      nativeListing: { "/root": "running" },
    });
    assertEquals(afterUnknownOutcome.jobs.length, 0);
    assertEquals(afterUnknownOutcome.uncertainJobs.length, 1);
    assertEquals(
      await check(claim.continuationId, "conversation-1", request.worker.model, fx.root),
      false,
    );
    const held = await readRun(run.runId, director);
    assert("record" in held);
    assertEquals(held.record, legacy);
    await saveRecord(savedOrigin.record, director);
    assertEquals(
      await check(claim.continuationId, "conversation-1", request.worker.model, fx.root),
      true,
    );
    assertEquals(await check("other", "conversation-1", request.worker.model, fx.root), false);
    assertEquals(await check(claim.continuationId, "other", request.worker.model, fx.root), false);
    assertEquals(
      await check(claim.continuationId, "conversation-1", "gemini-4-neon-high", fx.root),
      false,
    );
    await Deno.writeTextFile(
      records,
      JSON.stringify({ ...entry, transcriptPath: join(fx.root, "other") }) + "\n",
      { append: true },
    );
    assertEquals(
      await check(claim.continuationId, "conversation-1", request.worker.model, fx.root),
      false,
    );
  }));

Deno.test("agy resume guard enforces nested route, single-use token, refusal receipts, replay rejection and unrelated worker isolation", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9, 0.9], codex: [0.9, 0.9] }),
      allowanceMinimums: { "agy-gemini": 0.1, codex: 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, director);
    const model = "gemini-4-neon-high";
    const worktree = join(fx.root, "wt-2355");
    const otherCheckout = join(fx.root, "wt-other");
    await Deno.mkdir(worktree, { recursive: true });
    await Deno.mkdir(otherCheckout, { recursive: true });
    const digest = "a".repeat(64);
    const readiness = {
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Neon"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    };
    const result = await dispatchAgy(
      run.runId,
      {
        repository: "WebJamApps/web-jam-tools",
        number: 2355,
        skill: "work-issue",
        worker: { tool: "agy", model, effort: "high" },
      },
      {
        readiness,
        discover: discoverWithLabels(["Neon"]),
        beforeLaunch: () => Promise.resolve(),
        director,
        verifyWorktree: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(digest),
        launch: () =>
          Promise.resolve({
            evidence: { reportedModel: model, sessionRef: "conv-neon-1", exitCode: 0 },
            turn: "finished",
            worktree,
          }),
      },
    );
    const transcript = join(fx.root, "transcript.jsonl");
    const records = join(fx.root, "hook.jsonl");
    await Deno.writeTextFile(
      transcript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        step_index: 2,
        content: "Paused",
      }) + "\n",
    );
    await Deno.writeTextFile(
      records,
      JSON.stringify({
        conversationId: "conv-neon-1",
        modelName: model,
        transcriptPath: transcript,
        cwd: worktree,
      }) + "\n",
    );
    fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = records;

    const [wrapperScript, directorScript, denoConfig] = await Promise.all([
      Deno.realPath(fromFileUrl(new URL("../scripts/handle-agy-tasks.sh", import.meta.url))),
      Deno.realPath(fromFileUrl(new URL("../scripts/director.ts", import.meta.url))),
      Deno.realPath(fromFileUrl(new URL("../deno.json", import.meta.url))),
    ]);
    const validChain = (continuationId: string) => [
      {
        pid: 300,
        parent: 200,
        name: "bash",
        exe: "/usr/bin/bash",
        scriptPath: wrapperScript,
        wrapperMode: "--director-resume",
        wrapperBinding: { runId: run.runId, key: result.key, continuationId },
      },
      {
        pid: 200,
        parent: 150,
        name: "deno",
        startTime: "777",
        exe: "/usr/bin/deno",
        denoCommand: "run" as const,
        scriptPath: directorScript,
        directorSubcommand: "resume-agy",
      },
      {
        pid: 150,
        parent: 120,
        name: "deno",
        exe: "/usr/bin/deno",
        denoCommand: "task" as const,
        denoTaskConfig: denoConfig,
        denoTaskName: "director",
      },
      { pid: 120, parent: 100, name: "bash", exe: "/usr/bin/bash" },
      { pid: 100, parent: 1, name: "codex", exe: "/usr/bin/codex" },
    ];

    const prompt = "Continue working on tests";
    const token = "1".repeat(64);
    const claim = await claimContinuation(run.runId, result.key, director);
    await recordContinuationLaunch(
      run.runId,
      result.key,
      claim.continuationId,
      {
        tool: "agy",
        state: "reserved",
        launcherPid: 200,
        launcherStartTime: "777",
        tokenDigest: await invocationDigest(token),
        promptDigest: await invocationDigest(prompt),
        worktree,
        worktreeDigest: digest,
      },
      director,
    );

    // 1. Unrelated caller (wrong chain) fails closed WITHOUT mutating launch state.
    await assertRejects(() =>
      verifyAgyResume(run.runId, result.key, claim.continuationId, "conv-neon-1", model, worktree, {
        ...director,
        prompt,
        launchToken: token,
        enforceNestedRoute: true,
        recordLaunchState: true,
        readProcessChain: () => Promise.resolve([{ pid: 300, parent: 1, name: "bash" }]),
        fingerprint: () => Promise.resolve(digest),
      })
    );
    let saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.assignments[0].continuation?.launch?.state, "reserved");

    // 2. Wrong token or wrong prompt fails closed WITHOUT mutating state.
    assertEquals(
      await verifyAgyResume(
        run.runId,
        result.key,
        claim.continuationId,
        "conv-neon-1",
        model,
        worktree,
        {
          ...director,
          prompt,
          launchToken: "2".repeat(64),
          enforceNestedRoute: true,
          recordLaunchState: true,
          readProcessChain: () => Promise.resolve(validChain(claim.continuationId)),
          fingerprint: () => Promise.resolve(digest),
        },
      ),
      false,
    );
    assertEquals(
      await verifyAgyResume(
        run.runId,
        result.key,
        claim.continuationId,
        "conv-neon-1",
        model,
        worktree,
        {
          ...director,
          prompt: "tampered prompt",
          launchToken: token,
          enforceNestedRoute: true,
          recordLaunchState: true,
          readProcessChain: () => Promise.resolve(validChain(claim.continuationId)),
          fingerprint: () => Promise.resolve(digest),
        },
      ),
      false,
    );
    saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.assignments[0].continuation?.launch?.state, "reserved");

    // Change or lose the origin while the delivery decision waits for the ownership lock.
    for (const changed of ["other", "unreadable"] as const) {
      let state: "original" | "other" | "unreadable" = "original";
      let ready!: () => void;
      const checked = new Promise<void>((resolve) => ready = resolve);
      let delivery!: Promise<boolean>;
      await withFileLock(ownershipLockPath(director), async () => {
        delivery = verifyAgyResume(
          run.runId,
          result.key,
          claim.continuationId,
          "conv-neon-1",
          model,
          worktree,
          {
            ...director,
            prompt,
            launchToken: token,
            enforceNestedRoute: true,
            recordLaunchState: true,
            readProcessChain: () => Promise.resolve(validChain(claim.continuationId)),
            readAgyProcesses: () => Promise.resolve([]),
            readTerminalOrigin: () =>
              state === "unreadable"
                ? Promise.reject(new Error("private fixture"))
                : Promise.resolve({
                  kind: "session",
                  id: `session:${state === "original" ? "fixture" : "other"}`,
                }),
            fingerprint: () => Promise.resolve(digest),
            verifySession: () => {
              ready();
              return Promise.resolve(true);
            },
          },
        );
        await Promise.race([
          checked,
          delivery.then(() => {
            throw new Error("Delivery stopped before the session check");
          }),
        ]);
        state = changed;
      }, director);
      assertEquals(await delivery, false);
      const held = await readRun(run.runId, director);
      assert("record" in held);
      assertEquals(held.record.assignments[0].continuation?.launch?.state, "reserved");
    }

    // 3. Eligible nested invocation with an UNRELATED running agy worker in another checkout succeeds
    //    and atomically records "delivering".
    assertEquals(
      await verifyAgyResume(
        run.runId,
        result.key,
        claim.continuationId,
        "conv-neon-1",
        model,
        worktree,
        {
          ...director,
          prompt,
          launchToken: token,
          enforceNestedRoute: true,
          recordLaunchState: true,
          readProcessChain: () => Promise.resolve(validChain(claim.continuationId)),
          readAgyProcesses: () =>
            Promise.resolve([{ pid: 9001, cwd: otherCheckout, conversationId: "conv-other" }]),
          fingerprint: () => Promise.resolve(digest),
        },
      ),
      true,
    );
    saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.assignments[0].continuation?.launch?.state, "delivering");

    // 4. Replaying the already-delivering reservation is rejected!
    assertEquals(
      await verifyAgyResume(
        run.runId,
        result.key,
        claim.continuationId,
        "conv-neon-1",
        model,
        worktree,
        {
          ...director,
          prompt,
          launchToken: token,
          enforceNestedRoute: true,
          recordLaunchState: true,
          readProcessChain: () => Promise.resolve(validChain(claim.continuationId)),
          readAgyProcesses: () => Promise.resolve([]),
          fingerprint: () => Promise.resolve(digest),
        },
      ),
      false,
    );

    // 5. Busy checkout records a durable pre-delivery refusal ("worker-busy") on a fresh attempt.
    await fx.invocation(SESSION_A, "work on epic 99");
    const run2 = await startRun(
      { kind: "epic", repository: "WebJamApps/web-jam-back", epic: 99, goal: "Busy check" },
      director,
    );
    const r2 = await claimAssignment(
      run2.runId,
      {
        repository: "WebJamApps/web-jam-back",
        number: 2356,
        skill: "work-issue",
        worker: { tool: "agy", model, effort: "high" },
      },
      director,
    );
    await recordOutcome(
      run2.runId,
      r2.key,
      r2.handoffId,
      {
        reportedModel: model,
        sessionRef: "conv-neon-2",
        observedEffort: "high",
        turnStatus: "finished",
      },
      director,
    );
    await recordAssignmentProgress(
      run2.runId,
      r2.key,
      r2.handoffId,
      { worktree, worktreeDigest: digest },
      director,
    );
    await Deno.writeTextFile(
      records,
      JSON.stringify({
        conversationId: "conv-neon-2",
        modelName: model,
        transcriptPath: transcript,
        cwd: worktree,
      }) + "\n",
      { append: true },
    );
    const claim2 = await claimContinuation(run2.runId, r2.key, director);
    const token2 = "3".repeat(64);
    await recordContinuationLaunch(
      run2.runId,
      r2.key,
      claim2.continuationId,
      {
        tool: "agy",
        state: "reserved",
        launcherPid: 200,
        launcherStartTime: "777",
        tokenDigest: await invocationDigest(token2),
        promptDigest: await invocationDigest(prompt),
        worktree,
        worktreeDigest: digest,
      },
      director,
    );
    const chain2 = validChain(claim2.continuationId).map((p, i) =>
      i === 0
        ? {
          ...p,
          wrapperBinding: { runId: run2.runId, key: r2.key, continuationId: claim2.continuationId },
        }
        : p
    );
    assertEquals(
      await verifyAgyResume(
        run2.runId,
        r2.key,
        claim2.continuationId,
        "conv-neon-2",
        model,
        worktree,
        {
          ...director,
          prompt,
          launchToken: token2,
          enforceNestedRoute: true,
          recordLaunchState: true,
          readProcessChain: () => Promise.resolve(chain2),
          readAgyProcesses: () =>
            Promise.resolve([{ pid: 9002, cwd: worktree, conversationId: "conv-neon-2" }]),
          fingerprint: () => Promise.resolve(digest),
        },
      ),
      false,
    );
    const saved2 = await readRun(run2.runId, director);
    assert("record" in saved2);
    assertEquals(saved2.record.assignments[0].continuation?.launch?.state, "refused");
    assertEquals(saved2.record.assignments[0].continuation?.launch?.refusalCode, "worker-busy");

    // 6. Changed owner (SESSION_B took over) refuses stale coordinator's attempt without mutating.
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run2.runId}`);
    await resumeRun(run2.runId, fx.options(SESSION_B));
    assertEquals(
      await verifyAgyResume(
        run2.runId,
        r2.key,
        claim2.continuationId,
        "conv-neon-2",
        model,
        worktree,
        {
          ...director,
          prompt,
          launchToken: token2,
          enforceNestedRoute: true,
          recordLaunchState: true,
          readProcessChain: () => Promise.resolve(chain2),
          readAgyProcesses: () => Promise.resolve([]),
          fingerprint: () => Promise.resolve(digest),
        },
      ),
      false,
    );

    // 7. Blocking question recorded on run2.
    await recordQuestion(
      run2.runId,
      {
        id: crypto.randomUUID(),
        text: "Need operator input",
        from: "agy conv-neon-2",
        assignment: r2.key,
        askedAt: new Date().toISOString(),
      },
      fx.options(SESSION_B),
    );
  }));

for (const kind of ["assignment", "allowance"] as const) {
  Deno.test(`agy resume guard rechecks ${kind} blocking question under lock during verifySession with zero provider calls`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const director = fx.options(SESSION_A, {
        readAllowanceBalances: () =>
          Promise.resolve({ "agy-gemini": [0.9, 0.9], codex: [0.9, 0.9] }),
        allowanceMinimums: { "agy-gemini": 0.1, codex: 0.1 },
      });
      const model = "gemini-4-neon-high";
      const worktree = join(fx.root, `wt-q-${kind}`);
      await Deno.mkdir(worktree, { recursive: true });
      const digest = "a".repeat(64);
      const transcript = join(fx.root, `transcript-q-${kind}.jsonl`);
      await Deno.writeTextFile(
        transcript,
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          status: "DONE",
          step_index: 2,
          content: "Paused",
        }) + "\n",
      );
      const records = join(fx.root, `hook-q-${kind}.jsonl`);
      await Deno.writeTextFile(
        records,
        JSON.stringify({
          conversationId: "conv-neon-q",
          modelName: model,
          transcriptPath: transcript,
          cwd: worktree,
        }) + "\n",
      );
      fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = records;

      const [wrapperScript, directorScript, denoConfig] = await Promise.all([
        Deno.realPath(fromFileUrl(new URL("../scripts/handle-agy-tasks.sh", import.meta.url))),
        Deno.realPath(fromFileUrl(new URL("../scripts/director.ts", import.meta.url))),
        Deno.realPath(fromFileUrl(new URL("../deno.json", import.meta.url))),
      ]);
      const qRun = await startRun(EPIC_SCOPE, director);
      const qClaim = await claimAssignment(
        qRun.runId,
        {
          repository: "WebJamApps/web-jam-tools",
          number: 2360,
          skill: "work-issue",
          worker: { tool: "agy", model, effort: "high" },
        },
        director,
      );
      await recordOutcome(
        qRun.runId,
        qClaim.key,
        qClaim.handoffId,
        {
          reportedModel: model,
          sessionRef: "conv-neon-q",
          observedEffort: "high",
          turnStatus: "finished",
        },
        director,
      );
      await recordAssignmentProgress(
        qRun.runId,
        qClaim.key,
        qClaim.handoffId,
        { worktree, worktreeDigest: digest },
        director,
      );

      let providerCalls = 0;
      let verifySessionCalled = false;
      const resumed = await resumeAgy(qRun.runId, qClaim.key, "Continue working on tests", {
        director,
        requireReceipt: true,
        capacity: () => Promise.resolve("available"),
        verifyWorktree: () => Promise.resolve(true),
        verifySession: () => Promise.resolve(true),
        isIdle: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(digest),
        realPath: (p) => Promise.resolve(String(p)),
        launch: async (input) => {
          const reservedRun = await readRun(qRun.runId, director);
          assert("record" in reservedRun);
          const reservedLaunch = reservedRun.record.assignments[0].continuation!.launch!;
          const qChain = [
            {
              pid: 300,
              parent: reservedLaunch.launcherPid!,
              name: "bash",
              exe: "/usr/bin/bash",
              scriptPath: wrapperScript,
              wrapperMode: "--director-resume",
              wrapperBinding: {
                runId: qRun.runId,
                key: qClaim.key,
                continuationId: input.continuationId,
              },
            },
            {
              pid: reservedLaunch.launcherPid!,
              parent: 150,
              name: "deno",
              startTime: reservedLaunch.launcherStartTime!,
              exe: "/usr/bin/deno",
              denoCommand: "run" as const,
              scriptPath: directorScript,
              directorSubcommand: "resume-agy",
            },
            {
              pid: 150,
              parent: 120,
              name: "deno",
              exe: "/usr/bin/deno",
              denoCommand: "task" as const,
              denoTaskConfig: denoConfig,
              denoTaskName: "director",
            },
            { pid: 120, parent: 100, name: "bash", exe: "/usr/bin/bash" },
            { pid: 100, parent: 1, name: "codex", exe: "/usr/bin/codex" },
          ];
          const allowed = await verifyAgyResume(
            qRun.runId,
            qClaim.key,
            input.continuationId,
            "conv-neon-q",
            model,
            worktree,
            {
              ...director,
              prompt: input.prompt,
              launchToken: input.launchToken,
              enforceNestedRoute: true,
              recordLaunchState: true,
              readProcessChain: () => Promise.resolve(qChain),
              isIdle: () => Promise.resolve(true),
              fingerprint: () => Promise.resolve(digest),
              verifySession: async () => {
                verifySessionCalled = true;
                await recordQuestion(
                  qRun.runId,
                  {
                    id: crypto.randomUUID(),
                    text: `Blocking ${kind} question arrived during verifySession`,
                    from: "coordinator",
                    ...(kind === "assignment"
                      ? { assignment: qClaim.key }
                      : { allowance: "agy-gemini" as const }),
                    askedAt: new Date().toISOString(),
                  },
                  director,
                );
                return true;
              },
            },
          );
          assertEquals(allowed, false);
          if (allowed) providerCalls++;
          return { evidence: { exitCode: 1 }, turn: "unknown" as const };
        },
      });
      assertEquals(verifySessionCalled, true);
      assertEquals(resumed.turn, "unknown");
      assertEquals(providerCalls, 0);
      const qSaved = await readRun(qRun.runId, director);
      assert("record" in qSaved);
      assertEquals(qSaved.record.assignments[0].continuation?.launch?.state, "refused");
      assertEquals(
        qSaved.record.assignments[0].continuation?.launch?.refusalCode,
        "blocking-question",
      );
    }));
}
