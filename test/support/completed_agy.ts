import { githubQueueSource } from "../../src/director/queue_source.ts";
import { githubQueueFacts, type QueueRead } from "../../src/director/queue_github.ts";
import { dirname, join } from "@std/path";
import { directorCommand } from "../../scripts/director.ts";
import {
  advanceRepairCheckout,
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  refreshPullRequestRun,
  reserveRepairCheckout,
  startRun,
} from "../../src/director/run.ts";
import { readRun, saveRecord } from "../../src/director/store.ts";
import { worktreeFingerprint } from "../../src/director/progress.ts";
import { localRecoverySource } from "../../src/director/recovery_source.ts";
import { type DirectorFixture, SESSION_A, SESSION_B } from "./director_fixture.ts";
import { initRealRepairFixtureRepo, runRealGit } from "./director_repair_git.ts";

export async function completedAgy(fx: DirectorFixture) {
  await fx.session(SESSION_A);
  await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
  const env = fx.env(SESSION_A), home = env.HOME, repository = "WebJamApps/web-jam-tools";
  const log = env.AGY_HOOK_RECORD_PATH = join(home, "hooks.jsonl");
  const options = fx.options(SESSION_A, { readAgyProcesses: () => Promise.resolve([]) });
  const repo = await initRealRepairFixtureRepo(home, repository);
  await runRealGit(repo, ["commit", "--allow-empty", "-m", "base"]);
  const base = await runRealGit(repo, ["rev-parse", "HEAD"]);
  const worktree = join(home, "author");
  await runRealGit(repo, ["worktree", "add", "-b", "feature", worktree]);
  await runRealGit(worktree, ["commit", "--allow-empty", "-m", "issue"]);
  const head = await runRealGit(worktree, ["rev-parse", "HEAD"]);
  const run = await startRun({ kind: "urgent", repository, goal: "Urgent work" }, options);
  const model = "gemini-4-neon-high", sessionRef = "worker-a", author = "agy — Gemini Neon";
  const { runId } = run;
  const { key, handoffId } = await claimAssignment(runId, {
    repository,
    number: 23,
    skill: "work-issue",
    worker: { tool: "agy", model, effort: "high" },
  }, options);
  await recordOutcome(runId, key, handoffId, {
    sessionRef,
    reportedModel: model,
    observedEffort: "high",
    turnStatus: "finished",
    exitCode: 0,
  }, options);
  const worktreeDigest = await worktreeFingerprint(worktree);
  await recordAssignmentProgress(runId, key, handoffId, { worktree, worktreeDigest }, options);
  await directorCommand(["observe-issue-pr", runId, key, "7"], {
    director: options,
    issuePrSource: {
      stopped: () => Promise.resolve(true),
      author: () => Promise.resolve(author),
      inspect: () =>
        Promise.resolve({
          head,
          base,
          baseBranch: "dev",
          baseTip: base,
          draft: true,
          worktreeDigest,
        }),
    },
  });
  const saved = await readRun(runId, options);
  if (!("record" in saved)) throw new Error("Missing fixture");
  const { record } = saved, a = record.assignments[0], h = a.handoffs[0];
  h.terminalOrigin = { kind: "session", id: "session:" + SESSION_A };
  h.started = { sessionRef, reportedModel: model, worktree };
  await saveRecord(record, options);
  const path = join(
    home,
    ".gemini/antigravity-cli/brain",
    sessionRef,
    ".system_generated/logs/transcript.jsonl",
  );
  await Deno.mkdir(dirname(path), { recursive: true });
  const id = sessionRef + "/task-2";
  const steps: Record<string, unknown>[] = [
    {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "<USER_REQUEST>\n/work-issue web-jam-tools#23\n\nInstructions",
    },
    { type: "PLANNER_RESPONSE", model, tool_calls: [{ name: "run_command" }] },
    {
      type: "GENERIC",
      status: "RUNNING",
      content: "Tool is running as a background task with task id: " + id,
    },
    {
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      content:
        `[Message] timestamp=now sender=${id} priority=high content=Task id "${id}" finished with result:`,
    },
    { type: "PLANNER_RESPONSE", model, content: "Done" },
  ];
  const write = () =>
    Deno.writeTextFile(
      path,
      steps.map((row, step_index) =>
        JSON.stringify({
          step_index,
          created_at: h.intendedAt,
          source: "MODEL",
          status: "DONE",
          ...row,
        })
      ).join("\n") + "\n",
    );
  await write();
  const hook = JSON.stringify({
    conversationId: sessionRef,
    modelName: model,
    transcriptPath: path,
    cwd: worktree,
  });
  const pr = {
    repository,
    number: 7,
    title: "Test",
    state: "open" as const,
    draft: true,
    owner: "author",
    headRepository: repository,
    headBranch: "feature",
    head,
    base,
    baseBranch: "dev",
  };
  const pulls = {
    open: () => Promise.resolve([pr]),
    read: () => Promise.resolve(pr),
    baseTip: () => Promise.resolve(base),
  };
  const inspect = localRecoverySource(options, { checkoutIdle: () => Promise.resolve(true) });
  return {
    record,
    repo,
    options,
    env,
    a,
    h,
    log,
    hook,
    author,
    path,
    steps,
    write,
    pr,
    pulls,
    inspect,
  };
}

