// test/design_issue_design_run.test.ts — "Finding every design revised in one run" and the run rows
// of "Path searches, revised designs and build checks" in the design-issue design: new, overlapping
// and resumed runs, conflicting edits, missing and unreadable files, and interrupted writes.
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import * as path from "@std/path";
import { runCli, runMatchDesignCli } from "../src/design-issue/cli.ts";
import {
  checkDesignRun,
  DesignRunError,
  getDesignRunRecordPath,
  loadDesignRun,
  newDesignRunId,
  newestRevisionVersion,
  recordDesignRevision,
  runDesignRunCli,
  startDesignRun,
} from "../src/design-issue/design_run.ts";

const doc = (version: string, body = "") =>
  `# Fixture\n\n## Revision History\n\n| Version | Date | Why |\n|---|---|---|\n| 1.0.0 | 2026-12-01 | start |\n| ${version} | 2026-12-05 | change |\n\n## Body\n\n${body}\n`;

interface Fixture {
  root: string;
  stateDir: string;
  a: string;
  b: string;
  c: string;
  write: (file: string, version: string, body?: string) => Promise<void>;
}

async function withFixture(fn: (f: Fixture) => Promise<void>) {
  const base = await Deno.makeTempDir({ prefix: "design-run-" });
  const root = path.join(base, "web-jam-llms");
  const stateDir = path.join(base, "state");
  const f: Fixture = {
    root,
    stateDir,
    a: path.join(root, "Ops", "a-design.md"),
    b: path.join(root, "Hooks", "b-design.md"),
    c: path.join(root, "Ops", "c-design.md"),
    write: async (file, version, body = "") => {
      await Deno.mkdir(path.dirname(file), { recursive: true });
      await Deno.writeTextFile(file, doc(version, body));
    },
  };
  try {
    for (const file of [f.a, f.b, f.c]) await f.write(file, "1.0.0");
    await Deno.mkdir(path.join(root, "Ops"), { recursive: true });
    await Deno.writeTextFile(path.join(root, "Ops", "notes.md"), "not a design\n");
    await Deno.mkdir(path.join(root, "resume-records"), { recursive: true });
    await Deno.writeTextFile(path.join(root, "resume-records", "x-design.md"), doc("9.9.9"));
    await fn(f);
  } finally {
    await Deno.chmod(base, 0o755).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
}

const start = (f: Fixture) => startDesignRun({ root: f.root, stateDir: f.stateDir });
const record = (f: Fixture, runId: string, file: string) =>
  recordDesignRevision(runId, file, { stateDir: f.stateDir });
const check = (f: Fixture, runId: string) => checkDesignRun(runId, { stateDir: f.stateDir });

Deno.test("a new run snapshots every active design and nothing else", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    assertMatch(run.runId, /^\d{8}T\d{6}Z-[0-9a-f]{8}$/);
    assertEquals(Object.keys(run.snapshot).sort(), [f.b, f.a, f.c].sort());
    const result = await check(f, run.runId);
    assertEquals(result, { runId: run.runId, revised: [], otherRuns: [], problems: [] });
  });
});

Deno.test("two runs started in the same second get different identifiers", () => {
  const now = new Date("2026-12-05T10:00:00Z");
  const ids = new Set(Array.from({ length: 20 }, () => newDesignRunId(now)));
  assertEquals(ids.size, 20);
});

Deno.test("case list: run A revises two designs and run B one, on the same date", async () => {
  await withFixture(async (f) => {
    const runA = await start(f);
    const runB = await start(f);
    await f.write(f.a, "1.1.0");
    await record(f, runA.runId, f.a);
    await f.write(f.b, "1.1.0");
    await record(f, runA.runId, f.b);
    await f.write(f.c, "1.1.0");
    await record(f, runB.runId, f.c);

    const a = await check(f, runA.runId);
    assertEquals(a.problems, []);
    assertEquals(a.revised.map((r) => r.path), [f.b, f.a]);
    assertEquals(a.otherRuns, [{ path: f.c, runId: runB.runId, version: "1.1.0" }]);

    const b = await check(f, runB.runId);
    assertEquals(b.problems, []);
    assertEquals(b.revised, [{ path: f.c, version: "1.1.0" }]);
    assertEquals(b.otherRuns.map((o) => o.path), [f.b, f.a]);
  });
});

