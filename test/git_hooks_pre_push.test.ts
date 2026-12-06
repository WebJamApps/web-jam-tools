// test/git_hooks_pre_push.test.ts — web-jam-tools#1404
// Tests for git-hooks/pre-push machine-wide push-time secret scanner.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";

const ROOT_DIR = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "..");
const HOOK_PATH = path.join(ROOT_DIR, "git-hooks", "pre-push");
const MASTER_CONFIG = path.join(ROOT_DIR, ".gitleaks.toml");
const ZERO_OID = "0000000000000000000000000000000000000000";

interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCmd(
  cmd: string[],
  cwd?: string,
  stdinText?: string,
  env?: Record<string, string>,
): Promise<CmdResult> {
  const command = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    cwd: cwd ?? ROOT_DIR,
    stdin: stdinText !== undefined ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
    env: {
      ...Deno.env.toObject(),
      ...env,
    },
  });

  const child = command.spawn();
  if (stdinText !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdinText));
    await writer.close();
  }

  const output = await child.output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

async function createStub(
  dir: string,
  exitCode: number,
  outputMessage = "",
  scriptName = "stub-gitleaks.sh",
  logName = "gitleaks-call.log",
): Promise<{ stubPath: string; logPath: string }> {
  const stubPath = path.join(dir, scriptName);
  const logPath = path.join(dir, logName);
  const scriptContent = `#!/usr/bin/env bash
for arg in "$@"; do
  printf '%s\\n' "$arg" >> "${logPath}"
done
printf '---END CALL---\\n' >> "${logPath}"
${outputMessage ? `printf '%s\\n' "${outputMessage}" >&2` : ""}
exit ${exitCode}
`;
  await Deno.writeTextFile(stubPath, scriptContent);
  await Deno.chmod(stubPath, 0o755);
  return { stubPath, logPath };
}

async function createCleanCopyStub(dir: string): Promise<string> {
  const { stubPath } = await createStub(dir, 0, "", "stub-copy-clean.sh", "copy-clean.log");
  return stubPath;
}

