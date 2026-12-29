import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import {
  checkTimestampFreshness,
  IDENTITY_TTL_MS,
  identityDirForRecordPath,
  isDisabledRecordPath,
  MAX_IDENTITY_FILE_BYTES,
  parseIdentityRecord,
  parseUtcIsoTimestamp,
  publishAgyIdentity,
  resolveAgyIdentityDir,
  verifyAgyIdentity,
} from "../hooks/lib/agy_identity.ts";
import { handlePreToolUse, INSTALLED_SCRIPT_PATH } from "../hooks/lib/check_agy_skill_run.ts";
import { runShim as runShimPure } from "../hooks/lib/agy_hook_shim.ts";
import {
  CANONICAL_ALPHA,
  CANONICAL_BETA,
  FIXED_IDENTITY_TIME,
  withAgyIdentityFixture,
  writeAgyHelperTranscript,
  writeAgyHumanTranscript,
} from "./support/agy_identity_fixture.ts";

const REPO_ROOT = new URL("../", import.meta.url).pathname;
const SHIM_PATH = join(REPO_ROOT, "hooks/agy-hook-shim.sh");
const HOOKS_DIR = join(REPO_ROOT, "hooks");
const SKILL_RUN_SCRIPT = join(REPO_ROOT, "scripts/agy-skill-run.sh");
const IDENTITY_MODULE_URL = new URL("../hooks/lib/agy_identity.ts", import.meta.url).href;

// --- 1. Directory resolution, disabled values, and invalid destinations ---

Deno.test("resolveAgyIdentityDir: disabled values (trimmed/case-folded) and invalid paths never redirect to live state", async () => {
  await withAgyIdentityFixture(async (fx) => {
    for (
      const disabled of ["", "   ", "off", "OFF", " Off ", "false", "FALSE", "0", "none", "None"]
    ) {
      assert(isDisabledRecordPath(disabled), JSON.stringify(disabled));
      const res = resolveAgyIdentityDir({
        env: (k) => k === "AGY_HOOK_RECORD_PATH" ? disabled : fx.home,
      });
      assertFalse(res.ok, JSON.stringify(disabled));
      assert(res.disabled, JSON.stringify(disabled));
    }

    for (const invalid of ["relative/log.jsonl", "./record.jsonl", "/tmp/bad\0path", " /tmp/a"]) {
      const res = resolveAgyIdentityDir({
        env: (k) => k === "AGY_HOOK_RECORD_PATH" ? invalid : fx.home,
      });
      assertFalse(res.ok, JSON.stringify(invalid));
      assertFalse(res.disabled, JSON.stringify(invalid));
    }

    // Explicit scratch recordPath stays local even when AGY_HOOK_RECORD_PATH=off in env.
    const explicit = resolveAgyIdentityDir({
      recordPath: fx.recordPath,
      env: (k) => k === "AGY_HOOK_RECORD_PATH" ? "off" : fx.home,
    });
    assert(explicit.ok);
    assertEquals(explicit.dir, identityDirForRecordPath(fx.recordPath));
    assert(explicit.isCustom);

    // Unset AGY_HOOK_RECORD_PATH uses $HOME/.claude/state/agy-identities.
    const live = resolveAgyIdentityDir({
      env: (k) => k === "HOME" ? fx.home : undefined,
    });
    assert(live.ok);
    assertEquals(live.dir, join(fx.home, ".claude/state/agy-identities"));
    assertFalse(live.isCustom);

    // Missing or relative HOME fails closed.
    for (const badHome of [undefined, "", "relative/home"]) {
      const noHome = resolveAgyIdentityDir({
        env: (k) => k === "HOME" ? badHome : undefined,
      });
      assertFalse(noHome.ok);
      assertFalse(noHome.disabled);
    }

    // Publishing with disabled/invalid env writes nothing to live HOME/.claude/state/agy-identities.
    const pubDisabled = await publishAgyIdentity(CANONICAL_ALPHA, {
      env: (k) => k === "AGY_HOOK_RECORD_PATH" ? "off" : k === "HOME" ? fx.home : undefined,
    });
    assertFalse(pubDisabled.ok);
    assert(pubDisabled.disabled);

    const pubInvalid = await publishAgyIdentity(CANONICAL_ALPHA, {
      env: (k) =>
        k === "AGY_HOOK_RECORD_PATH" ? "relative.jsonl" : k === "HOME" ? fx.home : undefined,
    });
    assertFalse(pubInvalid.ok);
    assertFalse(pubInvalid.disabled);

    const unreadable = await fx.publish(CANONICAL_ALPHA, {
      recordPath: undefined,
      env: (key) => {
        if (key === "AGY_HOOK_RECORD_PATH") throw new Deno.errors.NotCapable("denied");
        return fx.home;
      },
    });
    assertFalse(unreadable.ok);
    assertFalse(unreadable.disabled);
    assertStringIncludes(unreadable.reason, "AGY_HOOK_RECORD_PATH");

    let liveExists = true;
    try {
      await Deno.lstat(join(fx.home, ".claude/state/agy-identities"));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) liveExists = false;
    }
    assertFalse(liveExists, "a refused AGY_HOOK_RECORD_PATH must not touch live state");
  });
});

// --- 2. Canonical publication, schema validation, and unsafe conversation IDs ---