Deno.test("case list: an unassociated revision of the hooks design is refused by path", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    await f.write(f.b, "1.1.0");
    const refused = await check(f, run.runId);
    assertEquals(refused.problems.length, 1);
    assertStringIncludes(refused.problems[0], f.b);
    assertStringIncludes(refused.problems[0], "no run recorded its current contents");

    await record(f, run.runId, f.b);
    const resumed = await check(f, run.runId);
    assertEquals(resumed.problems, []);
    assertEquals(resumed.revised, [{ path: f.b, version: "1.1.0" }]);
  });
});

Deno.test("case list: an unreadable run record is refused by path", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    const recordPath = getDesignRunRecordPath(run.runId, f.stateDir);
    await Deno.writeTextFile(recordPath, '{"schema": 1, "runId": "');
    const err = await assertRejects(() => check(f, run.runId), DesignRunError);
    assertStringIncludes(err.message, recordPath);
    await assertRejects(() => record(f, run.runId, f.a), DesignRunError, recordPath);
  });
});

Deno.test("a record with no starting snapshot has no baseline and is refused", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    const recordPath = getDesignRunRecordPath(run.runId, f.stateDir);
    const { snapshot: _snapshot, ...rest } = run;
    await Deno.writeTextFile(recordPath, JSON.stringify(rest));
    const err = await assertRejects(() => check(f, run.runId), DesignRunError);
    assertStringIncludes(err.message, "no starting snapshot");
    assertStringIncludes(err.message, recordPath);
  });
});

Deno.test("a resumed run in a later session keeps its original identifier and snapshot", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    await f.write(f.a, "1.1.0");
    await record(f, run.runId, f.a);
    // A design created after the run started still needs its association.
    const created = path.join(f.root, "Ops", "d-design.md");
    await f.write(created, "1.0.0");

    const resumed = await loadDesignRun(run.runId, f.stateDir);
    assertEquals(resumed.snapshot, run.snapshot);
    assertEquals(resumed.createdAt, run.createdAt);
    const refused = await check(f, run.runId);
    assertEquals(refused.problems.length, 1);
    assertStringIncludes(refused.problems[0], `${created} was created after design run`);

    await record(f, run.runId, created);
    const passed = await check(f, run.runId);
    assertEquals(passed.problems, []);
    assertEquals(passed.revised.map((r) => r.path), [f.a, created]);
  });
});

Deno.test("conflicting edits: a later edit invalidates the earlier fingerprint", async () => {
  await withFixture(async (f) => {
    const runA = await start(f);
    const runB = await start(f);
    await f.write(f.a, "1.1.0", "A's edit");
    await record(f, runA.runId, f.a);

    // Run B edits the same design and records it: A's association is stale, B accounts for it.
    await f.write(f.a, "1.2.0", "B's edit");
    await record(f, runB.runId, f.a);
    const a = await check(f, runA.runId);
    assertEquals(a.problems, []);
    assertEquals(a.revised, [{ path: f.a, version: "1.1.0", supersededBy: runB.runId }]);

    // An edit no run recorded is refused for both, naming the version each last recorded.
    await f.write(f.a, "1.3.0", "nobody's edit");
    const refusedA = await check(f, runA.runId);
    assertStringIncludes(
      refusedA.problems[0],
      `${f.a} changed since design run ${runA.runId} recorded version 1.1.0`,
    );
    const refusedB = await check(f, runB.runId);
    assertStringIncludes(refusedB.problems[0], `recorded version 1.2.0`);
  });
});

Deno.test("a missing or unreadable design stops the check with its path", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    await f.write(f.a, "1.1.0");
    await record(f, run.runId, f.a);
    await Deno.remove(f.a);
    await Deno.remove(f.c);
    await Deno.chmod(f.b, 0o000);
    try {
      const result = await check(f, run.runId);
      assertEquals(result.problems.length, 3);
      assertStringIncludes(result.problems[0], `${f.b} cannot be read`);
      assertStringIncludes(
        result.problems[1],
        `${f.a} no longer exists; design run ${run.runId} recorded version 1.1.0`,
      );
      assertStringIncludes(
        result.problems[2],
        `${f.c} no longer exists; design run ${run.runId} started with it`,
      );
      await assertRejects(() => record(f, run.runId, f.b), DesignRunError, `${f.b} cannot be read`);
    } finally {
      await Deno.chmod(f.b, 0o644);
    }
  });
});

