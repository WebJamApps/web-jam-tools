import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import { type HandoverSource, verifyDraftHandover } from "../src/director/draft_handover.ts";
import { DraftHold } from "../src/director/draft_publication.ts";
import { latestFolder } from "../src/director/local_work.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import {
  advanceRepairCheckout,
  claimPullRequestAction,
  type DirectorOptions,
  finishVerifiedPrAssignment,
  recordOutcome,
  recordVerifiedPrWorktree,
  refreshPullRequestRun,
  reserveRepairCheckout,
  resumeRun,
  startOrResumeRun,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import {
  type DirectorFixture,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { DRAFT_AUTHORS, DRAFT_REPO, draftFixture } from "./support/draft_fixture.ts";

const AUTHOR = "agy — Gemini Hydrogen";
const WORDS = "hand over the draft for the calendar fix, its session is gone";

/** Director's own session, on either tool, and what Josh says to it. */
interface Coordinator {
  options(extra?: Partial<DirectorOptions>): DirectorOptions;
  begin(args: string): Promise<void>;
  say(text: string): Promise<string>;
}

const COORDINATORS: Record<string, (fx: DirectorFixture) => Promise<Coordinator>> = {
  Codex: async (fx) => {
    await fx.session(SESSION_A);
    return {
      options: (extra) => fx.options(SESSION_A, extra),
      begin: (args) => fx.invocation(SESSION_A, args),
      say: (text) => fx.human(SESSION_A, text),
    };
  },
  "Claude Code": (fx) => {
    const session = new ClaudeSession(fx, SESSION_A);
    return Promise.resolve({
      options: (extra) => session.options(extra),
      begin: async (args) => void await session.start(args),
      say: async (text) => {
        const id = await session.say(text);
        await session.call();
        return id;
      },
    });
  },
};

/** A run with one draft that Antigravity wrote. Its checkout is clean and no session is live. */
async function handoverFixture(fx: DirectorFixture, tool = "Codex") {
  const home = join(fx.root, "home"), sessions = join(home, ".claude", "sessions");
  const locks = join(fx.codexHome, "thread-writer-locks");
  await Deno.mkdir(sessions, { recursive: true });
  await Deno.mkdir(join(home, ".claude", "projects"));
  await Deno.mkdir(locks, { recursive: true });
  const coordinator = await COORDINATORS[tool](fx);
  await coordinator.begin("prs web-jam-tools");
  const agy: Array<{ pid: number; cwd?: string }> = [];
  const director = coordinator.options({ readAgyProcesses: () => Promise.resolve(agy) });
  const draft = await draftFixture(fx, await DRAFT_AUTHORS.Codex(fx));
  await draft.publish();
  const { pr, base, checkout } = draft;
  pr.title = "Calendar fix";
  pr.createdAt = new Date(Date.now() - 7_200_000).toISOString();
  const open: PullRequest[] = [pr];
  const bodies = new Map([[7, `Draft\n\n🤖 Work by ${AUTHOR}`]]);
  draft.sign(bodies.get(7)!);
  const source = { ...draft.source, label: () => Promise.resolve("Hydrogen") };
  const received = new Map<string, number>();
  const handoverSource: HandoverSource = {
    open: () => Promise.resolve(open),
    bodies: () => Promise.resolve(bodies),
    receivedAt: (_repo, _branch, head) =>
      Promise.resolve(received.get(head) ?? Date.now() - 3_600_000),
  };
  const pulls = {
    open: () => Promise.resolve(open),
    read: (_repo: string, number: number) =>
      Promise.resolve(open.find((item) => item.number === number)!),
    baseTip: () => Promise.resolve(base),
  };
  const { runId } = await startRun(
    { kind: "prs", repository: DRAFT_REPO, goal: "PRs" },
    director,
  );
  await refreshPullRequestRun(runId, pulls, director);
  // Local Git is real. Only GitHub's answers are made up.
  const read: QueueRead = async (command, args, cwd) => {
    if (command === "git") {
      const result = await new Deno.Command("git", { args, cwd, stderr: "null" }).output();
      return { code: result.code, stdout: new TextDecoder().decode(result.stdout) };
    }
    const viewed = open.find(({ number }) => args.includes(String(number))) ?? pr;
    const value = args[0] === "pr"
      ? {
        number: viewed.number,
        state: "OPEN",
        headRefOid: viewed.head,
        headRefName: viewed.headBranch,
        baseRefName: "dev",
        baseRefOid: base,
        headRepository: { nameWithOwner: DRAFT_REPO },
        mergeable: "MERGEABLE",
        reviews: [],
        comments: [],
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
      }
      : args[1].includes("/compare/")
      ? { base_commit: { sha: base }, merge_base_commit: { sha: base }, status: "ahead" }
      : { permissions: { push: true } };
    return { code: 0, stdout: JSON.stringify(value) };
  };
  const queueSource = githubQueueSource(
    runId,
    director,
    pulls,
    () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
    false,
    (p, b, r, h, _run, ...rest) => githubQueueFacts(p, b, r, h, read, ...rest),
    (path) => Promise.resolve(String(path)),
    undefined,
    undefined,
    undefined,
    source,
  );
  const options = {
    director,
    handoverSource,
    queueSource,
    pullRequests: pulls,
    prAttributionSource: source,
  };
  const challenge = async () =>
    await directorCommand(["challenge-draft-handover", runId], options) as {
      digest: string;
      messages: Array<{ messageId: string; text: string }>;
      drafts: Array<{ pullRequest: PullRequest; author: string }>;
    };
  const attest = (assessmentInput: unknown) =>
    directorCommand(["attest-draft-handover", runId], { ...options, assessmentInput });
  return {
    ...draft,
    source,
    open,
    handoverSource,
    received,
    agy,
    coordinator,
    director,
    runId,
    pulls,
    sessions,
    locks,
    challenge,
    attest,
    queue: () =>
      directorCommand(["queue", runId], options) as Promise<
        {
          items: Array<{ number: number; action: string; reason: string }>;
          notices?: string[];
        }
      >,
    inspect: () => queueSource.inspect(DRAFT_REPO, 7),
    /** Josh names a draft, and the coordinator says which open drafts fit. */
    async handOver(words = WORDS, fits = [7]) {
      const messageId = await coordinator.say(words);
      const { digest } = await challenge();
      return await attest({ digest, messageId, fits });
    },
    /** Hand the draft over while something stands in the way, then again once it is gone. */
    async stops(reason: string, clear: () => Promise<unknown>) {
      await assertRejects(() => this.handOver(), DraftHold, reason);
      const saved = await readRun(runId, director);
      assert("record" in saved);
      assertEquals(saved.record.draftHandovers, undefined);
      await clear();
    },
    async record() {
      const saved = await readRun(runId, director);
      assert("record" in saved);
      return saved.record;
    },
    checkout,
  };
}

type Evidence = "receivedAt" | "bodies";
for (const [step, evidence] of Object.entries({ handover: "receivedAt", notice: "bodies" })) {
  Deno.test(`a ${step} is not saved after the run went to another session and back`, () =>
    withDirectorFixture(async (fx) => {
      const at = await handoverFixture(fx), other = new ClaudeSession(fx, SESSION_C);
      const { scope, coordinator } = await at.record();
      const args = [at.runId, DRAFT_REPO, "7"];
      const options = { director: at.director, prAttributionSource: at.source };
      const judge = async () => {
        const { digest } = await directorCommand(["challenge-pr-authors", ...args], options) as {
          digest: string;
        };
        await directorCommand(["attest-pr-authors", ...args], {
          ...options,
          assessmentInput: {
            digest,
            contributors: [{ commit: at.pr.head, source: "body", model: "Hydrogen" }],
          },
        });
      };
      await judge();
      const source = at.handoverSource as Record<Evidence, (...read: unknown[]) => unknown>;
      const read = source[evidence as Evidence];
      source[evidence as Evidence] = async (...given) => {
        source[evidence as Evidence] = read;
        const later = () => new Promise((resolve) => setTimeout(resolve, 5));
        await later();
        await other.start("prs web-jam-tools");
        await startOrResumeRun(scope, other.options());
        await later();
        await at.coordinator.begin("prs web-jam-tools");
        await startOrResumeRun(scope, at.director);
        return await read(...given);
      };
      const run = async () => {
        await (step === "handover" ? at.handOver() : at.queue());
      };
      const saved = async () => {
        const { draftHandovers = [], draftNotices = [] } = await at.record();
        return [draftHandovers.length, draftNotices.length];
      };
      await assertRejects(run, Error, "The run changed hands while its evidence was read");
      assertEquals(await saved(), [0, 0]);
      assertEquals((await at.record()).coordinator.generation, coordinator.generation + 2);
      // Judged and read again under the present owner, the same command is saved once.
      await judge();
      await run();
      assertEquals(await saved(), step === "handover" ? [1, 0] : [0, 1]);
    }));
}

/** A process that is still running, as a live session's would be. */
async function withProcess(use: (pid: number, start: string) => Promise<void>): Promise<void> {
  const child = new Deno.Command("sleep", { args: ["60"] }).spawn();
  try {
    const stat = await new Deno.Command("cat", { args: [`/proc/${child.pid}/stat`] }).output();
    const fields = new TextDecoder().decode(stat.stdout).replace(/^.*\) /, "").split(" ");
    await use(child.pid, fields[19]);
  } finally {
    child.kill();
    await child.status;
  }
}

