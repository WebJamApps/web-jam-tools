/** A standalone draft in a real checkout, and the recorded session of the author that pushed it. */
import { join } from "@std/path";
import type { PullRequest } from "../../src/director/pull_requests.ts";
import type { DirectorOptions } from "../../src/director/run.ts";
import { releaseDraft } from "../../src/director/draft_release.ts";
import { ClaudeSession } from "./claude_fixture.ts";
import { type DirectorFixture, SESSION_B } from "./director_fixture.ts";

export const DRAFT_REPO = "WebJamApps/web-jam-tools";
export const PUSH =
  'deno task --config ~/WebJamApps/web-jam-tools/deno.json push --repo-dir "$PWD"';
export const RELEASE =
  "deno task --config ~/WebJamApps/web-jam-tools/deno.json director release-draft web-jam-tools 7";

/** How one command ran. Times are in milliseconds. */
interface Ran {
  start: number;
  end?: number;
  cwd?: string;
  output?: string;
  model?: string;
  failed?: boolean;
}

export interface DraftAuthor {
  signature: string;
  /** Add a finished command to the session record. */
  ran(command: string, how: Ran): Promise<void>;
  /** Start a command now. The returned function records its end. */
  begin(command: string): Promise<(output: string) => Promise<void>>;
  /** Turn the session into one that Josh did not start. */
  asHelper(): Promise<void>;
  options(extra?: Partial<DirectorOptions>, env?: Record<string, string>): DirectorOptions;
  path: string;
}

/** A Codex session and its author, which is the fixture's own one unless a test names another. */
export async function codexDraftAuthor(
  fx: DirectorFixture,
  { session = SESSION_B, own = "gpt-6.2-sol", signature = "Codex — GPT-6.2 Sol" } = {},
): Promise<DraftAuthor> {
  const path = await fx.session(session, { model: own });
  let count = 0;
  const write = async (type: string, ...payloads: Record<string, unknown>[]) => {
    const rows = payloads.map((payload) => JSON.stringify({ type, payload }) + "\n");
    await Deno.writeTextFile(path, rows.join(""), { append: true });
  };
  const startTurn = async (model = own) => {
    const turn_id = `turn-${++count}`;
    await write("event_msg", { type: "task_started", turn_id });
    await write("turn_context", { turn_id, model });
    return turn_id;
  };
  const endTurn = async (turn_id: string, command: string, how: Ran) => {
    await write("event_msg", {
      type: "item_completed",
      thread_id: session,
      turn_id,
      started_at_ms: how.start,
      completed_at_ms: how.end ?? how.start + 1200,
      item: {
        type: "CommandExecution",
        id: `command-${turn_id}`,
        command: ["/bin/bash", "-lc", command],
        ...(how.cwd ? { cwd: how.cwd } : {}),
        status: how.failed ? "failed" : "completed",
        exit_code: how.failed ? 1 : 0,
        aggregated_output: how.output ?? "",
      },
    }, { type: "task_complete", turn_id });
  };
  return {
    signature,
    path,
    ran: async (command, how) => await endTurn(await startTurn(how.model), command, how),
    begin: async (command) => {
      const start = Date.now(), turn = await startTurn();
      return (output) => endTurn(turn, command, { start, end: Date.now(), output });
    },
    asHelper: async () => {
      const text = await Deno.readTextFile(path);
      await Deno.writeTextFile(
        path,
        text.replace('"source":"cli"', '"source":{"subagent":{"thread_spawn":{"depth":1}}}'),
      );
    },
    options: (extra = {}, env = {}) => {
      const vars: Record<string, string> = { ...fx.env(session), ...env };
      return fx.options(session, { env: (name) => vars[name], ...extra });
    },
  };
}

