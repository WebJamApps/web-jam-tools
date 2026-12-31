import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import { type InventorySource } from "../src/director/inventory.ts";
import type { WorkInventory } from "../src/director/inventory_record.ts";
import { parseRunRecord, type WorkerRef } from "../src/director/record.ts";
import {
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { newRunId, readRun, saveRecord } from "../src/director/store.ts";
import { parseWorkReport, readWorkSnapshot } from "../src/director/work_inventory.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

const repository = EPIC_SCOPE.repository;
const branch = "agy/2453-work";
const file = "src/example.ts", fresh = "src/new file.ts";
async function checkout(root: string) {
  const cwd = join(root, "checkout");
  await Deno.mkdir(join(cwd, "src"), { recursive: true });
  const git = async (...args: string[]) => {
    const result = await new Deno.Command("git", {
      cwd,
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
      env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).output();
    assert(result.success, "Fixture Git failed");
    return new TextDecoder().decode(result.stdout).trimEnd();
  };
  const write = (name: string, content: string) => Deno.writeTextFile(join(cwd, name), content);
  await git("init", "-b", "dev");
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@example.test");
  const origin = "https://github.com/" + repository + ".git";
  await git("remote", "add", "origin", origin);
  // A host-wide GitHub URL rewrite must not change the simulated checkout's identity.
  await git("config", `url.${origin}.insteadOf`, origin);
  await write(file, "original\n");
  await git("add", "--", file);
  await git("commit", "-m", "base");
  const base = await git("rev-parse", "HEAD");
  await git("checkout", "-b", branch);
  await write(file, "local only\n");
  await git("commit", "-am", "unpublished");
  const head = await git("rev-parse", "HEAD");
  const destination = { repository, branch, target: "dev", targetTip: base, remote: base };
  return { git, cwd, head, base, destination, write };
}

Deno.test("inventory separates commits, index, working edits, additions and patches without staging", () =>
  withDirectorFixture(async (fx) => {
    const { git, cwd, head, base, destination, write } = await checkout(fx.root);
    const patch = cwd + ".patches/review.patch";
    await Deno.mkdir(cwd + ".patches");
    await Deno.writeTextFile(patch, "review evidence\n");
    const inspect = (remote: string | null = base) =>
      readWorkSnapshot(cwd, branch, { ...destination, remote }, {
        files: [file, fresh],
        patches: [patch],
      });
    assertEquals(await git("status", "--porcelain"), "");
    const clean = await inspect(null);
    assertEquals(clean.commits, [head]);
    assertEquals(clean.base, base);
    assertEquals(clean.entries.map((e) => e.path), [patch]);
    assertEquals((await inspect(head)).commits, []);
    await write(file, "staged text\n");
    await git("add", file);
    await write(file, "unstaged text\n");
    await write(fresh, "new source\n");
    await write("other.ts", "unrelated\n");
    await Deno.mkdir(join(cwd, "dist"));
    await write("dist/output.js", "generated\n");
    await write(".env", "private fixture text\n");
    const before = await git("status", "--porcelain", "--untracked-files=all");
    const snapshot = await inspect();
    assertEquals(snapshot.entries.map((e) => [e.layer, e.path]), [
      ["index", file],
      ["working", file],
      ["new", fresh],
      ["patch", patch],
    ]);
    assert(snapshot.entries[0].digest !== snapshot.entries[1].digest);
    assertEquals(snapshot.excluded, 3);
    assertEquals(await git("status", "--porcelain", "--untracked-files=all"), before);
    assertEquals(await git("show", ":" + file), "staged text");
    assertEquals(await git("rev-parse", "HEAD"), head);
    assert(
      !/staged text|new source|private fixture|unrelated|review evidence|\.env|output\.js|other\.ts/
        .test(JSON.stringify(snapshot)),
    );
    await Deno.remove(join(cwd, file));
    assertEquals((await inspect()).entries[1].digest, null);
    await git("add", file);
    assertEquals((await inspect()).entries[0].digest, null);
  }));

Deno.test("work reports omit unsafe/missing items with incomplete=true while refusing traversal, links and invalid Git evidence", () =>
  withDirectorFixture(async (fx) => {
    const { cwd, git, head, base, destination, write } = await checkout(fx.root);
    // Structural violations still refuse the entire report.
    for (
      const path of [
        "src/../other.patch",
        "/tmp/other.ts",
        "a\\b",
        "src/.git/config",
      ]
    ) {
      assertThrows(() => parseWorkReport({ files: [path], patches: [] }, cwd));
    }
    for (
      const path of [
        "../other.patch",
        cwd + "/review.patch",
        "unrelated",
        "/other/review.patch",
      ]
    ) {
      assertThrows(() => parseWorkReport({ files: [], patches: [path] }, cwd));
    }
    const report = { files: [file], patches: ["review.patch"] };
    const read = () => readWorkSnapshot(cwd, branch, destination, report);

    // Missing patch is reported as omitted (incomplete=true) while still recording commits.
    const missing = await read();
    assertEquals(missing.commits, [head]);
    assertEquals(missing.incomplete, true);
    assertEquals(missing.omitted, [{
      layer: "patch",
      path: "review.patch",
      reason: "missing-patch",
    }]);

    // Symlinks and hardlinks still refuse the whole inventory.
    const path = join(cwd, "review.patch");
    await Deno.symlink(join(cwd, file), path);
    await assertRejects(read, Error, "Preserve the checkout");
    await Deno.remove(path);
    await Deno.link(join(cwd, file), path);
    await assertRejects(read);
    await Deno.remove(path);

    // Binary files and ordinary source files with "credential"/"secret" in their name succeed.
    await write("review.patch", "review\n");
    const pngPath = "assets/logo.png";
    await Deno.mkdir(join(cwd, "assets"), { recursive: true });
    await Deno.writeFile(
      join(cwd, pngPath),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]),
    );
    const detectorPath = "hooks/lib/detect_credential_literal.ts";
    await Deno.mkdir(join(cwd, "hooks", "lib"), { recursive: true });
    await write(detectorPath, "export const ok = true;\n");
    const tokenSource = "src/github-token/check_expiry.ts";
    await Deno.mkdir(join(cwd, "src/github-token"), { recursive: true });
    await write(tokenSource, "export const expiry = 1;\n");
    await Deno.mkdir(join(cwd, "dist"), { recursive: true });
    await write("dist/output.js", "generated\n");
    await write(".env", "PRIVATE=1\n");
    await write("src/secrets.json", '{"k":"v"}\n');
    await write("secret.patch", "diff\n");

    const cleanSpecial = await readWorkSnapshot(cwd, branch, destination, {
      files: [pngPath, detectorPath, tokenSource],
      patches: ["review.patch"],
    });
    assertEquals(cleanSpecial.incomplete, false);
    assertEquals(cleanSpecial.omitted, []);
    assertEquals(cleanSpecial.entries.map((e) => [e.layer, e.path]), [
      ["new", pngPath],
      ["new", detectorPath],
      ["new", tokenSource],
      ["patch", "review.patch"],
    ]);

    // Sensitive paths, generated output, and sensitive content omit only the unsafe files
    // and mark the inventory incomplete while preserving safe files, binaries, commits and patches.
    await write(file, "-----BEGIN " + "PRIVATE KEY-----\n");
    const partialWorking = await readWorkSnapshot(cwd, branch, destination, {
      files: [file, pngPath, detectorPath, ".env", "dist/output.js", "src/secrets.json"],
      patches: ["review.patch", "secret.patch"],
    });
    assertEquals(partialWorking.commits, [head]);
    assertEquals(partialWorking.incomplete, true);
    assertEquals(partialWorking.entries.map((e) => [e.layer, e.path]), [
      ["new", pngPath],
      ["new", detectorPath],
      ["patch", "review.patch"],
    ]);
    assertEquals(partialWorking.omitted, [
      { layer: "working", path: file, reason: "sensitive-content" },
      { layer: "new", path: ".env", reason: "sensitive-path" },
      { layer: "new", path: "dist/output.js", reason: "generated-output" },
      { layer: "new", path: "src/secrets.json", reason: "sensitive-path" },
      { layer: "patch", path: "secret.patch", reason: "sensitive-path" },
    ]);
    assert(!/BEGIN PRIVATE KEY|PRIVATE=1/.test(JSON.stringify(partialWorking)));

    // Staged secret with clean working copy omits index layer while recording working layer.
    await git("add", file);
    await write(file, "ok\n");
    const partialStaged = await read();
    assertEquals(partialStaged.incomplete, true);
    assertEquals(partialStaged.omitted, [
      { layer: "index", path: file, reason: "sensitive-content" },
    ]);
    assertEquals(partialStaged.entries.map((e) => [e.layer, e.path]), [
      ["working", file],
      ["patch", "review.patch"],
    ]);

    // Target advancing on GitHub without a local fetch still computes local commits and marks targetMoved.
    await git("add", file);
    const unfetchedTarget = "f".repeat(40);
    const movedExisting = await readWorkSnapshot(
      cwd,
      branch,
      { ...destination, targetTip: unfetchedTarget, remote: base },
      report,
    );
    assertEquals(movedExisting.targetMoved, true);
    assertEquals(movedExisting.base, base);
    assertEquals(movedExisting.commits, [head]);
    assertEquals(movedExisting.incomplete, false);

    const movedNew = await readWorkSnapshot(
      cwd,
      branch,
      { ...destination, targetTip: unfetchedTarget, remote: null },
      report,
    );
    assertEquals(movedNew.targetMoved, true);
    assertEquals(movedNew.base, base);
    assertEquals(movedNew.commits, [head]);
    assertEquals(movedNew.incomplete, false);

    // Invalid Git state (wrong branch, unknown remote head, wrong origin) still refuses.
    await assertRejects(() => readWorkSnapshot(cwd, "wrong", destination, report));
    await assertRejects(() =>
      readWorkSnapshot(cwd, branch, { ...destination, remote: "0".repeat(40) }, report)
    );
    await git("remote", "set-url", "origin", "https://github.com/WebJamApps/other.git");
    await assertRejects(read);
  }));