Deno.test("publishAgyIdentity & verifyAgyIdentity: publishes canonical alpha record with 0700 dir, 0600 file, exact 4 fields", async () => {
  await withAgyIdentityFixture(async (fx) => {
    const pub = await fx.publish({
      conversationId: CANONICAL_ALPHA.conversationId,
      modelName: CANONICAL_ALPHA.modelName,
      transcriptPath: CANONICAL_ALPHA.transcriptPath,
    });
    assert(pub.ok, pub.ok ? "" : pub.reason);
    assertEquals(pub.record, CANONICAL_ALPHA);
    assertEquals(pub.path, join(fx.identityDir, "alpha.json"));

    const dirStat = await Deno.lstat(fx.identityDir);
    assert(dirStat.isDirectory && !dirStat.isSymlink);
    assertEquals((dirStat.mode ?? 0) & 0o777, 0o700);

    const fileStat = await Deno.lstat(pub.path);
    assert(fileStat.isFile && !fileStat.isSymlink);
    assertEquals((fileStat.mode ?? 0) & 0o777, 0o600);

    // Exact 4 keys on disk, no leftover .write-* temp files.
    const raw = JSON.parse(await Deno.readTextFile(pub.path));
    assertEquals(Object.keys(raw).sort(), [
      "conversationId",
      "modelName",
      "timestamp",
      "transcriptPath",
    ]);
    assertEquals(raw, CANONICAL_ALPHA);

    const entries: string[] = [];
    for await (const entry of Deno.readDir(fx.identityDir)) entries.push(entry.name);
    assertEquals(entries, ["alpha.json"]);

    const verified = await fx.verify({
      conversationId: CANONICAL_ALPHA.conversationId,
      modelName: CANONICAL_ALPHA.modelName,
      transcriptPath: CANONICAL_ALPHA.transcriptPath,
    });
    assert(verified.ok, verified.ok ? "" : verified.reason);
    assertEquals(verified.record, CANONICAL_ALPHA);
    assertEquals(verified.path, pub.path);
  });
});

Deno.test("Isolation examples: unsafe conversation IDs are rejected before opening any path", async () => {
  await withAgyIdentityFixture(async (fx) => {
    await fx.publish(CANONICAL_ALPHA);

    const unsafeIds = [
      ".",
      "..",
      "../alpha",
      "a/b",
      "a\\b",
      " alpha",
      "alpha ",
      "",
      "a\nb",
      "a\0b",
    ];
    for (const badId of unsafeIds) {
      const pub = await fx.publish({
        conversationId: badId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      });
      assertFalse(pub.ok, `publish must reject ${JSON.stringify(badId)}`);

      const ver = await fx.verify({
        conversationId: badId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      });
      assertFalse(ver.ok, `verify must reject ${JSON.stringify(badId)}`);
      // Must fail before resolving/opening any file path.
      assertEquals(ver.path, undefined, `must not open path for ${JSON.stringify(badId)}`);
    }
  });
});

// --- 3. Cross-conversation isolation, damaged caller records, and model switches ---

Deno.test("Isolation examples: adjacent damaged or missing beta never affects alpha, and vice versa", async () => {
  await withAgyIdentityFixture(async (fx) => {
    await fx.publish(CANONICAL_ALPHA);

    // Missing beta: alpha still verifies; beta refuses without consulting alpha.
    const alphaOk1 = await fx.verify({
      conversationId: CANONICAL_ALPHA.conversationId,
      modelName: CANONICAL_ALPHA.modelName,
      transcriptPath: CANONICAL_ALPHA.transcriptPath,
    });
    assert(alphaOk1.ok);

    const betaMissing = await fx.verify({
      conversationId: CANONICAL_BETA.conversationId,
      modelName: CANONICAL_BETA.modelName,
      transcriptPath: CANONICAL_BETA.transcriptPath,
    });
    assertFalse(betaMissing.ok);
    assertStringIncludes(betaMissing.reason, "beta");

    // Damaged beta (`null`): alpha still verifies; beta refuses.
    await fx.writeRawIdentity("beta", "null");
    assert(
      (await fx.verify({
        conversationId: CANONICAL_ALPHA.conversationId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      })).ok,
    );
    assertFalse(
      (await fx.verify({
        conversationId: CANONICAL_BETA.conversationId,
        modelName: CANONICAL_BETA.modelName,
        transcriptPath: CANONICAL_BETA.transcriptPath,
      })).ok,
    );

    // Reverse: publish valid beta, damage alpha -> beta verifies, alpha refuses.
    assert((await fx.publish(CANONICAL_BETA)).ok);
    await fx.writeRawIdentity("alpha", "null");
    assert(
      (await fx.verify({
        conversationId: CANONICAL_BETA.conversationId,
        modelName: CANONICAL_BETA.modelName,
        transcriptPath: CANONICAL_BETA.transcriptPath,
      })).ok,
    );
    assertFalse(
      (await fx.verify({
        conversationId: CANONICAL_ALPHA.conversationId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      })).ok,
    );

    // Fresh valid hook restores only its own conversation.
    assert((await fx.publish(CANONICAL_ALPHA)).ok);
    assert(
      (await fx.verify({
        conversationId: CANONICAL_ALPHA.conversationId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      })).ok,
    );
    assert(
      (await fx.verify({
        conversationId: CANONICAL_BETA.conversationId,
        modelName: CANONICAL_BETA.modelName,
        transcriptPath: CANONICAL_BETA.transcriptPath,
      })).ok,
    );
  });
});