async function claudeDraftAuthor(fx: DirectorFixture): Promise<DraftAuthor> {
  const session = new ClaudeSession(fx, SESSION_B);
  await session.say("Please build this");
  let count = 0;
  return {
    signature: "Claude Code — Opus 5.6",
    path: session.path,
    ran: async (command, how) => {
      const id = `toolu_past${++count}`, model = session.model;
      const cwd = how.cwd ? { cwd: how.cwd } : {};
      const failure = `Exit code 1\n${how.output ?? ""}`;
      session.model = how.model ?? model;
      await session.reply(
        [{ type: "tool_use", id, name: "Bash", input: { command } }],
        { timestamp: new Date(how.start).toISOString(), ...cwd },
      );
      session.model = model;
      await session.row({
        type: "user",
        timestamp: new Date(how.end ?? how.start + 1200).toISOString(),
        ...cwd,
        toolUseResult: how.failed ? `Error: ${failure}` : { stdout: how.output ?? "" },
        message: {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: id,
            content: how.failed ? failure : "",
            is_error: how.failed,
          }],
        },
      });
      await session.reply();
    },
    begin: async (command) => {
      const id = await session.call(command);
      return async (stdout) => {
        await session.result(id, { stdout });
        await session.reply();
      };
    },
    asHelper: async () => {
      // A helper's command is only in the helper's own record.
      await session.helperCall(RELEASE);
    },
    options: (extra = {}, env = {}) => session.options(extra, env),
  };
}

export const DRAFT_AUTHORS = {
  Codex: (fx: DirectorFixture) => codexDraftAuthor(fx),
  "Claude Code": claudeDraftAuthor,
};

export async function draftFixture(fx: DirectorFixture, author: DraftAuthor) {
  const home = fx.env(SESSION_B).HOME;
  const root = join(home, DRAFT_REPO), checkout = join(fx.root, "author");
  const headBranch = "feature/standalone", tracking = `refs/remotes/origin/${headBranch}`;
  await Deno.mkdir(root, { recursive: true });
  const git = async (args: string[], cwd = checkout, env: Record<string, string> = {}) => {
    const out = await new Deno.Command("git", {
      cwd,
      args: ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
      env: {
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
        ...env,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };
  await git(["init", "-b", "dev"], root);
  const origin = "https://github.com/" + DRAFT_REPO + ".git";
  await git(["remote", "add", "origin", origin], root);
  // Keep the fixture's origin stable when the host rewrites GitHub HTTPS remotes.
  await git(["config", `url.${origin}.insteadOf`, origin], root);
  await git(["commit", "--allow-empty", "-m", "base"], root);
  const base = await git(["rev-parse", "HEAD"], root);
  await git(["worktree", "add", "-b", headBranch, checkout], root);
  const pr: PullRequest = {
    repository: DRAFT_REPO,
    number: 7,
    title: "Standalone",
    state: "open",
    draft: true,
    owner: "author",
    headRepository: DRAFT_REPO,
    headBranch,
    head: base,
    base,
    baseBranch: "dev",
  };
  let body = `Draft\n\n🤖 Work by ${author.signature}`;
  const comments: Array<{ id: string; body: string }> = [];
  const pulls = { read: () => Promise.resolve({ ...pr }) };
  const source = {
    read: () =>
      Promise.resolve({
        ref: { repo: DRAFT_REPO, number: 7 },
        head: pr.head,
        baseTip: base,
        baseBranch: "dev",
        draft: pr,
        body,
        commits: [pr.head],
        comments,
      }),
    label: () => Promise.resolve("Sol"),
  };
  // Each push is a minute after the last, and all are over before now.
  let pushes = 0;
  return {
    git,
    root,
    checkout,
    origin,
    tracking,
    base,
    pr,
    pulls,
    source,
    comments,
    sign: (text: string) => body = text,
    /** Commit, and record the push that Git and the author's session would both show. */
    async publish(
      { command = PUSH, by = author, ...how }: Partial<Ran> & {
        command?: string;
        by?: DraftAuthor;
      } = {},
    ): Promise<number> {
      await git(["commit", "--allow-empty", "-m", `draft ${++pushes}`]);
      pr.head = await git(["rev-parse", "HEAD"]);
      const at = Math.floor(Date.now() / 1000) - 3600 + pushes * 60;
      await git(
        ["update-ref", "--create-reflog", "-m", "update by push", tracking, pr.head],
        checkout,
        { GIT_COMMITTER_DATE: `${at} +0000` },
      );
      await by.ran(command, {
        start: at * 1000 - 900,
        end: at * 1000 + 700,
        cwd: checkout,
        ...how,
      });
      return at;
    },
    /** The author releases the draft from its own conversation. */
    async release(options = author.options(), by = author): Promise<string> {
      const finish = await by.begin(RELEASE);
      let line = "";
      try {
        return line = await releaseDraft(DRAFT_REPO, 7, options, pulls, source);
      } finally {
        await finish(line + "\n");
      }
    },
  };
}