export async function publicationQueue(fx: DirectorFixture) {
  const fixture = await completedAgy(fx);
  const { pr, inspect, pulls, author, hook, log } = fixture;
  const { repository, number, head, base } = pr;
  const live = {
    body: "Closes #23\n\n🤖 Work by " + author,
    remote: head,
    behind: true,
    comments: [] as { body: string }[],
    onRead: async () => {},
  };
  const read: QueueRead = async (command, args, cwd) => {
    if (command === "git") {
      if (args[0] === "ls-remote") {
        return { code: 0, stdout: live.remote + "\trefs/heads/feature\n" };
      }
      if (cwd === "/tmp/fix-pr-7" && args[0] === "status") return { code: 0, stdout: "" };
      if (!cwd || !cwd.startsWith(fx.root) || !["remote", "worktree", "status"].includes(args[0])) {
        throw new Error("Unexpected Git command");
      }
      const repair = args[0] === "worktree" && live.comments.length
        ? "worktree /tmp/fix-pr-7\0HEAD " + pr.head + "\0branch refs/heads/fix-pr/7\0\0"
        : "";
      return { code: 0, stdout: await runRealGit(cwd, args) + repair };
    }
    await live.onRead();
    const data = args[0] === "pr"
      ? {
        number,
        state: "OPEN",
        headRefOid: pr.head,
        headRefName: pr.headBranch,
        headRepository: { nameWithOwner: repository },
        baseRefName: "dev",
        baseRefOid: base,
        mergeable: "MERGEABLE",
        reviews: [],
        comments: live.comments.map((c) => ({ ...c, createdAt: new Date(0).toISOString() })),
        body: live.body,
        statusCheckRollup: [{ __typename: "StatusContext", context: "gate", state: "SUCCESS" }],
      }
      : args[1]?.includes("/compare/")
      ? {
        base_commit: { sha: base },
        merge_base_commit: { sha: live.behind ? pr.head : base },
        status: live.behind ? "behind" : "ahead",
      }
      : { permissions: { push: true } };
    return { code: 0, stdout: JSON.stringify(data) };
  };
  await fx.session(SESSION_B);
  await fx.invocation(SESSION_B, "prs web-jam-tools");
  fx.env(SESSION_B).AGY_HOOK_RECORD_PATH = log;
  const options = fx.options(SESSION_B);
  const { runId } = await startRun({ kind: "prs", repository, goal: "PRs" }, options);
  await refreshPullRequestRun(runId, pulls, options);
  const queue = (own = true, recovery = inspect, coordinator = options) =>
    githubQueueSource(runId, coordinator, pulls, recovery, own, (...args) => {
      args[4] = read;
      return githubQueueFacts(...args);
    }, async (path) => String(path) === "/tmp/fix-pr-7" ? String(path) : await Deno.realPath(path));
  const path = "/tmp/fix-pr-7", digest = "c".repeat(64), id = crypto.randomUUID();
  const reserve = async () => {
    await Deno.writeTextFile(log, hook);
    const observed = await queue().inspect(repository, number);
    if (observed.activeAuthor !== false) throw new Error(observed.obstacle ?? "unverified");
    await reserveRepairCheckout(runId, {
      id,
      repository,
      number,
      head,
      headBranch: "feature",
      baseBranch: "dev",
      baseTip: base,
      path,
      status: "reserved",
      draft: true,
    }, options);
    await advanceRepairCheckout(runId, id, "reserved", "created", digest, options);
    await Deno.writeTextFile(log, '{"conversationId":"other"}');
  };
  return { ...fixture, options, runId, queue, live, pathToRepair: path, digest, id, reserve };
}
