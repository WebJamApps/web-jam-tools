import { emptyHistory } from "./fixtures/agent_messages.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { invocationDigest } from "../src/director/invocation.ts";
import {
  addHandoffIntent,
  newRunRecord,
  recordHandoffOutcome,
  setAssignmentProgress,
  takeOver,
} from "../src/director/record.ts";
import { runPaths, saveRecord } from "../src/director/store.ts";
import {
  type DirectorBoundRepairTarget,
  resolveTargetCli,
} from "../scripts/resolve-fix-pr-target.ts";

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await new Deno.Command("git", {
    args,
    cwd,
    env: {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(result.stderr)}`);
  }
  return new TextDecoder().decode(result.stdout).trim();
}

async function createDisposableRepairRepo(root: string, repo = "Owner/Repo"): Promise<{
  origin: string;
  checkout: string;
  baseSha: string;
  headSha: string;
}> {
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const checkout = join(root, "tree");
  await Deno.mkdir(origin, { recursive: true });
  await git(origin, ["init", "--bare", "--initial-branch=dev"]);
  await Deno.mkdir(seed, { recursive: true });
  await git(seed, ["init", "--initial-branch=dev"]);
  await Deno.writeTextFile(join(seed, "README.md"), "base\n");
  await git(seed, ["add", "README.md"]);
  await git(seed, ["commit", "-m", "base"]);
  const baseSha = await git(seed, ["rev-parse", "HEAD"]);
  await git(seed, ["remote", "add", "origin", origin]);
  await git(seed, ["push", "origin", "dev"]);
  await git(seed, ["checkout", "-b", "feature"]);
  await Deno.writeTextFile(join(seed, "feature.txt"), "pr change\n");
  await git(seed, ["add", "feature.txt"]);
  await git(seed, ["commit", "-m", "feature"]);
  const headSha = await git(seed, ["rev-parse", "HEAD"]);
  await git(seed, ["push", "origin", "feature"]);
  await git(root, ["clone", origin, checkout]);
  await git(checkout, ["checkout", "-b", "fix-pr/12", "origin/feature"]);
  // Point push URL at GitHub Owner/Repo while keeping fetch URL pointed at the disposable bare origin.
  await git(checkout, ["remote", "set-url", "--push", "origin", `https://github.com/${repo}.git`]);
  return { origin, checkout, baseSha, headSha };
}

Deno.test("the production repair resolver permissions admit a verified checkout and reject a wrong handoff", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-cli-" });
  try {
    const repo = Deno.cwd(),
      home = join(root, "home"),
      codex = join(root, "codex-home"),
      bin = join(root, "bin");
    emptyHistory(home);
    const stateDir = join(home, ".local/state/web-jam-tools/director"),
      sessions = join(codex, "sessions/2026/12/18");
    await Promise.all([sessions, bin].map((path) => Deno.mkdir(path, { recursive: true })));
    const { checkout: tree, baseSha, headSha } = await createDisposableRepairRepo(root);
    const coordinator = "aaaaaaaa-1111-4111-8111-111111111111",
      worker = "bbbbbbbb-2222-4222-8222-222222222222";
    const runId = "20261218T000000Z-12345678", stamp = "2026-12-18T00:00:00Z";
    for (
      const [id, model, source] of [[coordinator, "gpt-6.3-astra", "cli"], [
        worker,
        "gpt-6.1-terra",
        "exec",
      ]]
    ) {
      const rows = [
        {
          type: "session_meta",
          payload: { id, source, originator: source === "cli" ? "codex-tui" : "codex_exec" },
        },
        { type: "turn_context", payload: { model } },
      ];
      if (id === coordinator) {
        rows.push({
          type: "response_item",
          timestamp: stamp,
          payload: {
            type: "message",
            role: "user",
            id: "human",
            internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
            content: [{ type: "input_text", text: "$director urgent issues Owner/Repo" }],
          },
        } as never);
      }
      await Deno.writeTextFile(
        join(sessions, `rollout-${id}.jsonl`),
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
    }
    let record = newRunRecord({
      runId,
      scope: { kind: "urgent", repository: "Owner/Repo", goal: "repair" },
      coordinator: {
        sessionId: coordinator,
        author: "Codex — GPT-6.3 Astra",
        invocation: {
          messageId: "human",
          timestamp: stamp,
          digest: await invocationDigest("$director urgent issues Owner/Repo"),
        },
      },
      now: stamp,
    });
    record = addHandoffIntent(
      record,
      {
        repository: "Owner/Repo",
        number: 11,
        skill: "fix-pr",
        worker: { tool: "codex", model: "gpt-6.1-terra" },
      },
      "handoff",
      stamp,
    );
    record = recordHandoffOutcome(record, "Owner/Repo#11", "handoff", {
      reportedModel: "gpt-6.1-terra",
      sessionRef: worker,
    }, stamp);
    record = setAssignmentProgress(record, "Owner/Repo#11", "handoff", {
      worktree: tree,
      pullRequest: { number: 12 },
    });
    await saveRecord(record, { stateDir });
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh\nprintf '%s\\n' '${
        JSON.stringify({
          number: 12,
          state: "OPEN",
          headRefName: "feature",
          headRefOid: headSha,
          baseRefName: "dev",
          baseRefOid: baseSha,
          headRepository: { nameWithOwner: "Owner/Repo" },
          isCrossRepository: false,
        })
      }'\n`,
      { mode: 0o755 },
    );
    const fakeCodex = join(root, "codex");
    await Deno.symlink(await Deno.realPath(Deno.execPath()), fakeCodex);
    const fakeWorker = join(root, "fake-worker");
    await Deno.symlink(await Deno.realPath(Deno.execPath()), fakeWorker);
    const args = [
      "--director-run",
      runId,
      "--assignment",
      "Owner/Repo#11",
      "--handoff",
      "handoff",
      "--target",
      "Owner/Repo#12",
      "--repo-dir",
      tree,
    ];
    const configPath = join(root, "config.json"), resultPath = join(root, "result.json");
    await Deno.writeTextFile(
      configPath,
      JSON.stringify({
        repo,
        deno: await Deno.realPath(Deno.execPath()),
        worker: fakeWorker,
        workerScript: join(repo, "test/support/director_cli_worker.ts"),
        commands: [{ args }, { args: args.map((arg) => arg === "handoff" ? "wrong" : arg) }, {
          args,
          intermediate: true,
        }],
        env: {
          HOME: home,
          CODEX_HOME: codex,
          CODEX_THREAD_ID: coordinator,
          PATH: `${bin}:${Deno.env.get("PATH")}`,
          DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
        },
      }),
    );
    const launched = await new Deno.Command("bash", {
      args: [
        "-c",
        '"$1" run -A "$2" "$3" "$4" > /dev/null 2>&1 < /dev/null &',
        "fixture",
        fakeCodex,
        join(repo, "test/support/director_cli_parent.ts"),
        configPath,
        resultPath,
      ],
      stdout: "null",
      stderr: "null",
    }).output();
    assertEquals(launched.code, 0);
    let result = "";
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        result = await Deno.readTextFile(resultPath);
        break;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!result) throw new Error("The isolated CLI fixture did not finish");
    const [allowed, denied, inherited] = JSON.parse(result);
    assertEquals(allowed.code, 0, allowed.stderr);
    const parsed = JSON.parse(allowed.stdout) as DirectorBoundRepairTarget;
    assertEquals(parsed.number, 12);
    assertEquals(parsed.branch, "feature");
    assertEquals(parsed.director.runId, runId);
    assertEquals(parsed.director.coordinatorSession, coordinator);
    assertEquals(parsed.director.coordinatorGeneration, 1);
    assertEquals(parsed.director.workerSession, worker);
    assertEquals(parsed.director.head, headSha);
    assertEquals(parsed.director.baseTip, baseSha);
    assertEquals(parsed.director.localHead, headSha);
    assertEquals(denied.code, 1);
    assertStringIncludes(denied.stderr, "handoff");
    assertEquals(inherited.code, 1);
    assertStringIncludes(inherited.stderr, "not a direct Codex invocation");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("director:resolve-repair enforces observation, live refs, TOCTOU, cross-run claims, indeterminate failures and separate standalone controls", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-resolve-cases-" });
  try {
    const home = join(root, "home"),
      codex = join(root, "codex"),
      stateDir = join(root, "state"),
      sessions = join(codex, "sessions/2026/12/20");
    await Deno.mkdir(sessions, { recursive: true });
    emptyHistory(home);
    const { origin, checkout, baseSha, headSha } = await createDisposableRepairRepo(
      root,
      "WebJamApps/web-jam-tools",
    );
    const coordA = "aaaaaaaa-1111-4111-8111-111111111111",
      coordB = "cccccccc-3333-4333-8333-333333333333",
      workerId = "bbbbbbbb-2222-4222-8222-222222222222",
      runId = "20261220T000000Z-12345678",
      handoffId = "dddddddd-4444-4444-8444-444444444444",
      stamp = "2026-12-20T00:00:00Z";
    const callText = "$director prs WebJamApps/web-jam-tools";
    const writeCodexSession = async (id: string, model: string, source: string, text?: string) => {
      const rows: unknown[] = [
        {
          type: "session_meta",
          payload: { id, source, originator: source === "cli" ? "codex-tui" : "codex_exec" },
        },
        { type: "turn_context", payload: { model, effort: "high" } },
      ];
      if (text) {
        rows.push({
          type: "response_item",
          timestamp: stamp,
          payload: {
            type: "message",
            role: "user",
            id: `msg-${id}`,
            internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
            content: [{ type: "input_text", text }],
          },
        });
      }
      await Deno.writeTextFile(
        join(sessions, `rollout-${id}.jsonl`),
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
    };
    await writeCodexSession(coordA, "gpt-6.3-astra", "cli", callText);
    await writeCodexSession(coordB, "gpt-6.3-astra", "cli", "$director resume");
    await writeCodexSession(workerId, "gpt-6.1-terra", "exec");

    const vars: Record<string, string> = {
      HOME: home,
      CODEX_HOME: codex,
      CODEX_THREAD_ID: coordA,
    };
    const directorOptions = {
      stateDir,
      env: (name: string) => vars[name],
      readCallerAncestry: () => Promise.resolve(["codex"]),
      readRoster: () => Promise.resolve(["GPT-6.3 Astra", "GPT-6.1 Terra"]),
    };
    const pr = {
      number: 12,
      state: "OPEN",
      headRefName: "feature",
      headRefOid: headSha,
      baseRefName: "dev",
      baseRefOid: baseSha,
      headRepository: { nameWithOwner: "WebJamApps/web-jam-tools" },
      isCrossRepository: false,
    };
    let currentPr = { ...pr };
    let comparePayload: unknown = {
      base_commit: { sha: baseSha },
      merge_base_commit: { sha: baseSha },
      status: "ahead",
    };
    const runGh = (ghArgs: string[]) => {
      if (ghArgs[0] === "api") {
        return Promise.resolve({ code: 0, stdout: JSON.stringify(comparePayload) });
      }
      return Promise.resolve({ code: 0, stdout: JSON.stringify(currentPr) });
    };
    const baseRecord = newRunRecord({
      runId,
      scope: { kind: "prs", repository: "WebJamApps/web-jam-tools", goal: "PRs" },
      coordinator: {
        sessionId: coordA,
        author: "Codex — GPT-6.3 Astra",
        invocation: {
          messageId: `msg-${coordA}`,
          timestamp: stamp,
          digest: await invocationDigest(callText),
        },
      },
      now: stamp,
    });
    const intended = addHandoffIntent(
      baseRecord,
      {
        repository: "WebJamApps/web-jam-tools",
        number: 12,
        targetKind: "pr",
        skill: "fix-pr",
        pullRequest: { number: 12 },
        prAction: {
          head: headSha,
          baseBranch: "dev",
          baseTip: baseSha,
          promptDigest: "e".repeat(64),
          worktree: checkout,
          worktreeDigest: "f".repeat(64),
          action: "fix-small",
          reviewer: "Astra",
        },
        worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
      },
      handoffId,
      stamp,
    );
    await saveRecord(intended, { stateDir });

    const args = [
      "--director-run",
      runId,
      "--assignment",
      "pr:WebJamApps/web-jam-tools#12",
      "--handoff",
      handoffId,
      "--target",
      "WebJamApps/web-jam-tools#12",
      "--repo-dir",
      checkout,
    ];

    // 1. Worker arrived BEFORE observation -> MUST refuse.
    const beforeObserve = await resolveTargetCli(args, { directorOptions, runGh });
    assertEquals(beforeObserve.ok, false);

    // 2. Observe worker -> permitted case succeeds and binds all fields.
    const dispatched = recordHandoffOutcome(
      intended,
      "pr:WebJamApps/web-jam-tools#12",
      handoffId,
      { reportedModel: "gpt-6.1-terra", sessionRef: workerId, observedEffort: "high" },
      stamp,
    );
    await saveRecord(dispatched, { stateDir });
    const ok = await resolveTargetCli(args, { directorOptions, runGh });
    assert(ok.ok, ok.ok ? "" : ok.reason);
    assert("director" in ok.target);
    assertEquals(ok.target.director.coordinatorGeneration, 1);
    assertEquals(ok.target.director.workerSession, workerId);
    assertEquals(ok.target.director.head, headSha);
    assertEquals(ok.target.director.baseTip, baseSha);

    // 3. Stale reportedBase proven strict ancestor of live baseTip succeeds; unrelated history fails closed.
    const olderBase = "1".repeat(40);
    currentPr = { ...pr, baseRefOid: olderBase };
    comparePayload = {
      base_commit: { sha: olderBase },
      merge_base_commit: { sha: olderBase },
      status: "ahead",
    };
    const staleBaseOk = await resolveTargetCli(args, { directorOptions, runGh });
    assert(staleBaseOk.ok, staleBaseOk.ok ? "" : staleBaseOk.reason);
    comparePayload = {
      base_commit: { sha: olderBase },
      merge_base_commit: { sha: "2".repeat(40) },
      status: "diverged",
    };
    const unrelatedBase = await resolveTargetCli(args, { directorOptions, runGh });
    assertEquals(unrelatedBase.ok, false);
    currentPr = { ...pr };

    // 4. Separate controls: refused Director check NEVER falls back to a typed call, while a valid typed call succeeds.
    const refusedDirectorWithTypedCall = await resolveTargetCli(
      args.map((arg) => arg === handoffId ? "wrong-handoff" : arg),
      {
        directorOptions,
        runGh,
        readSkillCall: () =>
          Promise.resolve({
            name: "fix-pr",
            arguments: "WebJamApps/web-jam-tools#12",
            text: "/fix-pr WebJamApps/web-jam-tools#12",
          }),
      },
    );
    assertEquals(refusedDirectorWithTypedCall.ok, false);
    const validTypedControl = await resolveTargetCli(
      ["--from-session", "--repo-dir", checkout],
      {
        runGh,
        readSkillCall: () =>
          Promise.resolve({
            name: "fix-pr",
            arguments: "WebJamApps/web-jam-tools#12",
            text: "/fix-pr WebJamApps/web-jam-tools#12",
          }),
      },
    );
    assert(validTypedControl.ok, validTypedControl.ok ? "" : validTypedControl.reason);
    assertEquals("director" in validTypedControl.target, false);
    assertEquals(validTypedControl.target.number, 12);

    // 5. TOCTOU race: coordinator generation advances DURING verification -> MUST refuse.
    let ghReads = 0;
    const racingGh = async (ghArgs: string[]) => {
      ghReads++;
      if (ghReads === 1) {
        const takenOver = takeOver(
          dispatched,
          {
            sessionId: coordB,
            author: "Codex — GPT-6.3 Astra",
            invocation: {
              messageId: `msg-${coordB}`,
              timestamp: stamp,
              digest: await invocationDigest("$director resume"),
            },
          },
          "2026-12-20T00:01:00Z",
        );
        await saveRecord(takenOver, { stateDir });
      }
      return await runGh(ghArgs);
    };
    const raced = await resolveTargetCli(args, { directorOptions, runGh: racingGh });
    assertEquals(raced.ok, false);
    // Restore gen-1 record for subsequent checks.
    await saveRecord(dispatched, { stateDir });

    // 6. Competing claim from another run -> MUST refuse.
    const otherRunId = "20261220T000500Z-87654321";
    let otherRun = newRunRecord({
      runId: otherRunId,
      scope: { kind: "urgent", repository: "WebJamApps/web-jam-tools", goal: "other" },
      coordinator: { sessionId: coordB, author: "Codex — GPT-6.3 Astra" },
      now: stamp,
    });
    otherRun = addHandoffIntent(
      otherRun,
      {
        repository: "WebJamApps/web-jam-tools",
        number: 12,
        targetKind: "pr",
        skill: "fix-pr",
        pullRequest: { number: 12 },
        prAction: {
          head: headSha,
          baseBranch: "dev",
          baseTip: baseSha,
          promptDigest: "e".repeat(64),
          worktree: checkout,
          worktreeDigest: "f".repeat(64),
          action: "fix-small",
          reviewer: "Astra",
        },
        worker: { tool: "codex", model: "gpt-6.1-terra" },
      },
      "other-handoff",
      stamp,
    );
    await saveRecord(otherRun, { stateDir });
    const competingClaim = await resolveTargetCli(args, { directorOptions, runGh });
    assert(!competingClaim.ok);
    assertStringIncludes(competingClaim.reason, "Another Director run");
    await Deno.remove(runPaths(otherRunId, { stateDir }).dir, { recursive: true });

    // 7. Indeterminate evidence (unreadable run in stateDir, failed gh, malformed JSON) -> fails closed.
    const corruptDir = runPaths("20261220T000900Z-deadbeef", { stateDir }).dir;
    await Deno.mkdir(corruptDir, { recursive: true });
    await Deno.writeTextFile(join(corruptDir, "state.json"), "{corrupt");
    const unreadableRun = await resolveTargetCli(args, { directorOptions, runGh });
    assertEquals(unreadableRun.ok, false);
    await Deno.remove(corruptDir, { recursive: true });

    const failedGh = await resolveTargetCli(args, {
      directorOptions,
      runGh: () => Promise.resolve({ code: 1, stdout: "" }),
    });
    assertEquals(failedGh.ok, false);

    // 8. Branches that Git allows are found by their whole names, and near names are not.
    for (
      const [source, target] of [["\u2003", "\u00a0"], ["\ufefffix\u2003", "a\u00a0b"]] as const
    ) {
      await git(origin, ["branch", source, "feature"]);
      await git(origin, ["branch", target, "dev"]);
      const spaced = structuredClone(dispatched);
      spaced.assignments[0].prAction!.baseBranch = target;
      await saveRecord(spaced, { stateDir });
      currentPr = { ...pr, headRefName: source, baseRefName: target };
      for (const branch of ["fix-pr/12", source]) {
        await git(checkout, ["checkout", "-B", branch]);
        const found = await resolveTargetCli(args, { directorOptions, runGh });
        assert(found.ok, found.ok ? "" : found.reason);
        assert("director" in found.target);
        assertEquals([found.target.branch, found.target.director.checkoutBranch], [source, branch]);
        assertEquals(found.target.director.baseBranch, target);
      }
      await git(checkout, ["checkout", "-B", "fix-pr/12\u2003"]);
      const near = await resolveTargetCli(args, { directorOptions, runGh });
      assert(!near.ok);
      assertStringIncludes(near.reason, "does not match the pull request");
      await git(checkout, ["checkout", "-B", "fix-pr/12"]);
      // The last step pushes from a new clone, which a pre-push hook of this computer may check.
      await git(origin, ["branch", "-D", source, target]);
    }
    await saveRecord(dispatched, { stateDir });
    currentPr = { ...pr };

    // Git's answer for a remote ref must be one line that a tab separates.
    const path = Deno.env.get("PATH")!, bin = join(root, "bin");
    await Deno.mkdir(bin);
    try {
      for (const [change, ok] of [["cat", true], ["tr '\\t' '\\n'", false], ["sed G", false]]) {
        await Deno.writeTextFile(
          join(bin, "git"),
          `#!/bin/sh\nPATH='${path}'\nif [ "$1" = ls-remote ]; then git "$@" | ${change}; else exec git "$@"; fi\n`,
          { mode: 0o755 },
        );
        Deno.env.set("PATH", `${bin}:${path}`);
        const found = await resolveTargetCli(args, { directorOptions, runGh });
        assertEquals(found.ok, ok, `${change}`);
      }
    } finally {
      Deno.env.set("PATH", path);
    }

    // 9. Moved remote branch (new commit pushed to origin/feature) -> MUST refuse.
    const pusher = join(root, "pusher");
    await git(root, ["clone", origin, pusher]);
    await git(pusher, ["checkout", "feature"]);
    await Deno.writeTextFile(join(pusher, "feature.txt"), "moved\n");
    await git(pusher, ["add", "feature.txt"]);
    await git(pusher, ["commit", "-m", "moved"]);
    await git(pusher, ["push", "origin", "feature"]);
    const movedRemote = await resolveTargetCli(args, { directorOptions, runGh });
    assertEquals(movedRemote.ok, false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
