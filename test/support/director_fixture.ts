import { emptyHistory } from "../fixtures/agent_messages.ts";
import { join } from "@std/path";
import type { DirectorOptions } from "../../src/director/run.ts";
import type { PullRequest } from "../../src/director/pull_requests.ts";
import type { RunScope } from "../../src/director/record.ts";
import { ownershipLockPath, runPaths } from "../../src/director/store.ts";

export const SESSION_A = "0a0a0a0a-1111-4aaa-8aaa-0a0a0a0a0a0a";
export const SESSION_B = "0b0b0b0b-2222-4bbb-8bbb-0b0b0b0b0b0b";
export const SESSION_C = "0c0c0c0c-3333-4ccc-8ccc-0c0c0c0c0c0c";

export const ASTRA_MODEL = "gpt-6.3-astra";
export const ASTRA_AUTHOR = "Codex — GPT-6.3 Astra";

/** A fixed roster so in-process tests do not depend on the shell probe. */
export const FIXTURE_ROSTER = [
  "Gemini Neon",
  "Claude Opus",
  "GPT-6.1 Terra",
  "GPT-6.2 Sol",
  "GPT-6.3 Astra",
];

/** session_meta of a session Josh started in the Codex TUI. */
export const HUMAN_META = { source: "cli", originator: "codex-tui" };

/** Simulate enough Codex capacity for the retained review and a subsequent worker. */
export const codexReviewBudget = () => ({
  allowanceMinimums: { codex: 0.1 },
  readAllowanceBalances: () => Promise.resolve({ codex: [0.9] }),
});

export const EPIC_SCOPE = {
  kind: "epic" as const,
  repository: "WebJamApps/web-jam-tools",
  epic: 2352,
  goal: "Director Epic",
} satisfies RunScope;

export const URGENT_SCOPE = {
  kind: "urgent" as const,
  repository: "WebJamApps/web-jam-back",
  goal: "Urgent issues in web-jam-back",
} satisfies RunScope;

export interface DirectorFixture {
  root: string;
  codexHome: string;
  stateDir: string;
  /** Write (or replace) a session's rollout with one session_meta and one turn_context. */
  session(
    id: string,
    input?: { model?: string; meta?: Record<string, unknown>; at?: Date },
  ): Promise<string>;
  /** Append a newer turn, as a model switch inside the session would. */
  switchModel(id: string, model: string): Promise<void>;
  invocation(id: string, args: string, timestamp?: Date | string): Promise<void>;
  human(id: string, text: string, timestamp?: Date | string): Promise<string>;
  /** The coordinator shows Josh some text. */
  shown(id: string, text: string, at?: Date): Promise<void>;
  sessionPath(id: string): string;
  env(id: string): Record<string, string>;
  options(id: string, extra?: Partial<DirectorOptions>): DirectorOptions;
}

/** Keep installed-command tests offline even on a laptop with live subscription tools. */
export async function stubDirectorServices(bin: string): Promise<void> {
  for (const tool of ["tmux", "claude", "agy", "notify-send", "gdbus"]) {
    const exit = tool === "notify-send" || tool === "gdbus" ? 0 : 1;
    await Deno.writeTextFile(join(bin, tool), `#!/bin/sh\nexit ${exit}\n`, { mode: 0o755 });
  }
}

/**
 * Install the scripts so that Director sees no headless agents outside its own run. It counts them on
 * the whole machine, where real workers and the fakes of other test files would take its places.
 */
export async function linkScriptsWithoutExternalJobs(actual: string, root: string): Promise<void> {
  await Deno.mkdir(join(root, "scripts"));
  for await (const { name } of Deno.readDir(join(actual, "scripts"))) {
    const original = join(actual, "scripts", name), destination = join(root, "scripts", name);
    if (name !== "director.ts") {
      await Deno.symlink(original, destination);
      continue;
    }
    const call = "directorCommand(Deno.args, { assessmentInput, watchReady })";
    const source = await Deno.readTextFile(original);
    if (!source.includes(call)) throw new Error("Director CLI call was not found");
    const isolated = call.replace(
      "watchReady }",
      "watchReady, director: { readExternalJobs: () => Promise.resolve([]) } }",
    );
    await Deno.writeTextFile(destination, source.replace(call, isolated));
  }
}

