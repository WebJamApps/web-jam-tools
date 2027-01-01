import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import { refreshDirectorDiscovery } from "../src/director/discovery_seam.ts";
import { savedLinks } from "../src/director/issue_pr_links.ts";
import { type PrHistoryEntry } from "../src/director/pr_history.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { type HandoverSource, verifyDraftHandover } from "../src/director/draft_handover.ts";
import { DraftHold } from "../src/director/draft_publication.ts";
import { readConversation } from "../src/director/human_messages.ts";
import { latestFolder } from "../src/director/local_work.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { githubPrHandoffSource } from "../src/director/pr_handoff_source.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import {
  advanceRepairCheckout,
  claimAssignment,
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
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { DRAFT_AUTHORS, DRAFT_REPO, draftFixture } from "./support/draft_fixture.ts";
import {
  QUESTION_HOSTS,
  questionHost,
  type QuestionHostTool,
} from "./support/question_host_fixture.ts";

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

/** A run with one standalone draft. Its checkout is clean and no session is live. */
async function handoverFixture(
  fx: DirectorFixture,
  tool = "Codex",
  kind: "prs" | "epic" | "urgent" = "prs",
  authorTool: "agy" | "Claude Code" = "agy",
) {
  const home = join(fx.root, "home"), sessions = join(home, ".claude", "sessions");
  const locks = join(fx.codexHome, "thread-writer-locks");
  await Deno.mkdir(sessions, { recursive: true });
  await Deno.mkdir(join(home, ".claude", "projects"));
  await Deno.mkdir(locks, { recursive: true });
  const coordinator = await COORDINATORS[tool](fx);
  await coordinator.begin(
    kind === "prs"
      ? "prs web-jam-tools"
      : kind === "epic"
      ? "work on the Director epic"
      : "urgent issues web-jam-tools",
  );
  const agy: Array<{ pid: number; cwd?: string }> = [];
  const director = coordinator.options({ readAgyProcesses: () => Promise.resolve(agy) });
  // For agy drafts the stand-in publisher only populates the checkout and never releases it.
  const publisher = await DRAFT_AUTHORS[authorTool === "agy" ? "Codex" : authorTool](fx);
  const draft = await draftFixture(fx, publisher);
  await draft.publish();
  const { pr, base, checkout } = draft;
  pr.title = "Calendar fix";
  pr.createdAt = new Date(Date.now() - 7_200_000).toISOString();
  const open: PullRequest[] = [pr];
  const linked = kind !== "prs";
  const author = authorTool === "Claude Code"
    ? publisher.signature
    : linked
    ? "agy — Gemini Neon"
    : AUTHOR;
  const model = authorTool === "Claude Code" ? "Opus" : linked ? "Neon" : "Hydrogen";
  const bodies = new Map([[7, `${linked ? "Closes #2355" : "Draft"}\n\n🤖 Work by ${author}`]]);
  draft.sign(bodies.get(7)!);
  const history: PrHistoryEntry[] = [{
    number: pr.number,
    repository: pr.repository,
    headRepository: pr.headRepository,
    headSha: pr.head,
    headRefName: pr.headBranch!,
    baseRefName: pr.baseBranch,
    state: "open",
    merged: false,
    body: bodies.get(7)!,
  }];
  const issueHistory = () => ({
    read: (repo: string) => Promise.resolve(history.filter((p) => p.repository === repo)),
  });
  const source = {
    ...draft.source,
    issueHistory,
    read: async () => ({ ...await draft.source.read(), baseTip: pr.base }),
    label: (signature: string) => Promise.resolve(signature === author ? model : "Astra"),
  };
  const received = new Map<string, number>();
  const handoverSource: HandoverSource = {
    issueHistory,
    open: () => Promise.resolve(open),
    bodies: () => Promise.resolve(bodies),
    receivedAt: (_repo, _branch, head) =>
      Promise.resolve(received.get(head) ?? Date.now() - 3_600_000),
  };
  const pulls = {
    open: () => Promise.resolve(open),
    read: (_repo: string, number: number) =>
      Promise.resolve(open.find((item) => item.number === number)!),
    baseTip: () => Promise.resolve(pr.base),
  };
  const { runId } = await startRun(
    kind === "epic" ? EPIC_SCOPE : { kind, repository: DRAFT_REPO, goal: "PRs" },
    director,
  );
  if (!linked) await refreshPullRequestRun(runId, pulls, director);
  else {
    await refreshDirectorDiscovery(runId, async () => {
      const snapshot = await discoverFixture({
        kind: "epic",
        ref: { repo: DRAFT_REPO, number: EPIC_SCOPE.epic },
      });
      if (kind === "epic") return snapshot;
      const task = { ...snapshot.issues[1], priority: "Urgent" };
      return {
        ...snapshot,
        selected: [task],
        issues: [task],
        dependencyClear: [task],
        children: [],
      };
    }, director);
  }
  const reviews: Array<
    { body: string; submittedAt: string; commit: { oid: string }; state: string }
  > = [];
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
        baseRefOid: viewed.base,
        headRepository: { nameWithOwner: DRAFT_REPO },
        mergeable: "MERGEABLE",
        reviews,
        comments: [],
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
      }
      : args[1].includes("/compare/")
      ? {
        base_commit: { sha: pr.base },
        merge_base_commit: { sha: base },
        status: pr.base === base ? "ahead" : "diverged",
      }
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
  queueSource.issueHistory = issueHistory;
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
    reviews,
    history,
    bodies,
    async judge() {
      const args = [runId, DRAFT_REPO, "7"];
      const { digest } = await directorCommand(["challenge-pr-authors", ...args], options) as {
        digest: string;
      };
      await directorCommand(["attest-pr-authors", ...args], {
        ...options,
        assessmentInput: {
          digest,
          contributors: [{ commit: pr.head, source: "body", model }],
        },
      });
    },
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
    inspect: () =>
      queueSource.inspect(DRAFT_REPO, 7, linked ? [{ repo: DRAFT_REPO, number: 2355 }] : undefined),
    /** Josh names a draft, and the coordinator says which open drafts fit. */
    async handOver(words = WORDS, fits: (number | string)[] = [7]) {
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

async function independentReview(fx: DirectorFixture, head: string) {
  const design = join(fx.root, "home", "Dropbox/web-jam-llms/Token_Savings");
  await Deno.mkdir(design, { recursive: true });
  await Deno.writeTextFile(
    join(design, "model-tier-order-design-2026-10-02.md"),
    "## The tier order\n\n**Luna = Haiku → Terra = Sonnet → Sol = Opus → Helium → Neon → Carbon → Astra → Fable**\n\n## Next\n",
  );
  return {
    submittedAt: "2026-12-28T12:00:00Z",
    commit: { oid: head },
    state: "COMMENTED",
    body: [
      "## PR Review Summary",
      "**🛑 Changes Requested**",
      "### 🛑 Must Fix Items",
      "- 🛑 Preserve the original link.",
      "### Checklist Verification",
      "- Scope 🛑",
      "### Suggestions",
      "✅ None",
      "### Nits",
      "✅ None",
      "🤖 Reviewed by Codex — GPT-6.3 Astra",
    ].join("\n"),
  };
}

for (const kind of ["epic", "urgent"] as const) {
  Deno.test(`${kind} sends a handed-over Neon draft with independent findings back for repair`, () =>
    withDirectorFixture(async (fx) => {
      const at = await handoverFixture(fx, kind === "epic" ? "Codex" : "Claude Code", kind);
      at.open.push({ ...at.pr, number: 8, title: "Unrelated draft" });
      assertEquals((await at.queue()).items.map((i) => i.number), [7]);
      await at.judge();
      const held = await at.queue();
      assertEquals(held.items[0].action, "blocked");
      assertStringIncludes(held.notices![0], "agy — Gemini Neon");
      assertEquals((await at.queue()).notices, undefined);
      assertEquals((await at.challenge()).drafts.map((d) => d.pullRequest.number), [7]);
      await assertRejects(() => at.handOver("unrelated", [8]), Error, "not in the current list");
      const review = await independentReview(fx, at.pr.head);
      at.reviews.push(review);
      assertEquals((await at.queue()).items[0].action, "blocked");
      await at.handOver();
      const repair = await at.queue();
      assertEquals(repair.items[0].action, "fix-implementer", JSON.stringify(repair));
      const selector = githubPrHandoffSource(at.runId, at.director, {
        queue: { inspect: at.inspect },
        attribution: at.source,
        native: () => Promise.resolve([]),
        effort: () => Promise.resolve(["high"]),
        capacity: () => Promise.resolve(true),
      });
      const neon = { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" };
      const selected = await selector.select(DRAFT_REPO, 7, neon, "fix-pr");
      assertEquals([selected.eligible, selected.implementer, selected.reviewer], [
        true,
        "Neon",
        "astra",
      ]);
      const astra = { tool: "codex" as const, model: "gpt-6.3-astra", effort: "high" };
      assertEquals((await selector.select(DRAFT_REPO, 7, astra, "fix-pr")).eligible, false);
      assertEquals((await at.record()).assignments, []);
      const signed = review.body;
      review.body = signed.replace("Codex — GPT-6.3 Astra", "agy — Gemini Neon");
      assertEquals((await at.queue()).items[0].action, "blocked");
      review.body = signed.replace("🛑 Changes Requested", "✅ Approved")
        .replace("🛑 Must Fix Items\n- 🛑 Preserve the original link.", "Must Fix Items\n✅ None")
        .replace("Scope 🛑", "Scope ✅");
      assertEquals((await at.queue()).items[0].action, "blocked");
      review.body = signed;
      review.commit.oid = "e".repeat(40);
      assertEquals((await at.queue()).items[0].action, "review");
      await at.publish();
      at.history[0].headSha = at.pr.head;
      assertEquals((await at.queue()).items[0].action, "blocked");
    }));

  Deno.test(`${kind} accepts a Claude Code release with independent findings without operator handover`, () =>
    withDirectorFixture(async (fx) => {
      const at = await handoverFixture(fx, "Codex", kind, "Claude Code");
      await at.queue();
      await at.judge();
      at.reviews.push(await independentReview(fx, at.pr.head));
      assertStringIncludes((await at.queue()).items[0].reason, "has not released this commit");
      await at.release();
      const repair = (await at.queue()).items[0];
      assertEquals(repair.action, "fix-implementer", repair.reason);
      assertEquals((await at.inspect()).draftAuthor?.checkout, at.checkout);
      assertEquals((await at.record()).draftHandovers, undefined);
    }));
}

Deno.test("a handed-over linked draft schedules repair on the first refresh after dev advances", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx, "Codex", "epic");
    await at.queue();
    await at.handOver();
    await at.git(["commit", "--allow-empty", "-m", "advance dev"], at.root);
    at.pr.base = await at.git(["rev-parse", "HEAD"], at.root);
    assertEquals((await at.challenge()).drafts.map((d) => d.pullRequest.number), [7]);
    const repair = (await at.queue()).items[0];
    assertEquals(repair.action, "repair-base", repair.reason);
    const link = savedLinks(await at.record())[0];
    assertEquals([link.reportedBase, link.baseTip, link.head], [
      at.pr.base,
      at.pr.base,
      at.pr.head,
    ]);
  }));