Deno.test("Isolation examples: every damaged/malformed/incomplete/mismatched caller file refuses without printing contents", async () => {
  await withAgyIdentityFixture(async (fx) => {
    const secretSentinel = "DO_NOT_ECHO_FILE_BODY_MARKER";
    const badBodies: Array<[string, string]> = [
      ["truncated JSON", `{bad "${secretSentinel}"`],
      ["null", "null"],
      ["array", "[]"],
      ["empty object", "{}"],
      ["two objects", "{}\n{}"],
      [
        "missing conversationId",
        JSON.stringify({
          modelName: CANONICAL_ALPHA.modelName,
          transcriptPath: CANONICAL_ALPHA.transcriptPath,
          timestamp: FIXED_IDENTITY_TIME,
        }),
      ],
      [
        "missing modelName",
        JSON.stringify({
          conversationId: CANONICAL_ALPHA.conversationId,
          transcriptPath: CANONICAL_ALPHA.transcriptPath,
          timestamp: FIXED_IDENTITY_TIME,
        }),
      ],
      [
        "missing transcriptPath",
        JSON.stringify({
          conversationId: CANONICAL_ALPHA.conversationId,
          modelName: CANONICAL_ALPHA.modelName,
          timestamp: FIXED_IDENTITY_TIME,
        }),
      ],
      [
        "missing timestamp",
        JSON.stringify({
          conversationId: CANONICAL_ALPHA.conversationId,
          modelName: CANONICAL_ALPHA.modelName,
          transcriptPath: CANONICAL_ALPHA.transcriptPath,
        }),
      ],
      [
        "extra field",
        JSON.stringify({ ...CANONICAL_ALPHA, toolArgs: secretSentinel }),
      ],
      [
        "invalid timestamp 'yesterday'",
        JSON.stringify({ ...CANONICAL_ALPHA, timestamp: "yesterday" }),
      ],
      [
        "calendar overflow timestamp",
        JSON.stringify({ ...CANONICAL_ALPHA, timestamp: "2026-02-30T12:00:00.000Z" }),
      ],
      [
        "mismatched conversationId",
        JSON.stringify({ ...CANONICAL_ALPHA, conversationId: "beta" }),
      ],
      [
        "mismatched modelName",
        JSON.stringify({ ...CANONICAL_ALPHA, modelName: "gemini-4-neon-high" }),
      ],
      [
        "mismatched transcriptPath",
        JSON.stringify({ ...CANONICAL_ALPHA, transcriptPath: "/tmp/beta.jsonl" }),
      ],
    ];

    for (const [label, body] of badBodies) {
      const path = await fx.writeRawIdentity("alpha", body);
      const res = await fx.verify({
        conversationId: CANONICAL_ALPHA.conversationId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      });
      assertFalse(res.ok, `expected refusal for ${label}`);
      assertStringIncludes(res.reason, "alpha", label);
      assertStringIncludes(res.reason, path, label);
      assertFalse(res.reason.includes(secretSentinel), `${label}: must never print file contents`);
    }

    // Missing invocation, empty model, and conflicting tool env vars refuse.
    await fx.publish(CANONICAL_ALPHA);
    assertFalse((await fx.verify({})).ok);
    assertFalse(
      (await fx.verify({
        conversationId: "alpha",
        modelName: "   ",
        transcriptPath: "/tmp/alpha.jsonl",
      })).ok,
    );
    const codexConflict = await fx.verify({
      env: (k) => fx.envFor(CANONICAL_ALPHA, { CODEX_THREAD_ID: "another-session" })[k],
    });
    assertFalse(codexConflict.ok);
    assertStringIncludes(codexConflict.reason, "CODEX_THREAD_ID");

    const claudeConflict = await fx.verify({
      env: (k) => fx.envFor(CANONICAL_ALPHA, { CLAUDE_CODE_SESSION_ID: "claude-session" })[k],
    });
    assertFalse(claudeConflict.ok);
    assertStringIncludes(claudeConflict.reason, "CLAUDE_CODE_SESSION_ID");

    // Valid model switch from Carbon to Neon: only the matching Neon call verifies.
    assert(
      (await fx.publish({
        conversationId: "alpha",
        modelName: "gemini-4-neon-high",
        transcriptPath: "/tmp/alpha.jsonl",
      })).ok,
    );
    assertFalse(
      (await fx.verify({
        conversationId: "alpha",
        modelName: "gemini-4-carbon-high",
        transcriptPath: "/tmp/alpha.jsonl",
      })).ok,
    );
    const neonOk = await fx.verify({
      conversationId: "alpha",
      modelName: "gemini-4-neon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    });
    assert(neonOk.ok);
    assertEquals(neonOk.record.modelName, "gemini-4-neon-high");
  });
});

// --- 4. Filesystem ownership, symlinks, file types, permissions, and reader without --allow-sys ---

Deno.test("Filesystem security: rejects symlinks, non-regular files, unexpected owners, and non-private modes", async () => {
  await withAgyIdentityFixture(async (fx) => {
    await fx.publish(CANONICAL_ALPHA);
    const filePath = join(fx.identityDir, "alpha.json");
    const uid = (await Deno.lstat(fx.root)).uid;
    assert(uid !== null);

    // Unexpected owner on verify & publish (without requiring root).
    const wrongOwnerRead = await fx.verify({
      conversationId: CANONICAL_ALPHA.conversationId,
      modelName: CANONICAL_ALPHA.modelName,
      transcriptPath: CANONICAL_ALPHA.transcriptPath,
      expectedUid: uid + 1,
    });
    assertFalse(wrongOwnerRead.ok);
    assertStringIncludes(wrongOwnerRead.reason, "owner");

    const wrongOwnerWrite = await fx.publish(CANONICAL_ALPHA, { expectedUid: uid + 1 });
    assertFalse(wrongOwnerWrite.ok);

    // Non-0600 file permissions rejected.
    await Deno.chmod(filePath, 0o644);
    const badFileMode = await fx.verify({
      conversationId: CANONICAL_ALPHA.conversationId,
      modelName: CANONICAL_ALPHA.modelName,
      transcriptPath: CANONICAL_ALPHA.transcriptPath,
    });
    assertFalse(badFileMode.ok);
    assertStringIncludes(badFileMode.reason, "0600");
    const original = await Deno.readTextFile(filePath);
    const refused = await fx.publish({ ...CANONICAL_ALPHA, modelName: "replacement" });
    assertFalse(refused.ok);
    assertStringIncludes(refused.reason, "0600");
    assertEquals(await Deno.readTextFile(filePath), original);
    assertEquals(((await Deno.lstat(filePath)).mode ?? 0) & 0o777, 0o644);
    await Deno.chmod(filePath, 0o600);

    // Non-0700 directory permissions rejected on both verify and publish.
    await Deno.chmod(fx.identityDir, 0o755);
    assertFalse(
      (await fx.verify({
        conversationId: CANONICAL_ALPHA.conversationId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      })).ok,
    );
    assertFalse((await fx.publish(CANONICAL_ALPHA)).ok);
    await Deno.chmod(fx.identityDir, 0o700);

    // Symlink identity file rejected on verify and refused on overwrite.
    const outsideTarget = join(fx.root, "outside.json");
    await Deno.writeTextFile(outsideTarget, JSON.stringify(CANONICAL_ALPHA) + "\n", {
      mode: 0o600,
    });
    await Deno.remove(filePath);
    await Deno.symlink(outsideTarget, filePath);
    const symRead = await fx.verify({
      conversationId: CANONICAL_ALPHA.conversationId,
      modelName: CANONICAL_ALPHA.modelName,
      transcriptPath: CANONICAL_ALPHA.transcriptPath,
    });
    assertFalse(symRead.ok);
    assertStringIncludes(symRead.reason, "symlink");
    assertFalse((await fx.publish(CANONICAL_ALPHA)).ok);
    await Deno.remove(filePath);

    // Directory at identity file path rejected.
    await Deno.mkdir(filePath, { mode: 0o600 });
    assertFalse(
      (await fx.verify({
        conversationId: CANONICAL_ALPHA.conversationId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      })).ok,
    );
    assertFalse((await fx.publish(CANONICAL_ALPHA)).ok);
    await Deno.remove(filePath);

    // Oversized file (> MAX_IDENTITY_FILE_BYTES) rejected.
    await fx.writeRawIdentity("alpha", " ".repeat(MAX_IDENTITY_FILE_BYTES + 16));
    assertFalse(
      (await fx.verify({
        conversationId: CANONICAL_ALPHA.conversationId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      })).ok,
    );

    // Symlink identity directory rejected.
    const symlinkRecord = join(fx.root, "sym-record.jsonl");
    const symDir = identityDirForRecordPath(symlinkRecord);
    await Deno.symlink(fx.identityDir, symDir);
    assertFalse((await publishAgyIdentity(CANONICAL_ALPHA, { recordPath: symlinkRecord })).ok);
    assertFalse(
      (await verifyAgyIdentity({
        recordPath: symlinkRecord,
        conversationId: CANONICAL_ALPHA.conversationId,
        modelName: CANONICAL_ALPHA.modelName,
        transcriptPath: CANONICAL_ALPHA.transcriptPath,
      })).ok,
    );
  });
});

Deno.test("Identity publication enforces the UTF-8 byte limit including the trailing newline", async () => {
  await withAgyIdentityFixture(async (fx) => {
    const record = { ...CANONICAL_ALPHA, modelName: "é" };
    const size = new TextEncoder().encode(JSON.stringify(record) + "\n").length;
    record.modelName += "x".repeat(MAX_IDENTITY_FILE_BYTES - size);
    const exact = await fx.publish(record);
    assert(exact.ok);
    assertEquals((await Deno.stat(exact.path)).size, MAX_IDENTITY_FILE_BYTES);
    assert((await fx.verify(record)).ok);
    const oversized = await fx.publish({ ...record, modelName: record.modelName + "x" });
    assertFalse(oversized.ok);
    assertStringIncludes(oversized.reason, "size limit");
    assertEquals(await Deno.readTextFile(exact.path), JSON.stringify(record) + "\n");
  });
});

Deno.test("Reader needs no UID permission and refuses unreadable identity environment variables", async () => {
  await withAgyIdentityFixture(async (fx) => {
    // Seed a matching record in the disposable HOME so an incorrect fallback would succeed.
    const env = fx.envFor(CANONICAL_ALPHA);
    delete env.AGY_HOOK_RECORD_PATH;
    const seed = await fx.publish(CANONICAL_ALPHA, {
      recordPath: undefined,
      env: (key) => env[key],
    });
    assert(seed.ok);
    const script = join(fx.root, "verify.mjs");
    await Deno.writeTextFile(
      script,
      `
      import { verifyAgyIdentity } from ${JSON.stringify(IDENTITY_MODULE_URL)};
      const uid = await Deno.permissions.query({ name: "sys", kind: "uid" });
      if (uid.state !== "denied") throw new Error("Expected UID access to be denied");
      const [variable] = Deno.args;
      if (variable) {
        const permission = await Deno.permissions.query({ name: "env", variable });
        if (permission.state !== "denied") throw new Error("Expected denied environment lookup");
      }
      const res = await verifyAgyIdentity({
        now: () => new Date(${JSON.stringify(FIXED_IDENTITY_TIME)}),
      });
      console.log(JSON.stringify(res));
    `,
    );
    const verify = async (variable?: string) => {
      const out = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--no-config",
          "--no-prompt",
          "--deny-sys=uid",
          `--allow-read=${fx.root},${HOOKS_DIR}`,
          "--allow-env",
          ...(variable ? [`--deny-env=${variable}`] : []),
          script,
          ...(variable ? [variable] : []),
        ],
        env: variable
          ? { ...env, [variable]: variable === "AGY_HOOK_RECORD_PATH" ? "off" : "other-session" }
          : env,
        clearEnv: true,
        stdin: "null",
      }).output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
      return JSON.parse(new TextDecoder().decode(out.stdout));
    };
    const unset = await verify();
    assert(unset.ok);
    assertEquals(unset.record, CANONICAL_ALPHA);
    for (const name of ["AGY_HOOK_RECORD_PATH", "CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"]) {
      const denied = await verify(name);
      assertFalse(denied.ok);
      assertStringIncludes(denied.reason, name);
    }
  });
});