Deno.test("an unreadable design root or theme folder refuses start and check", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    await Deno.chmod(path.join(f.root, "Hooks"), 0o000);
    try {
      await assertRejects(() => start(f), DesignRunError, path.join(f.root, "Hooks"));
      const result = await check(f, run.runId);
      assertStringIncludes(result.problems[0], path.join(f.root, "Hooks"));
    } finally {
      await Deno.chmod(path.join(f.root, "Hooks"), 0o755);
    }
  });
});

Deno.test("recording refuses what is not a revision of a design under the run's root", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    await assertRejects(() => record(f, run.runId, f.a), DesignRunError, "has not changed");
    await assertRejects(
      () => record(f, run.runId, path.join(f.root, "Ops", "notes.md")),
      DesignRunError,
      "is not a design document",
    );
    const outside = path.join(path.dirname(f.root), "other-design.md");
    await Deno.writeTextFile(outside, doc("1.0.0"));
    await assertRejects(
      () => record(f, run.runId, outside),
      DesignRunError,
      "is not a design document",
    );
    await Deno.writeTextFile(f.a, "# No revision table\n");
    await assertRejects(() => record(f, run.runId, f.a), DesignRunError, "has no version");
    await assertRejects(
      () => record(f, "../escape", f.a),
      DesignRunError,
      "not a design run identifier",
    );
    await assertRejects(() => record(f, newDesignRunId(), f.a), DesignRunError, "does not exist");
  });
});

Deno.test("a retried record leaves one association, and concurrent records are serialized", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    const files = [f.a, f.b, f.c];
    for (let i = 0; i < 3; i++) {
      files.push(path.join(f.root, "Ops", `new${i}-design.md`));
    }
    for (const file of files) await f.write(file, "2.0.0");
    const results = await Promise.all(files.map((file) => record(f, run.runId, file)));
    assert(results.every((r) => r.added));
    const again = await record(f, run.runId, f.a);
    assertEquals(again.added, false);
    const stored = await loadDesignRun(run.runId, f.stateDir);
    assertEquals(stored.revisions.map((r) => r.path).sort(), [...files].sort());
    assertEquals((await check(f, run.runId)).problems, []);
  });
});

Deno.test("interrupted writes: a failed write keeps the earlier record and a stray temp file is ignored", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    const recordPath = getDesignRunRecordPath(run.runId, f.stateDir);
    await f.write(f.b, "1.1.0");
    await record(f, run.runId, f.b);
    const before = await Deno.readTextFile(recordPath);
    await Deno.writeTextFile(path.join(path.dirname(recordPath), ".run-tmp-crashed.json"), "{");
    await f.write(f.a, "1.1.0");
    await Deno.chmod(path.dirname(recordPath), 0o555);
    try {
      await assertRejects(
        () => record(f, run.runId, f.a),
        DesignRunError,
        "Cannot write the design run record",
      );
    } finally {
      await Deno.chmod(path.dirname(recordPath), 0o755);
    }
    assertEquals(await Deno.readTextFile(recordPath), before);
    await record(f, run.runId, f.a);
    assertEquals((await check(f, run.runId)).revised, [
      { path: f.b, version: "1.1.0" },
      { path: f.a, version: "1.1.0" },
    ]);
  });
});

Deno.test("another run's unreadable record is named when a change is unaccounted", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    const other = await start(f);
    await Deno.writeTextFile(getDesignRunRecordPath(other.runId, f.stateDir), "not json");
    await f.write(f.c, "1.1.0");
    const result = await check(f, run.runId);
    assertStringIncludes(result.problems[0], getDesignRunRecordPath(other.runId, f.stateDir));
  });
});

Deno.test("newestRevisionVersion reads the highest version of the Revision History table", () => {
  assertEquals(newestRevisionVersion(doc("2.44.0")), "2.44.0");
  assertEquals(
    newestRevisionVersion(
      "## Revision History\n\n| Date | Version |\n|---|---|\n| x | 2.10.0 |\n| y | 2.9.1 |\n\n## Next\n\n| Version |\n|---|\n| 9.0.0 |\n",
    ),
    "2.10.0",
  );
  assertEquals(newestRevisionVersion("# No table\n"), null);
  assertEquals(newestRevisionVersion("## Revision History\n\n| Date |\n|---|\n| x |\n"), null);
});

