import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import * as path from "@std/path";
import { checkCopies, listDesignDocsUnderRoot } from "../src/design-issue/check_copies.ts";
import {
  checkDesignRun,
  getDesignRunRecordPath,
  recordDesignRevision,
  startDesignRun,
} from "../src/design-issue/design_run.ts";
import { runMatchDesignCli } from "../src/design-issue/cli.ts";
import { applyDocRename, planDocRename } from "../src/design-issue/rename_doc.ts";
import { resolveCanonicalDesignDoc, runGate1 } from "../src/design-issue/gate1.ts";
import {
  adoptGate1Record,
  approveGate1Record,
  computeFingerprint,
  getGate1RecordPath,
  getGate1Status,
  openGate1Record,
  recordSweepNote,
} from "../src/design-issue/gate1_record.ts";
import { recordSkillMove } from "../src/design-issue/record_skill_move.ts";
import { ownerPath, toolsClone } from "../src/design-issue/skill_design.ts";
import { checkGate1ApprovalRecord } from "../src/design-issue/lint_plan.ts";
import { lintDesignDocFile } from "../src/design-issue/lint_doc.ts";

const body =
  "The berry picker collects ten ripe blueberries and carefully drops each one into the blue basket.";
const published = [
  "# Picking fruit",
  "## Revision History",
  "| Version | Date |",
  "|---|---|",
  "| 1.0.0 | 2026-01-01 |",
  "## Requirements",
  body,
  "Invoked on a target issue.",
  "## Both surfaces",
  "Claude Code, agy and Codex check the same basket.",
  "## Where Things Live",
  "- Implemented in `WebJamApps/web-jam-tools`: `skills/fruit/SKILL.md`.",
  "## Load-bearing premises",
  "| Premise | Proof | Proved |",
  "|---|---|---|",
  "| Berries grow | garden | 2026-01-01 |",
  "",
].join("\n");
const original = published +
  "## Appendix B — Verbatim\n> synthetic instructions for old-pointer-design.md\n";
const relative = "skills/fruit/design.md";
const decoder = new TextDecoder();

function write(file: string, text: string) {
  Deno.mkdirSync(path.dirname(file), { recursive: true });
  Deno.writeTextFileSync(file, text);
}

// Deno runs parallel files in separate JS workers that share one process environment.
// Override reads only in this worker and pass the fixture explicitly to its children.
const overrides = new Map<string, string | undefined>();
function childEnv() {
  const env: Record<string, string> = {};
  for (const [name, value] of overrides) {
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function git(cwd: string, ...args: string[]) {
  const result = new Deno.Command("git", {
    cwd,
    env: childEnv(),
    args: ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
    stdin: "null",
    stderr: "piped",
    stdout: "piped",
  }).outputSync();
  if (!result.success) throw new Error(decoder.decode(result.stderr));
  return decoder.decode(result.stdout).trim();
}

type Fixture = Awaited<ReturnType<typeof setup>>;
async function fixture(test: (f: Fixture) => Promise<void>, linked = false, homePrefix?: string) {
  const home = await Deno.makeTempDir(homePrefix ? { prefix: homePrefix } : undefined);
  const env: Record<string, string> = {
    HOME: home,
    DESIGN_DOCS_ROOT: home + "/designs",
    DESIGN_GATE1_STATE_DIR: home + "/state",
    DENO_DIR: Deno.env.get("DENO_DIR") ?? Deno.env.get("HOME") + "/.cache/deno",
  };
  const get = Deno.env.get;
  try {
    for (const [k, v] of Object.entries(env)) overrides.set(k, v);
    Deno.env.get = (name) => overrides.has(name) ? overrides.get(name) : get(name);
    await test(await setup(home, linked));
  } finally {
    Deno.env.get = get;
    overrides.clear();
    await Deno.remove(home, { recursive: true });
  }
}

async function setup(home: string, linked: boolean) {
  const root = home + "/designs";
  const alias = linked ? home + "/alias" : root;
  if (linked) Deno.symlinkSync(root, alias);
  const repo = toolsClone();
  const destination = ownerPath("fruit");
  const draft = home + "/draft";
  const source = root + "/Foods/berry-picker-design.md";
  const input = source.replace(root, alias);
  const version = computeFingerprint(original);
  const planFor = (content: string) =>
    [
      "## Skill draft",
      [input, version, relative, computeFingerprint(content), "skills/fruit/SKILL.md"]
        .map((field) => "`" + field + "`").join(" "),
    ].join("\n");
  const plan = planFor(published);
  write(source, "before");
  const { runId } = await startDesignRun({ root: alias });
  write(source, original);
  await recordDesignRevision(runId, input);
  const privateDir = path.dirname(getDesignRunRecordPath(runId));
  write(privateDir + "/plan.md", plan);
  write(privateDir + "/" + relative, published);
  const record = getGate1RecordPath(source);
  const approved = JSON.stringify({
    docPath: source,
    approvedAt: "2026-01-01",
    presentedAt: "2026-01-01",
    presentedFingerprint: version,
    approvedFingerprint: version,
    premiseRows: [{ premise: "Berries grow", proof: "garden", proved: "2026-01-01" }],
    reply: "1",
  });
  write(record, approved);
  Deno.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "dev");
  write(repo + "/skills/fruit/SKILL.md", "Requirements: `design.md`.");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "add", "-b", "proposal", draft);
  write(draft + "/" + relative, published);
  git(draft, "add", ".");
  git(draft, "commit", "-m", "screened copy");
  const tip = git(draft, "rev-parse", "HEAD");
  const pin = (commit?: string, content = published, approvedPlan = plan) =>
    recordSkillMove(
      runId,
      "fruit",
      input,
      computeFingerprint(approvedPlan),
      computeFingerprint(content),
      commit,
    );
  const range = base + ".." + tip;
  return {
    home,
    root,
    alias,
    input,
    repo,
    destination,
    draft,
    source,
    runId,
    record,
    approved,
    pin,
    planFor,
    base,
    tip,
    range,
    privateDir,
  };
}

async function publish(f: Fixture) {
  // Simulate a verified checkout in this disposable repository only.
  git(f.repo, "update-ref", "refs/remotes/origin/dev", f.tip);
  git(f.repo, "read-tree", "-u", "-m", f.base, f.tip);
  git(f.repo, "update-ref", "refs/heads/dev", f.tip);
  await f.pin(f.tip);
}