Deno.test("Failed atomic publish discards temporary .write-* file and preserves existing identity", async () => {
  await withAgyIdentityFixture(async (fx) => {
    assert((await fx.publish(CANONICAL_ALPHA)).ok);
    let capturedTempPath = "";
    const failed = await fx.publish(
      {
        conversationId: "alpha",
        modelName: "gemini-4-neon-high",
        transcriptPath: "/tmp/alpha.jsonl",
      },
      {
        beforeRename: (tempPath) => {
          capturedTempPath = tempPath;
          return Promise.reject(new Error("simulated failure before rename"));
        },
      },
    );
    assertFalse(failed.ok);
    assert(capturedTempPath.includes(".write-"));

    // Temp file must be discarded and previous Carbon record must remain intact.
    let tempExists = true;
    try {
      await Deno.lstat(capturedTempPath);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) tempExists = false;
    }
    assertFalse(tempExists, "temporary .write-* file must be removed on failure");

    const stillCarbon = await fx.verify({
      conversationId: CANONICAL_ALPHA.conversationId,
      modelName: CANONICAL_ALPHA.modelName,
      transcriptPath: CANONICAL_ALPHA.transcriptPath,
    });
    assert(stillCarbon.ok);
    assertEquals(stillCarbon.record.modelName, CANONICAL_ALPHA.modelName);
  });
});