Deno.test("design:run CLI: start, record and check across separate invocations", async () => {
  await withFixture(async (f) => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { log: (m: string) => out.push(m), errorLog: (m: string) => err.push(m) };
    assertEquals(
      await runDesignRunCli(["start", "--dropbox-dir", f.root, "--state-dir", f.stateDir], io),
      0,
    );
    const runId = out[0].match(/Design run (\S+) started: 3 designs/)?.[1];
    assert(runId, out[0]);

    await f.write(f.b, "1.1.0");
    assertEquals(
      await runDesignRunCli(["check", "--run", runId, "--state-dir", f.stateDir], io),
      1,
    );
    assertStringIncludes(
      err.join("\n"),
      `[design:run] Refused: ${f.b} changed since design run ${runId} started`,
    );

    assertEquals(
      await runDesignRunCli(["record", "--run", runId, f.b, "--state-dir", f.stateDir], io),
      0,
    );
    assertStringIncludes(out.at(-1)!, `Recorded ${f.b} version 1.1.0 for design run ${runId}.`);
    out.length = 0;
    assertEquals(await runCli(["run", "check", "--run", runId, "--state-dir", f.stateDir]), 0);
    assertEquals(
      await runDesignRunCli(["check", "--run", runId, "--state-dir", f.stateDir], io),
      0,
    );
    assertEquals(out, [
      `[design:run] Design run ${runId} revised 1:`,
      `  - ${f.b} (version 1.1.0)`,
    ]);

    assertEquals(await runDesignRunCli(["record", f.b], io), 1);
    assertEquals(await runDesignRunCli([], io), 1);
    assertEquals(await runDesignRunCli(["--help"], io), 0);
  });
});

Deno.test("design:match-design starts a run on resolving a design, and resumes one with --run", async () => {
  await withFixture(async (f) => {
    const out: string[] = [];
    const io = { log: (m: string) => out.push(m), errorLog: (m: string) => out.push(m) };
    const args = [f.a, "--dropbox-dir", f.root, "--state-dir", f.stateDir];
    assertEquals(await runMatchDesignCli(args, io), 0);
    const line = out.find((l) => l.includes("Design run "));
    const runId = line?.match(/Design run (\S+) started: 3 designs/)?.[1];
    assert(runId, out.join("\n"));
    const run = await loadDesignRun(runId, f.stateDir);

    out.length = 0;
    assertEquals(await runMatchDesignCli([...args, "--run", runId], io), 0);
    assertStringIncludes(
      out.join("\n"),
      `Design run ${runId} resumed with its starting snapshot of ${run.createdAt}.`,
    );

    out.length = 0;
    assertEquals(await runMatchDesignCli([...args, "--run", newDesignRunId()], io), 2);
    assertStringIncludes(out.join("\n"), "[design:match-design] Refused: No design run");
  });
});

Deno.test("a superseded revision restored without a record is refused from every run", async () => {
  await withFixture(async (f) => {
    const runA = await start(f);
    const runB = await start(f);
    await f.write(f.a, "1.1.0", "B's first edit");
    await record(f, runB.runId, f.a);
    await f.write(f.a, "1.2.0", "B's second edit");
    await record(f, runB.runId, f.a);

    // B's first revision is restored and nobody records the restore.
    await f.write(f.a, "1.1.0", "B's first edit");
    const b = await check(f, runB.runId);
    assertStringIncludes(b.problems[0], `recorded version 1.2.0`);
    const a = await check(f, runA.runId);
    assertEquals(a.otherRuns, []);
    assertStringIncludes(a.problems[0], `${f.a} changed since design run ${runA.runId} started`);
  });
});

Deno.test("the run's inventory and its records follow the step-zero path rule", async () => {
  await withFixture(async (f) => {
    const atRoot = path.join(f.root, "root-design.md");
    await Deno.writeTextFile(atRoot, doc("1.0.0"));
    const run = await start(f);
    assertEquals(Object.keys(run.snapshot).sort(), [f.b, f.a, f.c].sort());

    const excluded = path.join(f.root, "resume-records", "backup-design.md");
    await Deno.writeTextFile(excluded, doc("1.1.0"));
    await Deno.writeTextFile(atRoot, doc("1.1.0"));
    for (const file of [excluded, atRoot]) {
      await assertRejects(() => record(f, run.runId, file), DesignRunError, "is not a design");
    }
    const result = await check(f, run.runId);
    assertEquals(result, { runId: run.runId, revised: [], otherRuns: [], problems: [] });
  });
});

