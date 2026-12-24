import { assertEquals, assertRejects } from "@std/assert";
import { verifyAgyWorktree, verifyStoppedWorker } from "../src/director/dispatch.ts";
import { localIssueWorktreeSource } from "../src/director/issue_worktree.ts";
import { localPrWorktreeSource } from "../src/director/pr_worktree_progress.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import type { Assignment } from "../src/director/record.ts";
import { SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("a released native repair requires its original terminal turn and unchanged observed checkout", () =>
  withDirectorFixture(async (fx) => {
    const checkout = `${fx.root}/checkout`;
    await Deno.mkdir(checkout);
    const git = async (args: string[]) => {
      const result = await new Deno.Command("git", {
        args,
        cwd: checkout,
        stdout: "null",
        stderr: "null",
      }).output();
      assertEquals(result.success, true);
    };
    await git(["init"]);
    await git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    ]);
    const digest = await worktreeFingerprint(checkout), handoff = crypto.randomUUID();
    await fx.session(SESSION_B, {
      model: "gpt-6-luna",
      meta: {
        source: {
          subagent: { thread_spawn: { parent_thread_id: "parent", agent_path: "/root/fixture" } },
        },
      },
    });
    const events = [
      { type: "event_msg", payload: { type: "task_started", turn_id: "original" } },
      {
        type: "turn_context",
        payload: { model: "gpt-6-luna", effort: "xhigh", turn_id: "original" },
      },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "original" } },
    ];
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
      { append: true },
    );
    const original = await Deno.readTextFile(fx.sessionPath(SESSION_B));
    const assignment = {
      status: "released",
      skill: "fix-pr",
      worktree: checkout,
      worktreeDigest: digest,
      worktreeObservedTurn: `handoff:${handoff}`,
      worker: { tool: "codex", model: "gpt-6-luna", effort: "xhigh", sessionRef: SESSION_B },
      handoffs: [{
        id: handoff,
        outcome: {
          status: "dispatched",
          reportedModel: "gpt-6-luna",
          sessionRef: SESSION_B,
          turnStatus: "finished",
        },
      }],
    } as unknown as Assignment;
    const options = fx.options(SESSION_B, { readRoster: () => Promise.resolve(["GPT-6 Luna"]) });
    assertEquals(await verifyStoppedWorker(assignment, options, true), true);
    assertEquals(await verifyStoppedWorker(assignment, options), false);
    assertEquals(
      await verifyStoppedWorker(
        { ...assignment, worktreeObservedTurn: "handoff:other" },
        options,
        true,
      ),
      false,
    );
    assertEquals(
      await verifyStoppedWorker({ ...assignment, worktreeDigest: "a".repeat(64) }, options, true),
      false,
    );
    const wrongOutcome = structuredClone(assignment);
    wrongOutcome.handoffs[0].outcome!.sessionRef = "different-session";
    assertEquals(await verifyStoppedWorker(wrongOutcome, options, true), false);
    assertEquals(
      await verifyStoppedWorker(
        { ...assignment, worker: { ...assignment.worker, effort: "high" } },
        options,
        true,
      ),
      false,
    );
    assertEquals(
      await verifyStoppedWorker(
        { ...assignment, worker: { ...assignment.worker, model: "gpt-6.1-terra" } },
        options,
        true,
      ),
      false,
    );
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      original +
        JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "later" } }) +
        "\n",
    );
    assertEquals(await verifyStoppedWorker(assignment, options, true), false);
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      original + [
        { type: "event_msg", payload: { type: "task_started", turn_id: "later" } },
        { type: "event_msg", payload: { type: "task_complete", turn_id: "later" } },
      ].map((event) => JSON.stringify(event)).join("\n") + "\n",
    );
    assertEquals(await verifyStoppedWorker(assignment, options, true), false);
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      original.replace('"task_complete","turn_id":"original"', '"task_complete","turn_id":"other"'),
    );
    assertEquals(await verifyStoppedWorker(assignment, options, true), false);
    await Deno.writeTextFile(fx.sessionPath(SESSION_B), original + "{bad\n");
    assertEquals(await verifyStoppedWorker(assignment, options, true), false);
    await Deno.writeTextFile(fx.sessionPath(SESSION_B), original);
    await Deno.writeTextFile(`${checkout}/changed`, "changed");
    assertEquals(await verifyStoppedWorker(assignment, options, true), false);
  }));

