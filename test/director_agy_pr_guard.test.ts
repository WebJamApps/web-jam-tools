import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";
import {
  recordAgyPrRefusal,
  verifiedPrCheckout,
  verifyAndConsumeAgyPr,
} from "../src/director/agy_pr_guard.ts";
import { startRun } from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("Antigravity PR launch binds the exact handoff, target, prompt and refs once", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const pr = {
      repository: repo,
      number: 7,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const model = "gemini-4-hydrogen-high", digest = "c".repeat(64);
    const pullRequests = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(base),
    };
    const source = {
      pullRequests,
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            reviewedHead: head,
            baseTip: base,
            reviewedBaseTip: base,
            reviewer: "agy — Gemini 4 Hydrogen",
            independent: true,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
      select: () =>
        Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model,
          skill: "pr-review" as const,
          action: "review" as const,
          reviewer: "Hydrogen",
          reason: "Independent reviewer",
        }),
      checkout: () => Promise.resolve(digest),
      stopped: () => Promise.resolve(true),
    };
    const target = {
      repository: repo,
      number: 7,
      skill: "pr-review" as const,
      worker: { tool: "agy" as const, model, effort: "high" },
      worktree: "/tmp/fixture",
      instructions: "Review independently.",
    };
    const handoff = await preparePrHandoff(run.runId, target, source, options);
    const guard = {
      ...options,
      source: pullRequests,
      realPath: (path: string) => Promise.resolve(path),
      fingerprint: () => Promise.resolve(digest),
      isolated: () => Promise.resolve(true),
      head: () => Promise.resolve(head),
      clean: () => Promise.resolve(true),
      origin: () => Promise.resolve("https://github.com/WebJamApps/web-jam-tools.git"),
      readAgyProcesses: () =>
        Promise.resolve([{ pid: 91, cwd: "/tmp/unrelated", conversationId: "other-neon" }]),
    };
    assertEquals(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        `${handoff.prompt} changed`,
        target.worktree,
        guard,
      ),
      false,
    );
    assertEquals(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        handoff.prompt,
        target.worktree,
        { ...guard, source: { ...pullRequests, baseTip: () => Promise.resolve("d".repeat(40)) } },
      ),
      false,
    );
    assertEquals(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        handoff.prompt,
        target.worktree,
        { ...guard, isolated: () => Promise.resolve(false) },
      ),
      false,
    );
    for (const headBranch of ["renamed", "feature..bad", undefined]) {
      const read = () => Promise.resolve({ ...pr, headBranch });
      assertEquals(
        await verifyAndConsumeAgyPr(
          run.runId,
          handoff.key,
          handoff.handoffId,
          model,
          handoff.prompt,
          target.worktree,
          { ...guard, source: { ...pullRequests, read } },
        ),
        false,
      );
    }
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    for (
      const [readTerminalOrigin, reason] of [
        [
          () => Promise.resolve({ kind: "session" as const, id: "session:elsewhere" }),
          "The reserved terminal changed",
        ],
        [
          () => Promise.reject(new Error("private failure")),
          "Terminal origin could not be verified: supplied terminal origin could not be read",
        ],
      ] as const
    ) {
      const reports: string[] = [];
      assertEquals(
        await verifyAndConsumeAgyPr(
          run.runId,
          handoff.key,
          handoff.handoffId,
          model,
          handoff.prompt,
          target.worktree,
          {
            ...guard,
            readTerminalOrigin,
            recordRefusal: true,
            reportTerminalFailure: (message) => reports.push(message),
          },
        ),
        false,
      );
      assertEquals(reports, [reason]);
      assertEquals(await readRun(run.runId, options), saved);
    }
    const legacy = structuredClone(saved.record);
    delete legacy.assignments[0].handoffs[0].terminalOrigin;
    await saveRecord(legacy, options);
    assertEquals(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        handoff.prompt,
        target.worktree,
        guard,
      ),
      false,
    );
    const held = await readRun(run.runId, options);
    assert("record" in held);
    assertEquals(held.record, legacy);
    await saveRecord(saved.record, options);
    assert(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        handoff.prompt,
        target.worktree,
        guard,
      ),
    );
    assertEquals(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        handoff.prompt,
        target.worktree,
        guard,
      ),
      false,
    );
  }));

