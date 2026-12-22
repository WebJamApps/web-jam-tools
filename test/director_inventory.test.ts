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

Deno.test("work reports refuse traversal, links, sensitive content, missing patches and invalid Git evidence", () =>
  withDirectorFixture(async (fx) => {
    const { cwd, git, destination, write } = await checkout(fx.root);
    for (
      const path of [
        ".env",
        "dist/output.js",
        "src/../other.patch",
        "/tmp/other.ts",
        "node_modules/a",
        "a\\b",
        "src/.git/config",
        "src/secrets.json",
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
        "secret.patch",
      ]
    ) {
      assertThrows(() => parseWorkReport({ files: [], patches: [path] }, cwd));
    }
    const report = { files: [file], patches: ["review.patch"] };
    const read = () => readWorkSnapshot(cwd, branch, destination, report);
    await assertRejects(read, Error, "Preserve the checkout");
    const path = join(cwd, "review.patch");
    await Deno.symlink(join(cwd, file), path);
    await assertRejects(read);
    await Deno.remove(path);
    await Deno.link(join(cwd, file), path);
    await assertRejects(read);
    await Deno.remove(path);
    await write("review.patch", "review\n");
    await write(file, "-----BEGIN " + "PRIVATE KEY-----\n");
    await assertRejects(read);
    await git("add", file);
    await write(file, "ok\n");
    await assertRejects(read);
    await git("add", file);
    await assertRejects(() => readWorkSnapshot(cwd, "wrong", destination, report));
    await assertRejects(() =>
      readWorkSnapshot(cwd, branch, { ...destination, remote: "0".repeat(40) }, report)
    );
    await git("remote", "set-url", "origin", "https://github.com/WebJamApps/other.git");
    await assertRejects(read);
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
        // Same repository, different run. A concurrent claim makes even reading unsafe.
        const competing = structuredClone(saved.record);
        competing.runId = newRunId(new Date());
        await saveRecord(competing, director);
        await assertRejects(() => capture(), Error, "Competing assignment");
        for (
          const bad of [
            { handoffId: "unknown" },
            { head: "bad" },
            { destination: { ...destination, repository: "wrong" } },
            { entries: [{ ...first.entries[0], path: "../other.patch" }] },
            { content: "must never be persisted" },
          ]
        ) {
          const changed = structuredClone(saved.record);
          Object.assign(changed.assignments[0].inventory!, bad);
          assertThrows(() => parseRunRecord(changed, run.runId));
        }
      }),
  );
}