Deno.test("an oversized staged blob is omitted without losing the inventory", () =>
  withDirectorFixture(async (fx) => {
    const { cwd, git, destination, head } = await checkout(fx.root);
    const big = "src/large.bin";
    using output = await Deno.open(join(cwd, big), { create: true, write: true });
    await output.truncate(32 * 1024 * 1024 + 1);
    await git("add", big);
    const result = await readWorkSnapshot(cwd, branch, destination, { files: [big], patches: [] });
    assertEquals(result.commits, [head]);
    assertEquals(result.incomplete, true);
    assertEquals(result.omitted, [{ layer: "index", path: big, reason: "size-limit" }]);
  }));

const workers: WorkerRef[] = [
  { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
  { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
  { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
];
for (const worker of workers) {
  Deno.test(
    worker.tool + " inventory binds the assignment and preserves registered patches on failure",
    () =>
      withDirectorFixture(async (fx) => {
        const { cwd, destination, write, head } = await checkout(fx.root);
        await fx.session(SESSION_A);
        const director = fx.options(SESSION_A);
        const run = await startRun(EPIC_SCOPE, director);
        const claim = await claimAssignment(run.runId, {
          repository,
          number: 2453,
          skill: "work-issue",
          worker,
        }, director);
        await recordOutcome(run.runId, claim.key, claim.handoffId, {
          reportedModel: worker.model,
          sessionRef: "fixture-worker",
          observedEffort: "high",
          observedUltracode: "unknown",
          turnStatus: "finished",
        }, director);
        await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
          worktree: cwd,
          worktreeDigest: "a".repeat(64),
        }, director);
        const source: InventorySource = {
          stopped: () => Promise.resolve(true),
          destination: () => Promise.resolve(destination),
        };
        const args = ["inventory-work", run.runId, claim.key, claim.handoffId];
        const capture = (inventorySource = source, patches = ["review.patch"]) =>
          directorCommand(args, {
            director,
            inventorySource,
            assessmentInput: { files: [file], patches },
          }) as Promise<WorkInventory>;
        await write("review.patch", "local review\n");
        const register = (path: string) =>
          directorCommand(["register-patch", ...args.slice(1), path], { director });
        await assertRejects(() => register("../other.patch"));
        await register("review.patch");
        await register("review.patch");
        const first = await capture(source, []);
        assertEquals(first.entries.map((e) => e.path), ["review.patch"]);
        assertEquals(first.commits, [head]);
        assertEquals(await capture(source, []), first);
        await assertRejects(() => capture({ ...source, stopped: () => Promise.resolve(false) }));
        await assertRejects(() =>
          capture({ ...source, destination: () => Promise.reject(new Error("unavailable")) })
        );
        await assertRejects(() =>
          directorCommand([...args.slice(0, 3), crypto.randomUUID()], {
            director,
            inventorySource: source,
            assessmentInput: { files: [], patches: [] },
          })
        );
        let reads = 0;
        await assertRejects(() =>
          capture({
            ...source,
            destination: async () => {
              if (++reads === 2) {
                await Deno.remove(join(cwd, "review.patch"));
                await Deno.symlink(join(cwd, file), join(cwd, "review.patch"));
              }
              return destination;
            },
          })
        );
        await assertRejects(() => capture(source, []));
        const saved = await readRun(run.runId, director);
        assert("record" in saved);
        assertEquals(saved.record.assignments[0].inventory, first);
        assertEquals(saved.record.assignments[0].handoffs[0].registeredPatches, ["review.patch"]);

        // Removing a registered patch reports it as missing (incomplete) instead of discarding
        // the rest of the inventory, and retiring it clears the gap cleanly.
        await Deno.remove(join(cwd, "review.patch"));
        const afterDelete = await capture(source, []);
        assertEquals(afterDelete.commits, [head]);
        assertEquals(afterDelete.incomplete, true);
        assertEquals(afterDelete.omitted, [{
          layer: "patch",
          path: "review.patch",
          reason: "missing-patch",
        }]);
        await assertRejects(() =>
          directorCommand(["retire-patch", ...args.slice(1), "unknown.patch", "applied"], {
            director,
          })
        );
        await directorCommand(["retire-patch", ...args.slice(1), "review.patch", "applied"], {
          director,
        });
        // Idempotent for same disposition, refuses conflicting disposition.
        await directorCommand(["retire-patch", ...args.slice(1), "review.patch", "applied"], {
          director,
        });
        await assertRejects(() =>
          directorCommand(["retire-patch", ...args.slice(1), "review.patch", "discarded"], {
            director,
          })
        );
        const afterRetire = await capture(source, []);
        assertEquals(afterRetire.incomplete, false);
        assertEquals(afterRetire.omitted, []);
        assertEquals(afterRetire.entries, []);
        assertEquals(afterRetire.commits, [head]);

        const savedAfterRetire = await readRun(run.runId, director);
        assert("record" in savedAfterRetire);
        assertEquals(savedAfterRetire.record.assignments[0].handoffs[0].retiredPatches, [{
          path: "review.patch",
          disposition: "applied",
        }]);
        // A later handoff must honor a prior disposition until a new registration starts a lifecycle.
        const later = structuredClone(savedAfterRetire.record);
        const assignment = later.assignments[0];
        const nextId = crypto.randomUUID();
        const next = structuredClone(assignment.handoffs[0]);
        next.id = nextId;
        delete next.registeredPatches;
        delete next.retiredPatches;
        assignment.handoffs.push(next);
        assignment.worktreeObservedTurn = `handoff:${nextId}`;
        await saveRecord(later, director);
        const laterArgs = [run.runId, claim.key, nextId];
        await assertRejects(
          () =>
            directorCommand(
              ["retire-patch", ...laterArgs, "review.patch", "discarded"],
              { director },
            ),
          Error,
          "different disposition",
        );
        await write("review.patch", "new review\n");
        await directorCommand(["register-patch", ...laterArgs, "review.patch"], { director });
        const again = await directorCommand(["inventory-work", ...laterArgs], {
          director,
          inventorySource: source,
          assessmentInput: { files: [file], patches: [] },
        }) as WorkInventory;
        assertEquals(again.entries.map((entry) => entry.path), ["review.patch"]);
        await directorCommand(["retire-patch", ...laterArgs, "review.patch", "discarded"], {
          director,
        });
        // Same repository, different run. A concurrent claim makes even reading unsafe.
        const competing = structuredClone(savedAfterRetire.record);
        competing.runId = newRunId(new Date());
        await saveRecord(competing, director);
        await assertRejects(
          () =>
            directorCommand(["inventory-work", ...laterArgs], {
              director,
              inventorySource: source,
              assessmentInput: { files: [file], patches: [] },
            }),
          Error,
          "Competing assignment",
        );
        for (
          const bad of [
            { handoffId: "unknown" },
            { head: "bad" },
            { destination: { ...destination, repository: "wrong" } },
            { entries: [{ ...first.entries[0], path: "../other.patch" }] },
            { incomplete: true },
            { content: "must never be persisted" },
          ]
        ) {
          const changed = structuredClone(savedAfterRetire.record);
          Object.assign(changed.assignments[0].inventory!, bad);
          assertThrows(() => parseRunRecord(changed, run.runId));
        }
      }),
  );
}

Deno.test("running workers can register checkout-relative and .patches/ paths before session or worktree is observed", () =>
  withDirectorFixture(async (fx) => {
    const { cwd, destination, write, head } = await checkout(fx.root);
    const outsidePatch = cwd + ".patches/running.patch";
    await Deno.mkdir(cwd + ".patches", { recursive: true });
    await Deno.writeTextFile(outsidePatch, "running patch\n");
    await write("review.patch", "relative patch\n");
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "claude-code": [0.9], codex: [0.9] }),
      allowanceMinimums: { "claude-code": 0.1, codex: 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, director);
    const claim = await claimAssignment(run.runId, {
      repository,
      number: 2453,
      skill: "work-issue",
      worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
    }, director);

    // Before session or worktree is observed (assignment status is "intended").
    await directorCommand(
      ["register-patch", run.runId, claim.key, claim.handoffId, "review.patch"],
      { director },
    );
    await directorCommand(
      ["register-patch", run.runId, claim.key, claim.handoffId, outsidePatch],
      { director },
    );
    await assertRejects(() =>
      directorCommand(["register-patch", run.runId, claim.key, claim.handoffId, "../other.patch"], {
        director,
      })
    );
    await assertRejects(() =>
      directorCommand(
        ["register-patch", run.runId, claim.key, claim.handoffId, "/other/review.patch"],
        { director },
      )
    );

    // After session is recorded (status "dispatched"), still before checkout is observed.
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      reportedModel: "claude-opus-5-6",
      sessionRef: "fixture-claude",
      observedEffort: "high",
      observedUltracode: "off",
      turnStatus: "finished",
    }, director);
    const secondOutside = cwd + ".patches/second.diff";
    await Deno.writeTextFile(secondOutside, "second diff\n");
    await directorCommand(
      ["register-patch", run.runId, claim.key, claim.handoffId, secondOutside],
      { director },
    );

    // Once the checkout is observed, inventoryWork validates all registered patches against cwd.
    await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
      worktree: cwd,
      worktreeDigest: "a".repeat(64),
    }, director);
    const inv = await directorCommand(
      ["inventory-work", run.runId, claim.key, claim.handoffId],
      {
        director,
        inventorySource: {
          stopped: () => Promise.resolve(true),
          destination: () => Promise.resolve(destination),
        },
        assessmentInput: { files: [file], patches: [] },
      },
    ) as WorkInventory;
    assertEquals(inv.commits, [head]);
    assertEquals(inv.incomplete, false);
    assertEquals(inv.entries.map((e) => e.path), [outsidePatch, secondOutside, "review.patch"]);

    // Registering a patch in another checkout's .patches/ folder while running is rejected on inventory.
    const second = await checkout(join(fx.root, "second"));
    const claim2 = await claimAssignment(run.runId, {
      repository,
      number: 2454,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, director);
    await directorCommand(
      [
        "register-patch",
        run.runId,
        claim2.key,
        claim2.handoffId,
        "/tmp/other-wt.patches/bad.patch",
      ],
      { director },
    );
    await recordOutcome(run.runId, claim2.key, claim2.handoffId, {
      reportedModel: "gpt-6.1-terra",
      sessionRef: "fixture-codex",
      observedEffort: "high",
      observedUltracode: "unknown",
      turnStatus: "finished",
    }, director);
    await recordAssignmentProgress(run.runId, claim2.key, claim2.handoffId, {
      worktree: second.cwd,
      worktreeDigest: "b".repeat(64),
    }, director);
    await assertRejects(
      () =>
        directorCommand(["inventory-work", run.runId, claim2.key, claim2.handoffId], {
          director,
          inventorySource: {
            stopped: () => Promise.resolve(true),
            destination: () => Promise.resolve(second.destination),
          },
          assessmentInput: { files: [], patches: [] },
        }),
      Error,
      "outside the observed checkout",
    );
  }));