export async function withDirectorFixture(
  test: (fixture: DirectorFixture) => Promise<void>,
  directory?: string,
): Promise<void> {
  if (directory) await Deno.mkdir(directory, { recursive: true });
  const root = await Deno.makeTempDir({
    prefix: "director-",
    ...(directory ? { dir: directory } : {}),
  });
  emptyHistory(join(root, "home"));
  const codexHome = join(root, "codex");
  const stateDir = join(root, "state", "director");
  const sessionDir = join(codexHome, "sessions", "2026", "12", "18");
  await Deno.mkdir(sessionDir, { recursive: true });
  const sessionPath = (id: string) => join(sessionDir, `rollout-2026-12-18T09-00-00-${id}.jsonl`);
  const envs = new Map<string, Record<string, string>>();
  const fixture: DirectorFixture = {
    root,
    codexHome,
    stateDir,
    sessionPath,
    async session(id, input = {}) {
      const meta = { id, ...(input.meta ?? HUMAN_META) };
      const lines = [
        JSON.stringify({ type: "session_meta", payload: meta }),
        JSON.stringify({ type: "turn_context", payload: { model: input.model ?? ASTRA_MODEL } }),
      ];
      await Deno.writeTextFile(sessionPath(id), lines.join("\n") + "\n");
      await fixture.invocation(id, "work on the Director epic", input.at);
      return sessionPath(id);
    },
    async invocation(id, args, timestamp) {
      await fixture.human(id, `$director ${args}`, timestamp);
    },
    async human(id, text, timestamp) {
      const iso = timestamp === undefined
        ? new Date().toISOString()
        : typeof timestamp === "string"
        ? timestamp
        : timestamp.toISOString();
      const messageId = crypto.randomUUID();
      await Deno.writeTextFile(
        sessionPath(id),
        JSON.stringify({
          type: "response_item",
          timestamp: iso,
          payload: {
            type: "message",
            role: "user",
            id: messageId,
            internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
            content: [{ type: "input_text", text }],
          },
        }) + "\n",
        { append: true },
      );
      return messageId;
    },
    async shown(id, text, at = new Date()) {
      await Deno.writeTextFile(
        sessionPath(id),
        JSON.stringify({
          type: "response_item",
          timestamp: at.toISOString(),
          payload: {
            type: "message",
            role: "assistant",
            id: crypto.randomUUID(),
            phase: "final_answer",
            content: [{ type: "output_text", text }],
          },
        }) + "\n",
        { append: true },
      );
    },
    async switchModel(id, model) {
      await Deno.writeTextFile(
        sessionPath(id),
        JSON.stringify({ type: "turn_context", payload: { model } }) + "\n",
        { append: true },
      );
    },
    env(id) {
      if (!envs.has(id)) {
        envs.set(id, {
          HOME: join(root, "home"),
          CODEX_HOME: codexHome,
          CODEX_THREAD_ID: id,
          TERM_SESSION_ID: "fixture",
        });
      }
      return envs.get(id)!;
    },
    options(id, extra = {}) {
      const env = fixture.env(id);
      return {
        stateDir,
        env: (name) => env[name],
        readRoster: () => Promise.resolve([...FIXTURE_ROSTER]),
        readCallerAncestry: () => Promise.resolve(["bash", "codex", "tmux"]),
        readExternalJobs: () => Promise.resolve([]),
        ...(!extra.env && !extra.readTmuxPane && !env.TMUX && !env.TMUX_PANE && !env.TTY &&
            env.TERM_SESSION_ID === "fixture"
          ? {
            readTerminalOrigin: () =>
              Promise.resolve({ kind: "session" as const, id: "session:fixture" }),
          }
          : {}),
        readPullRequest: (repository, number) =>
          Promise.resolve(openPullRequest(repository, number)),
        // Simulated workers have no real provider transcript or local process to inspect.
        inspectAllowanceWorker: () => Promise.resolve({ worker: "stopped", worktree: "unknown" }),
        lockWaitMs: 5_000,
        ...extra,
      };
    },
  };
  try {
    await test(fixture);
  } finally {
    await Deno.chmod(root, 0o700).catch(() => {});
    await Deno.remove(root, { recursive: true });
  }
}

/** Whether somebody holds the ownership lock and the lock of this run right now. */
export const locksHeld = (runId: string, options: DirectorOptions): boolean[] =>
  [ownershipLockPath(options), runPaths(runId, options).lock].map((path) => {
    using lock = Deno.openSync(path, { write: true });
    return !lock.tryLockSync(true);
  });
/** What GitHub answers for an open pull request. */
export const openPullRequest = (repository: string, number: number): PullRequest => ({
  repository,
  number,
  title: `PR ${number}`,
  state: "open",
  draft: false,
  owner: "author",
  headRepository: repository,
  headBranch: "feature",
  head: "a".repeat(40),
  baseBranch: "dev",
  base: "b".repeat(40),
});

/** Every file under `dir` with its bytes, so a refused action can be shown to change nothing. */
export async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function walk(path: string): Promise<void> {
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(path));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory) await walk(child);
      else files[child] = await Deno.readTextFile(child);
    }
  }
  await walk(dir);
  return files;
}
/** Persist fixture launcher evidence independently of the file selected for recovery. */
export async function recordFixtureRefusal(
  path: string,
  trace: import("../../src/director/recovery.ts").TrustedLaunchTrace,
  overrides: {
    aggregated_output?: string;
    command?: string[];
    status?: string;
    exit_code?: number;
  } = {},
) {
  const event = {
    type: "event_msg",
    timestamp: trace.stoppedAt,
    payload: {
      type: "item_completed",
      item: {
        type: "CommandExecution",
        id: crypto.randomUUID(),
        status: "failed",
        exit_code: 1,
        command: [
          "/bin/bash",
          "-lc",
          `deno task --config ~/WebJamApps/web-jam-tools/deno.json director resume-agy ${trace.runId} ${trace.key} 'Continue work'`,
        ],
        aggregated_output:
          "Task director bash -c 'exec deno run scripts/director.ts' director\nThe caller is not a direct Codex invocation\n",
        ...overrides,
      },
    },
  };
  await Deno.writeTextFile(path, JSON.stringify(event) + "\n", { append: true });
}