// --- 5. Exact expiry boundaries and automatic cleanup ---

Deno.test("Expiry and automatic cleanup: exact millisecond boundary checks and peer sweep", async () => {
  assertEquals(parseUtcIsoTimestamp(FIXED_IDENTITY_TIME), Date.parse(FIXED_IDENTITY_TIME));
  assertEquals(parseUtcIsoTimestamp("yesterday"), null);
  assertEquals(parseUtcIsoTimestamp("2026-12-15T12:00:00+00:00"), null);
  assertEquals(IDENTITY_TTL_MS, 86_400_000);

  const baseMs = Date.parse(FIXED_IDENTITY_TIME);
  assertEquals(checkTimestampFreshness(baseMs, baseMs), "fresh");
  assertEquals(checkTimestampFreshness(baseMs, baseMs + IDENTITY_TTL_MS - 1), "fresh");
  assertEquals(checkTimestampFreshness(baseMs, baseMs + IDENTITY_TTL_MS), "expired");
  assertEquals(checkTimestampFreshness(baseMs, baseMs + IDENTITY_TTL_MS + 1), "expired");
  assertEquals(checkTimestampFreshness(baseMs, baseMs - 1), "future");

  await withAgyIdentityFixture(async (fx) => {
    const transcriptPath = await writeAgyHumanTranscript(fx.root, "alpha");
    await Deno.writeTextFile(fx.recordPath, '{"diagnostic":"keep"}\n');

    const alphaRecord = {
      conversationId: "alpha",
      modelName: CANONICAL_ALPHA.modelName,
      transcriptPath,
    };
    assert((await fx.publish(alphaRecord, { now: () => new Date("2026-12-15T12:00:00.000Z") })).ok);

    // Accept at 2026-12-16T11:59:59.999Z.
    assert(
      (await fx.verify({
        ...alphaRecord,
        now: () => new Date("2026-12-16T11:59:59.999Z"),
      })).ok,
    );

    // Refuse at 2026-12-16T12:00:00.000Z, 2026-12-16T12:00:00.001Z, and 2026-12-15T11:59:59.999Z.
    for (
      const at of [
        "2026-12-16T12:00:00.000Z",
        "2026-12-16T12:00:00.001Z",
        "2026-12-15T11:59:59.999Z",
      ]
    ) {
      const res = await fx.verify({ ...alphaRecord, now: () => new Date(at) });
      assertFalse(res.ok, `expected refusal at ${at}`);
    }

    // Place non-cleanup artifacts in the same directory: symlink, unrelated file, malformed JSON,
    // mismatched conversationId, non-0600 file, and an unexpired gamma record.
    await fx.publish(
      { conversationId: "gamma", modelName: "gemini-4-neon-high", transcriptPath: "/tmp/g.jsonl" },
      { now: () => new Date("2026-12-16T06:00:00.000Z") },
    );
    const hidden = await fx.publish({ ...CANONICAL_ALPHA, conversationId: ".peer" });
    assert(hidden.ok);
    const tempPath = join(fx.identityDir, ".write-unfinished");
    await Deno.writeTextFile(tempPath, JSON.stringify(CANONICAL_ALPHA), { mode: 0o600 });
    const unrelatedPath = join(fx.identityDir, "notes.txt");
    await Deno.writeTextFile(unrelatedPath, "unrelated", { mode: 0o600 });
    const malformedPath = await fx.writeRawIdentity("corrupt", "{bad");
    const mismatchPath = await fx.writeRawIdentity(
      "mismatch",
      JSON.stringify({
        conversationId: "different-id",
        modelName: "gemini-4-neon-high",
        transcriptPath: "/tmp/m.jsonl",
        timestamp: "2026-12-14T00:00:00.000Z",
      }),
    );
    const wideModePath = await fx.writeRawIdentity(
      "wide",
      JSON.stringify({
        conversationId: "wide",
        modelName: "gemini-4-neon-high",
        transcriptPath: "/tmp/w.jsonl",
        timestamp: "2026-12-14T00:00:00.000Z",
      }),
      0o644,
    );
    const symlinkPeerPath = join(fx.identityDir, "linked.json");
    await Deno.symlink(unrelatedPath, symlinkPeerPath);

    // Next writer publishes beta at 2026-12-16T12:00:00.000Z: removes expired alpha and .peer, keeps gamma
    // and all non-qualifying entries, and leaves transcript & diagnostic log untouched.
    const pubBeta = await fx.publish(CANONICAL_BETA, {
      now: () => new Date("2026-12-16T12:00:00.000Z"),
    });
    assert(pubBeta.ok);
    assertEquals(pubBeta.cleaned.sort(), [".peer", "alpha"]);
    await assertRejects(() => Deno.lstat(hidden.path), Deno.errors.NotFound);

    let alphaExists = true;
    try {
      await Deno.lstat(join(fx.identityDir, "alpha.json"));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) alphaExists = false;
    }
    assertFalse(alphaExists, "expired alpha.json must be removed");

    for (
      const preserved of [
        join(fx.identityDir, "beta.json"),
        join(fx.identityDir, "gamma.json"),
        tempPath,
        unrelatedPath,
        malformedPath,
        mismatchPath,
        wideModePath,
        symlinkPeerPath,
      ]
    ) {
      await Deno.lstat(preserved);
    }

    assertEquals(await Deno.readTextFile(fx.recordPath), '{"diagnostic":"keep"}\n');
    assertStringIncludes(await Deno.readTextFile(transcriptPath), "run tests");

    // Returning conversation refreshes its own evidence and verifies again.
    const pubAlphaAgain = await fx.publish(alphaRecord, {
      now: () => new Date("2026-12-16T12:05:00.000Z"),
    });
    assert(pubAlphaAgain.ok);
    assert(
      (await fx.verify({
        ...alphaRecord,
        now: () => new Date("2026-12-16T12:05:01.000Z"),
      })).ok,
    );
  });
});