/** Hold a file's lock, as an open Codex conversation does. */
async function withLock(path: string, use: () => Promise<void>): Promise<void> {
  const child = new Deno.Command("flock", {
    args: [path, "sh", "-c", "echo held; exec cat"],
    stdin: "piped",
    stdout: "piped",
  }).spawn();
  const output = child.stdout.getReader();
  try {
    await output.read();
    await use();
  } finally {
    await output.cancel();
    await child.stdin.close();
    await child.status;
  }
}

for (const tool of Object.keys(COORDINATORS)) {
  Deno.test(`Josh hands a draft from Antigravity to a ${tool} coordinator in his own words`, () =>
    withDirectorFixture(async (fx) => {
      const at = await handoverFixture(fx, tool);
      assertEquals((await at.inspect()).activeAuthor, null);
      const messageId = await at.coordinator.say(WORDS);
      const { digest, messages, drafts } = await at.challenge();
      assertEquals(messages.at(-1)?.text, WORDS);
      assertEquals(drafts.map(({ author }) => author), [AUTHOR]);
      assertEquals(await at.attest({ digest, messageId, fits: [7] }), {
        handedOver: { number: 7, title: "Calendar fix", author: AUTHOR, head: at.pr.head },
        unpublishedWork: "None was found in its checkout",
      });
      const [saved] = (await at.record()).draftHandovers!;
      assertEquals(
        [saved.messageId, saved.sessionId, saved.head, saved.author],
        [messageId, SESSION_A, at.pr.head, AUTHOR],
      );
      assert(!JSON.stringify(await at.record()).includes(WORDS));
      const item = await at.inspect();
      assertEquals([item.activeAuthor, item.draftAuthor?.handover], [false, saved]);
      assertEquals((await at.queue()).items[0].action, "review");
      // It covers that commit only, and the author's checkout is left alone.
      assertEquals(await at.git(["status", "--porcelain"]), "");
      await at.publish();
      assertEquals((await at.inspect()).activeAuthor, null);
    }));
}

