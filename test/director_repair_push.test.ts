import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { runPush } from "../scripts/push.ts";
import type { DirectorPushDeps } from "../src/director/repair_execute.ts";
import type { RepairPushSnapshot } from "../src/director/repair_gate.ts";
import { runPaths } from "../src/director/store.ts";

const runId = "20261218T000000Z-12345678";
const local = "a".repeat(40), remote = "b".repeat(40), base = "c".repeat(40);
const snapshot: RepairPushSnapshot = {
  runId,
  coordinatorSession: "coord",
  coordinatorGeneration: 1,
  coordinatorSince: "2026-12-18T00:00:00Z",
  assignmentKey: "Owner/Repo#11",
  handoffId: "handoff",
  workerTool: "codex",
  workerSession: "worker",
  workerModel: "gpt-6.1-terra",
  workerAuthor: "Codex — GPT-6.1 Terra",
  repository: "Owner/Repo",
  pullRequest: 12,
  title: "Fix title",
  localBranch: "fix-pr/12",
  targetBranch: "feature",
  localCommit: local,
  remoteCommit: remote,
  baseCommit: base,
  historyRewritten: true,
  checkSummary: "deno task check: passed",
};

async function fixture(
  test: (args: string[], dir: string, deps: DirectorPushDeps, events: string[]) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "director-repair-push-" });
  try {
    const stateDir = join(root, "state"),
      dir = join(root, "worktree"),
      comment = join(root, "comment.txt");
    await Deno.mkdir(runPaths(runId, { stateDir }).dir, { recursive: true });
    await Deno.mkdir(dir);
    // The quoted review heading does not make this fix comment a review.
    await Deno.writeTextFile(
      comment,
      "- Fixed the repair.\n\n```\n## PR Review Summary\n```\n\n🤖 Fixed by Codex — GPT-6.1 Terra\n",
    );
    const args = [
      "--director-run",
      runId,
      "--assignment",
      "Owner/Repo#11",
      "--handoff",
      "handoff",
      "--target",
      "Owner/Repo#12",
      "--expected-local",
      local,
      "--expected-remote",
      remote,
      "--expected-base",
      base,
      "--checks-file",
      "checks.json",
      "--fix-comment",
      comment,
    ];
    const events: string[] = [];
    const deps: DirectorPushDeps = {
      store: { stateDir },
      snapshot: () => Promise.resolve({ ...snapshot }),
      humanRequest: () => {
        events.push("human");
        return Promise.resolve({
          sessionId: "coord",
          messageId: "human-1",
          timestamp: "2026-12-18T00:01:00Z",
        });
      },
      consume: () => {
        events.push("consume");
        return Promise.resolve();
      },
      isTerminal: () => true,
      confirm: () => {
        events.push("confirm");
        return true;
      },
      push: (gitArgs) => {
        events.push(JSON.stringify(gitArgs));
        return Promise.resolve(0);
      },
      post: () => {
        events.push("post");
        return Promise.resolve(0);
      },
    };
    await test(args, dir, deps, events);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("Director ordinary repair pushes without asking for force approval", () =>
  fixture(async (args, dir, deps, events) => {
    deps.snapshot = () => Promise.resolve({ ...snapshot, historyRewritten: false });
    assertEquals(await runPush(args, dir, { director: deps }), 0);
    assertEquals(events, [
      JSON.stringify(["push", "origin", `${local}:refs/heads/feature`]),
      "post",
    ]);
  }));

Deno.test("Director force push requires human request, TTY confirmation and a consumed one-use event", () =>
  fixture(async (args, dir, deps, events) => {
    assertEquals(await runPush([...args, "--force-with-lease"], dir, { director: deps }), 0);
    assertEquals(events, [
      "human",
      "confirm",
      "human",
      "consume",
      JSON.stringify([
        "push",
        "origin",
        `--force-with-lease=refs/heads/feature:${remote}`,
        `${local}:refs/heads/feature`,
      ]),
      "post",
    ]);
  }));

Deno.test("Director force push fails closed without direct human request or terminal approval", () =>
  fixture(async (args, dir, deps, events) => {
    deps.humanRequest = () => Promise.reject(new Error("missing human imperative"));
    assertEquals(await runPush([...args, "--force-with-lease"], dir, { director: deps }), 1);
    assertEquals(events, []);
    deps.humanRequest = () => {
      events.push("human");
      return Promise.resolve({
        sessionId: "coord",
        messageId: "m",
        timestamp: "2026-12-18T00:01:00Z",
      });
    };
    deps.isTerminal = () => false;
    assertEquals(await runPush([...args, "--force-with-lease"], dir, { director: deps }), 1);
    assertEquals(events, ["human"]);
  }));

Deno.test("Director repair refuses a changed snapshot or unsigned comment before pushing", () =>
  fixture(async (args, dir, deps, events) => {
    let reads = 0;
    deps.snapshot = () =>
      Promise.resolve({
        ...snapshot,
        historyRewritten: false,
        remoteCommit: ++reads === 1 ? remote : "d".repeat(40),
      });
    assertEquals(await runPush(args, dir, { director: deps }), 1);
    assertEquals(events, []);
    deps.snapshot = () => Promise.resolve({ ...snapshot, historyRewritten: false });
    await Deno.writeTextFile(args.at(-1)!, "Fixed without an author signature\n");
    assertEquals(await runPush(args, dir, { director: deps }), 1);
    assertEquals(events, []);
  }));

Deno.test("Director repair never posts after a failed push and reports a failed post separately", () =>
  fixture(async (args, dir, deps, events) => {
    deps.snapshot = () => Promise.resolve({ ...snapshot, historyRewritten: false });
    deps.push = () => {
      events.push("push");
      return Promise.resolve(1);
    };
    assertEquals(await runPush(args, dir, { director: deps }), 1);
    assertEquals(events, ["push"]);
    deps.push = () => {
      events.push("push");
      return Promise.resolve(0);
    };
    deps.post = () => {
      events.push("post");
      return Promise.reject(new Error("simulated failure"));
    };
    assertEquals(await runPush(args, dir, { director: deps }), 1);
    assertEquals(events, ["push", "push", "post"]);
  }));