async function git(dir: string, ...args: string[]): Promise<string> {
  const res = await runCmd(["git", ...args], dir);
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${dir}: ${res.stderr}`);
  }
  return res.stdout.trim();
}

/** Initialise a throwaway repository with a fixed identity and no signing. */
async function initRepo(dir: string): Promise<void> {
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test User");
  await git(dir, "config", "commit.gpgsign", "false");
  await git(dir, "config", "tag.gpgsign", "false");
}

type FileSpec = string | { symlinkTo: string } | null;

/**
 * Apply file changes (string = write, `{ symlinkTo }` = symbolic link, null = delete) and commit.
 * Returns the new commit id.
 */
async function commitFiles(
  dir: string,
  files: Record<string, FileSpec>,
  message: string,
): Promise<string> {
  for (const [rel, spec] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    if (spec === null) {
      await Deno.remove(abs);
      continue;
    }
    await Deno.mkdir(path.dirname(abs), { recursive: true });
    if (typeof spec === "string") {
      await Deno.writeTextFile(abs, spec);
    } else {
      await Deno.symlink(spec.symlinkTo, abs);
    }
  }
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "--allow-empty", "-m", message);
  return await git(dir, "rev-parse", "HEAD");
}

/** A repository with two clean commits on `main`. */
async function cleanRepo(dir: string): Promise<{ base: string; next: string }> {
  await initRepo(dir);
  const base = await commitFiles(dir, { "README.md": "base\n" }, "base");
  const next = await commitFiles(dir, { "README.md": "base\nnext\n" }, "next");
  return { base, next };
}

async function fileExists(p: string): Promise<boolean> {
  return await Deno.stat(p).then(() => true).catch(() => false);
}

interface HookRun extends CmdResult {
  scannerCalled: boolean;
  scannerLog: string;
}

/** Run the hook with stubbed (clean) scanners and report whether the credential scanner ran. */
async function runHookWithStubs(
  dir: string,
  stdinText: string,
  remote = "origin",
  url = "/nonexistent/test.git",
): Promise<HookRun> {
  const stubDir = await Deno.makeTempDir({ prefix: "pre-push-stubs-" });
  try {
    const { stubPath, logPath } = await createStub(stubDir, 0);
    const copyStub = await createCleanCopyStub(stubDir);
    const res = await runCmd(
      ["bash", HOOK_PATH, remote, url],
      dir,
      stdinText,
      { GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub },
    );
    const scannerCalled = await fileExists(logPath);
    const scannerLog = scannerCalled ? await Deno.readTextFile(logPath) : "";
    return { ...res, scannerCalled, scannerLog };
  } finally {
    await Deno.remove(stubDir, { recursive: true }).catch(() => {});
  }
}

function assertSettingsRefusal(res: HookRun, ...mustMention: string[]): void {
  assertEquals(res.code, 1, `expected refusal, got code ${res.code}: ${res.stderr}`);
  assertStringIncludes(res.stderr, "PUSH REFUSED");
  assertStringIncludes(res.stderr, "local settings file");
  for (const m of mustMention) assertStringIncludes(res.stderr, m);
  assert(!res.scannerCalled, "credential scanner must not run after a filename refusal");
}

function assertUnverifiedRefusal(res: HookRun, reason: string): void {
  assertEquals(res.code, 1, `expected refusal, got code ${res.code}: ${res.stderr}`);
  assertStringIncludes(res.stderr, "PUSH REFUSED");
  assertStringIncludes(res.stderr, "could not be verified");
  assertStringIncludes(res.stderr, reason);
  assert(!res.scannerCalled, "credential scanner must not run when history cannot be verified");
}

function assertContinued(res: HookRun): void {
  assertEquals(res.code, 0, `expected the push to continue: ${res.stderr}`);
  assert(!res.stderr.includes("PUSH REFUSED"), res.stderr);
}

// --- Preserved cases from install_git_secret_hook.test.ts ---

Deno.test("master .gitleaks.toml exists and has valid structure", async () => {
  const content = await Deno.readTextFile(MASTER_CONFIG);
  assertStringIncludes(content, "WebJamApps Gitleaks Configuration");
  assertStringIncludes(content, "google-api-key");
  assertStringIncludes(content, "github-pat");
  assert(
    !content.includes("webjam-fixture-ok"),
    ".gitleaks.toml must not contain webjam-fixture-ok",
  );
});

Deno.test("scripts/gitleaks.sh executes cleanly against repository", async () => {
  const res = await runCmd([
    "bash",
    path.join(ROOT_DIR, "scripts", "gitleaks.sh"),
    "--log-opts=-n 1",
  ]);
  assertEquals(res.code, 0, `gitleaks failed: ${res.stderr}`);
  const combined = `${res.stdout}\n${res.stderr}`;
  assertStringIncludes(combined, "no leaks found");
});

// --- Acceptance criteria tests for git-hooks/pre-push ---

Deno.test("refs/heads/feat <sha> refs/heads/feat 0000000000000000000000000000000000000000 scans <sha> --not --remotes", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-feat-new-" });
  try {
    const { next: sha } = await cleanRepo(tempDir);
    const { stubPath, logPath } = await createStub(tempDir, 0);
    const copyStub = await createCleanCopyStub(tempDir);

    const stdinLine = `refs/heads/feat ${sha} refs/heads/feat ${ZERO_OID}\n`;

    const res = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub },
    );

    assertEquals(res.code, 0, `Hook failed: ${res.stderr}`);
    const log = await Deno.readTextFile(logPath);
    assertStringIncludes(log, `--log-opts=${sha} --not --remotes`);
    assertStringIncludes(log, `--repo`);
    assertStringIncludes(log, tempDir);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("refs/heads/feat <new> refs/heads/feat <old> scans <old>..<new>", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-feat-update-" });
  try {
    const { base: oldSha, next: newSha } = await cleanRepo(tempDir);
    const { stubPath, logPath } = await createStub(tempDir, 0);
    const copyStub = await createCleanCopyStub(tempDir);

    const stdinLine = `refs/heads/feat ${newSha} refs/heads/feat ${oldSha}\n`;

    const res = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub },
    );

    assertEquals(res.code, 0, `Hook failed: ${res.stderr}`);
    const log = await Deno.readTextFile(logPath);
    assertStringIncludes(log, `--log-opts=${oldSha}..${newSha}`);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("(delete) 0000000000000000000000000000000000000000 refs/heads/feat <old> scans nothing for that line", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-delete-" });
  try {
    await runCmd(["git", "init", "-q"], tempDir);
    const { stubPath, logPath } = await createStub(tempDir, 0);

    const oldSha = "3333333333333333333333333333333333333333";
    const stdinLine = `(delete) ${ZERO_OID} refs/heads/feat ${oldSha}\n`;

    const res = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stubPath },
    );

    assertEquals(res.code, 0, `Hook failed: ${res.stderr}`);
    const logExists = await Deno.stat(logPath).then(() => true).catch(() => false);
    if (logExists) {
      const log = await Deno.readTextFile(logPath);
      assertEquals(log.trim(), "", "Delete ref should not trigger any gitleaks scan");
    }
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("refs/tags/v1 <sha> refs/tags/v1 0000000000000000000000000000000000000000 scans <sha> --not --remotes", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-tag-new-" });
  try {
    const { next: tagSha } = await cleanRepo(tempDir);
    await git(tempDir, "tag", "v1", tagSha);
    const { stubPath, logPath } = await createStub(tempDir, 0);
    const copyStub = await createCleanCopyStub(tempDir);

    const stdinLine = `refs/tags/v1 ${tagSha} refs/tags/v1 ${ZERO_OID}\n`;

    const res = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub },
    );

    assertEquals(res.code, 0, `Hook failed: ${res.stderr}`);
    const log = await Deno.readTextFile(logPath);
    assertStringIncludes(log, `--log-opts=${tagSha} --not --remotes`);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("Two lines in one push: both ranges are scanned, and any finding refuses the whole push", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-two-lines-" });
  try {
    const { base: sha1, next: sha2 } = await cleanRepo(tempDir);

    // Stub exits 2 (finding detected)
    const { stubPath, logPath } = await createStub(
      tempDir,
      2,
      "leak.ts:1 -> google-api-key",
    );

    const stdinContent = `refs/heads/branch-a ${sha1} refs/heads/branch-a ${ZERO_OID}\n` +
      `refs/heads/branch-b ${sha2} refs/heads/branch-b ${ZERO_OID}\n`;

    const res = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinContent,
      { GITLEAKS_SCRIPT: stubPath },
    );

    // Must be refused
    assertEquals(res.code, 2, "Push with finding must be refused with code 2");
    assertStringIncludes(res.stderr, "PUSH REFUSED");
    assertStringIncludes(res.stderr, "The way out");

    // Both ranges must have been scanned
    const log = await Deno.readTextFile(logPath);
    assertStringIncludes(log, `--log-opts=${sha1} --not --remotes`);
    assertStringIncludes(log, `--log-opts=${sha2} --not --remotes`);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("Empty standard input: the push proceeds", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-empty-stdin-" });
  try {
    await runCmd(["git", "init", "-q"], tempDir);
    const { stubPath, logPath } = await createStub(tempDir, 0);

    const res = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      "",
      { GITLEAKS_SCRIPT: stubPath },
    );

    assertEquals(res.code, 0, `Push with empty stdin should proceed: ${res.stderr}`);
    const logExists = await Deno.stat(logPath).then(() => true).catch(() => false);
    if (logExists) {
      const log = await Deno.readTextFile(logPath);
      assertEquals(log.trim(), "", "Empty stdin should not call scanner");
    }
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("Stubbed scripts/gitleaks.sh exit 0: proceeds; exit 2: refused with way out; exit 1: refused naming failure; script missing: refused", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-outcomes-" });
  try {
    const { next: sha } = await cleanRepo(tempDir);
    const copyStub = await createCleanCopyStub(tempDir);
    const stdinLine = `refs/heads/main ${sha} refs/heads/main ${ZERO_OID}\n`;

    // 1. Exit 0: proceeds
    const { stubPath: stub0 } = await createStub(tempDir, 0);
    const res0 = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stub0, CHECK_COPIES_SCRIPT: copyStub },
    );
    assertEquals(res0.code, 0);

    // 2. Exit 2: refused with the way out printed
    const { stubPath: stub2 } = await createStub(
      tempDir,
      2,
      "leak.ts:10 -> google-api-key",
    );
    const res2 = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stub2 },
    );
    assertEquals(res2.code, 2);
    assertStringIncludes(res2.stderr, "PUSH REFUSED");
    assertStringIncludes(res2.stderr, "The way out:");
    assertStringIncludes(res2.stderr, "git commit --amend");
    assertStringIncludes(res2.stderr, ".gitleaksignore");

    // 3. Exit 1: refused naming failure
    const { stubPath: stub1 } = await createStub(
      tempDir,
      1,
      "ERROR: Docker is required to run gitleaks",
    );
    const res1 = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stub1 },
    );
    assertEquals(res1.code, 1);
    assertStringIncludes(res1.stderr, "PUSH REFUSED");
    assertStringIncludes(res1.stderr, "secret scanner failed to run");

    // 4. Script missing: refused
    const resMissing = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: path.join(tempDir, "missing-scanner.sh") },
    );
    assert(resMissing.code !== 0);
    assertStringIncludes(resMissing.stderr, "PUSH REFUSED");
    assertStringIncludes(resMissing.stderr, "not found");
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("An executable .git/hooks/pre-push in the repository runs after a clean scan with the same arguments and input, and its non-zero exit refuses the push", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-repo-hook-" });
  try {
    const { next: sha } = await cleanRepo(tempDir);
    const { stubPath } = await createStub(tempDir, 0);

    const repoHookPath = path.join(tempDir, ".git", "hooks", "pre-push");
    const repoLogPath = path.join(tempDir, "repo-hook-receipts.log");
    const copyStub = await createCleanCopyStub(tempDir);

    // Create repo-level pre-push hook that logs arguments and stdin, then exits with custom code
    const repoHookScript = `#!/usr/bin/env bash
echo "ARGS: $@" > "${repoLogPath}"
echo "STDIN:" >> "${repoLogPath}"
cat >> "${repoLogPath}"
exit \${REPO_HOOK_EXIT:-0}
`;
    await Deno.mkdir(path.dirname(repoHookPath), { recursive: true });
    await Deno.writeTextFile(repoHookPath, repoHookScript);
    await Deno.chmod(repoHookPath, 0o755);

    const stdinLine = `refs/heads/feature ${sha} refs/heads/feature ${ZERO_OID}\n`;
    const hookArgs = ["origin", "git@github.com:WebJamApps/custom.git"];

    // 1. Repo hook exits 0: push proceeds
    const resClean = await runCmd(
      ["bash", HOOK_PATH, ...hookArgs],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub, REPO_HOOK_EXIT: "0" },
    );
    assertEquals(resClean.code, 0, `Push should succeed: ${resClean.stderr}`);

    const logClean = await Deno.readTextFile(repoLogPath);
    assertStringIncludes(logClean, "ARGS: origin git@github.com:WebJamApps/custom.git");
    assertStringIncludes(logClean, stdinLine);

    // 2. Repo hook exits 42: push is refused with exit code 42
    await Deno.remove(repoLogPath).catch(() => {});
    const resRefused = await runCmd(
      ["bash", HOOK_PATH, ...hookArgs],
      tempDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub, REPO_HOOK_EXIT: "42" },
    );
    assertEquals(
      resRefused.code,
      42,
      "Repository pre-push hook non-zero exit must refuse the push",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("An executable .git/hooks/pre-push in the common repository directory runs when pushing from a linked worktree, and its non-zero exit refuses the push", async () => {
  const mainDir = await Deno.makeTempDir({ prefix: "pre-push-worktree-main-" });
  const worktreeDir = await Deno.makeTempDir({ prefix: "pre-push-worktree-linked-" });
  try {
    await runCmd(["git", "init", "-q"], mainDir);
    await runCmd(["git", "config", "user.email", "test@example.com"], mainDir);
    await runCmd(["git", "config", "user.name", "Test User"], mainDir);
    await runCmd(["git", "commit", "--allow-empty", "-m", "init"], mainDir);

    const { stubPath } = await createStub(mainDir, 0);

    const repoHookPath = path.join(mainDir, ".git", "hooks", "pre-push");
    const repoLogPath = path.join(mainDir, "worktree-hook-receipts.log");
    const copyStub = await createCleanCopyStub(mainDir);

    const repoHookScript = `#!/usr/bin/env bash
echo "ARGS: $@" > "${repoLogPath}"
echo "STDIN:" >> "${repoLogPath}"
cat >> "${repoLogPath}"
exit \${REPO_HOOK_EXIT:-0}
`;
    await Deno.mkdir(path.dirname(repoHookPath), { recursive: true });
    await Deno.writeTextFile(repoHookPath, repoHookScript);
    await Deno.chmod(repoHookPath, 0o755);

    // Create a linked worktree
    const addWt = await runCmd(
      ["git", "worktree", "add", "-b", "feat-worktree", worktreeDir],
      mainDir,
    );
    assertEquals(addWt.code, 0, `worktree add failed: ${addWt.stderr}`);

    const sha = await git(worktreeDir, "rev-parse", "HEAD");
    const stdinLine = `refs/heads/feat-worktree ${sha} refs/heads/feat-worktree ${ZERO_OID}\n`;
    const hookArgs = ["origin", "git@github.com:WebJamApps/worktree-test.git"];

    // 1. Repo hook exits 0: push from linked worktree proceeds
    const resClean = await runCmd(
      ["bash", HOOK_PATH, ...hookArgs],
      worktreeDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub, REPO_HOOK_EXIT: "0" },
    );
    assertEquals(resClean.code, 0, `Push from linked worktree should succeed: ${resClean.stderr}`);

    const logClean = await Deno.readTextFile(repoLogPath);
    assertStringIncludes(logClean, "ARGS: origin git@github.com:WebJamApps/worktree-test.git");
    assertStringIncludes(logClean, stdinLine);

    // 2. Repo hook exits 42: push from linked worktree is refused with exit code 42
    await Deno.remove(repoLogPath).catch(() => {});
    const resRefused = await runCmd(
      ["bash", HOOK_PATH, ...hookArgs],
      worktreeDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub, REPO_HOOK_EXIT: "42" },
    );
    assertEquals(
      resRefused.code,
      42,
      "Repository pre-push hook non-zero exit must refuse push from linked worktree",
    );

    // 3. Self-recursion check: symlink repo hook to HOOK_PATH should not recurse
    await Deno.remove(repoHookPath).catch(() => {});
    await Deno.symlink(HOOK_PATH, repoHookPath);
    const resSymlink = await runCmd(
      ["bash", HOOK_PATH, ...hookArgs],
      worktreeDir,
      stdinLine,
      { GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub },
    );
    assertEquals(
      resSymlink.code,
      0,
      "Self-referential repo hook symlink must be skipped without error",
    );
  } finally {
    await runCmd(["git", "worktree", "remove", "--force", worktreeDir], mainDir).catch(() => {});
    await Deno.remove(worktreeDir, { recursive: true }).catch(() => {});
    await Deno.remove(mainDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("git-hooks/pre-push invokes copy check for each pushed range without --whole-file and refuses on non-zero exit", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-copy-stub-" });
  try {
    const { base: sha2, next: sha1 } = await cleanRepo(tempDir);
    const sha3 = await commitFiles(tempDir, { "README.md": "third\n" }, "third");
    const { stubPath: gitleaksStub } = await createStub(tempDir, 0);
    const { stubPath: copyPassStub, logPath: copyPassLog } = await createStub(
      tempDir,
      0,
      "",
      "stub-copy-pass.sh",
      "copy-pass.log",
    );

    const stdinContent = `refs/heads/feat-a ${sha1} refs/heads/feat-a ${ZERO_OID}\n` +
      `refs/heads/feat-b ${sha3} refs/heads/feat-b ${sha2}\n` +
      `(delete) ${ZERO_OID} refs/heads/old ${sha2}\n`;

    const resPass = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinContent,
      { GITLEAKS_SCRIPT: gitleaksStub, CHECK_COPIES_SCRIPT: copyPassStub },
    );
    assertEquals(resPass.code, 0, `Clean copy check should pass: ${resPass.stderr}`);

    const log = await Deno.readTextFile(copyPassLog);
    assertStringIncludes(log, `--repo\n${tempDir}`);
    assertStringIncludes(log, `--range\n${sha1} --not --remotes`);
    assertStringIncludes(log, `--range\n${sha2}..${sha3}`);
    assert(!log.includes("--whole-file"), "pre-push must never pass --whole-file");

    const { stubPath: copyFailStub } = await createStub(
      tempDir,
      1,
      "Copy violation in skills/design-issue/SKILL.md",
      "stub-copy-fail.sh",
      "copy-fail.log",
    );
    const resFail = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/test.git"],
      tempDir,
      stdinContent,
      { GITLEAKS_SCRIPT: gitleaksStub, CHECK_COPIES_SCRIPT: copyFailStub },
    );
    assertEquals(resFail.code, 1);
    assertStringIncludes(resFail.stderr, "Copy violation in skills/design-issue/SKILL.md");
    assertStringIncludes(resFail.stderr, "PUSH REFUSED");
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("git-hooks/pre-push runs real design:check-copies against pushed range and refuses copied wording", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pre-push-copy-e2e-" });
  const designRoot = path.join(tempDir, "design-docs");
  const bareRepo = path.join(tempDir, "remote.git");
  const workRepo = path.join(tempDir, "work");
  const copiedLine =
    "The lookup debounces typing and asks the backend with a key only the server holds and returns the exact position";
  try {
    const themeDir = path.join(designRoot, "Token_Savings");
    await Deno.mkdir(themeDir, { recursive: true });
    const designDoc = path.join(themeDir, "sample-design-2026-08-23.md");
    await Deno.writeTextFile(
      designDoc,
      `# Sample\n\n## What it is\n\n${copiedLine}\n\n## Both surfaces\n\nAll.\n`,
    );

    await runCmd(["git", "init", "--bare", "-q", bareRepo]);
    await Deno.mkdir(workRepo, { recursive: true });
    await runCmd(["git", "init", "-q", "-b", "dev"], workRepo);
    await runCmd(["git", "config", "user.email", "test@example.com"], workRepo);
    await runCmd(["git", "config", "user.name", "Test User"], workRepo);
    await runCmd(["git", "remote", "add", "origin", bareRepo], workRepo);

    const skillPath = path.join(workRepo, "skills", "design-issue", "SKILL.md");
    await Deno.mkdir(path.dirname(skillPath), { recursive: true });
    await Deno.writeTextFile(skillPath, "# Design Issue\n\nBase text.\n");
    await runCmd(["git", "add", "skills/design-issue/SKILL.md"], workRepo);
    await runCmd(["git", "commit", "-m", "base on dev"], workRepo);
    await runCmd(["git", "push", "-q", "origin", "dev"], workRepo);

    await runCmd(["git", "checkout", "-q", "-b", "feat/copy"], workRepo);
    await Deno.writeTextFile(skillPath, `# Design Issue\n\n${copiedLine}\n`);
    await runCmd(["git", "add", "skills/design-issue/SKILL.md"], workRepo);
    await runCmd(["git", "commit", "-m", "add copied line"], workRepo);
    const headSha = (await runCmd(["git", "rev-parse", "HEAD"], workRepo)).stdout.trim();

    const { stubPath: gitleaksStub } = await createStub(tempDir, 0);
    const stdinLine = `refs/heads/feat/copy ${headSha} refs/heads/feat/copy ${ZERO_OID}\n`;

    const resFail = await runCmd(
      ["bash", HOOK_PATH, "origin", bareRepo],
      workRepo,
      stdinLine,
      {
        GITLEAKS_SCRIPT: gitleaksStub,
        DESIGN_DOCS_ROOT: designRoot,
        DENO_BIN: Deno.execPath(),
      },
    );
    assertEquals(resFail.code, 1, `Expected push refusal, got stdout=${resFail.stdout}`);
    assertStringIncludes(resFail.stderr, "skills/design-issue/SKILL.md");
    assertStringIncludes(resFail.stderr, designDoc);
    assertStringIncludes(resFail.stderr, copiedLine);
    assertStringIncludes(resFail.stderr, "PUSH REFUSED");

    // Remove copied line in a new commit and verify clean push passes
    await Deno.writeTextFile(skillPath, "# Design Issue\n\nClean pointer only.\n");
    await runCmd(["git", "add", "skills/design-issue/SKILL.md"], workRepo);
    await runCmd(["git", "commit", "-m", "remove copied line"], workRepo);
    const cleanSha = (await runCmd(["git", "rev-parse", "HEAD"], workRepo)).stdout.trim();

    const resPass = await runCmd(
      ["bash", HOOK_PATH, "origin", bareRepo],
      workRepo,
      `refs/heads/feat/copy ${cleanSha} refs/heads/feat/copy ${ZERO_OID}\n`,
      {
        GITLEAKS_SCRIPT: gitleaksStub,
        DESIGN_DOCS_ROOT: designRoot,
        DENO_BIN: Deno.execPath(),
      },
    );
    assertEquals(resPass.code, 0, `Clean push should succeed: ${resPass.stderr}`);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