Deno.test("design:match-design resolves a resumed run under its recorded root only", async () => {
  await withFixture(async (f) => {
    const otherRoot = path.join(path.dirname(f.root), "other-root");
    const otherDoc = path.join(otherRoot, "Ops", "a-design.md");
    await Deno.mkdir(path.dirname(otherDoc), { recursive: true });
    await Deno.writeTextFile(otherDoc, doc("1.0.0"));
    const run = await start(f);
    const out: string[] = [];
    const io = { log: (m: string) => out.push(m), errorLog: (m: string) => out.push(m) };
    const state = ["--state-dir", f.stateDir, "--run", run.runId];

    // A conflicting --dropbox-dir is refused before anything resolves.
    assertEquals(await runMatchDesignCli([otherDoc, "--dropbox-dir", otherRoot, ...state], io), 2);
    assertStringIncludes(out.join("\n"), `started under ${f.root}, not ${otherRoot}`);

    // So is a conflicting root from the environment.
    out.length = 0;
    const saved = Deno.env.get("DESIGN_DOCS_ROOT");
    Deno.env.set("DESIGN_DOCS_ROOT", otherRoot);
    try {
      assertEquals(await runMatchDesignCli([otherDoc, ...state], io), 2);
      assertStringIncludes(out.join("\n"), `started under ${f.root}, not ${otherRoot}`);

      // With no override at all, a document outside the run's root does not resolve.
      Deno.env.delete("DESIGN_DOCS_ROOT");
      out.length = 0;
      assertEquals(await runMatchDesignCli([otherDoc, ...state], io), 2);

      // The run's own root resolves, with or without naming it.
      out.length = 0;
      assertEquals(await runMatchDesignCli([f.a, ...state], io), 0);
      assertEquals(await runMatchDesignCli([f.a, "--dropbox-dir", f.root, ...state], io), 0);
      assertStringIncludes(out.join("\n"), `Design run ${run.runId} resumed`);
    } finally {
      if (saved === undefined) Deno.env.delete("DESIGN_DOCS_ROOT");
      else Deno.env.set("DESIGN_DOCS_ROOT", saved);
    }
  });
});

Deno.test("a revision another run superseded no longer accounts for a restore, until it is recorded again", async () => {
  await withFixture(async (f) => {
    const runA = await start(f);
    const runB = await start(f);
    // The same clock reading for both records: the later record is still the newer association.
    const now = () => new Date("2026-12-07T12:00:00.000Z");
    await f.write(f.a, "1.1.0", "A's edit");
    await recordDesignRevision(runA.runId, f.a, { stateDir: f.stateDir, now });
    await f.write(f.a, "1.2.0", "B's edit");
    await recordDesignRevision(runB.runId, f.a, { stateDir: f.stateDir, now });

    // A's revision is restored and nobody records the restore: both runs refuse it.
    await f.write(f.a, "1.1.0", "A's edit");
    const a = await check(f, runA.runId);
    assertEquals(a.revised, []);
    assertStringIncludes(a.problems[0], "match only a superseded revision");
    assertStringIncludes(a.problems[0], `version 1.2.0, recorded by run ${runB.runId}`);
    const b = await check(f, runB.runId);
    assertEquals(b.revised, []);
    assertStringIncludes(b.problems[0], `${f.a} changed since design run ${runB.runId}`);

    // Recording the restore is a fresh association, though A recorded the same contents before.
    const again = await recordDesignRevision(runA.runId, f.a, { stateDir: f.stateDir, now });
    assertEquals(again.added, true);
    assertEquals((await check(f, runA.runId)).revised, [{ path: f.a, version: "1.1.0" }]);
    assertEquals((await check(f, runB.runId)).revised, [
      { path: f.a, version: "1.2.0", supersededBy: runA.runId },
    ]);
  });
});

Deno.test("a restore of the starting contents after a recorded revision is refused until recorded", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    const original = await Deno.readTextFile(f.a);
    await f.write(f.a, "1.1.0");
    await record(f, run.runId, f.a);
    await Deno.writeTextFile(f.a, original);
    const refused = await check(f, run.runId);
    assertStringIncludes(refused.problems[0], `recorded version 1.1.0`);

    assertEquals((await record(f, run.runId, f.a)).added, true);
    assertEquals((await check(f, run.runId)).problems, []);
  });
});