Deno.test("Director asks which draft Josh means unless exactly one fits", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx);
    at.open.push({ ...at.pr, number: 8, title: "Calendar colors", headBranch: "colors" });
    at.open.push({ ...at.pr, number: 9, title: "Finished", draft: false });
    await assertRejects(
      () => at.handOver("hand over the calendar draft", [7, 8]),
      Error,
      'Several drafts fit; ask Josh which one he means: 7 "Calendar fix", 8 "Calendar colors"',
    );
    await assertRejects(() => at.handOver("hand it over", []), Error, "No open draft fits");
    await assertRejects(
      () => at.handOver("the finished one", [9]),
      Error,
      "not in the current list",
    );
    await assertRejects(() => at.attest({ digest: "x", fits: [7] }), Error, "Name Josh's message");
    // His answer to the question names the draft.
    await at.handOver("the first one", [7]);
    assertEquals((await at.record()).draftHandovers?.map(({ number }) => number), [7]);
  }));

Deno.test("Josh's word is read again before use and covers what GitHub had when he sent it", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx);
    const messageId = await at.coordinator.say(WORDS);
    const { digest } = await at.challenge();
    await at.coordinator.say("wait, leave that one alone");
    await assertRejects(
      () => at.attest({ digest, messageId, fits: [7] }),
      Error,
      "Josh's messages or the drafts changed",
    );
    at.received.set(at.pr.head, Date.now() + 5_000);
    await at.stops(
      "its latest commit arrived after Josh's message; ask him again",
      () => Promise.resolve(at.received.clear()),
    );
    // A replacement on the same branch, whose commit GitHub already had before Josh wrote.
    const { createdAt } = at.pr, later = new Date(Date.now() + 5_000).toISOString();
    at.pr.createdAt = later;
    await at.stops(
      "it was opened after Josh's message; ask him again",
      () => Promise.resolve(delete at.pr.createdAt),
    );
    await at.stops(
      "GitHub's record of when it was opened cannot be read",
      () => Promise.resolve(at.pr.createdAt = createdAt),
    );
    await at.handOver();
    assertEquals((await at.inspect()).activeAuthor, false);
  }));

