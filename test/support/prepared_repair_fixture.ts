/**
 * Shared disposable fixture for "One command for a prepared repair" and "Both surfaces":
 * real local bare Git remote + rebased repair worktree, fake GitHub PR responses, real
 * Codex / Claude Code / Antigravity conversation readers, and worker fixtures for all three tools.
 */
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { installCodex } from "../../src/install-codex/install.ts";
import { readHookRegistrations } from "../../src/install-codex/hooks.ts";
import { installSkills } from "../../src/install-skills/lib.ts";
import { emptyHistory } from "../fixtures/agent_messages.ts";
import {
  addHandoffIntent,
  allowanceForWorker,
  newRunRecord,
  recordHandoffOutcome,
  type RunScope,
  setAssignmentProgress,
  type WorkerTool,
} from "../../src/director/record.ts";
import { readAgyConversation } from "../../src/director/human_messages.ts";
import { invocationDigest } from "../../src/director/invocation.ts";
import { saveRecord } from "../../src/director/store.ts";
import type { DirectorOptions } from "../../src/director/run.ts";
import type { DirectorPushDeps } from "../../src/director/repair_execute.ts";
import type { SnapshotDeps } from "../../src/director/repair_snapshot.ts";
import { urgentScopeFor } from "../../src/director/urgent_selection.ts";
import { ClaudeSession, OPUS_AUTHOR, OPUS_MODEL } from "./claude_fixture.ts";
import {
  ASTRA_AUTHOR,
  ASTRA_MODEL,
  FIXTURE_ROSTER,
  SESSION_A,
  withDirectorFixture,
} from "./director_fixture.ts";
import { runRealGit } from "./director_repair_git.ts";
import { installAlertFixture } from "./codex_alert_fixture.ts";

export type SurfaceKind = "codex" | "claude-code" | "agy";

export interface PreparedRepairEnv {
  root: string;
  home: string;
  stateDir: string;
  bareRemote: string;
  worktree: string;
  checksFile: string;
  fixComment: string;
  repository: string;
  pullRequest: number;
  title: string;
  branch: string;
  baseBranch: string;
  localCommit: string;
  remoteCommit: string;
  baseCommit: string;
  reportedBase: string;
  runId: string;
  assignmentKey: string;
  handoffId: string;
  workerTool: WorkerTool;
  workerSession: string;
  workerAuthor: string;
  sessionId: string;
  directorOptions: DirectorOptions;
  pushDeps: DirectorPushDeps;
  askArgs(overrides?: Partial<Record<string, string>>): string[];
  pushArgs(overrides?: Partial<Record<string, string>>): string[];
  show(text: string): Promise<void>;
  showAsNonCoordinator(text: string): Promise<void>;
  say(text: string): Promise<string>;
  nextIso(): string;
  appendRawTranscriptLine(line: string): Promise<void>;
  transcriptPath(): string;
  historyPath(): string | undefined;
  readRemoteHead(branch?: string): Promise<string>;
  advanceRemoteHead(branch?: string): Promise<string>;
  advanceLocalHead(): Promise<string>;
  advanceBaseTip(): Promise<string>;
  setLivePr(patch: Record<string, unknown>): void;
  events: {
    prompts: string[];
    pushes: string[][];
    posts: Array<{ repo: string; number: number; body: string }>;
  };
  setTerminal(value: boolean): void;
  setConfirm(fn: (message: string) => boolean): void;
  setPost(fn: (repo: string, number: number, path: string) => Promise<number>): void;
}

const WORKER_SESSION = "bbbbbbbb-2222-4222-8222-222222222222";
const FILTERED_URGENT_URL =
  "https://github.com/WebJamApps/JaMmusic/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra";

async function gitEnvRun(args: string[], cwd: string): Promise<{ code: number; stdout: string }> {
  const result = await new Deno.Command("git", {
    args,
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  }).output();
  return { code: result.code, stdout: new TextDecoder().decode(result.stdout) };
}

