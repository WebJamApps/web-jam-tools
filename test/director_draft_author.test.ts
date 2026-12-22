import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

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
          output: [{ type: "input_text", text: "Draft PR opened: " + url + "\n" + message }],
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
    await Deno.writeTextFile(
      path,
      JSON.stringify({ ...started, payload: { type: "task_started", turn_id: "next" } }) + "\n",
      { append: true },
    );
    await held();
  }));