for (const refusal of ["busy", "capacity"] as const) {
  Deno.test(`Antigravity PR guard records a durable ${refusal} refusal and blocks later consumption`, () =>
    withDirectorFixture(async (fixture) => {
      await fixture.session(SESSION_A);
      await fixture.invocation(SESSION_A, "prs web-jam-tools");
      const options = fixture.options(SESSION_A);
      const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
      const pr = {
        repository: repo,
        number: 9,
        title: "PR",
        state: "open" as const,
        draft: false,
        owner: "author",
        headRepository: repo,
        headBranch: "feature",
        head,
        base,
        baseBranch: "dev",
      };
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
      const model = "gemini-4-neon-high", digest = "c".repeat(64);
      const pullRequests = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      };
      const source = {
        pullRequests,
        inspect: () =>
          Promise.resolve({
            pullRequest: pr,
            currentBaseTip: base,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: { head, baseTip: base, state: "current" as const },
            version: { head, baseTip: base, state: "not-applicable" as const },
            review: {
              findings: { reviews: [], comments: [] },
              head,
              reviewedHead: "",
              baseTip: base,
              reviewedBaseTip: "",
              reviewer: "",
              independent: null,
              checks: "passed" as const,
              mergeable: "clean" as const,
            },
          }),
        select: () =>
          Promise.resolve({
            eligible: true,
            workerSettingsVerified: true,
            contributors: ["Terra"],
            model,
            skill: "pr-review" as const,
            action: "review" as const,
            reviewer: "Neon",
            reason: "Independent reviewer",
          }),
        checkout: () => Promise.resolve(digest),
        stopped: () => Promise.resolve(true),
      };
      const target = {
        repository: repo,
        number: 9,
        skill: "pr-review" as const,
        worker: { tool: "agy" as const, model, effort: "high" },
        worktree: "/tmp/fixture-9",
        instructions: "Review independently.",
      };
      const handoff = await preparePrHandoff(run.runId, target, source, options);
      const guard = {
        ...options,
        source: pullRequests,
        realPath: (path: string) => Promise.resolve(path),
        fingerprint: () => Promise.resolve(digest),
        isolated: () => Promise.resolve(true),
        head: () => Promise.resolve(head),
        clean: () => Promise.resolve(true),
        origin: () => Promise.resolve("https://github.com/WebJamApps/web-jam-tools.git"),
        readAgyProcesses: () => Promise.resolve([]),
      };
      // A verified pre-start refusal must preserve the hold without consuming the launch.
      assertEquals(
        await verifyAndConsumeAgyPr(
          run.runId,
          handoff.key,
          handoff.handoffId,
          model,
          handoff.prompt,
          target.worktree,
          {
            ...guard,
            busy: () => Promise.resolve(refusal === "busy"),
            readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0] }),
            recordRefusal: true,
          },
        ),
        false,
      );
      const afterRefusal = await readRun(run.runId, options);
      assert("record" in afterRefusal);
      const assignment = afterRefusal.record.assignments[0];
      assertEquals(assignment.status, "intended");
      assertEquals(assignment.prAction?.launchConsumed, undefined);
      assertEquals(assignment.handoffs[0].launchRefusal?.tool, "agy");
      assert((assignment.handoffs[0].launchRefusal?.reason ?? "").includes(
        refusal === "busy" ? "already running" : "reservation could not be verified",
      ));
      assertEquals(afterRefusal.record.recoveryHolds, [handoff.key.toLowerCase()]);
      // Once refused, the same handoff cannot be consumed even if agy becomes idle.
      assertEquals(
        await verifyAndConsumeAgyPr(
          run.runId,
          handoff.key,
          handoff.handoffId,
          model,
          handoff.prompt,
          target.worktree,
          { ...guard, busy: () => Promise.resolve(false) },
        ),
        false,
      );
      // Duplicate refusal is also rejected.
      assertEquals(
        await recordAgyPrRefusal(
          run.runId,
          handoff.key,
          handoff.handoffId,
          model,
          handoff.prompt,
          target.worktree,
          "another reason",
          guard,
        ),
        false,
      );
    }));
}