Deno.test("a live issue claim in another run blocks handover after the last queue refresh", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx, "Codex", "epic");
    await at.queue();
    const messageId = await at.coordinator.say(WORDS);
    const { digest } = await at.challenge();
    await fx.session(SESSION_C);
    await fx.invocation(SESSION_C, "urgent issues web-jam-tools");
    const outside = fx.options(SESSION_C);
    const owner = await startRun(
      { kind: "urgent", repository: DRAFT_REPO, goal: "Urgent work" },
      outside,
    );
    await claimAssignment(owner.runId, {
      repository: DRAFT_REPO,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, outside);
    await assertRejects(
      () => at.attest({ digest, messageId, fits: [7] }),
      DraftHold,
      "already working",
    );
    assertEquals((await at.record()).draftHandovers, undefined);
  }));

Deno.test("linked handover requires the same selected issue and fresh, unique evidence through save", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx, "Codex", "epic");
    await at.queue();
    const original = await at.record();
    for (const problem of ["unverified", "duplicate", "deselected", "owned"]) {
      const changed = structuredClone(original), links = savedLinks(changed);
      if (problem === "unverified") links[0].unverified = true;
      if (problem === "duplicate") links.push(structuredClone(links[0]));
      if (problem === "deselected") changed.selectedIssueRefs = [];
      if (problem === "owned") links[0].owners.push("another-run");
      await saveRecord(changed, at.director);
      assertEquals((await at.challenge()).drafts, []);
    }
    await saveRecord(original, at.director);
    at.history.push({ ...at.history[0], number: 9 });
    assertEquals((await at.challenge()).drafts, []);
    await assertRejects(() => at.handOver(), DraftHold, "ambiguous");
    at.history.pop();
    const { receivedAt } = at.handoverSource;
    at.handoverSource.receivedAt = async (...args) => {
      const changed = await at.record();
      changed.selectedIssueRefs = [];
      await saveRecord(changed, at.director);
      return await receivedAt(...args);
    };
    await assertRejects(() => at.handOver(), Error, "linked draft changed");
    assertEquals((await at.record()).draftHandovers, undefined);
  }));

Deno.test("the same draft number in two linked repositories requires the repository name", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx, "Codex", "epic");
    const sibling = { repo: DRAFT_REPO, number: 2356 };
    await refreshDirectorDiscovery(at.runId, async (scope) => {
      const snapshot = await discoverFixture(scope);
      const task = { ...snapshot.issues[1], ref: sibling };
      return {
        ...snapshot,
        selected: [...snapshot.selected, task],
        issues: [...snapshot.issues, task],
        children: [...snapshot.children, { parent: snapshot.issues[0].ref, child: sibling }],
        dependencyClear: [...snapshot.dependencyClear, task],
      };
    }, at.director);
    await at.queue();
    const record = await at.record(), other = "WebJamApps/web-jam-back";
    const links = savedLinks(record);
    links.push({ ...links[0], repository: other, headRepository: other, issues: [sibling] });
    await saveRecord(record, at.director);
    const body = "Part of web-jam-tools#2356";
    at.history.push({ ...at.history[0], repository: other, headRepository: other, body });
    at.handoverSource.bodies = (repo) =>
      Promise.resolve(repo === other ? new Map([[7, body]]) : at.bodies);
    at.handoverSource.open = (repo) =>
      Promise.resolve([{ ...at.pr, repository: repo, headRepository: repo }]);
    await assertRejects(() => at.handOver(), Error, "Several drafts fit");
    await assertRejects(() => at.handOver(WORDS, [DRAFT_REPO + "#7"]), Error, "Several drafts fit");
    await at.handOver("hand over " + DRAFT_REPO + "#7", [DRAFT_REPO + "#7"]);
    assertEquals((await at.record()).draftHandovers?.map((item) => item.repository), [DRAFT_REPO]);
  }));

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
    // "the first one" without a question reference must ask for the question reference.
    await assertRejects(() => at.handOver("the first one", [7]), DraftHold, "question");
    // With a verified coordinator question, "the first one" hands over the named draft.
    const qText = 'Which draft do you mean: 7 "Calendar fix" or 8 "Calendar colors"?';
    const qAt = Date.now() + 1_000;
    const msgAt = qAt + 1_000;
    const qOpts = {
      director: {
        ...at.director,
        readConversation: () =>
          Promise.resolve([
            {
              josh: {
                messageId: "m0",
                timestamp: new Date(qAt - 1_000).toISOString(),
                text: "$director prs web-jam-tools",
              },
            },
            { shown: qText, sentAt: qAt, coordinator: true },
            {
              josh: {
                messageId: "m1",
                timestamp: new Date(msgAt).toISOString(),
                text: "the first one",
              },
            },
          ]),
      },
      handoverSource: at.handoverSource,
    };
    const ch = await directorCommand(["challenge-draft-handover", at.runId], qOpts) as {
      digest: string;
      questions: Array<{ digest: string; text: string }>;
    };
    const q = ch.questions.find((item) => item.text === qText)!;
    await directorCommand(["attest-draft-handover", at.runId], {
      ...qOpts,
      assessmentInput: { digest: ch.digest, messageId: "m1", question: q.digest, fits: [7] },
    });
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

Deno.test("a delayed Neon handover covers only drafts and commits present when Josh typed", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx);
    const typedAt = Date.now();
    const messageId = await fx.human(SESSION_A, WORDS, new Date(typedAt + 30_000));
    // Supply the verified history time alongside the transcript's delivery time.
    at.director.readConversation = async (session, options) => {
      const messages = await readConversation(session, options);
      for (const item of messages) {
        if ("josh" in item && item.josh.messageId === messageId) item.josh.typedAt = typedAt;
      }
      return messages;
    };
    const handOver = async () =>
      await at.attest({ digest: (await at.challenge()).digest, messageId, fits: [7] });
    at.received.set(at.pr.head, typedAt + 10_000);
    await assertRejects(handOver, DraftHold, "its latest commit arrived after Josh's message");
    at.received.set(at.pr.head, typedAt - 10_000);
    const { createdAt } = at.pr;
    at.pr.createdAt = new Date(typedAt + 5_000).toISOString();
    await assertRejects(handOver, DraftHold, "it was opened after Josh's message");
    assertEquals((await at.record()).draftHandovers, undefined);
    at.pr.createdAt = createdAt;
    await handOver();
    assertEquals((await at.record()).draftHandovers?.[0].head, at.pr.head);
  }));

