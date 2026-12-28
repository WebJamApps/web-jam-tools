import { claudeRows, emptyHistory, json } from "./fixtures/agent_messages.ts";
// write_issue_approval_token.test.ts — web-jam-tools#595
//
// Unit tests and round-trip integration tests for scripts/write_issue_approval_token.ts
// validating that the written approval token is accepted by
// hooks/lib/check_issue_approval_token.ts and hooks/require-approval-token-on-issue-write.sh.
//
// web-jam-tools#808: the CLI block now refuses to write at all unless
// hooks/lib/check_token_write_authorization.ts's decision 21 check passes, so every CLI-level test
// below that expects a successful write supplies the WRITE_ISSUE_APPROVAL_TOKEN_TEST_TRANSCRIPT_PATH/
// WRITE_ISSUE_APPROVAL_TOKEN_TEST_CONVERSATION_ID test-only env seam (web-jam-tools#866 — there is
// deliberately no CLI flag for this; see the seam's doc comment in
// scripts/write_issue_approval_token.ts) pointing at a fixture transcript carrying an authorizing
// /file-issue or /design-issue turn (see writeAuthorizingTranscriptFixture below) — a plain CLI
// invocation with nothing authorizing it is exactly what "CLI: refuses ..." further down exercises.
// web-jam-tools#920: some fixtures below carry Claude Code's `<command-name>` slash-invocation
// wrapper instead of bare `/file-issue` text, because that is what the surface actually stores for a
// typed slash command — see the "Claude Code's <command-name> slash-invocation wrapper" block.
// buildApprovalToken/writeApprovalToken/
// writeApprovalTokenSync stay unauthorized on purpose (see file header on scripts/
// write_issue_approval_token.ts) so the pre-existing unit tests of those three functions are
// unchanged below.

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  antigravityBrainRoot,
  authorizeWrite,
  buildApprovalToken,
  isAntigravitySubagentConversation,
  resolveAntigravityWriteContext,
  resolveClaudeCodeWriteContext,
  writeApprovalToken,
  writeApprovalTokenSync,
} from "../scripts/write_issue_approval_token.ts";
import { checkIssueApprovalToken, loadToken } from "../hooks/lib/check_issue_approval_token.ts";
import {
  checkTokenWriteAuthorization,
  FILE_ISSUE_INVOCATION_RE,
  filingSkillInvoked,
  nonFilingSlashCommandInvoked,
  stripUserRequestWrapper,
  tailIsCurrentlySidechain,
} from "../hooks/lib/check_token_write_authorization.ts";
import type { TranscriptEntry } from "../hooks/lib/select_transcript_entry.ts";

const SCRIPT_PATH = new URL(
  "../scripts/write_issue_approval_token.ts",
  import.meta.url,
).pathname;

const HOOK_PATH = new URL(
  "../hooks/require-approval-token-on-issue-write.sh",
  import.meta.url,
).pathname;