// --- Local settings filename check (web-jam-tools#2038) ---
// Every repository and commit below is built locally under a temp directory; nothing is pushed.

const FIXTURE_VALUE = "harmless-fixture-value-2038";
const SETTINGS = ".env";

async function withRepo(
  prefix: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

const newBranch = (sha: string, name = "feat") =>
  `refs/heads/${name} ${sha} refs/heads/${name} ${ZERO_OID}\n`;

Deno.test("filename check: a `.env` file at the root, nested, under a spaced folder or in an output folder refuses the push", async () => {
  for (
    const rel of [
      SETTINGS,
      "config/.env",
      "folder with spaces/.env",
      "dist/.env",
      "node_modules/pkg/.env",
    ]
  ) {
    await withRepo("pre-push-env-path-", async (dir) => {
      await cleanRepo(dir);
      const sha = await commitFiles(dir, { [rel]: `TOKEN=${FIXTURE_VALUE}\n` }, `add ${rel}`);
      const res = await runHookWithStubs(dir, newBranch(sha));
      assertSettingsRefusal(res, rel, sha);
      assert(!res.stderr.includes(FIXTURE_VALUE), "diagnostics must not disclose file contents");
    });
  }
});

Deno.test("filename check: an empty `.env` and a symbolic link named `.env` both refuse the push", async () => {
  await withRepo("pre-push-env-empty-", async (dir) => {
    await cleanRepo(dir);
    const sha = await commitFiles(dir, { [SETTINGS]: "" }, "add empty settings file");
    assertSettingsRefusal(await runHookWithStubs(dir, newBranch(sha)), sha);
  });
  await withRepo("pre-push-env-symlink-", async (dir) => {
    await cleanRepo(dir);
    const sha = await commitFiles(
      dir,
      { "config/.env": { symlinkTo: "/nonexistent/target-is-never-followed" } },
      "add settings symlink",
    );
    const res = await runHookWithStubs(dir, newBranch(sha));
    assertSettingsRefusal(res, "config/.env");
    assert(!res.stderr.includes("target-is-never-followed"), "link target must not be disclosed");
  });
});

Deno.test("filename check: look-alike names continue to the credential scanner", async () => {
  await withRepo("pre-push-env-lookalike-", async (dir) => {
    await cleanRepo(dir);
    const sha = await commitFiles(
      dir,
      {
        ".env.example": "TOKEN=\n",
        ".env.test": "TOKEN=\n",
        "config/example.env": "TOKEN=\n",
        "environment": "plain\n",
        "notes/my.env.md": "plain\n",
        "fixture\t.env": "plain\n",
        "dir\twith tab/fixture\t.env": "plain\n",
      },
      "add look-alike names",
    );
    const res = await runHookWithStubs(dir, newBranch(sha));
    assertContinued(res);
    assert(res.scannerCalled, "a clean filename check must hand over to the credential scanner");
    assertStringIncludes(res.scannerLog, `--log-opts=${sha} --not --remotes`);
  });
});

Deno.test("filename check: a directory named `.env` is not itself a settings file", async () => {
  await withRepo("pre-push-env-dir-", async (dir) => {
    await cleanRepo(dir);
    const sha = await commitFiles(dir, { ".env/README.md": "docs\n" }, "add .env folder");
    const res = await runHookWithStubs(dir, newBranch(sha));
    assertContinued(res);
    assert(res.scannerCalled);
  });
});

Deno.test("filename check: adding `.env` then deleting it in the next commit still refuses, naming the earlier commit", async () => {
  await withRepo("pre-push-env-add-delete-", async (dir) => {
    const { next: base } = await cleanRepo(dir);
    const added = await commitFiles(dir, { [SETTINGS]: `A=${FIXTURE_VALUE}\n` }, "add");
    const deleted = await commitFiles(dir, { [SETTINGS]: null }, "delete");
    const res = await runHookWithStubs(dir, `refs/heads/main ${deleted} refs/heads/main ${base}\n`);
    assertSettingsRefusal(res, added);
    assert(!res.stderr.includes(`commit ${deleted}`), "the clean last commit is not the offender");
    assert(!res.stderr.includes(FIXTURE_VALUE));
  });
});

Deno.test("filename check: adding `.env` then renaming it to example.txt still refuses", async () => {
  await withRepo("pre-push-env-rename-", async (dir) => {
    const { next: base } = await cleanRepo(dir);
    const added = await commitFiles(dir, { [SETTINGS]: "A=1\n" }, "add");
    await git(dir, "mv", ".env", "example.txt");
    await git(dir, "commit", "-q", "-m", "rename");
    const renamed = await git(dir, "rev-parse", "HEAD");
    const res = await runHookWithStubs(dir, `refs/heads/main ${renamed} refs/heads/main ${base}\n`);
    assertSettingsRefusal(res, added);
  });
});

Deno.test("filename check: an add-then-delete pair that arrives through a merge commit still refuses", async () => {
  await withRepo("pre-push-env-merge-", async (dir) => {
    const { next: base } = await cleanRepo(dir);
    await git(dir, "checkout", "-q", "-b", "side");
    const added = await commitFiles(dir, { "config/.env": "A=1\n" }, "side adds");
    await commitFiles(dir, { "config/.env": null }, "side deletes");
    await git(dir, "checkout", "-q", "main");
    await commitFiles(dir, { "main.txt": "main\n" }, "main moves on");
    await git(dir, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    const merge = await git(dir, "rev-parse", "HEAD");
    const res = await runHookWithStubs(dir, `refs/heads/main ${merge} refs/heads/main ${base}\n`);
    assertSettingsRefusal(res, added, "config/.env");
  });
});

Deno.test("filename check: new branch, updated branch, lightweight tag and annotated tag each refuse `config/.env`", async () => {
  await withRepo("pre-push-env-ref-forms-", async (dir) => {
    const { next: base } = await cleanRepo(dir);
    const dirty = await commitFiles(dir, { "config/.env": "A=1\n" }, "dirty");
    await git(dir, "tag", "light", dirty);
    await git(dir, "tag", "-a", "-m", "annotated", "annot", dirty);
    const annotOid = await git(dir, "rev-parse", "refs/tags/annot");
    assert(annotOid !== dirty, "annotated tag must be its own object");

    const cases: Record<string, string> = {
      "new branch": newBranch(dirty),
      "updated branch": `refs/heads/main ${dirty} refs/heads/main ${base}\n`,
      "lightweight tag": `refs/tags/light ${dirty} refs/tags/light ${ZERO_OID}\n`,
      "annotated tag": `refs/tags/annot ${annotOid} refs/tags/annot ${ZERO_OID}\n`,
    };
    for (const [label, stdin] of Object.entries(cases)) {
      const res = await runHookWithStubs(dir, stdin);
      assertEquals(res.code, 1, `${label}: ${res.stderr}`);
      assertSettingsRefusal(res, "config/.env", dirty);
    }
  });
});

Deno.test("filename check: a multi-ref push that also names a clean branch is refused as a whole", async () => {
  await withRepo("pre-push-env-multi-ref-", async (dir) => {
    const { next: clean } = await cleanRepo(dir);
    await git(dir, "checkout", "-q", "-b", "dirty");
    const dirty = await commitFiles(dir, { "config/.env": "A=1\n" }, "dirty");
    const stdin = newBranch(clean, "clean") + newBranch(dirty, "dirty");
    const res = await runHookWithStubs(dir, stdin);
    assertSettingsRefusal(res, "refs/heads/dirty", "config/.env");
  });
});

Deno.test("filename check: clean history continues to the scanner, and a deletion alone continues without a scan", async () => {
  await withRepo("pre-push-env-clean-", async (dir) => {
    const { base, next } = await cleanRepo(dir);
    const clean = await runHookWithStubs(dir, `refs/heads/main ${next} refs/heads/main ${base}\n`);
    assertContinued(clean);
    assert(clean.scannerCalled);
    assertStringIncludes(clean.scannerLog, `--log-opts=${base}..${next}`);

    const deletion = await runHookWithStubs(dir, `(delete) ${ZERO_OID} refs/heads/old ${base}\n`);
    assertContinued(deletion);
    assert(!deletion.scannerCalled, "a deletion introduces no objects to scan");
  });
});

/** A bare repository standing in for the push destination, holding `sha` as its `main`. */
async function destinationHolding(dir: string, sha: string): Promise<string> {
  const dest = path.join(path.dirname(dir), "destination.git");
  await git(dir, "init", "-q", "--bare", dest);
  await git(dir, "update-ref", "refs/heads/server-main", sha);
  await git(dest, "fetch", "-q", dir, "refs/heads/server-main:refs/heads/main");
  await git(dir, "update-ref", "-d", "refs/heads/server-main");
  return dest;
}

Deno.test("filename check: a new branch excludes only what the destination advertises now", async () => {
  await withRepo("pre-push-env-exclusion-", async (dir) => {
    const work = path.join(dir, "work");
    await Deno.mkdir(work);
    await cleanRepo(work);
    await commitFiles(work, { "config/.env": "A=1\n" }, "old mistake already on the server");
    const fixed = await commitFiles(work, { "config/.env": null }, "old fix already on the server");
    const tip = await commitFiles(work, { "feature.txt": "new\n" }, "new work");
    const emptyDest = path.join(dir, "empty.git");
    await git(dir, "init", "-q", "--bare", emptyDest);
    await git(work, "remote", "add", "origin", emptyDest);

    // A cached tracking ref claims origin holds the old history, but the destination is empty.
    await git(work, "update-ref", "refs/remotes/origin/main", fixed);
    const stale = await runHookWithStubs(work, newBranch(tip), "origin", emptyDest);
    assertSettingsRefusal(stale, "config/.env");

    // The destination cannot be asked: the tracking ref proves nothing, so everything is inspected.
    const unreachable = await runHookWithStubs(
      work,
      newBranch(tip),
      "origin",
      "/nonexistent/origin.git",
    );
    assertSettingsRefusal(unreachable, "config/.env");

    // A destination name that git could read as an option is never asked.
    const dashed = await runHookWithStubs(work, newBranch(tip), "origin", "--upload-pack=x");
    assertSettingsRefusal(dashed, "config/.env");

    // The destination itself advertises the old history: only the new commit is outgoing, whether
    // it is named as a remote or as a bare URL.
    const dest = await destinationHolding(work, fixed);
    const proven = await runHookWithStubs(work, newBranch(tip), "origin", dest);
    assertContinued(proven);
    assert(proven.scannerCalled);
    const bareUrl = await runHookWithStubs(work, newBranch(tip), dest, dest);
    assertContinued(bareUrl);

    // A lookup that could resolve to some other repository proves nothing, even though each of
    // these would list the destination holding the old history.
    await git(work, "remote", "add", "decoy", dest);
    const remoteName = await runHookWithStubs(work, newBranch(tip), "origin", "decoy");
    assertSettingsRefusal(remoteName, "config/.env");
    const relative = await runHookWithStubs(work, newBranch(tip), "origin", "../destination.git");
    assertSettingsRefusal(relative, "config/.env");
    const alias = "/nonexistent/alias.git";
    await git(work, "config", `url.${dest}.insteadOf`, alias);
    const rewritten = await runHookWithStubs(work, newBranch(tip), "origin", alias);
    assertSettingsRefusal(rewritten, "config/.env");
  });
});

Deno.test("filename check: an updated branch inspects only commits after the destination's old object", async () => {
  await withRepo("pre-push-env-update-range-", async (dir) => {
    await cleanRepo(dir);
    await commitFiles(dir, { "config/.env": "A=1\n" }, "old mistake already on the server");
    const fixed = await commitFiles(dir, { "config/.env": null }, "old fix already on the server");
    const tip = await commitFiles(dir, { "feature.txt": "new\n" }, "new work");

    const ranged = await runHookWithStubs(dir, `refs/heads/main ${tip} refs/heads/main ${fixed}\n`);
    assertContinued(ranged);

    // The destination reports an old object this clone does not have: inspect everything.
    const unknownOld = "1234567890abcdef1234567890abcdef12345678";
    const unknown = await runHookWithStubs(
      dir,
      `refs/heads/main ${tip} refs/heads/main ${unknownOld}\n`,
    );
    assertSettingsRefusal(unknown, "config/.env");
  });
});

Deno.test("filename check: a missing outgoing commit refuses because history cannot be verified", async () => {
  await withRepo("pre-push-env-missing-", async (dir) => {
    await cleanRepo(dir);
    const res = await runHookWithStubs(dir, newBranch("a1b2c3d4e5f6789012345678901234567890abcd"));
    assertUnverifiedRefusal(res, "missing or unreadable");
  });
});

Deno.test("filename check: an unreadable tree refuses because history cannot be verified", async () => {
  await withRepo("pre-push-env-bad-tree-", async (dir) => {
    await cleanRepo(dir);
    const sha = await commitFiles(dir, { "unique-2038.txt": "only here\n" }, "unique tree");
    const tree = await git(dir, "rev-parse", `${sha}^{tree}`);
    await Deno.remove(path.join(dir, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    const res = await runHookWithStubs(dir, newBranch(sha));
    assertUnverifiedRefusal(res, "could not read the tree");
  });
});

Deno.test("filename check: malformed ref input refuses because history cannot be verified", async () => {
  await withRepo("pre-push-env-bad-input-", async (dir) => {
    const { next } = await cleanRepo(dir);
    const threeFields = await runHookWithStubs(dir, `refs/heads/feat ${next} refs/heads/feat\n`);
    assertUnverifiedRefusal(threeFields, "malformed ref update");

    const notHex = await runHookWithStubs(
      dir,
      `refs/heads/feat ${next} refs/heads/feat not-an-object-id\n`,
    );
    assertUnverifiedRefusal(notHex, "malformed object name");

    const shortOid = await runHookWithStubs(dir, newBranch(next.slice(0, 12)));
    assertUnverifiedRefusal(shortOid, "malformed object name");
  });
});

Deno.test("filename check: a tag that points to a blob refuses because it is not commit history", async () => {
  await withRepo("pre-push-env-blob-tag-", async (dir) => {
    await cleanRepo(dir);
    const blobFile = path.join(dir, "loose.txt");
    await Deno.writeTextFile(blobFile, "loose blob\n");
    const blob = await git(dir, "hash-object", "-w", blobFile);
    await git(dir, "tag", "blob-light", blob);
    await git(dir, "tag", "-a", "-m", "annotated blob", "blob-annot", blob);
    const annot = await git(dir, "rev-parse", "refs/tags/blob-annot");

    const light = await runHookWithStubs(
      dir,
      `refs/tags/blob-light ${blob} refs/tags/blob-light ${ZERO_OID}\n`,
    );
    assertUnverifiedRefusal(light, "not commit history");

    const annotated = await runHookWithStubs(
      dir,
      `refs/tags/blob-annot ${annot} refs/tags/blob-annot ${ZERO_OID}\n`,
    );
    assertUnverifiedRefusal(annotated, "not commit history");
  });
});

Deno.test("filename check: reaching a shallow-clone boundary refuses unless the destination already holds it", async () => {
  await withRepo("pre-push-env-shallow-", async (dir) => {
    const src = path.join(dir, "src");
    const shallow = path.join(dir, "shallow");
    await Deno.mkdir(src);
    await cleanRepo(src);
    await git(dir, "clone", "-q", "--depth", "1", `file://${src}`, shallow);
    await git(shallow, "config", "user.email", "test@example.com");
    await git(shallow, "config", "user.name", "Test User");
    await git(shallow, "config", "commit.gpgsign", "false");
    const tip = await commitFiles(shallow, { "feature.txt": "new\n" }, "new work");

    // origin's tracking ref holds the boundary commit, so only the new commit is outgoing.
    const proven = await runHookWithStubs(shallow, newBranch(tip), "origin", `file://${src}`);
    assertContinued(proven);

    // A destination that cannot be asked proves nothing: the walk reaches the boundary.
    const unreachable = await runHookWithStubs(
      shallow,
      newBranch(tip),
      "origin",
      "/nonexistent/src.git",
    );
    assertUnverifiedRefusal(unreachable, "shallow clone");

    // The boundary search itself failing refuses instead of passing as "no boundary reached".
    const bin = path.join(dir, "failing-grep-bin");
    await Deno.mkdir(bin);
    const realGrep = (await runCmd(["bash", "-c", "command -v grep"])).stdout.trim();
    await Deno.writeTextFile(
      path.join(bin, "grep"),
      `#!/bin/sh\ncase " $* " in *" -Fxq "*) exit 2 ;; esac\nexec ${realGrep} "$@"\n`,
      { mode: 0o755 },
    );
    const stubDir = path.join(dir, "grep-stubs");
    await Deno.mkdir(stubDir);
    const { stubPath, logPath } = await createStub(stubDir, 0);
    const failing = await runCmd(
      ["bash", HOOK_PATH, "origin", "/nonexistent/src.git"],
      shallow,
      newBranch(tip),
      {
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        GITLEAKS_SCRIPT: stubPath,
        CHECK_COPIES_SCRIPT: await createCleanCopyStub(stubDir),
      },
    );
    assertEquals(failing.code, 1, failing.stderr);
    assertStringIncludes(failing.stderr, "could not search the shallow-clone boundary");
    assert(!(await fileExists(logPath)));
  });
});

Deno.test("filename check: replace refs cannot hide a committed `.env`", async () => {
  await withRepo("pre-push-env-replace-", async (dir) => {
    const { next: base } = await cleanRepo(dir);
    const dirty = await commitFiles(dir, { [SETTINGS]: "A=1\n" }, "dirty");
    await git(dir, "checkout", "-q", "--detach", base);
    const decoy = await commitFiles(dir, { "decoy.txt": "decoy\n" }, "decoy");
    await git(dir, "replace", dirty, decoy);
    const res = await runHookWithStubs(dir, newBranch(dirty));
    assertSettingsRefusal(res, dirty);
  });
});

Deno.test("filename check: the end-to-end hook entry point runs with only the proof script's minimal PATH", async () => {
  await withRepo("pre-push-env-min-path-", async (dir) => {
    const { next: base } = await cleanRepo(dir);
    await commitFiles(dir, { [SETTINGS]: "A=1\n" }, "add");
    const deleted = await commitFiles(dir, { [SETTINGS]: null }, "delete");

    const bin = path.join(dir, "min-bin");
    await Deno.mkdir(bin);
    for (const cmd of ["git", "bash", "mktemp", "rm", "grep", "tr", "cat", "readlink", "dirname"]) {
      const which = await runCmd(["bash", "-c", `command -v ${cmd}`]);
      if (which.code === 0) await Deno.symlink(which.stdout.trim(), path.join(bin, cmd));
    }
    const stubDir = path.join(dir, "stubs");
    await Deno.mkdir(stubDir);
    const { stubPath, logPath } = await createStub(stubDir, 0);
    const copyStub = await createCleanCopyStub(stubDir);
    const res = await runCmd(
      [path.join(bin, "bash"), HOOK_PATH, "origin", "/nonexistent/origin.git"],
      dir,
      `refs/heads/main ${deleted} refs/heads/main ${base}\n`,
      { PATH: bin, GITLEAKS_SCRIPT: stubPath, CHECK_COPIES_SCRIPT: copyStub },
    );
    assertEquals(res.code, 1, res.stderr);
    assertStringIncludes(res.stderr, "local settings file");
    assert(!(await fileExists(logPath)));
  });
});
