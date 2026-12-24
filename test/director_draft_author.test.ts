import { assertEquals, assertRejects } from "@std/assert";
import { publishedHere } from "../src/director/draft_publication.ts";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import {
  advanceRepairCheckout,
  claimPullRequestAction,
  finishVerifiedPrAssignment,
  recordOutcome,
  recordVerifiedPrWorktree,
  refreshPullRequestRun,
  reserveRepairCheckout,
  startRun,
} from "../src/director/run.ts";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

function codexOutput(...results: string[]) {
  return ["Script completed\nWall time 0.4 seconds\nOutput:\n", ...results].map((text) => ({
    type: "input_text",
    text,
  }));
}

Deno.test("standalone draft requires a published, stopped author and unchanged local and remote evidence", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const director = fx.options(SESSION_A), repository = "WebJamApps/web-jam-tools";
    const root = join(fx.env(SESSION_A).HOME, repository);
    const checkout = join(fx.root, "author");
    await Deno.mkdir(root, { recursive: true });
    async function git(...args: string[]) {
      const out = await new Deno.Command("git", {
        cwd: root,
        args: ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
        stdout: "piped",
        stderr: "piped",
      }).output();
      if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
      return new TextDecoder().decode(out.stdout).trim();
    }
    await git("init", "-b", "dev");
    const origin = "https://github.com/" + repository + ".git";
    await git("remote", "add", "origin", origin);
    // Keep the fixture's origin stable when the host rewrites GitHub HTTPS remotes.
    await git("config", `url.${origin}.insteadOf`, origin);
    await git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    const base = await git("rev-parse", "HEAD");
    const headBranch = "codex/standalone";
    await git("worktree", "add", "-b", headBranch, checkout);
    await git(
      "-C",
      checkout,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "draft",
    );
    const head = await git("-C", checkout, "rev-parse", "HEAD");
    const pr = {
      repository,
      number: 7,
      title: "Standalone",
      state: "open" as const,
      draft: true,
      owner: "author",
      headRepository: repository,
      headBranch,
      head,
      base,
      baseBranch: "dev",
    };
    const { runId } = await startRun({ kind: "prs", repository, goal: "PRs" }, director);
    let tip = base;
    const pulls = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(tip),
    };
    await refreshPullRequestRun(runId, pulls, director);
    const source = {
      read: () =>
        Promise.resolve({
          ref: { repo: repository, number: 7 },
          head,
          baseTip: tip,
          baseBranch: "dev",
          draft: pr,
          body: "Draft\n\n🤖 Work by Codex — GPT-6.2 Sol",
          commits: [head],
          comments: [],
        }),
      label: () => Promise.resolve("Sol"),
    };
    const options = { director, prAttributionSource: source };
    const args = [runId, repository, "7"];
    const { digest } = await directorCommand(["challenge-pr-authors", ...args], options) as {
      digest: string;
    };
    const contributors = [{ commit: head, source: "body", model: "Sol" }];
    const attest = () =>
      directorCommand(["attest-pr-authors", ...args], {
        ...options,
        assessmentInput: { digest, contributors },
      });
    const queue = githubQueueSource(
      runId,
      director,
      pulls,
      undefined,
      false,
      (_pr, _tip, _record, _home, _run, stopped) => {
        assertEquals(stopped, checkout);
        return Promise.resolve({ activeAuthor: false, repairInProgress: false });
      },
      undefined,
      undefined,
      undefined,
      undefined,
      source,
    );
    const inspect = () => queue.inspect(repository, 7);
    const held = async () =>
      assertEquals((await inspect()).obstacle, "Draft has no verified stopped author");
    await held();
    await attest();
    await held();
    const model = "gpt-6.2-sol";
    const path = await fx.session(SESSION_B, { model });
    const original = await Deno.readTextFile(path);
    const url = "https://github.com/" + repository + "/pull/7";
    const bin = join(fx.root, "bin");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/bash