async function prePush(dir: string, base: string, tip: string) {
  const hook = path.fromFileUrl(new URL("../git-hooks/pre-push", import.meta.url));
  const command = new Deno.Command("bash", {
    cwd: dir,
    args: [hook, "origin", "local"],
    env: { ...childEnv(), GITLEAKS_SCRIPT: "/usr/bin/true", DENO_BIN: Deno.execPath() },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = command.stdin.getWriter();
  await writer.write(
    new TextEncoder().encode("refs/heads/proposal " + tip + " refs/heads/proposal " + base + "\n"),
  );
  await writer.close();
  const result = await command.output();
  return { code: result.code, error: decoder.decode(result.stderr) };
}

Deno.test("the public copy relies on the original for directives and still checks other masters", () =>
  fixture(async (f) => {
    const lint = () =>
      lintDesignDocFile(f.draft + "/" + relative, {
        dropboxDir: f.root,
        nowImpl: () => new Date("2026-05-06T10:00:00Z"),
      });
    assertEquals(
      (await lint()).violations.some((v) => v.rule === "require-target-issue-verbatim-appendix"),
      true,
    );
    await f.pin();
    assertEquals((await lint()).violations, []);
    write(f.root + "/Foods/another-design.md", body);
    assertEquals((await lint()).violations.some((v) => v.rule === "no-copied-text"), true);
    write(f.privateDir + "/plan.md", "different");
    await assertRejects(lint, Error, "screened publication");
  }));

Deno.test("only a screened move in a linked checkout passes the real copy step of pre-push", () =>
  fixture(async (f) => {
    const check = () => checkCopies({ repoDir: f.draft, range: f.range });
    assertEquals(check().ok, false);
    assertStringIncludes((await prePush(f.draft, f.base, f.tip)).error, "Copy violation");
    await f.pin();
    await f.pin();
    assertEquals(check().ok, true);
    const pass = await prePush(f.draft, f.base, f.tip);
    assertEquals(pass.code, 0, pass.error);
    write(f.draft + "/" + relative, "changed");
    assertEquals(check().ok, true);
    assertThrows(
      () => checkCopies({ repoDir: f.draft, wholeFiles: [relative] }),
      Error,
      "screened publication",
    );
    git(f.draft, "commit", "-am", "changed");
    assertThrows(
      () => checkCopies({ repoDir: f.draft, range: f.base + "..HEAD" }),
      Error,
      "screened publication",
    );
    write(f.draft + "/" + relative, published);
    git(f.draft, "commit", "-am", "restore screened file");
    assertThrows(
      () => checkCopies({ repoDir: f.draft, range: f.base + "..HEAD" }),
      Error,
      "Outgoing history",
    );
    assertThrows(() => checkCopies({ repoDir: f.draft }), Error, "Outgoing history");
    write(f.root + "/Foods/unrelated-design.md", body);
    assertEquals(check().ok, false);
    Deno.removeSync(f.root + "/Foods/unrelated-design.md");
    const other = f.home + "/other";
    git(f.repo, "init", other);
    write(other + "/" + relative, published);
    assertEquals(checkCopies({ repoDir: other, wholeFiles: [relative] }).ok, false);
    write(f.draft + "/skills/other/design.md", published);
    assertEquals(
      checkCopies({ repoDir: f.draft, wholeFiles: ["skills/other/design.md"] }).ok,
      false,
    );
    write(f.record, f.approved.replace("2026-01-01", "2026-02-01"));
    assertThrows(check, Error, "approval");
    write(f.record, f.approved);
    write(f.source, original + "changed");
    assertThrows(check, Error, "approval");
    Deno.removeSync(f.source);
    assertThrows(check);
  }));

Deno.test("collisions, private appendices, altered proof dates and unverified merges are refused", () =>
  fixture(async (f) => {
    write(f.destination, published);
    await assertRejects(() => f.pin(), Error, "occupied");
    Deno.removeSync(f.destination);
    write(
      getGate1RecordPath(f.destination),
      JSON.stringify({ docPath: f.destination, presentedFingerprint: "pending" }),
    );
    await assertRejects(() => f.pin(), Error, "conflicting");
    Deno.removeSync(getGate1RecordPath(f.destination));
    const staged = f.privateDir + "/" + relative;
    write(staged, original);
    await assertRejects(() => f.pin(undefined, original), Error, "Private material");
    const edited = published.replaceAll("2026-01-01", "2026-01-02");
    write(staged, edited);
    await assertRejects(() => f.pin(undefined, edited), Error, "Changed revision");
    write(staged, published);
    await f.pin();
    await assertRejects(() => f.pin(f.tip), Error, "Cannot verify");
    assertEquals(listDesignDocsUnderRoot(f.root), [f.source]);
  }));

Deno.test("former path, owner, topic, issue and run inventory follow one verified master without rewriting approval", () =>
  fixture(async (f) => {
    await f.pin();
    const resolve = async (topic: string) =>
      (await resolveCanonicalDesignDoc({ topic })).match?.path;
    const issue = async (body: string) =>
      await resolveCanonicalDesignDoc({
        topic: "#10",
        runner: () =>
          Promise.resolve({ code: 0, stdout: JSON.stringify({ title: "test", body }), stderr: "" }),
      });
    const aliases = [
      f.source,
      f.destination,
      relative,
      "berry-picker",
      "fruit",
      "https://github.com/WebJamApps/web-jam-tools/blob/dev/" + relative,
    ];
    for (const name of aliases) assertEquals(await resolve(name), f.source);
    assertEquals((await issue(aliases.map((a) => "`" + a + "`").join("\n"))).match?.path, f.source);
    await publish(f);
    assertEquals(listDesignDocsUnderRoot(f.root), [f.destination]);
    Deno.removeSync(f.source);
    await f.pin(f.tip);
    for (const name of aliases) assertEquals(await resolve(name), f.destination);
    assertEquals((await issue(relative)).match?.path, f.destination);
    assertEquals((await issue(f.source + " " + relative)).match?.path, f.destination);
    assertEquals((await getGate1Status(f.destination)).status, "approved");
    assertEquals((await checkGate1ApprovalRecord(f.source)).valid, true);
    assertEquals(Deno.readTextFileSync(f.record), f.approved);
    assertEquals((await checkDesignRun(f.runId)).problems, []);
    const run = await startDesignRun();
    assertEquals(Object.keys(run.snapshot), [f.destination]);
    write(f.destination, published + "A changed requirement.");
    assertEquals((await getGate1Status(f.source)).status, "changed since approval");
    write(
      getGate1RecordPath(f.destination),
      JSON.stringify({
        docPath: f.destination,
        presentedFingerprint: computeFingerprint(Deno.readTextFileSync(f.destination)),
      }),
    );
    assertEquals((await getGate1Status(f.source)).status, "open");
    assertEquals(Deno.readTextFileSync(f.record), f.approved);
    assertEquals((await checkDesignRun(run.runId)).problems.length, 1);
    assertEquals((await recordDesignRevision(run.runId, f.source)).revision.path, f.destination);
    const other = f.root + "/More/berry-picker-design.md";
    write(other, body);
    assertEquals((await issue(relative + " " + other)).outcome, "could-not-tell");
    assertEquals(await resolve("berry-picker"), undefined);
    write(f.source, original);
    Deno.removeSync(f.destination);
    await assertRejects(() => resolve(f.source), Error, "missing or unreadable");
    assertThrows(() => listDesignDocsUnderRoot(f.root));
  }));

Deno.test("publication preserves whole evidence and history rows and skips unrelated examples", () =>
  fixture(async (f) => {
    const staged = f.privateDir + "/" + relative;
    for (
      const text of [
        published.replace("Berries grow", "Berries float"),
        published.replace("garden", "different proof"),
        published.replace("1.0.0 | 2026-01-01", "1.0.0 | 2025-01-01"),
        published.replace("1.0.0 | 2026-01-01 |", "1.0.0 | 2026-01-01 | changed summary |"),
        published.replace("## Revision History", "## Example"),
      ]
    ) {
      write(staged, text);
      await assertRejects(() => f.pin(undefined, text), Error, "Changed revision or evidence");
    }
    const text = published.replace(
      "## Revision History",
      "~~~\n## Revision History\n| 8.0.0 | sample |\n~~~\n## Revision History",
    ) +
      "## Examples\n| 9.0.0 | test |\n";
    write(staged, text);
    const plan = f.planFor(text);
    write(f.privateDir + "/plan.md", plan);
    await f.pin(undefined, text, plan);
  }));

Deno.test("all Gate 1 writers protect the private record through either name of the former root", () =>
  fixture(async (f) => {
    await f.pin();
    await publish(f);
    overrides.set("DESIGN_GATE1_STATE_DIR", undefined);
    const options = { stateDir: f.home + "/state" };
    for (const file of [f.source, f.input]) {
      for (
        const action of [
          () => openGate1Record(file, original, options),
          () => approveGate1Record(file, "1", options),
          () => adoptGate1Record(file, "1", options),
          () => recordSweepNote(file, f.root + "/Foods/other-design.md", "unrelated", options),
        ]
      ) {
        await assertRejects(
          async () => {
            await action();
          },
          Error,
          f.destination,
        );
      }
    }
    assertEquals(Deno.readTextFileSync(f.record), f.approved);
    assertEquals((await getGate1Status(f.destination, options)).status, "approved");
  }, true));

Deno.test("Gate 1 refuses a retired source before rendering through either root name", () =>
  fixture(async (f) => {
    await f.pin();
    await publish(f);
    const html = f.source.replace(/\.md$/, ".html");
    write(html, "preserved page");
    overrides.set("DESIGN_GATE1_STATE_DIR", undefined);
    for (const docPath of [f.source, f.input]) {
      await assertRejects(
        () =>
          runGate1({
            docPath,
            stateDir: f.home + "/state",
            noOpen: true,
            renderDesignDocImpl: () => {
              throw new Error("rendered a retired source");
            },
          }),
        Error,
        f.destination,
      );
      assertEquals(Deno.readTextFileSync(html), "preserved page");
      assertEquals(Deno.readTextFileSync(f.source), original);
      assertEquals(Deno.readTextFileSync(f.record), f.approved);
    }
  }, true));

Deno.test("a handover during Gate 1 checks preserves the old HTML", () =>
  fixture(async (f) => {
    await f.pin();
    const html = f.source.replace(/\.md$/, ".html");
    write(html, "prior page");
    await assertRejects(
      () =>
        runGate1({
          docPath: f.source,
          dropboxDir: f.root,
          noOpen: true,
          findExistingDesignDocsImpl: () => Promise.resolve([]),
          verifyCitationsImpl: async (_, docPath) => {
            await publish(f);
            return { docPath, valid: true, violations: [] };
          },
          screenshotImpl: () => {
            throw new Error("captured a retired source");
          },
        }),
      Error,
      f.destination,
    );
    assertEquals(Deno.readTextFileSync(html), "prior page");
    assertEquals(Deno.readTextFileSync(f.record), f.approved);
  }));

Deno.test("a new screening needs the exact public copy in a new plan and cannot change a pinned merge", () =>
  fixture(async (f) => {
    const staged = f.privateDir + "/" + relative;
    const planFile = f.privateDir + "/plan.md";
    const changed = published.replace("ten ripe", "twenty unripe");
    write(staged, changed);
    await assertRejects(() => f.pin(undefined, changed), Error, "public fingerprint");
    const unrelated = f.planFor(published) + "\nOther skill: `" + computeFingerprint(changed) + "`";
    write(planFile, unrelated);
    await assertRejects(() => f.pin(undefined, changed, unrelated), Error, "public fingerprint");
    write(planFile, f.planFor(published));
    write(staged, published);
    await f.pin();
    const revised = published + "\n## Examples\nA red basket.\n";
    const plan = f.planFor(revised);
    write(staged, revised);
    await assertRejects(() => f.pin(undefined, revised), Error, "public fingerprint");
    write(planFile, plan);
    await f.pin(undefined, revised, plan);
    assertThrows(
      () => checkCopies({ repoDir: f.draft, range: f.range }),
      Error,
      "screened publication",
    );
    write(f.draft + "/" + relative, revised);
    assertEquals(checkCopies({ repoDir: f.draft, wholeFiles: [relative] }).ok, true);
    git(f.draft, "commit", "-am", "reviewed wording");
    assertEquals(checkCopies({ repoDir: f.draft, range: f.base + "..HEAD" }).ok, true);
    assertEquals(checkCopies({ repoDir: f.draft }).ok, true);
    await assertRejects(() => f.pin(f.tip, revised, plan), Error, "Cannot verify");
    write(staged, published);
    write(planFile, f.planFor(published));
    await f.pin();
    await publish(f);
    await assertRejects(() => f.pin(f.tip, revised, plan), Error, "Merge already pinned");
    const inventory = path.dirname(staged) + "/publication.json";
    const old = JSON.parse(Deno.readTextFileSync(inventory));
    delete old.publicCopyBound;
    write(inventory, JSON.stringify(old));
    assertEquals((await getGate1Status(f.destination)).status, "changed since approval");
  }));

Deno.test("later public revisions keep their identity but need their own approval", () =>
  fixture(async (f) => {
    await f.pin();
    await publish(f);
    const revised = published + "\n## More rules\nUse the red basket.\n";
    for (const file of [f.destination, f.draft + "/" + relative]) {
      write(file, revised);
      assertEquals((await lintDesignDocFile(file)).violations, []);
    }
    assertEquals((await getGate1Status(f.source)).status, "changed since approval");
    await recordSweepNote(f.destination, f.root + "/Foods/other-design.md", "unrelated");
    assertEquals((await lintDesignDocFile(f.destination)).violations, []);
    await openGate1Record(f.destination, revised);
    assertEquals((await lintDesignDocFile(f.destination)).violations, []);
    await approveGate1Record(f.destination, "1");
    assertEquals((await getGate1Status(f.source)).status, "approved");
    assertEquals((await lintDesignDocFile(f.destination)).violations, []);
    assertEquals(Deno.readTextFileSync(f.record), f.approved);
    write(f.draft + "/" + relative, original);
    await assertRejects(
      () => lintDesignDocFile(f.draft + "/" + relative),
      Error,
      "Private material",
    );
  }));

Deno.test("inventory reads dev without following a draft and names a missing pending source", () =>
  fixture(async (f) => {
    await f.pin();
    const other = f.home + "/other";
    git(f.repo, "init", other);
    write(other + "/notes.md", body);
    const check = () => checkCopies({ repoDir: other, wholeFiles: ["notes.md"] });
    Deno.removeSync(f.source);
    const error = assertThrows(check, Error, f.source);
    assertStringIncludes(error.message, f.destination);
    assertStringIncludes(error.message, "Restore");
    write(f.source, original);
    await publish(f);
    git(f.repo, "switch", "-c", "unrelated", f.base);
    write(f.destination, "A different draft");
    assertEquals(check().ok, false);
    const run = await startDesignRun();
    assertEquals(run.snapshot[f.destination], computeFingerprint(published));
    assertEquals((await checkDesignRun(run.runId)).problems, []);
    await assertRejects(() => getGate1Status(f.source), Error, "canonical clone on dev");
    assertEquals(Deno.readTextFileSync(f.destination), "A different draft");
  }));

Deno.test("scoped state follows the published master, including its stored evidence and file claims", () =>
  fixture(async (f) => {
    await f.pin();
    await publish(f);
    overrides.set("DESIGN_GATE1_STATE_DIR", undefined);
    overrides.set("DESIGN_DOCS_ROOT", undefined);
    const options = {
      stateDir: f.home + "/state",
      dropboxDir: f.root,
      nowImpl: () => new Date("2026-05-06T10:00:00Z"),
    };
    const lint = () => lintDesignDocFile(f.destination, options);
    assertEquals((await lint()).violations, []);
    assertEquals((await getGate1Status(f.destination, options)).status, "approved");
    Deno.removeSync(f.source);
    assertEquals((await checkGate1ApprovalRecord(f.source, options)).valid, true);
    assertEquals((await lint()).violations, []);
    const targetRecord = getGate1RecordPath(f.destination, options.stateDir);
    const data = JSON.parse(f.approved);
    data.docPath = f.destination;
    data.premiseRows[0].proof = "different proof";
    write(targetRecord, JSON.stringify(data));
    assertEquals(
      (await lint()).violations.some((v) => v.rule === "load-bearing-premises-stale-proof"),
      true,
    );
    const other = f.root + "/Foods/other-design.md";
    write(other, original);
    const rules = (await lintDesignDocFile(other, options)).violations.map((v) => v.rule);
    assertEquals(rules.includes("no-copied-text"), true);
    assertEquals(rules.includes("implemented-in-overlap"), true);
  }));

Deno.test("a linked root and an explicit state directory resolve the owner after retirement", () =>
  fixture(async (f) => {
    overrides.set("DESIGN_DOCS_ROOT", undefined);
    await f.pin();
    assertEquals(listDesignDocsUnderRoot(f.alias), [f.source]);
    await publish(f);
    assertEquals(listDesignDocsUnderRoot(f.alias), [f.destination]);
    Deno.removeSync(f.source);
    overrides.set("DESIGN_GATE1_STATE_DIR", undefined);
    const options = { stateDir: f.home + "/state", dropboxDir: f.alias };
    for (const topic of [f.input, f.source, f.destination, "fruit", "berry-picker"]) {
      assertEquals(
        (await resolveCanonicalDesignDoc({ ...options, topic })).match?.path,
        f.destination,
      );
    }
    assertEquals((await getGate1Status(f.input, options)).status, "approved");
    assertEquals((await checkDesignRun(f.runId, options)).problems, []);
    assertEquals(
      (await lintDesignDocFile(f.destination, { stateDir: options.stateDir })).violations,
      [],
    );
    const match = async (args: string[], expected = 0) => {
      const lines: string[] = [];
      const log = (line: string) => lines.push(line);
      const code = await runMatchDesignCli(["fruit", "--state-dir", options.stateDir, ...args], {
        log,
        errorLog: log,
      });
      const output = lines.join("\n");
      assertEquals(code, expected, output);
      assertStringIncludes(output, expected ? "started under" : f.destination);
      if (!expected && args.includes("--run")) assertStringIncludes(output, f.runId + " resumed");
    };
    const scoped = ["--dropbox-dir", f.alias];
    const resume = ["--run", f.runId];
    await match(scoped);
    await match([...resume, ...scoped]);
    await match([...resume, "--dropbox-dir", f.home], 2);
    overrides.set("DESIGN_DOCS_ROOT", f.alias);
    await match(resume);
    const topic = await resolveCanonicalDesignDoc({ ...options, topic: "fruit basket" });
    assertEquals(topic.candidates?.map((d) => d.path), [f.destination]);
    const issue = await resolveCanonicalDesignDoc({
      ...options,
      topic: "#12",
      runner: () =>
        Promise.resolve({
          code: 0,
          stderr: "",
          stdout: JSON.stringify({ title: "Fruit: add another basket", body: "" }),
        }),
    });
    assertEquals(issue.candidates?.map((d) => d.path), [f.destination]);
  }, true));

Deno.test("a symlinked checkout accepts the screened file and rejects a transient executable mode", () =>
  fixture(async (f) => {
    await f.pin();
    const repoDir = f.home + "/linked-draft";
    Deno.symlinkSync(f.draft, repoDir);
    assertEquals(checkCopies({ repoDir, range: f.range }).ok, true);
    assertEquals(checkCopies({ repoDir, wholeFiles: [relative] }).ok, true);
    for (const mode of ["+x", "-x"]) {
      git(f.draft, "update-index", "--chmod=" + mode, relative);
      git(f.draft, "commit", "-m", "change mode " + mode);
    }
    assertThrows(
      () => checkCopies({ repoDir, range: f.base + "..HEAD" }),
      Error,
      "Outgoing history",
    );
  }));

Deno.test("rename protects pending and retired designs even when the plan predates publication", () =>
  fixture(async (f) => {
    const options = {
      dropboxDir: f.root,
      repos: ["web-jam-tools"],
      runner: (args: string[]) =>
        Promise.resolve({
          code: 0,
          stdout: args[0] === "gh" ? "[[]]" : args.includes("rev-parse") ? args[2] : "",
          stderr: "",
        }),
    };
    const rename = (file: string) => planDocRename(file, "renamed-design.md", options);
    const stale = await rename(f.source);
    await f.pin();
    await assertRejects(() => applyDocRename(stale), Error, f.destination);
    await assertRejects(() => rename(f.source), Error, f.destination);
    await publish(f);
    for (const file of [f.source, f.input]) {
      await assertRejects(() => rename(file), Error, f.destination);
    }
    const other = f.root + "/Foods/old-pointer-design.md";
    write(other, "another design");
    await applyDocRename(await rename(other));
    assertEquals(Deno.readTextFileSync(f.root + "/Foods/renamed-design.md"), "another design");
    assertEquals(Deno.readTextFileSync(f.source), original);
    assertEquals(Deno.readTextFileSync(f.record), f.approved);
    assertEquals((await getGate1Status(f.destination)).status, "approved");
  }, true));

Deno.test("the first public Gate 1 presentation uses the original proof rows", () =>
  fixture(async (f) => {
    await f.pin();
    await publish(f);
    const result = await runGate1({
      docPath: f.destination,
      dropboxDir: f.root,
      noOpen: true,
      screenshotPath: f.home + "/preview.png",
      screenshotImpl: () => Promise.resolve({ sizeBytes: 1 }),
      findExistingDesignDocsImpl: () => Promise.resolve([]),
      nowImpl: () => new Date("2026-12-23T12:00:00Z"),
    });
    assertEquals(result.premiseRows.carried, 1);
    assertEquals(result.premiseRows.source, "approval");
    assertEquals((await lintDesignDocFile(f.destination)).violations, []);
    assertEquals(Deno.readTextFileSync(f.record), f.approved);
  }));

Deno.test("published revisions screen the outgoing history even when the final version is clean", () =>
  fixture(async (f) => {
    await f.pin();
    await publish(f);
    const revise = (text: string, message: string) => {
      write(f.draft + "/" + relative, text);
      git(f.draft, "commit", "-am", message);
    };
    revise(published + "\nAn ordinary revision.\n", "public");
    assertEquals(checkCopies({ repoDir: f.draft }).ok, true);
    revise(original, "private");
    revise(published + "\nClean revision.\n", "clean");
    const head = git(f.draft, "rev-parse", "HEAD");
    for (const range of [undefined, f.tip + ".." + head]) {
      assertThrows(() => checkCopies({ repoDir: f.draft, range }), Error, "Private material");
    }
    const hook = await prePush(f.draft, f.tip, head);
    assertStringIncludes(hook.error, "Private material");
    assertEquals(hook.code !== 0, true);
  }));

Deno.test("a versioned publication resolves the old path, issue and owner after Dropbox cleanup without granting approval", () =>
  fixture(async (f) => {
    const name = "pr-review", relative = "publications/" + name + "-2.14.0.md";
    const destination = path.join(f.repo, relative);
    const dir = path.join(f.privateDir, "publications", name);
    const id = path.join(dir, "publication.json");
    const candidate = {
      runId: f.runId,
      root: f.root,
      source: f.source,
      destination,
      sourceFingerprint: computeFingerprint(original),
      publicFingerprint: computeFingerprint(published),
      planFingerprint: computeFingerprint(f.planFor(published)),
    };
    const save = (override: Record<string, unknown> = {}) =>
      write(id, JSON.stringify({ ...candidate, ...override }));
    write(destination, published);
    git(f.repo, "add", relative);
    git(f.repo, "commit", "-m", "publish review requirements");
    const commit = git(f.repo, "rev-parse", "HEAD");
    save();
    assertThrows(() => listDesignDocsUnderRoot(f.root), Error, "Invalid shared publication");
    write(path.join(dir, "merge-commit"), commit);
    Deno.removeSync(f.source);
    for (
      const topic of [
        f.source,
        destination,
        relative,
        name,
        "https://github.com/WebJamApps/web-jam-tools/blob/dev/" + relative,
      ]
    ) {
      assertEquals((await resolveCanonicalDesignDoc({ topic })).match?.path, destination);
    }
    const issue = await resolveCanonicalDesignDoc({
      topic: "#20",
      runner: () =>
        Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            title: "Review",
            body: f.source + " and " + relative + "#requirements",
          }),
          stderr: "",
        }),
    });
    assertEquals(issue.match?.path, destination);
    assertEquals(listDesignDocsUnderRoot(f.root), [destination]);
    assertEquals((await getGate1Status(f.source)).status, "changed since approval");
    assertEquals(Deno.readTextFileSync(f.record), f.approved);
    assertEquals((await lintDesignDocFile(destination, {})).valid, true);
    for (
      const fake of [{ destination: f.repo + "/publications/other-1.0.0.md" }, {
        approvedAt: "2026-01-01",
        publicCopyBound: true,
      }, { publicFingerprint: "0".repeat(64) }]
    ) {
      save(fake);
      assertThrows(() => listDesignDocsUnderRoot(f.root));
    }
    save();
    write(path.join(dir, "merge-commit"), f.base);
    assertThrows(() => listDesignDocsUnderRoot(f.root), Error, "differs from its recorded merge");
  }));