Deno.test("a draft whose checkout is gone continues from the commit on GitHub", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx);
    const unknown = "Unknown, because no checkout of its branch remains on this computer";
    // A restart empties /tmp, but Git still lists the checkout.
    await Deno.remove(at.checkout, { recursive: true });
    assertEquals((await at.handOver() as { unpublishedWork: string }).unpublishedWork, unknown);
    assertEquals((await at.inspect()).activeAuthor, false);
    await at.git(["worktree", "prune"], at.root);
    assertEquals((await at.handOver() as { unpublishedWork: string }).unpublishedWork, unknown);
    assertEquals((await at.inspect()).activeAuthor, false);
    // Git keeps a locked one listed because its drive can come back.
    await at.git(["worktree", "add", at.checkout, at.pr.headBranch!], at.root);
    await at.git(["worktree", "lock", at.checkout], at.root);
    await Deno.remove(at.checkout, { recursive: true });
    await assertRejects(
      () => at.handOver(),
      DraftHold,
      `the checkout ${at.checkout} cannot be read`,
    );
  }));

Deno.test("unpublished work in a checkout stops the handover and names what was found", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx), extra = join(at.checkout, "new.ts");
    await Deno.writeTextFile(extra, "work");
    await at.stops(
      `its checkout ${at.checkout} holds unpublished edits`,
      () => Deno.remove(extra),
    );
    await at.git(["commit", "--allow-empty", "-m", "local"]);
    await at.stops(
      `its checkout ${at.checkout} holds 1 unpublished commit`,
      () => at.git(["reset", "--hard", at.pr.head]),
    );
    // While Git rebases a branch, no checkout is listed as being on it.
    const conflict = async (text: string) => {
      await Deno.writeTextFile(extra, text);
      await at.git(["add", "."]);
      await at.git(["commit", "-m", text]);
    };
    await conflict("author");
    at.pr.head = await at.git(["rev-parse", "HEAD"]);
    await at.git(["checkout", "-b", "other", at.base]);
    await conflict("other");
    await at.git(["checkout", at.pr.headBranch!]);
    await at.git(["rebase", "other"]).catch(() => {});
    await at.stops(
      `an unfinished rebase of its branch is in ${at.checkout}`,
      () => at.git(["rebase", "--abort"]),
    );
    // A repair of this pull request that Josh started himself has its own checkout.
    const repair = join(at.root, "..", "repair");
    await at.git(["worktree", "add", "-b", "fix-pr/7", repair, at.pr.head], at.root);
    await at.git(["commit", "--allow-empty", "-m", "fix"], repair);
    await at.stops(
      "holds 1 unpublished commit",
      () => at.git(["reset", "--hard", at.pr.head], repair),
    );
    // Halfway through a conflicting rebase, neither branch is listed.
    await at.git(["rebase", "other"], repair).catch(() => {});
    await at.stops(
      `an unfinished rebase of its branch is in ${await Deno.realPath(repair)}`,
      () => at.git(["rebase", "--abort"], repair),
    );
    await at.git(["worktree", "remove", repair], at.root);
    // A checkout behind the published commit has nothing that GitHub lacks.
    await at.git(["reset", "--hard", "HEAD~1"]);
    await at.handOver();
    assertEquals((await at.inspect()).activeAuthor, false);
    // Work that appears later holds the draft again, and says why.
    await Deno.writeTextFile(extra, "back again");
    assertEquals(
      (await at.inspect()).obstacle,
      `The draft stays with its author: its checkout ${at.checkout} holds unpublished edits`,
    );
    // Josh has already handed it over, so nothing asks him to.
    assertEquals((await at.queue()).notices, undefined);
    await Deno.remove(extra);
    assertEquals((await at.inspect()).activeAuthor, false);
    // A repair that began after the handover is found at pickup too.
    await at.git(["worktree", "add", repair, "fix-pr/7"], at.root);
    await at.git(["rebase", "other"], repair).catch(() => {});
    assertEquals(
      (await at.inspect()).obstacle,
      `The draft stays with its author: an unfinished rebase of its branch is in ${await Deno
        .realPath(repair)}`,
    );
  }));