async function setupWorkerEvidence(
  tool: WorkerTool,
  home: string,
  codexHome: string,
  root: string,
): Promise<{
  model: string;
  author: string;
  effort?: string;
  ultracode?: boolean;
  agyHookRecordPath?: string;
}> {
  if (tool === "codex") {
    const dir = join(codexHome, "sessions/2026/12/27");
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, `rollout-${WORKER_SESSION}.jsonl`),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: WORKER_SESSION, source: "exec", originator: "codex_exec" },
        }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.1-terra" } }),
      ].join("\n") + "\n",
    );
    return { model: "gpt-6.1-terra", author: "Codex — GPT-6.1 Terra" };
  }
  if (tool === "claude-code") {
    const project = join(home, ".claude/projects/fixture-worker");
    await Deno.mkdir(project, { recursive: true });
    await Deno.writeTextFile(
      join(project, `${WORKER_SESSION}.jsonl`),
      [
        JSON.stringify({
          type: "user",
          sessionId: WORKER_SESSION,
          message: { role: "user", content: "/fix-pr" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: WORKER_SESSION,
          effort: "high",
          perTurnEffort: "high",
          message: { role: "assistant", model: "claude-opus-5-5" },
        }),
      ].join("\n") + "\n",
    );
    return {
      model: "claude-opus-5-5",
      author: "Claude Code — Claude Opus",
      effort: "high",
      ultracode: false,
    };
  }
  const hookRecordPath = join(root, "agy-worker-hooks.jsonl");
  await Deno.writeTextFile(
    hookRecordPath,
    JSON.stringify({
      conversationId: WORKER_SESSION,
      modelName: "gemini-4-neon-high",
      transcriptPath: join(root, "worker-transcript.jsonl"),
    }) + "\n",
  );
  return {
    model: "gemini-4-neon-high",
    author: "agy — Gemini Neon",
    effort: "high",
    agyHookRecordPath: hookRecordPath,
  };
}

/**
 * Create a disposable installed home with Codex, Claude Code and Antigravity skill links and
 * verify `readlink -f` resolves every surface's `skills/director` to the canonical clone.
 */