Deno.test("a shared publication follows version renames on dev, screens renamed drafts, and resolves older citations", () =>
  fixture(async (f) => {
    const name = "pr-review";
    const oldRel = "publications/" + name + "-2.13.0.md";
    const firstRel = "publications/" + name + "-2.14.0.md";
    const nextRel = "publications/" + name + "-2.15.0.md";
    const firstDest = path.join(f.repo, firstRel);
    const nextDest = path.join(f.repo, nextRel);
    const dir = path.join(f.privateDir, "publications", name);
    const other = f.root + "/More/other-design.md";
    write(other, "# Other design\n\nSeparate requirements.\n");
    const issue = (body: string) =>
      resolveCanonicalDesignDoc({
        topic: "#21",
        runner: () =>
          Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ title: "Other", body }),
            stderr: "",
          }),
      });

    // Before pr-review is migrated in state, an older citation beside a private design leaves lookup working.
    assertEquals((await issue(other + " see " + oldRel)).match?.path, other);

    write(firstDest, published);
    git(f.repo, "add", firstRel);
    git(f.repo, "commit", "-m", "publish review 2.14.0");
    const mergeCommit = git(f.repo, "rev-parse", "HEAD");
    write(
      path.join(dir, "publication.json"),
      JSON.stringify({
        runId: f.runId,
        root: f.root,
        source: f.source,
        destination: firstDest,
        sourceFingerprint: computeFingerprint(original),
        publicFingerprint: computeFingerprint(published),
        planFingerprint: computeFingerprint(f.planFor(published)),
      }),
    );
    write(path.join(dir, "merge-commit"), mergeCommit);
    Deno.removeSync(f.source);

    // Draft branch renaming 2.14.0 -> 2.15.0 while dev still holds 2.14.0.
    const draftDir = f.home + "/shared-draft";
    git(f.repo, "worktree", "add", "-b", "bump-shared", draftDir, mergeCommit);
    const cleanNext = published.replace("1.0.0", "2.15.0") + "\n## Follow-up\nKeep checks lean.\n";
    git(draftDir, "mv", firstRel, nextRel);
    write(path.join(draftDir, nextRel), cleanNext);
    git(draftDir, "add", ".");
    git(draftDir, "commit", "-m", "bump pr-review to 2.15.0");
    const cleanTip = git(draftDir, "rev-parse", "HEAD");

    assertEquals(checkCopies({ repoDir: draftDir, wholeFiles: [nextRel] }).ok, true);
    assertEquals(checkCopies({ repoDir: draftDir, range: mergeCommit + ".." + cleanTip }).ok, true);
    assertEquals(
      (await lintDesignDocFile(path.join(draftDir, nextRel), {
        dropboxDir: f.root,
        nowImpl: () => new Date("2026-05-06T10:00:00Z"),
      })).violations,
      [],
    );
    const cleanPush = await prePush(draftDir, mergeCommit, cleanTip);
    assertEquals(cleanPush.code, 0, cleanPush.error);

    // A renamed draft carrying private text is refused by whole-file, lint, range and pre-push.
    const privateNext = original.replace("1.0.0", "2.15.0");
    write(path.join(draftDir, nextRel), privateNext);
    assertThrows(
      () => checkCopies({ repoDir: draftDir, wholeFiles: [nextRel] }),
      Error,
      "Private material",
    );
    await assertRejects(
      () =>
        lintDesignDocFile(path.join(draftDir, nextRel), {
          dropboxDir: f.root,
          nowImpl: () => new Date("2026-05-06T10:00:00Z"),
        }),
      Error,
      "Private material",
    );
    git(draftDir, "commit", "-am", "leak private appendix in renamed draft");
    const leakyTip = git(draftDir, "rev-parse", "HEAD");
    assertThrows(
      () => checkCopies({ repoDir: draftDir, range: mergeCommit + ".." + leakyTip }),
      Error,
      "Private material",
    );
    assertThrows(() => checkCopies({ repoDir: draftDir }), Error, "Private material");
    const leakyPush = await prePush(draftDir, mergeCommit, leakyTip);
    assertEquals(leakyPush.code !== 0, true);
    assertStringIncludes(leakyPush.error, "Private material");
    // Even after a later commit removes the private text, outgoing history still refuses it.
    write(path.join(draftDir, nextRel), cleanNext);
    git(draftDir, "commit", "-am", "clean up appendix");
    const cleanedTip = git(draftDir, "rev-parse", "HEAD");
    assertThrows(
      () => checkCopies({ repoDir: draftDir, range: mergeCommit + ".." + cleanedTip }),
      Error,
      "Private material",
    );

    // Now land the rename 2.14.0 -> 2.15.0 on dev (recorded publication.json stays at 2.14.0).
    git(f.repo, "mv", firstRel, nextRel);
    write(nextDest, cleanNext);
    git(f.repo, "add", ".");
    git(f.repo, "commit", "-m", "rename pr-review to 2.15.0 on dev");
    const renamedDev = git(f.repo, "rev-parse", "HEAD");

    for (
      const topic of [
        name,
        f.source,
        firstRel,
        firstDest,
        nextRel,
        nextDest,
        oldRel,
        "https://github.com/WebJamApps/web-jam-tools/blob/dev/" + firstRel,
        "https://github.com/WebJamApps/web-jam-tools/blob/dev/" + nextRel,
        "https://github.com/WebJamApps/web-jam-tools/blob/dev/" + oldRel,
      ]
    ) {
      assertEquals((await resolveCanonicalDesignDoc({ topic })).match?.path, nextDest);
    }

    // Older filename in an issue resolves to the current owner, alone and beside another design.
    assertEquals((await issue("See " + oldRel)).match?.path, nextDest);
    assertEquals((await issue(f.source + " and " + oldRel)).match?.path, nextDest);
    const besideOther = await issue(other + " and " + oldRel);
    assertEquals(besideOther.outcome, "could-not-tell");
    assertStringIncludes(besideOther.reason ?? "", "several design documents");
    assertEquals(besideOther.candidates?.map((c) => c.path), [other, nextDest].sort());

    assertEquals(listDesignDocsUnderRoot(f.root), [other, nextDest].sort());
    const run = await startDesignRun();
    assertEquals(Object.keys(run.snapshot), [other, nextDest].sort());
    assertEquals((await checkDesignRun(run.runId)).problems, []);

    // Unrelated branch adding docs/notes.md passes checkCopies and pre-push after the rename.
    const notesDir = f.home + "/unrelated-notes";
    git(f.repo, "worktree", "add", "-b", "add-notes", notesDir, renamedDev);
    write(path.join(notesDir, "docs/notes.md"), "# Notes\n\nBrief local note.\n");
    git(notesDir, "add", "docs/notes.md");
    git(notesDir, "commit", "-m", "add notes");
    const notesTip = git(notesDir, "rev-parse", "HEAD");
    assertEquals(checkCopies({ repoDir: notesDir, range: renamedDev + ".." + notesTip }).ok, true);
    const notesPush = await prePush(notesDir, renamedDev, notesTip);
    assertEquals(notesPush.code, 0, notesPush.error);

    // Inventory and design run still resolve 2.15.0 from refs/heads/dev when canonical clone is off dev.
    git(f.repo, "switch", "-c", "off-dev", f.base);
    const offDevInventory = new Map<string, string>();
    assertEquals(
      listDesignDocsUnderRoot(f.root, undefined, undefined, offDevInventory),
      [other, nextDest].sort(),
    );
    assertEquals(offDevInventory.get(nextDest), cleanNext);
    const offDevRun = await startDesignRun();
    assertEquals(offDevRun.snapshot[nextDest], computeFingerprint(cleanNext));
    git(f.repo, "switch", "dev");

    // Refuse when dev has several matching versions for the same owner.
    write(firstDest, published);
    git(f.repo, "add", firstRel);
    git(f.repo, "commit", "-m", "duplicate pr-review version");
    assertThrows(() => listDesignDocsUnderRoot(f.root), Error, "Ambiguous current shared");

    // Refuse when dev has none.
    git(f.repo, "rm", firstRel, nextRel);
    git(f.repo, "commit", "-m", "remove pr-review versions");
    assertThrows(() => listDesignDocsUnderRoot(f.root), Error, "Missing current shared");
  }));

