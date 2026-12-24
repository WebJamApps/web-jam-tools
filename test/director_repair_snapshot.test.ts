import { remoteCommit } from "../src/director/git_output.ts";
import { repairSnapshot } from "../src/director/repair_snapshot.ts";
import { assertRejects } from "@std/assert";
import {
  addHandoffIntent,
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
      scope: { kind: "urgent", repository: "Owner/Repo", goal: "repair" },
      coordinator: {
        sessionId: coord,
        author: "Codex — GPT-6.3 Astra",
        invocation: {
          messageId: "human",
          timestamp: now,
          digest: await invocationDigest("$director urgent issues Owner/Repo"),
        },
      },
      now,
    });
    rec = addHandoffIntent(
      rec,
      {
        repository: "Owner/Repo",
        number: 11,
        skill: "fix-pr",
        worker: { tool: "codex", model: "gpt-6.1-terra" },
      },
      "handoff",
      now,
    );
    rec = recordHandoffOutcome(rec, "Owner/Repo#11", "handoff", {
      reportedModel: "gpt-6.1-terra",
      sessionRef: worker,
    }, now);
    rec = setAssignmentProgress(rec, "Owner/Repo#11", "handoff", {
      worktree: tree,
      pullRequest: { number: 12 },
    });
    await saveRecord(rec, { stateDir });
    const vars: Record<string, string> = { HOME: root, CODEX_HOME: codex, CODEX_THREAD_ID: coord };
    const target = {
      repository: "Owner/Repo",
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
      headRepository: { nameWithOwner: "Owner/Repo" },
      isCrossRepository: false,
    };
    const git = (args: string[]) =>
      Promise.resolve({
        code: 0,
        stdout: args[0] === "remote"
          ? "https://github.com/Owner/Repo.git"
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
            type: "response_item",
            timestamp: now,
            payload: {
              type: "message",
              role: "user",
              id: "human",
              internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
              content: [{ type: "input_text", text: "$director urgent issues Owner/Repo" }],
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
        repository: "Owner/Repo",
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
      "pr-handoff",
      now,
    );
    rec = recordHandoffOutcome(rec, "pr:Owner/Repo#12", "pr-handoff", {
      reportedModel: "gpt-6.1-terra",
      sessionRef: worker,
    }, now);
    rec.assignments.at(-1)!.handoffs.at(-1)!.verifiedTarget = {
      runId,
      coordinatorSessionId: coord,
      coordinatorGeneration: rec.coordinator.generation,
      assignment: "pr:Owner/Repo#12",
      handoffId: "pr-handoff",
      workerTool: "codex",
      workerModel: "gpt-6.1-terra",
      workerSession: worker,
      workerAuthor: "Codex — GPT-6.1 Terra",
      repository: "Owner/Repo",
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
        repository: "Owner/Repo",
        assignmentNumber: 12,
        assignmentKind: "pr" as const,
        pullRequest: 12,
        handoffId: "pr-handoff",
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
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