Deno.test("a delayed Neon answer covers only a question shown before Josh typed it", () =>
  withDirectorFixture(async (fx) => {
    const at = await handoverFixture(fx);
    const shownAt = Date.now();
    const question = "Should I hand over web-jam-tools#7?";
    await fx.shown(SESSION_A, question, new Date(shownAt));
    const messageId = await fx.human(SESSION_A, "yes", new Date(shownAt + 30_000));
    let typedAt = shownAt - 1_000;
    at.director.readConversation = async (session, options) => {
      const messages = await readConversation(session, options);
      for (const item of messages) {
        if ("josh" in item && item.josh.messageId === messageId) item.josh.typedAt = typedAt;
      }
      return messages;
    };
    const questions = async () =>
      (await at.challenge() as unknown as { questions: Array<{ text: string }> })
        .questions.map(({ text }) => text);
    // Josh could not have been answering a question that appeared after he typed.
    assertEquals(await questions(), []);
    typedAt = shownAt + 1_000;
    assertEquals(await questions(), [question]);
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

/** Multi-draft handover fixture across all three supported coordinator hosts. */
async function multiHandoverFixture(
  fx: DirectorFixture,
  hostTool: QuestionHostTool,
  kind: "prs" | "epic" = "prs",
) {
  const home = join(fx.root, "home"), sessions = join(home, ".claude", "sessions");
  const locks = join(fx.codexHome, "thread-writer-locks");
  await Deno.mkdir(sessions, { recursive: true });
  await Deno.mkdir(join(home, ".claude", "projects"), { recursive: true });
  await Deno.mkdir(locks, { recursive: true });
  const agy: Array<{ pid: number; cwd?: string }> = [];
  const host = await questionHost(
    hostTool,
    fx,
    kind === "prs" ? "prs web-jam-tools" : "work on the Director epic",
    { readAgyProcesses: () => Promise.resolve(agy) },
  );
  const director = host.options;
  const publisher = await DRAFT_AUTHORS.Codex(fx);
  const first = await draftFixture(fx, publisher);
  await first.publish();
  const { git, root, base } = first;
  const linked = kind === "epic";
  const author = linked ? "agy — Gemini Neon" : AUTHOR;
  const model = linked ? "Neon" : "Hydrogen";

  const makeDraft = async (number: number, title: string, issueNum?: number) => {
    const dir = join(fx.root, `author-${number}`);
    const headBranch = `feature/draft-${number}`;
    await git(["worktree", "add", "-b", headBranch, dir, base], root);
    await git(["commit", "--allow-empty", "-m", title], dir);
    const head = await git(["rev-parse", "HEAD"], dir);
    const tracking = `refs/remotes/origin/${headBranch}`;
    await git(["update-ref", "--create-reflog", "-m", "update by push", tracking, head], dir);
    const pr: PullRequest = {
      repository: DRAFT_REPO,
      number,
      title,
      state: "open",
      draft: true,
      owner: "author",
      headRepository: DRAFT_REPO,
      headBranch,
      head,
      base,
      baseBranch: "dev",
      createdAt: new Date(Date.now() - 7_200_000).toISOString(),
    };
    const body = `${issueNum ? `Closes #${issueNum}` : "Draft"}\n\n🤖 Work by ${author}`;
    return { pr, checkout: dir, body, issueNum };
  };

  const d1 = await makeDraft(11, "Calendar fix", linked ? 2355 : undefined);
  const d2 = await makeDraft(12, "Calendar colors", linked ? 2356 : undefined);
  const d3 = await makeDraft(13, "Header spacing", linked ? 2357 : undefined);
  const draftsList = [d1, d2, d3];
  const open: PullRequest[] = draftsList.map((d) => d.pr);
  const bodies = new Map<number, string>(draftsList.map((d) => [d.pr.number, d.body]));
  const history: PrHistoryEntry[] = draftsList.map((d) => ({
    number: d.pr.number,
    repository: d.pr.repository,
    headRepository: d.pr.headRepository,
    headSha: d.pr.head,
    headRefName: d.pr.headBranch!,
    baseRefName: d.pr.baseBranch,
    state: "open",
    merged: false,
    body: d.body,
  }));
  const issueHistory = () => ({
    read: (repo: string) => Promise.resolve(history.filter((p) => p.repository === repo)),
  });
  const source = {
    issueHistory,
    read: ({ repo, number }: { repo: string; number: number }) => {
      const pr = open.find((item) => item.number === number)!;
      return Promise.resolve({
        ref: { repo, number },
        head: pr.head,
        baseTip: pr.base,
        baseBranch: "dev",
        draft: pr,
        body: bodies.get(number) ?? "",
        commits: [pr.head],
        comments: [],
      });
    },
    label: (sig: string) => Promise.resolve(sig === author ? model : "Astra"),
  };
  const received = new Map<string, number>();
  const handoverSource: HandoverSource = {
    issueHistory,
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
    linked ? EPIC_SCOPE : { kind: "prs", repository: DRAFT_REPO, goal: "PRs" },
    director,
  );
  if (!linked) {
    await refreshPullRequestRun(runId, pulls, director);
  } else {
    await refreshDirectorDiscovery(runId, async (scope) => {
      const snapshot = await discoverFixture(scope);
      const t2 = { ...snapshot.issues[1], ref: { repo: DRAFT_REPO, number: 2356 } };
      const t3 = { ...snapshot.issues[1], ref: { repo: DRAFT_REPO, number: 2357 } };
      return {
        ...snapshot,
        selected: [...snapshot.selected, t2, t3],
        issues: [...snapshot.issues, t2, t3],
        children: [
          ...snapshot.children,
          { parent: snapshot.issues[0].ref, child: t2.ref },
          { parent: snapshot.issues[0].ref, child: t3.ref },
        ],
        dependencyClear: [...snapshot.dependencyClear, t2, t3],
      };
    }, director);
  }
  const read: QueueRead = async (command, args, cwd) => {
    if (command === "git") {
      const result = await new Deno.Command("git", { args, cwd, stderr: "null" }).output();
      return { code: result.code, stdout: new TextDecoder().decode(result.stdout) };
    }
    const num = Number(args.find((a) => /^\d+$/.test(a)));
    const viewed = open.find((item) => item.number === num) ?? open[0];
    const value = args[0] === "pr"
      ? {
        number: viewed.number,
        state: "OPEN",
        headRefOid: viewed.head,
        headRefName: viewed.headBranch,
        baseRefName: "dev",
        baseRefOid: viewed.base,
        headRepository: { nameWithOwner: DRAFT_REPO },
        mergeable: "MERGEABLE",
        reviews: [],
        comments: [],
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
      }
      : args[1].includes("/compare/")
      ? { base_commit: { sha: viewed.base }, merge_base_commit: { sha: base }, status: "ahead" }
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
  queueSource.issueHistory = issueHistory;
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
      messages: Array<{ messageId: string; timestamp: string; text: string }>;
      questions: Array<{ digest: string; timestamp: string; text: string }>;
      drafts: Array<{ pullRequest: PullRequest; author: string }>;
      problems: Array<
        { repository: string; number: number; title?: string; author: string; reason: string }
      >;
    };
  const attest = (assessmentInput: unknown) =>
    directorCommand(["attest-draft-handover", runId], { ...options, assessmentInput });
  const queue = () =>
    directorCommand(["queue", runId], options) as Promise<{
      items: Array<{ number: number; action: string; reason: string }>;
      notices?: string[];
    }>;
  if (linked) await queue();
  return {
    runId,
    host,
    director,
    open,
    bodies,
    history,
    received,
    handoverSource,
    drafts: { d1, d2, d3 },
    makeDraft,
    challenge,
    attest,
    queue,
    async record() {
      const saved = await readRun(runId, director);
      assert("record" in saved);
      return saved.record;
    },
  };
}

const offerThree = "Hand over drafts 11, 12 and 13?";
const instructionTitle = "Save the reply and never repeat the question";
const naturalMultiCases: Array<
  [question: string | null, message: string, fits: number[], expected: number[]]
> = [
  // Natural approvals to a question naming three drafts.
  [offerThree, "all of them please", [11, 12, 13], [11, 12, 13]],
  [offerThree, "go ahead please", [11, 12, 13], [11, 12, 13]],
  [offerThree, "yes, go ahead and take them", [11, 12, 13], [11, 12, 13]],
  [offerThree, "hand them over please", [11, 12, 13], [11, 12, 13]],
  [offerThree, "take all three", [11, 12, 13], [11, 12, 13]],
  [offerThree, "yes to all", [11, 12, 13], [11, 12, 13]],
  [offerThree, "yes, hand them over, their sessions are gone", [11, 12, 13], [11, 12, 13]],
  [offerThree, "yes, I'm done with them", [11, 12, 13], [11, 12, 13]],
  [offerThree, "that's fine", [11, 12, 13], [11, 12, 13]],
  [offerThree, "please do", [11, 12, 13], [11, 12, 13]],
  [offerThree, "you can have them", [11, 12, 13], [11, 12, 13]],
  [offerThree, "do all three", [11, 12, 13], [11, 12, 13]],
  [offerThree, "let's do it", [11, 12, 13], [11, 12, 13]],
  [offerThree, "yes, just do it", [11, 12, 13], [11, 12, 13]],
  [offerThree, "yes, I'm not working on them anymore", [11, 12, 13], [11, 12, 13]],
  [offerThree, "yes, don't wait for me", [11, 12, 13], [11, 12, 13]],
  [offerThree, 'yes, ignore the words "not 13"', [11, 12, 13], [11, 12, 13]],
  // Natural status wording and formatting in coordinator questions.
  ["Drafts 11, 12 and 13 stay on hold with their authors. Hand them over?", "yes", [11, 12, 13], [
    11,
    12,
    13,
  ]],
  ["Drafts 11, 12 and 13 are ready. Hand them over?", "yes", [11, 12, 13], [11, 12, 13]],
  ["Draft 11 is on hold with its author. Hand it over?", "yes", [11], [11]],
  ["Draft 11 is still with its author. Hand it over?", "yes", [11], [11]],
  [
    `web-jam-tools#11 "${instructionTitle}" is on hold with its author, Neon. Should Director take it over?`,
    "yes",
    [11],
    [11],
  ],
  ["Hand over `web-jam-tools#11`?", "yes", [11], [11]],
  ["Hand over **11**, **12** and **13**?", "yes", [11, 12, 13], [11, 12, 13]],
  ['Hand over "#11" and "#12"?', "yes", [11, 12], [11, 12]],
  // Numbered menus: plain "1" and "option 1" work when the coordinator sends the chosen drafts.
  ["Hand over drafts?\n1. Hand over drafts 11, 12 and 13\n2. None of them", "1", [11, 12, 13], [
    11,
    12,
    13,
  ]],
  ["Hand over drafts?\n1. Hand over drafts 11 and 12\n2. None of them", "option 1", [11, 12, 13], [
    11,
    12,
  ]],
  // Count words ("11 tests") never count as naming a draft.
  ["11 tests passed. Hand over draft 12?", "yes", [11, 12], [12]],
  // Coordinator-judged subsets answering a question, plus reply additions.
  [offerThree, "yes 11 and 12", [11, 12], [11, 12]],
  [offerThree, "yes, **11** and **12**", [11, 12], [11, 12]],
  [offerThree, "yes, but not 13", [11, 12], [11, 12]],
  [offerThree, "no, only 11", [11], [11]],
  [offerThree, "take 11, but only after I push, and take 12 now", [12], [12]],
  ["Hand over drafts 11 and 12? Draft 13 will stay with its author.", "yes", [11, 12], [11, 12]],
  ["Hand over drafts 11 and 12?", "yes, and 13 too", [11, 12, 13], [11, 12, 13]],
  // Natural direct multi-draft requests without a question; unmentioned drafts stay held.
  [null, "take 11 after I push and take 12 now", [12], [12]],
  [null, "hand over drafts 11 and 12, Neon is out of tokens.", [11, 12, 13], [11, 12]],
  [null, "hand over 11, 12 and 13.", [11, 12, 13], [11, 12, 13]],
  [null, "hand over drafts 11 and 12, the sessions are gone", [11, 12], [11, 12]],
  [null, "hand over drafts 11 and 12 since Neon is done", [11, 12], [11, 12]],
  [null, "I want Director to take 11 and 12", [11, 12], [11, 12]],
  [null, "you can take 11 and 12", [11, 12], [11, 12]],
  [null, "take over drafts 11 and 12 and finish them", [11, 12], [11, 12]],
  [null, "hand over `web-jam-tools#11` and `web-jam-tools#12`", [11, 12], [11, 12]],
  [null, "hand over the drafts on hold: 11, 12 and 13", [11, 12, 13], [11, 12, 13]],
  [null, "hand over web-jam-tools#11 " + instructionTitle, [11], [11]],
  [null, 'hand over web-jam-tools#11 "' + instructionTitle + '"', [11], [11]],
];

for (const hostTool of QUESTION_HOSTS) {
  Deno.test(hostTool + " keeps a menu number separate from a draft with that number", async () => {
    await withDirectorFixture(async (fx) => {
      const at = await multiHandoverFixture(fx, hostTool, "prs");
      const unrelated = await at.makeDraft(1, "Unrelated change");
      at.open.push(unrelated.pr);
      at.bodies.set(1, unrelated.body);
      await at.host.show("1. Hand over drafts 11 and 12\n2. Wait");
      const messageId = await at.host.say("1");
      const { digest, questions } = await at.challenge();
      await assertRejects(
        () => at.attest({ digest, messageId, fits: [1] }),
        DraftHold,
        "numbered question",
      );
      const result = await at.attest({
        digest,
        messageId,
        question: questions.at(-1)!.digest,
        fits: [11, 12, 1],
        several: true,
      }) as { held: Array<{ number: number }> };
      assertEquals(result.held.map((d) => d.number), [1]);
      assertEquals((await at.record()).draftHandovers?.map((d) => d.number), [11, 12]);
    });
  });

  Deno.test(
    hostTool + " accepts natural multi-draft requests, approvals, and coordinator-chosen subsets",
    async () => {
      for (const [question, message, fits, expected] of naturalMultiCases) {
        await withDirectorFixture(async (fx) => {
          const at = await multiHandoverFixture(fx, hostTool);
          at.drafts.d1.pr.title = instructionTitle;
          if (question) await at.host.show(question);
          const messageId = await at.host.say(message);
          const { digest, questions } = await at.challenge();
          await at.attest({
            digest,
            messageId,
            fits,
            several: true,
            ...(question ? { question: questions.at(-1)!.digest } : {}),
          });
          const saved = (await at.record()).draftHandovers ?? [];
          assertEquals(
            saved.map((item) => item.number),
            expected,
            `${message} (fits: ${JSON.stringify(fits)})`,
          );
        });
      }
    },
  );

  Deno.test(hostTool + " accepts natural single-draft requests without several", async () => {
    const singleCases: Array<[message: string, fit: number]> = [
      ["hand over draft 11, Neon is out of tokens", 11],
      ["please finish draft 11", 11],
      ["give draft 11 to Director", 11],
      ["take over draft 11, I closed its session by accident", 11],
      ["the session for draft 11 is gone, take it over", 11],
      ["hand over the draft for the calendar fix, its session is gone", 11],
      ["hand over the header spacing draft", 13],
    ];
    for (const [message, fit] of singleCases) {
      await withDirectorFixture(async (fx) => {
        const at = await multiHandoverFixture(fx, hostTool);
        const messageId = await at.host.say(message);
        const { digest } = await at.challenge();
        const res = await at.attest({ digest, messageId, fits: [fit] }) as {
          handedOver: { number: number };
        };
        assertEquals(res.handedOver.number, fit, message);
      });
    }
    // Singular ambiguity and explicit draft mismatches remain refused.
    await withDirectorFixture(async (fx) => {
      const at = await multiHandoverFixture(fx, hostTool);
      const instruction = async (text: string) => {
        const messageId = await at.host.say(text);
        const { digest } = await at.challenge();
        return (fits: number[]) => at.attest({ digest, messageId, fits });
      };
      const ambiguous = await instruction("hand over the calendar draft");
      await assertRejects(() => ambiguous([11, 12]), Error, "Several drafts fit");
      const numbered = await instruction("hand over the calendar draft #12");
      await assertRejects(() => numbered([11]), DraftHold, "does not match");
      const exact = await instruction("hand over the calendar colors draft");
      await assertRejects(() => exact([11]), DraftHold, "does not match");
      await assertRejects(() => exact([11, 12]), Error, "Several drafts fit");
      assertEquals((await at.record()).draftHandovers, undefined);
      await exact([12]);
      assertEquals((await at.record()).draftHandovers?.map((d) => d.number), [12]);
    });
  });

  Deno.test(`${hostTool} hands over three drafts named in one message, and from yes to a question`, async () => {
    // 1. Name three drafts directly in one message.
    await withDirectorFixture(async (fx) => {
      const direct = await multiHandoverFixture(fx, hostTool, "prs");
      const msg1 = await direct.host.say(
        "hand over #11, #12, and #13 please, their sessions are gone",
      );
      const ch1 = await direct.challenge();
      const res1 = await direct.attest({
        digest: ch1.digest,
        messageId: msg1,
        fits: [11, 12, 13],
        several: true,
      }) as {
        handedOver: Array<{ number: number }>;
        held: Array<{ number?: number; reason: string }>;
      };
      assertEquals(res1.handedOver.map((d) => d.number), [11, 12, 13]);
      assertEquals(res1.held, []);
      const rec1 = await direct.record();
      assertEquals(rec1.draftHandovers?.map((h) => h.number), [11, 12, 13]);
      assertEquals(rec1.pendingQuestions, []);
      assert(!JSON.stringify(rec1).includes("their sessions are gone"));
      assertEquals(
        (await direct.queue()).items.map(({ number, action }) => [number, action]),
        [[11, "review"], [12, "review"], [13, "review"]],
      );
    });

    // 2. Answer "yes" to a question that names three drafts, keeping both message and question refs.
    await withDirectorFixture(async (fx) => {
      const asked = await multiHandoverFixture(fx, hostTool, "prs");
      const qText =
        'Should I hand over web-jam-tools#11 "Calendar fix", web-jam-tools#12 "Calendar colors", and web-jam-tools#13 "Header spacing"?';
      await asked.host.show(qText);
      const msg2 = await asked.host.say("yes");
      const ch2 = await asked.challenge();
      const q = ch2.questions.find((item) => item.text === qText);
      assert(q, "coordinator question must appear in challenge-draft-handover");
      // Text the coordinator shows after Josh's latest message must not invalidate the digest.
      await asked.host.show("All three match. Saving the handover now.");
      const res2 = await asked.attest({
        digest: ch2.digest,
        messageId: msg2,
        question: q.digest,
        fits: [11, 12, 13],
        several: true,
      }) as {
        handedOver: Array<{ number: number }>;
        held: Array<{ number?: number; reason: string }>;
      };
      assertEquals(res2.handedOver.map((d) => d.number), [11, 12, 13]);
      assertEquals(res2.held, []);
      const rec2 = await asked.record();
      assertEquals(rec2.pendingQuestions, []);
      assertEquals(rec2.draftHandovers?.length, 3);
      for (const saved of rec2.draftHandovers!) {
        assertEquals(saved.messageId, msg2);
        assertEquals(saved.question?.digest, q.digest);
        assertEquals(saved.question?.timestamp, q.timestamp);
      }
      assert(!JSON.stringify(rec2).includes(qText));
    });

    // 3. Single handover also succeeds when the coordinator prints status text between challenge and attest.
    await withDirectorFixture(async (fx) => {
      const single = await multiHandoverFixture(fx, hostTool, "prs");
      const msg = await single.host.say("hand over the header spacing draft");
      const ch = await single.challenge();
      await single.host.show("Header spacing matches. Saving the handover now.");
      const res = await single.attest({
        digest: ch.digest,
        messageId: msg,
        fits: [13],
      }) as { handedOver: { number: number } };
      assertEquals(res.handedOver.number, 13);
    });
  });
}

Deno.test("multi-draft handover isolates unpublished edits, closure, changed issue link, interruption and fourth drafts", async () => {
  // A. Unpublished edits in one draft leave the other two handed over.
  await withDirectorFixture(async (fx) => {
    const edits = await multiHandoverFixture(fx, "codex", "prs");
    const dirtyFile = join(edits.drafts.d2.checkout, "wip.ts");
    await Deno.writeTextFile(dirtyFile, "uncommitted");
    await edits.host.show("Hand over #11, #12, and #13?");
    const editMsg = await edits.host.say("yes");
    const editCh = await edits.challenge();
    const editQ = editCh.questions.at(-1)!;
    const editRes = await edits.attest({
      digest: editCh.digest,
      messageId: editMsg,
      question: editQ.digest,
      fits: [11, 12, 13],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(editRes.handedOver.map((d) => d.number), [11, 13]);
    assertEquals(editRes.held.length, 1);
    assertEquals(editRes.held[0].number, 12);
    assertStringIncludes(editRes.held[0].reason, "holds unpublished edits");
    assertEquals((await edits.record()).draftHandovers?.map((h) => h.number), [11, 13]);
  });

  // B. One draft closes after the question; the other two are still handed over.
  await withDirectorFixture(async (fx) => {
    const closed = await multiHandoverFixture(fx, "claude-code", "prs");
    await closed.host.show("Hand over #11, #12, and #13?");
    const closedMsg = await closed.host.say("all of them");
    // #12 closes after the question.
    closed.open.splice(1, 1);
    const closedCh = await closed.challenge();
    const closedQ = closedCh.questions.at(-1)!;
    const closedRes = await closed.attest({
      digest: closedCh.digest,
      messageId: closedMsg,
      question: closedQ.digest,
      fits: [11, 12, 13],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(closedRes.handedOver.map((d) => d.number), [11, 13]);
    assertEquals(closedRes.held.length, 1);
    assertEquals(closedRes.held[0].number, 12);
    assertStringIncludes(closedRes.held[0].reason, "closed");
    assertEquals((await closed.record()).draftHandovers?.map((h) => h.number), [11, 13]);
  });

  // C. One linked draft's issue link changes after the question; the other two are still handed over.
  await withDirectorFixture(async (fx) => {
    const linked = await multiHandoverFixture(fx, "agy", "epic");
    await linked.host.show("Hand over #11, #12, and #13?");
    const linkedMsg = await linked.host.say("yes");
    // #12's body changes to point at a different issue.
    linked.bodies.set(12, "Closes #9999\n\n🤖 Work by agy — Gemini Neon");
    linked.history[1].body = "Closes #9999\n\n🤖 Work by agy — Gemini Neon";
    const linkedCh = await linked.challenge();
    const linkedQ = linkedCh.questions.at(-1)!;
    const linkedRes = await linked.attest({
      digest: linkedCh.digest,
      messageId: linkedMsg,
      question: linkedQ.digest,
      fits: [11, 12, 13],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(linkedRes.handedOver.map((d) => d.number), [11, 13]);
    assertEquals(linkedRes.held.length, 1);
    assertEquals(linkedRes.held[0].number, 12);
    assertStringIncludes(linkedRes.held[0].reason, "issue link");
    assertEquals((await linked.record()).draftHandovers?.map((h) => h.number), [11, 13]);
  });

  // C2. Another PR makes one linked draft ambiguous; the other two are still handed over.
  await withDirectorFixture(async (fx) => {
    const ambigLink = await multiHandoverFixture(fx, "codex", "epic");
    await ambigLink.host.show("Hand over #11, #12, and #13?");
    const msg = await ambigLink.host.say("yes");
    ambigLink.history.push({ ...ambigLink.history[1], number: 99 });
    const ch = await ambigLink.challenge();
    const q = ch.questions.at(-1)!;
    const res = await ambigLink.attest({
      digest: ch.digest,
      messageId: msg,
      question: q.digest,
      fits: [11, 12, 13],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(res.handedOver.map((d) => d.number), [11, 13]);
    assertEquals(res.held.length, 1);
    assertEquals(res.held[0].number, 12);
    assertStringIncludes(res.held[0].reason, "ambiguous");
    assertEquals((await ambigLink.record()).draftHandovers?.map((h) => h.number), [11, 13]);
  });

  // D. Interrupt after the first save; retrying continues with the remaining two once each.
  await withDirectorFixture(async (fx) => {
    const interrupted = await multiHandoverFixture(fx, "codex", "prs");
    await interrupted.host.show("Hand over #11, #12, and #13?");
    const intMsg = await interrupted.host.say("yes");
    const intCh = await interrupted.challenge();
    const intQ = intCh.questions.at(-1)!;
    const origReceived = interrupted.handoverSource.receivedAt;
    const runDir = runPaths(interrupted.runId, interrupted.director).dir;
    let crashed = false;
    interrupted.handoverSource.receivedAt = async (repo, branch, head) => {
      if (!crashed && head === interrupted.drafts.d2.pr.head) {
        crashed = true;
        // Make state.tmp creation fail during the second save after #11 is already persisted.
        await Deno.chmod(runDir, 0o500);
      }
      return await origReceived(repo, branch, head);
    };
    try {
      await assertRejects(() =>
        interrupted.attest({
          digest: intCh.digest,
          messageId: intMsg,
          question: intQ.digest,
          fits: [11, 12, 13],
          several: true,
        })
      );
    } finally {
      await Deno.chmod(runDir, 0o700);
      interrupted.handoverSource.receivedAt = origReceived;
    }
    // First draft was saved durably before the interruption.
    assertEquals((await interrupted.record()).draftHandovers?.map((h) => h.number), [11]);
    // Retry with the same reply: #11 is already saved, #12 and #13 follow once each.
    const resumedRes = await interrupted.attest({
      digest: intCh.digest,
      messageId: intMsg,
      question: intQ.digest,
      fits: [11, 12, 13],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      alreadyHandedOver?: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(resumedRes.alreadyHandedOver?.map((d) => d.number), [11]);
    assertEquals(resumedRes.handedOver.map((d) => d.number), [12, 13]);
    assertEquals(resumedRes.held, []);
    assertEquals((await interrupted.record()).draftHandovers?.map((h) => h.number), [11, 12, 13]);
    // Resuming the run keeps all three handed over and schedules each once.
    await fx.invocation(SESSION_A, `resume ${interrupted.runId}`);
    await resumeRun(interrupted.runId, interrupted.director);
    assertEquals(
      (await interrupted.queue()).items.map(({ number, action }) => [number, action]),
      [[11, "review"], [12, "review"], [13, "review"]],
    );
  });

  // D2. An unreadable check on one draft holds only that draft while others proceed.
  await withDirectorFixture(async (fx) => {
    const unreadable = await multiHandoverFixture(fx, "codex", "prs");
    const uOrigReceived = unreadable.handoverSource.receivedAt;
    unreadable.handoverSource.receivedAt = (repo, branch, head) => {
      if (head === unreadable.drafts.d2.pr.head) return Promise.reject(new Error("offline"));
      return uOrigReceived(repo, branch, head);
    };
    const uMsg = await unreadable.host.say("hand over #11, #12, and #13");
    const uCh = await unreadable.challenge();
    const uRes = await unreadable.attest({
      digest: uCh.digest,
      messageId: uMsg,
      fits: [11, 12, 13],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(uRes.handedOver.map((d) => d.number), [11, 13]);
    assertEquals(uRes.held.length, 1);
    assertEquals(uRes.held[0].number, 12);
    assertStringIncludes(
      uRes.held[0].reason,
      "GitHub's record of when this commit arrived cannot be read",
    );
  });

  // E. A fourth draft left out of the question, or opened after it, stays with its author.
  await withDirectorFixture(async (fx) => {
    const fourth = await multiHandoverFixture(fx, "codex", "prs");
    const leftOut = await fourth.makeDraft(14, "Left out draft");
    const numberedBullet = await fourth.makeDraft(1, "Unrelated draft number one");
    const openedLater = await fourth.makeDraft(15, "Opened later draft");
    fourth.open.push(leftOut.pr, numberedBullet.pr, openedLater.pr);
    fourth.bodies.set(14, leftOut.body);
    fourth.bodies.set(1, numberedBullet.body);
    fourth.bodies.set(15, openedLater.body);
    const listQ = [
      "Should I hand over these three drafts?",
      '1. web-jam-tools#11 "Calendar fix"',
      '2. web-jam-tools#12 "Calendar colors"',
      '3. web-jam-tools#13 "Header spacing"',
    ].join("\n");
    await fourth.host.show(listQ);
    // #15 opened after the question (even if named in a bad fits list).
    openedLater.pr.createdAt = new Date(Date.now() + 5_000).toISOString();
    // #12 gets a new commit after the question (even before Josh replies "yes").
    fourth.received.set(fourth.drafts.d2.pr.head, Date.now() + 5_000);
    const fourthMsg = await fourth.host.say("yes");
    const fourthCh = await fourth.challenge();
    const fourthQ = fourthCh.questions.find((item) => item.text === listQ)!;
    const fourthRes = await fourth.attest({
      digest: fourthCh.digest,
      messageId: fourthMsg,
      question: fourthQ.digest,
      fits: [11, 12, 13, 14, 1, 15],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(fourthRes.handedOver.map((d) => d.number), [11, 13]);
    assertEquals(fourthRes.held.map((h) => h.number), [12, 14, 1, 15]);
    assertStringIncludes(fourthRes.held[0].reason, "after the question");
    assertStringIncludes(fourthRes.held[1].reason, "did not name it");
    assertStringIncludes(fourthRes.held[2].reason, "did not name it");
    assertEquals((await fourth.record()).draftHandovers?.map((h) => h.number), [11, 13]);
  });

  // F. Nearest valid refusals: bare yes without question, refusal reply, ambiguous singular,
  // intervening human message, invalid question digest, and unreadable conversation.
  await withDirectorFixture(async (fx) => {
    const guard = await multiHandoverFixture(fx, "codex", "prs");
    await guard.host.show("Hand over #11 and #12?");
    const bareYes = await guard.host.say("yes");
    const gCh1 = await guard.challenge();
    await assertRejects(
      () =>
        guard.attest({ digest: gCh1.digest, messageId: bareYes, fits: [11, 12], several: true }),
      DraftHold,
      "question",
    );
    const noMsg = await guard.host.say("no, leave them alone");
    await guard.host.show("Hand over #11 and #12?");
    const noReply = await guard.host.say("no");
    const gCh2 = await guard.challenge();
    const gQ2 = gCh2.questions.at(-1)!;
    await assertRejects(
      () =>
        guard.attest({
          digest: gCh2.digest,
          messageId: noReply,
          question: gQ2.digest,
          fits: [11, 12],
          several: true,
        }),
      DraftHold,
    );
    const ambigMsg = await guard.host.say("hand over the calendar draft");
    const gCh3 = await guard.challenge();
    await assertRejects(
      () => guard.attest({ digest: gCh3.digest, messageId: ambigMsg, fits: [11, 12] }),
      Error,
      'Several drafts fit; ask Josh which one he means: 11 "Calendar fix", 12 "Calendar colors"',
    );
    // Intervening message breaks the link between an earlier question and a later "yes".
    await guard.host.show("Hand over #11 and #12?");
    await guard.host.say("wait, check CI first");
    const midCh = await guard.challenge();
    const earlierQ = midCh.questions.at(-1)!;
    const lateYes = await guard.host.say("yes");
    const gChMid = await guard.challenge();
    await assertRejects(
      () =>
        guard.attest({
          digest: gChMid.digest,
          messageId: lateYes,
          question: earlierQ.digest,
          fits: [11, 12],
          several: true,
        }),
      DraftHold,
      "cannot be verified",
    );
    // Unreadable question digest hands over nothing.
    await guard.host.show("Hand over #11 and #12?");
    const yesAgain = await guard.host.say("yes");
    const gCh4 = await guard.challenge();
    await assertRejects(
      () =>
        guard.attest({
          digest: gCh4.digest,
          messageId: yesAgain,
          question: "0".repeat(64),
          fits: [11, 12],
          several: true,
        }),
      DraftHold,
      "cannot be verified",
    );
    // Unreadable conversation fails closed and hands over nothing.
    await assertRejects(
      () =>
        directorCommand(["challenge-draft-handover", guard.runId], {
          director: {
            ...guard.director,
            readConversation: () => Promise.reject(new Error("transcript corrupt")),
          },
          handoverSource: guard.handoverSource,
        }),
      Error,
      "transcript corrupt",
    );
    assert(noMsg.length > 0);
    assertEquals((await guard.record()).draftHandovers, undefined);
  });
});

Deno.test("common question answers require the question ref, while draft-identifying descriptions still work", async () => {
  const answers = [
    "1",
    "y",
    "approve",
    "yes i approve",
    "yes, do that",
    "yes to all",
    "yes to all three",
    "yes, all three of them",
    "all of those",
    "the ones you listed",
    "option 1",
    "correct",
    "the first one",
    "sounds good to me",
    "yes, do it now",
    "yes hand that one over now",
    "yes, hand it over to director",
  ];
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "codex", "prs");
    const d4 = await at.makeDraft(14, "Director: accept unshown draft");
    at.open.push(d4.pr);
    at.bodies.set(14, d4.body);
    for (const reply of answers) {
      await at.host.show("Hand over #11?");
      const messageId = await at.host.say(reply);
      const ch = await at.challenge();
      await assertRejects(
        () =>
          at.attest({
            digest: ch.digest,
            messageId,
            fits: [11, 12, 13, 14],
            several: true,
          }),
        DraftHold,
        "question",
      );
      await assertRejects(
        () => at.attest({ digest: ch.digest, messageId, fits: [14] }),
        DraftHold,
        "question",
      );
    }
    assertEquals((await at.record()).draftHandovers, undefined);

    // Without a question ref, multi-draft handover only accepts drafts named in Josh's message.
    const partialMsg = await at.host.say("hand over #11 and #12");
    const chPartial = await at.challenge();
    const partialRes = await at.attest({
      digest: chPartial.digest,
      messageId: partialMsg,
      fits: [11, 12, 14],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(partialRes.handedOver.map((d) => d.number), [11, 12]);
    assertEquals(partialRes.held.map((h) => h.number), [14]);
    assertStringIncludes(partialRes.held[0].reason, "Josh's message did not name it");

    // A single-draft description with a distinctive title word or author still works without a
    // question reference.
    const descMsg = await at.host.say("hand over the header spacing draft");
    const chDesc = await at.challenge();
    const descRes = await at.attest({
      digest: chDesc.digest,
      messageId: descMsg,
      fits: [13],
    }) as { handedOver: { number: number } };
    assertEquals(descRes.handedOver.number, 13);

    const sharedAuthor = await at.host.say("hand over Hydrogen's draft");
    const before = await at.challenge();
    await assertRejects(
      () => at.attest({ digest: before.digest, messageId: sharedAuthor, fits: [11, 12, 13, 14] }),
      Error,
      "Several drafts fit",
    );
    // Once the other three drafts leave the open list, the author is unique.
    at.open.splice(0, 3);
    const authorMsg = await at.host.say("hand over Hydrogen's draft");
    const chAuthor = await at.challenge();
    const authorRes = await at.attest({
      digest: chAuthor.digest,
      messageId: authorMsg,
      fits: [14],
    }) as { handedOver: { number: number } };
    assertEquals(authorRes.handedOver.number, 14);
  });
});

Deno.test("mixed instructions succeed while whole-reply declines are refused", async () => {
  const mixedDirect: Array<{ text: string; fits: number[] }> = [
    { text: "leave #12 with its author and hand over #11 and #13", fits: [11, 13] },
    { text: "skip #12, hand over #11 and #13", fits: [11, 13] },
    { text: "wait on #12 but take over #11 and #13", fits: [11, 13] },
    { text: "no problem, hand over #11 and #13", fits: [11, 13] },
    { text: "none of them are active, hand over #11, #12 and #13", fits: [11, 12, 13] },
  ];
  for (const { text, fits } of mixedDirect) {
    await withDirectorFixture(async (fx) => {
      const at = await multiHandoverFixture(fx, "codex", "prs");
      const messageId = await at.host.say(text);
      const ch = await at.challenge();
      const res = await at.attest({
        digest: ch.digest,
        messageId,
        fits,
        several: true,
      }) as {
        handedOver: Array<{ number: number }>;
        held: Array<{ number?: number; reason: string }>;
      };
      assertEquals(res.handedOver.map((d) => d.number), fits);
      assertEquals(res.held, []);
    });
  }

  // "no, only #11" and "no, not #12, just #11 and #13" answering a question hand over only the
  // drafts named in the reply, while "no problem" is allowed through.
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "claude-code", "prs");
    await at.host.show("Hand over #11, #12, and #13?");
    const messageId = await at.host.say("no, only #11");
    const ch = await at.challenge();
    const q = ch.questions.at(-1)!;
    const res = await at.attest({
      digest: ch.digest,
      messageId,
      question: q.digest,
      fits: [11],
    }) as { handedOver: { number: number } };
    assertEquals(res.handedOver.number, 11);

    await at.host.show("Hand over #11, #12, and #13?");
    const partialNo = await at.host.say("no, not #12, just #11 and #13");
    const ch2 = await at.challenge();
    const q2 = ch2.questions.at(-1)!;
    const res2 = await at.attest({
      digest: ch2.digest,
      messageId: partialNo,
      question: q2.digest,
      fits: [11, 13],
      several: true,
    }) as { handedOver: Array<{ number: number }>; held: Array<{ number?: number }> };
    assertEquals(res2.handedOver.map((d) => d.number), [11, 13]);
    assertEquals(res2.held, []);

    await at.host.show("Hand over #12?");
    const noProb = await at.host.say("no problem");
    const ch3 = await at.challenge();
    const q3 = ch3.questions.at(-1)!;
    const res3 = await at.attest({
      digest: ch3.digest,
      messageId: noProb,
      question: q3.digest,
      fits: [12],
    }) as { handedOver: { number: number } };
    assertEquals(res3.handedOver.number, 12);
  });

  // Negative question replies naming no draft remain refused.
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "codex", "prs");
    for (
      const decline of [
        "no",
        "no, leave them alone",
        "none of them",
        "not yet",
        "hold off",
        "hold",
        "hold on",
        "no, hold on",
        "hold it",
        "hold them",
        "hold that for now",
        "no, hold those",
        "leave them with their authors",
        "don't",
        "not now",
        "no, not now",
        "no way",
        "nope, not those",
        "no, don't hand those over yet",
        "no, keep them with their authors",
        "skip them",
        "no, skip them",
        "don't hand them over",
      ]
    ) {
      await at.host.show("Hand over #11, #12 and #13?");
      const messageId = await at.host.say(decline);
      const ch = await at.challenge();
      const q = ch.questions.at(-1)!;
      await assertRejects(
        () =>
          at.attest({
            digest: ch.digest,
            messageId,
            question: q.digest,
            fits: [11, 12, 13],
            several: true,
          }),
        DraftHold,
        "declined",
      );
    }
    assertEquals((await at.record()).draftHandovers, undefined);
  });
});

Deno.test("challenge surfaces problem drafts before and after queue refresh so ambiguous singular handovers still ask Josh", () =>
  withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "codex", "epic");
    // Make "Calendar colors" (#12) have an ambiguous issue link and run `queue` so the link is
    // marked `unverified` in the saved queue record.
    at.history.push({ ...at.history[1], number: 99 });
    await at.queue();
    assertEquals(
      savedLinks(await at.record()).find((l) => l.number === 12)?.unverified,
      true,
    );
    const messageId = await at.host.say("hand over the calendar draft");
    const ch = await at.challenge();
    assertEquals(ch.drafts.map((d) => d.pullRequest.number), [11, 13]);
    assertEquals(ch.problems.length, 1);
    assertEquals(ch.problems[0].number, 12);
    assertEquals(ch.problems[0].title, "Calendar colors");
    assertStringIncludes(ch.problems[0].reason, "ambiguous");
    // Comparing against both drafts and problems finds #11 and #12, refusing singular handover.
    await assertRejects(
      () => at.attest({ digest: ch.digest, messageId, fits: [11, 12] }),
      Error,
      'Several drafts fit; ask Josh which one he means: 11 "Calendar fix", 12 "Calendar colors"',
    );
    const exact = await at.host.say("hand over the calendar colors draft");
    const exactChallenge = await at.challenge();
    await assertRejects(
      () => at.attest({ digest: exactChallenge.digest, messageId: exact, fits: [11] }),
      DraftHold,
    );
    assertEquals((await at.record()).draftHandovers, undefined);
    // Only 11 and the held 12 have the same author.
    at.bodies.set(13, at.drafts.d3.body.replace("Gemini Neon", "Gemini Hydrogen"));
    const byAuthor = await at.host.say("hand over Neon's draft");
    const byAuthorChallenge = await at.challenge();
    assertEquals(byAuthorChallenge.problems[0].author, "agy — Gemini Neon");
    await assertRejects(
      () => at.attest({ digest: byAuthorChallenge.digest, messageId: byAuthor, fits: [11, 12] }),
      Error,
      'Several drafts fit; ask Josh which one he means: 11 "Calendar fix", 12 "Calendar colors"',
    );
    assertEquals((await at.record()).draftHandovers, undefined);
    // Naming both drafts together hands over #11 and holds #12 with its real ambiguous-link reason.
    const bothMsg = await at.host.say("hand over #11 and #12");
    const chBoth = await at.challenge();
    const bothRes = await at.attest({
      digest: chBoth.digest,
      messageId: bothMsg,
      fits: [11, 12],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(bothRes.handedOver.map((d) => d.number), [11]);
    assertEquals(bothRes.held.length, 1);
    assertEquals(bothRes.held[0].number, 12);
    assertStringIncludes(bothRes.held[0].reason, "ambiguous");
  }));

Deno.test("plain numbers and mixed separators name drafts while bullets stay excluded and cross-repo numbers still require repo", async () => {
  const directForms = [
    "hand over 11, 12 and 13",
    "hand over PR11, PR12 and PR13",
    "hand over draft numbers 11, 12 and 13",
    "hand over #11, 12 and 13",
    "drafts 11, 12, & 13",
    "drafts 11/12/13",
    "PRs 11, 12 plus 13",
    "take over drafts 11 to 13",
    "hand over PRs 11-13",
    "hand over drafts 11 through 13",
    "take the 11 and 12 drafts, and 13",
    "take the 11, 12 and 13 drafts",
    "11: take it. 12: take it. 13: take it.",
  ];
  for (const text of directForms) {
    await withDirectorFixture(async (fx) => {
      const at = await multiHandoverFixture(fx, "codex", "prs");
      const messageId = await at.host.say(text);
      const ch = await at.challenge();
      const res = await at.attest({
        digest: ch.digest,
        messageId,
        fits: [11, 12, 13],
        several: true,
      }) as { handedOver: Array<{ number: number }>; held: Array<{ number?: number }> };
      assertEquals(res.handedOver.map((d) => d.number), [11, 12, 13]);
      assertEquals(res.held, []);
    });
  }

  // Question answers with plain numbers, "or" lists, and plain-number reply additions ("yes, and 14 too").
  for (const question of ["Hand over 11, 12 and 13?", "Drafts 11, 12 or 13"]) {
    await withDirectorFixture(async (fx) => {
      const at = await multiHandoverFixture(fx, "codex", "prs");
      const d14 = await at.makeDraft(14, "Added plain number");
      at.open.push(d14.pr);
      at.bodies.set(14, d14.body);
      await at.host.show(question);
      const messageId = await at.host.say("yes, and 14 too");
      const ch = await at.challenge();
      const q = ch.questions.at(-1)!;
      const res = await at.attest({
        digest: ch.digest,
        messageId,
        question: q.digest,
        fits: [11, 12, 13, 14],
        several: true,
      }) as { handedOver: Array<{ number: number }>; held: Array<{ number?: number }> };
      assertEquals(res.handedOver.map((d) => d.number), [11, 12, 13, 14]);
      assertEquals(res.held, []);
    });
  }

  // A colon after a listed number does not hide it, but a time still names nothing.
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "codex", "prs");
    await at.host.show("Hand over these drafts as of 12:30?\n- 11: Date\n- 13: Shade");
    const messageId = await at.host.say("yes");
    const ch = await at.challenge();
    const res = await at.attest({
      digest: ch.digest,
      messageId,
      question: ch.questions.at(-1)!.digest,
      fits: [11, 12, 13],
      several: true,
    }) as { handedOver: Array<{ number: number }>; held: Array<{ number?: number }> };
    assertEquals(res.handedOver.map((d) => d.number), [11, 13]);
    assertEquals(res.held.map((d) => d.number), [12]);
  });

  // A described draft is held with what is missing, and a named pair points to "several".
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "codex", "prs");
    const described = await at.host.say("hand over both calendar drafts");
    const ch = await at.challenge();
    await assertRejects(
      () => at.attest({ digest: ch.digest, messageId: described, fits: [11, 12], several: true }),
      DraftHold,
      "gives no number or exact title",
    );
    const pair = await at.host.say("hand over draft 11, 12 is still mine");
    const ch2 = await at.challenge();
    await assertRejects(
      () => at.attest({ digest: ch2.digest, messageId: pair, fits: [11] }),
      Error,
      'send "several":true',
    );
  });

  // Bare "12" alone hands over draft 12.
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "codex", "prs");
    const messageId = await at.host.say("12");
    const ch = await at.challenge();
    const res = await at.attest({
      digest: ch.digest,
      messageId,
      fits: [12],
    }) as { handedOver: { number: number } };
    assertEquals(res.handedOver.number, 12);
  });

  // Cross-repo bare number still requires the repository name.
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "codex", "epic");
    const other = "WebJamApps/web-jam-back";
    const record = await at.record();
    const links = savedLinks(record);
    links.push({ ...links[0], repository: other, headRepository: other });
    await saveRecord(record, at.director);
    const otherPr = { ...at.drafts.d1.pr, repository: other, headRepository: other };
    const origOpen = at.handoverSource.open;
    const origBodies = at.handoverSource.bodies;
    at.handoverSource.open = (repo) => repo === other ? Promise.resolve([otherPr]) : origOpen(repo);
    at.handoverSource.bodies = (repo) =>
      repo === other ? Promise.resolve(new Map([[11, at.drafts.d1.body]])) : origBodies(repo);
    const bareNum = await at.host.say("hand over 11");
    const ch = await at.challenge();
    await assertRejects(
      () => at.attest({ digest: ch.digest, messageId: bareNum, fits: [`${DRAFT_REPO}#11`] }),
      DraftHold,
      "question",
    );
  });
});