Deno.test("a shared publication follows a rename to a plain filename in drafts and on dev", () =>
  fixture(async (f) => {
    const name = "pr-review";
    const oldRel = "publications/" + name + "-2.13.0.md";
    const firstRel = "publications/" + name + "-2.14.0.md";
    const plainRel = "publications/" + name + ".md";
    const firstDest = path.join(f.repo, firstRel);
    const plainDest = path.join(f.repo, plainRel);
    const dir = path.join(f.privateDir, "publications", name);
    const other = f.root + "/More/other-design.md";
    write(other, "# Other design\n\nSeparate requirements.\n");
    const issue = (body: string) =>
      resolveCanonicalDesignDoc({
        topic: "#22",
        runner: () =>
          Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ title: "Other", body }),
            stderr: "",
          }),
      });

    // Unmigrated plain citation beside a private design leaves private lookup unaffected.
    assertEquals((await issue(other + " see " + plainRel)).match?.path, other);

    write(firstDest, published);
    git(f.repo, "add", firstRel);
    git(f.repo, "commit", "-m", "publish review 2.14.0");
    const mergeCommit = git(f.repo, "rev-parse", "HEAD");
    write(
      path.join(dir, "publication.json"),
      JSON.stringify({
        runId: f.runId,
        root: f.root,
        source: f.source,
        destination: firstDest,
        sourceFingerprint: computeFingerprint(original),
        publicFingerprint: computeFingerprint(published),
        planFingerprint: computeFingerprint(f.planFor(published)),
      }),
    );
    write(path.join(dir, "merge-commit"), mergeCommit);
    Deno.removeSync(f.source);

    // Draft branch renaming 2.14.0 -> plain publications/pr-review.md while dev still holds 2.14.0.
    const draftDir = f.home + "/plain-draft";
    git(f.repo, "worktree", "add", "-b", "plain-shared", draftDir, mergeCommit);
    const cleanPlain = published.replace("1.0.0", "2.15.0") + "\n## Follow-up\nPlain path.\n";
    git(draftDir, "mv", firstRel, plainRel);
    write(path.join(draftDir, plainRel), cleanPlain);
    git(draftDir, "add", ".");
    git(draftDir, "commit", "-m", "rename pr-review to plain filename");
    const cleanTip = git(draftDir, "rev-parse", "HEAD");

    assertEquals(checkCopies({ repoDir: draftDir, wholeFiles: [plainRel] }).ok, true);
    assertEquals(checkCopies({ repoDir: draftDir, range: mergeCommit + ".." + cleanTip }).ok, true);
    assertEquals(
      (await lintDesignDocFile(path.join(draftDir, plainRel), {
        dropboxDir: f.root,
        nowImpl: () => new Date("2026-05-06T10:00:00Z"),
      })).violations,
      [],
    );
    const cleanPush = await prePush(draftDir, mergeCommit, cleanTip);
    assertEquals(cleanPush.code, 0, cleanPush.error);

    // Private material in the plain-filename draft is refused across whole-file, lint, range and pre-push.
    const privatePlain = original.replace("1.0.0", "2.15.0");
    write(path.join(draftDir, plainRel), privatePlain);
    assertThrows(
      () => checkCopies({ repoDir: draftDir, wholeFiles: [plainRel] }),
      Error,
      "Private material",
    );
    await assertRejects(
      () =>
        lintDesignDocFile(path.join(draftDir, plainRel), {
          dropboxDir: f.root,
          nowImpl: () => new Date("2026-05-06T10:00:00Z"),
        }),
      Error,
      "Private material",
    );
    git(draftDir, "commit", "-am", "leak private appendix in plain draft");
    const leakyTip = git(draftDir, "rev-parse", "HEAD");
    assertThrows(
      () => checkCopies({ repoDir: draftDir, range: mergeCommit + ".." + leakyTip }),
      Error,
      "Private material",
    );
    assertThrows(() => checkCopies({ repoDir: draftDir }), Error, "Private material");
    const leakyPush = await prePush(draftDir, mergeCommit, leakyTip);
    assertEquals(leakyPush.code !== 0, true);
    assertStringIncludes(leakyPush.error, "Private material");

    // Land the rename 2.14.0 -> publications/pr-review.md on dev.
    git(f.repo, "mv", firstRel, plainRel);
    write(plainDest, cleanPlain);
    git(f.repo, "add", ".");
    git(f.repo, "commit", "-m", "rename pr-review to plain filename on dev");
    const plainDev = git(f.repo, "rev-parse", "HEAD");

    for (
      const topic of [
        name,
        f.source,
        plainRel,
        plainDest,
        firstRel,
        firstDest,
        oldRel,
        "https://github.com/WebJamApps/web-jam-tools/blob/dev/" + plainRel,
        "https://github.com/WebJamApps/web-jam-tools/blob/dev/" + firstRel,
      ]
    ) {
      assertEquals((await resolveCanonicalDesignDoc({ topic })).match?.path, plainDest);
    }

    assertEquals((await issue("See " + plainRel)).match?.path, plainDest);
    assertEquals((await issue("See " + oldRel)).match?.path, plainDest);
    assertEquals((await issue(f.source + " and " + plainRel)).match?.path, plainDest);
    const besideOther = await issue(other + " and " + plainRel);
    assertEquals(besideOther.outcome, "could-not-tell");
    assertStringIncludes(besideOther.reason ?? "", "several design documents");
    assertEquals(besideOther.candidates?.map((c) => c.path), [other, plainDest].sort());

    assertEquals(listDesignDocsUnderRoot(f.root), [other, plainDest].sort());
    const run = await startDesignRun();
    assertEquals(Object.keys(run.snapshot), [other, plainDest].sort());
    assertEquals((await checkDesignRun(run.runId)).problems, []);

    // Unrelated branch adding docs/notes.md passes checkCopies and pre-push after plain rename.
    const notesDir = f.home + "/plain-unrelated-notes";
    git(f.repo, "worktree", "add", "-b", "plain-notes", notesDir, plainDev);
    write(path.join(notesDir, "docs/notes.md"), "# Notes\n\nBrief local note.\n");
    git(notesDir, "add", "docs/notes.md");
    git(notesDir, "commit", "-m", "add notes");
    const notesTip = git(notesDir, "rev-parse", "HEAD");
    assertEquals(checkCopies({ repoDir: notesDir, range: plainDev + ".." + notesTip }).ok, true);
    const notesPush = await prePush(notesDir, plainDev, notesTip);
    assertEquals(notesPush.code, 0, notesPush.error);

    // Off-dev inventory resolves plain filename from refs/heads/dev.
    git(f.repo, "switch", "-c", "off-dev-plain", f.base);
    const offDevInventory = new Map<string, string>();
    assertEquals(
      listDesignDocsUnderRoot(f.root, undefined, undefined, offDevInventory),
      [other, plainDest].sort(),
    );
    assertEquals(offDevInventory.get(plainDest), cleanPlain);
    git(f.repo, "switch", "dev");

    // Refuse when both plain and versioned filenames exist on dev.
    write(firstDest, published);
    git(f.repo, "add", firstRel);
    git(f.repo, "commit", "-m", "duplicate plain and versioned pr-review");
    assertThrows(() => listDesignDocsUnderRoot(f.root), Error, "Ambiguous current shared");

    // Refuse when neither exists on dev.
    git(f.repo, "rm", firstRel, plainRel);
    git(f.repo, "commit", "-m", "remove all pr-review files");
    assertThrows(() => listDesignDocsUnderRoot(f.root), Error, "Missing current shared");
  }));