Deno.test("a design reached through a link is recorded and checked under its real path, once", async () => {
  await withFixture(async (f) => {
    const alias = path.join(f.root, "Ops", "alias-design.md");
    await Deno.symlink(f.a, alias);
    const outsideRule = path.join(f.root, "Ops", "sneaky-design.md");
    await Deno.symlink(path.join(f.root, "resume-records", "x-design.md"), outsideRule);
    const run = await start(f);
    assertEquals(Object.keys(run.snapshot).sort(), [f.b, f.a, f.c].sort());

    await f.write(f.a, "1.1.0");
    const viaAlias = await record(f, run.runId, alias);
    assertEquals(viaAlias.revision.path, f.a);
    assertEquals((await record(f, run.runId, f.a)).added, false);
    await assertRejects(() => record(f, run.runId, outsideRule), DesignRunError, "is not a design");

    const result = await check(f, run.runId);
    assertEquals(result.problems, []);
    assertEquals(result.revised, [{ path: f.a, version: "1.1.0" }]);
  });
});

/** This run records a revision of design a; another run's record is then made unreadable. */
async function recordThenCorruptAnotherRun(f: Fixture) {
  const run = await start(f);
  const other = await start(f);
  await f.write(f.a, "1.1.0");
  await record(f, run.runId, f.a);
  const otherPath = getDesignRunRecordPath(other.runId, f.stateDir);
  await Deno.writeTextFile(otherPath, "not json");
  return { run, otherPath };
}

Deno.test("another run's unreadable record stops the check even when this run's revision matches", async () => {
  await withFixture(async (f) => {
    const { run, otherPath } = await recordThenCorruptAnotherRun(f);
    const result = await check(f, run.runId);
    assertEquals(result.problems.length, 1);
    assertStringIncludes(result.problems[0], otherPath);
  });
});

Deno.test("a run started after two writes with the same clock reading sees both as before its start", async () => {
  await withFixture(async (f) => {
    const now = () => new Date("2026-12-07T12:00:00.000Z");
    const writer = await startDesignRun({ root: f.root, stateDir: f.stateDir, now });
    await f.write(f.a, "1.1.0");
    await recordDesignRevision(writer.runId, f.a, { stateDir: f.stateDir, now });
    await f.write(f.b, "1.1.0");
    await recordDesignRevision(writer.runId, f.b, { stateDir: f.stateDir, now });

    const clean = await startDesignRun({ root: f.root, stateDir: f.stateDir, now });
    assertEquals(clean.startSeq, 2);
    assertEquals(await check(f, clean.runId), {
      runId: clean.runId,
      revised: [],
      otherRuns: [],
      problems: [],
    });
    for (const file of [f.a, f.b]) {
      await assertRejects(() => record(f, clean.runId, file), DesignRunError, "has not changed");
    }
  });
});

Deno.test("an unreadable run record refuses start and record, a retried record included", async () => {
  await withFixture(async (f) => {
    const { run, otherPath } = await recordThenCorruptAnotherRun(f);

    // A retry of the same contents is no longer answered as an existing association.
    await assertRejects(() => record(f, run.runId, f.a), DesignRunError, otherPath);
    await f.write(f.b, "1.1.0");
    await assertRejects(() => record(f, run.runId, f.b), DesignRunError, otherPath);
    await assertRejects(() => start(f), DesignRunError, otherPath);
    assertEquals((await loadDesignRun(run.runId, f.stateDir)).revisions.length, 1);
  });
});

Deno.test("a record missing a field the revision order needs is refused as unreadable", async () => {
  await withFixture(async (f) => {
    const run = await start(f);
    const other = await start(f);
    const original = await Deno.readTextFile(f.a);
    await f.write(f.a, "1.1.0");
    await record(f, other.runId, f.a);
    const otherPath = getDesignRunRecordPath(other.runId, f.stateDir);

    for (const field of ["recordedAt", "seq"]) {
      const stored = JSON.parse(await Deno.readTextFile(otherPath));
      const intact = structuredClone(stored);
      delete stored.revisions[0][field];
      await Deno.writeTextFile(otherPath, JSON.stringify(stored));
      await assertRejects(() => loadDesignRun(other.runId, f.stateDir), DesignRunError, otherPath);

      // A restore of the starting contents is not silently accepted while the order is unknown.
      await Deno.writeTextFile(f.a, original);
      const result = await check(f, run.runId);
      assertStringIncludes(result.problems[0], otherPath);
      await Deno.writeTextFile(otherPath, JSON.stringify(intact));
    }
    const stored = JSON.parse(await Deno.readTextFile(otherPath));
    delete stored.startSeq;
    await Deno.writeTextFile(otherPath, JSON.stringify(stored));
    await assertRejects(() => loadDesignRun(other.runId, f.stateDir), DesignRunError, otherPath);
  });
});