// --- 6. Real two-process concurrency: lock serialization, atomic rename, and concurrent refresh ---

Deno.test("Concurrency: two real writer processes serialize under the directory lock and preserve concurrently refreshed records", async () => {
  await withAgyIdentityFixture(async (fx) => {
    // Seed alpha at T0; beta will wait on lock while alpha refreshes to T0+23h before beta sweeps at T0+24h.
    assert(
      (await fx.publish(CANONICAL_ALPHA, { now: () => new Date("2026-12-15T12:00:00.000Z") })).ok,
    );

    const writerScript = `
      import { publishAgyIdentity } from ${JSON.stringify(IDENTITY_MODULE_URL)};
      const [recordPath, convId, modelName, transcriptPath, isoNow, action] = Deno.args;
      const res = await publishAgyIdentity(
        { conversationId: convId, modelName, transcriptPath },
        {
          recordPath,
          now: () => new Date(isoNow),
          onLockAcquired: async () => {
            if (action !== "hold") return;
            await Deno.stdout.write(new Uint8Array([1]));
            // The parent releases the lock holder by closing its input.
            await Deno.stdin.read(new Uint8Array(1));
          },
        },
      );
      if (!res.ok) {
        console.error(res.reason);
        Deno.exit(1);
      }
    `;

    const spawnWriter = (
      convId: string,
      modelName: string,
      transcriptPath: string,
      isoNow: string,
      hold = false,
    ) =>
      new Deno.Command(Deno.execPath(), {
        args: [
          "eval",
          "--no-config",
          "--allow-read",
          "--allow-write",
          "--allow-env",
          "--allow-sys=uid",
          writerScript,
          fx.recordPath,
          convId,
          modelName,
          transcriptPath,
          isoNow,
          hold ? "hold" : "publish",
        ],
        signal: AbortSignal.timeout(10_000),
        stdin: hold ? "piped" : "null",
        stdout: "piped",
        stderr: "piped",
      }).spawn();

    // Writer 1 acquires lock and refreshes alpha at 2026-12-16T11:00:00.000Z (unexpired at 12:00Z).
    const w1 = spawnWriter(
      "alpha",
      "gemini-4-neon-high",
      "/tmp/alpha.jsonl",
      "2026-12-16T11:00:00.000Z",
      true,
    );
    // This process is the second writer. Prove contention before allowing alpha to finish.
    const betaNow = () => new Date("2026-12-16T12:00:00.000Z");
    const ready = w1.stdout.getReader();
    try {
      assertEquals((await ready.read()).value, new Uint8Array([1]));
      const blocked = await fx.publish(CANONICAL_BETA, { now: betaNow, lockWaitMs: 0 });
      assertFalse(blocked.ok);
      assertStringIncludes(blocked.reason, "timed out waiting for identity directory lock");
      await assertRejects(
        () => Deno.lstat(join(fx.identityDir, "beta.json")),
        Deno.errors.NotFound,
      );
    } finally {
      ready.releaseLock();
      await w1.stdin.close();
    }
    const [out1, res2] = await Promise.all([
      w1.output(),
      fx.publish(CANONICAL_BETA, { now: betaNow }),
    ]);
    assertEquals(out1.code, 0, new TextDecoder().decode(out1.stderr));
    assert(res2.ok);
    // After acquiring the lock, beta must see the refreshed timestamp and retain alpha.
    assertEquals(res2.cleaned, []);

    const verifyAlpha = await fx.verify({
      conversationId: "alpha",
      modelName: "gemini-4-neon-high",
      transcriptPath: "/tmp/alpha.jsonl",
      now: () => new Date("2026-12-16T12:00:00.000Z"),
    });
    assert(verifyAlpha.ok, verifyAlpha.ok ? "" : verifyAlpha.reason);

    const verifyBeta = await fx.verify({
      conversationId: CANONICAL_BETA.conversationId,
      modelName: CANONICAL_BETA.modelName,
      transcriptPath: CANONICAL_BETA.transcriptPath,
      now: () => new Date("2026-12-16T12:00:00.000Z"),
    });
    assert(verifyBeta.ok, verifyBeta.ok ? "" : verifyBeta.reason);

    // Concurrent updates to the SAME conversation never expose a partial JSON object to readers.
    const burst = [
      spawnWriter(
        "alpha",
        "gemini-4-carbon-high",
        "/tmp/alpha.jsonl",
        "2026-12-16T12:01:00.000Z",
      ),
      spawnWriter("alpha", "gemini-4-neon-high", "/tmp/alpha.jsonl", "2026-12-16T12:01:00.000Z"),
    ];
    for (let i = 0; i < 10; i++) {
      const text = await Deno.readTextFile(join(fx.identityDir, "alpha.json"));
      const parsed = parseIdentityRecord(text);
      assert(parsed.ok, `reader observed partial or invalid JSON: ${text}`);
      await new Promise((r) => setTimeout(r, 5));
    }
    for (const proc of burst) {
      const o = await proc.output();
      assertEquals(o.code, 0, new TextDecoder().decode(o.stderr));
    }
  });
});