Deno.test("an existing design run spans a shared publication rename across snapshot and revision history", () =>
  fixture(async (f) => {
    const name = "pr-review";
    const firstRel = "publications/" + name + "-2.14.0.md";
    const plainRel = "publications/" + name + ".md";
    const firstDest = path.join(f.repo, firstRel);
    const plainDest = path.join(f.repo, plainRel);
    const dir = path.join(f.privateDir, "publications", name);

    write(firstDest, published);
    git(f.repo, "add", firstRel);
    git(f.repo, "commit", "-m", "publish review 2.14.0");
    const mergeCommit = git(f.repo, "rev-parse", "HEAD");
    write(
      path.join(dir, "publication.json"),
      JSON.stringify({
        runId: f.runId,
        root: f.root,
        source: f.source,
        destination: firstDest,
        sourceFingerprint: computeFingerprint(original),
        publicFingerprint: computeFingerprint(published),
        planFingerprint: computeFingerprint(f.planFor(published)),
      }),
    );
    write(path.join(dir, "merge-commit"), mergeCommit);
    Deno.removeSync(f.source);

    // Start two runs before the rename: one stays untouched, one records a pre-rename revision.
    const untouchedRun = await startDesignRun();
    assertEquals((await checkDesignRun(untouchedRun.runId)).problems, []);

    // Rename 2.14.0 -> plain publications/pr-review.md with identical content.
    git(f.repo, "mv", firstRel, plainRel);
    git(f.repo, "commit", "-m", "rename pr-review to plain filename without edits");

    assertEquals((await checkDesignRun(untouchedRun.runId)).problems, []);
    await assertRejects(
      () => recordDesignRevision(untouchedRun.runId, firstDest),
      Error,
      "has not changed",
    );

    // An unrecorded content edit after the rename must still fail the existing run.
    const edited = published.replace("1.0.0", "2.15.0") + "\n## Update\nNew requirement.\n";
    write(plainDest, edited);
    const unrecorded = await checkDesignRun(untouchedRun.runId);
    assertEquals(unrecorded.problems.length, 1);
    assertStringIncludes(unrecorded.problems[0], plainDest);
    assertStringIncludes(unrecorded.problems[0], "changed since design run");

    // Recording the revision via the old versioned path clears the original run.
    await recordDesignRevision(untouchedRun.runId, firstDest);
    const cleared = await checkDesignRun(untouchedRun.runId);
    assertEquals(cleared.problems, []);
    assertEquals(cleared.revised, [{ path: plainDest, version: "2.15.0" }]);

    // A revision recorded before a later rename stays mapped across history and detects new edits.
    const nextRel = "publications/" + name + "-2.16.0.md";
    const nextDest = path.join(f.repo, nextRel);
    git(f.repo, "mv", plainRel, nextRel);
    git(f.repo, "commit", "-m", "rename pr-review again after recording");
    const afterSecondRename = await checkDesignRun(untouchedRun.runId);
    assertEquals(afterSecondRename.problems, []);
    assertEquals(afterSecondRename.revised, [{ path: nextDest, version: "2.15.0" }]);

    const secondEdit = edited.replace("2.15.0", "2.16.0") + "\n## More\nSecond edit.\n";
    write(nextDest, secondEdit);
    const stale = await checkDesignRun(untouchedRun.runId);
    assertEquals(stale.problems.length, 1);
    assertStringIncludes(stale.problems[0], "recorded version 2.15.0");
    await recordDesignRevision(untouchedRun.runId, plainDest);
    const finalCheck = await checkDesignRun(untouchedRun.runId);
    assertEquals(finalCheck.problems, []);
    assertEquals(finalCheck.revised, [{ path: nextDest, version: "2.16.0" }]);
  }));

