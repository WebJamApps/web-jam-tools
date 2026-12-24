import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import * as path from "@std/path";
import { checkCopies, listDesignDocsUnderRoot } from "../src/design-issue/check_copies.ts";
import {
  checkDesignRun,
  getDesignRunRecordPath,
  recordDesignRevision,
  startDesignRun,
} from "../src/design-issue/design_run.ts";
import { resolveCanonicalDesignDoc } from "../src/design-issue/gate1.ts";
import {
  computeFingerprint,
  getGate1RecordPath,
  getGate1Status,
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
  "## Load-bearing premises",
  "| Premise | Proof | Proved |",
  "|---|---|---|",
  "| Berries grow | garden | 2026-01-01 |",
  "",
].join("\n");
const original = published + "## Appendix B — Verbatim\n> synthetic instructions\n";
const relative = "skills/fruit/design.md";
const decoder = new TextDecoder();

function write(file: string, text: string) {
  Deno.mkdirSync(path.dirname(file), { recursive: true });
  Deno.writeTextFileSync(file, text);
}

function git(cwd: string, ...args: string[]) {
  const result = new Deno.Command("git", {
    cwd,
    args: ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
    stdin: "null",
    stderr: "piped",
    stdout: "piped",
  }).outputSync();
  if (!result.success) throw new Error(decoder.decode(result.stderr));
  return decoder.decode(result.stdout).trim();
}

async function fixture(test: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const home = await Deno.makeTempDir();
  const env: Record<string, string> = {
    HOME: home,
    DESIGN_DOCS_ROOT: home + "/designs",
    DESIGN_GATE1_STATE_DIR: home + "/state",
    DENO_DIR: Deno.env.get("DENO_DIR") ?? Deno.env.get("HOME") + "/.cache/deno",
  };
  const previous = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  try {
    for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
    await test(await setup(home));
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
    await Deno.remove(home, { recursive: true });
  }
}

async function setup(home: string) {
  const root = home + "/designs";
  const repo = toolsClone();
  const destination = ownerPath("fruit");
  const draft = home + "/draft";
  const source = root + "/Foods/berry-picker-design.md";
  const version = computeFingerprint(original);
  const plan = [
    "## Skill draft",
    "`" + source + "` `" + version + "` to `" + relative + "` and `skills/fruit/SKILL.md`",
  ].join("\n");
  write(source, "before");
  const { runId } = await startDesignRun();
  write(source, original);
  await recordDesignRevision(runId, source);
  const privateDir = path.dirname(getDesignRunRecordPath(runId));
  write(privateDir + "/plan.md", plan);
  write(privateDir + "/" + relative, published);
  const record = getGate1RecordPath(source);
  const approved = JSON.stringify({
    docPath: source,
    approvedAt: "2026-01-01",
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
  const pin = (commit?: string, content = published) =>
    recordSkillMove(
      runId,
      "fruit",
      source,
      computeFingerprint(plan),
      computeFingerprint(content),
      commit,
    );
  const range = base + ".." + tip;
  return {
    home,
    root,
    repo,
    destination,
    draft,
    source,
    runId,
    record,
    approved,
    pin,
    base,
    tip,
    range,
    privateDir,
  };
}

async function prePush(dir: string, base: string, tip: string) {
  const hook = path.fromFileUrl(new URL("../git-hooks/pre-push", import.meta.url));
  const command = new Deno.Command("bash", {
    cwd: dir,
    args: [hook, "origin", "local"],
    env: { GITLEAKS_SCRIPT: "/usr/bin/true", DENO_BIN: Deno.execPath() },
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
    // Simulate a verified checkout in this disposable repository only.
    git(f.repo, "update-ref", "refs/remotes/origin/dev", f.tip);
    git(f.repo, "read-tree", "-u", "-m", f.base, f.tip);
    git(f.repo, "update-ref", "refs/heads/dev", f.tip);
    await f.pin(f.tip);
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