Deno.test("a live session in the draft's checkout stops the handover on every tool", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx);
    const inside = join(at.checkout, "src");
    await withProcess(async (pid, procStart) => {
      const author = new ClaudeSession(fx, SESSION_C);
      const list = async (start: string) =>
        await Deno.writeTextFile(
          join(at.sessions, `${pid}.json`),
          JSON.stringify({ pid, procStart: start, sessionId: SESSION_C, cwd: at.checkout }),
        );
      await list(procStart);
      const found = `a live Claude Code session is in its checkout ${at.checkout}`;
      // Before its first message, only the folder that it started in is known.
      await at.stops(found, () => author.say("Hello", { cwd: "/tmp" }));
      await at.handOver();
      await author.reply(undefined, { cwd: inside });
      await assertRejects(() => at.handOver(), DraftHold, found);
      // Another program has that process number now, so the session has ended.
      await list(String(Number(procStart) + 1));
      await at.handOver();
    });
    // The author's own Codex record last shows a command that ran in the checkout.
    const lock = join(at.locks, `${SESSION_B}.lock`);
    await Deno.writeTextFile(lock, "");
    await at.handOver();
    await withLock(lock, async () => {
      await assertRejects(
        () => at.handOver(),
        DraftHold,
        `a live Codex session is in its checkout ${at.checkout}`,
      );
      const author = await DRAFT_AUTHORS.Codex(fx);
      await author.ran("ls", { start: Date.now(), cwd: "/tmp" });
      await at.handOver();
    });
    // A live conversation without a record could be in this checkout.
    const unknown = join(at.locks, `${crypto.randomUUID()}.lock`);
    await Deno.writeTextFile(unknown, "");
    await withLock(unknown, async () => {
      await assertRejects(
        () => at.handOver(),
        DraftHold,
        "a live Codex session does not show which folder it is in",
      );
    });
    await at.handOver();
    at.agy.push({ pid: 1, cwd: "/tmp" }, { pid: 2, cwd: at.checkout });
    await assertRejects(
      () => at.handOver(),
      DraftHold,
      `a live Antigravity session is in its checkout ${at.checkout}`,
    );
    // Another checkout inside this one belongs to its own branch.
    const nested = join(at.checkout, ".worktrees", "other");
    await at.git(["worktree", "add", "-b", "nested", nested, at.base]);
    await Deno.writeTextFile(join(at.root, ".git", "info", "exclude"), ".worktrees\n");
    at.agy[1].cwd = nested;
    await at.handOver();
    assertEquals((await at.inspect()).activeAuthor, false);
  }));