Deno.test("issue body matching preserves prose punctuation, rejects .md.bak, and deduplicates shared aliases", () =>
  fixture(
    async (f) => {
      const prRel = "publications/pr-review.md";
      const prOldRel = "publications/pr-review-2.14.0.md";
      const tierRel = "publications/model-tier-order.md";
      const prDest = path.join(f.repo, prRel);
      const tierDest = path.join(f.repo, tierRel);
      const tierSource = f.root + "/Models/model-tier-order-design.md";
      const tierText = published.replace("Fruit Basket", "Model Tier Order");
      write(tierSource, tierText);
      write(prDest, published);
      write(tierDest, tierText);
      git(f.repo, "add", prRel, tierRel);
      git(f.repo, "commit", "-m", "publish pr-review and model-tier-order");
      const mergeCommit = git(f.repo, "rev-parse", "HEAD");
      for (
        const [name, source, destination, content] of [
          ["pr-review", f.source, prDest, published],
          ["model-tier-order", tierSource, tierDest, tierText],
        ]
      ) {
        const dir = path.join(f.privateDir, "publications", name);
        write(
          path.join(dir, "publication.json"),
          JSON.stringify({
            runId: f.runId,
            root: f.root,
            source,
            destination,
            sourceFingerprint: computeFingerprint(name === "pr-review" ? original : content),
            publicFingerprint: computeFingerprint(content),
            planFingerprint: computeFingerprint(f.planFor(content)),
          }),
        );
        write(path.join(dir, "merge-commit"), mergeCommit);
      }
      Deno.removeSync(f.source);
      Deno.removeSync(tierSource);

      const other = f.root + "/More/other-design.md";
      write(other, "# Other design\n\nSeparate requirements.\n");
      const issue = (body: string, title = "Other") =>
        resolveCanonicalDesignDoc({
          topic: "#23",
          runner: () =>
            Promise.resolve({
              code: 0,
              stdout: JSON.stringify({ title, body }),
              stderr: "",
            }),
        });

      // Two distinct shared publications remain ambiguous across every prose punctuation mark.
      const prHome = "~/WebJamApps/web-jam-tools/" + prRel;
      const tierHome = "~/WebJamApps/web-jam-tools/" + tierRel;
      for (const sep of ["; ", ": ", "? ", "! ", ", "]) {
        const res = await issue(prHome + sep + tierHome);
        assertEquals(res.outcome, "could-not-tell", `expected ambiguity for separator "${sep}"`);
        assertEquals(res.candidates?.map((c) => c.path), [tierDest, prDest].sort());
      }

      // A plain shared publication beside a private design remains ambiguous across prose punctuation.
      for (const sep of ["; ", ": ", "? ", "! "]) {
        const res = await issue(prHome + sep + other);
        assertEquals(res.outcome, "could-not-tell", `expected ambiguity for separator "${sep}"`);
        assertEquals(res.candidates?.map((c) => c.path), [other, prDest].sort());
      }

      // Incomplete filename matches such as .md.bak never count as .md.
      assertEquals((await issue(other + "; " + prHome + ".bak")).match?.path, other);
      assertEquals((await issue(other + " and " + prRel + ".bak.")).match?.path, other);
      assertEquals((await issue(other + " and skills/fix-pr/design.md.bak")).match?.path, other);

      // Underscores inside filenames or directories are part of the path, never delimiters.
      assertEquals(
        (await issue(
          "[Archive](https://github.com/WebJamApps/web-jam-tools/blob/dev/" + prRel + "_backup)",
          "Unrelated",
        )).outcome,
        "could-not-tell",
      );
      assertEquals((await issue("See old_" + prRel, "Unrelated")).outcome, "could-not-tell");
      assertEquals((await issue(other + " and old_" + prRel)).match?.path, other);
      assertEquals((await issue(other + " and " + prRel + "_backup_")).match?.path, other);

      // Absolute path under an underscored HOME stays intact beside a second publication.
      const underscoredAmb = await issue(prDest + ", " + tierHome);
      assertEquals(underscoredAmb.outcome, "could-not-tell");
      assertEquals(underscoredAmb.candidates?.map((c) => c.path), [tierDest, prDest].sort());

      // Matching emphasis wrapping the entire reference is stripped cleanly.
      for (
        const body of [
          "_" + prRel + "_",
          "__" + prHome + "__;",
          "**" + prDest + "**!",
          "_" + prDest + "_,",
        ]
      ) {
        assertEquals(
          (await issue(body)).match?.path,
          prDest,
          `expected wrapped match for: ${body}`,
        );
      }

      // Two aliases of the same publication resolve once.
      for (
        const body of [
          prOldRel + "; " + prHome,
          f.source + "; https://github.com/WebJamApps/web-jam-tools/blob/dev/" + prRel +
          "#requirements!",
          "Check `" + prRel + "`? Also see " + prOldRel + ":",
        ]
      ) {
        assertEquals((await issue(body)).match?.path, prDest, `expected single match for: ${body}`);
      }
    },
    false,
    "home_with_underscore-",
  ));