// --- 7. End-to-end shim + skill-run handoff + helper origin preservation ---

Deno.test("Integration: shim publishes only on PreToolUse agy-model-guard.sh, independent of diagnostic log and verdict", async () => {
  await withAgyIdentityFixture(async (fx) => {
    const transcriptPath = await writeAgyHumanTranscript(fx.root, "alpha");
    const payload = {
      toolCall: { name: "read_file", args: { Path: "/tmp/notes.md" } },
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath,
      stepIdx: 1,
    };

    // 1. Non-model-guard PreToolUse hook (block-secret-dumps.sh) must NOT publish identity.
    const otherPre = await runShimPure(
      "PreToolUse",
      "Bash",
      join(HOOKS_DIR, "block-secret-dumps.sh"),
      JSON.stringify(payload),
      fx.recordPath,
    );
    assertEquals(otherPre.decision, "allow");
    let dirExists = true;
    try {
      await Deno.lstat(fx.identityDir);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) dirExists = false;
    }
    assertFalse(dirExists, "non-model-guard PreToolUse must not publish identity");

    // 2. Gmail probe must NOT publish identity.
    const gmailRes = await runShimPure(
      "PreToolUse",
      "send_email",
      join(HOOKS_DIR, "block-agy-gmail-send-delete.sh"),
      JSON.stringify({ ...payload, toolCall: { name: "list_email_labels", args: {} } }),
      fx.recordPath,
    );
    assertEquals(gmailRes.decision, "allow");
    dirExists = true;
    try {
      await Deno.lstat(fx.identityDir);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) dirExists = false;
    }
    assertFalse(dirExists, "Gmail fence must not publish identity");

    // 3. PostToolUse even targeting agy-model-guard.sh must NOT publish identity.
    await runShimPure(
      "PostToolUse",
      ".*",
      join(HOOKS_DIR, "agy-model-guard.sh"),
      JSON.stringify(payload),
      fx.recordPath,
    );
    dirExists = true;
    try {
      await Deno.lstat(fx.identityDir);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) dirExists = false;
    }
    assertFalse(dirExists, "PostToolUse must not publish identity");

    // 4. PreToolUse on agy-model-guard.sh DOES publish identity via real bash shim (--allow-sys=uid).
    const cmd = new Deno.Command("bash", {
      args: [SHIM_PATH, "PreToolUse", btoa(".*"), join(HOOKS_DIR, "agy-model-guard.sh")],
      env: {
        ...Deno.env.toObject(),
        HOME: fx.home,
        AGY_HOOK_RECORD_PATH: fx.recordPath,
        WORKFLOW_SWITCH_PATH: "/dev/null",
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    });
    const child = cmd.spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
    await writer.close();
    const shimOut = await child.output();
    assertEquals(shimOut.code, 0, new TextDecoder().decode(shimOut.stderr));
    assertEquals(JSON.parse(new TextDecoder().decode(shimOut.stdout).trim()).decision, "allow");

    // Verify with live clock.
    const verified = await verifyAgyIdentity({
      recordPath: fx.recordPath,
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath,
      env: () => undefined,
    });
    assert(verified.ok, verified.ok ? "" : verified.reason);

    // 5. Delayed PostToolUse with a different modelName cannot overwrite the published identity.
    await runShimPure(
      "PostToolUse",
      ".*",
      join(HOOKS_DIR, "agy-model-guard.sh"),
      JSON.stringify({ ...payload, modelName: "gemini-4-neon-high" }),
      fx.recordPath,
    );
    const stillCarbon = await verifyAgyIdentity({
      recordPath: fx.recordPath,
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath,
      env: () => undefined,
    });
    assert(stillCarbon.ok);

    // 6. Unwritable diagnostic log does NOT block identity publication.
    const dirAsLogPath = join(fx.root, "log-is-a-dir");
    await Deno.mkdir(dirAsLogPath, { mode: 0o700 });
    const fixtureUid = (await Deno.lstat(fx.root)).uid;
    await runShimPure(
      "PreToolUse",
      ".*",
      join(HOOKS_DIR, "agy-model-guard.sh"),
      JSON.stringify(payload),
      dirAsLogPath,
      fixtureUid !== null ? { expectedUid: fixtureUid } : undefined,
    );
    const publishedDespiteBadLog = await verifyAgyIdentity({
      recordPath: dirAsLogPath,
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath,
      env: () => undefined,
    });
    assert(
      publishedDespiteBadLog.ok,
      publishedDespiteBadLog.ok ? "" : publishedDespiteBadLog.reason,
    );

    // 7. Unwritable/invalid identity directory does NOT change agy-model-guard's verdict.
    const blockedLog = join(fx.root, "blocked-id.jsonl");
    await Deno.writeTextFile(identityDirForRecordPath(blockedLog), "not-a-dir");
    const allowVerdict = await runShimPure(
      "PreToolUse",
      ".*",
      join(HOOKS_DIR, "agy-model-guard.sh"),
      JSON.stringify(payload),
      blockedLog,
    );
    assertEquals(allowVerdict.decision, "allow");
    const denyVerdict = await runShimPure(
      "PreToolUse",
      ".*",
      join(HOOKS_DIR, "agy-model-guard.sh"),
      JSON.stringify({ ...payload, modelName: "gemini-3.8-flash-high" }),
      blockedLog,
    );
    assertEquals(denyVerdict.decision, "deny");
  });
});

