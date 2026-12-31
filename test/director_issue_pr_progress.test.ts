import { worktreeFingerprint } from "../src/director/progress.ts";
import { checkoutIdle } from "../src/director/checkout_publication.ts";
import type { DraftSources } from "../src/director/issue_draft.ts";
import type { WorkInventory } from "../src/director/inventory_record.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { githubIssuePrSource } from "../src/director/issue_pr_progress.ts";
import type { Assignment } from "../src/director/record.ts";
import {
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { issuePublication } from "../src/director/draft_publication.ts";
import { readRun } from "../src/director/store.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

Deno.test("production PR inspection requires the linked signed PR and exact branch", async () => {
  const repo = EPIC_SCOPE.repository,
    head = "a".repeat(40),
    base = "b".repeat(40),
    digest = "c".repeat(64);
  const author = "Claude Code — Opus";
  const pr = {
    number: 7,
    state: "OPEN",
    isDraft: false,
    headRefName: "claude/2355-test",
    headRefOid: head,
    headRepository: { nameWithOwner: repo },
    baseRefName: "dev",
    baseRefOid: base,
    body: `Closes #2355\n\n🤖 Work by ${author}`,
  };
  let remoteHead = head;
  const command = (name: string, args: string[]) => {
    if (name === "gh") {
      if (args[0] === "pr") return Promise.resolve(JSON.stringify(pr));
      if (args[1]?.includes("/commits/")) return Promise.resolve(JSON.stringify({ sha: base }));
      return Promise.reject(new Error("unexpected gh command"));
    }
    if (args[0] === "remote") return Promise.resolve(`https://github.com/${repo}.git`);
    if (args[0] === "check-ref-format") return Promise.resolve("");
    if (args[0] === "symbolic-ref") return Promise.resolve(pr.headRefName);
    if (args[0] === "rev-parse") return Promise.resolve(head);
    if (args[0] === "ls-remote") {
      return Promise.resolve(`${remoteHead}\trefs/heads/${pr.headRefName}`);
    }
    return Promise.reject(new Error("unexpected command"));
  };
  const assignment = {
    repository: repo,
    number: 2355,
    worktree: "/tmp/fixture",
    worktreeDigest: digest,
  } as Assignment;
  const source = githubIssuePrSource({}, { command, fingerprint: () => Promise.resolve(digest) });
  assertEquals((await source.inspect(assignment, 7, author)).head, head);
  remoteHead = "d".repeat(40);
  await assertRejects(() => source.inspect(assignment, 7, author), Error, "remote");
  remoteHead = head;
  pr.body = `Part of #99\n\n🤖 Work by ${author}`;
  await assertRejects(() => source.inspect(assignment, 7, author), Error, "target or signature");
});

for (
  const { turn, draft } of [
    { turn: "finished", draft: true },
    { turn: "blocked", draft: true },
    { turn: "finished", draft: false },
    { turn: "blocked", draft: false },
  ] as const
) {
  Deno.test(`a verified ${turn} worker handles PR draft=${draft} without changing its flag`, () =>
    withDirectorFixture(async (fixture) => {
      await fixture.session(SESSION_A);
      const director = fixture.options(SESSION_A);
      const run = await startRun(EPIC_SCOPE, director);
      const claim = await claimAssignment(run.runId, {
        repository: EPIC_SCOPE.repository,
        number: 2355,
        skill: "work-issue",
        worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
      }, director);
      await recordOutcome(run.runId, claim.key, claim.handoffId, {
        reportedModel: "claude-opus-5-6",
        observedEffort: "high",
        observedUltracode: "unknown",
        sessionRef: "worker",
        turnStatus: turn,
      }, director);
      await assertRejects(
        () => directorCommand(["check-issue-draft", run.runId, claim.key], { director }),
        Error,
        "native issue assignment",
      );
      const digest = "c".repeat(64);
      await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
        worktree: "/tmp/fixture",
        worktreeDigest: digest,
      }, director);
      let stopped = false, head = "a".repeat(40);
      const source = {
        stopped: () => Promise.resolve(stopped),
        author: () => Promise.resolve("Claude Code — Opus"),
        inspect: () =>
          Promise.resolve({ head, base: "b".repeat(40), draft, worktreeDigest: digest }),
      };
      const args = ["observe-issue-pr", run.runId, claim.key, "7"];
      await assertRejects(
        () => directorCommand(args, { director, issuePrSource: source }),
        Error,
        "stopped",
      );
      stopped = true;
      const moving = {
        ...source,
        inspect: () => {
          head = head === "a".repeat(40) ? "d".repeat(40) : "a".repeat(40);
          return Promise.resolve({ head, base: "b".repeat(40), draft, worktreeDigest: digest });
        },
      };
      await assertRejects(
        () => directorCommand(args, { director, issuePrSource: moving }),
        Error,
        "changed",
      );
      const started = new Date().toISOString();
      await directorCommand(args, { director, issuePrSource: source });
      const saved = await readRun(run.runId, director);
      if (!("record" in saved)) throw new Error("missing run");
      assertEquals([
        saved.record.assignments[0].status,
        saved.record.assignments[0].pullRequest?.number,
      ], [turn === "finished" ? "completed" : "dispatched", 7]);
      const { verifiedHead, readAt, refreshedAt } = saved.record.assignments[0].pullRequest!;
      assertEquals(verifiedHead, head);
      assert(started <= readAt! && readAt! <= refreshedAt!, `${readAt} to ${refreshedAt}`);
    }));
}

