import { emptyHistory } from "./fixtures/agent_messages.ts";
import { remoteCommit } from "../src/director/git_output.ts";
import { ReplayConflict, verifyRebaseRange } from "../src/director/rebase_evidence.ts";
import { repairSnapshot } from "../src/director/repair_snapshot.ts";
import { assertRejects } from "@std/assert";
import {
  addHandoffIntent,
  allowanceForWorker,
  newRunRecord,
  recordHandoffOutcome,
  setAssignmentProgress,
} from "../src/director/record.ts";
import { saveRecord } from "../src/director/store.ts";
import { invocationDigest } from "../src/director/invocation.ts";
const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40);
const coord = "aaaaaaaa-1111-4111-8111-111111111111",
  worker = "bbbbbbbb-2222-4222-8222-222222222222",
  runId = "20261218T000000Z-12345678",
  now = "2026-12-18T00:00:00Z";
function eq(a: unknown, b: unknown) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("values differ");
}
/** Answers for one ref that are no single `git ls-remote` line. */
const badRefLines = (sha: string, ref: string) => [
  `${sha}\n${ref}\n`,
  `${sha} ${ref}\n`,
  `${sha}\t${ref}\n\n`,
  `\n${sha}\t${ref}\n`,
  `${sha}\t${ref}\t\n`,
  `${sha}\t\t${ref}\n`,
  `${sha}\t${ref}\r\n`,
  `${sha}\t${ref}\n${sha}\t${ref}\n`,
  `${sha.toUpperCase()}\t${ref}\n`,
  `${sha.slice(1)}\t${ref}\n`,
  `${sha}\t${ref}x\n`,
];
Deno.test("a remote ref is one line with a commit, a tab and the exact ref", () => {
  const ref = "refs/heads/feature";
  for (const end of ["", "\n"]) eq(remoteCommit(`${a}\t${ref}${end}`, ref), a);
  eq(remoteCommit(`${a}\trefs/heads/\u2003\n`, "refs/heads/\u2003"), a);
  for (const bad of badRefLines(a, ref)) {
    if (remoteCommit(bad, ref) !== undefined) throw new Error(JSON.stringify(bad));
  }
});
Deno.test("snapshot checks live PR, exact handoff, workspace and all commits", async () => {
  const root = await Deno.makeTempDir();
  try {
    const codex = `${root}/codex`,
      sessions = `${codex}/sessions/x`,
      stateDir = `${root}/state`,
      tree = `${root}/checkout`;
    await Deno.mkdir(sessions, { recursive: true });
    await Deno.mkdir(tree);
    for (
      const [id, model, source] of [[coord, "gpt-6.3-astra", "cli"], [
        worker,
        "gpt-6.1-terra",
        "exec",
      ]]
    ) {
      await Deno.writeTextFile(
        `${sessions}/rollout-${id}.jsonl`,
        [
          JSON.stringify({
            type: "session_meta",
            payload: { id, source, originator: source === "cli" ? "codex-tui" : "codex_exec" },
          }),
          JSON.stringify({ type: "turn_context", payload: { model } }),
        ].join("\n") + "\n",
      );
    }
    let rec = newRunRecord({
      runId,
      scope: { kind: "urgent", repository: "WebJamApps/web-jam-tools", goal: "repair" },
      coordinator: {
        sessionId: coord,
        author: "Codex — GPT-6.3 Astra",
        invocation: {
          messageId: "human",
          timestamp: now,
          digest: await invocationDigest("$director urgent issues WebJamApps/web-jam-tools"),
        },
      },
      now,
    });
    rec = addHandoffIntent(
      rec,
      {
        repository: "WebJamApps/web-jam-tools",
        number: 11,
        skill: "fix-pr",
        worker: { tool: "codex", model: "gpt-6.1-terra" },
      },
      "handoff",
      now,
    );
    rec = recordHandoffOutcome(rec, "WebJamApps/web-jam-tools#11", "handoff", {
      reportedModel: "gpt-6.1-terra",
      sessionRef: worker,
    }, now);
    rec = setAssignmentProgress(rec, "WebJamApps/web-jam-tools#11", "handoff", {
      worktree: tree,
      pullRequest: { number: 12 },
    });
    await saveRecord(rec, { stateDir });
    emptyHistory(root);
    const vars: Record<string, string> = { HOME: root, CODEX_HOME: codex, CODEX_THREAD_ID: coord };
    const target = {
      repository: "WebJamApps/web-jam-tools",
      assignmentNumber: 11,
      pullRequest: 12,
      handoffId: "handoff",
    };
    const request = {
      runId,
      target,
      repoDir: tree,
      checksFile: "fake",
      prepared: { localCommit: a, remoteCommit: b, baseCommit: c },
    };
    const pr = {
      number: 12,
      state: "OPEN",
      title: "Fix",
      headRefName: "feature",
      headRefOid: b,
      baseRefOid: c,
      baseRefName: "dev",
      headRepository: { nameWithOwner: "WebJamApps/web-jam-tools" },
      isCrossRepository: false,
    };
    const git = (args: string[]) =>
      Promise.resolve({
        code: 0,
        stdout: args[0] === "remote"
          ? "https://github.com/WebJamApps/web-jam-tools.git"
          : args[0] === "symbolic-ref"
          ? "fix-pr/12"
          : args[0] === "status"
          ? ""
          : args[0] === "rev-parse"
          ? a
          : args[0] === "ls-remote"
          ? args.at(-1) === "refs/heads/dev" ? `${c}\trefs/heads/dev` : `${b}\trefs/heads/feature`
          : "",
      });
    const deps = {
      stateDir,
      env: (name: string) => vars[name],
      readCallerAncestry: () => Promise.resolve(["codex"]),
      readRoster: () => Promise.resolve(["GPT-6.3 Astra", "GPT-6.1 Terra"]),
      readSession: () =>
        Promise.resolve({
          threadId: coord,
          path: "fake",
          text: JSON.stringify({
            type: "session_meta",
            payload: { id: coord, source: "cli", originator: "codex-tui" },
          }) + "\n" + JSON.stringify({
            type: "response_item",
            timestamp: now,
            payload: {
              type: "message",
              role: "user",
              id: "human",
              internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
              content: [{
                type: "input_text",
                text: "$director urgent issues WebJamApps/web-jam-tools",
              }],
            },
          }) + "\n",
        }),
      runGit: git,
      readPr: () => Promise.resolve(pr),
      readChecks: () =>
        Promise.resolve(
          JSON.stringify({
            localCommit: a,
            baseCommit: c,
            checks: [{ name: "deno task check", result: "passed" }],
          }),
        ),
    };
    const got = await repairSnapshot(request, deps);
    eq(got.workerSession, worker);
    eq(got.pullRequest, 12);
    eq(got.remoteCommit, b);
    // Git's answers keep Unicode spaces, which are part of a branch name.
    const source = "\u2003", base = "\u00a0dev\u00a0";
    const spaced = (local: string) =>
      repairSnapshot(request, {
        ...deps,
        readPr: () => Promise.resolve({ ...pr, headRefName: source, baseRefName: base }),
        runGit: (args) =>
          args[0] === "symbolic-ref"
            ? Promise.resolve({ code: 0, stdout: `${local}\n` })
            : args[0] === "ls-remote"
            ? Promise.resolve({
              code: 0,
              stdout: `${args.at(-1) === `refs/heads/${base}` ? c : b}\t${args.at(-1)}\n`,
            })
            : git(args),
      });
    for (const local of [source, "fix-pr/12"]) {
      const { localBranch, targetBranch } = await spaced(local);
      eq([localBranch, targetBranch], [local, source]);
    }
    await assertRejects(() => spaced("fix-pr/12\u2003"), Error, "local branch");
    // Each of the two refs must come back as one complete line.
    for (const [ref, sha] of [["refs/heads/dev", c], ["refs/heads/feature", b]]) {
      for (const stdout of badRefLines(sha, ref)) {
        await assertRejects(() =>
          repairSnapshot(request, {
            ...deps,
            runGit: (args) =>
              args[0] === "ls-remote" && args.at(-1) === ref
                ? Promise.resolve({ code: 0, stdout })
                : git(args),
          })
        );
      }
    }
    for (
      const [command, value, message] of [
        ["symbolic-ref", "other-branch", "local branch"],
        ["status", " M changed.txt", "uncommitted changes"],
        ["rev-parse", "not-an-object-id", "local commit"],
      ]
    ) {
      await assertRejects(
        () =>
          repairSnapshot(request, {
            ...deps,
            runGit: (args) =>
              args[0] === command ? Promise.resolve({ code: 0, stdout: value }) : git(args),
          }),
        Error,
        message,
      );
    }
    await assertRejects(
      () =>
        repairSnapshot(request, {
          ...deps,
          runGit: (args) =>
            args[0] === "ls-remote" && args.at(-1) === "refs/heads/feature"
              ? Promise.resolve({ code: 0, stdout: `${c}\trefs/heads/feature` })
              : git(args),
        }),
      Error,
      "remote ref",
    );
    await assertRejects(
      () =>
        repairSnapshot(request, {
          ...deps,
          runGit: (args) =>
            args[0] === "merge-base" && args[2] === b
              ? Promise.resolve({ code: 128, stdout: "" })
              : git(args),
        }),
      Error,
      "remote ancestry",
    );
    for (
      const report of [
        { localCommit: b, baseCommit: c, checks: [{ name: "test", result: "passed" }] },
        { localCommit: a, baseCommit: c, checks: [] },
        { localCommit: a, baseCommit: c, checks: [{ name: "test", result: "failed" }] },
      ]
    ) {
      await assertRejects(() =>
        repairSnapshot(request, {
          ...deps,
          readChecks: () => Promise.resolve(JSON.stringify(report)),
        })
      );
    }
    try {
      await repairSnapshot(request, {
        ...deps,
        runGit: (args: string[]) =>
          args[0] === "ls-remote" && args.at(-1) === "refs/heads/dev"
            ? Promise.resolve({ code: 0, stdout: `${"d".repeat(40)}\trefs/heads/dev` })
            : git(args),
      });
      throw new Error("Unexpected acceptance");
    } catch (e) {
      if ((e as Error).message === "Unexpected acceptance") throw e;
    }
    rec = addHandoffIntent(
      rec,
      {
        repository: "WebJamApps/web-jam-tools",
        number: 12,
        targetKind: "pr",
        skill: "fix-pr",
        worker: { tool: "codex", model: "gpt-6.1-terra" },
        pullRequest: { number: 12 },
        prAction: {
          head: b,
          baseBranch: "dev",
          baseTip: c,
          promptDigest: "e".repeat(64),
          worktree: tree,
          worktreeDigest: "f".repeat(64),
          action: "fix-implementer",
          reviewer: "Astra",
        },
      },
      "aa11bb22",
      now,
    );
    rec = recordHandoffOutcome(rec, "pr:WebJamApps/web-jam-tools#12", "aa11bb22", {
      reportedModel: "gpt-6.1-terra",
      sessionRef: worker,
    }, now);
    rec.assignments.at(-1)!.handoffs.at(-1)!.verifiedTarget = {
      runId,
      coordinatorSessionId: coord,
      coordinatorGeneration: rec.coordinator.generation,
      assignment: "pr:WebJamApps/web-jam-tools#12",
      handoffId: "aa11bb22",
      workerTool: "codex",
      workerModel: "gpt-6.1-terra",
      workerSession: worker,
      workerAuthor: "Codex — GPT-6.1 Terra",
      repository: "WebJamApps/web-jam-tools",
      number: 12,
      branch: "feature",
      head: b,
      baseBranch: "dev",
      reportedBase: c,
      baseTip: c,
      worktree: tree,
      checkoutBranch: "fix-pr/12",
      localHead: b,
      verifiedAt: now,
    };
    await saveRecord(rec, { stateDir });
    const prRequest = {
      ...request,
      target: {
        repository: "WebJamApps/web-jam-tools",
        assignmentNumber: 12,
        assignmentKind: "pr" as const,
        pullRequest: 12,
        handoffId: "aa11bb22",
      },
    };
    await repairSnapshot(prRequest, deps);
    try {
      await repairSnapshot(prRequest, {
        ...deps,
        readPr: () => Promise.resolve({ ...pr, headRefName: "other" }),
      });
      throw new Error("Unexpected acceptance");
    } catch (e) {
      if ((e as Error).message === "Unexpected acceptance") throw e;
      if (!(e as Error).message.includes("source branch changed")) throw e;
    }
    const prepared = structuredClone(rec);
    prepared.assignments.at(-1)!.prAction!.headBranch = "older-name";
    for (const verified of [true, false]) {
      if (!verified) delete prepared.assignments.at(-1)!.handoffs.at(-1)!.verifiedTarget;
      await saveRecord(prepared, { stateDir });
      await assertRejects(
        () => repairSnapshot(prRequest, deps),
        Error,
        "source branch changed",
      );
    }
    await saveRecord(rec, { stateDir });
    try {
      await repairSnapshot(prRequest, {
        ...deps,
        readPr: () => Promise.resolve({ ...pr, baseRefName: "release" }),
      });
      throw new Error("Unexpected acceptance");
    } catch (e) {
      if ((e as Error).message === "Unexpected acceptance") throw e;
      if (!(e as Error).message.includes("base branch changed")) throw e;
    }
    const bad = [{ ...pr, isCrossRepository: true }, { ...pr, number: 13 }, {
      ...pr,
      headRefName: "dev",
    }, { ...pr, headRefOid: c }];
    for (const value of bad) {
      try {
        await repairSnapshot(request, { ...deps, readPr: () => Promise.resolve(value) });
        throw new Error("Unexpected acceptance");
      } catch (e) {
        if ((e as Error).message === "Unexpected acceptance") throw e;
      }
    }
    try {
      await repairSnapshot({ ...request, target: { ...target, handoffId: "wrong" } }, deps);
      throw new Error("Unexpected acceptance");
    } catch (e) {
      if ((e as Error).message === "Unexpected acceptance") throw e;
    }

    const call = "$director prs WebJamApps/web-jam-tools";
    const project = root + "/.claude/projects/test";
    await Deno.mkdir(project, { recursive: true });
    await Deno.writeTextFile(
      project + "/" + worker + ".jsonl",
      JSON.stringify({
        type: "user",
        sessionId: worker,
        message: { role: "user", content: "/fix-pr" },
      }) + "\n" + JSON.stringify({
        type: "assistant",
        sessionId: worker,
        effort: "high",
        perTurnEffort: "high",
        message: { role: "assistant", model: "claude-opus-5-5" },
      }) + "\n",
    );
    vars.AGY_HOOK_RECORD_PATH = root + "/agy.jsonl";
    await Deno.writeTextFile(
      vars.AGY_HOOK_RECORD_PATH,
      JSON.stringify({
        conversationId: worker,
        modelName: "gemini-4-hydrogen-high",
        transcriptPath: root + "/transcript",
      }) + "\n",
    );
    rec.scope = { kind: "prs", repository: "WebJamApps/web-jam-tools", goal: "repair" };
    rec.coordinator.invocation!.digest = await invocationDigest(call);
    rec.assignments.shift();
    const job = rec.assignments[0], handoff = job.handoffs[0];
    job.prAction!.action = "repair-base";
    job.worktreeObservedTurn = "handoff:aa11bb22";
    job.worktreeDigest = "2".repeat(64);
    handoff.outcome!.turnStatus = "finished";
    const fixComment = root + "/comment.md";
    const checkout = {
      stopped: () => Promise.resolve(true),
      verify: () => Promise.resolve(job.worktreeDigest!),
    };
    const fork = "d".repeat(40);
    const replayDeps = {
      ...deps,
      checkout,
      readRoster: () =>
        Promise.resolve(["GPT-6.3 Astra", "GPT-6.1 Terra", "Claude Opus", "Gemini Hydrogen"]),
      readSession: async () => {
        const session = await deps.readSession();
        return {
          ...session,
          text: session.text.replace("$director urgent issues WebJamApps/web-jam-tools", call),
        };
      },
      runGit: async (args: string[]) => {
        if (args[0] === "merge-base" && args[2] === b) return { code: 1, stdout: "" };
        if (args[0] !== "--no-replace-objects") return await git(args);
        if (args[1] === "rev-list") {
          return { code: 0, stdout: args[4].endsWith(b) ? b + " " + fork : a + " " + c };
        }
        return { code: 0, stdout: args[1] === "merge-base" ? fork : "e".repeat(40) };
      },
    };
    const captured = { ...prRequest, fixComment };
    for (
      const [tool, model, author] of [
        ["codex", "gpt-6.1-terra", "Codex — GPT-6.1 Terra"],
        ["claude-code", "claude-opus-5-5", "Claude Code — Claude Opus"],
        ["agy", "gemini-4-hydrogen-high", "agy — Gemini Hydrogen"],
      ] as const
    ) {
      job.worker = {
        tool,
        model,
        sessionRef: worker,
        ...(tool === "codex" ? {} : { effort: "high" }),
        ...(tool === "claude-code" ? { ultracode: false } : {}),
      };
      job.allowance = allowanceForWorker(job.worker);
      Object.assign(handoff.outcome!, { reportedModel: model });
      Object.assign(handoff.verifiedTarget!, {
        workerTool: tool,
        workerModel: model,
        workerAuthor: author,
      });
      await saveRecord(rec, { stateDir });
      const body = "Rebased.\n\n🤖 Fixed by " + author;
      await Deno.writeTextFile(fixComment, body);
      const verified = await repairSnapshot(captured, replayDeps);
      eq(verified.commentDigest, await invocationDigest(body));
      eq(verified.workerTool, tool);
      await repairSnapshot(captured, {
        ...replayDeps,
        readPr: () => Promise.resolve({ ...pr, baseRefOid: fork }),
      });
      await assertRejects(
        () =>
          repairSnapshot(captured, {
            ...replayDeps,
            readPr: () => Promise.resolve({ ...pr, baseRefOid: b }),
            runGit: (args) =>
              args[1] === "merge-base" && args[3] === b
                ? Promise.resolve({ code: 1, stdout: "" })
                : replayDeps.runGit(args),
          }),
        Error,
        "verify merge-base",
      );
      handoff.verifiedTarget!.localHead = a;
      await saveRecord(rec, { stateDir });
      await assertRejects(() => repairSnapshot(captured, replayDeps), Error, "commit evidence");
      job.continuation = {
        id: "cafe",
        intendedAt: now,
        priorTurnStatus: "finished",
        priorPrompted: false,
        askObstacle: false,
        outcome: {
          status: "observed",
          attempted: true,
          recordedAt: now,
          turnStatus: "finished",
          reason: "resumed",
        },
      };
      job.worktreeObservedTurn = "continuation:cafe";
      await saveRecord(rec, { stateDir });
      await repairSnapshot(captured, replayDeps);
      delete job.continuation;
      job.worktreeObservedTurn = "handoff:aa11bb22";
      handoff.verifiedTarget!.localHead = b;
      await saveRecord(rec, { stateDir });
      await Deno.writeTextFile(fixComment, "Changed. " + body);
      eq(
        (await repairSnapshot(captured, replayDeps)).commentDigest === verified.commentDigest,
        false,
      );
      await assertRejects(
        () =>
          repairSnapshot(captured, {
            ...replayDeps,
            checkout: { ...checkout, verify: () => Promise.resolve("0".repeat(64)) },
          }),
        Error,
        "observed repair checkout changed",
      );
      await assertRejects(
        () =>
          repairSnapshot(captured, {
            ...replayDeps,
            checkout: { ...checkout, stopped: () => Promise.resolve(false) },
          }),
        Error,
        "Missing stopped worker",
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function withHistory(
  test: (
    git: (...args: string[]) => Promise<string>,
    commit: (files: Record<string, string>) => Promise<string>,
  ) => Promise<void>,
) {
  const cwd = await Deno.makeTempDir();
  try {
    const git = async (...args: string[]) => {
      const r = await new Deno.Command("git", {
        cwd,
        args,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        env: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Fixture",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_EMAIL: "test@example.invalid",
        },
      }).output();
      if (r.code === 1 && args.includes("merge-tree")) {
        throw new ReplayConflict("Conflicting replay", new TextDecoder().decode(r.stdout));
      }
      if (args.includes("cat-file") && r.code === 0) return new TextDecoder().decode(r.stdout);
      if (r.code !== 0) throw new Error("Git fixture could not " + args[0]);
      return new TextDecoder().decode(r.stdout).trim();
    };
    await git("init", "-q", "-b", "target");
    await test(git, async (files) => {
      for (const [file, text] of Object.entries(files)) {
        await Deno.writeTextFile(cwd + "/" + file, text);
      }
      await git("add", "--all");
      await git("commit", "-qm", "test change");
      return await git("rev-parse", "HEAD");
    });
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
}

Deno.test("rebase verifies every tree in order, including conflict resolutions, without moving HEAD", () =>
  withHistory(async (git, commit) => {
    const reportedBase = await commit({ text: "before\n" });
    await git("switch", "-c", "pr");
    const first = await commit({ text: "incoming\n" });
    const remoteCommit = await commit({ second: "second" });
    await git("switch", "target");
    const baseCommit = await commit({ text: "upstream\nbefore\n", unrelated: "preserve" });
    const check = (
      localCommit: string,
      original = remoteCommit,
      tip = baseCommit,
      reported = reportedBase,
    ) =>
      verifyRebaseRange({
        repository: "WebJamApps/web-jam-tools",
        localCommit,
        baseCommit: tip,
        remoteCommit: original,
        reportedBase: reported,
      }, git);
    await git("switch", "-c", "lost", baseCommit);
    await commit({ text: "incoming\n" });
    const lost = await commit({ second: "second" });
    await assertRejects(() => check(lost), Error, "conflict");
    await git("switch", "target");
    const dropped = await commit({ text: "upstream\nincoming\n" });
    const replay = await commit({ second: "second" });
    await check(replay);
    await check(replay, remoteCommit, baseCommit, baseCommit);
    await assertRejects(() => check(dropped), Error, "Missing or extra");
    await assertRejects(() => check(replay, first), Error, "Missing or extra");
    await assertRejects(() => check(replay, remoteCommit, reportedBase), Error, "divergent");
    await assertRejects(() => check(replay, remoteCommit, baseCommit, first));
    await assertRejects(() => check(replay, "a".repeat(40)));
    await assertRejects(() => check(replay, "--help"));
    eq(await git("rev-parse", "HEAD"), replay);
    await git("switch", "-c", "wrong", baseCommit);
    await commit({ text: "edited outside original" });
    const wrong = await commit({ text: "upstream\nincoming\n", second: "second" });
    eq(await git("rev-parse", wrong + "^{tree}"), await git("rev-parse", replay + "^{tree}"));
    await assertRejects(() => check(wrong), Error, "conflict");
    await git("switch", "-c", "extra", baseCommit);
    await commit({ text: "incoming\n", unrelated: "overwritten" });
    const altered = await commit({ second: "second" });
    await assertRejects(() => check(altered), Error, "conflict");
    const extra = await commit({ extra: "unrelated" });
    await assertRejects(() => check(extra), Error, "conflict");
  }));

Deno.test("a mid-file rebase preserves the inserted permission check and the PR edit", () =>
  withHistory(async (git, commit) => {
    const reportedBase = await commit({ code: "start\nold\nend\n" });
    await git("switch", "-c", "pr");
    const remoteCommit = await commit({ code: "start\nnew\nend\n" });
    await git("switch", "target");
    const baseCommit = await commit({ code: "start\ncheckPermission(x);\nold\nend\n" });
    const check = (localCommit: string) =>
      verifyRebaseRange({
        repository: "WebJamApps/web-jam-tools",
        reportedBase,
        remoteCommit,
        baseCommit,
        localCommit,
      }, git);
    await git("switch", "-c", "lossy");
    await assertRejects(() => commit({ code: "start\nnew\nend\n" }).then(check), Error, "conflict");
    await git("switch", "target");
    await check(await commit({ code: "start\ncheckPermission(x);\nnew\nend\n" }));
  }));

Deno.test("rebase permits a needed Node patch adjustment, never unrelated manifest edits", () =>
  withHistory(async (git, commit) => {
    const manifests = (version: string) => ({
      "package.json": JSON.stringify({ version }),
      "package-lock.json": JSON.stringify({ version, packages: { "": { version } } }),
    });
    const reportedBase = await commit(manifests("1.0.0"));
    await git("switch", "-c", "pr");
    const remoteCommit = await commit({ feature: "change", ...manifests("1.0.1") });
    await git("switch", "target");
    const baseCommit = await commit({ target: "update", ...manifests("1.0.1") });
    const check = (localCommit: string, repository = "WebJamApps/JaMmusic") =>
      verifyRebaseRange({ repository, baseCommit, localCommit, remoteCommit, reportedBase }, git);
    const needsBump = await commit({ feature: "change" });
    await assertRejects(() => check(needsBump), Error, "not current");
    await git("switch", "-c", "stale-lock");
    const stale = await commit({ "package.json": manifests("1.0.2")["package.json"] });
    await assertRejects(() => check(stale), Error, "lockfile");
    await git("switch", "target");
    const bumped = await commit(manifests("1.0.2"));
    await check(bumped);
    await assertRejects(() => check(bumped, "WebJamApps/web-jam-tools"));
    await git("switch", "-c", "integrated", baseCommit);
    await check(await commit({ feature: "change", ...manifests("1.0.2") }));
    await git("switch", "-c", "extra", baseCommit);
    const changed = await commit({
      feature: "change",
      ...manifests("1.0.2"),
      "package.json": JSON.stringify({ version: "1.0.2", sideEffect: true }),
    });
    await assertRejects(() => check(changed), Error, "Unexpected version");
    await git("switch", "-c", "other", baseCommit);
    const files = await commit({ feature: "change", ...manifests("1.0.2"), unrelated: "extra" });
    await assertRejects(() => check(files), Error, "Unrelated");
    await git("switch", "-c", "advanced", baseCommit);
    const advanced = await commit(manifests("1.0.2"));
    const verify = (localCommit: string) =>
      verifyRebaseRange({
        repository: "WebJamApps/JaMmusic",
        reportedBase,
        remoteCommit,
        baseCommit: advanced,
        localCommit,
      }, git);
    await git("switch", "-c", "bad-lock");
    await assertRejects(() =>
      commit({ feature: "change", "package.json": manifests("1.0.3")["package.json"] }).then(verify)
    );
    await git("switch", "-c", "bad-code", advanced);
    await assertRejects(() => commit({ feature: "lost", ...manifests("1.0.3") }).then(verify));
    await git("switch", "advanced");
    await verify(await commit({ feature: "change", ...manifests("1.0.3") }));
  }));

Deno.test("replay skips only changes already on target and checks the remaining attribution", () =>
  withHistory(async (git, commit) => {
    const reportedBase = await commit({ base: "initial" });
    await git("switch", "-c", "pr");
    await commit({ common: "shared" });
    const remoteCommit = await commit({ work: "keep" });
    await git("switch", "target");
    const baseCommit = await commit({ common: "shared", other: "upstream" });
    const check = (localCommit: string) =>
      verifyRebaseRange({
        repository: "WebJamApps/web-jam-tools",
        reportedBase,
        baseCommit,
        remoteCommit,
        localCommit,
      }, git);
    const replay = await commit({ work: "keep" });
    await check(replay);
    await git("commit", "--amend", "-qm", "different message");
    const edited = await git("rev-parse", "HEAD");
    await assertRejects(() => check(edited), Error, "attribution");
    await git("commit", "--amend", "-qm", "test change", "--author=Other <other@example.invalid>");
    const renamed = await git("rev-parse", "HEAD");
    await assertRejects(() => check(renamed), Error, "attribution");
  }));

Deno.test("conflict verification accepts additive insertions in either order and cleanly merged edits alongside conflicts", () =>
  withHistory(async (git, commit) => {
    const check = (
      repository: string,
      reportedBase: string,
      baseCommit: string,
      remoteCommit: string,
      localCommit: string,
    ) =>
      verifyRebaseRange({ repository, reportedBase, baseCommit, remoteCommit, localCommit }, git);

    // 1. Both sides insert lines at the same spot (middle and EOF); either order passes, dropping dev fails.
    const insBase = await commit({ f: "a\nb\n" });
    await git("switch", "-c", "ins-pr", insBase);
    const insPr = await commit({ f: "a\npr\nb\n" });
    await git("switch", "-c", "ins-dev", insBase);
    const insDev = await commit({ f: "a\ndev\nb\n" });
    await git("switch", "-c", "ins-ok-1", insDev);
    await check(
      "WebJamApps/web-jam-tools",
      insBase,
      insDev,
      insPr,
      await commit({ f: "a\ndev\npr\nb\n" }),
    );
    await git("switch", "-c", "ins-ok-2", insDev);
    await check(
      "WebJamApps/web-jam-tools",
      insBase,
      insDev,
      insPr,
      await commit({ f: "a\npr\ndev\nb\n" }),
    );
    await git("switch", "-c", "ins-drop", insDev);
    await assertRejects(
      async () =>
        await check(
          "WebJamApps/web-jam-tools",
          insBase,
          insDev,
          insPr,
          await commit({ f: "a\npr\nb\n" }),
        ),
      Error,
      "conflict",
    );

    const eofBase = await commit({ eof: "first\n" });
    await git("switch", "-c", "eof-pr", eofBase);
    const eofPr = await commit({ eof: "first\npr\n" });
    await git("switch", "-c", "eof-dev", eofBase);
    const eofDev = await commit({ eof: "first\ndev\n" });
    await git("switch", "-c", "eof-ok", eofDev);
    await check(
      "WebJamApps/web-jam-tools",
      eofBase,
      eofDev,
      eofPr,
      await commit({ eof: "first\npr\ndev\n" }),
    );
    await git("switch", "-c", "eof-drop", eofDev);
    await assertRejects(
      async () =>
        await check(
          "WebJamApps/web-jam-tools",
          eofBase,
          eofDev,
          eofPr,
          await commit({ eof: "first\npr\n" }),
        ),
      Error,
      "conflict",
    );

    // 2. Conflict on line 6 while dev also changed line 10; plus a second cleanly merged file
    //    and a PR editing lines 3 and 8 while dev added a line between them.
    const mixBase = await commit({
      f: "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n",
      g: "g1\ng2\ng3\ng4\ng5\n",
    });
    await git("switch", "-c", "mix-pr", mixBase);
    const mixPr = await commit({
      f: "1\n2\n3-pr\n4\n5\n6-pr\n7\n8-pr\n9\n10\n",
      g: "g1\ng2\ng3\ng4\ng5-pr\n",
    });
    await git("switch", "-c", "mix-dev", mixBase);
    const mixDev = await commit({
      f: "1\n2\n3\n4\n5\n6-dev\n6\n7\n8\n9\n10-dev\n",
      g: "g1-dev\ng2\ng3\ng4\ng5\n",
    });
    await git("switch", "-c", "mix-ok", mixDev);
    await check(
      "WebJamApps/web-jam-tools",
      mixBase,
      mixDev,
      mixPr,
      await commit({
        f: "1\n2\n3-pr\n4\n5\n6-dev\n6-pr\n7\n8-pr\n9\n10-dev\n",
        g: "g1-dev\ng2\ng3\ng4\ng5-pr\n",
      }),
    );

    // 3. Node repo: version conflicts while PR also adds a dependency and dev edits a code file.
    const pkg = (version: string, dep?: string) =>
      JSON.stringify({ version, dependencies: dep ? { [dep]: "1.0.0" } : {} }, null, 2) + "\n";
    const lock = (version: string, dep?: string) =>
      JSON.stringify(
        {
          version,
          packages: { "": { version, dependencies: dep ? { [dep]: "1.0.0" } : {} } },
        },
        null,
        2,
      ) + "\n";
    const nBase = await commit({
      "package.json": pkg("1.0.0"),
      "package-lock.json": lock("1.0.0"),
      "app.ts": "1\n2\n3\n4\n5\n6\n",
    });
    await git("switch", "-c", "n-pr", nBase);
    const nPr = await commit({
      "package.json": pkg("1.0.1", "foo"),
      "package-lock.json": lock("1.0.1", "foo"),
      "app.ts": "1-pr\n2\n3\n4\n5\n6\n",
    });
    await git("switch", "-c", "n-dev", nBase);
    const nDev = await commit({
      "package.json": pkg("1.0.2"),
      "package-lock.json": lock("1.0.2"),
      "app.ts": "1\n2\n3\n4\n5\n6-dev\n",
    });
    await git("switch", "-c", "n-ok", nDev);
    await check(
      "WebJamApps/JaMmusic",
      nBase,
      nDev,
      nPr,
      await commit({
        "package.json": pkg("1.0.3", "foo"),
        "package-lock.json": lock("1.0.3", "foo"),
        "app.ts": "1-pr\n2\n3\n4\n5\n6-dev\n",
      }),
    );
    for (const dep of ["evil", undefined]) {
      await git("switch", "--detach", nDev);
      const lossy = await commit({
        "package.json": pkg("1.0.3", dep),
        "package-lock.json": lock("1.0.3", dep),
        "app.ts": "1-pr\n2\n3\n4\n5\n6-dev\n",
      });
      await assertRejects(
        () => check("WebJamApps/JaMmusic", nBase, nDev, nPr, lossy),
        Error,
        "Unexpected version",
      );
    }
  }));

type Files = Record<string, string>;

async function nodeReplay(
  git: (...args: string[]) => Promise<string>,
  commit: (files: Files) => Promise<string>,
  initial: Files,
  pr: Files,
  target: Files,
) {
  const reportedBase = await commit(initial);
  await git("switch", "-c", "pr");
  const remoteCommit = await commit(pr);
  await git("switch", "target");
  const baseCommit = await commit(target);
  return async (files: Files) => {
    await git("switch", "--detach", baseCommit);
    const localCommit = await commit(files);
    return verifyRebaseRange({
      repository: "WebJamApps/JaMmusic",
      reportedBase,
      remoteCommit,
      baseCommit,
      localCommit,
    }, git);
  };
}

function nodeFiles(version: string, description = "old", dependency = "2.0.0") {
  const pkg = { version, description };
  const lock = {
    version,
    packages: { "": { version }, "node_modules/foo": { version: dependency } },
  };
  return {
    "package.json": JSON.stringify(pkg, null, 2) + "\n",
    "package-lock.json": JSON.stringify(lock) + "\n",
  };
}

Deno.test("manifest conflicts keep the target description and reject nested lockfile version loss", () =>
  withHistory(async (git, commit) => {
    const check = await nodeReplay(
      git,
      commit,
      nodeFiles("1.0.0"),
      nodeFiles("1.0.1", "old", "2.1.0"),
      nodeFiles("1.0.2", "from-dev"),
    );
    await check(nodeFiles("1.0.3", "from-dev", "2.1.0"));
    await assertRejects(
      () => check(nodeFiles("1.0.3", "old", "2.1.0")),
      Error,
      "Unexpected version",
    );
    await assertRejects(() => check(nodeFiles("1.0.3", "from-dev")), Error, "Unexpected version");
  }));

Deno.test("a clean lockfile follows the required patch when the package description conflicts", () =>
  withHistory(async (git, commit) => {
    const check = await nodeReplay(
      git,
      commit,
      nodeFiles("1.0.0"),
      nodeFiles("1.0.1"),
      nodeFiles("1.0.1", "from-dev"),
    );
    await check(nodeFiles("1.0.2", "from-dev"));
    await assertRejects(
      () => check(nodeFiles("1.0.2", "from-dev", "9.0.0")),
      Error,
      "Unexpected version",
    );
  }));

Deno.test("a clean manifest bump alongside a code conflict allows only the required patch", () =>
  withHistory(async (git, commit) => {
    const replay = await nodeReplay(
      git,
      commit,
      { ...nodeFiles("1.0.0"), "app.ts": "a\nb\n" },
      { ...nodeFiles("1.0.1"), "app.ts": "a\npr\nb\n" },
      { ...nodeFiles("1.0.1"), "app.ts": "a\ndev\nb\n" },
    );
    const check = (files: Files) => replay({ "app.ts": "a\ndev\npr\nb\n", ...files });
    await check(nodeFiles("1.0.2"));
    await assertRejects(() => check(nodeFiles("1.0.3")), Error, "Unexpected version");
    await assertRejects(() => check(nodeFiles("1.0.2", "extra")), Error, "Unexpected version");
    await assertRejects(() => check({ ...nodeFiles("1.0.2"), other: "extra" }), Error, "conflict");
    await assertRejects(
      () => check({ ...nodeFiles("1.0.2"), "app.ts": "a\npr\nb\n" }),
      Error,
      "conflict",
    );
  }));

Deno.test("a conflicted PR version already ahead of the target must stay unchanged and match its lock", () =>
  withHistory(async (git, commit) => {
    const check = await nodeReplay(
      git,
      commit,
      nodeFiles("1.0.0"),
      nodeFiles("1.1.0"),
      nodeFiles("1.0.1"),
    );
    await check(nodeFiles("1.1.0"));
    await assertRejects(() => check(nodeFiles("1.1.1")), Error, "Unexpected version");
    await assertRejects(
      () => check({ "package.json": nodeFiles("1.1.0")["package.json"] }),
      Error,
      "Unexpected version",
    );
  }));

Deno.test("conflicted executable scripts retain their mode and cannot become links or gitlinks", () =>
  withHistory(async (git, commit) => {
    const path = (await git("rev-parse", "--show-toplevel")) + "/run.sh";
    const script = (lines: string) => ({ "run.sh": "#!/bin/sh\n" + lines + "exit 0\n" });
    await Deno.writeTextFile(path, "", { mode: 0o755 });
    const reportedBase = await commit(script(""));
    await git("switch", "-c", "pr");
    const remoteCommit = await commit(script("echo pr\n"));
    await git("switch", "target");
    const baseCommit = await commit(script("echo dev\n"));
    const check = (localCommit: string) =>
      verifyRebaseRange({
        repository: "WebJamApps/web-jam-tools",
        reportedBase,
        remoteCommit,
        baseCommit,
        localCommit,
      }, git);
    const merged = script("echo dev\necho pr\n");
    await check(await commit(merged));
    await git("switch", "--detach", baseCommit);
    await Deno.chmod(path, 0o644);
    await assertRejects(() => commit(merged).then(check), Error, "conflict");
    await git("switch", "--detach", baseCommit);
    await Deno.remove(path);
    await Deno.symlink("other", path);
    await assertRejects(() => commit({}).then(check), Error, "conflict");
    await git("switch", "--detach", baseCommit);
    await git("update-index", "--cacheinfo", "160000," + remoteCommit + ",run.sh");
    await git("commit", "-qm", "test change");
    const gitlink = await git("rev-parse", "HEAD");
    await assertRejects(() => check(gitlink), Error, "conflict");
  }));