Deno.test("Integration: check_agy_skill_run -> agy-skill-run.sh -> verifyAgyIdentity handoff (human & helper conversations)", async () => {
  await withAgyIdentityFixture(async (fx) => {
    // Human conversation handoff.
    const humanTranscript = await writeAgyHumanTranscript(fx.root, "human-1", "run tests");
    const humanPayload = {
      toolCall: { name: "run_command", args: { CommandLine: "echo verify" } },
      conversationId: "human-1",
      modelName: "gemini-4-neon-high",
      transcriptPath: humanTranscript,
    };
    const hookResult = handlePreToolUse(humanPayload, undefined, undefined, fx.home);
    assertEquals(hookResult.decision, "allow");
    assert(hookResult.overwrite?.CommandLine);

    assert(
      (await fx.publish(
        {
          conversationId: "human-1",
          modelName: "gemini-4-neon-high",
          transcriptPath: humanTranscript,
        },
        { now: () => new Date() },
      )).ok,
    );

    // Execute the rewritten command using local scripts/agy-skill-run.sh to verify env handoff.
    const verifyCmd =
      `deno eval --no-config --allow-read --allow-env 'import { verifyAgyIdentity } from ${
        JSON.stringify(IDENTITY_MODULE_URL)
      }; const r = await verifyAgyIdentity(); if (!r.ok) { console.error(r.reason); Deno.exit(1); } console.log(JSON.stringify(r.record));'`;
    const rewrittenForVerify = handlePreToolUse(
      {
        ...humanPayload,
        toolCall: { name: "run_command", args: { CommandLine: verifyCmd } },
      },
      undefined,
      undefined,
      fx.home,
    ).overwrite!.CommandLine.replace(INSTALLED_SCRIPT_PATH, SKILL_RUN_SCRIPT);

    const runOut = await new Deno.Command("bash", {
      args: ["-c", rewrittenForVerify],
      env: {
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
        HOME: fx.home,
        AGY_HOOK_RECORD_PATH: fx.recordPath,
        // Stale inherited values must be cleared by agy-skill-run.sh before exporting fresh ones.
        AGY_CONVERSATION_ID: "stale-parent",
        AGY_MODEL_NAME: "gemini-3.8-flash-high",
        AGY_TRANSCRIPT_PATH: "/tmp/stale.jsonl",
      },
      clearEnv: true,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(runOut.code, 0, new TextDecoder().decode(runOut.stderr));
    const verifiedRecord = JSON.parse(new TextDecoder().decode(runOut.stdout).trim());
    assertEquals(verifiedRecord.conversationId, "human-1");
    assertEquals(verifiedRecord.modelName, "gemini-4-neon-high");
    assertEquals(verifiedRecord.transcriptPath, humanTranscript);

    // Helper conversation handoff retains helper identity and helper origin.
    const { helperTranscriptPath } = await writeAgyHelperTranscript(
      fx.root,
      "parent-1",
      "helper-1",
      "run tests",
      "delegated work",
    );
    const helperHook = handlePreToolUse(
      {
        toolCall: { name: "run_command", args: { CommandLine: verifyCmd } },
        conversationId: "helper-1",
        modelName: "gemini-helium-high",
        transcriptPath: helperTranscriptPath,
      },
      undefined,
      undefined,
      fx.home,
    );
    assertEquals(helperHook.decision, "allow");
    assert(helperHook.overwrite?.CommandLine);
    assertStringIncludes(helperHook.overwrite.CommandLine, "--conversation-id 'helper-1'");

    assert(
      (await fx.publish(
        {
          conversationId: "helper-1",
          modelName: "gemini-helium-high",
          transcriptPath: helperTranscriptPath,
        },
        { now: () => new Date() },
      )).ok,
    );

    const helperOut = await new Deno.Command("bash", {
      args: [
        "-c",
        helperHook.overwrite.CommandLine.replace(INSTALLED_SCRIPT_PATH, SKILL_RUN_SCRIPT),
      ],
      env: {
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
        HOME: fx.home,
        AGY_HOOK_RECORD_PATH: fx.recordPath,
      },
      clearEnv: true,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(helperOut.code, 0, new TextDecoder().decode(helperOut.stderr));
    const helperRecord = JSON.parse(new TextDecoder().decode(helperOut.stdout).trim());
    assertEquals(helperRecord.conversationId, "helper-1");
    assertEquals(helperRecord.modelName, "gemini-helium-high");
    assertEquals(helperRecord.transcriptPath, helperTranscriptPath);
  });
});