const workerModel = "gpt-6.1-terra", workerAuthor = "Codex — GPT-6.1 Terra";
const branch = "agy/2355-check", repo = EPIC_SCOPE.repository;

function sessionHistory(operations: Array<{ command: string; output: string; exit?: number }>) {
  const events: unknown[] = [{
    type: "event_msg",
    payload: { type: "task_started", turn_id: "turn" },
  }, { type: "turn_context", payload: { model: workerModel, turn_id: "turn" } }];
  let index = 0;
  function operation(command: string, output: string, exit = 0) {
    events.push({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: SESSION_B,
        turn_id: "turn",
        started_at_ms: 1000 + index * 1000,
        completed_at_ms: 1500 + index * 1000,
        item: {
          type: "CommandExecution",
          id: String(index),
          command: ["bash", "-lc", command],
          cwd: "/tmp/fixture",
          status: exit === 0 ? "completed" : "failed",
          exit_code: exit,
          aggregated_output: output,
        },
      },
    });
    index++;
  }
  for (const item of operations) operation(item.command, item.output, item.exit);
  events.push({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn" } });
  return events.map((e) => JSON.stringify(e)).join("\n");
}

function history(ids: string[]) {
  const operations = [
    { command: "rg -n 'create-draft-pr.sh|git commit' skills", output: "search notes" },
    { command: "sed -n '/git commit/p' notes.md", output: "a note names create-draft-pr.sh" },
    {
      command: "printf '%s\\n' 'notes mention git commit and create-draft-pr.sh'",
      output: "notes mention git commit and create-draft-pr.sh",
    },
    ...ids.map((id) => ({
      command: "git add -A && git -C /tmp/fixture commit -m 'echo create-draft-pr.sh'",
      output: "[" + branch + " " + id.slice(0, 9) + "] change",
    })),
    {
      command: "scripts/create-draft-pr.sh --author ...",
      output: "Draft PR opened: https://github.com/" + repo + "/pull/7",
    },
  ];
  return sessionHistory(operations);
}

Deno.test("issue draft publication follows executed commits and later updates to one URL", () => {
  const url = "https://github.com/" + repo + "/pull/7";
  const first = "a".repeat(40), second = "b".repeat(40);
  const log = sessionHistory([
    {
      command: "rg -n 'git commit|create-draft-pr.sh' docs && sed -n '/git commit/p' notes.md",
      output: "notes mention both commands",
    },
    {
      command: "git add -A && git -C /tmp/fixture commit -m 'echo create-draft-pr.sh'",
      output: "[" + branch + " " + first.slice(0, 9) + "] first",
    },
    {
      command: "scripts/create-draft-pr.sh --author ...",
      output: "Draft PR opened: " + url,
    },
    {
      command: "git -C /tmp/fixture commit -m second",
      output: "[" + branch + " " + second.slice(0, 9) + "] second",
    },
    {
      command: "git push origin " + branch,
      output: "To https://github.com/" + repo + ".git\n" + first + ".." + second + " " +
        branch + " -> " + branch,
    },
    {
      command: "scripts/create-draft-pr.sh --update --author ...",
      output: "Draft PR updated: " + url,
    },
  ]);
  assertEquals(
    issuePublication(log, SESSION_B, workerModel, branch, url),
    [first.slice(0, 9), second.slice(0, 9)],
  );
});

Deno.test("issue publication skips only unambiguous commit previews and accepts --closes", () => {
  const url = "https://github.com/" + repo + "/pull/7";
  const commit = {
    command: "git commit -m '--dry-run'",
    output: `[${branch} ${"a".repeat(9)}] change`,
  };
  const publish = (args: string) => ({
    command: `scripts/create-draft-pr.sh ${args} --author worker`,
    output: `Draft PR opened: ${url}`,
  });
  for (
    const preview of [
      "git commit --dry-run",
      "git -C /tmp/fixture -c core.quotepath=false commit -m change --dry-run",
      "git --no-pager commit --short",
      "git commit --porcelain",
    ]
  ) {
    for (const closes of ["--closes", "--closes 2355"]) {
      const log = sessionHistory([
        { command: preview, output: "preview" },
        commit,
        publish(closes),
      ]);
      assertEquals(issuePublication(log, SESSION_B, workerModel, branch, url), ["a".repeat(9)]);
    }
  }
  for (
    const command of [
      "git commit -m '--dry-run'",
      "git commit --message=--dry-run",
      "git commit -- --dry-run",
      "git commit --dry-run --no-dry-run",
      "git commit --porcelain=v1",
      "git commit --unknown value --dry-run",
    ]
  ) {
    assertThrows(
      () =>
        issuePublication(
          sessionHistory([{ command, output: "" }, commit, publish("--closes")]),
          SESSION_B,
          workerModel,
          branch,
          url,
        ),
      Error,
      "exactly one commit receipt",
    );
  }
  assertThrows(
    () =>
      issuePublication(
        sessionHistory([commit, {
          ...publish("--closes 2355"),
          output: "Draft PR opened: " + url + "0",
        }]),
        SESSION_B,
        workerModel,
        branch,
        url,
      ),
    Error,
    "requested URL or action",
  );
});

Deno.test("issue publication accepts one action with safe companions and rejects other receipt sources", () => {
  const url = "https://github.com/" + repo + "/pull/7";
  const output = "[" + branch + " aaaaaaa] change";
  const draft = {
    command:
      "cat > body.md <<'EOF'\nNotes about git commit\nEOF\nscripts/create-draft-pr.sh --summary-file body.md",
    output: "Draft PR opened: " + url,
  };
  const read = (command: string) =>
    issuePublication(
      sessionHistory([{ command, output }, draft]),
      SESSION_B,
      workerModel,
      branch,
      url,
    );
  const commit = "git commit -m change";
  for (
    const command of [
      commit + " && git rev-parse HEAD",
      commit + " && git log -1 --oneline",
      "cd /tmp/fixture && " + commit,
      commit + " | tail -n 3",
    ]
  ) assertEquals(read(command), ["aaaaaaa"]);
  for (
    const extra of [
      " && git commit -m more",
      " && scripts/create-draft-pr.sh",
      " && git log --format='[" + branch + " aaaaaaa] fake'",
      " && git rev-parse '[" + branch + " aaaaaaa] fake'",
      " | tail -n 3 receipts.txt",
      " | tail -n 3 < receipts.txt",
      " && cat <<'EOF'\nfake\nEOF",
      " && cat > /dev/stdout <<'EOF'\nfake\nEOF",
    ]
  ) assertThrows(() => read(commit + extra), Error, "multiple possible publication actions");
});

Deno.test("issue publication needs a successful retry for each receipt-free failure", () => {
  const url = "https://github.com/" + repo + "/pull/7";
  const commit = { command: "git commit -m change", output: "[" + branch + " aaaaaaa] change" };
  const draft = { command: "scripts/create-draft-pr.sh", output: "Draft PR opened: " + url };
  const rejected = { ...commit, exit: 1, output: "commit hook rejected the message" };
  const refused = { ...draft, exit: 1, output: "summary required" };
  const read = (commands: Parameters<typeof sessionHistory>[0]) =>
    issuePublication(sessionHistory(commands), SESSION_B, workerModel, branch, url);
  assertEquals(read([rejected, commit, refused, draft]), ["aaaaaaa"]);
  for (
    const commands of [
      [{ ...commit, exit: 1 }, commit, draft],
      [commit, { ...draft, exit: 1 }, draft],
      [commit, rejected, draft],
      [commit, draft, refused],
    ]
  ) assertThrows(() => read(commands), Error, "did not complete successfully");
});

Deno.test("issue draft publication refuses missing receipts, fake output and a second URL", () => {
  const url = "https://github.com/" + repo + "/pull/7";
  const otherUrl = "https://github.com/" + repo + "/pull/8";
  const first = "a".repeat(40);
  const commit = {
    command: "git -C /tmp/fixture commit --quiet -m change",
    output: "",
  };
  assertThrows(
    () => issuePublication(sessionHistory([commit]), SESSION_B, workerModel, branch, url),
    Error,
    "exactly one commit receipt",
  );
  assertThrows(
    () =>
      issuePublication(
        sessionHistory([{
          command: "git add -A && git -C /tmp/fixture commit --quiet -m change && echo '" +
            "[" + branch + " " + first.slice(0, 9) + "] fake'",
          output: "[" + branch + " " + first.slice(0, 9) + "] fake",
        }, {
          command: "scripts/create-draft-pr.sh --author ...",
          output: "Draft PR opened: " + url,
        }]),
        SESSION_B,
        workerModel,
        branch,
        url,
      ),
    Error,
    "multiple possible publication actions",
  );
  assertThrows(
    () =>
      issuePublication(
        sessionHistory([
          {
            command: "git -C /tmp/fixture commit -m first",
            output: "[" + branch + " " + first.slice(0, 9) + "] first",
          },
          { command: "scripts/create-draft-pr.sh --author ...", output: "Draft PR opened: " + url },
          {
            command: "scripts/create-draft-pr.sh --update --author ...",
            output: "Draft PR updated: " + otherUrl,
          },
        ]),
        SESSION_B,
        workerModel,
        branch,
        url,
      ),
    Error,
    "requested URL or action",
  );
  assertThrows(
    () =>
      issuePublication(
        sessionHistory([
          {
            command: "git -C /tmp/fixture commit -m first",
            output: "[" + branch + " " + first.slice(0, 9) + "] first",
          },
          { command: "scripts/create-draft-pr.sh --author ...", output: "Draft PR opened: " + url },
          {
            command: "scripts/create-draft-pr.sh --author ...",
            output: "Draft PR opened: " + url,
          },
        ]),
        SESSION_B,
        workerModel,
        branch,
        url,
      ),
    Error,
    "opened more than once",
  );
  assertThrows(
    () =>
      issuePublication(
        sessionHistory([
          {
            command: "git -C /tmp/fixture commit -m first",
            output: "[" + branch + " " + first.slice(0, 9) + "] first",
          },
          { command: "scripts/create-draft-pr.sh --author ...", output: "Draft PR opened: " + url },
          {
            command: "git -C /tmp/fixture commit -m second",
            output: "[" + branch + " " + "b".repeat(9) + "] second",
          },
        ]),
        SESSION_B,
        workerModel,
        branch,
        url,
      ),
    Error,
    "predates one or more worker commits",
  );
});

Deno.test("check-issue-draft matches two worker commits without touching the checkout, refs or run", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, director);
    const { key, handoffId } = await claimAssignment(runId, {
      repository: repo,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "codex", model: workerModel, effort: "high" },
    }, director);
    await recordOutcome(runId, key, handoffId, {
      reportedModel: workerModel,
      observedEffort: "high",
      sessionRef: SESSION_B,
      turnStatus: "blocked",
    }, director);
    let path = fixture.root + "/repo";
    await Deno.mkdir(path);
    const git = async (...args: string[]) => {
      const out = await new Deno.Command("git", {
        args,
        cwd: path,
        env: { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_GLOBAL: "/dev/null" },
        stdout: "piped",
        stderr: "piped",
      }).output();
      if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
      return new TextDecoder().decode(out.stdout).trim();
    };
    await git("init", "-b", "dev");
    let file = path + "/file";
    async function commit(name: string) {
      await Deno.writeTextFile(file, name);
      await git("add", "file");
      await git(
        "-c",
        "user.email=test@example.org",
        "-c",
        "user.name=Worker",
        "commit",
        "-m",
        name,
      );
      return await git("rev-parse", "HEAD");
    }
    const base = await commit("base");
    await git("switch", "-c", branch);
    const first = await commit("one"), head = await commit("two");
    await git("switch", "dev");
    const linkedPath = fixture.root + "/linked";
    await git("worktree", "add", linkedPath, branch);
    path = linkedPath;
    file = path + "/file";
    const gitDir = await git("rev-parse", "--absolute-git-dir");
    const origin = "https://github.com/" + repo + ".git";
    await git("remote", "add", "origin", origin);
    await git("config", `url.${origin}.insteadOf`, origin);
    const remotePath = fixture.root + "/bare";
    await git("clone", "--bare", path, remotePath);
    const digest = await worktreeFingerprint(path);
    await recordAssignmentProgress(runId, key, handoffId, {
      worktree: path,
      worktreeDigest: digest,
    }, director);
    const candidate = {
      repository: repo,
      number: 7,
      state: "open" as const,
      headRepository: repo,
      headBranch: branch,
      head,
      baseBranch: "dev",
      base,
      draft: true,
      owner: "example",
      title: "Issue",
    };
    const pr = {
      number: 7,
      state: "OPEN",
      isDraft: true,
      headRefName: branch,
      headRefOid: head,
      headRepository: { nameWithOwner: repo },
      baseRefName: "dev",
      baseRefOid: base,
      body: "Closes #2355\n\n🤖 Work by " + workerAuthor,
      mergeable: "MERGEABLE",
      statusCheckRollup: [{
        __typename: "StatusContext",
        context: "ci",
        state: "SUCCESS",
      }] as unknown[],
    };
    let tip = base, extra = false, stopped = true, recorded = digest;
    let commits = [first, head], text = history(commits);
    const live = githubIssuePrSource({}, {
      includeChecks: true,
      command: (name, args) => {
        if (name === "gh") {
          return Promise.resolve(JSON.stringify(args[0] === "pr" ? pr : { sha: tip }));
        }
        if (args[0] === "remote") return Promise.resolve("https://github.com/" + repo + ".git");
        if (args[0] === "ls-remote") {
          return git("ls-remote", "--heads", remotePath, ...args.slice(3));
        }
        return git(...args);
      },
    });
    const sources: DraftSources = {
      checkoutIdle: () => Promise.resolve(true),
      checkout: {
        stopped: () => Promise.resolve(stopped),
        inspect: () => Promise.resolve({ path, digest: recorded }),
      },
      pr: {
        ...live,
        author: () => Promise.resolve(workerAuthor),
        stopped: () => Promise.resolve(stopped),
      },
      open: () => Promise.resolve(extra ? [candidate, { ...candidate, number: 8 }] : [candidate]),
      attribution: {
        read: (ref) =>
          Promise.resolve({
            ref,
            head,
            baseBranch: "dev",
            baseTip: tip,
            body: pr.body,
            comments: [],
            commits,
          }),
        label: () => Promise.resolve("Terra"),
      },
      session: () => Promise.resolve(text),
    };
    const snapshot = async () => [
      await git("show-ref", "--head"),
      await git("ls-remote", remotePath),
      await Deno.readFile(gitDir + "/index"),
      await worktreeFingerprint(path),
      await readRun(runId, director),
    ];
    async function inspect() {
      const before = await snapshot();
      try {
        const result = await directorCommand(["check-issue-draft", runId, key], {
          director,
          draftSources: sources,
        }) as { status: string };
        return result.status;
      } finally {
        assertEquals(await snapshot(), before);
      }
    }
    assertEquals(await inspect(), "verified");
    sources.checkoutIdle = () => Promise.resolve(false);
    await assertRejects(inspect, Error, "active writer or is unreadable");
    sources.checkoutIdle = () => Promise.reject(new Error("probe unreadable"));
    await assertRejects(inspect, Error, "probe unreadable");
    // Exercise the real probe on the linked checkout's separate Git directory,
    // both during inspection and at the final recheck, then retry after close.
    const probeAvailable = await checkoutIdle(path) && await checkoutIdle(gitDir);
    for (const openAt of [2, 8]) {
      let probeCount = 0;
      let writer: Deno.FsFile | undefined;
      sources.checkoutIdle = async (checkout) => {
        if (++probeCount !== openAt) return true;
        assertEquals(checkout, gitDir);
        writer = await Deno.open(gitDir + "/index", { write: true });
        if (probeAvailable) {
          assertEquals(await checkoutIdle(path), true);
          assertEquals(await checkoutIdle(gitDir), false);
        }
        return await checkoutIdle(checkout);
      };
      try {
        await assertRejects(inspect, Error, "active writer or is unreadable");
      } finally {
        writer?.close();
      }
      assertEquals(probeCount, openAt);
      sources.checkoutIdle = async (checkout) =>
        checkout === gitDir ? await checkoutIdle(checkout) : true;
      if (probeAvailable) assertEquals(await inspect(), "verified");
      else await assertRejects(inspect, Error, "active writer or is unreadable");
    }
    sources.checkoutIdle = () => Promise.resolve(true);
    tip = pr.baseRefOid = candidate.base = "c".repeat(40);
    assertEquals(await inspect(), "target-changed");
    pr.mergeable = "CONFLICTING";
    assertEquals(await inspect(), "conflict");
    tip = pr.baseRefOid = candidate.base = base;
    pr.mergeable = "UNKNOWN";
    assertEquals(await inspect(), "mergeability-unknown");
    pr.mergeable = "MERGEABLE";
    pr.statusCheckRollup = [{ __typename: "StatusContext", context: "ci", state: "FAILURE" }];
    assertEquals(await inspect(), "checks-pending-or-failed");
    for (
      const [conclusion, expected] of [[["SUCCESS"], "unknown"], [
        "STARTUP_FAILURE",
        "failed",
      ]] as const
    ) {
      pr.statusCheckRollup = [{
        __typename: "CheckRun",
        name: "ci",
        status: "COMPLETED",
        conclusion,
      }];
      assertEquals(await inspect(), "checks-pending-or-failed");
      const saved = await readRun(runId, director);
      if (!("record" in saved)) throw new Error("missing run");
      const assignment = saved.record.assignments.find((a) => a.key === key);
      if (!assignment) throw new Error("missing assignment");
      assertEquals((await live.inspect(assignment, 7, workerAuthor)).checks, expected);
    }
    pr.statusCheckRollup = [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }];
    for (
      const change of [
        { isDraft: false },
        { headRefName: "other" },
        { headRefOid: first },
        { baseRefName: "main" },
        { body: pr.body.replace("2355", "2356") },
        { body: pr.body.replace("Terra", "Sol") },
        { body: "🤖 Work by Other\n" + pr.body },
      ]
    ) {
      const original = { ...pr };
      Object.assign(pr, change);
      await assertRejects(inspect, Error);
      Object.assign(pr, original);
    }
    await git("--git-dir=" + remotePath, "update-ref", "refs/heads/" + branch, first);
    await assertRejects(inspect, Error, "remote");
    await git("--git-dir=" + remotePath, "update-ref", "refs/heads/" + branch, head);
    stopped = false;
    await assertRejects(inspect, Error, "stopped");
    stopped = true;
    extra = true;
    await assertRejects(inspect, Error, "ambiguous");
    extra = false;
    commits = [head];
    await assertRejects(inspect, Error, "Incomplete");
    commits = [first, head];
    for (
      const fake of [
        history([base, head]),
        history(commits).replace(workerModel, "other"),
        history(commits).replace("git -C /tmp/fixture commit", "git -C /tmp/fixture log"),
        history(commits).replace("pull/7", "pull/8"),
        history(commits).replace("task_complete", "turn_aborted"),
        history(commits).replace(
          "git -C /tmp/fixture commit",
          "echo git -C /tmp/fixture commit",
        ),
        history(commits).replaceAll('"type":"CommandExecution"', '"type":"Other"'),
      ]
    ) {
      text = fake;
      await assertRejects(inspect, Error);
    }
    text = history(commits);
    recorded = "e".repeat(64);
    await assertRejects(inspect, Error, "saved");
    recorded = digest;
    const session = sources.session;
    let reads = 0;
    // A change on the second inspection must not be accepted as a stable result.
    sources.session = (id) => {
      if (++reads === 1) pr.mergeable = "CONFLICTING";
      return session(id);
    };
    await assertRejects(inspect, Error, "changed during inspection");
    pr.mergeable = "MERGEABLE";
    await Deno.mkdir(path + ".patches");
    reads = 0;
    sources.session = async (id) => {
      if (++reads === 2) await Deno.writeTextFile(path + ".patches/late.patch", "late");
      return session(id);
    };
    await assertRejects(inspect, Error, "patches");
    sources.session = session;
    await Deno.remove(path + ".patches/late.patch");
    await Deno.writeTextFile(path + ".patches/extra.patch", "pending");
    await assertRejects(inspect, Error, "patches");
    assertEquals(await Deno.readTextFile(path + ".patches/extra.patch"), "pending");
    await Deno.remove(path + ".patches/extra.patch");

    const inventoryArgs = [runId, key, handoffId];
    const inventorySource = {
      stopped: () => Promise.resolve(true),
      destination: () =>
        Promise.resolve({
          repository: repo,
          branch,
          target: "dev",
          targetTip: base,
          remote: head,
        }),
    };
    const capture = (patches: string[]) =>
      directorCommand(["inventory-work", ...inventoryArgs], {
        director,
        inventorySource,
        assessmentInput: { files: [], patches },
      }) as Promise<WorkInventory>;
    const missing = await capture(["review.patch"]);
    assertEquals(missing.incomplete, true);
    assertEquals(missing.omitted, [{
      layer: "patch",
      path: "review.patch",
      reason: "missing-patch",
    }]);
    await assertRejects(inspect, Error, "inventory needs reconciliation");
    await directorCommand(["register-patch", ...inventoryArgs, "review.patch"], { director });
    await directorCommand(["retire-patch", ...inventoryArgs, "review.patch", "discarded"], {
      director,
    });
    const retired = await capture([]);
    assertEquals(retired.incomplete, false);
    assertEquals(retired.omitted, []);
    assertEquals(await inspect(), "verified");
    await directorCommand(["register-patch", ...inventoryArgs, "review.patch"], { director });
    await assertRejects(inspect, Error, "Registered patches remain");
    await directorCommand(["retire-patch", ...inventoryArgs, "review.patch", "discarded"], {
      director,
    });
    await capture([]);

    for (const args of [["--detach", head], ["--detach", base], ["-c", "temp/2355", first]]) {
      await git("switch", ...args);
      await Deno.writeTextFile(file, "unpublished worker edit");
      await git("-c", "user.email=test@example.org", "-c", "user.name=Worker", "stash", "push");
      await git("switch", branch);
      await assertRejects(inspect, Error, "stash based on the issue work");
      await git("stash", "drop", "stash@{0}");
    }
    await git("switch", "-c", "other/2355-check", base);
    await Deno.writeTextFile(file, "other branch stash");
    await git(
      "-c",
      "user.email=test@example.org",
      "-c",
      "user.name=Worker",
      "stash",
      "push",
      "-m",
      "other branch work",
    );
    await Deno.writeTextFile(file, "second other branch stash");
    await git(
      "-c",
      "user.email=test@example.org",
      "-c",
      "user.name=Worker",
      "stash",
      "push",
      "-m",
      "other branch work two",
    );
    await git("switch", branch);
    assertEquals(await inspect(), "verified");
    await git("stash", "drop", "stash@{0}");
    await git("stash", "drop", "stash@{0}");

    await Deno.writeTextFile(file, "issue branch stash");
    await git(
      "-c",
      "user.email=test@example.org",
      "-c",
      "user.name=Worker",
      "stash",
      "push",
      "-m",
      "issue branch work",
    );
    await assertRejects(inspect, Error, "stash on the issue branch");
    await git("stash", "drop", "stash@{0}");

    const exclude = await git("rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
    await Deno.writeTextFile(exclude, "*.patch\n*.diff\n");
    for (const extension of ["patch", "diff"]) {
      const ignoredPatch = path + "/hidden." + extension;
      await Deno.writeTextFile(ignoredPatch, "pending");
      assertEquals(await git("status", "--porcelain=v1", "--untracked-files=all"), "");
      await assertRejects(inspect, Error, "Ignored patch files");
      await Deno.remove(ignoredPatch);
    }

    await git("update-index", "--assume-unchanged", "file");
    await Deno.writeTextFile(file, "assume-unchanged work");
    await assertRejects(inspect, Error, "Assume-unchanged");
    await Deno.writeTextFile(file, "two");
    await git("update-index", "--no-assume-unchanged", "file");
    await git("update-index", "--skip-worktree", "file");
    await Deno.writeTextFile(file, "skip-worktree work");
    await assertRejects(inspect, Error, "Assume-unchanged");
    await Deno.writeTextFile(file, "two");
    await git("update-index", "--no-skip-worktree", "file");

    await Deno.writeTextFile(path + "/new", "pending");
    await assertRejects(inspect, Error, "Unpublished");
    await Deno.remove(path + "/new");
    await Deno.writeTextFile(file, "pending");
    await assertRejects(inspect, Error, "Unpublished");
    await git("add", "file");
    await assertRejects(inspect, Error, "Unpublished");
  }));
