import { claudeRows, codexFields, emptyHistory } from "./fixtures/agent_messages.ts";
/**
 * test/push_task.test.ts
 *
 * Tests for `deno task push` / `scripts/push.ts`.
 * Validates the push guard logic and exercises all literal cases:
 *   - `deno task push` → pushes `probe-branch`.
 *   - `deno task push --force-with-lease` → requires terminal confirmation.
 *   - current branch `dev`, `deno task push` → refused.
 *   - current branch `main`, `deno task push` → refused.
 *   - `deno task push --delete` → refused.
 *   - `deno task push -d` → refused.
 *   - `deno task push origin :probe` → refused.
 *   - `deno task push --force` → refused.
 *   - `deno task push -f` → refused.
 *   - current branch `dev`, `deno task push --force-with-lease` → refused.
 *   - current branch `main`, `deno task push --force-with-lease` → refused.
 *   - detached HEAD (no current branch) → refused.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  AGY_IDENTITIES,
  AGY_NEGATIVE_CONTROLS,
  CLEAN_DIAGNOSTIC_LOG_ROW,
  NEON_XHIGH,
  withAgySigningFixture,
} from "./support/agy_signing_fixture.ts";
import { identityDirForRecordPath, publishAgyIdentity } from "../hooks/lib/agy_identity.ts";

for (const identity of AGY_IDENTITIES) {
  Deno.test(`agy ${identity.conversationId}: recorded identity allows plain pushes but grants no force approval`, () =>
    withAgySigningFixture(async (signing, _env, recordPath) => {
      let pushes = 0;
      const options = {
        signing,
        branch: "feature-fixture",
        readSkillCall: () => Promise.resolve(null),
        spawnPush: () => {
          pushes++;
          return Promise.resolve(0);
        },
        confirmForce: () => false,
      };
      assertEquals(await pushWithContext([], undefined, options), 0);
      assertEquals(pushes, 1);
      assertEquals(await pushWithContext(["--force-with-lease"], undefined, options), 1);
      assertEquals(pushes, 1);
      await Deno.remove(recordPath);
      assertEquals(await pushWithContext([], undefined, options), 1);
      assertEquals(pushes, 1);
    }, identity));
}
import {
  confirmForcePush,
  evaluatePush,
  getCurrentBranch,
  type GitRunner,
  runPush as pushWithContext,
} from "../scripts/push.ts";
import {
  checkFixRun,
  githubRepository,
  latestTypedSkillCall,
  parseFixPrReference,
  type PullRequestRef,
  type PullRequestState,
  readTypedSkillCall,
} from "../hooks/lib/fix_run.ts";
import { resolveFixRun } from "../scripts/push.ts";
import type { RunningModelOptions } from "../src/shared/codex_running_model.ts";

// Existing policy tests have no user invocation and never inspect this workstation's sessions.
const runPush: typeof pushWithContext = (args, cwd, options) =>
  pushWithContext(args, cwd, {
    readSkillCall: () => Promise.resolve(null),
    signing: { env: () => undefined },
    ...options,
  });

const CLEARED_SESSION_ENV: Record<string, string> = {
  CODEX_THREAD_ID: "",
  CLAUDE_CODE_SESSION_ID: "",
  WJT_SURFACE: "codex",
  WJT_UNATTENDED: "",
  AGY_CONVERSATION_ID: "",
  AGY_MODEL_NAME: "",
  AGY_TRANSCRIPT_PATH: "",
  AGY_HOOK_RECORD_PATH: "",
};

const SCRIPT_PATH = new URL("../scripts/push.ts", import.meta.url).pathname;
const SHARED_CONFIG_PATH = new URL("../deno.json", import.meta.url).pathname;
const fixtureCommit = "a".repeat(40);
const includedGit: GitRunner = (args) =>
  Promise.resolve({
    code: 0,
    stdout: args[0] === "remote"
      ? "https://github.com/WebJamApps/web-jam-tools.git"
      : fixtureCommit,
  });

for (const first of ["fix", "feature"] as const) {
  Deno.test(`unseen commits are protected when ${first} pushes first`, async () => {
    const fixture = await createFixtureRepo();
    const fixDir = `${fixture.tempDir}/fix`;
    const git = async (cwd: string, args: string[]) => {
      const result = await new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "piped" })
        .output();
      assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
      return new TextDecoder().decode(result.stdout).trim();
    };
    try {
      await fixture.git(["push", "-u", "origin", "probe-branch"]);
      const base = await fixture.git(["rev-parse", "HEAD"]);
      // Start both sessions from a feature tip equal to dev, so the prescribed
      // rebase replays only commits made after the sessions diverge.
      await fixture.git(["update-ref", "refs/remotes/origin/dev", "HEAD"]);
      await fixture.git(["worktree", "add", "-b", "fix-pr/1318", fixDir, "origin/probe-branch"]);
      const firstDir = first === "fix" ? fixDir : fixture.repoDir;
      const secondDir = first === "fix" ? fixture.repoDir : fixDir;
      await Deno.writeTextFile(`${firstDir}/other-session.txt`, "other session\n");
      await git(firstDir, ["add", "other-session.txt"]);
      await git(firstDir, ["commit", "-m", "other session fix"]);
      await git(firstDir, ["push", "origin", "HEAD:refs/heads/probe-branch"]);
      const remote = await fixture.git(["rev-parse", "refs/remotes/origin/probe-branch"]);
      let asked = 0;
      let posted = 0;
      const fixRun = first === "feature";
      const runner: GitRunner = async (args, cwd) => {
        if (args[0] === "remote") {
          return { code: 0, stdout: `https://github.com/${targetRepo}.git` };
        }
        const res = await new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "piped" })
          .output();
        return { code: res.code, stdout: new TextDecoder().decode(res.stdout) };
      };
      const attempt = () =>
        runPush(
          fixRun ? ["--force-with-lease", "--fix-comment", "c.md"] : ["--force-with-lease"],
          secondDir,
          {
            readSkillCall: () => Promise.resolve(fixRun ? fixCall : null),
            runGit: runner,
            lookupPullRequest: () => Promise.resolve(targetPr),
            prepareComment: () => Promise.resolve(),
            postComment: () => {
              posted++;
              return Promise.resolve(0);
            },
            confirmForce: () => {
              asked++;
              return true;
            },
            spawnPush: () => Promise.resolve(0),
          },
        );
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.join(" "));
      };
      try {
        assertEquals(await attempt(), 1);
        assertStringIncludes(errors.join("\n"), "unseen-remote-commits");
        assertStringIncludes(errors.join("\n"), "other session fix");
        await git(secondDir, ["fetch", "origin"]);
        assertEquals(await attempt(), 1);
        assertEquals(asked, 0);
        assertEquals(posted, 0);
        assertEquals(await fixture.git(["rev-parse", "refs/remotes/origin/probe-branch"]), remote);
        assertEquals(await git(fixture.bareDir, ["rev-parse", "refs/heads/probe-branch"]), remote);
        await fixture.git(["update-ref", "refs/remotes/origin/dev", base]);
        await git(secondDir, ["rebase", "--onto", "origin/probe-branch", "origin/dev"]);
        await git(secondDir, ["rebase", "origin/dev"]);
        await Deno.writeTextFile(`${secondDir}/follow-up.txt`, "follow-up\n");
        await git(secondDir, ["add", "follow-up.txt"]);
        await git(secondDir, ["commit", "-m", "follow-up"]);
        await git(secondDir, ["commit", "--amend", "--no-edit"]);
        assertEquals(await attempt(), 0);
        assertEquals(asked, 1);
      } finally {
        console.error = original;
      }
    } finally {
      await fixture.cleanup();
    }
  });
}

Deno.test("force checks fail closed on missing or unreadable history and report equivalent changes", async () => {
  for (const mode of ["missing-remote", "git-error", "empty-history", "equivalent"] as const) {
    let asked = false;
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.join(" "));
    };
    try {
      const runGit: GitRunner = (args) => {
        if (args[0] === "rev-parse") {
          return Promise.resolve({
            code: mode === "missing-remote" ? 1 : 0,
            stdout: fixtureCommit,
          });
        }
        if (args[0] === "merge-base") {
          return Promise.resolve({ code: mode === "git-error" ? 128 : 1, stdout: "" });
        }
        if (args[0] === "reflog") return Promise.resolve({ code: 0, stdout: "" });
        return Promise.resolve({
          code: 0,
          stdout: mode === "empty-history" ? "abc123 missing fix\n" : "",
        });
      };
      assertEquals(
        await runPush(["--force-with-lease"], undefined, {
          branch: "feature",
          runGit,
          confirmForce: () => {
            asked = true;
            return true;
          },
          spawnPush: () => {
            throw new Error("must not push");
          },
        }),
        1,
      );
      assertEquals(asked, false);
      assertStringIncludes(errors.join("\n"), "unseen-remote-commits");
      if (mode === "equivalent") assertStringIncludes(errors.join("\n"), "No change is missing");
      if (mode === "empty-history") assertStringIncludes(errors.join("\n"), "missing fix");
    } finally {
      console.error = original;
    }
  }
});

Deno.test("an exact lease rejects a remote move after confirmation", async () => {
  const fixture = await createFixtureRepo();
  try {
    await fixture.git(["push", "-u", "origin", "probe-branch"]);
    const old = await fixture.git(["rev-parse", "HEAD"]);
    await Deno.writeTextFile(`${fixture.repoDir}/file.txt`, "rewrite\n");
    await fixture.git(["commit", "--amend", "-am", "rewrite"]);
    const moved = await fixture.git(["rev-parse", "origin/dev"]);
    let asked = 0;
    const result = await runPush(["--force-with-lease"], fixture.repoDir, {
      confirmForce: () => {
        asked++;
        return true;
      },
      spawnPush: async (args, cwd) => {
        assertStringIncludes(args.join(" "), `--force-with-lease=refs/heads/probe-branch:${old}`);
        await new Deno.Command("git", {
          args: ["update-ref", "refs/heads/probe-branch", moved],
          cwd: fixture.bareDir,
        }).output();
        const pushed = await new Deno.Command("git", {
          args,
          cwd,
          stdout: "piped",
          stderr: "piped",
        }).output();
        return pushed.code;
      },
    });
    assertEquals(asked, 1);
    assertEquals(result !== 0, true);
    const remote = await new Deno.Command("git", {
      args: ["rev-parse", "refs/heads/probe-branch"],
      cwd: fixture.bareDir,
      stdout: "piped",
    }).output();
    assertEquals(new TextDecoder().decode(remote.stdout).trim(), moved);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("a manually copied change still requires integrating the remote commit", async () => {
  const fixture = await createFixtureRepo();
  const fixDir = `${fixture.tempDir}/fix`;
  try {
    await fixture.git(["push", "-u", "origin", "probe-branch"]);
    await fixture.git(["worktree", "add", "-b", "fix-pr/1318", fixDir, "origin/probe-branch"]);
    await Deno.writeTextFile(`${fixDir}/shared.txt`, "same patch\n");
    for (
      const args of [["add", "shared.txt"], ["commit", "-m", "remote patch"], [
        "push",
        "origin",
        "HEAD:refs/heads/probe-branch",
      ]]
    ) {
      const result = await new Deno.Command("git", {
        args,
        cwd: fixDir,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    }
    await Deno.writeTextFile(`${fixture.repoDir}/shared.txt`, "same patch\n");
    await fixture.git(["add", "shared.txt"]);
    await fixture.git(["commit", "-m", "local copy"]);
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.join(" "));
    };
    try {
      assertEquals(
        await runPush(["--force-with-lease"], fixture.repoDir, {
          confirmForce: () => {
            throw new Error("must not ask");
          },
          spawnPush: () => {
            throw new Error("must not push");
          },
        }),
        1,
      );
      assertStringIncludes(errors.join("\n"), "No change is missing");
    } finally {
      console.error = original;
    }
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("a resumed fix branch may rewrite commits it previously included", async () => {
  const fixture = await createFixtureRepo();
  const fixDir = `${fixture.tempDir}/fix`;
  try {
    await fixture.git(["push", "-u", "origin", "probe-branch"]);
    await fixture.git(["worktree", "add", "-b", "fix-pr/1318", fixDir, "origin/probe-branch"]);
    const git = async (args: string[]) => {
      const res = await new Deno.Command("git", {
        args,
        cwd: fixDir,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(res.code, 0, new TextDecoder().decode(res.stderr));
    };
    await Deno.writeTextFile(`${fixDir}/saved.txt`, "saved fix\n");
    await git(["add", "saved.txt"]);
    await git(["commit", "-m", "saved fix"]);
    await Deno.writeTextFile(`${fixDir}/file.txt`, "rewritten original\n");
    await git(["add", "file.txt"]);
    await git(["reset", "--soft", "origin/dev"]);
    await git(["commit", "-m", "resumed fix"]);
    const ancestry = await new Deno.Command("git", {
      args: ["merge-base", "--is-ancestor", "origin/probe-branch", "HEAD"],
      cwd: fixDir,
    }).output();
    assertEquals(ancestry.code, 1);
    let pushed: string[] = [];
    const realRunner: GitRunner = async (args, cwd) => {
      if (args[0] === "remote") {
        return { code: 0, stdout: "https://github.com/WebJamApps/web-jam-tools.git" };
      }
      const res = await new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "piped" })
        .output();
      return { code: res.code, stdout: new TextDecoder().decode(res.stdout) };
    };
    assertEquals(
      await runPush(["--force-with-lease", "--fix-comment", "c.md"], fixDir, {
        readSkillCall: () => Promise.resolve(fixCall),
        runGit: realRunner,
        lookupPullRequest: () => Promise.resolve(targetPr),
        prepareComment: () => Promise.resolve(),
        postComment: () => Promise.resolve(0),
        confirmForce: () => true,
        spawnPush: (args) => {
          pushed = args;
          return Promise.resolve(0);
        },
      }),
      0,
    );
    assertStringIncludes(pushed.join(" "), "--force-with-lease=refs/heads/probe-branch:");
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("a forced agy name with no invocation context cannot push", () =>
  withAgySigningFixture(async (signing, env) => {
    delete env.AGY_CONVERSATION_ID;
    delete env.AGY_MODEL_NAME;
    delete env.AGY_TRANSCRIPT_PATH;
    delete env.WJT_SURFACE;
    env.FORCED_PR_AUTHOR = "agy — Gemini Hydrogen";
    let pushes = 0;
    assertEquals(
      await pushWithContext([], undefined, {
        signing,
        branch: "feature-fixture",
        readSkillCall: () => Promise.resolve(null),
        spawnPush: () => {
          pushes++;
          return Promise.resolve(0);
        },
      }),
      1,
    );
    assertEquals(pushes, 0);
  }));

const fixBody = (author: string) => `Fixed formatting.\n\n🤖 Fixed by ${author}\n`;
/** A fix comment that quotes the review heading in an example, which does not make it a review. */
const quotingFixBody = (author: string) =>
  `Example:\n\n\`\`\`md\n## PR Review Summary\n\`\`\`\n\n${fixBody(author)}`;