case "$1 $2" in
  "pr create") echo ${url} ;;
  "pr edit") exit 0 ;;
  *) exit 9 ;;
esac
`,
      { mode: 0o700 },
    );
    await Deno.writeTextFile(
      join(bin, "git"),
      `#!/bin/bash
case "$1" in
  ls-remote) printf '%s\\t%s\\n' "$PUBLISHED_HEAD" "refs/heads/${headBranch}" ;;
  push) exit 42 ;;
  *) exec /usr/bin/git "$@" ;;
esac
`,
      { mode: 0o700 },
    );
    const publish = (published: string) =>
      new Deno.Command("bash", {
        args: [
          new URL("../scripts/create-draft-pr.sh", import.meta.url).pathname,
          "--director-handoff",
          "--summary",
          "- Allow a verified handoff of a Codex draft",
          "--test-plan",
          "Inspect the receipt in the worktree after publishing a draft.",
        ],
        cwd: checkout,
        clearEnv: true,
        env: {
          ...fx.env(SESSION_B),
          PATH: bin + ":" + Deno.env.get("PATH"),
          PUBLISHED_HEAD: published,
          DENO_DIR: join(fx.root, "deno"),
          GIT_CONFIG_NOSYSTEM: "1",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
    assertEquals((await publish(base)).success, false);
    const opened = await publish(head);
    assertEquals(opened.success, true, new TextDecoder().decode(opened.stderr));
    const release = new TextDecoder().decode(opened.stdout).split("\n").find((line) =>
      line.startsWith("Director handoff ")
    )!;
    assertEquals(release.startsWith(`Director handoff ${url} ${headBranch} ${head} `), true);
    assertEquals((await publish(head)).success, false);
    const receipt = join(
      await git("-C", checkout, "rev-parse", "--absolute-git-dir"),
      "director-draft-" + head,
    );
    assertEquals(await Deno.readTextFile(receipt), SESSION_B + "\n" + release + "\n");
    const turn_id = "turn-a";
    const started = { type: "event_msg", payload: { type: "task_started", turn_id } };
    const call = "scripts/create-draft-pr.sh --director-handoff";
    const write = async (message = release, call_id = "publish", input = call) => {
      const rows = [started, {
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          call_id: "publish",
          input,
        },
      }, {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id,
          output: codexOutput("Draft PR opened: " + url + "\n" + message),
        },
      }, {
        type: "event_msg",
        payload: { type: "task_complete", turn_id, last_agent_message: "Draft opened" },
      }];
      await Deno.writeTextFile(
        path,
        original + rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      );
    };
    await write(release, "publish", "echo " + release);
    await held();
    await write(release, "unrelated");
    await held();
    await write(release.replace(head, base));
    await held();
    await write();
    await Deno.chmod(receipt, 0o644);
    await held();
    await Deno.chmod(receipt, 0o600);
    assertEquals((await inspect()).activeAuthor, false);
    await git("remote", "set-url", "origin", "https://example.invalid/other.git");
    await held();
    await git("remote", "set-url", "origin", origin);
    const saved = await readRun(runId, director);
    if (!("record" in saved)) throw new Error("Run missing");
    assertEquals(saved.record.assignments, []);
    assertEquals(saved.record.reviewReceipts, undefined);
    tip = "a".repeat(40);
    await held();
    tip = base;
    pr.headRepository = "WebJamApps/foreign";
    assertEquals((await inspect()).obstacle, "Fork ownership or access is unverified");
    pr.headRepository = repository;
    const extra = join(checkout, "unpublished");
    await Deno.writeTextFile(extra, "local work");
    await held();
    await Deno.remove(extra);
    assertEquals((await inspect()).activeAuthor, false);
    const proof = (await inspect()).draftAuthor;
    if (!proof) throw new Error("Missing standalone author");
    const id = crypto.randomUUID(), worktree = "/tmp/fix-pr-7", worktreeDigest = "c".repeat(64);
    await reserveRepairCheckout(runId, {
      id,
      repository,
      number: 7,
      head,
      headBranch,
      baseBranch: "dev",
      baseTip: base,
      draft: true,
      draftAuthor: proof,
      path: worktree,
      status: "reserved",
    }, director);
    await advanceRepairCheckout(runId, id, "reserved", "created", worktreeDigest, director);
    const handoffId = crypto.randomUUID();
    const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
    const claim = await claimPullRequestAction(
      runId,
      {
        repository,
        number: 7,
        targetKind: "pr",
        pullRequest: { number: 7 },
        skill: "fix-pr",
        worker,
        prAction: {
          head,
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
    const active = await readRun(runId, director);
    if (!("record" in active)) throw new Error("Missing repair");
    const verified = await recordVerifiedPrWorktree(
      runId,
      active.record.assignments[0],
      "b".repeat(64),
      director,
    );
    pr.head = "e".repeat(40);
    const read: QueueRead = async (command, args, cwd) => {
      if (command === "git") {
        if (args[0] === "worktree") {
          return {
            code: 0,
            stdout:
              `worktree ${checkout}\0HEAD ${head}\0branch refs/heads/${headBranch}\0\0worktree ${worktree}\0HEAD ${pr.head}\0branch refs/heads/fix-pr/7\0\0`,
          };
        }
        if (args[0] === "remote") return { code: 0, stdout: origin };
        if (args[0] === "status" && (cwd === checkout || cwd === worktree)) {
          return { code: 0, stdout: cwd === checkout ? await git("-C", checkout, ...args) : "" };
        }
        throw new Error("Unexpected ownership call");
      }
      const value = args[0] === "pr"
        ? {
          number: 7,
          state: "OPEN",
          headRefOid: pr.head,
          headRefName: headBranch,
          baseRefName: "dev",
          baseRefOid: base,
          headRepository: { nameWithOwner: repository },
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
    const repaired = githubQueueSource(
      runId,
      director,
      pulls,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      (p, b, r, h, _run, stopped, claimed, repair) =>
        githubQueueFacts(p, b, r, h, read, stopped, claimed, repair),
      (path) => Promise.resolve(String(path)),
    );
    await finishVerifiedPrAssignment(
      runId,
      verified.assignments[0],
      handoffId,
      "completed",
      "Verified PR action result",
      director,
      undefined,
      pr.head,
    );
    const next = await repaired.inspect(repository, 7);
    assertEquals(next.draftAuthor, proof);
    assertEquals(reviewQueue([next]).items[0].action, "review");
    // An earlier checkout for another base at the same commit does not make the author ambiguous.
    const finished = await readRun(runId, director);
    if (!("record" in finished)) throw new Error("Missing finished repair");
    const [own] = finished.record.repairCheckouts!;
    finished.record.repairCheckouts!.unshift({
      ...own,
      id: crypto.randomUUID(),
      baseBranch: "release",
    });
    await saveRecord(finished.record, director);
    assertEquals((await repaired.inspect(repository, 7)).draftAuthor, proof);
    await Deno.writeTextFile(extra, "new local work");
    await assertRejects(() => repaired.inspect(repository, 7));
    await Deno.remove(extra);
    await Deno.writeTextFile(
      path,
      JSON.stringify({ ...started, payload: { type: "task_started", turn_id: "next" } }) + "\n",
      { append: true },
    );
    await assertRejects(() => repaired.inspect(repository, 7));
  }));

Deno.test("draft publication follows only the matching read-only Codex shell polls", () => {
  const marker = "Director handoff example", model = "gpt-6.2-sol";
  const call = (input: string, id: string) => ({
    type: "custom_tool_call",
    name: "exec",
    input,
    call_id: id,
  });
  const reply = (text: string, id: string, ...extra: string[]) => ({
    type: "custom_tool_call_output",
    call_id: id,
    output: codexOutput(text, ...extra),
  });
  const verify = (...events: unknown[]) =>
    publishedHere(
      [
        { type: "event_msg", payload: { type: "task_started", turn_id: "t" } },
        { type: "turn_context", payload: { model } },
        ...events.map((payload) => ({ type: "response_item", payload })),
        { type: "event_msg", payload: { type: "task_complete", turn_id: "t" } },
      ].map((r) => JSON.stringify(r)).join("\n"),
      marker,
      model,
    );
  const start = call(
    'text(await tools.exec_command({cmd:"scripts/create-draft-pr.sh --director-handoff"}))',
    "a",
  );
  const pending = reply(JSON.stringify({ session_id: 123, output: "starting" }), "a");
  const poll = call('text(await tools.write_stdin({session_id:123,chars:""}))', "b");
  const wrapped = JSON.stringify({ output: "opened\n" + marker + "\n", exit_code: 0 });
  const retry = [call(start.input, "retry"), reply(wrapped, "retry")];
  const failed = JSON.stringify({ output: "missing summary", exit_code: 1 });
  assertEquals(verify(start, reply(failed, "a")), false);
  assertEquals(verify(start, reply(failed, "a"), ...retry), true);
  assertEquals(verify(start, pending, poll, reply(failed, "b"), ...retry), true);
  assertEquals(verify(start, pending, ...retry), false);
  assertEquals(verify(start, reply(wrapped, "a"), ...retry), false);
  for (
    const ambiguous of [
      "{",
      { exit_code: 1 },
      { output: "error", exit_code: "1" },
      { output: "error", exit_code: 1, session_id: 0 },
      { output: "error", exit_code: 1, session_id: 123 },
      { output: marker, exit_code: 1 },
    ]
  ) {
    const text = typeof ambiguous === "string" ? ambiguous : JSON.stringify(ambiguous);
    assertEquals(verify(start, reply(text, "a"), ...retry), false);
  }
  const earlyMarker = reply(JSON.stringify({ session_id: 123, output: marker }), "a");
  assertEquals(verify(start, earlyMarker, poll, reply(failed, "b")), false);
  assertEquals(verify(start, earlyMarker, poll, reply(failed, "b"), ...retry), false);
  assertEquals(verify(start, reply(marker, "a"), reply(marker, "a")), false);
  assertEquals(verify(start, reply("unrelated", "a", marker)), false);
  assertEquals(verify(start, pending, poll, reply(marker, "b", "unrelated")), false);
  assertEquals(
    verify(call(start.input + "; tools.exec_command({})", "a"), reply(marker, "a")),
    false,
  );
  assertEquals(verify(start, { ...reply(marker, "a"), output: codexOutput() }), false);
  assertEquals(
    verify(start, { ...reply(marker, "a"), output: codexOutput(marker).slice(1) }),
    true,
  );
  for (const text of [marker, wrapped]) {
    assertEquals(verify(start, reply(text, "a")), true);
    assertEquals(verify(start, pending, poll, reply(text, "b")), true);
    assertEquals(
      verify(start, pending, call('tools.write_stdin({"session_id":456})', "b"), reply(text, "b")),
      false,
    );
    assertEquals(verify(start, pending, poll, reply(text, "other")), false);
    assertEquals(
      verify(
        start,
        pending,
        call('tools.write_stdin({session_id:123,chars:"data"})', "b"),
        reply(text, "b"),
      ),
      false,
    );
  }
  assertEquals(
    verify(
      start,
      pending,
      poll,
      reply(JSON.stringify({ session_id: 123, output: "" }), "b"),
      call('tools.write_stdin({"session_id":123})', "c"),
      reply(wrapped, "c"),
    ),
    true,
  );
  assertEquals(
    verify(start, pending, poll, reply(JSON.stringify({ output: marker, exit_code: 1 }), "b")),
    false,
  );
  assertEquals(verify(start, pending, call(poll.input + marker, "b"), reply(marker, "b")), false);
});