async function runCli(
  args: string[],
  env?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cmd = new Deno.Command("deno", {
    args: [
      "run",
      "--allow-env",
      "--allow-read",
      "--allow-write",
      SCRIPT_PATH,
      ...args,
    ],
    stdout: "piped",
    stderr: "piped",
    // clearEnv is required for `env` to actually override an inherited var — otherwise
    // Deno.Command MERGES `env` with the parent's environment rather than replacing it, so a
    // deleted key here would still show up in the child from ambient inheritance.
    ...(env ? { env, clearEnv: true } : {}),
  });
  const { code, stdout, stderr } = await cmd.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

/** Merges `extra` on top of this test process's own inherited env, for a runCli() call that needs
 * to ADD env vars (e.g. the WRITE_ISSUE_APPROVAL_TOKEN_TEST_TRANSCRIPT_PATH seam) without losing
 * ambient inheritance — runCli's clearEnv:true means passing `extra` alone would drop everything
 * else the child process needs (PATH, HOME, etc). */
function envWith(extra: Record<string, string>): Record<string, string> {
  return { ...Deno.env.toObject(), ...extra };
}

/** Env for a CLI test that must NOT inherit this real Claude Code session's own ambient
 * CLAUDE_CODE_SESSION_ID/CLAUDE_SESSION_ID/SESSION_ID — used only by tests that deliberately omit
 * --session-id and would otherwise silently pick up this test run's own real session id. */
function envWithoutAmbientSessionId(): Record<string, string> {
  const env = Deno.env.toObject();
  delete env.CODEX_THREAD_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_SESSION_ID;
  delete env.SESSION_ID;
  return env;
}

/**
 * Writes a fixture transcript (JSONL, Claude Code shape) to `dir`, and returns the
 * WRITE_ISSUE_APPROVAL_TOKEN_TEST_TRANSCRIPT_PATH/_TEST_CONVERSATION_ID env vars (web-jam-tools#866
 * test-only seam — there is deliberately no CLI flag for this) ready to merge via envWith() into a
 * runCli() call's env. Claude Code-shaped entries ignore the conversation id entirely
 * (isOwnSessionUserTurnBoundary delegates straight to isUserTurnBoundary for them), so the value
 * only matters for the Antigravity-shaped fixtures used further down.
 */
async function writeAuthorizingTranscriptFixture(
  dir: string,
  text: string,
  opts?: { sidechainTail?: boolean },
): Promise<Record<string, string>> {
  const path = `${dir}/transcript.jsonl`;
  const lines: unknown[] = [
    { type: "user", message: { role: "user", content: text } },
  ];
  if (opts?.sidechainTail) {
    lines.push({
      type: "assistant",
      isSidechain: true,
      message: { role: "assistant", content: "working on the delegated task" },
    });
  }
  emptyHistory(dir);
  await Deno.writeTextFile(
    path,
    json(
      ...claudeRows(
        "test-conv",
        lines.map((l) => ({ origin: { kind: "human" }, ...(l as object) })),
      ),
    ),
  );
  return {
    HOME: dir,
    WRITE_ISSUE_APPROVAL_TOKEN_TEST_TRANSCRIPT_PATH: path,
    WRITE_ISSUE_APPROVAL_TOKEN_TEST_CONVERSATION_ID: "test-conv",
  };
}

async function runHook(
  payload: Record<string, unknown>,
  tokenPath: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const input = JSON.stringify(payload);
  const cmd = new Deno.Command("bash", {
    args: [HOOK_PATH],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env: { ...Deno.env.toObject(), ISSUE_APPROVAL_TOKEN_PATH: tokenPath },
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

// --- buildApprovalToken unit tests ---

Deno.test("buildApprovalToken: builds valid token with defaults", () => {
  const token = buildApprovalToken({
    sessionId: "sess-123",
    repo: "web-jam-tools",
    titles: ["Fix bug A", "Add feature B"],
  });

  assertEquals(token.session_id, "sess-123");
  assertEquals(token.approvals, [
    { repo: "WebJamApps/web-jam-tools", titles: ["Fix bug A", "Add feature B"] },
  ]);
  const expMs = Date.parse(token.expires_at);
  assertEquals(Number.isNaN(expMs), false);
  assert(expMs > Date.now() + 3 * 3600_000);
});

Deno.test("buildApprovalToken: preserves existing owner in repo string", () => {
  const token = buildApprovalToken({
    sessionId: "sess-123",
    repo: "CustomOwner/my-repo",
    titles: ["Title 1"],
  });
  assertEquals(token.approvals.map((a) => a.repo), ["CustomOwner/my-repo"]);
});

Deno.test("buildApprovalToken: honors custom explicit expiresAt", () => {
  const customIso = "2028-01-01T00:00:00.000Z";
  const token = buildApprovalToken({
    sessionId: "sess-123",
    repo: "web-jam-tools",
    titles: ["Title 1"],
    expiresAt: customIso,
  });
  assertEquals(token.expires_at, customIso);
});

Deno.test("buildApprovalToken: throws on missing or empty sessionId", () => {
  assertThrows(
    () => buildApprovalToken({ sessionId: "", repo: "web-jam-tools", titles: ["T1"] }),
    Error,
    "sessionId",
  );
});

Deno.test("buildApprovalToken: throws on missing or empty repo", () => {
  assertThrows(
    () => buildApprovalToken({ sessionId: "sess-1", repo: "", titles: ["T1"] }),
    Error,
    "repo",
  );
});

Deno.test("buildApprovalToken: throws on empty titles array", () => {
  assertThrows(
    () => buildApprovalToken({ sessionId: "sess-1", repo: "web-jam-tools", titles: [] }),
    Error,
    "titles",
  );
  assertThrows(
    () => buildApprovalToken({ sessionId: "sess-1", repo: "web-jam-tools", titles: ["  ", ""] }),
    Error,
    "titles",
  );
});

Deno.test("buildApprovalToken: throws on unparseable expiresAt", () => {
  assertThrows(
    () =>
      buildApprovalToken({
        sessionId: "sess-1",
        repo: "web-jam-tools",
        titles: ["T1"],
        expiresAt: "not-a-date",
      }),
    Error,
    "Invalid expiresAt",
  );
});

// --- writeApprovalToken & writeApprovalTokenSync unit tests ---

Deno.test("writeApprovalToken: writes valid token file and creates parent directories", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/nested/subdir/issue-approval-token.json`;
  try {
    const { token, path } = await writeApprovalToken({
      sessionId: "session-xyz",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Approved title 1", "Approved title 2"],
      tokenPath,
    });

    assertEquals(path, tokenPath);
    assertEquals(token.session_id, "session-xyz");

    const loaded = loadToken(tokenPath);
    assertEquals(loaded, token);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("writeApprovalTokenSync: writes token synchronously", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/issue-approval-token-sync.json`;
  try {
    const { token, path } = writeApprovalTokenSync({
      sessionId: "session-sync",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Sync title"],
      tokenPath,
    });

    assertEquals(path, tokenPath);
    const loaded = loadToken(tokenPath);
    assertEquals(loaded, token);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- Per-session token storage (web-jam-tools#1158) ---
//
// scripts/write_issue_approval_token: store one approval token per session so concurrent sessions
// stop overwriting each other. Every test below that exercises the DEFAULT (no --token-path, no
// ISSUE_APPROVAL_TOKEN_PATH) storage location points HOME at a temp directory first, so nothing here
// ever reads, writes, or deletes anything under the real ~/.claude/state/.

/** Points HOME at `home` and clears ISSUE_APPROVAL_TOKEN_PATH for the duration of `fn`, restoring
 * both afterward — the in-process equivalent of runHookWithHome() below for functions
 * (writeApprovalToken/writeApprovalTokenSync) called directly rather than through a subprocess. */
async function withHomeAndNoOverride(
  fn: (home: string) => Promise<void> | void,
): Promise<void> {
  const homeDir = await Deno.makeTempDir();
  const prevHome = Deno.env.get("HOME");
  const prevOverride = Deno.env.get("ISSUE_APPROVAL_TOKEN_PATH");
  Deno.env.delete("ISSUE_APPROVAL_TOKEN_PATH");
  Deno.env.set("HOME", homeDir);
  try {
    await fn(homeDir);
  } finally {
    if (prevHome === undefined) Deno.env.delete("HOME");
    else Deno.env.set("HOME", prevHome);
    if (prevOverride === undefined) Deno.env.delete("ISSUE_APPROVAL_TOKEN_PATH");
    else Deno.env.set("ISSUE_APPROVAL_TOKEN_PATH", prevOverride);
    await Deno.remove(homeDir, { recursive: true });
  }
}

Deno.test("buildApprovalToken: throws when sessionId contains '..' (path traversal)", () => {
  assertThrows(
    () => buildApprovalToken({ sessionId: "../evil", repo: "web-jam-tools", titles: ["T1"] }),
    Error,
    "not safe to use as a filename",
  );
});

Deno.test("buildApprovalToken: throws when sessionId contains a path separator", () => {
  assertThrows(
    () => buildApprovalToken({ sessionId: "a/b", repo: "web-jam-tools", titles: ["T1"] }),
    Error,
    "not safe to use as a filename",
  );
  assertThrows(
    () => buildApprovalToken({ sessionId: "a\\b", repo: "web-jam-tools", titles: ["T1"] }),
    Error,
    "not safe to use as a filename",
  );
});

Deno.test("writeApprovalToken: with no tokenPath and no ISSUE_APPROVAL_TOKEN_PATH override, writes to the per-session default directory under HOME", async () => {
  await withHomeAndNoOverride(async (homeDir) => {
    const { token, path } = await writeApprovalToken({
      sessionId: "session-default-dir",
      repo: "web-jam-tools",
      titles: ["Default dir title"],
    });
    assertEquals(
      path,
      `${homeDir}/.claude/state/issue-approval-tokens/session-default-dir.json`,
    );
    const loaded = loadToken(path);
    assertEquals(loaded, token);
  });
});

Deno.test("writeApprovalToken: deletes an expired token file from another session in the same default directory, but leaves an unexpired one in place", async () => {
  await withHomeAndNoOverride(async () => {
    const { path: expiredPath } = await writeApprovalToken({
      sessionId: "session-expired",
      repo: "web-jam-tools",
      titles: ["Old title"],
      expiresAt: new Date(Date.now() - 3600_000).toISOString(),
    });
    const exists = (p: string) => Deno.stat(p).then(() => true).catch(() => false);
    assertEquals(await exists(expiredPath), true);

    // The next write (a different session) sweeps the now-expired file.
    const { path: liveOtherPath } = await writeApprovalToken({
      sessionId: "session-live-other",
      repo: "web-jam-tools",
      titles: ["Live other title"],
    });
    assertEquals(await exists(expiredPath), false);
    assertEquals(await exists(liveOtherPath), true);

    // A further write must not disturb the still-unexpired file left behind above.
    await writeApprovalToken({
      sessionId: "session-triggering-sweep",
      repo: "web-jam-tools",
      titles: ["Triggering title"],
    });
    assertEquals(await exists(liveOtherPath), true);
  });
});

// --- CLI execution tests ---

Deno.test("CLI: writes token via repeated --title arguments", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/cli-token.json`;
  try {
    const authEnv = await writeAuthorizingTranscriptFixture(dir, "/file-issue do the thing");
    const res = await runCli([
      "--session-id",
      "cli-session",
      "--repo",
      "web-jam-tools",
      "--title",
      "Title One",
      "--title",
      "Title Two",
      "--token-path",
      tokenPath,
    ], envWith(authEnv));

    assertEquals(res.code, 0, res.stderr);
    const loaded = loadToken(tokenPath);
    assert(loaded !== null);
    assertEquals(loaded?.session_id, "cli-session");
    assertEquals(loaded?.approvals, [
      { repo: "WebJamApps/web-jam-tools", titles: ["Title One", "Title Two"] },
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: writes token via --titles JSON array and --json stdout", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/cli-token-json.json`;
  try {
    const authEnv = await writeAuthorizingTranscriptFixture(dir, "/design-issue plan the thing");
    const res = await runCli([
      "--session-id",
      "json-session",
      "--repo",
      "WebJamApps/JaMmusic",
      "--titles",
      JSON.stringify(["Song list fix", "Tour dates update"]),
      "--token-path",
      tokenPath,
      "--json",
    ], envWith(authEnv));

    assertEquals(res.code, 0, res.stderr);
    const parsedStdout = JSON.parse(res.stdout);
    assertEquals(parsedStdout.session_id, "json-session");
    assertEquals(parsedStdout.approvals, [
      { repo: "WebJamApps/JaMmusic", titles: ["Song list fix", "Tour dates update"] },
    ]);

    const loaded = loadToken(tokenPath);
    assertEquals(loaded, parsedStdout);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: writes token via --titles-file argument", async () => {
  const dir = await Deno.makeTempDir();
  const titlesFilePath = `${dir}/titles.txt`;
  const tokenPath = `${dir}/file-token.json`;
  try {
    await Deno.writeTextFile(titlesFilePath, "File Title 1\nFile Title 2\n");
    const authEnv = await writeAuthorizingTranscriptFixture(dir, "/file-issue do the thing");
    const res = await runCli([
      "--session-id",
      "file-session",
      "--repo",
      "web-jam-tools",
      "--titles-file",
      titlesFilePath,
      "--token-path",
      tokenPath,
    ], envWith(authEnv));

    assertEquals(res.code, 0, res.stderr);
    const loaded = loadToken(tokenPath);
    assertEquals(loaded?.approvals[0].titles, ["File Title 1", "File Title 2"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: fails with exit code 1 when required arguments are missing (authorized invocation)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // Authorized (an authorizing transcript + explicit conversation id via the test-only env seam,
    // deliberately with no --session-id) so this exercises buildApprovalToken's OWN validation, not
    // web-jam-tools#808's authorization gate — see the next test for the unauthorized-invocation
    // case.
    const authEnv = await writeAuthorizingTranscriptFixture(dir, "/file-issue do the thing");
    const res = await runCli(
      ["--repo", "web-jam-tools", "--title", "Some title"],
      { ...envWithoutAmbientSessionId(), ...authEnv },
    );
    assertEquals(res.code, 1);
    assert(res.stderr.includes("sessionId is required"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: fails with exit code 1 when session id is path-unsafe ('../evil')", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const authEnv = await writeAuthorizingTranscriptFixture(dir, "/file-issue do the thing");
    const res = await runCli([
      "--session-id",
      "../evil",
      "--repo",
      "web-jam-tools",
      "--title",
      "Some title",
    ], envWith({ ...authEnv, HOME: dir })); // HOME pinned to the temp dir as a safety net — this call
    // must never reach the point of computing a real path at all, but pinning HOME means it couldn't
    // touch ~/.claude/state/ even if it did.
    assertEquals(res.code, 1);
    assert(res.stderr.includes("not safe to use as a filename"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- web-jam-tools#808: authorization-gate regression tests ---
//
// Each of these fails against the pre-#808 code: without checkTokenWriteAuthorization gating the
// CLI block, EVERY invocation below would exit 0 and write a token regardless of transcript
// content, since no such gate existed at all.

Deno.test("CLI: refuses when no authorizing skill invocation is found anywhere in the transcript", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/should-not-exist.json`;
  try {
    const authEnv = await writeAuthorizingTranscriptFixture(
      dir,
      "please go file this issue for me",
    );
    const res = await runCli([
      "--session-id",
      "unauthorized-session",
      "--repo",
      "web-jam-tools",
      "--title",
      "Some title",
      "--token-path",
      tokenPath,
    ], envWith(authEnv));
    assertEquals(res.code, 1);
    assert(res.stderr.includes("Refused to write approval token"));
    assert(res.stderr.includes("no /design-issue invocation, and no /file-issue invocation"));
    const exists = await Deno.stat(tokenPath).then(() => true).catch(() => false);
    assertEquals(exists, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: refuses a token write when the current invocation is a dispatched subagent's own turn, even though an authorizing invocation is present", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/should-not-exist.json`;
  try {
    // The orchestrator's own turn WAS an authorizing /file-issue invocation, but the transcript's
    // tail — the entry immediately preceding THIS tool call — is flagged isSidechain: true, i.e.
    // this call belongs to a dispatched subagent's turn, not the main thread's.
    const authEnv = await writeAuthorizingTranscriptFixture(
      dir,
      "/file-issue do the thing",
      { sidechainTail: true },
    );
    const res = await runCli([
      "--session-id",
      "subagent-session",
      "--repo",
      "web-jam-tools",
      "--title",
      "Some title",
      "--token-path",
      tokenPath,
    ], envWith(authEnv));
    assertEquals(res.code, 1);
    assert(res.stderr.includes("dispatched subagent"));
    const exists = await Deno.stat(tokenPath).then(() => true).catch(() => false);
    assertEquals(exists, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: succeeds when the most recent authorizing turn invoked /design-issue, several turns before the write (Gate 2 flow)", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/design-issue-authorized.json`;
  try {
    const path = `${dir}/transcript.jsonl`;
    const lines = [
      { type: "user", message: { role: "user", content: "/design-issue token savings" } },
      { type: "assistant", message: { role: "assistant", content: "Here's the design doc..." } },
      { type: "user", message: { role: "user", content: "looks good, approved" } },
      { type: "assistant", message: { role: "assistant", content: "Writing the approval token." } },
    ];
    emptyHistory(dir);
    await Deno.writeTextFile(
      path,
      json(
        ...claudeRows(
          "test-conv",
          lines.map((l) => ({ origin: { kind: "human" }, ...(l as object) })),
        ),
      ),
    );

    const res = await runCli(
      [
        "--session-id",
        "design-issue-session",
        "--repo",
        "web-jam-tools",
        "--title",
        "Some title",
        "--token-path",
        tokenPath,
      ],
      envWith({
        HOME: dir,
        WRITE_ISSUE_APPROVAL_TOKEN_TEST_TRANSCRIPT_PATH: path,
        WRITE_ISSUE_APPROVAL_TOKEN_TEST_CONVERSATION_ID: "test-conv",
      }),
    );
    assertEquals(res.code, 0, res.stderr);
    const loaded = loadToken(tokenPath);
    assert(loaded !== null);
    assertEquals(loaded?.session_id, "design-issue-session");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: succeeds when the most recent authorizing turn invoked /file-issue", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/file-issue-authorized.json`;
  try {
    const authEnv = await writeAuthorizingTranscriptFixture(
      dir,
      "/file-issue add zipCode to the Venue model",
    );
    const res = await runCli([
      "--session-id",
      "file-issue-session",
      "--repo",
      "web-jam-tools",
      "--title",
      "Some title",
      "--token-path",
      tokenPath,
    ], envWith(authEnv));
    assertEquals(res.code, 0, res.stderr);
    const loaded = loadToken(tokenPath);
    assert(loaded !== null);
    assertEquals(loaded?.session_id, "file-issue-session");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: succeeds when the most recent authorizing turn used file-issue's natural-language trigger phrase (web-jam-tools#866)", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/file-issue-natural-language-authorized.json`;
  try {
    const authEnv = await writeAuthorizingTranscriptFixture(
      dir,
      "file an issue to add zipCode to the Venue model",
    );
    const res = await runCli([
      "--session-id",
      "file-issue-natural-language-session",
      "--repo",
      "web-jam-tools",
      "--title",
      "Some title",
      "--token-path",
      tokenPath,
    ], envWith(authEnv));
    assertEquals(res.code, 0, res.stderr);
    const loaded = loadToken(tokenPath);
    assert(loaded !== null);
    assertEquals(loaded?.session_id, "file-issue-natural-language-session");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: succeeds when the most recent authorizing turn used 'create an issue' as file-issue's natural-language trigger phrase (web-jam-tools#973 — matcher outcome 1)", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/file-issue-create-an-issue-authorized.json`;
  try {
    const authEnv = await writeAuthorizingTranscriptFixture(
      dir,
      "create an issue to add zipCode to the Venue model",
    );
    const res = await runCli([
      "--session-id",
      "file-issue-create-an-issue-session",
      "--repo",
      "web-jam-tools",
      "--title",
      "Some title",
      "--token-path",
      tokenPath,
    ], envWith(authEnv));
    assertEquals(res.code, 0, res.stderr);
    const loaded = loadToken(tokenPath);
    assert(loaded !== null);
    assertEquals(loaded?.session_id, "file-issue-create-an-issue-session");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('CLI: succeeds on Josh\'s exact refused message — a leading affirmation plus filler words between verb and noun (web-jam-tools#1000 "Widen file-issue natural-language matcher: leading affirmation + bounded filler words")', async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/file-issue-affirmation-authorized.json`;
  try {
    const authEnv = await writeAuthorizingTranscriptFixture(
      dir,
      "yes file the new issue and link it to the Epic https://github.com/WebJamApps/web-jam-tools/issues/982",
    );
    const res = await runCli([
      "--session-id",
      "file-issue-affirmation-session",
      "--repo",
      "web-jam-tools",
      "--title",
      "Some title",
      "--token-path",
      tokenPath,
    ], envWith(authEnv));
    assertEquals(res.code, 0, res.stderr);
    const loaded = loadToken(tokenPath);
    assert(loaded !== null);
    assertEquals(loaded?.session_id, "file-issue-affirmation-session");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: writes the token when the authorizing turn is a real Claude Code /file-issue slash invocation, stored in <command-name> wrapper form (web-jam-tools#920)", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/wrapper-form-authorized.json`;
  try {
    const authEnv = await writeAuthorizingTranscriptFixture(
      dir,
      "<command-message>file-issue</command-message>\n<command-name>/file-issue</command-name>",
    );
    const res = await runCli([
      "--session-id",
      "wrapper-form-session",
      "--repo",
      "web-jam-tools",
      "--title",
      "Some title",
      "--token-path",
      tokenPath,
    ], envWith(authEnv));
    assertEquals(res.code, 0, res.stderr);
    const loaded = loadToken(tokenPath);
    assert(loaded !== null);
    assertEquals(loaded?.session_id, "wrapper-form-session");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: refuses when a wrapper-form /work-issue invocation follows the filing invocation (web-jam-tools#920 scope-ending half)", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/should-not-exist.json`;
  try {
    const path = `${dir}/transcript.jsonl`;
    const lines = [
      { type: "user", message: { role: "user", content: "/file-issue add zipCode to the Venue" } },
      { type: "assistant", message: { role: "assistant", content: "filed it" } },
      {
        type: "user",
        message: {
          role: "user",
          content:
            "<command-message>work-issue</command-message>\n<command-name>/work-issue</command-name>",
        },
      },
    ];
    emptyHistory(dir);
    await Deno.writeTextFile(
      path,
      json(
        ...claudeRows(
          "test-conv",
          lines.map((l) => ({ origin: { kind: "human" }, ...(l as object) })),
        ),
      ),
    );

    const res = await runCli(
      [
        "--session-id",
        "wrapper-scope-end-session",
        "--repo",
        "web-jam-tools",
        "--title",
        "Some title",
        "--token-path",
        tokenPath,
      ],
      envWith({
        HOME: dir,
        WRITE_ISSUE_APPROVAL_TOKEN_TEST_TRANSCRIPT_PATH: path,
        WRITE_ISSUE_APPROVAL_TOKEN_TEST_CONVERSATION_ID: "test-conv",
      }),
    );
    assertEquals(res.code, 1);
    assert(res.stderr.includes("different skill or command (/work-issue) was invoked"));
    const exists = await Deno.stat(tokenPath).then(() => true).catch(() => false);
    assertEquals(exists, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- checkTokenWriteAuthorization / filingSkillInvoked / tailIsCurrentlySidechain unit tests ---

Deno.test("filingSkillInvoked: recognizes /file-issue and /design-issue at the start of the text", () => {
  assertEquals(filingSkillInvoked("/file-issue add a thing"), "file-issue");
  assertEquals(filingSkillInvoked("/design-issue plan a thing"), "design-issue");
  assertEquals(filingSkillInvoked("/file-issue"), "file-issue");
  assertEquals(filingSkillInvoked("  /design-issue  \nmore text"), "design-issue");
});

Deno.test("filingSkillInvoked: does not match a mid-sentence mention, only an invocation", () => {
  assertEquals(filingSkillInvoked("let's talk about /file-issue later"), null);
  assertEquals(
    filingSkillInvoked("the /design-issue skill handles this, but first..."),
    null,
  );
  assertEquals(filingSkillInvoked("/file-issueX add a thing"), null);
});

Deno.test("filingSkillInvoked: recognizes file-issue's documented natural-language triggers at the start of the text (web-jam-tools#866)", () => {
  assertEquals(filingSkillInvoked("file an issue about the zip code bug"), "file-issue");
  assertEquals(filingSkillInvoked("open an issue for this"), "file-issue");
  assertEquals(filingSkillInvoked("draft an issue"), "file-issue");
  assertEquals(filingSkillInvoked("File an issue, please"), "file-issue");
  assertEquals(filingSkillInvoked("  open an issue.\nmore text"), "file-issue");
});

Deno.test("filingSkillInvoked: recognizes 'create an issue' as a file-issue natural-language trigger (web-jam-tools#973 — matcher outcome 1)", () => {
  assertEquals(filingSkillInvoked("create an issue about the zip code bug"), "file-issue");
  assertEquals(filingSkillInvoked("Create an issue, please"), "file-issue");
  assertEquals(filingSkillInvoked("create an issue"), "file-issue");
  assertEquals(filingSkillInvoked("  create an issue.\nmore text"), "file-issue");
});

Deno.test("filingSkillInvoked: does not match the natural-language triggers mid-sentence, as a word prefix, or for design-issue", () => {
  // Mid-sentence: the phrase must open the message, same anchor as the slash form.
  assertEquals(filingSkillInvoked("let's file an issue about this"), null);
  assertEquals(filingSkillInvoked("I should open an issue later"), null);
  // Word-prefix false positive: "file an issued complaint" is not "file an issue".
  assertEquals(filingSkillInvoked("file an issued complaint"), null);
  // "filing" is not "file" — no partial-word match.
  assertEquals(filingSkillInvoked("filing an issue right now"), null);
  // design-issue has no documented natural-language trigger — only its slash form authorizes it.
  assertEquals(filingSkillInvoked("design an issue for this"), null);
  assertEquals(filingSkillInvoked("run design-issue"), null);
});

Deno.test("filingSkillInvoked: does not match 'create an issue' mid-sentence or as a word prefix (web-jam-tools#973 — matcher outcome 2)", () => {
  // Mid-sentence mention: the phrase must open the message, same anchor as the other three.
  assertEquals(filingSkillInvoked("let's create an issue about this"), null);
  assertEquals(filingSkillInvoked("I should create an issue later"), null);
  // Word-prefix false positive: "create an issued complaint" is not "create an issue".
  assertEquals(filingSkillInvoked("create an issued complaint"), null);
  // Quoting the phrase while discussing it is a mention, not a use.
  assertEquals(
    filingSkillInvoked('someone said "create an issue" but that was just an example'),
    null,
  );
});

// --- web-jam-tools#920: Claude Code's <command-name> slash-invocation wrapper ---
//
// Claude Code does not store a typed `/file-issue` as the bare text `/file-issue`; it stores a user
// turn whose whole content is the wrapper below. Every test in this block fails against the pre-#920
// code, where such a turn was invisible to BOTH halves of the check — so a real /file-issue could
// not authorize (fails closed, visibly) and a real /work-issue could not end the authorization scope
// (fails open, silently).

const FILE_ISSUE_WRAPPER =
  "<command-message>file-issue</command-message>\n<command-name>/file-issue</command-name>";
const DESIGN_ISSUE_WRAPPER =
  "<command-message>design-issue</command-message>\n<command-name>/design-issue</command-name>";
const WORK_ISSUE_WRAPPER =
  "<command-message>work-issue</command-message>\n<command-name>/work-issue</command-name>";

Deno.test("filingSkillInvoked: recognizes Claude Code's <command-name> invocation wrapper (web-jam-tools#920)", () => {
  assertEquals(filingSkillInvoked(FILE_ISSUE_WRAPPER), "file-issue");
  assertEquals(filingSkillInvoked(DESIGN_ISSUE_WRAPPER), "design-issue");
  // The <command-message> element is optional, leading/trailing whitespace is tolerated, and
  // trailing elements (e.g. <command-args>) may follow the wrapper.
  assertEquals(filingSkillInvoked("<command-name>/file-issue</command-name>"), "file-issue");
  assertEquals(filingSkillInvoked(`  ${DESIGN_ISSUE_WRAPPER}\n`), "design-issue");
  assertEquals(
    filingSkillInvoked(
      `${FILE_ISSUE_WRAPPER}\n<command-args>add zipCode to the Venue model</command-args>`,
    ),
    "file-issue",
  );
});

Deno.test("filingSkillInvoked: a <command-name> element that is not the turn's own invocation wrapper is still a mention, not a use (web-jam-tools#920)", () => {
  // Prose quoting the wrapper while discussing it — the mention-vs-use distinction the bare slash
  // form already draws, applied identically to the wrapper form.
  assertEquals(
    filingSkillInvoked(
      `Claude Code stores the invocation as ${FILE_ISSUE_WRAPPER} rather than as bare text`,
    ),
    null,
  );
  assertEquals(
    filingSkillInvoked("see <command-name>/design-issue</command-name> in the transcript"),
    null,
  );
  // A non-filing skill's wrapper is not a filing invocation.
  assertEquals(filingSkillInvoked(WORK_ISSUE_WRAPPER), null);
});

Deno.test("filingSkillInvoked: recognizes a <command-name> element with no leading slash, and a lone <command-message> with no <command-name> at all (web-jam-tools#956)", () => {
  // A live transcript has carried the invoked skill's name in <command-name> without its leading
  // `/`, and separately in a <command-message> with no <command-name> element present at all — both
  // are the surface's own stored form of a real invocation, not prose.
  assertEquals(filingSkillInvoked("<command-name>/design-issue</command-name>"), "design-issue");
  assertEquals(filingSkillInvoked("<command-name>design-issue</command-name>"), "design-issue");
  assertEquals(
    filingSkillInvoked("<command-message>design-issue</command-message>"),
    "design-issue",
  );
  assertEquals(filingSkillInvoked("<command-name>/file-issue</command-name>"), "file-issue");
  assertEquals(filingSkillInvoked("<command-name>file-issue</command-name>"), "file-issue");
  assertEquals(filingSkillInvoked("<command-message>file-issue</command-message>"), "file-issue");
});

Deno.test("filingSkillInvoked: one case per literal acceptance-criterion string, recognized (web-jam-tools#956)", () => {
  assertEquals(filingSkillInvoked("<command-name>/design-issue</command-name>"), "design-issue");
  assertEquals(filingSkillInvoked("<command-name>design-issue</command-name>"), "design-issue");
  assertEquals(
    filingSkillInvoked("<command-message>design-issue</command-message>"),
    "design-issue",
  );
  assertEquals(filingSkillInvoked("<command-name>/file-issue</command-name>"), "file-issue");
  assertEquals(filingSkillInvoked("<command-name>file-issue</command-name>"), "file-issue");
  assertEquals(filingSkillInvoked("/design-issue"), "design-issue");
  assertEquals(
    filingSkillInvoked("/design-issue https://github.com/WebJamApps/web-jam-tools/issues/939"),
    "design-issue",
  );
  assertEquals(filingSkillInvoked("/file-issue"), "file-issue");
  assertEquals(
    filingSkillInvoked("file an issue for the D-51 run report change we just agreed"),
    "file-issue",
  );
  assertEquals(filingSkillInvoked("open an issue for this"), "file-issue");
  assertEquals(filingSkillInvoked("draft an issue for the parser bug"), "file-issue");
});

Deno.test("filingSkillInvoked: one case per literal acceptance-criterion string, NOT recognized (web-jam-tools#956)", () => {
  // "can you file an issue later" was null under the old literal phrase list (it didn't OPEN with
  // one of the four exact strings), but the shape-based FILE_ISSUE_INVOCATION_RE deliberately
  // recognizes a "can you ..." opener (see the "must-match" fix below) — so this is now a real
  // authorizing invocation, not a regression. See the dedicated "can you file an issue later" case
  // in the FILE_ISSUE_INVOCATION_RE must-match test below.
  assertEquals(filingSkillInvoked("we should open an issue about this someday"), null);
  assertEquals(filingSkillInvoked("what does /design-issue do"), null);
  assertEquals(filingSkillInvoked("the design-issue skill is confusing"), null);
  assertEquals(filingSkillInvoked(""), null);
});

Deno.test("nonFilingSlashCommandInvoked: recognizes the wrapper form so a wrapped non-filing skill still ends the authorization scope (web-jam-tools#920)", () => {
  assertEquals(nonFilingSlashCommandInvoked(WORK_ISSUE_WRAPPER), "/work-issue");
  assertEquals(
    nonFilingSlashCommandInvoked(
      "<command-message>book-gig</command-message>\n<command-name>/book-gig</command-name>",
    ),
    "/book-gig",
  );
  assertEquals(
    nonFilingSlashCommandInvoked("<command-name>/pr-review</command-name>"),
    "/pr-review",
  );
  // Filing wrappers are not scope-ending — they are the authorization itself.
  assertEquals(nonFilingSlashCommandInvoked(FILE_ISSUE_WRAPPER), null);
  assertEquals(nonFilingSlashCommandInvoked(DESIGN_ISSUE_WRAPPER), null);
  // A quoted wrapper mid-prose is a mention, so it must not silently terminate an authorization.
  assertEquals(
    nonFilingSlashCommandInvoked(`the ${WORK_ISSUE_WRAPPER} form is what Claude Code writes`),
    null,
  );
});

Deno.test("checkTokenWriteAuthorization: a wrapper-form /file-issue turn authorizes the write (web-jam-tools#920)", () => {
  const entries: TranscriptEntry[] = [
    { type: "user", message: { role: "user", content: FILE_ISSUE_WRAPPER } },
    { type: "assistant", message: { role: "assistant", content: "researching duplicates..." } },
    { type: "user", message: { role: "user", content: "yes that plan looks right" } },
  ];
  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, true);
  assertEquals(result.skill, "file-issue");
});

Deno.test("checkTokenWriteAuthorization: a wrapper-form /work-issue turn ends the scope of an earlier filing invocation (web-jam-tools#920 fail-open half)", () => {
  // Pre-#920 this returned ok:true — the wrapped /work-issue was invisible, so the earlier
  // /file-issue kept authorizing writes across an intervening non-filing skill.
  const entries: TranscriptEntry[] = [
    { type: "user", message: { role: "user", content: "/file-issue add zipCode to the Venue" } },
    { type: "assistant", message: { role: "assistant", content: "filed" } },
    { type: "user", message: { role: "user", content: WORK_ISSUE_WRAPPER } },
    { type: "assistant", message: { role: "assistant", content: "working the issue" } },
  ];
  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, false);
  assert(result.reason?.includes("different skill or command (/work-issue) was invoked"));
});

Deno.test("nonFilingSlashCommandInvoked: recognizes other slash commands and ignores filing skills or prose", () => {
  assertEquals(nonFilingSlashCommandInvoked("/work-issue #123"), "/work-issue");
  assertEquals(nonFilingSlashCommandInvoked("/book-gig next-weekend"), "/book-gig");
  assertEquals(nonFilingSlashCommandInvoked("/pr-review"), "/pr-review");
  assertEquals(nonFilingSlashCommandInvoked("/file-issue add a thing"), null);
  assertEquals(nonFilingSlashCommandInvoked("/design-issue plan a thing"), null);
  assertEquals(nonFilingSlashCommandInvoked("let's talk about /work-issue"), null);
  assertEquals(nonFilingSlashCommandInvoked("just ordinary chat"), null);
});

Deno.test("checkTokenWriteAuthorization: refuses when an intervening non-filing slash command is invoked (scope-ending event)", () => {
  const entries: TranscriptEntry[] = [
    { type: "user", message: { role: "user", content: "/design-issue plan token-savings" } },
    { type: "assistant", message: { role: "assistant", content: "planning..." } },
    { type: "user", message: { role: "user", content: "/work-issue web-jam-tools#800" } },
    { type: "assistant", message: { role: "assistant", content: "switching to work..." } },
    // Deliberately NOT an authorizing shape (doesn't open with a filing verb) — this test exercises
    // the scope-ending event itself, not FILE_ISSUE_INVOCATION_RE's recognition. A message that DOES
    // open with a filing verb after the /work-issue turn (e.g. "please file the issue now") would be
    // a genuine new authorizing invocation coming AFTER the scope-ending event, and correctly
    // authorizes — that is not this test's concern.
    { type: "user", message: { role: "user", content: "let's get the issue filed soon" } },
  ];
  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, false);
  assert(result.reason?.includes("different skill or command (/work-issue) was invoked"));
});

Deno.test("checkTokenWriteAuthorization: a genuine authorizing invocation AFTER a scope-ending slash command still authorizes (not a regression — the scope-ending event only blocks an EARLIER invocation from reaching forward)", () => {
  const entries: TranscriptEntry[] = [
    { type: "user", message: { role: "user", content: "/design-issue plan token-savings" } },
    { type: "assistant", message: { role: "assistant", content: "planning..." } },
    { type: "user", message: { role: "user", content: "/work-issue web-jam-tools#800" } },
    { type: "assistant", message: { role: "assistant", content: "switching to work..." } },
    { type: "user", message: { role: "user", content: "please file the issue now" } },
  ];
  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, true);
  assertEquals(result.skill, "file-issue");
});

Deno.test("checkTokenWriteAuthorization: a mid-sentence mention of 'create an issue' does not authorize, and a more recent non-filing slash command still refuses (web-jam-tools#973 — matcher outcome 2)", () => {
  const entries: TranscriptEntry[] = [
    // Mid-sentence mention, not an opening invocation — must not authorize on its own.
    { type: "user", message: { role: "user", content: "we could create an issue for this later" } },
    { type: "assistant", message: { role: "assistant", content: "noted" } },
    // A more recent non-filing slash command is still a scope-ending event.
    { type: "user", message: { role: "user", content: "/work-issue web-jam-tools#800" } },
    { type: "assistant", message: { role: "assistant", content: "switching to work..." } },
  ];
  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, false);
  assert(result.reason?.includes("different skill or command (/work-issue) was invoked"));
});

Deno.test("checkTokenWriteAuthorization: refuses (fails closed) when ownConversationId is undetermined even though a 'create an issue' turn is present (web-jam-tools#973 — matcher outcome 3)", () => {
  const entries: TranscriptEntry[] = [
    { type: "user", message: { role: "user", content: "create an issue for the bug" } },
  ];
  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: null,
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, false);
  assert(result.reason?.includes("could not determine"));
});

Deno.test("checkTokenWriteAuthorization: an invocation more than 20 user turns earlier in the same session still mints the token (web-jam-tools#956)", () => {
  const entries: TranscriptEntry[] = [
    { type: "user", message: { role: "user", content: "/file-issue old filing" } },
    { type: "assistant", message: { role: "assistant", content: "filed old issue" } },
  ];
  // Add well over 20 subsequent user turns of ordinary chat — a long /design-issue run settling
  // decisions before filing at the end routinely does this, and none of it is a scope-ending event.
  for (let i = 0; i < 30; i++) {
    entries.push({
      type: "user",
      message: { role: "user", content: `unrelated chat message ${i + 1}` },
    });
    entries.push({
      type: "assistant",
      message: { role: "assistant", content: `assistant response ${i + 1}` },
    });
  }

  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, true);
  assertEquals(result.skill, "file-issue");
});

Deno.test("checkTokenWriteAuthorization: succeeds when filing skill invocation is within 20 turns (unchanged short-session case)", () => {
  const entries: TranscriptEntry[] = [
    { type: "user", message: { role: "user", content: "/design-issue plan the thing" } },
    { type: "assistant", message: { role: "assistant", content: "here is research" } },
  ];
  // Add 10 subsequent user turns (e.g. interactive Q&A during design-issue)
  for (let i = 0; i < 10; i++) {
    entries.push({
      type: "user",
      message: { role: "user", content: `design discussion ${i + 1}` },
    });
    entries.push({
      type: "assistant",
      message: { role: "assistant", content: `reply ${i + 1}` },
    });
  }

  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, true);
  assertEquals(result.skill, "design-issue");
});

Deno.test("checkTokenWriteAuthorization: refuses when isSubagentInvocation is true regardless of transcript content", () => {
  const entries: TranscriptEntry[] = [
    { type: "user", message: { role: "user", content: "/file-issue do the thing" } },
  ];
  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "sess-1",
    isSubagentInvocation: true,
  });
  assertEquals(result.ok, false);
  assert(result.reason?.includes("dispatched subagent"));
});

Deno.test("checkTokenWriteAuthorization: refuses when ownConversationId is undetermined", () => {
  const result = checkTokenWriteAuthorization({
    entries: [],
    ownConversationId: null,
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, false);
  assert(result.reason?.includes("could not determine"));
});

Deno.test("checkTokenWriteAuthorization: finds the most recent authorizing turn, skipping a subagent's interleaved sidechain turns", () => {
  const entries: TranscriptEntry[] = [
    { type: "user", message: { role: "user", content: "/file-issue add a thing" } },
    { type: "user", isSidechain: true, message: { role: "user", content: "/file-issue a decoy" } },
    { type: "assistant", isSidechain: true, message: { role: "assistant", content: "working" } },
  ];
  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, true);
  assertEquals(result.skill, "file-issue");
});

Deno.test("checkTokenWriteAuthorization: Antigravity entries only count when conversationId matches", () => {
  const entries: TranscriptEntry[] = [
    {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      step_index: 0,
      content: "/design-issue plan a thing",
      conversationId: "parent-conv",
    },
    {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      step_index: 0,
      content: "/design-issue a subagent decoy",
      conversationId: "subagent-conv",
    },
  ];
  const result = checkTokenWriteAuthorization({
    entries,
    ownConversationId: "parent-conv",
    isSubagentInvocation: false,
  });
  assertEquals(result.ok, true);
  assertEquals(result.skill, "design-issue");
});

Deno.test("tailIsCurrentlySidechain: true only when the LAST entry is flagged isSidechain", () => {
  assertEquals(
    tailIsCurrentlySidechain([
      { type: "user", message: { role: "user", content: "hi" } },
      { type: "assistant", isSidechain: true, message: { role: "assistant", content: "hi" } },
    ]),
    true,
  );
  assertEquals(
    tailIsCurrentlySidechain([
      { type: "assistant", isSidechain: true, message: { role: "assistant", content: "hi" } },
      { type: "user", message: { role: "user", content: "hi" } },
    ]),
    false,
  );
  assertEquals(tailIsCurrentlySidechain([]), false);
});

Deno.test("resolveClaudeCodeWriteContext: returns null when no session id is given", async () => {
  const result = await resolveClaudeCodeWriteContext("");
  assertEquals(result, null);
});

Deno.test("resolveClaudeCodeWriteContext: returns null when no matching transcript file exists", async () => {
  const result = await resolveClaudeCodeWriteContext(
    "definitely-not-a-real-session-id-web-jam-tools-808",
  );
  assertEquals(result, null);
});

Deno.test("authorizeWrite: end-to-end via an explicit in-process transcriptPath option (no CLI flag exists for this — web-jam-tools#866)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/transcript.jsonl`;
    await Deno.writeTextFile(
      path,
      json(
        ...claudeRows("test-conv", [{
          type: "user",
          origin: { kind: "human" },
          message: { role: "user", content: "/file-issue thing" },
        }]),
      ),
    );
    emptyHistory(dir);
    const result = await authorizeWrite({
      home: dir,
      sessionId: "irrelevant-since-transcript-path-given",
      transcriptPath: path,
      conversationId: "test-conv",
    });
    assertEquals(result.ok, true);
    assertEquals(result.skill, "file-issue");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("authorizeWrite: refuses (fails closed) when the transcript cannot be read and the own conversation identity cannot be established — outcome 3", async () => {
  const result = await authorizeWrite({
    sessionId: "",
    transcriptPath: "/nonexistent/web-jam-tools-920/transcript.jsonl",
  });
  assertEquals(result.ok, false);
  assert(result.reason?.includes("could not determine"));
});

Deno.test("authorizeWrite: refuses (fails closed) when the transcript cannot be read even though the conversation identity is known — outcome 3", async () => {
  const result = await authorizeWrite({
    sessionId: "known-session",
    transcriptPath: "/nonexistent/web-jam-tools-920/transcript.jsonl",
    conversationId: "known-conv",
  });
  assertEquals(result.ok, false);
  assert(result.reason?.includes("no /design-issue invocation, and no /file-issue invocation"));
});

// --- Round-trip integration tests with hook and reader (web-jam-tools#595) ---

Deno.test("Round-trip: written token allows matching issue_write create without a prompt", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/round-trip-token.json`;
  try {
    await writeApprovalToken({
      sessionId: "sess-round-trip",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Approved title A", "Approved title B"],
      tokenPath,
    });

    // 1. Direct reader check
    const payload = JSON.stringify({
      session_id: "sess-round-trip",
      tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
      tool_input: {
        method: "create",
        owner: "WebJamApps",
        repo: "web-jam-tools",
        title: "Approved title A",
      },
    });
    const decision = checkIssueApprovalToken(payload, tokenPath, Date.now());
    assert(decision.startsWith("ALLOW:"));

    // 2. End-to-end hook check
    const res = await runHook(
      {
        session_id: "sess-round-trip",
        tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
        tool_input: {
          method: "create",
          owner: "WebJamApps",
          repo: "web-jam-tools",
          title: "Approved title A",
        },
      },
      tokenPath,
    );

    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assertEquals(parsed.hookSpecificOutput.permissionDecision, "allow");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Round-trip: written token DENIES unapproved title", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/round-trip-unapproved.json`;
  try {
    await writeApprovalToken({
      sessionId: "sess-round-trip",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Approved title A"],
      tokenPath,
    });

    const res = await runHook(
      {
        session_id: "sess-round-trip",
        tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
        tool_input: {
          method: "create",
          owner: "WebJamApps",
          repo: "web-jam-tools",
          title: "Unapproved title",
        },
      },
      tokenPath,
    );

    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assertEquals(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert(parsed.hookSpecificOutput.permissionDecisionReason.includes("not among the titles"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Round-trip: written token DENIES when token is expired", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/round-trip-expired.json`;
  try {
    await writeApprovalToken({
      sessionId: "sess-round-trip",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Approved title A"],
      expiresAt: new Date(Date.now() - 3600_000).toISOString(), // expired 1 hour ago
      tokenPath,
    });

    const res = await runHook(
      {
        session_id: "sess-round-trip",
        tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
        tool_input: {
          method: "create",
          owner: "WebJamApps",
          repo: "web-jam-tools",
          title: "Approved title A",
        },
      },
      tokenPath,
    );

    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assertEquals(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert(parsed.hookSpecificOutput.permissionDecisionReason.includes("expired"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Round-trip: written token DENIES when session ID does not match", async () => {
  const dir = await Deno.makeTempDir();
  const tokenPath = `${dir}/round-trip-session.json`;
  try {
    await writeApprovalToken({
      sessionId: "sess-authorizing",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Approved title A"],
      tokenPath,
    });

    const res = await runHook(
      {
        session_id: "sess-other-session",
        tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
        tool_input: {
          method: "create",
          owner: "WebJamApps",
          repo: "web-jam-tools",
          title: "Approved title A",
        },
      },
      tokenPath,
    );

    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assertEquals(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert(parsed.hookSpecificOutput.permissionDecisionReason.includes("different session"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- Per-session hook regression tests (web-jam-tools#1158) ---
//
// Every test above that exercises the hook sets ISSUE_APPROVAL_TOKEN_PATH, which keeps its
// pre-existing single-file override meaning untouched by this change. These tests instead point HOME
// at a temp dir and leave ISSUE_APPROVAL_TOKEN_PATH unset, so the hook resolves each call's token
// file from its own session id — this is the actual regression: on the pre-#1158 code, two concurrent
// sessions shared one file and the second write silently clobbered the first session's approval.

/** Like runHook() above, but drives the real per-session default path instead of the
 * ISSUE_APPROVAL_TOKEN_PATH single-file override: sets HOME to `home` and ensures
 * ISSUE_APPROVAL_TOKEN_PATH is NOT inherited into the child process. */
async function runHookWithHome(
  payload: Record<string, unknown>,
  home: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const input = JSON.stringify(payload);
  const env: Record<string, string> = { ...Deno.env.toObject(), HOME: home };
  delete env["ISSUE_APPROVAL_TOKEN_PATH"];
  const cmd = new Deno.Command("bash", {
    args: [HOOK_PATH],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env,
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

Deno.test("Two-session regression (web-jam-tools#1158): concurrent sessions A and B each pass the hook for their own approved title", async () => {
  await withHomeAndNoOverride(async (homeDir) => {
    await writeApprovalToken({
      sessionId: "session-A",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Title A"],
    });
    await writeApprovalToken({
      sessionId: "session-B",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Title B"],
    });

    const resA = await runHookWithHome({
      session_id: "session-A",
      tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
      tool_input: {
        method: "create",
        owner: "WebJamApps",
        repo: "web-jam-tools",
        title: "Title A",
      },
    }, homeDir);
    assertEquals(resA.code, 0, resA.stderr);
    assertEquals(JSON.parse(resA.stdout).hookSpecificOutput.permissionDecision, "allow");

    const resB = await runHookWithHome({
      session_id: "session-B",
      tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
      tool_input: {
        method: "create",
        owner: "WebJamApps",
        repo: "web-jam-tools",
        title: "Title B",
      },
    }, homeDir);
    assertEquals(resB.code, 0, resB.stderr);
    assertEquals(JSON.parse(resB.stdout).hookSpecificOutput.permissionDecision, "allow");

    // Cross-check: session A's token must not accidentally cover session B's title, or vice versa —
    // this is what the pre-#1158 shared single file could never guarantee.
    const resACrossTitle = await runHookWithHome({
      session_id: "session-A",
      tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
      tool_input: {
        method: "create",
        owner: "WebJamApps",
        repo: "web-jam-tools",
        title: "Title B",
      },
    }, homeDir);
    assertEquals(JSON.parse(resACrossTitle.stdout).hookSpecificOutput.permissionDecision, "deny");
  });
});

Deno.test("Hook (per-session default, no override): DENIES (fails closed) when session id is path-unsafe", async () => {
  const homeDir = await Deno.makeTempDir();
  try {
    const res = await runHookWithHome({
      session_id: "../evil",
      tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
      tool_input: {
        method: "create",
        owner: "WebJamApps",
        repo: "web-jam-tools",
        title: "Any title",
      },
    }, homeDir);
    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assertEquals(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert(
      parsed.hookSpecificOutput.permissionDecisionReason.includes("not safe to use as a filename"),
    );
  } finally {
    await Deno.remove(homeDir, { recursive: true });
  }
});

Deno.test("Hook (per-session default, no override): DENIES (fails closed) when no session id is provided at all", async () => {
  const homeDir = await Deno.makeTempDir();
  try {
    const res = await runHookWithHome({
      tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
      tool_input: {
        method: "create",
        owner: "WebJamApps",
        repo: "web-jam-tools",
        title: "Any title",
      },
    }, homeDir);
    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assertEquals(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert(parsed.hookSpecificOutput.permissionDecisionReason.includes("No session id"));
  } finally {
    await Deno.remove(homeDir, { recursive: true });
  }
});

Deno.test("Hook (per-session default, no override): DENIES (fails closed) with a clear reason when the session has no token file at all", async () => {
  const homeDir = await Deno.makeTempDir();
  try {
    const res = await runHookWithHome({
      session_id: "session-with-no-token",
      tool_name: "mcp__claude_ai_GitHub_MCP__issue_write",
      tool_input: {
        method: "create",
        owner: "WebJamApps",
        repo: "web-jam-tools",
        title: "Any title",
      },
    }, homeDir);
    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assertEquals(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert(parsed.hookSpecificOutput.permissionDecisionReason.includes("No approval token found"));
  } finally {
    await Deno.remove(homeDir, { recursive: true });
  }
});

// --- Fix for two real refusals hit on 2026-09-12: replace the exact-phrase list with a regex ---
//
// "create an issue for JaMmusic then for the work you want to dispatch to Terra" was refused before
// web-jam-tools#975 merged; "please create a new issue to constrain adding to memory..." was STILL
// refused after #975 merged, because of the leading "please" AND the word "new". A one-phrase-at-a-time
// literal list can never keep up, so FILE_ISSUE_INVOCATION_RE recognizes the SHAPE of an invocation
// instead. These tests cover the full must-match / must-not-match matrix Josh specified.

Deno.test("FILE_ISSUE_INVOCATION_RE: must-match — the four phrases that worked before this change (no regression)", () => {
  assertEquals(filingSkillInvoked("file an issue"), "file-issue");
  assertEquals(filingSkillInvoked("open an issue"), "file-issue");
  assertEquals(filingSkillInvoked("draft an issue"), "file-issue");
  assertEquals(filingSkillInvoked("create an issue"), "file-issue");
});

Deno.test("FILE_ISSUE_INVOCATION_RE: must-match — the real phrasings Josh was refused on today", () => {
  // Refused before web-jam-tools#975 merged.
  assertEquals(
    filingSkillInvoked(
      "create an issue for JaMmusic then for the work you want to dispatch to Terra",
    ),
    "file-issue",
  );
  // Still refused after #975 merged (leading "please" AND the word "new").
  assertEquals(
    filingSkillInvoked("please create a new issue to constrain adding to memory"),
    "file-issue",
  );
});

Deno.test("FILE_ISSUE_INVOCATION_RE: must-match — additional shapes the regex is meant to cover", () => {
  assertEquals(filingSkillInvoked("can you open a ticket for this"), "file-issue");
  assertEquals(filingSkillInvoked("please file a bug"), "file-issue");
  assertEquals(filingSkillInvoked("make a new ticket"), "file-issue");
  assertEquals(filingSkillInvoked("log an issue"), "file-issue");
  assertEquals(filingSkillInvoked("raise a ticket"), "file-issue");
  assertEquals(filingSkillInvoked("could you please draft an issue"), "file-issue");
  // Case-insensitive.
  assertEquals(filingSkillInvoked("Create An Issue"), "file-issue");
  // "can you file an issue later" is now a real match (see the updated NOT-recognized test above) —
  // the shape-based regex deliberately recognizes a "can you ..." opener.
  assertEquals(filingSkillInvoked("can you file an issue later"), "file-issue");
});

Deno.test('FILE_ISSUE_INVOCATION_RE: must-match — leading affirmation prefixes (web-jam-tools#1000 "Widen file-issue natural-language matcher: leading affirmation + bounded filler words")', () => {
  // The real message Josh was refused on: an intervening "the new" between verb and noun (already
  // fit the old fixed determiner+adjective shape), defeated ONLY by the leading "yes".
  assertEquals(
    filingSkillInvoked(
      "yes file the new issue and link it to the Epic https://github.com/WebJamApps/web-jam-tools/issues/982",
    ),
    "file-issue",
  );
  assertEquals(filingSkillInvoked("yes, open a ticket for it"), "file-issue");
  assertEquals(filingSkillInvoked("ok create the new bug report"), "file-issue");
  assertEquals(filingSkillInvoked("okay, file an issue"), "file-issue");
  assertEquals(filingSkillInvoked("yeah file a ticket"), "file-issue");
  assertEquals(filingSkillInvoked("sure, create an issue"), "file-issue");
  assertEquals(filingSkillInvoked("yep file the bug"), "file-issue");
});

Deno.test("FILE_ISSUE_INVOCATION_RE: must-match — a small bounded number of filler words between verb and noun", () => {
  assertEquals(filingSkillInvoked("file an issue"), "file-issue");
  assertEquals(filingSkillInvoked("file the issue"), "file-issue");
  assertEquals(filingSkillInvoked("file a new issue"), "file-issue");
  assertEquals(filingSkillInvoked("go ahead and file the bug"), "file-issue");
  assertEquals(filingSkillInvoked("file another separate follow-up issue"), "file-issue");
  // "quick" was a filler on dev before the bounded repeat replaced the fixed slot — no regression.
  assertEquals(filingSkillInvoked("file a quick issue"), "file-issue");
  assertEquals(filingSkillInvoked("create a quick ticket"), "file-issue");
});

Deno.test("FILE_ISSUE_INVOCATION_RE: must-NOT-match — a demonstrative (this/that) points at an existing issue, not a request to file one", () => {
  assertEquals(filingSkillInvoked("add that issue to the Epic"), null);
  assertEquals(filingSkillInvoked("add this issue to the milestone"), null);
  assertEquals(filingSkillInvoked("open this issue"), null);
  assertEquals(filingSkillInvoked("open that issue and read it"), null);
  assertEquals(filingSkillInvoked("yes open this ticket"), null);
  assertEquals(filingSkillInvoked("make that bug reproducible"), null);
  assertEquals(filingSkillInvoked("log that bug in the notes"), null);
  assertEquals(filingSkillInvoked("write that ticket number down"), null);
});

Deno.test("FILE_ISSUE_INVOCATION_RE: must-NOT-match — mention-vs-use and non-invocation text", () => {
  // Mention, not use: neither opens with the verb, so neither can reach the alternation at all.
  assertEquals(filingSkillInvoked("I don't want you to file an issue"), null);
  assertEquals(filingSkillInvoked("the skill says to open an issue when..."), null);
  assertEquals(filingSkillInvoked("we discussed creating an issue yesterday"), null);
  // "issue" as a noun-only sentence opener ("issue an apology") is not a filing verb.
  assertEquals(filingSkillInvoked("issue an apology"), null);
  // No word boundary between the verb and the noun — not a real invocation.
  assertEquals(filingSkillInvoked("fileanissue"), null);
  // A different slash command opening the message is never a file-issue invocation.
  assertEquals(filingSkillInvoked("/work-issue web-jam-tools#800"), null);
  assertEquals(filingSkillInvoked("/book-gig next-weekend"), null);
});

Deno.test("FILE_ISSUE_INVOCATION_RE: must-NOT-match — negation, non-affirmative openers, and a verb/noun that are far apart", () => {
  // Negation must still refuse — "yes"/"ok" etc. are the ONLY recognized affirmation openers, and a
  // negating word right before the verb is not one of them, so the verb group never gets reached.
  assertEquals(filingSkillInvoked("don't file an issue"), null);
  assertEquals(filingSkillInvoked("do not file the issue"), null);
  assertEquals(filingSkillInvoked("no, don't create a ticket"), null);
  assertEquals(filingSkillInvoked("no, do not create the ticket"), null);
  assertEquals(filingSkillInvoked("yes, don't file the issue"), null);
  assertEquals(filingSkillInvoked("ok never file a bug"), null);
  // Preserve existing question behavior exactly: "can we ..." (not "can you ...") does not match,
  // and a question opener like "should we" does not match either — unchanged by this widening.
  assertEquals(filingSkillInvoked("should we file an issue?"), null);
  assertEquals(filingSkillInvoked("can we file an issue later?"), null);
  // Verb and noun far apart — the intervening word ("report") is not in the bounded filler list, so
  // the loop cannot skip past it to reach the noun.
  assertEquals(filingSkillInvoked("file the report and later issue a refund"), null);
});

Deno.test("FILE_ISSUE_INVOCATION_RE: must-match — plural nouns (Josh's 'file the issues' was refused a token write)", () => {
  assertEquals(filingSkillInvoked("file the issues"), "file-issue");
  assertEquals(filingSkillInvoked("yes file the issues"), "file-issue");
  assertEquals(filingSkillInvoked("create the tickets"), "file-issue");
  assertEquals(filingSkillInvoked("file the bugs"), "file-issue");
  assertEquals(filingSkillInvoked("file the bug reports"), "file-issue");
  assertEquals(filingSkillInvoked("please create new issues"), "file-issue");
});

Deno.test("FILE_ISSUE_INVOCATION_RE: must-NOT-match — the plural widening keeps the word boundary, filler list and start anchor", () => {
  // The optional "s" sits before the same trailing \b, so a longer word still fails.
  assertEquals(filingSkillInvoked("file an issued complaint"), null);
  assertEquals(filingSkillInvoked("file issuesx"), null);
  // "those" is not a filler word, so it points at existing issues rather than asking to file them.
  assertEquals(filingSkillInvoked("add those issues to the Epic"), null);
  // Mention, not use: the start anchor still refuses a verb that does not open the message.
  assertEquals(filingSkillInvoked("I don't want you to file the issues"), null);
});

Deno.test("checkTokenWriteAuthorization: three-outcome coverage — holds, does not hold, indeterminate", () => {
  // Outcome 1: condition holds — an authorizing natural-language invocation is found and authorizes.
  const holds = checkTokenWriteAuthorization({
    entries: [
      { type: "user", message: { role: "user", content: "please create a new issue for this" } },
    ],
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(holds.ok, true);
  assertEquals(holds.skill, "file-issue");

  // Outcome 2: condition does not hold — no authorizing invocation anywhere in the transcript.
  const doesNotHold = checkTokenWriteAuthorization({
    entries: [
      {
        type: "user",
        message: { role: "user", content: "we discussed creating an issue yesterday" },
      },
    ],
    ownConversationId: "sess-1",
    isSubagentInvocation: false,
  });
  assertEquals(doesNotHold.ok, false);
  assert(
    doesNotHold.reason?.includes("no /design-issue invocation, and no /file-issue invocation"),
  );

  // Outcome 3: indeterminate (own conversation identity cannot be established) — fails closed even
  // though an authorizing-shaped turn is present.
  const indeterminate = checkTokenWriteAuthorization({
    entries: [
      { type: "user", message: { role: "user", content: "please create a new issue for this" } },
    ],
    ownConversationId: null,
    isSubagentInvocation: false,
  });
  assertEquals(indeterminate.ok, false);
  assert(indeterminate.reason?.includes("could not determine"));
});

// --- Drift assertion between FILE_ISSUE_INVOCATION_RE and skills/file-issue/SKILL.md ---
//
// A regex's contract isn't "every literal phrase is traceable" the way the old array's was — it's
// "matches this shape". So the drift check ties the two artifacts together differently: (1) every
// filing verb SKILL.md documents must actually be one the regex recognizes,
// and (2) every worked example phrase the documentation quotes must actually be recognized by the
// regex. Either half failing means the doc comment and the code have drifted apart.

Deno.test("FILE_ISSUE_INVOCATION_RE and skills/file-issue/SKILL.md stay tied together (web-jam-tools#973-followup, #1239)", async () => {
  const skillMdPath = new URL(
    "../skills/file-issue/SKILL.md",
    import.meta.url,
  ).pathname;
  const skillMd = await Deno.readTextFile(skillMdPath);
  const descriptionLine = skillMd.split("\n").find((line) => line.startsWith("description:"));
  assert(descriptionLine, "skills/file-issue/SKILL.md must have a frontmatter description: line");

  // In web-jam-tools#1239 (standing-preamble-design-2026-08-08.md), skill descriptions are capped
  // (src/session-load/limits.json), and lists of trigger phrases / worked examples moved to the skill body
  // (under "## Description Detail & Triggers"). Look for the trigger text in the file.
  const triggersText = skillMd;

  // 1. Every filing verb SKILL.md documents must be an alternative FILE_ISSUE_INVOCATION_RE
  // actually recognizes.
  const verbListMatch = triggersText.match(/filing verb \(([^)]+)\)/);
  assert(
    verbListMatch,
    "skills/file-issue/SKILL.md must enumerate the recognized filing verbs in " +
      '"filing verb (...)" form',
  );
  const documentedVerbs = verbListMatch![1].split(",").map((v) => v.trim());
  assert(documentedVerbs.length > 0, "the documented filing verb list must not be empty");
  for (const verb of documentedVerbs) {
    assert(
      FILE_ISSUE_INVOCATION_RE.source.includes(verb),
      `Documented filing verb "${verb}" must appear in FILE_ISSUE_INVOCATION_RE's source, or the ` +
        `two have drifted apart`,
    );
  }

  // 2. Every worked example phrase in the trigger documentation must actually be recognized.
  const triggerSectionMatch = triggersText.match(/filing verb [^—]+— for example ([^—]+) —/);
  assert(
    triggerSectionMatch,
    "skills/file-issue/SKILL.md must contain the worked example trigger phrases",
  );
  const quotedExamples = [...triggerSectionMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert(
    quotedExamples.length >= 3,
    "skills/file-issue/SKILL.md must quote worked example phrases",
  );
  for (const phrase of quotedExamples) {
    assertEquals(
      filingSkillInvoked(phrase),
      "file-issue",
      `SKILL.md's worked example "${phrase}" must be recognized as a file-issue invocation by ` +
        `FILE_ISSUE_INVOCATION_RE, or the two have drifted apart`,
    );
  }
});

// --- Antigravity USER_REQUEST wrapper & plugin prefix tests ---

Deno.test("stripUserRequestWrapper: unwraps Antigravity USER_REQUEST block", () => {
  assertEquals(
    stripUserRequestWrapper("<USER_REQUEST>\n/webjam-tasks:file-issue\n</USER_REQUEST>"),
    "/webjam-tasks:file-issue",
  );
  assertEquals(
    stripUserRequestWrapper(
      "<USER_REQUEST>\nfile an issue for book-gig\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nsome metadata\n</ADDITIONAL_METADATA>",
    ),
    "file an issue for book-gig",
  );
  assertEquals(
    stripUserRequestWrapper("plain prompt text without wrapper"),
    "plain prompt text without wrapper",
  );
});

Deno.test("filingSkillInvoked: recognizes plugin-prefixed slash commands and USER_REQUEST wrappers", () => {
  assertEquals(filingSkillInvoked("/webjam-tasks:file-issue"), "file-issue");
  assertEquals(filingSkillInvoked("/webjam-tasks:design-issue"), "design-issue");
  assertEquals(
    filingSkillInvoked("<USER_REQUEST>\n/webjam-tasks:file-issue\n</USER_REQUEST>"),
    "file-issue",
  );
  assertEquals(
    filingSkillInvoked("<USER_REQUEST>\n/webjam-tasks:design-issue\n</USER_REQUEST>"),
    "design-issue",
  );
  assertEquals(
    filingSkillInvoked(
      "<USER_REQUEST>\nplease create a new issue for book-gig\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>",
    ),
    "file-issue",
  );
});

Deno.test("nonFilingSlashCommandInvoked: recognizes plugin-prefixed slash commands and USER_REQUEST wrappers", () => {
  assertEquals(nonFilingSlashCommandInvoked("/webjam-tasks:work-issue 123"), "/work-issue");
  assertEquals(nonFilingSlashCommandInvoked("/webjam-tasks:book-gig"), "/book-gig");
  assertEquals(
    nonFilingSlashCommandInvoked("<USER_REQUEST>\n/webjam-tasks:work-issue 123\n</USER_REQUEST>"),
    "/work-issue",
  );
  assertEquals(
    nonFilingSlashCommandInvoked("<USER_REQUEST>\n/webjam-tasks:file-issue\n</USER_REQUEST>"),
    null,
  );
});

Deno.test("checkTokenWriteAuthorization: authorizes when Antigravity USER_REQUEST carries /webjam-tasks:file-issue", () => {
  const agyEntry: TranscriptEntry = {
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    step_index: 0,
    conversationId: "test-conversation-id",
    content:
      "<USER_REQUEST>\n/webjam-tasks:file-issue\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>",
  };

  const res = checkTokenWriteAuthorization({
    entries: [agyEntry],
    ownConversationId: "test-conversation-id",
    isSubagentInvocation: false,
  });

  assertEquals(res.ok, true);
  assertEquals(res.skill, "file-issue");
});

// --- Antigravity subagent detection from the surface's own spawn record ---

const AGY_PARENT = "11111111-1111-4111-8111-111111111111";
const AGY_CHILD = "22222222-2222-4222-8222-222222222222";

/** Builds `<tmp>/brain/<id>/.system_generated/logs/transcript_full.jsonl` for each conversation,
 * and the parent's spawn record for the child when `withSpawnRecord` is set. */
async function makeAgyBrain(
  prompts: Record<string, string>,
  withSpawnRecord: boolean,
): Promise<{ root: string; brain: string; transcript: (id: string) => string }> {
  const root = await Deno.makeTempDir();
  emptyHistory(root);
  const brain = `${root}/brain`;
  const transcript = (id: string) => `${brain}/${id}/.system_generated/logs/transcript_full.jsonl`;
  for (const [id, prompt] of Object.entries(prompts)) {
    await Deno.mkdir(`${brain}/${id}/.system_generated/logs`, { recursive: true });
    await Deno.writeTextFile(
      transcript(id),
      JSON.stringify({
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        step_index: 0,
        created_at: "2026-12-01T01:00:00Z",
        content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
      }) + "\n",
    );
  }
  if (withSpawnRecord) {
    await Deno.mkdir(`${brain}/${AGY_PARENT}/.system_generated/subagents`, { recursive: true });
    await Deno.writeTextFile(
      `${brain}/${AGY_PARENT}/.system_generated/subagents/${AGY_CHILD}.json`,
      JSON.stringify({ conversationId: AGY_CHILD, state: "SUBAGENT_STATE_ALIVE" }),
    );
  }
  return { root, brain, transcript };
}

Deno.test("antigravityBrainRoot: returns the brain directory of an Antigravity transcript path, null otherwise", () => {
  assertEquals(
    antigravityBrainRoot(
      `/home/j/.gemini/antigravity-cli/brain/${AGY_CHILD}/.system_generated/logs/transcript_full.jsonl`,
    ),
    "/home/j/.gemini/antigravity-cli/brain",
  );
  assertEquals(antigravityBrainRoot("/home/j/.claude/projects/-home-j/abc.jsonl"), null);
  assertEquals(antigravityBrainRoot(""), null);
});

Deno.test("isAntigravitySubagentConversation: true when a parent's spawn record names the conversation", async () => {
  const { root, brain } = await makeAgyBrain({ [AGY_PARENT]: "hi", [AGY_CHILD]: "task" }, true);
  try {
    assertEquals(await isAntigravitySubagentConversation(brain, AGY_CHILD), true);
    assertEquals(await isAntigravitySubagentConversation(brain, AGY_PARENT), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("isAntigravitySubagentConversation: null (could not look) for an unreadable brain directory or empty id", async () => {
  assertEquals(
    await isAntigravitySubagentConversation("/definitely/not/a/brain/dir", AGY_CHILD),
    null,
  );
  const { root, brain } = await makeAgyBrain({ [AGY_PARENT]: "hi" }, false);
  try {
    assertEquals(await isAntigravitySubagentConversation(brain, ""), null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const prompt of [
    "/file-issue for the audit summary",
    "/webjam-tasks:file-issue for the audit summary",
    "/design-issue web-jam-tools#1108",
    "File an issue for the audit summary",
  ]
) {
  Deno.test(`authorizeWrite: refuses an Antigravity subagent whose parent-composed prompt reads "${prompt}"`, async () => {
    const { root, transcript } = await makeAgyBrain(
      { [AGY_PARENT]: "hi", [AGY_CHILD]: prompt },
      true,
    );
    try {
      const result = await authorizeWrite({
        sessionId: "",
        transcriptPath: transcript(AGY_CHILD),
        conversationId: AGY_CHILD,
      });
      assertEquals(result.ok, false);
      assert(result.reason?.includes("subagent"));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("authorizeWrite: authorizes a main Antigravity conversation whose own turn invoked /file-issue", async () => {
  const { root, transcript } = await makeAgyBrain(
    { [AGY_PARENT]: "/webjam-tasks:file-issue", [AGY_CHILD]: "task" },
    true,
  );
  try {
    const result = await authorizeWrite({
      sessionId: "",
      transcriptPath: transcript(AGY_PARENT),
      home: root,
      conversationId: AGY_PARENT,
    });
    assertEquals(result.ok, true);
    assertEquals(result.skill, "file-issue");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (const ownIdentity of [AGY_PARENT, "unknown-session", "broken-codex"] as const) {
  Deno.test(`CLI discovery: shared agy record with own identity ${ownIdentity}`, async () => {
    const { root, transcript } = await makeAgyBrain({ [AGY_PARENT]: "/file-issue" }, false);
    const recordPath = `${root}/agy-record.jsonl`;
    const tokenPath = `${root}/token.json`;
    try {
      await Deno.writeTextFile(
        recordPath,
        JSON.stringify({
          conversationId: AGY_PARENT,
          transcriptPath: transcript(AGY_PARENT),
        }) + "\n",
      );
      // The skill-run hook hands the writer its conversation (web-jam-tools#1846).
      const env: Record<string, string> = {
        ...envWithoutAmbientSessionId(),
        HOME: root,
        CODEX_HOME: root,
        AGY_HOOK_RECORD_PATH: recordPath,
        AGY_CONVERSATION_ID: AGY_PARENT,
        AGY_TRANSCRIPT_PATH: transcript(AGY_PARENT),
      };
      if (ownIdentity === "broken-codex") env.CODEX_THREAD_ID = AGY_PARENT;
      const res = await runCli([
        "--session-id",
        ownIdentity === "broken-codex" ? AGY_PARENT : ownIdentity,
        "--repo",
        "WebJamApps/web-jam-tools",
        "--title",
        "Approved task",
        "--token-path",
        tokenPath,
      ], env);
      assertEquals(res.code, ownIdentity === AGY_PARENT ? 0 : 1, res.stderr);
      assertEquals(loadToken(tokenPath) !== null, ownIdentity === AGY_PARENT);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

// --- The writer reads the conversation the skill-run hook hands it (web-jam-tools#1846) ---
//
// The twelve cases of web-jam-tools#1846, run through the CLI with AGY_CONVERSATION_ID=conv-a and
// AGY_TRANSCRIPT_PATH set to conv-a's transcript unless a case says otherwise. The issue's literal
// paths sit under /home/joshua/.gemini/antigravity-cli/brain; here the same layout sits under a
// temporary brain root, and the rows that name no path are written word for word.

const GMAIL_PROBE_ROW =
  '{"timestamp":"2026-11-18T01:10:57.943Z","event":"PreToolUse","matcher":".*","targetHookPath":"/home/joshua/.claude/hooks/block-agy-gmail-send-delete.sh","toolCall":{"name":"run_command"}}';
const TEST_ROW =
  '{"conversationId":null,"toolCall":{"name":"run_command","args":{"CommandLine":"bash /tmp/private-folder-guard-x/shell-syntax-2.sh","Cwd":"/tmp"}}}';

type RowBuilder = (id: string, transcriptOf?: string) => string;

interface ConversationCase {
  name: string;
  /** The record's lines, or null for no record file. */
  record: ((row: RowBuilder) => string[]) | null;
  /** Environment changes; null removes the variable. */
  env?: Record<string, string | null>;
  /** conv-a is a helper that conv-p started. */
  helper?: boolean;
  writes: boolean;
}

const CONVERSATION_CASES: ConversationCase[] = [
  {
    name: "1, a conv-a row then a Gmail probe row last",
    record: (row) => [row("conv-a"), GMAIL_PROBE_ROW],
    writes: true,
  },
  {
    name: "2, a conv-a row then a conv-b row last",
    record: (row) => [row("conv-a"), row("conv-b")],
    writes: true,
  },
  {
    name: "3, a conv-a row then a test row last",
    record: (row) => [row("conv-a"), TEST_ROW],
    writes: true,
  },
  {
    name: "4, AGY_CONVERSATION_ID unset",
    record: (row) => [row("conv-a")],
    env: { AGY_CONVERSATION_ID: null },
    writes: false,
  },
  {
    name: "5, AGY_CONVERSATION_ID empty",
    record: (row) => [row("conv-a")],
    env: { AGY_CONVERSATION_ID: "" },
    writes: false,
  },
  {
    name: "6, AGY_TRANSCRIPT_PATH unset",
    record: (row) => [row("conv-a")],
    env: { AGY_TRANSCRIPT_PATH: null },
    writes: false,
  },
  { name: "7, only conv-b rows", record: (row) => [row("conv-b"), row("conv-b")], writes: false },
  {
    name: "8, a conv-a row naming conv-b's transcript",
    record: (row) => [row("conv-a", "conv-b")],
    writes: false,
  },
  {
    name: "9, the conv-a row and a line {broken",
    record: (row) => [row("conv-a"), "{broken"],
    writes: false,
  },
  {
    name: "10, the conv-a row and a line []",
    record: (row) => [row("conv-a"), "[]"],
    writes: false,
  },
  { name: "11, no record file", record: null, writes: false },
  {
    name: "12, conv-a is a helper conv-p started",
    record: (row) => [row("conv-a")],
    helper: true,
    writes: false,
  },
];

/** The CLI's environment for one case: nothing from this machine's agy or session state leaks in. */
function agyCaseEnv(root: string, changes: Record<string, string | null>): Record<string, string> {
  const env = envWithoutAmbientSessionId();
  for (
    const name of [
      "AGY_CONVERSATION_ID",
      "AGY_TRANSCRIPT_PATH",
      "AGY_HOOK_RECORD_PATH",
      "ISSUE_APPROVAL_TOKEN_PATH",
      "WRITE_ISSUE_APPROVAL_TOKEN_TEST_TRANSCRIPT_PATH",
      "WRITE_ISSUE_APPROVAL_TOKEN_TEST_CONVERSATION_ID",
    ]
  ) delete env[name];
  env.HOME = root;
  env.CODEX_HOME = root;
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
  return env;
}

for (const c of CONVERSATION_CASES) {
  Deno.test(`CLI on agy, case ${c.name}: ${c.writes ? "writes a token from conv-a's transcript" : "writes no token"}`, async () => {
    const root = await Deno.makeTempDir();
    emptyHistory(root);
    const brain = `${root}/brain`;
    const transcript = (id: string) =>
      `${brain}/${id}/.system_generated/logs/transcript_full.jsonl`;
    // Only conv-a's own turn invoked /file-issue, so a token can come from conv-a's transcript alone.
    const prompts = {
      "conv-a": "/file-issue for the approved plan",
      "conv-b": "hi",
      "conv-p": "hi",
    };
    for (const [id, prompt] of Object.entries(prompts)) {
      await Deno.mkdir(`${brain}/${id}/.system_generated/logs`, { recursive: true });
      await Deno.writeTextFile(
        transcript(id),
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          step_index: 0,
          created_at: "2026-12-01T01:00:00Z",
          content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
        }) + "\n",
      );
    }
    if (c.helper) {
      await Deno.mkdir(`${brain}/conv-p/.system_generated/subagents`, { recursive: true });
      await Deno.writeTextFile(
        `${brain}/conv-p/.system_generated/subagents/conv-a.json`,
        JSON.stringify({ conversationId: "conv-a", state: "SUBAGENT_STATE_ALIVE" }),
      );
    }
    const recordPath = `${root}/agy-hook-invocations.jsonl`;
    if (c.record) {
      const row: RowBuilder = (id, transcriptOf = id) =>
        JSON.stringify({ conversationId: id, transcriptPath: transcript(transcriptOf) });
      await Deno.writeTextFile(recordPath, c.record(row).join("\n") + "\n");
    }
    const tokenPath = `${root}/token.json`;
    try {
      const res = await runCli(
        [
          "--session-id",
          "conv-a",
          "--repo",
          "WebJamApps/web-jam-tools",
          "--title",
          "Approved task",
          "--token-path",
          tokenPath,
        ],
        agyCaseEnv(root, {
          AGY_HOOK_RECORD_PATH: recordPath,
          AGY_CONVERSATION_ID: "conv-a",
          AGY_TRANSCRIPT_PATH: transcript("conv-a"),
          ...c.env,
        }),
      );
      assertEquals(res.code, c.writes ? 0 : 1, res.stderr);
      assertEquals(loadToken(tokenPath)?.session_id ?? null, c.writes ? "conv-a" : null);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("resolveAntigravityWriteContext: marks the recorded conversation a subagent from its spawn record", async () => {
  const { root, transcript } = await makeAgyBrain(
    { [AGY_PARENT]: "hi", [AGY_CHILD]: "/file-issue x" },
    true,
  );
  const recordPath = `${root}/agy-hook-invocations.jsonl`;
  const original = Deno.env.get("AGY_HOOK_RECORD_PATH");
  try {
    for (const [id, expected] of [[AGY_CHILD, true], [AGY_PARENT, false]] as const) {
      await Deno.writeTextFile(
        recordPath,
        JSON.stringify({ conversationId: id, transcriptPath: transcript(id) }) + "\n",
      );
      Deno.env.set("AGY_HOOK_RECORD_PATH", recordPath);
      const ctx = await resolveAntigravityWriteContext();
      assertEquals(ctx?.ownConversationId, id);
      assertEquals(ctx?.isSubagentInvocation, expected);
    }
  } finally {
    if (original === undefined) Deno.env.delete("AGY_HOOK_RECORD_PATH");
    else Deno.env.set("AGY_HOOK_RECORD_PATH", original);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("resolveAntigravityWriteContext: fails closed when the recorded transcript is outside the brain layout", async () => {
  const root = await Deno.makeTempDir();
  const transcriptPath = `${root}/elsewhere.jsonl`;
  await Deno.writeTextFile(
    transcriptPath,
    JSON.stringify({
      type: "USER_INPUT",
      content: "<USER_REQUEST>\n/file-issue\n</USER_REQUEST>",
    }) +
      "\n",
  );
  const recordPath = `${root}/agy-hook-invocations.jsonl`;
  await Deno.writeTextFile(
    recordPath,
    JSON.stringify({ conversationId: AGY_PARENT, transcriptPath }) + "\n",
  );
  const original = Deno.env.get("AGY_HOOK_RECORD_PATH");
  try {
    Deno.env.set("AGY_HOOK_RECORD_PATH", recordPath);
    const ctx = await resolveAntigravityWriteContext();
    assertEquals(ctx?.isSubagentInvocation, true);
  } finally {
    if (original === undefined) Deno.env.delete("AGY_HOOK_RECORD_PATH");
    else Deno.env.set("AGY_HOOK_RECORD_PATH", original);
    await Deno.remove(root, { recursive: true });
  }
});