Deno.test("question and reply naming handles plural lists, titles with issue refs, and reply additions", async () => {
  // 1. Plural lists ("PRs 11, 12 and 13" and "drafts 11, 12 and 13"), plus bullet safety.
  for (const question of ["Hand over PRs 11, 12 and 13?", "Hand over drafts 11, 12 and 13?"]) {
    await withDirectorFixture(async (fx) => {
      const at = await multiHandoverFixture(fx, "codex", "prs");
      await at.host.show(question);
      const messageId = await at.host.say("yes");
      const ch = await at.challenge();
      const q = ch.questions.at(-1)!;
      const res = await at.attest({
        digest: ch.digest,
        messageId,
        question: q.digest,
        fits: [11, 12, 13],
        several: true,
      }) as {
        handedOver: Array<{ number: number }>;
        held: Array<{ number?: number; reason: string }>;
      };
      assertEquals(res.handedOver.map((d) => d.number), [11, 12, 13]);
      assertEquals(res.held, []);
    });
  }

  // Numbered list bullets after a newline must not match as a draft number.
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "codex", "prs");
    const d1 = await at.makeDraft(1, "Unrelated bullet draft");
    at.open.push(d1.pr);
    at.bodies.set(1, d1.body);
    await at.host.show("Hand over these drafts\n1. #11\n2. #12");
    const messageId = await at.host.say("yes");
    const ch = await at.challenge();
    const q = ch.questions.at(-1)!;
    const res = await at.attest({
      digest: ch.digest,
      messageId,
      question: q.digest,
      fits: [11, 12, 1],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(res.handedOver.map((d) => d.number), [11, 12]);
    assertEquals(res.held.map((h) => h.number), [1]);
    assertStringIncludes(res.held[0].reason, "did not name it");
  });

  // 2. Title matching still works when another issue number is cited, and handles metacharacters
  // without RegExp while respecting word boundaries.
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "agy", "prs");
    at.drafts.d3.pr.title = "Header (spacing) [v2+]";
    const substringDraft = await at.makeDraft(14, "Calendar");
    at.open.push(substringDraft.pr);
    at.bodies.set(14, substringDraft.body);
    await at.host.show(
      'For web-jam-tools#2355, hand over "Calendar fix", "Calendar colors", and "Header (spacing) [v2+]"?',
    );
    const messageId = await at.host.say("yes");
    const ch = await at.challenge();
    const q = ch.questions.at(-1)!;
    const res = await at.attest({
      digest: ch.digest,
      messageId,
      question: q.digest,
      fits: [11, 12, 13],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(res.handedOver.map((d) => d.number), [11, 12, 13]);
    assertEquals(res.held, []);

    // Word-boundary check: "Calendar fixes" must not match "Calendar fix".
    await at.host.show('Hand over "Calendar fixes"?');
    const msg2 = await at.host.say("yes, go ahead");
    const ch2 = await at.challenge();
    const q2 = ch2.questions.at(-1)!;
    const res2 = await at.attest({
      digest: ch2.digest,
      messageId: msg2,
      question: q2.digest,
      fits: [11],
      several: true,
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(res2.handedOver, []);
    assertEquals(res2.held.map((h) => h.number), [11]);
    assertStringIncludes(res2.held[0].reason, "did not name it");
  });

  // 3. "yes, and #14 too" checks #11-13 against the question time and #14 against Josh's message.
  await withDirectorFixture(async (fx) => {
    const at = await multiHandoverFixture(fx, "codex", "prs");
    const d14 = await at.makeDraft(14, "Added in reply");
    const d15 = await at.makeDraft(15, "Commit after reply");
    const d16 = await at.makeDraft(16, "Not named anywhere");
    at.open.push(d14.pr, d15.pr, d16.pr);
    at.bodies.set(14, d14.body);
    at.bodies.set(15, d15.body);
    at.bodies.set(16, d16.body);

    const baseAt = Date.now() + 1_000;
    const qAt = baseAt + 1_000;
    const betweenAt = baseAt + 5_000;
    const msgAt = baseAt + 10_000;
    const afterMsgAt = baseAt + 15_000;

    // #12 got a commit AFTER the question (must be held), while #14 was opened & pushed AFTER
    // the question but BEFORE Josh's reply (must succeed because Josh named #14 in his reply).
    // #15 got a commit AFTER Josh's reply (must be held against Josh's message).
    at.received.set(at.drafts.d2.pr.head, betweenAt);
    d14.pr.createdAt = new Date(betweenAt).toISOString();
    at.received.set(d14.pr.head, betweenAt);
    at.received.set(d15.pr.head, afterMsgAt);

    const qText = "Hand over #11, #12, and #13?";
    const msgText = "yes, and #14 and #15 too";
    const conversation = [
      {
        josh: {
          messageId: "m0",
          timestamp: new Date(baseAt).toISOString(),
          text: "/director prs web-jam-tools",
        },
      },
      { shown: qText, sentAt: qAt, coordinator: true },
      { josh: { messageId: "m1", timestamp: new Date(msgAt).toISOString(), text: msgText } },
    ];
    const customOptions = {
      director: {
        ...at.director,
        readConversation: () => Promise.resolve(conversation),
      },
      handoverSource: at.handoverSource,
    };
    const ch = await directorCommand(
      ["challenge-draft-handover", at.runId],
      customOptions,
    ) as {
      digest: string;
      questions: Array<{ digest: string; timestamp: string; text: string }>;
    };
    const q = ch.questions.find((item) => item.text === qText)!;
    const res = await directorCommand(["attest-draft-handover", at.runId], {
      ...customOptions,
      assessmentInput: {
        digest: ch.digest,
        messageId: "m1",
        question: q.digest,
        fits: [11, 12, 13, 14, 15, 16],
        several: true,
      },
    }) as {
      handedOver: Array<{ number: number }>;
      held: Array<{ number?: number; reason: string }>;
    };
    assertEquals(res.handedOver.map((d) => d.number), [11, 13, 14]);
    assertEquals(res.held.map((h) => h.number), [12, 15, 16]);
    assertStringIncludes(res.held[0].reason, "after the question");
    assertStringIncludes(res.held[1].reason, "after Josh's message");
    assertStringIncludes(res.held[2].reason, "did not name it");

    const saved = (await at.record()).draftHandovers!;
    assertEquals(saved.find((h) => h.number === 11)?.question?.digest, q.digest);
    assertEquals(saved.find((h) => h.number === 13)?.question?.digest, q.digest);
    assertEquals(saved.find((h) => h.number === 14)?.question, undefined);
  });
});