for (const tool of ["Codex", "Claude Code"]) {
  Deno.test(`a session with the ID of a ${tool} coordinator on another tool still counts`, () =>
    withDirectorFixture(async (fx) => {
      const at = await handoverFixture(fx, tool), { sessionId } = (await at.record()).coordinator;
      const claude = new ClaudeSession(fx, sessionId), list = join(at.sessions, "live.json");
      const lock = join(at.locks, `${sessionId}.lock`);
      await withProcess(async (pid, procStart) => {
        const live = async () => {
          await claude.reply(undefined, { cwd: at.checkout });
          const entry = { pid, procStart, sessionId, cwd: at.checkout };
          await Deno.writeTextFile(list, JSON.stringify(entry));
        };
        if (tool === "Codex") {
          const found = `a live Claude Code session is in its checkout ${at.checkout}`;
          await live();
          await at.stops(found, () => Deno.remove(list));
          await at.handOver();
          await live();
          assertStringIncludes((await at.inspect()).obstacle!, found);
          return;
        }
        // The coordinator's own session may stand in the checkout.
        await live();
        await at.handOver();
        await Deno.writeTextFile(lock, "");
        await withLock(lock, async () => {
          const found = "a live Codex session does not show which folder it is in";
          await assertRejects(() => at.handOver(), DraftHold, found);
          assertStringIncludes((await at.inspect()).obstacle!, found);
        });
      });
    }));
}

Deno.test("a check that cannot be read is named and holds the draft", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx);
    const damaged = join(at.sessions, "12.json");
    await Deno.writeTextFile(damaged, "{");
    await at.stops(
      "the list of live Claude Code sessions cannot be read",
      () => Deno.remove(damaged),
    );
    await Deno.remove(at.locks);
    await at.stops("the list of live Codex sessions cannot be read", () => Deno.mkdir(at.locks));
    at.agy.push({ pid: 1 });
    await at.stops(
      "the list of live Antigravity sessions cannot be read",
      () => Promise.resolve(at.agy.pop()),
    );
    const index = await Deno.readFile(join(at.root, ".git", "worktrees", "author", "index"));
    const broken = join(at.root, ".git", "worktrees", "author", "index");
    await Deno.writeTextFile(broken, "not an index");
    await at.stops(
      `the checkout ${at.checkout} cannot be read`,
      () => Deno.writeFile(broken, index),
    );
    const { receivedAt } = at.handoverSource;
    at.handoverSource.receivedAt = () => Promise.reject(new Error("offline"));
    await at.stops("GitHub's record of when this commit arrived cannot be read", () => {
      return Promise.resolve(at.handoverSource.receivedAt = receivedAt);
    });
    await at.handOver();
  }));

Deno.test("a long session record is read from its end", () =>
  withDirectorFixture(async (fx) => {
    const path = join(fx.root, "long.jsonl");
    const row = (cwd: string) => JSON.stringify({ type: "user", cwd }) + "\n";
    await Deno.writeTextFile(path, row("/first"));
    assertEquals(await latestFolder(path), "/first");
    const filler = JSON.stringify({ type: "progress", text: "é".repeat(1000) }) + "\n";
    await Deno.writeTextFile(path, filler.repeat(1500), { append: true });
    assertEquals(await latestFolder(path), "/first");
    // The session can be part way through writing its last line.
    await Deno.writeTextFile(path, row("/second") + '{"cwd":"/thi', { append: true });
    assertEquals(await latestFolder(path), "/second");
    const codex = (payload: unknown) => JSON.stringify({ type: "event_msg", payload }) + "\n";
    await Deno.writeTextFile(
      path,
      codex({ item: { type: "CommandExecution", cwd: "file:///work%20here" } }) +
        codex({ cwd: "/start" }),
    );
    assertEquals(await latestFolder(path), "/work here");
  }));