export async function verifyInstalledTestHomeSkillLinks(home: string): Promise<{
  canonicalClone: string;
  codexResolved: string;
  claudeResolved: string;
  agyResolved: string;
}> {
  const actual = fromFileUrl(new URL("../../", import.meta.url));
  const canonicalClone = join(home, "WebJamApps/web-jam-tools");
  await Deno.mkdir(join(canonicalClone, "skills/director"), { recursive: true });
  await Deno.copyFile(
    join(actual, "skills/director/SKILL.md"),
    join(canonicalClone, "skills/director/SKILL.md"),
  );
  await Deno.mkdir(join(canonicalClone, "scripts"), { recursive: true });
  const hooksSh = await Deno.readTextFile(join(actual, "scripts/install-hooks.sh"));
  await Deno.writeTextFile(join(canonicalClone, "scripts/install-hooks.sh"), hooksSh);
  await Deno.mkdir(join(canonicalClone, "codex/rules"), { recursive: true });
  await Deno.copyFile(
    join(actual, "codex/rules/web-jam-tools.rules"),
    join(canonicalClone, "codex/rules/web-jam-tools.rules"),
  );
  const hooksDir = join(home, ".claude/hooks");
  await Deno.mkdir(hooksDir, { recursive: true });
  for (const groups of Object.values(readHookRegistrations(hooksSh, home))) {
    for (const group of groups) {
      const name = group.hooks[0].command.split("/").at(-1)!.slice(0, -1);
      await Deno.writeTextFile(join(hooksDir, name), "#!/bin/sh\nexit 0\n");
    }
  }
  await Deno.mkdir(join(canonicalClone, "hooks"), { recursive: true });
  for (
    const [dir, name] of [["hooks", "codex-permission-alert.sh"], ["scripts", "agent-alert.sh"]]
  ) {
    await Deno.copyFile(join(actual, dir, name), join(canonicalClone, dir, name));
  }
  await installAlertFixture(canonicalClone, home);
  assertEquals(installCodex({ home, repo: canonicalClone }), 0);
  const claudeDest = join(home, ".claude/skills");
  const agyDest = join(home, ".gemini/config/plugins/webjam-tasks/skills");
  const installed = await installSkills({
    repoDir: canonicalClone,
    claudeDest,
    agyDest,
    claudeBackupDest: join(home, ".claude/skills-backups"),
    agyBackupDest: join(home, ".gemini/config/plugins/webjam-tasks/skills-backups"),
    allowUnsafeForTesting: true,
    quiet: true,
  });
  assertEquals(installed.success, true);
  // Host agy installation belongs to web-jam-tools#2584; link the disposable test home here.
  await Deno.mkdir(agyDest, { recursive: true });
  const agyDirectorLink = join(agyDest, "director");
  await Deno.symlink(join(canonicalClone, "skills/director"), agyDirectorLink, { type: "dir" });

  const readlinkF = async (path: string) => {
    const out = await new Deno.Command("readlink", {
      args: ["-f", path],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(out.success, `readlink -f ${path} failed`);
    return new TextDecoder().decode(out.stdout).trim();
  };
  const expected = await readlinkF(join(canonicalClone, "skills/director"));
  const codexResolved = await readlinkF(join(home, ".codex/skills/director"));
  const claudeResolved = await readlinkF(join(home, ".claude/skills/director"));
  const agyResolved = await readlinkF(agyDirectorLink);
  assertEquals(codexResolved, expected);
  assertEquals(claudeResolved, expected);
  assertEquals(agyResolved, expected);
  return { canonicalClone, codexResolved, claudeResolved, agyResolved };
}

export async function withPreparedRepairFixture(
  config: {
    surface?: SurfaceKind;
    scopeKind?: "urgent" | "epic";
    workerTool?: WorkerTool;
    repository?: string;
    pullRequest?: number;
    branch?: string;
    title?: string;
  },
  fn: (env: PreparedRepairEnv) => Promise<void>,
): Promise<void> {
  const surface = config.surface ?? "codex";
  const scopeKind = config.scopeKind ?? "urgent";
  const workerTool = config.workerTool ?? "codex";
  const repository = config.repository ?? "WebJamApps/JaMmusic";
  const pullRequest = config.pullRequest ?? 1576;
  const branch = config.branch ?? "repair";
  const baseBranch = "dev";
  const title = config.title ?? "JaMmusic outreach tests";
  const runId = "20261227T000000Z-15760001";
  const assignmentKey = `${repository}#${pullRequest}`;
  const handoffId = "handoff-1576";

  await withDirectorFixture(async (fx) => {
    const home = fx.env(SESSION_A).HOME;
    const codexHome = fx.env(SESSION_A).CODEX_HOME;
    const bareRemote = join(fx.root, "remotes", `${repository.replace("/", "_")}.git`);
    const worktree = join(fx.root, `fix-pr-${pullRequest}`);
    await Deno.mkdir(bareRemote, { recursive: true });
    await runRealGit(bareRemote, ["init", "--bare", "-b", baseBranch]);

    await Deno.mkdir(worktree, { recursive: true });
    await runRealGit(worktree, ["init", "-b", baseBranch]);
    await runRealGit(worktree, ["config", "core.hooksPath", "/dev/null"]);
    await runRealGit(worktree, ["config", "commit.gpgsign", "false"]);
    await runRealGit(worktree, ["config", "user.name", "Fixture"]);
    await runRealGit(worktree, ["config", "user.email", "fixture@example.invalid"]);
    await runRealGit(worktree, ["remote", "add", "origin", bareRemote]);

    // 1. Initial base commit on dev, pushed to bare remote.
    await Deno.writeTextFile(join(worktree, "base.txt"), "base\n");
    await runRealGit(worktree, ["add", "--all"]);
    await runRealGit(worktree, ["commit", "-qm", "chore: initial base"]);
    const reportedBase = await runRealGit(worktree, ["rev-parse", "HEAD"]);
    await runRealGit(worktree, ["push", "-u", "origin", baseBranch]);

    // 2. Original PR branch commit pushed to bare remote (remoteCommit).
    await runRealGit(worktree, ["checkout", "-b", branch]);
    await Deno.writeTextFile(join(worktree, "outreach.test.ts"), "export const ok = true;\n");
    await runRealGit(worktree, ["add", "--all"]);
    await runRealGit(worktree, ["commit", "-qm", "test: outreach tests"]);
    const remoteCommit = await runRealGit(worktree, ["rev-parse", "HEAD"]);
    await runRealGit(worktree, ["push", "-u", "origin", branch]);

    // 3. Advance dev on bare remote (baseCommit).
    await runRealGit(worktree, ["checkout", baseBranch]);
    await Deno.writeTextFile(join(worktree, "upstream.txt"), "upstream\n");
    await runRealGit(worktree, ["add", "--all"]);
    await runRealGit(worktree, ["commit", "-qm", "feat: upstream change"]);
    const baseCommit = await runRealGit(worktree, ["rev-parse", "HEAD"]);
    await runRealGit(worktree, ["push", "origin", baseBranch]);

    // 4. Rebase PR branch locally onto new dev (rewriting history -> localCommit).
    await runRealGit(worktree, ["checkout", branch]);
    await runRealGit(worktree, ["rebase", baseBranch]);
    const localCommit = await runRealGit(worktree, ["rev-parse", "HEAD"]);
    assert(localCommit !== remoteCommit);

    const workerMeta = await setupWorkerEvidence(workerTool, home, codexHome, fx.root);
    const checksFile = join(fx.root, `fix-pr-${pullRequest}-checks.json`);
    const writeChecks = async (local: string, base: string) => {
      await Deno.writeTextFile(
        checksFile,
        JSON.stringify({
          localCommit: local,
          baseCommit: base,
          checks: [{ name: "deno task check", result: "passed" }],
        }),
      );
    };
    await writeChecks(localCommit, baseCommit);

    const fixComment = join(fx.root, `fix-pr-${pullRequest}-comment.md`);
    await Deno.writeTextFile(
      fixComment,
      `- Rebased onto latest ${baseBranch} and re-ran local checks.\n\n🤖 Fixed by ${workerMeta.author}\n`,
    );

    const invocationText = scopeKind === "urgent"
      ? (surface === "codex"
        ? `$director ${FILTERED_URGENT_URL}`
        : `/director ${FILTERED_URGENT_URL}`)
      : (surface === "codex"
        ? `$director work Epic 2352 in ${repository}`
        : `/director work Epic 2352 in ${repository}`);
    const scope: RunScope = scopeKind === "urgent"
      ? urgentScopeFor(repository, "JaMmusic urgent queue", FILTERED_URGENT_URL)
      : { kind: "epic", repository, epic: 2352, goal: "JaMmusic epic" };

    // Set up coordinator session per surface.
    let claude: ClaudeSession | undefined;
    let agyTranscript = "";
    let agyHistory = "";
    let agyStep = 0;
    let clock = Date.now();
    const nextIso = () => {
      clock = Math.max(clock + 5, Date.now() + 5);
      return new Date(clock).toISOString();
    };

    let invocationId: string;
    let invocationTimestamp: string;
    let directorOptions: DirectorOptions;
    let coordinatorAuthor = ASTRA_AUTHOR;
    let coordinatorTool: "codex" | "claude-code" = "codex";

    if (surface === "codex") {
      await fx.session(SESSION_A);
      invocationTimestamp = nextIso();
      invocationId = await fx.human(
        SESSION_A,
        invocationText,
        new Date(invocationTimestamp),
      );
      directorOptions = fx.options(SESSION_A);
    } else if (surface === "claude-code") {
      claude = new ClaudeSession(fx, SESSION_A);
      const args = scopeKind === "urgent" ? FILTERED_URGENT_URL : `work Epic 2352 in ${repository}`;
      invocationTimestamp = nextIso();
      invocationId = await claude.command(args, { timestamp: invocationTimestamp });
      await claude.call();
      coordinatorAuthor = OPUS_AUTHOR;
      coordinatorTool = "claude-code";
      directorOptions = claude.options({
        stateDir: fx.stateDir,
        readRoster: () => Promise.resolve([...FIXTURE_ROSTER]),
      });
    } else {
      // Disposable agy/Antigravity host fixture backed by real transcript.jsonl + history.jsonl + agent-messages.
      await fx.session(SESSION_A);
      emptyHistory(home);
      const logsDir = join(
        home,
        ".gemini/antigravity-cli/brain",
        SESSION_A,
        ".system_generated/logs",
      );
      await Deno.mkdir(logsDir, { recursive: true });
      agyTranscript = join(logsDir, "transcript.jsonl");
      agyHistory = join(home, ".gemini/antigravity-cli/history.jsonl");
      invocationTimestamp = nextIso();
      invocationId = String(agyStep++);
      await Deno.writeTextFile(
        agyTranscript,
        JSON.stringify({
          step_index: Number(invocationId),
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          conversationId: SESSION_A,
          created_at: invocationTimestamp,
          content: `<USER_REQUEST>\n${invocationText}\n</USER_REQUEST>`,
        }) + "\n",
      );
      // First message omits conversationId to exercise the unique-first-message history rule.
      await Deno.writeTextFile(
        agyHistory,
        JSON.stringify({ timestamp: invocationTimestamp, text: invocationText }) + "\n",
      );
      const readAgy = async () => {
        const raw = await Deno.readTextFile(agyTranscript);
        const historyRaw = await Deno.readTextFile(agyHistory);
        return readAgyConversation(SESSION_A, raw, home, { historyRaw });
      };
      directorOptions = fx.options(SESSION_A, {
        readConversation: () => readAgy(),
        readInvocation: async () => {
          const conv = await readAgy();
          const first = conv.find((m) => "josh" in m);
          assert(first && "josh" in first);
          return {
            sessionId: SESSION_A,
            messageId: first.josh.messageId,
            timestamp: first.josh.timestamp,
            digest: await invocationDigest(first.josh.text),
            arguments: scopeKind === "urgent"
              ? FILTERED_URGENT_URL
              : `work Epic 2352 in ${repository}`,
          };
        },
      });
    }

    const baseEnv = directorOptions.env!;
    const mergedEnv = (name: string) =>
      name === "AGY_HOOK_RECORD_PATH" && workerMeta.agyHookRecordPath
        ? workerMeta.agyHookRecordPath
        : baseEnv(name);

    const livePr: Record<string, unknown> = {
      number: pullRequest,
      state: "OPEN",
      title,
      headRefName: branch,
      headRefOid: remoteCommit,
      baseRefOid: reportedBase,
      baseRefName: baseBranch,
      headRepository: { nameWithOwner: repository },
      isCrossRepository: false,
    };

    const runGitForSnapshot = async (args: string[], cwd: string) => {
      if (
        args[0] === "remote" && args[1] === "get-url" &&
        args.includes("--push") && args.at(-1) === "origin"
      ) {
        return { code: 0, stdout: `https://github.com/${repository}.git\n` };
      }
      return await gitEnvRun(args, cwd);
    };

    const snapshotDeps: Omit<SnapshotDeps, "allowOpenQuestionId"> = {
      stateDir: fx.stateDir,
      env: mergedEnv,
      readCallerAncestry: directorOptions.readCallerAncestry,
      readCallShells: directorOptions.readCallShells,
      readRoster: () => Promise.resolve([...FIXTURE_ROSTER]),
      readConversation: directorOptions.readConversation,
      runGit: runGitForSnapshot,
      readPr: () => Promise.resolve({ ...livePr }),
    };

    directorOptions = {
      ...directorOptions,
      env: mergedEnv,
      repairSnapshotDeps: snapshotDeps,
      repairChecksFile: checksFile,
    };

    const now = nextIso();
    let rec = newRunRecord({
      runId,
      scope,
      coordinator: {
        tool: coordinatorTool,
        sessionId: SESSION_A,
        author: coordinatorAuthor,
        invocation: {
          messageId: invocationId,
          timestamp: invocationTimestamp,
          digest: await invocationDigest(invocationText),
        },
      },
      now,
    });
    const workerSpec = {
      tool: workerTool,
      model: workerMeta.model,
      ...(workerMeta.effort ? { effort: workerMeta.effort } : {}),
      ...(workerMeta.ultracode !== undefined ? { ultracode: workerMeta.ultracode } : {}),
    };
    rec = addHandoffIntent(
      rec,
      {
        repository,
        number: pullRequest,
        skill: "fix-pr",
        worker: workerSpec,
      },
      handoffId,
      now,
    );
    rec = recordHandoffOutcome(
      rec,
      assignmentKey,
      handoffId,
      {
        reportedModel: workerMeta.model,
        sessionRef: WORKER_SESSION,
        ...(workerMeta.effort ? { observedEffort: workerMeta.effort } : {}),
        ...(workerMeta.ultracode !== undefined
          ? { observedUltracode: workerMeta.ultracode ? "on" as const : "off" as const }
          : {}),
      },
      now,
    );
    rec = setAssignmentProgress(rec, assignmentKey, handoffId, {
      worktree,
      pullRequest: { number: pullRequest },
    });
    rec.assignments[0].allowance = allowanceForWorker(rec.assignments[0].worker);
    await saveRecord(rec, { stateDir: fx.stateDir });

    const events = {
      prompts: [] as string[],
      pushes: [] as string[][],
      posts: [] as Array<{ repo: string; number: number; body: string }>,
    };
    let isTerminal = true;
    let confirmFn = (_msg: string) => true;
    let postFn = async (repo: string, number: number, path: string) => {
      events.posts.push({ repo, number, body: await Deno.readTextFile(path) });
      return 0;
    };

    const pushDeps: DirectorPushDeps = {
      store: { stateDir: fx.stateDir },
      context: snapshotDeps,
      isTerminal: () => isTerminal,
      confirm: (message) => {
        events.prompts.push(message);
        return confirmFn(message);
      },
      push: async (gitArgs, cwd) => {
        events.pushes.push(gitArgs);
        const res = await gitEnvRun(gitArgs, cwd);
        if (res.code === 0) {
          livePr.headRefOid = await runRealGit(bareRemote, ["rev-parse", `refs/heads/${branch}`]);
        }
        return res.code;
      },
      post: (repo, number, path) => postFn(repo, number, path),
    };

    const show = async (text: string) => {
      const ts = nextIso();
      if (surface === "codex") {
        await fx.shown(SESSION_A, text, new Date(ts));
      } else if (surface === "claude-code") {
        await claude!.reply([{ type: "text", text }], { timestamp: ts });
      } else {
        const step = agyStep++;
        await Deno.writeTextFile(
          agyTranscript,
          JSON.stringify({
            step_index: step,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-4-neon-high",
            conversationId: SESSION_A,
            created_at: ts,
            content: text,
          }) + "\n",
          { append: true },
        );
      }
    };

    const showAsNonCoordinator = async (text: string) => {
      const ts = nextIso();
      if (surface === "codex") {
        await fx.switchModel(SESSION_A, "gpt-6.2-sol");
        await fx.shown(SESSION_A, text, new Date(ts));
        await fx.switchModel(SESSION_A, ASTRA_MODEL);
      } else if (surface === "claude-code") {
        claude!.model = "claude-sonnet-5-6";
        await claude!.reply([{ type: "text", text }], { timestamp: ts });
        claude!.model = OPUS_MODEL;
      } else {
        const step = agyStep++;
        await Deno.writeTextFile(
          agyTranscript,
          JSON.stringify({
            step_index: step,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-helium-high",
            conversationId: SESSION_A,
            created_at: ts,
            content: text,
          }) + "\n",
          { append: true },
        );
      }
    };

    const say = async (text: string): Promise<string> => {
      const ts = nextIso();
      if (surface === "codex") {
        return await fx.human(SESSION_A, text, new Date(ts));
      } else if (surface === "claude-code") {
        const id = await claude!.row({
          type: "attachment",
          timestamp: ts,
          attachment: {
            type: "queued_command",
            prompt: text,
            commandMode: "prompt",
            origin: { kind: "human" },
          },
        });
        await claude!.call();
        return id;
      } else {
        const step = agyStep++;
        await Deno.writeTextFile(
          agyTranscript,
          JSON.stringify({
            step_index: step,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            conversationId: SESSION_A,
            created_at: ts,
            content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
          }) + "\n",
          { append: true },
        );
        await Deno.writeTextFile(
          agyHistory,
          JSON.stringify({ conversationId: SESSION_A, timestamp: ts, text }) + "\n",
          { append: true },
        );
        return String(step);
      }
    };

    const transcriptPath = () =>
      surface === "codex"
        ? fx.sessionPath(SESSION_A)
        : surface === "claude-code"
        ? claude!.path
        : agyTranscript;

    const envObj: PreparedRepairEnv = {
      root: fx.root,
      home,
      stateDir: fx.stateDir,
      bareRemote,
      worktree,
      checksFile,
      fixComment,
      repository,
      pullRequest,
      title,
      branch,
      baseBranch,
      localCommit,
      remoteCommit,
      baseCommit,
      reportedBase,
      runId,
      assignmentKey,
      handoffId,
      workerTool,
      workerSession: WORKER_SESSION,
      workerAuthor: workerMeta.author,
      sessionId: SESSION_A,
      directorOptions,
      pushDeps,
      askArgs: (overrides = {}) => [
        "ask",
        overrides.runId ?? runId,
        overrides.assignment ?? assignmentKey,
        "--force-push",
        "--handoff",
        overrides.handoff ?? handoffId,
        "--target",
        overrides.target ?? `${repository}#${pullRequest}`,
        "--repo-dir",
        overrides.repoDir ?? worktree,
        "--expected-local",
        overrides.localCommit ?? envObj.localCommit,
        "--expected-remote",
        overrides.remoteCommit ?? envObj.remoteCommit,
        "--expected-base",
        overrides.baseCommit ?? envObj.baseCommit,
        "--checks-file",
        overrides.checksFile ?? checksFile,
        "--reason",
        overrides.reason ?? `Rebased onto latest ${baseBranch} after upstream merge`,
        "--outstanding-ci",
        overrides.outstandingCi ?? "None",
      ],
      pushArgs: (overrides = {}) => [
        "--director-run",
        overrides.runId ?? runId,
        "--assignment",
        overrides.assignment ?? assignmentKey,
        "--handoff",
        overrides.handoff ?? handoffId,
        "--target",
        overrides.target ?? `${repository}#${pullRequest}`,
        "--expected-local",
        overrides.localCommit ?? envObj.localCommit,
        "--expected-remote",
        overrides.remoteCommit ?? envObj.remoteCommit,
        "--expected-base",
        overrides.baseCommit ?? envObj.baseCommit,
        "--checks-file",
        overrides.checksFile ?? checksFile,
        "--fix-comment",
        overrides.fixComment ?? fixComment,
        "--force-with-lease",
      ],
      show,
      showAsNonCoordinator,
      say,
      nextIso,
      appendRawTranscriptLine: (line) =>
        Deno.writeTextFile(transcriptPath(), line + "\n", { append: true }),
      transcriptPath,
      historyPath: () => (surface === "agy" ? agyHistory : undefined),
      readRemoteHead: (b = branch) => runRealGit(bareRemote, ["rev-parse", `refs/heads/${b}`]),
      advanceRemoteHead: async (b = branch) => {
        const clone = join(fx.root, `contributor-${crypto.randomUUID().slice(0, 8)}`);
        await runRealGit(fx.root, ["clone", "-q", "-b", b, bareRemote, clone]);
        await runRealGit(clone, ["config", "user.name", "Other"]);
        await runRealGit(clone, ["config", "user.email", "other@example.invalid"]);
        await runRealGit(clone, ["config", "commit.gpgsign", "false"]);
        await Deno.writeTextFile(join(clone, "concurrent.txt"), crypto.randomUUID() + "\n");
        await runRealGit(clone, ["add", "--all"]);
        await runRealGit(clone, ["commit", "-qm", "chore: concurrent contributor push"]);
        const sha = await runRealGit(clone, ["rev-parse", "HEAD"]);
        await runRealGit(clone, ["push", "origin", b]);
        livePr.headRefOid = sha;
        return sha;
      },
      advanceLocalHead: async () => {
        await Deno.writeTextFile(join(worktree, "extra.txt"), crypto.randomUUID() + "\n");
        await runRealGit(worktree, ["add", "--all"]);
        await runRealGit(worktree, ["commit", "-qm", "chore: local change"]);
        return await runRealGit(worktree, ["rev-parse", "HEAD"]);
      },
      advanceBaseTip: async () => {
        const clone = join(fx.root, `base-adv-${crypto.randomUUID().slice(0, 8)}`);
        await runRealGit(fx.root, ["clone", "-q", "-b", baseBranch, bareRemote, clone]);
        await runRealGit(clone, ["config", "user.name", "Other"]);
        await runRealGit(clone, ["config", "user.email", "other@example.invalid"]);
        await runRealGit(clone, ["config", "commit.gpgsign", "false"]);
        await Deno.writeTextFile(join(clone, "dev-adv.txt"), crypto.randomUUID() + "\n");
        await runRealGit(clone, ["add", "--all"]);
        await runRealGit(clone, ["commit", "-qm", "chore: dev advance"]);
        const sha = await runRealGit(clone, ["rev-parse", "HEAD"]);
        await runRealGit(clone, ["push", "origin", baseBranch]);
        return sha;
      },
      setLivePr: (patch) => Object.assign(livePr, patch),
      events,
      setTerminal: (value) => {
        isTerminal = value;
      },
      setConfirm: (fn) => {
        confirmFn = fn;
      },
      setPost: (fn) => {
        postFn = fn;
      },
    };

    await fn(envObj);
  });
}