Deno.test("stopped agy worker requires its saved finished turn, session record and process absence", () =>
  withDirectorFixture(async ({ root }) => {
    const bin = `${root}/bin`, model = "gemini-4-neon-high", session = "session";
    await Deno.mkdir(bin);
    await Deno.writeTextFile(`${bin}/pgrep`, "#!/bin/sh\nexit 1\n");
    await Deno.chmod(`${bin}/pgrep`, 0o700);
    const transcript = `${root}/transcript`, record = `${root}/record`;
    await Deno.writeTextFile(transcript, "fixture\n");
    await Deno.writeTextFile(
      record,
      JSON.stringify({
        conversationId: session,
        modelName: model,
        transcriptPath: transcript,
      }) + "\n",
    );
    const assignment = {
      status: "dispatched",
      worker: { tool: "agy", model, effort: "high", sessionRef: session },
      handoffs: [{ outcome: { turnStatus: "finished" } }],
    } as unknown as Assignment;
    const options = { env: (name: string) => name === "AGY_HOOK_RECORD_PATH" ? record : undefined };
    const oldPath = Deno.env.get("PATH");
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    try {
      assertEquals(await verifyStoppedWorker(assignment, options), true);
      assertEquals(
        await verifyStoppedWorker({ ...assignment, status: "intended" }, options),
        false,
      );
      assertEquals(
        await verifyStoppedWorker({
          ...assignment,
          handoffs: [{ ...assignment.handoffs[0], outcome: undefined }],
        }, options),
        false,
      );
      assertEquals(
        await verifyStoppedWorker({
          ...assignment,
          worker: { ...assignment.worker, sessionRef: "other" },
        }, options),
        false,
      );
      await Deno.writeTextFile(`${bin}/pgrep`, "#!/bin/sh\nexit 0\n");
      assertEquals(await verifyStoppedWorker(assignment, options), false);
      await Deno.writeTextFile(`${bin}/pgrep`, "#!/bin/sh\nexit 2\n");
      assertEquals(await verifyStoppedWorker(assignment, options), false);
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));

Deno.test("checkout readers verify branch, origin and commit through local Git", () =>
  withDirectorFixture(async ({ root }) => {
    const bin = `${root}/bin`, head = "a".repeat(40);
    await Deno.mkdir(bin);
    await Deno.writeTextFile(`${root}/branch`, "agy/7-task\n");
    await Deno.writeTextFile(`${root}/origin`, "https://github.com/owner/repo.git\n");
    await Deno.writeTextFile(`${root}/head`, `${head}\n`);
    const clone = `${root}/WebJamApps/repo`;
    await Deno.mkdir(clone, { recursive: true });
    const listing = `worktree ${root}\0HEAD ${head}\0branch refs/heads/agy/7-task\0\0`;
    await Deno.writeTextFile(`${root}/listing`, listing);
    await Deno.writeTextFile(
      `${bin}/git`,
      `#!/bin/sh
case "$1 $2" in
  'rev-parse --show-toplevel') printf '%s\\n' '${root}' ;;
  'rev-parse --verify') cat '${root}/head' ;;
  'branch --show-current') cat '${root}/branch' ;;
  'remote get-url') cat '${root}/origin' ;;
  'worktree list') cat '${root}/listing' ;;
  *) exit 1 ;;
esac
`,
    );
    await Deno.chmod(`${bin}/git`, 0o700);
    const oldPath = Deno.env.get("PATH");
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    try {
      assertEquals(await verifyAgyWorktree(root, "owner/repo", 7), true);
      assertEquals(await verifyAgyWorktree(root, "owner/repo", 8), false);
      assertEquals(await verifyAgyWorktree(root, "other/repo", 7), false);
      assertEquals(await localPrWorktreeSource().head(root), head);
      const checkout = localIssueWorktreeSource({
        env: (name) => name === "HOME" ? root : undefined,
      }, { fingerprint: () => Promise.resolve("b".repeat(64)) });
      const assignment = { repository: "WebJamApps/repo", number: 7 } as Assignment;
      await Deno.writeTextFile(`${root}/origin`, "https://github.com/WebJamApps/repo.git\n");
      assertEquals(await checkout.inspect(assignment), { path: root, digest: "b".repeat(64) });
      await Deno.writeTextFile(`${root}/listing`, listing + listing);
      await assertRejects(() => checkout.inspect(assignment), Error, "unique");
      await Deno.writeTextFile(`${root}/head`, "invalid\n");
      await assertRejects(() => localPrWorktreeSource().head(root), Error, "unreadable");
      assertEquals(await verifyAgyWorktree(`${root}/missing`, "owner/repo", 7), false);
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }, "/tmp/agy-worktrees"));