interface FixtureEnv {
  tempDir: string;
  bareDir: string;
  repoDir: string;
  git: (args: string[]) => Promise<string>;
  cleanup: () => Promise<void>;
}

for (const surface of ["claude", "agy", "codex"] as const) {
  Deno.test(`${surface}: comment checks run before pushing, and successful pushes post recorded signatures`, async () => {
    const fixture = await createFixFixture(surface);
    const comment = `${fixture.repoDir}/c ' retry.md`;
    const signature = surface === "codex"
      ? "Codex — GPT-6 Luna"
      : surface === "claude"
      ? "Claude Code — Claude Opus"
      : "agy — Gemini Hydrogen";
    try {
      await fixture.writeSession([fixCall.text]);
      const args = ["--fix-comment", comment];
      const help = await runDenoTaskPush(["--help"], fixture.repoDir, true, fixture.shellEnv);
      assertEquals(help.code, 0, help.stderr);
      assertStringIncludes(help.stdout, "--fix-comment");
      const initial = await Deno.readTextFile(fixture.sessionPath);
      const initialRecord = surface === "agy" ? await Deno.readTextFile(fixture.identityPath) : "";
      for (
        const body of [
          "",
          "🤖 Fixed by Claude Code — Claude Opus",
          "Fixed formatting.",
          `${fixBody(signature)}extra text`,
          `## PR Review Summary\n${fixBody(signature)}`,
          `${fixBody(signature)}${fixBody(signature)}`,
        ]
      ) {
        await Deno.writeTextFile(comment, body);
        const before = await fixture.git(["ls-remote", "origin"]);
        const result = await runDenoTaskPush(args, fixture.repoDir, true, fixture.shellEnv);
        assertEquals(result.code, 1, result.stderr);
        assertStringIncludes(result.stderr, "Refused (fix-comment)");
        assertEquals(await fixture.git(["ls-remote", "origin"]), before);
        assertEquals(await remoteRefs(fixture.bareDir), "refs/heads/dev\nrefs/heads/main");
      }
      await Deno.writeTextFile(comment, fixBody("Codex — GPT"));
      const recordedFile = surface === "agy" ? fixture.identityPath : fixture.sessionPath;
      const recordedText = surface === "agy" ? initialRecord : initial;
      const slug = surface === "codex"
        ? "gpt-6-luna"
        : surface === "claude"
        ? "claude-opus-5-5"
        : "gemini-4-hydrogen-high";
      for (const model of ["missing-model", "gpt-6-sol"]) {
        const damaged = model === "missing-model"
          ? recordedText.replace(`"${slug}"`, "null")
          : recordedText.replace(slug, model);
        await Deno.writeTextFile(recordedFile, damaged);
        const before = await fixture.git(["ls-remote", "origin"]);
        const result = await runDenoTaskPush(args, fixture.repoDir, true, fixture.shellEnv);
        assertEquals(result.code, 1, result.stderr);
        assertEquals(await fixture.git(["ls-remote", "origin"]), before);
        // agy compares the call's raw model with the record before any roster lookup.
        assertStringIncludes(
          result.stderr,
          model === "missing-model"
            ? recordedFile
            : surface === "agy"
            ? "modelName mismatch"
            : "roster entry",
        );
      }
      await Deno.writeTextFile(recordedFile, recordedText);
      await Deno.remove(comment);
      const missing = await runDenoTaskPush(args, fixture.repoDir, true, fixture.shellEnv);
      assertEquals(missing.code, 1);
      assertStringIncludes(missing.stderr, comment);

      await Deno.writeTextFile(comment, quotingFixBody("Codex — GPT"));
      const result = await runDenoTaskPush(args, fixture.repoDir, true, fixture.shellEnv);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(
        await Deno.readTextFile(fixture.shellEnv.PUSH_TEST_COMMENT_OUTPUT),
        quotingFixBody(signature),
      );
      assertEquals(await Deno.readTextFile(comment), quotingFixBody(signature));
      assertEquals(
        (await fixture.git(["ls-remote", "origin", "refs/heads/probe-branch"])).split(/\s+/)[0],
        await fixture.git(["rev-parse", "HEAD"]),
      );

      // The remote has changed even if the subsequent post fails. Retry only that signed file.
      await Deno.writeTextFile(`${fixture.repoDir}/file.txt`, "next fix\n");
      await fixture.git(["commit", "-qam", "next fix"]);
      const failed = await runDenoTaskPush(args, fixture.repoDir, true, {
        ...fixture.shellEnv,
        PUSH_TEST_POST_EXIT: "1",
      });
      assertEquals(failed.code, 1);
      assertStringIncludes(failed.stderr, "Push landed, but the fix comment was not posted");
      const remote = await fixture.git(["ls-remote", "origin"]);
      assertStringIncludes(remote, await fixture.git(["rev-parse", "HEAD"]));
      const retry = failed.stderr.trim().split("\n").at(-1)!;
      assertStringIncludes(retry, "post-pr-comment --repo");
      const retried = await new Deno.Command("bash", {
        args: ["-c", retry],
        cwd: fixture.repoDir,
        env: fixture.shellEnv,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(retried.code, 0, new TextDecoder().decode(retried.stderr));
      assertEquals(await fixture.git(["ls-remote", "origin"]), remote);
      assertEquals(
        await Deno.readTextFile(fixture.shellEnv.PUSH_TEST_COMMENT_OUTPUT),
        quotingFixBody(signature),
      );
      assertEquals(await Deno.readTextFile(fixture.shellEnv.PUSH_TEST_TRACE), "post\npost\npost\n");
    } finally {
      await fixture.cleanup();
    }
  });
}

for (const surface of ["claude", "codex"] as const) {
  Deno.test(`${surface}: only this session's helpers started since the typed call may sign`, async () => {
    const fixture = await createFixFixture(surface);
    const comment = `${fixture.repoDir}/c.md`;
    const childId = "12345678-1234-5678-abcd-123456789abd";
    const parentAuthor = surface === "claude" ? "Claude Code — Claude Opus" : "Codex — GPT-6.2 Sol";
    const helperAuthor = surface === "claude"
      ? "Claude Code — Claude Haiku 5.5"
      : "Codex — GPT-6 Luna";
    const outsider = surface === "claude"
      ? "Claude Code — Claude Sonnet 5.5"
      : "Codex — GPT-6.3 Astra";
    try {
      await fixture.writeSession([fixCall.text]);
      if (surface === "codex") {
        await Deno.writeTextFile(
          fixture.sessionPath,
          (await Deno.readTextFile(fixture.sessionPath)).replace("gpt-6-luna", "gpt-6.2-sol"),
        );
      }
      const helperPath = surface === "claude"
        ? `${fixture.sessionPath.slice(0, -6)}/subagents/agent-${childId}.jsonl`
        : `${fixture.shellEnv.CODEX_HOME}/sessions/rollout-${childId}.jsonl`;
      await Deno.mkdir(helperPath.slice(0, helperPath.lastIndexOf("/")), { recursive: true });
      const child = (
        timestamp: string,
        model = surface === "claude" ? "claude-haiku-5-5" : "gpt-6-luna",
        parent = fixtureThread,
      ) =>
        (surface === "claude"
          ? [
            {
              type: "user",
              timestamp,
              isSidechain: true,
              message: { role: "user", content: "Do the fix" },
            },
            { type: "assistant", isSidechain: true, message: { role: "assistant", model } },
          ]
          : [
            {
              type: "session_meta",
              timestamp,
              payload: {
                id: childId,
                thread_source: "subagent",
                parent_thread_id: parent,
                source: { subagent: { thread_spawn: { parent_thread_id: parent } } },
              },
            },
            { type: "turn_context", payload: { model } },
          ]).map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      for (const author of [helperAuthor, parentAuthor, outsider]) {
        await Deno.writeTextFile(helperPath, child("2026-10-13T01:01:00Z"));
        await Deno.writeTextFile(comment, fixBody(author));
        const before = await fixture.git(["ls-remote", "origin"]);
        const result = await runDenoTaskPush(
          ["--fix-comment", comment],
          fixture.repoDir,
          true,
          fixture.shellEnv,
        );
        assertEquals(result.code, author === outsider ? 1 : 0, result.stderr);
        if (author === outsider) {
          assertStringIncludes(result.stderr, "neither the session model nor a helper");
          assertEquals(await fixture.git(["ls-remote", "origin"]), before);
        } else {
          assertEquals(
            await Deno.readTextFile(fixture.shellEnv.PUSH_TEST_COMMENT_OUTPUT),
            fixBody(author),
          );
        }
      }
      await Deno.writeTextFile(helperPath, child("2026-10-13T00:01:00Z"));
      await Deno.writeTextFile(comment, fixBody(helperAuthor));
      assertEquals(
        (await runDenoTaskPush(["--fix-comment", comment], fixture.repoDir, true, fixture.shellEnv))
          .code,
        0,
      );
      assertEquals(await Deno.readTextFile(comment), fixBody(parentAuthor));
      for (
        const [timestamp, model] of [["bad date", "gpt-6-luna"], [
          "2026-10-13T01:01:00Z",
          "unknown-model",
        ]]
      ) {
        await Deno.writeTextFile(helperPath, child(timestamp, model));
        await Deno.writeTextFile(comment, fixBody(helperAuthor));
        const before = await fixture.git(["ls-remote", "origin"]);
        const result = await runDenoTaskPush(
          ["--fix-comment", comment],
          fixture.repoDir,
          true,
          fixture.shellEnv,
        );
        assertEquals(result.code, 1);
        assertEquals(await fixture.git(["ls-remote", "origin"]), before);
      }
      if (surface === "codex") {
        await Deno.writeTextFile(helperPath, child("2026-10-13T01:01:00Z", "gpt-6-luna", childId));
        await Deno.writeTextFile(comment, fixBody(outsider));
        assertEquals(
          (await runDenoTaskPush(
            ["--fix-comment", comment],
            fixture.repoDir,
            true,
            fixture.shellEnv,
          )).code,
          0,
        );
        assertEquals(await Deno.readTextFile(comment), fixBody(parentAuthor));
      }
    } finally {
      await fixture.cleanup();
    }
  });
}

Deno.test("a failed or throwing push never posts a validated fix comment", async () => {
  for (const throws of [false, true]) {
    let posted = false;
    const code = await runPush(["--fix-comment", "c.md"], undefined, {
      branch: "probe-branch",
      readSkillCall: () => Promise.resolve(fixCall),
      runGit: () => Promise.resolve({ code: 0, stdout: `https://github.com/${targetRepo}.git` }),
      lookupPullRequest: () => Promise.resolve(targetPr),
      prepareComment: () => Promise.resolve(),
      spawnPush: () => throws ? Promise.reject(new Error("push failed")) : Promise.resolve(1),
      postComment: () => {
        posted = true;
        return Promise.resolve(0);
      },
    });
    assertEquals(code, 1);
    assertEquals(posted, false);
  }
});

async function createFixtureRepo(): Promise<FixtureEnv> {
  const tempDir = await Deno.makeTempDir({ prefix: "push-task-test-" });
  const bareDir = `${tempDir}/remote.git`;
  const repoDir = `${tempDir}/local`;

  const runGit = async (args: string[], cwd: string): Promise<string> => {
    const cmd = new Deno.Command("git", {
      args,
      cwd,
      stdout: "piped",
      stderr: "piped",
    });
    const { code, stdout, stderr } = await cmd.output();
    if (code !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed in ${cwd}: ${new TextDecoder().decode(stderr)}`,
      );
    }
    return new TextDecoder().decode(stdout).trim();
  };

  await Deno.mkdir(bareDir);
  await runGit(["init", "--bare"], bareDir);

  await Deno.mkdir(repoDir);
  await runGit(["init", "-q"], repoDir);
  await runGit(["config", "user.email", "test@example.com"], repoDir);
  await runGit(["config", "user.name", "Test Runner"], repoDir);
  await runGit(["remote", "add", "origin", bareDir], repoDir);

  // Provide a deno.json in repoDir so `deno task push` works inside the fixture
  const fixtureDenoConfig = JSON.stringify(
    {
      tasks: {
        push:
          `deno run --allow-env=HOME,WJT_SURFACE,AGY_CONVERSATION_ID,AGY_MODEL_NAME,AGY_TRANSCRIPT_PATH,FORCED_PR_AUTHOR --allow-read --allow-sys=uid --allow-run=git "${SCRIPT_PATH}"`,
      },
    },
    null,
    2,
  );

  // Set up dev branch and initial commit
  await runGit(["checkout", "-q", "-b", "dev"], repoDir);
  await Deno.writeTextFile(`${repoDir}/file.txt`, "dev content\n");
  await Deno.writeTextFile(`${repoDir}/deno.json`, fixtureDenoConfig);
  await runGit(["add", "file.txt", "deno.json"], repoDir);
  await runGit(["commit", "-q", "-m", "init dev with deno.json"], repoDir);
  await runGit(["push", "-q", "-u", "origin", "dev"], repoDir);

  // Set up main branch
  await runGit(["checkout", "-q", "-b", "main"], repoDir);
  await Deno.writeTextFile(`${repoDir}/file.txt`, "main content\n");
  await runGit(["commit", "-q", "-am", "init main"], repoDir);
  await runGit(["push", "-q", "-u", "origin", "main"], repoDir);

  // Set up probe-branch
  await runGit(["checkout", "-q", "-b", "probe-branch"], repoDir);
  await Deno.writeTextFile(`${repoDir}/file.txt`, "probe content\n");
  await runGit(["commit", "-q", "-am", "probe commit"], repoDir);

  return {
    tempDir,
    bareDir,
    repoDir,
    git: (args: string[]) => runGit(args, repoDir),
    cleanup: async () => {
      try {
        await Deno.remove(tempDir, { recursive: true });
      } catch {
        // ignore
      }
    },
  };
}

async function runDenoTaskPush(
  args: string[],
  cwd: string,
  sharedConfig = false,
  fixtureEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cmd = new Deno.Command(Deno.execPath(), {
    args: [
      "task",
      ...(sharedConfig ? ["--config", SHARED_CONFIG_PATH] : []),
      "push",
      ...(sharedConfig ? ["--repo-dir", cwd] : []),
      ...args,
    ],
    cwd,
    env: {
      ...CLEARED_SESSION_ENV,
      ...fixtureEnv,
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  });
  const output = await cmd.output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

// ---------------------------------------------------------------------------
// Unit tests: evaluatePush
// ---------------------------------------------------------------------------

Deno.test("evaluatePush: plain push on probe-branch is allowed", () => {
  const decision = evaluatePush([], "probe-branch");
  assertEquals(decision.outcome, "allowed");
  assertEquals(decision.branch, "probe-branch");
  assertEquals(decision.forceWithLease, false);
});

Deno.test("evaluatePush: force-with-lease on probe-branch is allowed", () => {
  const decision = evaluatePush(["--force-with-lease"], "probe-branch");
  assertEquals(decision.outcome, "allowed");
  assertEquals(decision.branch, "probe-branch");
  assertEquals(decision.forceWithLease, true);
});

Deno.test("evaluatePush: plain push on dev is refused", () => {
  const decision = evaluatePush([], "dev");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "protected-branch");
  assertStringIncludes(decision.reason, "cannot push protected branch 'dev'");
});

Deno.test("evaluatePush: plain push on main is refused", () => {
  const decision = evaluatePush([], "main");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "protected-branch");
  assertStringIncludes(decision.reason, "cannot push protected branch 'main'");
});

Deno.test("evaluatePush: --delete on probe-branch is refused", () => {
  const decision = evaluatePush(["--delete"], "probe-branch");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "branch-deletion");
  assertStringIncludes(decision.reason, "'--delete' is not permitted");
});

Deno.test("evaluatePush: -d on probe-branch is refused", () => {
  const decision = evaluatePush(["-d"], "probe-branch");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "branch-deletion");
  assertStringIncludes(decision.reason, "'-d' is not permitted");
});

Deno.test("evaluatePush: origin :probe colon refspec is refused", () => {
  const decision = evaluatePush(["origin", ":probe"], "probe-branch");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "colon-refspec");
  assertStringIncludes(decision.reason, "a colon refspec is not permitted");
});

Deno.test("evaluatePush: --force on probe-branch is refused", () => {
  const decision = evaluatePush(["--force"], "probe-branch");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "plain-force");
  assertStringIncludes(decision.reason, "'--force' is not permitted");
});

Deno.test("evaluatePush: -f on probe-branch is refused", () => {
  const decision = evaluatePush(["-f"], "probe-branch");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "plain-force");
  assertStringIncludes(decision.reason, "'-f' is not permitted");
});

Deno.test("evaluatePush: --force-with-lease on dev is refused", () => {
  const decision = evaluatePush(["--force-with-lease"], "dev");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "protected-branch-force-with-lease");
  assertStringIncludes(
    decision.reason,
    "cannot push protected branch 'dev' with '--force-with-lease'",
  );
});

Deno.test("evaluatePush: --force-with-lease on main is refused", () => {
  const decision = evaluatePush(["--force-with-lease"], "main");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "protected-branch-force-with-lease");
  assertStringIncludes(
    decision.reason,
    "cannot push protected branch 'main' with '--force-with-lease'",
  );
});

Deno.test("evaluatePush: detached HEAD (branch = null) fails closed", () => {
  const decision = evaluatePush([], null);
  assertEquals(decision.outcome, "refused-fail-closed");
  assertEquals(decision.rule, "cannot-determine-branch");
  assertStringIncludes(decision.reason, "current branch cannot be determined");
});

Deno.test("evaluatePush: unaccepted extra arguments are refused", () => {
  const decision = evaluatePush(["unexpected-arg"], "probe-branch");
  assertEquals(decision.outcome, "refused");
  assertEquals(decision.rule, "unaccepted-arguments");
});

// ---------------------------------------------------------------------------
// End-to-end integration tests exercising the 12 literal cases
// ---------------------------------------------------------------------------

Deno.test("shared push task pushes the caller's Node repository without a Deno config", async () => {
  const env = await createFixtureRepo();
  try {
    await Deno.remove(`${env.repoDir}/deno.json`);
    await Deno.writeTextFile(`${env.repoDir}/package.json`, '{"scripts":{}}\n');
    const res = await runDenoTaskPush([], env.repoDir, true);
    assertEquals(res.code, 0, `Expected shared task to push the caller, stderr: ${res.stderr}`);

    const localHead = await env.git(["rev-parse", "HEAD"]);
    const remoteHead = await env.git(["ls-remote", "origin", "refs/heads/probe-branch"]);
    assertEquals(remoteHead.split(/\s+/)[0], localHead);
  } finally {
    await env.cleanup();
  }
});

Deno.test("shared push task refuses the caller's protected branch without changing its remote", async () => {
  const env = await createFixtureRepo();
  try {
    await env.git(["checkout", "-q", "dev"]);
    await Deno.remove(`${env.repoDir}/deno.json`);
    const before = await env.git(["ls-remote", "origin"]);
    const res = await runDenoTaskPush([], env.repoDir, true);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "cannot push protected branch 'dev'");
    assertEquals(await env.git(["ls-remote", "origin"]), before);
  } finally {
    await env.cleanup();
  }
});

Deno.test("explicit repository selection fails closed for missing, empty, or nonexistent directories", async () => {
  const env = await createFixtureRepo();
  try {
    const before = await env.git(["ls-remote", "origin"]);
    for (
      const args of [
        ["--repo-dir"],
        ["--repo-dir", ""],
        ["--repo-dir", `${env.tempDir}/missing`],
      ]
    ) {
      const res = await runDenoTaskPush(args, env.repoDir);
      assertEquals(res.code, 1, `Expected invalid repository selection to refuse: ${res.stderr}`);
      assertStringIncludes(res.stderr, "Refused (");
      assertEquals(await env.git(["ls-remote", "origin"]), before);
    }
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 1: deno task push → pushes probe-branch", async () => {
  const env = await createFixtureRepo();
  try {
    const res = await runDenoTaskPush([], env.repoDir);
    assertEquals(res.code, 0, `Expected push to succeed, stderr: ${res.stderr}`);

    // Verify bare remote received probe-branch
    const localHead = await env.git(["rev-parse", "probe-branch"]);
    const remoteCmd = new Deno.Command("git", {
      args: ["rev-parse", "probe-branch"],
      cwd: env.bareDir,
      stdout: "piped",
      stderr: "piped",
    });
    const remoteOut = await remoteCmd.output();
    assertEquals(remoteOut.code, 0);
    assertEquals(new TextDecoder().decode(remoteOut.stdout).trim(), localHead);
  } finally {
    await env.cleanup();
  }
});

for (const form of ["canonical", "repo-dir", "shared-config", "short-config", "direct-script"]) {
  Deno.test(`force-with-lease ${form} refuses noninteractive confirmation and preserves remote refs`, async () => {
    const env = await createFixtureRepo();
    try {
      assertEquals((await runDenoTaskPush([], env.repoDir)).code, 0);
      const before = await env.git(["ls-remote", "origin"]);
      await Deno.writeTextFile(`${env.repoDir}/file.txt`, "rewritten probe content\n");
      await env.git(["commit", "-q", "--amend", "-am", "rewritten probe commit"]);

      let args = ["task", "push", "--force-with-lease"];
      if (form === "repo-dir") {
        args = ["task", "push", "--repo-dir", env.repoDir, "--force-with-lease"];
      } else if (form === "shared-config" || form === "short-config") {
        await Deno.remove(`${env.repoDir}/deno.json`);
        args = [
          "task",
          form === "shared-config" ? "--config" : "-c",
          SHARED_CONFIG_PATH,
          "push",
          "--repo-dir",
          env.repoDir,
          "--force-with-lease",
        ];
      } else if (form === "direct-script") {
        args = [
          "run",
          "--allow-env=HOME,WJT_SURFACE,AGY_CONVERSATION_ID,AGY_MODEL_NAME,AGY_TRANSCRIPT_PATH,FORCED_PR_AUTHOR",
          "--allow-read",
          "--allow-sys=uid",
          "--allow-run=git",
          SCRIPT_PATH,
          "--force-with-lease",
        ];
      }
      // A piped affirmative answer must not substitute for terminal confirmation.
      const child = new Deno.Command(Deno.execPath(), {
        args,
        cwd: env.repoDir,
        env: CLEARED_SESSION_ENV,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode("y\n"));
      await writer.close();
      const res = await child.output();
      assertEquals(res.code, 1);
      assertStringIncludes(
        new TextDecoder().decode(res.stderr),
        "Refused (force-with-lease-confirmation)",
      );
      assertEquals(await env.git(["ls-remote", "origin"]), before);
    } finally {
      await env.cleanup();
    }
  });
}

Deno.test("runPush: confirmed force-with-lease can update a rewritten feature branch", async () => {
  const env = await createFixtureRepo();
  try {
    assertEquals((await runDenoTaskPush([], env.repoDir)).code, 0);
    await Deno.writeTextFile(`${env.repoDir}/file.txt`, "confirmed rewrite\n");
    await env.git(["commit", "-q", "--amend", "-am", "confirmed rewrite"]);
    let confirmedBranch: string | undefined;
    const code = await runPush(["--force-with-lease"], env.repoDir, {
      stdout: "piped",
      stderr: "piped",
      confirmForce: (branch) => {
        confirmedBranch = branch;
        return true;
      },
    });
    assertEquals(confirmedBranch, "feature branch 'probe-branch' to 'origin/probe-branch'");
    assertEquals(code, 0);
    const remoteHead = await env.git(["ls-remote", "origin", "refs/heads/probe-branch"]);
    assertEquals(remoteHead.split(/\s+/)[0], await env.git(["rev-parse", "HEAD"]));
  } finally {
    await env.cleanup();
  }
});

Deno.test("confirmForcePush: only asks in a terminal and requires an affirmative response", () => {
  let asked = false;
  assertEquals(
    confirmForcePush("probe-branch", () => false, () => {
      asked = true;
      return true;
    }),
    false,
  );
  assertEquals(asked, false);
  assertEquals(confirmForcePush("probe-branch", () => true, () => false), false);
  assertEquals(
    confirmForcePush("probe-branch", () => true, (message) => {
      assertStringIncludes(message, "probe-branch with --force-with-lease");
      return true;
    }),
    true,
  );
});

Deno.test("runPush: plain pushes and protected-branch refusals never ask for force confirmation", async () => {
  let confirmations = 0;
  for (const branch of ["probe-branch", "dev", "main"]) {
    for (const args of [[], ["--force-with-lease"]]) {
      if (branch === "probe-branch" && args.length > 0) continue;
      const code = await runPush(args, undefined, {
        branch,
        confirmForce: () => {
          confirmations++;
          return true;
        },
        spawnPush: () => Promise.resolve(0),
      });
      assertEquals(code, branch === "probe-branch" ? 0 : 1);
    }
  }
  assertEquals(confirmations, 0);
});

for (const outcome of ["declined", "error"]) {
  Deno.test(`runPush: ${outcome} confirmation never spawns a force push`, async () => {
    let spawned = false;
    const code = await runPush(["--force-with-lease"], undefined, {
      branch: "probe-branch",
      confirmForce: () => {
        if (outcome === "error") throw new Error("confirmation unavailable");
        return false;
      },
      spawnPush: () => {
        spawned = true;
        return Promise.resolve(0);
      },
    });
    assertEquals(code, 1);
    assertEquals(spawned, false);
  });
}

Deno.test("literal case 3: current branch dev, deno task push → refused", async () => {
  const env = await createFixtureRepo();
  try {
    await env.git(["checkout", "-q", "dev"]);
    const res = await runDenoTaskPush([], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (protected-branch)");
    assertStringIncludes(res.stderr, "cannot push protected branch 'dev'");
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 4: current branch main, deno task push → refused", async () => {
  const env = await createFixtureRepo();
  try {
    await env.git(["checkout", "-q", "main"]);
    const res = await runDenoTaskPush([], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (protected-branch)");
    assertStringIncludes(res.stderr, "cannot push protected branch 'main'");
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 5: deno task push --delete → refused", async () => {
  const env = await createFixtureRepo();
  try {
    const res = await runDenoTaskPush(["--delete"], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (branch-deletion)");
    assertStringIncludes(res.stderr, "'--delete' is not permitted");
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 6: deno task push -d → refused", async () => {
  const env = await createFixtureRepo();
  try {
    const res = await runDenoTaskPush(["-d"], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (branch-deletion)");
    assertStringIncludes(res.stderr, "'-d' is not permitted");
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 7: deno task push origin :probe → refused", async () => {
  const env = await createFixtureRepo();
  try {
    const res = await runDenoTaskPush(["origin", ":probe"], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (colon-refspec)");
    assertStringIncludes(res.stderr, "a colon refspec is not permitted");
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 8: deno task push --force → refused", async () => {
  const env = await createFixtureRepo();
  try {
    const res = await runDenoTaskPush(["--force"], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (plain-force)");
    assertStringIncludes(res.stderr, "'--force' is not permitted");
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 9: deno task push -f → refused", async () => {
  const env = await createFixtureRepo();
  try {
    const res = await runDenoTaskPush(["-f"], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (plain-force)");
    assertStringIncludes(res.stderr, "'-f' is not permitted");
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 10: current branch dev, deno task push --force-with-lease → refused", async () => {
  const env = await createFixtureRepo();
  try {
    await env.git(["checkout", "-q", "dev"]);
    const res = await runDenoTaskPush(["--force-with-lease"], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (protected-branch-force-with-lease)");
    assertStringIncludes(
      res.stderr,
      "cannot push protected branch 'dev' with '--force-with-lease'",
    );
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 11: current branch main, deno task push --force-with-lease → refused", async () => {
  const env = await createFixtureRepo();
  try {
    await env.git(["checkout", "-q", "main"]);
    const res = await runDenoTaskPush(["--force-with-lease"], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (protected-branch-force-with-lease)");
    assertStringIncludes(
      res.stderr,
      "cannot push protected branch 'main' with '--force-with-lease'",
    );
  } finally {
    await env.cleanup();
  }
});

Deno.test("literal case 12: detached HEAD (no current branch) → refused (fails closed)", async () => {
  const env = await createFixtureRepo();
  try {
    await env.git(["checkout", "-q", "--detach"]);
    const res = await runDenoTaskPush([], env.repoDir);
    assertEquals(res.code, 1);
    assertStringIncludes(res.stderr, "Refused (cannot-determine-branch)");
    assertStringIncludes(res.stderr, "current branch cannot be determined");
  } finally {
    await env.cleanup();
  }
});

Deno.test("getCurrentBranch: returns null outside git repository", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "not-a-git-repo-" });
  try {
    const branch = await getCurrentBranch(tempDir);
    assertEquals(branch, null);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runPush: returns 1 on refusal", async () => {
  const code = await runPush([], undefined, { branch: "dev", stderr: "piped" });
  assertEquals(code, 1);
});

// ---------------------------------------------------------------------------
// Review-fix tests: unsafe branch names, argument echo, fail-closed paths
// ---------------------------------------------------------------------------

async function remoteRefs(bareDir: string): Promise<string> {
  const out = await new Deno.Command("git", {
    args: ["for-each-ref", "--format=%(refname)"],
    cwd: bareDir,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return new TextDecoder().decode(out.stdout).trim();
}

for (const name of ["+dev", "+main", "+probe", "-dev"]) {
  Deno.test(`unsafe branch name '${name}' is refused and nothing reaches the remote`, async () => {
    const decision = evaluatePush([], name);
    assertEquals(decision.outcome, "refused");
    assertEquals(decision.rule, "unsafe-branch-name");

    // git itself refuses to create a branch named '-dev', so feed it through runPush.
    let spawned = false;
    const code = await runPush([], undefined, {
      branch: name,
      stderr: "piped",
      spawnPush: () => {
        spawned = true;
        return Promise.resolve(0);
      },
    });
    assertEquals(code, 1);
    assertEquals(spawned, false);
    if (name.startsWith("-")) return;

    const env = await createFixtureRepo();
    try {
      const before = await remoteRefs(env.bareDir);
      await env.git(["checkout", "-q", "-b", name]);
      const res = await runDenoTaskPush([], env.repoDir);
      assertEquals(res.code, 1);
      assertStringIncludes(res.stderr, "Refused (unsafe-branch-name)");
      assertEquals(await remoteRefs(env.bareDir), before);
    } finally {
      await env.cleanup();
    }
  });
}

Deno.test("runPush: pushes an explicit refs/heads refspec", async () => {
  let seen: string[] = [];
  const code = await runPush(["--force-with-lease"], undefined, {
    branch: "probe-branch",
    runGit: includedGit,
    confirmForce: () => true,
    spawnPush: (args) => {
      seen = args;
      return Promise.resolve(0);
    },
  });
  assertEquals(code, 0);
  assertEquals(seen, [
    "push",
    "-u",
    "origin",
    `--force-with-lease=refs/heads/probe-branch:${fixtureCommit}`,
    "refs/heads/probe-branch:refs/heads/probe-branch",
  ]);
});

Deno.test("dependent push refuses stale evidence before spawning a write", async () => {
  let writes = 0;
  const code = await runPush([], undefined, {
    branch: "codex/12-child",
    dependentGuard: () => Promise.reject(new Error("Prerequisite evidence changed")),
    spawnPush: () => {
      writes++;
      return Promise.resolve(0);
    },
  });
  assertEquals(code, 1);
  assertEquals(writes, 0);
});

Deno.test("dependent push reports a landed write when its ownership disappears afterward", async () => {
  let checks = 0, writes = 0;
  const code = await runPush([], undefined, {
    branch: "codex/12-child",
    dependentGuard: () => Promise.resolve(++checks === 1),
    spawnPush: () => {
      writes++;
      return Promise.resolve(0);
    },
  });
  assertEquals(code, 1);
  assertEquals(writes, 1);
  assertEquals(checks, 2);
});

Deno.test("refusal messages do not echo the arguments", () => {
  const secret = "https://user:token@host/repo.git";
  for (const args of [[secret], ["origin", secret], ["--force-with-lease", secret]]) {
    const decision = evaluatePush(args, "probe-branch");
    assertEquals(decision.outcome, "refused");
    assertEquals(decision.reason.includes("token"), false);
    assertEquals(decision.reason.includes("user:"), false);
  }
});

Deno.test("getCurrentBranch: fails closed when the git runner throws", async () => {
  const run: GitRunner = () => Promise.reject(new Error("spawn failed"));
  assertEquals(await getCurrentBranch(undefined, run), null);
});

Deno.test("getCurrentBranch: keeps the Unicode spaces of a branch name", async () => {
  for (const name of ["\u2003", "fix\u00a0", "\ufefffix"]) {
    const run: GitRunner = (args) =>
      Promise.resolve({ code: 0, stdout: args[0] === "rev-parse" ? "true\n" : `${name}\n` });
    assertEquals(await getCurrentBranch(undefined, run), name);
  }
});

Deno.test("getCurrentBranch: fails closed when symbolic-ref exits non-zero", async () => {
  const run: GitRunner = (args) =>
    Promise.resolve(
      args[0] === "rev-parse" ? { code: 0, stdout: "true\n" } : { code: 1, stdout: "" },
    );
  assertEquals(await getCurrentBranch(undefined, run), null);
});

Deno.test("runPush: returns 1 when spawning the push fails", async () => {
  const code = await runPush([], undefined, {
    branch: "probe-branch",
    spawnPush: () => Promise.reject(new Error("spawn failed")),
  });
  assertEquals(code, 1);
});

const targetRepo = "WebJamApps/web-jam-tools";
const targetPr: PullRequestState = {
  number: 1318,
  state: "OPEN",
  headRefName: "probe-branch",
  headRepository: { nameWithOwner: targetRepo },
  isCrossRepository: false,
};
const fixCall = {
  name: "fix-pr",
  arguments: "web-jam-tools#1318",
  text: "/fix-pr web-jam-tools#1318",
};
const activeFix = {
  kind: "active" as const,
  pullRequest: { repo: targetRepo, number: 1318 },
  headRefName: "probe-branch",
};

Deno.test("fix run resolves supported PR names and GitHub push remotes", () => {
  for (
    const args of [
      "1318",
      "web-jam-tools#1318",
      `${targetRepo}#1318`,
      "https://github.com/WebJamApps/web-jam-tools/pull/1318 also run checks",
    ]
  ) {
    assertEquals(parseFixPrReference(args, targetRepo), { repo: targetRepo, number: 1318 });
  }
  for (
    const args of ["", "0", "-1", "9007199254740993", "please fix 1318", "1318suffix", "foo#0"]
  ) {
    assertEquals(parseFixPrReference(args, targetRepo), null);
  }
  for (
    const remote of [
      "https://github.com/WebJamApps/web-jam-tools.git",
      "git@github.com:WebJamApps/web-jam-tools.git",
      "ssh://git@github.com/WebJamApps/web-jam-tools",
    ]
  ) {
    assertEquals(githubRepository(remote), targetRepo);
  }
  for (
    const remote of [
      "https://other.host/WebJamApps/web-jam-tools.git",
      "https://user:password@github.com/WebJamApps/web-jam-tools.git",
      "/tmp/origin.git",
      `https://github.com/${targetRepo}.git\nhttps://github.com/${targetRepo}.git`,
    ]
  ) {
    assertEquals(githubRepository(remote), null);
  }
});

Deno.test("typed call ignores agent text and keeps plain replies, but a new skill ends it", () => {
  const human = (text: string) => ({
    type: "user",
    origin: { kind: "human" },
    message: { role: "user", content: text },
  });
  const ctx = {
    entries: [human(fixCall.text), human("also bump the version")],
    ownConversationId: "session",
    isSubagentInvocation: false,
  };
  const agentEntries = [
    { type: "assistant", message: { role: "assistant", content: "/pr-review" } },
    { type: "user", isMeta: true, message: { role: "user", content: "/pr-review" } },
    { ...human("/pr-review"), origin: { kind: "task-notification" } },
    { ...human("/pr-review"), isSidechain: true },
    { type: "user", message: { role: "user", content: "/pr-review" } },
  ];
  for (const entry of agentEntries) {
    assertEquals(latestTypedSkillCall({ ...ctx, entries: [...ctx.entries, entry] }), fixCall);
  }
  assertEquals(
    latestTypedSkillCall({ ...ctx, entries: [...ctx.entries, human("/pr-review")] })?.name,
    "pr-review",
  );
  assertEquals(latestTypedSkillCall({ ...ctx, isSubagentInvocation: true }), null);
  assertEquals(latestTypedSkillCall({ ...ctx, ownConversationId: null }), null);
  assertEquals(
    latestTypedSkillCall({
      ...ctx,
      entries: [human(
        "<command-message>fix-pr</command-message><command-name>/fix-pr</command-name>" +
          "<command-args>web-jam-tools#1318</command-args>",
      )],
    })?.arguments,
    fixCall.arguments,
  );
});

Deno.test("active fix requires a comment and preserves every forbidden push form", () => {
  for (const args of [[], ["--force-with-lease"]]) {
    const result = evaluatePush(args, "probe-branch", activeFix);
    assertEquals(result.rule, "missing-fix-comment");
    assertStringIncludes(result.reason, "--fix-comment");
  }
  for (
    const args of [["--fix-comment", "c.md"], ["--force-with-lease", "--fix-comment", "c.md"], [
      "--fix-comment",
      "c.md",
      "--force-with-lease",
    ]]
  ) {
    assertEquals(evaluatePush(args, "probe-branch", activeFix).outcome, "allowed");
    assertEquals(evaluatePush(args, "probe-branch").rule, "fix-comment-outside-run");
  }
  for (
    const args of [
      ["--fix-comment"],
      ["--fix-comment", ""],
      ["--fix-comment", "--force-with-lease"],
      ["--fix-comment", "c.md", "--fix-comment", "d.md"],
      ["--force-with-lease", "--force-with-lease"],
    ]
  ) {
    assertEquals(evaluatePush(args, "probe-branch", activeFix).outcome, "refused");
  }
  for (const flag of ["--force", "-f", "--delete", "-d", ":probe", "--mirror", "--prune"]) {
    assertEquals(
      evaluatePush([flag, "--fix-comment", "c.md"], "probe-branch", activeFix).outcome,
      "refused",
    );
  }
  for (const branch of ["main", "dev", "+dev", null]) {
    assertEquals(
      evaluatePush(["--force-with-lease", "--fix-comment", "c.md"], branch, activeFix).outcome ===
        "allowed",
      false,
    );
  }
});

Deno.test("fix run binds state, number, branch and repository including fork refusal", () => {
  for (
    const changes of [
      { state: "UNKNOWN" },
      { number: 1322 },
      { headRefName: "another-branch" },
      { isCrossRepository: true },
      { headRepository: null },
      { headRepository: { nameWithOwner: "other/web-jam-tools" } },
    ]
  ) {
    assertEquals(
      checkFixRun(fixCall, targetRepo, "probe-branch", { ...targetPr, ...changes }).kind,
      "refused",
    );
  }
  assertEquals(
    checkFixRun(fixCall, "WebJamApps/JaMmusic", "probe-branch", targetPr).kind,
    "refused",
  );
  assertEquals(checkFixRun(fixCall, targetRepo, "probe-branch", null).kind, "none");
});

Deno.test("resolution failure never grants a fix run or falls back to another typed session", async () => {
  const deps = {
    readSkillCall: () => Promise.resolve(fixCall),
    runGit: includedGit,
    lookupPullRequest: () => Promise.resolve(targetPr),
  };
  assertEquals(await resolveFixRun("probe-branch", undefined, deps), activeFix);
  for (
    const failed of [
      { readSkillCall: () => Promise.reject(new Error("record unavailable")) },
      { runGit: () => Promise.reject(new Error("git unavailable")) },
      { runGit: () => Promise.resolve({ code: 1, stdout: "" }) },
      { lookupPullRequest: () => Promise.reject(new Error("GitHub unavailable")) },
      { lookupPullRequest: () => Promise.resolve(null) },
    ]
  ) {
    assertEquals(await resolveFixRun("probe-branch", undefined, { ...deps, ...failed }), {
      kind: "none",
    });
  }
  let spawned = false;
  const code = await runPush(["--force-with-lease", "--fix-comment", "c.md"], undefined, {
    branch: "probe-branch",
    ...deps,
    prepareComment: () => Promise.resolve(),
    postComment: () => Promise.resolve(0),
    confirmForce: (target) => {
      assertStringIncludes(target, targetRepo + " PR #1318");
      assertStringIncludes(target, "to 'origin/probe-branch'");
      return true;
    },
    spawnPush: (args) => {
      assertEquals(args.at(-1), "refs/heads/probe-branch:refs/heads/probe-branch");
      spawned = true;
      return Promise.resolve(0);
    },
  });
  assertEquals(code, 0);
  assertEquals(spawned, true);
});

Deno.test("resolveFixRun looks up the named repository before enforcing an open run's scope", async () => {
  const checkoutRepo = "WebJamApps/JaMmusic";
  for (const [state, kind] of [["OPEN", "refused"], ["MERGED", "none"], ["CLOSED", "none"]]) {
    const lookups: PullRequestRef[] = [];
    const result = await resolveFixRun("probe-branch", undefined, {
      readSkillCall: () => Promise.resolve(fixCall),
      runGit: () => Promise.resolve({ code: 0, stdout: `https://github.com/${checkoutRepo}.git` }),
      lookupPullRequest: (ref) => {
        lookups.push(ref);
        return Promise.resolve({ ...targetPr, state });
      },
    });
    assertEquals(lookups, [{ repo: targetRepo, number: targetPr.number }]);
    assertEquals(result.kind, kind, state);
  }
});

// --- CircleCI build and job links in a typed fix-pr call (web-jam-tools#1920) ---

const CIRCLE_WF = "b42fe7f4-6da1-4ef9-9375-ec142b60a3af";
const CIRCLE_JOB = "110ce2eb-8f67-4d16-98d7-cbde1e29a323";

function circleDeps(
  args: string,
  build: Record<string, unknown> | "fail",
  fetched: string[] = [],
) {
  return {
    readSkillCall: () =>
      Promise.resolve({ name: "fix-pr", arguments: args, text: "/fix-pr " + args }),
    runGit: () => Promise.resolve({ code: 0, stdout: `https://github.com/${targetRepo}.git` }),
    lookupPullRequest: (ref: PullRequestRef) =>
      Promise.resolve(ref.number === 1318 ? targetPr : null),
    targetResolver: {
      circleToken: null,
      fetch: ((input: string | URL | Request) => {
        const url = String(input);
        fetched.push(url);
        if (build === "fail") return Promise.reject(new TypeError("network down"));
        if (url.includes("/api/v2/")) {
          return Promise.resolve(Response.json({
            items: [{ id: CIRCLE_JOB, job_number: 2856, project_slug: `gh/${targetRepo}` }],
          }));
        }
        return Promise.resolve(Response.json(build));
      }) as typeof fetch,
      runGh: (ghArgs: string[]) =>
        Promise.resolve({
          code: 0,
          stdout: JSON.stringify(ghArgs[1] === "view" ? targetPr : [targetPr]),
        }),
    },
  };
}

const build2856 = {
  username: "WebJamApps",
  reponame: "web-jam-tools",
  branch: "probe-branch",
  pull_requests: [{ url: `https://github.com/${targetRepo}/pull/1318` }],
  workflows: { workflow_id: CIRCLE_WF, job_id: CIRCLE_JOB },
};

Deno.test("push: a typed CircleCI build or job link resolves to its open pull request's fix run", async () => {
  for (
    const link of [
      `for https://circleci.com/gh/${targetRepo}/2856, wait for CI`,
      `https://app.circleci.com/workflow/${CIRCLE_WF}/job/${CIRCLE_JOB}`,
      `https://app.circleci.com/pipelines/gh/${targetRepo}/2779/details?workflowId=${CIRCLE_WF}&job=${CIRCLE_JOB}&buildNumber=2856`,
    ]
  ) {
    const fetched: string[] = [];
    const run = await resolveFixRun("fix-pr/1318", undefined, circleDeps(link, build2856, fetched));
    assertEquals(run, {
      kind: "active",
      pullRequest: { repo: targetRepo, number: 1318 },
      headRefName: "probe-branch",
    }, link);
    assertEquals(fetched.every((url) => url.startsWith("https://circleci.com/api/")), true);
  }

  let refspec = "";
  const code = await runPush(["--force-with-lease", "--fix-comment", "c.md"], undefined, {
    branch: "fix-pr/1318",
    ...circleDeps(`https://circleci.com/gh/${targetRepo}/2856`, build2856),
    runGit: includedGit,
    prepareComment: () => Promise.resolve(),
    postComment: () => Promise.resolve(0),
    confirmForce: (target) => {
      assertStringIncludes(
        target,
        targetRepo + " PR #1318 from local 'fix-pr/1318' to 'origin/probe-branch'",
      );
      return true;
    },
    spawnPush: (args) => {
      refspec = args.at(-1)!;
      return Promise.resolve(0);
    },
  });
  assertEquals(code, 0);
  assertEquals(refspec, "refs/heads/fix-pr/1318:refs/heads/probe-branch");
});

Deno.test("push: a dev build link is refused and an unresolvable link grants no fix run", async () => {
  const link = `https://circleci.com/gh/${targetRepo}/2853`;
  const dev = await resolveFixRun(
    "probe-branch",
    undefined,
    circleDeps(link, { ...build2856, branch: "dev", pull_requests: [] }),
  );
  assertEquals(dev.kind, "refused");
  for (const build of ["fail" as const, { ...build2856, pull_requests: [], branch: "gone" }]) {
    const deps = circleDeps(link, build);
    deps.targetResolver.runGh = () => Promise.resolve({ code: 0, stdout: "[]" });
    assertEquals(await resolveFixRun("probe-branch", undefined, deps), { kind: "none" });
    // With no fix run, the fix comment and the throwaway branch are both refused.
    const pushes: string[][] = [];
    const spawnPush = (args: string[]) => {
      pushes.push(args);
      return Promise.resolve(0);
    };
    assertEquals(
      await runPush(["--fix-comment", "c.md"], undefined, {
        branch: "probe-branch",
        ...deps,
        spawnPush,
      }),
      1,
    );
    assertEquals(await runPush([], undefined, { branch: "fix-pr/1318", ...deps, spawnPush }), 1);
    assertEquals(pushes, []);
  }
  // Two targets in one call refuse before any lookup.
  const fetched: string[] = [];
  const both = await resolveFixRun(
    "probe-branch",
    undefined,
    circleDeps(`web-jam-tools#1318 ${link}`, build2856, fetched),
  );
  assertEquals(both, {
    kind: "refused",
    reason: "the typed fix-pr call names more than one pull request",
  });
  assertEquals(fetched, []);
});

Deno.test("deno.json grants push and fix-pr:resolve-target CircleCI's host and token only", async () => {
  const tasks = JSON.parse(await Deno.readTextFile(SHARED_CONFIG_PATH)).tasks;
  assertStringIncludes(tasks.push, "--allow-net=circleci.com ");
  assertStringIncludes(tasks.push, ",CIRCLECI_TOKEN ");
  // Read-only: CircleCI's host, gh and git, the session variables, and the session stores and delivery list only.
  assertEquals(
    tasks["fix-pr:resolve-target"],
    "bash -c 'exec deno run --allow-net=circleci.com --allow-run=gh,git " +
      "--allow-env=CIRCLECI_TOKEN,CODEX_THREAD_ID,CODEX_HOME,HOME,USERPROFILE,CLAUDE_CODE_SESSION_ID," +
      "AGY_HOOK_RECORD_PATH,AGY_CONVERSATION_ID,AGY_MODEL_NAME,AGY_TRANSCRIPT_PATH,WJT_SURFACE,WJT_UNATTENDED " +
      '--allow-read="$HOME/.claude/state/agent-messages","$HOME/.claude/projects","${CODEX_HOME:-$HOME/.codex}/sessions",' +
      '"$HOME/.gemini/antigravity-cli/brain","${AGY_HOOK_RECORD_PATH:-/tmp/agy-hook-invocations.jsonl}" ' +
      'scripts/resolve-fix-pr-target.ts "$@"\' fix-pr-resolve-target',
  );
  for (const broad of ["--allow-write", "--allow-all", " -A ", "--allow-read ", "--allow-env "]) {
    assertEquals(tasks["fix-pr:resolve-target"].includes(broad), false, broad);
  }
});

async function runResolveTarget(
  args: string[],
  fixtureEnv: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["task", "-q", "--config", SHARED_CONFIG_PATH, "fix-pr:resolve-target", ...args],
    env: {
      ...CLEARED_SESSION_ENV,
      WJT_SURFACE: "",
      ...fixtureEnv,
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

const fixtureThread = "12345678-1234-5678-abcd-123456789abc";
type Surface = "claude" | "agy" | "codex";

async function createFixFixture(surface: Surface) {
  const fixture = await createFixtureRepo();
  const userHome = `${fixture.tempDir}/home`;
  const toolsDir = `${fixture.tempDir}/bin`;
  emptyHistory(userHome);
  const codexHome = `${userHome}/.codex`;
  const sessionPath = surface === "codex"
    ? `${codexHome}/sessions/rollout-${fixtureThread}.jsonl`
    : surface === "claude"
    ? `${userHome}/.claude/projects/probe/${fixtureThread}.jsonl`
    : `${userHome}/.gemini/antigravity-cli/brain/${fixtureThread}/.system_generated/logs/transcript_full.jsonl`;
  await Deno.mkdir(sessionPath.slice(0, sessionPath.lastIndexOf("/")), { recursive: true });
  await Deno.mkdir(toolsDir);
  const realGit = (Deno.env.get("PATH") ?? "").split(":").map((dir) => `${dir}/git`).find(
    (path) => {
      try {
        return Deno.statSync(path).isFile;
      } catch {
        return false;
      }
    },
  );
  if (!realGit) throw new Error("git not found for local fixture");
  const quotedGit = `'${realGit.replaceAll("'", "'\\''")}'`;
  // Only repository discovery is stubbed; the push itself goes to the fixture's real bare origin.
  await Deno.writeTextFile(
    `${toolsDir}/git`,
    '#!/bin/sh\nif [ "$1" = remote ] && [ "$2" = get-url ]; then\n' +
      '  printf "%s\\n" "$PUSH_TEST_REMOTE"\n  exit 0\nfi\n' + `exec ${quotedGit} "$@"\n`,
  );
  await Deno.writeTextFile(
    `${toolsDir}/gh`,
    '#!/bin/sh\nif [ "$1" = pr ] && [ "$2" = comment ]; then\n' +
      '  printf "post\\n" >> "$PUSH_TEST_TRACE"\n' +
      '  while [ "$#" -gt 0 ]; do\n' +
      '    if [ "$1" = --body-file ]; then cat "$2" > "$PUSH_TEST_COMMENT_OUTPUT"; break; fi\n' +
      '    if [ "$1" = --body ]; then printf "%s" "$2" > "$PUSH_TEST_COMMENT_OUTPUT"; break; fi\n' +
      "    shift\n  done\n" +
      '  if [ "$PUSH_TEST_POST_EXIT" != 0 ]; then echo "comment unavailable" >&2; fi\n' +
      '  exit "$PUSH_TEST_POST_EXIT"\nfi\n' +
      'printf "%s\\n" "$PUSH_TEST_PR"\nexit "${PUSH_TEST_GH_EXIT:-0}"\n',
  );
  await Deno.chmod(`${toolsDir}/git`, 0o755);
  await Deno.chmod(`${toolsDir}/gh`, 0o755);
  const recordPath = `${fixture.tempDir}/agy-record.jsonl`;
  const identityPath = `${identityDirForRecordPath(recordPath)}/${fixtureThread}.json`;
  const expectedUid = (await Deno.lstat(fixture.tempDir)).uid;
  const shellEnv = {
    HOME: userHome,
    CODEX_HOME: codexHome,
    CODEX_THREAD_ID: surface === "codex" ? fixtureThread : "",
    CLAUDE_CODE_SESSION_ID: surface === "claude" ? fixtureThread : "",
    AGY_HOOK_RECORD_PATH: recordPath,
    AGY_CONVERSATION_ID: surface === "agy" ? fixtureThread : "",
    AGY_MODEL_NAME: surface === "agy" ? "gemini-4-hydrogen-high" : "",
    AGY_TRANSCRIPT_PATH: surface === "agy" ? sessionPath : "",
    WJT_SURFACE: surface,
    PATH: `${toolsDir}:${Deno.env.get("PATH") ?? ""}`,
    PUSH_TEST_REMOTE: `https://github.com/${targetRepo}.git`,
    PUSH_TEST_PR: JSON.stringify(targetPr),
    PUSH_TEST_GH_EXIT: "0",
    PUSH_TEST_POST_EXIT: "0",
    PUSH_TEST_TRACE: `${fixture.tempDir}/post-trace`,
    PUSH_TEST_COMMENT_OUTPUT: `${fixture.tempDir}/posted-comment.md`,
    FORCED_PR_AUTHOR: "",
  };
  const writeSession = async (texts: string[], helper = false, damaged = false) => {
    const records = surface === "codex"
      ? [
        {
          type: "session_meta",
          timestamp: "2026-10-13T00:00:00Z",
          payload: {
            id: fixtureThread,
            source: helper ? "exec" : "cli",
            originator: helper ? "codex_exec" : "codex-tui",
            thread_source: "user",
            parent_thread_id: null,
          },
        },
        { type: "turn_context", payload: { model: "gpt-6-luna" } },
        ...texts.map((text) => ({
          type: "response_item",
          timestamp: "2026-10-13T01:00:00Z",
          payload: {
            type: "message",
            role: "user",
            ...codexFields(),
            content: [{ type: "input_text", text }],
          },
        })),
      ]
      : surface === "claude"
      ? [
        ...texts.map((text) => ({
          type: "user",
          timestamp: "2026-10-13T01:00:00Z",
          origin: { kind: "human" },
          isSidechain: helper,
          message: { role: "user", content: text },
        })),
        { type: "assistant", message: { role: "assistant", model: "claude-opus-5-5" } },
      ]
      : texts.map((text, step_index) => ({
        type: "USER_INPUT",
        created_at: "2026-10-13T01:00:00Z",
        timestamp: "2026-10-13T01:00:00Z",
        source: "USER_EXPLICIT",
        step_index,
        content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
      }));
    await Deno.writeTextFile(
      sessionPath,
      (surface === "claude" ? claudeRows(fixtureThread, records) : records).map((record) =>
        JSON.stringify(record)
      ).join("\n") + "\n" + (damaged ? "{torn" : ""),
    );
    if (surface === "agy") {
      await Deno.writeTextFile(
        recordPath,
        JSON.stringify({
          conversationId: fixtureThread,
          transcriptPath: sessionPath,
          modelName: "gemini-4-hydrogen-high",
        }) + "\n",
      );
      const published = await publishAgyIdentity(
        {
          conversationId: fixtureThread,
          transcriptPath: sessionPath,
          modelName: "gemini-4-hydrogen-high",
        },
        {
          recordPath,
          ...(expectedUid !== null ? { expectedUid } : {}),
        },
      );
      if (!published.ok) {
        throw new Error(`Failed to publish agy fixture identity: ${published.reason}`);
      }
      const parent = `${userHome}/.gemini/antigravity-cli/brain/parent/.system_generated/subagents`;
      await Deno.mkdir(parent, { recursive: true });
      const childFile = `${parent}/${fixtureThread}.json`;
      if (helper) await Deno.writeTextFile(childFile, "{}");
      else {try {
          await Deno.remove(childFile);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }}
    }
  };
  await Deno.writeTextFile(
    `${fixture.repoDir}/c.md`,
    "Fixed formatting.\n\n🤖 Fixed by Codex — GPT\n",
  );
  return { ...fixture, shellEnv, writeSession, sessionPath, recordPath, identityPath };
}

for (const surface of ["claude", "agy", "codex"] as const) {
  Deno.test(`${surface}: real Deno task preserves standalone confirmation even in a verified fix run`, async () => {
    const fixture = await createFixFixture(surface);
    try {
      await fixture.git(["push", "-q", "-u", "origin", "probe-branch"]);
      await Deno.writeTextFile(`${fixture.repoDir}/file.txt`, "rebased probe\n");
      await fixture.git(["commit", "-qam", "changed probe"]);
      // Keep this history fast-forwardable for the ordinary push cases.
      const forceArgs = ["--force-with-lease", "--fix-comment", "c.md"];
      const cases = [
        { texts: [fixCall.text], args: forceArgs, rule: "force-with-lease-confirmation" },
        {
          texts: ["/fix-pr https://github.com/WebJamApps/web-jam-tools/pull/1318"],
          args: forceArgs,
          rule: "force-with-lease-confirmation",
        },
        { texts: ["/fix-pr 1318"], args: forceArgs, rule: "force-with-lease-confirmation" },
        {
          texts: [fixCall.text, "also bump the version"],
          args: forceArgs,
          rule: "force-with-lease-confirmation",
        },
        { texts: [fixCall.text], args: ["--fix-comment", "c.md"], ok: true },
        { texts: [fixCall.text], args: ["--force-with-lease"], rule: "missing-fix-comment" },
        { texts: [fixCall.text], args: [], rule: "missing-fix-comment" },
        { texts: [fixCall.text, "/pr-review"], args: forceArgs, rule: "fix-comment-outside-run" },
        {
          texts: [fixCall.text, "/fix-pr web-jam-tools#1322"],
          args: forceArgs,
          rule: "fix-run-mismatch",
        },
        { texts: ["/fix-pr JaMmusic#1318"], args: forceArgs, rule: "fix-run-mismatch" },
        {
          texts: ["/work-issue web-jam-tools#1317"],
          args: ["--force-with-lease"],
          rule: "force-with-lease-confirmation",
        },
        {
          texts: ["/work-issue web-jam-tools#1317"],
          args: ["--fix-comment", "c.md"],
          rule: "fix-comment-outside-run",
        },
        { texts: [fixCall.text], args: forceArgs, helper: true, rule: "fix-comment-outside-run" },
        {
          texts: [fixCall.text],
          args: ["--force-with-lease"],
          helper: true,
          rule: "force-with-lease-confirmation",
        },
        { texts: [fixCall.text], args: forceArgs, damaged: true, rule: "fix-comment-outside-run" },
        ...["CLOSED", "MERGED"].flatMap((state) =>
          [targetRepo, "WebJamApps/JaMmusic"].flatMap((repo) => {
            const endedRun = {
              texts: [`/fix-pr https://github.com/${repo}/pull/${targetPr.number}`],
              pr: { ...targetPr, state, headRepository: { nameWithOwner: repo } },
            };
            return [
              { ...endedRun, args: [], ok: true },
              { ...endedRun, args: forceArgs, rule: "fix-comment-outside-run" },
              { ...endedRun, args: ["--force-with-lease"], rule: "force-with-lease-confirmation" },
            ];
          })
        ),
        {
          texts: [fixCall.text],
          args: forceArgs,
          pr: { ...targetPr, headRefName: "other" },
          rule: "fix-run-mismatch",
        },
        {
          texts: [fixCall.text],
          args: forceArgs,
          pr: { ...targetPr, isCrossRepository: true },
          rule: "fix-run-mismatch",
        },
        {
          texts: [fixCall.text],
          args: ["--force-with-lease"],
          ghExit: "1",
          rule: "force-with-lease-confirmation",
        },
        {
          texts: [fixCall.text],
          args: forceArgs,
          unattended: "1",
          rule: "fix-comment-outside-run",
        },
        ...["--force", "--delete", ":probe"].map((flag) => ({
          texts: [fixCall.text],
          args: [flag, "--fix-comment", "c.md"],
          rule: flag === "--force"
            ? "plain-force"
            : flag === "--delete"
            ? "branch-deletion"
            : "colon-refspec",
        })),
      ];
      let caseIndex = 0;
      for (const item of cases) {
        caseIndex++;
        await fixture.writeSession(
          item.texts,
          "helper" in item && item.helper,
          "damaged" in item && item.damaged,
        );
        if ("ok" in item && item.ok) {
          await Deno.writeTextFile(`${fixture.repoDir}/file.txt`, `case ${caseIndex}\n`);
          await fixture.git(["commit", "-qam", `case ${caseIndex}`]);
        }
        const before = await fixture.git(["ls-remote", "origin"]);
        const result = await runDenoTaskPush(item.args, fixture.repoDir, true, {
          ...fixture.shellEnv,
          PUSH_TEST_PR: JSON.stringify("pr" in item ? item.pr : targetPr),
          PUSH_TEST_GH_EXIT: "ghExit" in item ? item.ghExit ?? "0" : "0",
          WJT_UNATTENDED: "unattended" in item ? item.unattended ?? "" : "",
        });
        const allowed = "ok" in item && item.ok;
        assertEquals(result.code, allowed ? 0 : 1, `case ${caseIndex}: ${result.stderr}`);
        if (allowed) {
          assertEquals(result.stderr.includes("Force-push feature branch"), false);
          const remote = await fixture.git(["ls-remote", "origin", "refs/heads/probe-branch"]);
          assertEquals(remote.split(/\s+/)[0], await fixture.git(["rev-parse", "HEAD"]));
        } else {
          assertStringIncludes(result.stderr, `Refused (${"rule" in item ? item.rule : ""})`);
          assertEquals(await fixture.git(["ls-remote", "origin"]), before);
        }
      }
      if (surface === "codex") {
        await fixture.writeSession(["$fix-pr web-jam-tools#1318", "yes"]);
        assertEquals(
          (await runDenoTaskPush(forceArgs, fixture.repoDir, true, fixture.shellEnv)).code,
          1,
        );
      }
    } finally {
      await fixture.cleanup();
    }
  });
}

for (const surface of ["claude", "agy", "codex"] as const) {
  Deno.test(`${surface}: real fix-pr:resolve-target --from-session verifies the typed call read-only`, async () => {
    const fixture = await createFixFixture(surface);
    try {
      const args = ["--from-session", "--repo-dir", fixture.repoDir];
      const resolved = { repo: targetRepo, number: 1318, branch: "probe-branch", build: null };
      const cases: {
        texts: string[];
        ok?: boolean;
        reason?: string;
        helper?: boolean;
        damaged?: boolean;
        pr?: PullRequestState;
        ghExit?: string;
        unattended?: string;
      }[] = [
        { texts: [fixCall.text], ok: true },
        { texts: ["/fix-pr 1318, bump version"], ok: true },
        { texts: [fixCall.text, "also bump the version"], ok: true },
        { texts: [fixCall.text, "/pr-review"], reason: "'pr-review', not fix-pr" },
        { texts: ["/fix-pr JaMmusic#1318"], reason: "not this checkout's" },
        {
          texts: ["/fix-pr web-jam-tools#1318 and web-jam-tools#1322"],
          reason: "more than one pull request",
        },
        { texts: [fixCall.text], helper: true, reason: "helper's turn" },
        { texts: [fixCall.text], damaged: true, reason: "unreadable" },
        { texts: [fixCall.text], pr: { ...targetPr, state: "MERGED" }, reason: "is MERGED" },
        { texts: [fixCall.text], pr: { ...targetPr, isCrossRepository: true }, reason: "fork" },
        { texts: [fixCall.text], pr: { ...targetPr, headRefName: "dev" }, reason: "protected" },
        { texts: [fixCall.text], ghExit: "1", reason: "GitHub could not be read" },
        { texts: [fixCall.text], unattended: "1", reason: "unattended" },
      ];
      for (const item of cases) {
        await fixture.writeSession(item.texts, item.helper ?? false, item.damaged ?? false);
        const result = await runResolveTarget(args, {
          ...fixture.shellEnv,
          PUSH_TEST_PR: JSON.stringify(item.pr ?? targetPr),
          PUSH_TEST_GH_EXIT: item.ghExit ?? "0",
          WJT_UNATTENDED: item.unattended ?? "",
        });
        const label = `${surface} ${JSON.stringify(item)}: ${result.stderr}`;
        if (item.ok) {
          assertEquals(result.code, 0, label);
          assertEquals(JSON.parse(result.stdout), resolved, label);
        } else {
          assertEquals(result.code, 1, label);
          assertEquals(result.stdout, "", label);
          assertStringIncludes(result.stderr, `Refused: `, label);
          assertStringIncludes(result.stderr, item.reason ?? "", label);
        }
      }
      // Without --repo-dir the task reads no checkout, although `deno task --config` runs it with
      // web-jam-tools as its working directory: a target in another repository resolves there,
      // and a bare number is refused for want of a checkout instead of landing on web-jam-tools.
      const otherRepo = "WebJamApps/JaMmusic";
      await fixture.writeSession([`/fix-pr ${otherRepo}#1318`]);
      const elsewhere = await runResolveTarget(["--from-session"], {
        ...fixture.shellEnv,
        PUSH_TEST_PR: JSON.stringify({ ...targetPr, headRepository: { nameWithOwner: otherRepo } }),
        PUSH_TEST_GH_EXIT: "0",
      });
      assertEquals(elsewhere.code, 0, `${surface}: ${elsewhere.stderr}`);
      assertEquals(JSON.parse(elsewhere.stdout), { ...resolved, repo: otherRepo });
      await fixture.writeSession(["/fix-pr 1318"]);
      const bare = await runResolveTarget(["--from-session"], {
        ...fixture.shellEnv,
        PUSH_TEST_PR: JSON.stringify(targetPr),
        PUSH_TEST_GH_EXIT: "0",
      });
      assertEquals(bare.code, 1, `${surface}: ${bare.stdout}`);
      assertStringIncludes(bare.stderr, "a bare pull request number needs a checkout");

      // Unable to determine: no session named in the environment refuses (fail closed).
      await fixture.writeSession([fixCall.text]);
      const unnamed = await runResolveTarget(args, {
        ...fixture.shellEnv,
        CODEX_THREAD_ID: "",
        CLAUDE_CODE_SESSION_ID: "",
        AGY_CONVERSATION_ID: "",
        AGY_TRANSCRIPT_PATH: "",
      });
      assertEquals(unnamed.code, 1);
      assertStringIncludes(unnamed.stderr, "no session is named");
    } finally {
      await fixture.cleanup();
    }
  });
}

Deno.test("agy: fix-pr:resolve-target cannot read a transcript outside its scoped session stores", async () => {
  const fixture = await createFixFixture("agy");
  try {
    await fixture.writeSession([fixCall.text]);
    // The same transcript and subagent layout, under a brain directory outside the scoped reads.
    const outsideBrain = `${fixture.tempDir}/outside/brain`;
    const transcript = `${outsideBrain}/${fixture.sessionPath.split("/brain/")[1]}`;
    await Deno.mkdir(transcript.slice(0, transcript.lastIndexOf("/")), { recursive: true });
    await Deno.mkdir(`${outsideBrain}/parent/.system_generated/subagents`, { recursive: true });
    await Deno.copyFile(fixture.sessionPath, transcript);
    const record = JSON.parse((await Deno.readTextFile(fixture.recordPath)).trim());
    await Deno.writeTextFile(
      fixture.recordPath,
      JSON.stringify({ ...record, transcriptPath: transcript }) + "\n",
    );
    const env = { ...fixture.shellEnv, AGY_TRANSCRIPT_PATH: transcript };
    // With unrestricted reads the call is there to find; the task's scoped reads cannot reach it.
    const call = await readTypedSkillCall((name) => (env as Record<string, string>)[name]);
    assertEquals(call?.name, "fix-pr");
    const result = await runResolveTarget(["--from-session", "--repo-dir", fixture.repoDir], env);
    assertEquals(result.code, 1, result.stderr);
    assertStringIncludes(result.stderr, "Refused: no typed skill call could be read");
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("web-jam-tools#1916: closed 13-row case list for fix-pr/<number> throwaway branch and outside-run refusal", async () => {
  const pr1907Call = {
    name: "fix-pr",
    arguments: "web-jam-tools#1907",
    text: "/fix-pr web-jam-tools#1907",
  };
  const pr1908Call = {
    name: "fix-pr",
    arguments: "web-jam-tools#1908",
    text: "/fix-pr web-jam-tools#1908",
  };
  const pr1907: PullRequestState = {
    number: 1907,
    state: "OPEN",
    headRefName: "agy/1894-fix",
    headRepository: { nameWithOwner: targetRepo },
    isCrossRepository: false,
  };
  const pr1908: PullRequestState = {
    number: 1908,
    state: "OPEN",
    headRefName: "agy/1895-other",
    headRepository: { nameWithOwner: targetRepo },
    isCrossRepository: false,
  };
  const baseDeps = (
    call: typeof pr1907Call | null,
    pr: PullRequestState | null,
  ) => ({
    readSkillCall: () => Promise.resolve(call),
    runGit: includedGit,
    lookupPullRequest: () => Promise.resolve(pr),
    prepareComment: () => Promise.resolve(),
    postComment: () => Promise.resolve(0),
    confirmForce: () => true,
  });

  const args = ["--fix-comment", "/tmp/c.md", "--force-with-lease"];
  for (const branch of ["fix-pr/1907", pr1907.headRefName]) {
    const events: string[] = [];
    const attempt = (answer: boolean | Error, flags = args) =>
      runPush(flags, undefined, {
        ...baseDeps(pr1907Call, pr1907),
        branch,
        prepareComment: () => {
          events.push("prepare");
          return Promise.resolve();
        },
        confirmForce: (target) => {
          events.push(target);
          if (answer instanceof Error) throw answer;
          return answer;
        },
        spawnPush: () => {
          events.push("push");
          return Promise.resolve(0);
        },
        postComment: () => {
          events.push("post");
          return Promise.resolve(0);
        },
      });
    const target = targetRepo + " PR #1907 from local '" + branch + "' to 'origin/agy/1894-fix'";
    for (const answer of [false, new Error("no terminal"), true, false]) {
      events.length = 0;
      assertEquals(await attempt(answer), answer === true ? 0 : 1);
      assertEquals(events, ["prepare", target, ...(answer === true ? ["push", "post"] : [])]);
    }
    events.length = 0;
    assertEquals(await attempt(false, args.slice(0, 2)), 0);
    assertEquals(events, ["prepare", "push", "post"]);
    for (
      const partial of [["--director-run"], ["--handoff", "unknown"], [
        "--director-run",
        "wrong",
        "--assignment",
        "bad",
      ]]
    ) {
      events.length = 0;
      assertEquals(await attempt(true, [...args, ...partial]), 1);
      assertEquals(events, []);
    }
  }

  // Row 1: fix-pr/1907 + active PR 1907 + --fix-comment + --force-with-lease -> pushes cross-branch refspec
  let seenArgs: string[] = [];
  assertEquals(
    await runPush(["--fix-comment", "/tmp/c.md", "--force-with-lease"], undefined, {
      ...baseDeps(pr1907Call, pr1907),
      branch: "fix-pr/1907",
      spawnPush: (args) => {
        seenArgs = args;
        return Promise.resolve(0);
      },
    }),
    0,
  );
  assertEquals(seenArgs, [
    "push",
    "origin",
    `--force-with-lease=refs/heads/agy/1894-fix:${fixtureCommit}`,
    "refs/heads/fix-pr/1907:refs/heads/agy/1894-fix",
  ]);

  // Row 2: fix-pr/1907 + active PR 1907 + --fix-comment -> pushes cross-branch refspec without force-with-lease
  seenArgs = [];
  assertEquals(
    await runPush(["--fix-comment", "/tmp/c.md"], undefined, {
      ...baseDeps(pr1907Call, pr1907),
      branch: "fix-pr/1907",
      spawnPush: (args) => {
        seenArgs = args;
        return Promise.resolve(0);
      },
    }),
    0,
  );
  assertEquals(seenArgs, [
    "push",
    "origin",
    "refs/heads/fix-pr/1907:refs/heads/agy/1894-fix",
  ]);

  // Row 3: agy/1894-fix + active PR 1907 + --fix-comment + --force-with-lease -> pushes same-branch refspec
  seenArgs = [];
  assertEquals(
    await runPush(["--fix-comment", "/tmp/c.md", "--force-with-lease"], undefined, {
      ...baseDeps(pr1907Call, pr1907),
      branch: "agy/1894-fix",
      spawnPush: (args) => {
        seenArgs = args;
        return Promise.resolve(0);
      },
    }),
    0,
  );
  assertEquals(seenArgs, [
    "push",
    "-u",
    "origin",
    `--force-with-lease=refs/heads/agy/1894-fix:${fixtureCommit}`,
    "refs/heads/agy/1894-fix:refs/heads/agy/1894-fix",
  ]);

  // Row 4: fix-pr/1907 + active PR 1907 + (none) -> Refused (missing-fix-comment)
  const fixRun1907 = checkFixRun(pr1907Call, targetRepo, "fix-pr/1907", pr1907);
  assertEquals(fixRun1907, {
    kind: "active",
    pullRequest: { repo: targetRepo, number: 1907 },
    headRefName: "agy/1894-fix",
  });
  assertEquals(evaluatePush([], "fix-pr/1907", fixRun1907).rule, "missing-fix-comment");

  // Row 5: fix-pr/1907 + active PR 1908 -> Refused (fix-run-mismatch)
  const fixRun1908Mismatch = checkFixRun(pr1908Call, targetRepo, "fix-pr/1907", pr1908);
  assertEquals(fixRun1908Mismatch.kind, "refused");
  assertEquals(
    evaluatePush(["--fix-comment", "/tmp/c.md"], "fix-pr/1907", fixRun1908Mismatch).rule,
    "fix-run-mismatch",
  );

  // Row 6: fix-pr/1907 + active PR 1907 whose headRefName is dev or main -> Refused
  for (const protectedHead of ["dev", "main"]) {
    const protectedFix = checkFixRun(pr1907Call, targetRepo, "fix-pr/1907", {
      ...pr1907,
      headRefName: protectedHead,
    });
    assertEquals(protectedFix.kind, "refused");
    assertEquals(
      evaluatePush(["--fix-comment", "/tmp/c.md"], "fix-pr/1907", protectedFix).rule,
      "fix-run-mismatch",
    );
    const directProtected = evaluatePush(["--fix-comment", "/tmp/c.md"], "fix-pr/1907", {
      kind: "active",
      pullRequest: { repo: targetRepo, number: 1907 },
      headRefName: protectedHead,
    });
    assertEquals(directProtected.outcome, "refused");
    assertEquals(directProtected.rule, "protected-branch");
  }

  // Synthetic active run with an empty target branch must not build an empty refspec destination
  const emptyTarget = evaluatePush(["--fix-comment", "/tmp/c.md"], "fix-pr/1907", {
    kind: "active",
    pullRequest: { repo: targetRepo, number: 1907 },
    headRefName: "",
  });
  assertEquals(emptyTarget.outcome, "refused");
  assertEquals(emptyTarget.rule, "fix-run-mismatch");

  // Row 7: an open cross-repository PR cannot activate the throwaway branch.
  const forkedFix = checkFixRun(pr1907Call, targetRepo, "fix-pr/1907", {
    ...pr1907,
    isCrossRepository: true,
  });
  assertEquals(forkedFix.kind, "refused");
  assertEquals(
    evaluatePush(["--fix-comment", "/tmp/c.md"], "fix-pr/1907", forkedFix).rule,
    "fix-run-mismatch",
  );

  // Row 8: fix-pr/1907 + no active fix run (plain, unreadable session/PR, or other skill) -> Refused (fix-pr-branch-outside-run)
  assertEquals(evaluatePush([], "fix-pr/1907", { kind: "none" }).rule, "fix-pr-branch-outside-run");
  assertEquals(
    await resolveFixRun("fix-pr/1907", undefined, {
      readSkillCall: () => Promise.resolve(pr1907Call),
      runGit: () => Promise.resolve({ code: 0, stdout: `https://github.com/${targetRepo}.git` }),
      lookupPullRequest: () => Promise.resolve(null),
    }),
    { kind: "none" },
  );
  assertEquals(
    await resolveFixRun("fix-pr/1907", undefined, {
      readSkillCall: () =>
        Promise.resolve({ name: "pr-review", arguments: "1907", text: "/pr-review 1907" }),
      runGit: () => Promise.resolve({ code: 0, stdout: `https://github.com/${targetRepo}.git` }),
      lookupPullRequest: () => Promise.resolve(pr1907),
    }),
    { kind: "none" },
  );

  // Row 9: fix-pr/1907 + no active fix run + --fix-comment /tmp/c.md -> Refused (fix-pr-branch-outside-run or fix-comment-outside-run)
  const row9Rule =
    evaluatePush(["--fix-comment", "/tmp/c.md"], "fix-pr/1907", { kind: "none" }).rule;
  assertEquals(
    row9Rule === "fix-pr-branch-outside-run" || row9Rule === "fix-comment-outside-run",
    true,
  );

  // Row 10: fix-pr/arbitrary + no active fix run -> Refused (fix-pr-branch-outside-run)
  assertEquals(
    evaluatePush([], "fix-pr/arbitrary", { kind: "none" }).rule,
    "fix-pr-branch-outside-run",
  );

  // Row 11: detached HEAD + active fix run -> Refused (cannot-determine-branch)
  const row11 = evaluatePush(["--fix-comment", "/tmp/c.md"], null, { kind: "none" });
  assertEquals(row11.outcome, "refused-fail-closed");
  assertEquals(row11.rule, "cannot-determine-branch");

  // Row 12: feat/other + active fix run for open PR 1907 -> Refused (fix-run-mismatch)
  const row12Fix = checkFixRun(pr1907Call, targetRepo, "feat/other", pr1907);
  assertEquals(row12Fix.kind, "refused");
  assertEquals(
    evaluatePush(["--fix-comment", "/tmp/c.md"], "feat/other", row12Fix).rule,
    "fix-run-mismatch",
  );

  // Row 13: feat/other + no active fix run + (none) -> Allowed; pushes refs/heads/feat/other:refs/heads/feat/other
  seenArgs = [];
  assertEquals(
    await runPush([], undefined, {
      branch: "feat/other",
      readSkillCall: () => Promise.resolve(null),
      spawnPush: (args) => {
        seenArgs = args;
        return Promise.resolve(0);
      },
    }),
    0,
  );
  assertEquals(seenArgs, ["push", "-u", "origin", "refs/heads/feat/other:refs/heads/feat/other"]);
});

Deno.test("web-jam-tools#1916: unconfirmed throwaway fix preserves the destination and sibling worktree", async () => {
  const fixture = await createFixFixture("claude");
  const wtDir = `${fixture.tempDir}/fix-pr-1318`;
  try {
    // Push original probe-branch and simulate a local pre-rebase commit on probe-branch
    await fixture.git(["push", "-q", "-u", "origin", "probe-branch"]);
    const remoteBefore = await fixture.git(["ls-remote", "origin", "refs/heads/probe-branch"]);
    await Deno.writeTextFile(`${fixture.repoDir}/file.txt`, "local stale commit\n");
    await fixture.git(["commit", "-qam", "local stale commit"]);
    const siblingHeadBefore = await fixture.git(["rev-parse", "HEAD"]);

    // Create /tmp/fix-pr-1318 on throwaway branch fix-pr/1318 off origin/probe-branch and rebase/amend it
    await fixture.git([
      "worktree",
      "add",
      "-B",
      "fix-pr/1318",
      wtDir,
      "origin/probe-branch",
    ]);
    await Deno.writeTextFile(`${wtDir}/file.txt`, "rebased throwaway fix\n");
    const runWtGit = async (args: string[]) => {
      const out = await new Deno.Command("git", {
        args,
        cwd: wtDir,
        stdout: "piped",
        stderr: "piped",
      }).output();
      if (out.code !== 0) throw new Error(new TextDecoder().decode(out.stderr));
      return new TextDecoder().decode(out.stdout).trim();
    };
    await runWtGit(["commit", "--amend", "-am", "rebased throwaway fix"]);
    const throwawayHead = await runWtGit(["rev-parse", "HEAD"]);

    // Outside a fix run, pushing fix-pr/1318 must fail closed cleanly with fix-pr-branch-outside-run
    await fixture.writeSession(["/pr-review web-jam-tools#1318"]);
    const refusedOutside = await runDenoTaskPush([], wtDir, true, fixture.shellEnv);
    assertEquals(refusedOutside.code, 1);
    assertStringIncludes(refusedOutside.stderr, "Refused (fix-pr-branch-outside-run)");
    assertEquals(
      await fixture.git(["ls-remote", "origin", "refs/heads/probe-branch"]),
      remoteBefore,
    );

    // Even a verified fix cannot confirm a noninteractive force push.
    await fixture.writeSession([fixCall.text]);
    await Deno.writeTextFile(`${wtDir}/c.md`, "Fixed.\n\n🤖 Fixed by Claude Code — Claude Opus\n");
    const allowed = await runDenoTaskPush(
      ["--force-with-lease", "--fix-comment", "c.md"],
      wtDir,
      true,
      fixture.shellEnv,
    );
    assertEquals(allowed.code, 1, allowed.stderr);
    assertStringIncludes(allowed.stderr, "force-with-lease-confirmation");
    assertEquals(
      await fixture.git(["ls-remote", "origin", "refs/heads/probe-branch"]),
      remoteBefore,
    );
    assertEquals(await runWtGit(["rev-parse", "HEAD"]), throwawayHead);
    // Remote must NOT gain a stray fix-pr/1318 branch
    assertEquals(await fixture.git(["ls-remote", "origin", "refs/heads/fix-pr/1318"]), "");
    // Sibling worktree holding probe-branch must stay untouched
    assertEquals(await fixture.git(["rev-parse", "HEAD"]), siblingHeadBefore);
  } finally {
    await fixture.cleanup();
  }
});

// web-jam-tools#1878, "Signing from agy’s model record": a verified Neon XHigh fix push signs its
// comment as Gemini Neon; every negative control stops before the push and before the comment.
async function neonFixPush(
  signing: RunningModelOptions,
  comment: string,
): Promise<{ code: number; pushes: number; posts: number }> {
  let pushes = 0;
  let posts = 0;
  const code = await runPush(["--fix-comment", comment], undefined, {
    signing,
    branch: "probe-branch",
    readSkillCall: () => Promise.resolve(fixCall),
    runGit: () => Promise.resolve({ code: 0, stdout: `https://github.com/${targetRepo}.git` }),
    lookupPullRequest: () => Promise.resolve(targetPr),
    spawnPush: () => {
      pushes++;
      return Promise.resolve(0);
    },
    postComment: () => {
      posts++;
      return Promise.resolve(0);
    },
  });
  return { code, pushes, posts };
}

Deno.test("agy Neon XHigh fix push signs its comment as Gemini Neon", () =>
  withAgySigningFixture(async (signing, env) => {
    const comment = `${env.HOME}/fix.md`;
    await Deno.writeTextFile(comment, fixBody("agy — Gemini Flash"));
    assertEquals(await neonFixPush(signing, comment), { code: 0, pushes: 1, posts: 1 });
    assertEquals(await Deno.readTextFile(comment), fixBody("agy — Gemini Neon"));
  }, NEON_XHIGH));

Deno.test("agy Neon XHigh plain and fix pushes keep signing when diagnostic log has a damaged first line", () =>
  withAgySigningFixture(async (signing, env, identityPath) => {
    await Deno.writeTextFile(
      env.AGY_HOOK_RECORD_PATH,
      `{bad\n${CLEAN_DIAGNOSTIC_LOG_ROW}\n${CLEAN_DIAGNOSTIC_LOG_ROW}\n`,
    );
    let pushes = 0;
    assertEquals(
      await pushWithContext([], undefined, {
        signing,
        branch: "feature-fixture",
        readSkillCall: () => Promise.resolve(null),
        spawnPush: () => {
          pushes++;
          return Promise.resolve(0);
        },
      }),
      0,
    );
    assertEquals(pushes, 1);
    const comment = `${env.HOME}/fix.md`;
    await Deno.writeTextFile(comment, fixBody("agy — Gemini Flash"));
    assertEquals(await neonFixPush(signing, comment), { code: 0, pushes: 1, posts: 1 });
    assertEquals(await Deno.readTextFile(comment), fixBody("agy — Gemini Neon"));
    // Conversely, a damaged own identity with a clean diagnostic log must refuse.
    await Deno.writeTextFile(
      env.AGY_HOOK_RECORD_PATH,
      `${CLEAN_DIAGNOSTIC_LOG_ROW}\n${CLEAN_DIAGNOSTIC_LOG_ROW}\n`,
    );
    await Deno.writeTextFile(identityPath, "{bad", { mode: 0o600 });
    assertEquals(await neonFixPush(signing, comment), { code: 1, pushes: 0, posts: 0 });
  }, NEON_XHIGH));

for (const control of AGY_NEGATIVE_CONTROLS) {
  Deno.test(`agy Neon XHigh plain and fix pushes refuse with ${control.name}`, () =>
    withAgySigningFixture(async (signing, env, recordPath) => {
      await control.apply(env, recordPath, signing);
      let pushes = 0;
      assertEquals(
        await pushWithContext([], undefined, {
          signing,
          branch: "feature-fixture",
          readSkillCall: () => Promise.resolve(null),
          spawnPush: () => {
            pushes++;
            return Promise.resolve(0);
          },
        }),
        1,
      );
      assertEquals(pushes, 0);
      const comment = `${env.HOME}/fix.md`;
      await Deno.writeTextFile(comment, fixBody("agy — Gemini Flash"));
      assertEquals(await neonFixPush(signing, comment), { code: 1, pushes: 0, posts: 0 });
      assertEquals(await Deno.readTextFile(comment), fixBody("agy — Gemini Flash"));
    }, NEON_XHIGH));
}
