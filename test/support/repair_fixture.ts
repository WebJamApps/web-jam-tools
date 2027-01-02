/** A pull request with later repairs: real Git history, GitHub's answers and the authors' sessions. */
import { dirname, join } from "@std/path";
import type { RepairComment } from "../../src/director/pr_attribution.ts";
import type { QueueRead } from "../../src/director/queue_github.ts";
import type { DirectorOptions } from "../../src/director/run.ts";
import { DRAFT_AUTHORS, DRAFT_REPO } from "./draft_fixture.ts";
import { type DirectorFixture, SESSION_B } from "./director_fixture.ts";
import { disposableRepo } from "./review_history_fixture.ts";

export const REPAIR_BRANCH = "feature/repaired";
export const REPAIR_FOLDER = "/tmp/fix-pr-7";
const AGY_MODEL = "gemini-4-neon-high";

interface Ran {
  start: number;
  end?: number;
  cwd?: string;
  output?: string;
  model?: string;
  failed?: boolean;
}

export interface RepairAuthor {
  signature: string;
  path: string;
  ran(command: string, how: Ran): Promise<void>;
  options(): DirectorOptions;
}

/** Antigravity lists its calls in one row and gives each result in a later row of its own. */
function agyAuthor(fx: DirectorFixture): RepairAuthor {
  const path = join(
    fx.env(SESSION_B).HOME,
    `.gemini/antigravity-cli/brain/${SESSION_B}/.system_generated/logs/transcript_full.jsonl`,
  );
  let step = 0;
  const row = async (at: number, value: Record<string, unknown>) => {
    await Deno.mkdir(dirname(path), { recursive: true });
    const created_at = new Date(at).toISOString();
    const text = JSON.stringify({ step_index: ++step, created_at, source: "MODEL", ...value });
    await Deno.writeTextFile(path, text + "\n", { append: true });
  };
  return {
    signature: "agy — Gemini Neon",
    path,
    async ran(command, { start, end = start + 1200, cwd, output = "", model, failed }) {
      const CommandLine = JSON.stringify(cwd ? `cd ${cwd} && ${command}` : command);
      await row(start, {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: model ?? AGY_MODEL,
        tool_calls: [{ name: "run_command", args: { CommandLine } }],
      });
      const result = `Command exited with code ${failed ? 1 : 0}.\nCommand output:\n${output}`;
      // A long command moves to the background, and its result comes as a message.
      if (end - start < 5_000) {
        const content = `Completed At: ${new Date(end).toISOString()}\n${result}`;
        return await row(end, { type: "GENERIC", status: "DONE", content });
      }
      const task = `${SESSION_B}/task-${step + 1}`;
      await row(start, {
        type: "GENERIC",
        status: "RUNNING",
        content: `Tool is running as a background task with task id: ${task}`,
      });
      await row(end, {
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        status: "DONE",
        content: `[Message] timestamp=now sender=${task} priority=high ` +
          `content=Task id "${task}" finished with result:\n${result}`,
      });
    },
    options: () => fx.options(SESSION_B),
  };
}

export const REPAIR_AUTHORS: Record<string, (fx: DirectorFixture) => Promise<RepairAuthor>> = {
  ...DRAFT_AUTHORS,
  agy: (fx) => Promise.resolve(agyAuthor(fx)),
};

/** The ways in which a session can publish a repair and its comment. */
export type RepairRoute = "direct" | "helper" | "retried comment" | "delegated";
type Repo = Awaited<ReturnType<typeof disposableRepo>>;

/** Move the target on by one commit, and rebase the branch onto it. */
export async function rebase({ git, commit }: Repo): Promise<void> {
  await git("checkout", "-q", "dev");
  await commit(`dev-${crypto.randomUUID()}.txt`, "target\n");
  await git("checkout", "-q", REPAIR_BRANCH);
  await git("rebase", "-q", "dev");
}