Deno.test("an unreserved wrapper caller cannot record its own launch refusal", () =>
  withDirectorFixture(async (fixture) => {
    const home = join(fixture.root, "home");
    const stateDir = join(home, ".local", "state", "web-jam-tools", "director");
    const repoDir = join(fixture.root, "origin-repo");
    const worktreeDir = join(fixture.root, "pr-worktree");
    const binDir = join(fixture.root, "bin");
    const agyStartsFile = join(fixture.root, "agy-starts.log");
    await Deno.mkdir(home, { recursive: true });
    await Deno.mkdir(repoDir, { recursive: true });
    await Deno.mkdir(binDir, { recursive: true });
    const git = (args: string[], cwd: string) =>
      new Deno.Command("git", {
        args,
        cwd,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: "/dev/null",
        },
      }).output();
    assert((await git(["init", "-b", "dev"], repoDir)).success);
    assert((await git(["config", "user.name", "Fixture"], repoDir)).success);
    assert((await git(["config", "user.email", "fixture@example.com"], repoDir)).success);
    await Deno.writeTextFile(join(repoDir, "README.md"), "base\n");
    assert((await git(["add", "README.md"], repoDir)).success);
    assert((await git(["commit", "-m", "base"], repoDir)).success);
    const base = new TextDecoder().decode((await git(["rev-parse", "HEAD"], repoDir)).stdout)
      .trim();
    assert(
      (await git(
        ["remote", "add", "origin", "git@github.com:WebJamApps/web-jam-tools.git"],
        repoDir,
      )).success,
    );
    const originResult = await git(["remote", "get-url", "origin"], repoDir);
    assert(originResult.success);
    assert(
      new TextDecoder().decode(originResult.stdout).trim() ===
        "git@github.com:WebJamApps/web-jam-tools.git",
      "Fixture origin was rewritten by Git configuration",
    );
    assert(
      (await git(["worktree", "add", "-b", "feature/pr-12", worktreeDir, "dev"], repoDir)).success,
    );
    await Deno.writeTextFile(join(worktreeDir, "change.txt"), "work\n");
    assert((await git(["add", "change.txt"], worktreeDir)).success);
    assert((await git(["commit", "-m", "feature"], worktreeDir)).success);
    const head = new TextDecoder().decode((await git(["rev-parse", "HEAD"], worktreeDir)).stdout)
      .trim();
    const digest = await worktreeFingerprint(worktreeDir);

    // Exercise production Git checks on a real linked checkout: dirty files,
    // incorrect heads, different origins and a primary checkout all fail closed.
    const repository = "WebJamApps/web-jam-tools";
    assertEquals(await verifiedPrCheckout(repository, worktreeDir, head), digest);
    await assertRejects(
      () => verifiedPrCheckout(repository, repoDir, base),
      Error,
      "cannot be verified",
    );
    await assertRejects(
      () => verifiedPrCheckout(repository, worktreeDir, base),
      Error,
      "cannot be verified",
    );
    await assertRejects(
      () => verifiedPrCheckout("WebJamApps/other", worktreeDir, head),
      Error,
      "cannot be verified",
    );
    const untracked = join(worktreeDir, "untracked.txt");
    await Deno.writeTextFile(untracked, "not committed\n");
    await assertRejects(
      () => verifiedPrCheckout(repository, worktreeDir, head),
      Error,
      "cannot be verified",
    );
    await Deno.remove(untracked);

    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A, { stateDir });
    const repo = "WebJamApps/web-jam-tools";
    const pr = {
      repository: repo,
      number: 12,
      title: "PR 12",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const model = "gemini-4-neon-high";
    const source = {
      pullRequests: {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      },
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            reviewedHead: "",
            baseTip: base,
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
      select: () =>
        Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model,
          skill: "pr-review" as const,
          action: "review" as const,
          reviewer: "Neon",
          reason: "Independent reviewer",
        }),
      checkout: () => Promise.resolve(digest),
      stopped: () => Promise.resolve(true),
    };
    const handoff = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 12,
        skill: "pr-review",
        worker: { tool: "agy", model, effort: "high" },
        worktree: worktreeDir,
        instructions: "Review independently.",
      },
      source,
      options,
    );

    // Point process discovery at a real disposable worker in the guarded checkout.
    const busyWorker = new Deno.Command(Deno.execPath(), {
      args: [
        "eval",
        "await new Promise(() => setInterval(() => {}, 1000));",
        "--",
        "--conversation",
        "busy-worker",
      ],
      cwd: worktreeDir,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).spawn();
    try {
      await Deno.writeTextFile(
        join(binDir, "pgrep"),
        `#!/usr/bin/env bash\nprintf '%s\\n' '${busyWorker.pid}'\n`,
      );
      await Deno.writeTextFile(
        join(binDir, "agy"),
        `#!/usr/bin/env bash\necho started >> ${JSON.stringify(agyStartsFile)}\nexit 0\n`,
      );
      await Deno.chmod(join(binDir, "pgrep"), 0o755);
      await Deno.chmod(join(binDir, "agy"), 0o755);

      const fakeCodex = join(binDir, "codex");
      await Deno.symlink(await Deno.realPath(Deno.execPath()), fakeCodex);
      const runnerPath = join(fixture.root, "run-wrapper.ts");
      const resultPath = join(fixture.root, "wrapper-result.json");
      const script = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
      await Deno.writeTextFile(
        runnerPath,
        `
let previous = 0, stable = 0;
for (let attempt = 0; attempt < 100; attempt++) {
  try {
    const parent = Deno.ppid;
    const status = await Deno.readTextFile(\`/proc/\${parent}/status\`);
    stable = parent === previous && !/^Name:\\s*setsid\\s*$/m.test(status) ? stable + 1 : 0;
    previous = parent;
    if (stable >= 10) break;
  } catch { /* wait for setsid to exit */ }
  await new Promise((r) => setTimeout(r, 10));
}
const [worktreeDir, resultFile, scriptPath, ...scriptArgs] = Deno.args;
const out = await new Deno.Command("bash", {
  args: [scriptPath, ...scriptArgs],
  cwd: worktreeDir,
  stdin: "null",
  stdout: "piped",
  stderr: "piped",
}).output();
await Deno.writeTextFile(resultFile, JSON.stringify({
  code: out.code,
  stdout: new TextDecoder().decode(out.stdout),
  stderr: new TextDecoder().decode(out.stderr),
}));
`,
      );
      const denoDir = Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno");
      const started = await new Deno.Command("setsid", {
        args: [
          "-f",
          fakeCodex,
          "run",
          "-A",
          runnerPath,
          worktreeDir,
          resultPath,
          script,
          "--director-pr-action",
          run.runId,
          handoff.key,
          handoff.handoffId,
          model,
          handoff.prompt,
        ],
        cwd: worktreeDir,
        stdin: "null",
        stdout: "null",
        stderr: "null",
        clearEnv: true,
        env: {
          HOME: home,
          USER: "fixture",
          CODEX_HOME: fixture.codexHome,
          CODEX_THREAD_ID: SESSION_A,
          PATH: `${binDir}:${Deno.env.get("PATH") ?? ""}`,
          DENO_DIR: denoDir,
          AGY_HOOK_RECORD_PATH: "off",
        },
      }).output();
      assertEquals(started.code, 0);
      let result: { code: number; stdout: string; stderr: string } | undefined;
      for (let i = 0; i < 150 && !result; i++) {
        try {
          result = JSON.parse(await Deno.readTextFile(resultPath));
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      assert(result);
      assertEquals(result.code, 1);
      const startsExists = await Deno.stat(agyStartsFile).then(() => true).catch(() => false);
      assertEquals(startsExists, false);
      const saved = await readRun(run.runId, options);
      assert("record" in saved);
      assertEquals(saved.record.assignments[0].status, "intended");
      assertEquals(saved.record.assignments[0].prAction?.launchConsumed, undefined);
      assertEquals(saved.record.assignments[0].handoffs[0].launchRefusal, undefined);
      assertEquals(saved.record.recoveryHolds, undefined);
    } finally {
      try {
        busyWorker.kill("SIGTERM");
      } catch { /* already exited */ }
      await busyWorker.status;
    }
  }));