Deno.test("a resumed run keeps the handover and never repeats a repair or a notice", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx), { runId, director, pr, base } = at;
    // The coordinator settles who wrote it before Josh is told anything.
    assertEquals((await at.queue()).notices, undefined);
    const args = [runId, DRAFT_REPO, "7"], options = { director, prAttributionSource: at.source };
    const { digest } = await directorCommand(["challenge-pr-authors", ...args], options) as {
      digest: string;
    };
    await directorCommand(["attest-pr-authors", ...args], {
      ...options,
      assessmentInput: {
        digest,
        contributors: [{ commit: pr.head, source: "body", model: "Hydrogen" }],
      },
    });
    // A failed lookup of the author costs the notice only, not the rest of the queue.
    const { bodies } = at.handoverSource;
    at.handoverSource.bodies = () => Promise.reject(new Error("offline"));
    at.open.push({
      ...pr,
      number: 8,
      title: "Ready work",
      draft: false,
      headBranch: "ready",
      head: "8".repeat(40),
    });
    const partial = await at.queue();
    assertEquals(partial.items.map(({ number, action }) => [number, action]), [
      [7, "blocked"],
      [8, "review"],
    ]);
    assertEquals(partial.notices, [
      'GitHub did not show who wrote the held draft web-jam-tools#7 "Calendar fix". The next queue check tries again.',
    ]);
    at.handoverSource.bodies = bodies;
    const [notice, ...others] = (await at.queue()).notices ?? [];
    assertEquals(others, []);
    assertStringIncludes(notice, `web-jam-tools#7 "Calendar fix" stays with ${AUTHOR}: `);
    assertStringIncludes(notice, "Josh can hand it over by naming it here.");
    assertEquals((await at.queue()).notices, undefined);
    await at.handOver();
    await at.coordinator.begin(`resume ${runId}`);
    await resumeRun(runId, director);
    const kept = await at.inspect(), proof = kept.draftAuthor!;
    assertEquals([kept.activeAuthor, (await at.queue()).notices], [false, undefined]);

    const id = crypto.randomUUID(), worktree = "/tmp/fix-pr-7", worktreeDigest = "c".repeat(64);
    const claimed = { repository: DRAFT_REPO, number: 7, head: pr.head, baseBranch: "dev" };
    await reserveRepairCheckout(runId, {
      ...claimed,
      id,
      headBranch: pr.headBranch,
      baseTip: base,
      draft: true,
      draftAuthor: proof,
      path: worktree,
      status: "reserved",
    }, director);
    await assertRejects(() => at.handOver(), DraftHold, "Director is already working on it");
    await advanceRepairCheckout(runId, id, "reserved", "created", worktreeDigest, director);
    const handoffId = crypto.randomUUID();
    const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
    const claim = await claimPullRequestAction(
      runId,
      {
        repository: DRAFT_REPO,
        number: 7,
        targetKind: "pr",
        pullRequest: { number: 7 },
        skill: "fix-pr",
        worker,
        prAction: {
          head: pr.head,
          baseBranch: "dev",
          baseTip: base,
          worktree,
          worktreeDigest,
          promptDigest: "a".repeat(64),
          action: "fix-implementer",
          reviewer: "Astra",
        },
      },
      handoffId,
      director,
    );
    await recordOutcome(runId, claim.key, handoffId, {
      sessionRef: "repairworker",
      reportedModel: worker.model,
      observedEffort: "high",
      turnStatus: "finished",
    }, director);
    const verified = await recordVerifiedPrWorktree(
      runId,
      (await at.record()).assignments[0],
      "b".repeat(64),
      director,
    );
    const handedOver = pr.head;
    // The repair replaced the author's commit, as a rebase does.
    pr.head = await at.git(["commit-tree", `${base}^{tree}`, "-p", base, "-m", "repair"], at.root);
    await finishVerifiedPrAssignment(
      runId,
      verified.assignments[0],
      handoffId,
      "completed",
      "Verified PR action result",
      director,
      undefined,
      { head: pr.head, readAt: new Date().toISOString() },
    );
    await at.git(["update-ref", at.tracking, pr.head], at.root);
    const next = await at.inspect();
    assertEquals([next.draftAuthor, next.pullRequest.head], [proof, pr.head]);
    // The repaired commit needs its review, and not a second repair of the first one.
    assertEquals(reviewQueue([next]).items[0].action, "review");
    const extra = join(at.checkout, "back.ts");
    await Deno.writeTextFile(extra, "the author came back");
    const held = await at.inspect();
    assertEquals(held.activeAuthor, null);
    assertStringIncludes(held.obstacle!, "holds unpublished edits");
    await Deno.remove(extra);
    assertEquals(proof.head, handedOver);
    await assertRejects(
      () =>
        verifyDraftHandover(
          { ...pr, headBranch: "x" },
          proof.handover!,
          { sessionId: SESSION_A },
          director,
        ),
      DraftHold,
      "its branch changed",
    );
  }));