export async function repairFixture(fx: DirectorFixture, author: RepairAuthor) {
  const home = fx.env(SESSION_B).HOME;
  const repo = await disposableRepo(join(home, DRAFT_REPO)), { git, commit } = repo;
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  await commit("shared.txt", lines.join("\n") + "\n");
  await repo.branch(REPAIR_BRANCH, "dev");
  await commit("first.txt", "first\n");
  const from = await commit("shared.txt", lines.with(4, "the finished draft").join("\n") + "\n");
  const pr = {
    repository: DRAFT_REPO,
    number: 7,
    title: "Repaired",
    state: "open" as const,
    draft: true,
    owner: "author",
    headRepository: DRAFT_REPO,
    headBranch: REPAIR_BRANCH,
    head: from,
    base: await git("rev-parse", "dev"),
    baseBranch: "dev",
  };
  const began = Math.floor(Date.now() / 1000) - 3600;
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const activity = [{
    id: 1,
    timestamp: iso(began),
    activity_type: "branch_creation",
    before: "0".repeat(40),
    after: from,
    ref: `refs/heads/${REPAIR_BRANCH}`,
  }];
  const comments: Array<Omit<RepairComment, "edited" | "trusted"> & Record<string, unknown>> = [];
  /** GitHub's side, which a trial can change. `respond` can answer or refuse one request. */
  const github = {
    activity,
    comments,
    perPage: 2,
    respond: undefined as
      | ((path: string, count: number) => { code: number; stdout: string } | undefined)
      | undefined,
  };
  const requests: string[][] = [];
  const read: QueueRead = async (command, args) => {
    if (command !== "gh") throw new Error(`The check asked for ${command}`);
    requests.push(args);
    const path = args[0] === "pr" ? "pr view" : args[1];
    const own = github.respond?.(path, requests.filter((item) => item[1] === args[1]).length);
    if (own) return own;
    const answer = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value) });
    if (args[0] === "pr") {
      return answer({
        number: pr.number,
        state: "OPEN",
        headRefOid: pr.head,
        headRefName: REPAIR_BRANCH,
        headRepository: { nameWithOwner: DRAFT_REPO },
        baseRefName: "dev",
        baseRefOid: pr.base,
        comments: github.comments,
      });
    }
    if (path.endsWith("/commits/dev")) return answer({ sha: await git("rev-parse", "dev") });
    const [, base, head] = /\/compare\/(\w+)\.\.\.(\w+)$/.exec(path) ?? [];
    if (base) return answer(await repo.compare(DRAFT_REPO, base, head));
    if (path.includes("/activity?")) {
      const pages = [];
      for (let at = 0; at < github.activity.length; at += github.perPage) {
        pages.push(github.activity.slice(at, at + github.perPage));
      }
      return answer(pages);
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  let updates = 0;
  const address = `https://github.com/${DRAFT_REPO}.git`;
  const reflog = join(repo.dir, ".git/logs/refs/remotes/origin", REPAIR_BRANCH);
  return {
    ...repo,
    from,
    pr,
    author,
    github,
    requests,
    read,
    reflog,
    options: author.options(),
    /** Change the branch, then publish it the way that `route` does. Updates are 2 minutes apart. */
    async publish(
      route: RepairRoute,
      change: (repo: Repo) => Promise<unknown>,
      {
        by = author,
        signature = by.signature,
        action = "update by push",
        model,
        output,
      }: {
        by?: Pick<RepairAuthor, "signature" | "ran">;
        signature?: string;
        action?: string;
        model?: string;
        output?: string;
      } = {},
    ) {
      const before = pr.head, at = began + 120 * ++updates;
      await change(repo);
      const after = pr.head = await git("rev-parse", "HEAD");
      const forced = (await git("merge-base", before, after)) !== before;
      github.activity.unshift({
        id: updates + 1,
        timestamp: iso(at + 1),
        activity_type: forced ? "force_push" : "push",
        before,
        after,
        ref: `refs/heads/${REPAIR_BRANCH}`,
      });
      const saved = await new Deno.Command("git", {
        cwd: repo.dir,
        args: [
          "update-ref",
          "--create-reflog",
          "-m",
          action,
          `refs/remotes/origin/${REPAIR_BRANCH}`,
          after,
        ],
        env: { GIT_COMMITTER_DATE: `${at} +0000` },
      }).output();
      if (!saved.success) throw new Error("The push was not recorded");
      const comment = {
        id: `IC_${updates}`,
        body: `Fixed the review findings.\n\n- Start: ${before}\n- Pushed: ${after}\n\n` +
          `🤖 Fixed by ${signature}`,
        createdAt: iso(at + (route === "retried comment" ? 32 : 2)),
        includesCreatedEdit: false,
        authorAssociation: "OWNER",
      };
      github.comments.push(comment);
      if (route === "delegated") return { before, after, at, comment };
      const span = { start: at * 1000 - 4_000, end: at * 1000 + 6_000, model };
      const [old, now] = [before, after].map((commit) => commit.slice(0, 8));
      const result = output ??
        `To ${address}\n ${forced ? "+" : " "} ${old}${
          forced ? "..." : ".."
        }${now}  HEAD -> ${REPAIR_BRANCH}${forced ? " (forced update)" : ""}`;
      const task = "deno task --config ~/WebJamApps/web-jam-tools/deno.json";
      const push = `${task} push --repo-dir ${REPAIR_FOLDER} --fix-comment /tmp/fix-7.md` +
        (forced ? " --force-with-lease" : "");
      if (route === "helper") {
        await by.ran(
          `git -C ~/WebJamApps/web-jam-tools worktree add ${REPAIR_FOLDER} -b fix-pr/7 origin/${REPAIR_BRANCH}`,
          { start: at * 1000 - 30_000, model },
        );
        await by.ran("~/.local/bin/webjam-fix-pr-pane 7", {
          ...span,
          output: output ??
            "PR #7 approval pane %3 in agents:2. Waiting for the push task to finish.\n" +
              "PR #7 push task exited 0. Verify GitHub before cleanup.",
        });
      } else if (route === "direct") {
        await by.ran(push, { ...span, cwd: REPAIR_FOLDER, output: result });
      } else {
        await by.ran(push, {
          ...span,
          cwd: REPAIR_FOLDER,
          failed: true,
          output: `${result}\nPush landed, but the fix comment was not posted.`,
        });
        await by.ran(
          `${task} post-pr-comment --repo ${DRAFT_REPO} --pr 7 --body-file /tmp/fix-7.md`,
          {
            start: at * 1000 + 30_000,
            end: at * 1000 + 33_000,
            model,
            output: `posted comment to ${DRAFT_REPO}#7`,
          },
        );
      }
      return { before, after, at, comment };
    },
    /** Run one trial with one thing changed, then put GitHub, Git's record and the session back. */
    async trial<T>(change: () => unknown, check: () => Promise<T>): Promise<T> {
      const files = [author.path, reflog];
      const texts = await Promise.all(files.map((path) => Deno.readTextFile(path)));
      const saved = structuredClone({
        activity: github.activity,
        comments: github.comments,
        perPage: github.perPage,
      });
      requests.length = 0;
      try {
        await change();
        return await check();
      } finally {
        Object.assign(github, saved, { respond: undefined });
        await Promise.all(files.map((path, index) => Deno.writeTextFile(path, texts[index])));
      }
    },
    /** Replace text in the session record, which has to be there. */
    async rewriteSession(from: string | RegExp, to: string): Promise<void> {
      const text = await Deno.readTextFile(author.path), changed = text.replace(from, to);
      if (changed === text) throw new Error(`The session has no ${from}`);
      await Deno.writeTextFile(author.path, changed);
    },
  };
}
