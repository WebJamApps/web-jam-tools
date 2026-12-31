import { assertEquals, assertMatch, assertRejects, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { verifyDraftAuthor } from "../src/director/draft_author.ts";
import { DraftHold, pushedBy, type SessionCommand } from "../src/director/draft_publication.ts";
import { DirectorRefusal } from "../src/director/identity.ts";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import {
  advanceRepairCheckout,
  claimPullRequestAction,
  finishVerifiedPrAssignment,
  recordOutcome,
  recordVerifiedPrWorktree,
  refreshPullRequestRun,
  reserveRepairCheckout,
  startRun,
} from "../src/director/run.ts";
import { directorCommand } from "../scripts/director.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import {
  type DirectorFixture,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import {
  DRAFT_AUTHORS,
  DRAFT_REPO,
  type DraftAuthor,
  draftFixture,
  PUSH,
} from "./support/draft_fixture.ts";

Deno.test("Director picks a released standalone draft up while its author keeps working", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const director = fx.options(SESSION_A), repository = DRAFT_REPO;
    const author = await DRAFT_AUTHORS.Codex(fx);
    const draft = await draftFixture(fx, author);
    await draft.publish();
    const { pr, checkout, origin, base } = draft, { head, headBranch } = pr;
    const git = (...args: string[]) => draft.git(args, draft.root);
    const { runId } = await startRun({ kind: "prs", repository, goal: "PRs" }, director);
    let tip = base;
    const pulls = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(tip),
    };
    await refreshPullRequestRun(runId, pulls, director);
    const source = {
      ...draft.source,
      read: async () => ({ ...await draft.source.read(), baseTip: tip }),
    };
    const options = { director, prAttributionSource: source };
    const args = [runId, repository, "7"];
    const { digest } = await directorCommand(["challenge-pr-authors", ...args], options) as {
      digest: string;
    };
    const contributors = [{ commit: head, source: "body", model: "Sol" }];
    const attest = () =>
      directorCommand(["attest-pr-authors", ...args], {
        ...options,
        assessmentInput: { digest, contributors },
      });
    const queue = githubQueueSource(
      runId,
      director,
      pulls,
      undefined,
      false,
      (_pr, _tip, _record, _home, _run, stopped) => {
        assertEquals(stopped, checkout);
        return Promise.resolve({ activeAuthor: false, repairInProgress: false });
      },
      undefined,
      undefined,
      undefined,
      undefined,
      source,
    );
    const inspect = () => queue.inspect(repository, 7);
    const held = async (reason: string) =>
      assertEquals((await inspect()).obstacle, `The draft stays with its author: ${reason}`);
    await held("its contributors have not been judged");
    await attest();
    await held("its author has not released this commit");
    await draft.release();
    assertEquals((await inspect()).activeAuthor, false);
    await git("remote", "set-url", "origin", "https://example.invalid/other.git");
    await held("its checkout belongs to another repository");
    await git("remote", "set-url", "origin", origin);
    await git("remote", "set-url", "--push", "origin", "https://example.invalid/other.git");
    await held("its checkout belongs to another repository");
    await git("remote", "set-url", "--push", "origin", origin);
    const saved = await readRun(runId, director);
    if (!("record" in saved)) throw new Error("Run missing");
    assertEquals(saved.record.assignments, []);
    assertEquals(saved.record.reviewReceipts, undefined);
    tip = "a".repeat(40);
    await held("its contributors have to be judged again");
    tip = base;
    pr.headRepository = "WebJamApps/foreign";
    assertEquals((await inspect()).obstacle, "Fork ownership or access is unverified");
    pr.headRepository = repository;
    const extra = join(checkout, "unpublished");
    await Deno.writeTextFile(extra, "local work");
    await held("its checkout changed or holds unpublished work");
    await Deno.remove(extra);
    assertEquals((await inspect()).activeAuthor, false);
    const proof = (await inspect()).draftAuthor;
    // The author goes on to other work, and later releases the same commit again.
    await author.ran("deno task test", { start: Date.now(), cwd: "/tmp/other" });
    assertEquals((await inspect()).draftAuthor, proof);
    await draft.release();
    assertEquals((await inspect()).draftAuthor, proof);
    if (!proof) throw new Error("Missing standalone author");
    const id = crypto.randomUUID(), worktree = "/tmp/fix-pr-7", worktreeDigest = "c".repeat(64);
    await reserveRepairCheckout(runId, {
      id,
      repository,
      number: 7,
      head,
      headBranch,
      baseBranch: "dev",
      baseTip: base,
      draft: true,
      draftAuthor: proof,
      path: worktree,
      status: "reserved",
    }, director);
    await advanceRepairCheckout(runId, id, "reserved", "created", worktreeDigest, director);
    const handoffId = crypto.randomUUID();
    const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
    const claim = await claimPullRequestAction(
      runId,
      {
        repository,
        number: 7,
        targetKind: "pr",
        pullRequest: { number: 7 },
        skill: "fix-pr",
        worker,
        prAction: {
          head,
          baseBranch: "dev",
          baseTip: base,
          worktree,
          worktreeDigest,
          promptDigest: "a".repeat(64),
          action: "fix-implementer",
          reviewer: "Astra",
        },
      },
      handoffId,
      director,
    );
    await recordOutcome(runId, claim.key, handoffId, {
      sessionRef: "repairworker",
      reportedModel: worker.model,
      observedEffort: "high",
      turnStatus: "finished",
    }, director);
    const active = await readRun(runId, director);
    if (!("record" in active)) throw new Error("Missing repair");
    const verified = await recordVerifiedPrWorktree(
      runId,
      active.record.assignments[0],
      "b".repeat(64),
      director,
    );
    pr.head = "e".repeat(40);
    const read: QueueRead = async (command, args, cwd) => {
      if (command === "git") {
        if (args[0] === "worktree") {
          return {
            code: 0,
            stdout:
              `worktree ${checkout}\0HEAD ${head}\0branch refs/heads/${headBranch}\0\0worktree ${worktree}\0HEAD ${pr.head}\0branch refs/heads/fix-pr/7\0\0`,
          };
        }
        if (args[0] === "remote") return { code: 0, stdout: origin };
        if (args[0] === "status" && (cwd === checkout || cwd === worktree)) {
          return { code: 0, stdout: cwd === checkout ? await draft.git(args) : "" };
        }
        throw new Error("Unexpected ownership call");
      }
      const value = args[0] === "pr"
        ? {
          number: 7,
          state: "OPEN",
          headRefOid: pr.head,
          headRefName: headBranch,
          baseRefName: "dev",
          baseRefOid: base,
          headRepository: { nameWithOwner: repository },
          mergeable: "MERGEABLE",
          reviews: [],
          comments: [],
          statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
        }
        : args[1].includes("/compare/")
        ? { base_commit: { sha: base }, merge_base_commit: { sha: base }, status: "ahead" }
        : { permissions: { push: true } };
      return { code: 0, stdout: JSON.stringify(value) };
    };
    const repaired = githubQueueSource(
      runId,
      director,
      pulls,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      (p, b, r, h, _run, stopped, claimed, repair) =>
        githubQueueFacts(p, b, r, h, read, stopped, claimed, repair),
      (path) => Promise.resolve(String(path)),
    );
    await finishVerifiedPrAssignment(
      runId,
      verified.assignments[0],
      handoffId,
      "completed",
      "Verified PR action result",
      director,
      undefined,
      { head: pr.head, readAt: new Date().toISOString() },
    );
    const next = await repaired.inspect(repository, 7);
    assertEquals(next.draftAuthor, proof);
    assertEquals(reviewQueue([next]).items[0].action, "review");
    // Someone else's later commit is not the repair that Director verified.
    const repairedHead = pr.head;
    pr.head = "f".repeat(40);
    assertEquals(
      (await repaired.inspect(repository, 7)).obstacle,
      "The draft stays with its author: Director cannot confirm that its worker published the latest commit",
    );
    pr.head = repairedHead;
    // An earlier checkout for another base at the same commit does not make the author ambiguous.
    const finished = await readRun(runId, director);
    if (!("record" in finished)) throw new Error("Missing finished repair");
    const [own] = finished.record.repairCheckouts!;
    finished.record.repairCheckouts!.unshift({
      ...own,
      id: crypto.randomUUID(),
      baseBranch: "release",
    });
    await saveRecord(finished.record, director);
    assertEquals((await repaired.inspect(repository, 7)).draftAuthor, proof);
    await Deno.writeTextFile(extra, "new local work");
    await assertRejects(() => repaired.inspect(repository, 7));
    await Deno.remove(extra);
    await author.ran("git status", { start: Date.now() });
    assertEquals((await repaired.inspect(repository, 7)).draftAuthor, proof);
    // A session that Director assigned work to is not a standalone author.
    const assigned = await readRun(runId, director);
    if (!("record" in assigned)) throw new Error("Missing run");
    const [assignment] = assigned.record.assignments;
    assignment.worker.sessionRef = assignment.handoffs.at(-1)!.outcome!.sessionRef = SESSION_B;
    await saveRecord(assigned.record, director);
    await assertRejects(
      () => verifyDraftAuthor({ ...pr, head }, author.signature, director),
      DraftHold,
      "Director assigned this author",
    );
  }));

/** Run one check for an author of each tool. */
function forBothTools(
  name: string,
  check: (
    author: DraftAuthor,
    draft: Awaited<ReturnType<typeof draftFixture>>,
  ) => Promise<void>,
) {
  for (const [tool, make] of Object.entries(DRAFT_AUTHORS)) {
    Deno.test(`${tool} draft: ${name}`, () =>
      withDirectorFixture(async (fx: DirectorFixture) => {
        const author = await make(fx);
        await check(author, await draftFixture(fx, author));
      }));
  }
}

const refused = (action: () => Promise<unknown>, reason: string) =>
  assertRejects(action, DirectorRefusal, reason);

forBothTools("the author releases each commit once and keeps working", async (author, draft) => {
  const verify = () => verifyDraftAuthor(draft.pr, author.signature, author.options());
  await draft.publish();
  await assertRejects(verify, DraftHold, "has not released this commit");
  assertMatch(
    await draft.release(),
    new RegExp(`^Director handoff .*/pull/7 .* ${draft.pr.head} `),
  );
  const proof = await verify();
  await author.ran("deno task test", { start: Date.now(), cwd: "/tmp/other" });
  assertEquals(await verify(), proof);
  await draft.publish();
  await assertRejects(verify, DraftHold, "has not released this commit");
  await draft.release();
  assertEquals((await verify()).head, draft.pr.head);
});

forBothTools("only the author's own main conversation can release", async (author, draft) => {
  await draft.publish();
  await refused(() => draft.release(author.options({}, { WJT_UNATTENDED: "1" })), "unattended");
  await refused(() => draft.release(author.options({}, { WJT_SURFACE: "agy" })), "Antigravity");
  await author.asHelper();
  await assertRejects(
    () => directorCommand(["release-draft", "web-jam-tools", "7"], { director: author.options() }),
    DirectorRefusal,
    author.signature.startsWith("Codex") ? "not a helper or worker" : "helpers cannot",
  );
});

forBothTools("the signed model must have pushed the commit", async (author, draft) => {
  await draft.publish({
    model: author.signature.startsWith("Codex") ? "gpt-6.3-astra" : "claude-haiku-5-5",
  });
  await refused(() => draft.release(), "a different model from");
  await draft.publish();
  draft.sign("Draft\n\n🤖 Work by agy — Gemini Helium");
  await refused(() => draft.release(), "signed by agy — Gemini Helium, not by the model running");
  // The latest commit is a fix that this author signed in a comment, which has to name it.
  const fixed = (by: string, what = "") => ({
    id: crypto.randomUUID(),
    body: `Fixed${what}\n\n🤖 Fixed by ${by}`,
  });
  draft.comments.push(fixed(author.signature));
  await refused(() => draft.release(), "no one signature says who made its latest commit");
  draft.comments.push(fixed(author.signature, ` in \`${draft.pr.head.slice(0, 8)}\``));
  await draft.release();
  // Another model signed the fix that is the latest commit, whatever the description says.
  draft.sign(`Draft\n\n🤖 Work by ${author.signature}`);
  draft.comments.splice(0, 2, fixed("Claude Code — Haiku 5.5", ` in ${draft.pr.head}`));
  await refused(() => draft.release(), "signed by Claude Code — Haiku 5.5, not by the model");
  draft.comments.push(fixed(author.signature, ` in ${draft.pr.head}`));
  await refused(() => draft.release(), "no one signature says who made its latest commit");
  draft.sign("Draft");
  draft.comments.length = 0;
  await refused(() => draft.release(), "it has no signed author");
});

forBothTools("the push must have published this branch at this commit", async (author, draft) => {
  const verify = () => verifyDraftAuthor(draft.pr, author.signature, author.options());
  const { headBranch: branch } = draft.pr, unproven = "does not show that its push published";
  for (
    const command of [
      "git push origin HEAD:refs/heads/different-branch",
      "git push backup HEAD",
      "true || git push -u origin HEAD",
      "if false; then git push; fi; true",
    ]
  ) {
    await draft.publish({ command });
    await refused(() => draft.release(), unproven);
  }
  // Git's own result settles it, for or against.
  const range = () => `${draft.base.slice(0, 8)}..${draft.pr.head.slice(0, 8)}`;
  const during = (at: number) => ({ start: at * 1000 - 900, end: at * 1000 + 700 });
  const prints = async (to: string, line: () => string) => {
    const at = await draft.publish({ command: "deno task check" });
    await author.ran("git push -u origin HEAD | tail -n 3", {
      ...during(at),
      cwd: draft.checkout,
      output: `To https://github.com/${to}.git\n   ${line()}\n`,
    });
  };
  await prints(DRAFT_REPO, () => `${range()}  HEAD -> ${branch}`);
  await draft.release();
  await verify();
  await prints("WebJamApps/web-jam-back", () => `${range()}  HEAD -> ${branch}`);
  await refused(() => draft.release(), unproven);
  await prints(DRAFT_REPO, () => `${range()}  HEAD -> different-branch`);
  await refused(() => draft.release(), unproven);
  await prints(DRAFT_REPO, () => `1111111..2222222  HEAD -> ${branch}`);
  await refused(() => draft.release(), unproven);
});

forBothTools("exactly one successful command must have pushed it", async (author, draft) => {
  const at = await draft.publish({ command: "deno task check" });
  await refused(() => draft.release(), "no finished command that pushed this commit");
  const during = { start: at * 1000 - 500, end: at * 1000 + 500 };
  await author.ran(PUSH, { ...during, cwd: "/tmp/other" });
  await refused(() => draft.release(), "pushed from another folder at that time");
  await author.ran(PUSH, { ...during, cwd: draft.checkout });
  await draft.release();
  await author.ran(`git -C ${draft.checkout} push`, { ...during, cwd: "/tmp" });
  await refused(() => draft.release(), "two commands in the session");
  await draft.publish({ failed: true });
  await refused(() => draft.release(), "did not succeed");
  await draft.publish({ cwd: undefined });
  await refused(() => draft.release(), "does not show which folder");
});

forBothTools(
  "a missing or changed record refuses and says what is missing",
  async (author, draft) => {
    await draft.publish();
    const { head } = draft.pr;
    draft.pr.draft = false;
    await refused(() => draft.release(), "not an open draft");
    draft.pr.draft = true;
    const extra = join(draft.checkout, "unpublished");
    await Deno.writeTextFile(extra, "local work");
    await refused(() => draft.release(), "holds unpublished work");
    await Deno.remove(extra);
    await draft.release();
    const verify = () => verifyDraftAuthor(draft.pr, author.signature, author.options());
    const folder = await draft.git(["rev-parse", "--absolute-git-dir"]);
    const receipt = join(folder, "director-draft-" + head),
      saved = await Deno.readTextFile(receipt);
    assertEquals((await Deno.stat(receipt)).mode! & 0o777, 0o600);
    await Deno.chmod(receipt, 0o644);
    await assertRejects(verify, DraftHold, "not private");
    await Deno.chmod(receipt, 0o600);
    await Deno.writeTextFile(receipt, saved.replace(/\w{16}\n$/, "0123456789abcdef\n"));
    await assertRejects(verify, DraftHold, "does not show this release");
    await Deno.writeTextFile(receipt, saved.replace(head, draft.base));
    await assertRejects(verify, DraftHold, "does not match this draft");
    await Deno.writeTextFile(receipt, saved);
    await verify();
    const moved = author.path + ".moved";
    await Deno.rename(author.path, moved);
    await assertRejects(verify, DraftHold, "session record is missing");
    await Deno.rename(moved, author.path);
    await draft.git(["commit", "--allow-empty", "-m", "not pushed"]);
    await assertRejects(verify, DraftHold, "one registered checkout at the published commit");
    await draft.git(["reset", "--hard", head]);
    await draft.git(["update-ref", "-d", draft.tracking]);
    await assertRejects(verify, DraftHold, "no record of when this commit was pushed");
    await draft.git(["update-ref", "--create-reflog", "-m", "fetch", draft.tracking, head]);
    await assertRejects(verify, DraftHold, "no record of when this commit was pushed");
  },
);

Deno.test("an author whose tool cannot release a draft is named in the refusal", () =>
  withDirectorFixture(async (fx) => {
    const author = await DRAFT_AUTHORS.Codex(fx), draft = await draftFixture(fx, author);
    await draft.publish();
    await assertRejects(
      () => verifyDraftAuthor(draft.pr, "agy — Gemini Helium", author.options()),
      DraftHold,
      "agy — Gemini Helium cannot release a draft; only Josh can hand it over",
    );
  }));

Deno.test("a push is recognized in the ways that authors run it", () => {
  const checkout = "/tmp/author", home = "/home/x";
  const published = { repository: DRAFT_REPO, branch: "feature", head: "89abcdef".repeat(5) };
  const RESULT = "To https://github.com/WebJamApps/web-jam-tools.git\n" +
    "   1234567..89abcde  feature -> feature\n";
  const attempt = (text: string, folder: string = checkout, extra = {}, output = "") => {
    const command: SessionCommand = {
      id: "pushed",
      text,
      folder,
      start: 99_900,
      end: 100_800,
      succeeded: true,
      output,
      ...extra,
    };
    try {
      return pushedBy([command], 100, checkout, home, published).id;
    } catch (error) {
      return (error as Error).message;
    }
  };
  for (
    const [text, folder, output] of [
      [PUSH],
      ["git push -u origin feature"],
      ["cd /tmp/author && git push", "/tmp", RESULT],
      ["git push fork", checkout, RESULT],
      ["git push", checkout, RESULT.replace("https://github.com/", "git@github.com:")],
      ["git -c http.postBuffer=1 push", checkout, RESULT],
      ["cd /tmp/author/src; if git push; then echo ok; fi", "/tmp", RESULT],
      ["git -C /tmp/author push 2>&1 | tail -4", "/tmp", RESULT],
      // A shortened output can lack the repository.
      ["git push origin HEAD | tail -1", checkout, " * [new branch]      HEAD -> feature"],
      [
        "git push --force-with-lease origin feature; date",
        checkout,
        " + 1234567...89abcde feature -> feature (forced update)",
      ],
      ["git push origin HEAD:feature 2>&1 && date"],
      ["git push origin feature:refs/heads/feature"],
      ["A=b timeout 60 git push origin HEAD"],
      ["deno task push && ~/x/scripts/create-draft-pr.sh --author x"],
      ["deno task push --repo-dir /tmp/author", "/tmp"],
      ["deno task --cwd /tmp/author push", "/tmp"],
      ["bash scripts/create-draft-pr.sh --summary-file s.md"],
      ["~/WebJamApps/web-jam-tools/scripts/create-draft-pr.sh --author x"],
      ["bash -c 'git push'", checkout, RESULT],
      ["deno task test && git push origin HEAD"],
      ["git --no-pager push -uq --no-verify origin HEAD"],
      ["scripts/create-draft-pr.sh --update --author x --title '--dry-run'"],
    ]
  ) assertEquals(attempt(text, folder, {}, output), "pushed", text);
  for (
    const [text, output] of [
      ["git push origin HEAD:other"],
      ["git push fork"],
      ["git push"],
      ["git push origin"],
      ["git push | tail -1", "   1234567..89abcde  feature -> feature"],
      ["git -c remote.pushDefault=backup push"],
      ["git -c remote.origin.pushurl=/tmp/backup push origin HEAD"],
      ["git -cremote.origin.pushurl=/tmp/backup push origin HEAD"],
      ["GIT_CONFIG_COUNT=1 git push origin HEAD"],
      ["git config remote.origin.pushurl /tmp/backup && git push origin HEAD"],
      ["git remote set-url origin /tmp/backup && git push origin HEAD"],
      ["git push https://github.com/WebJamApps/web-jam-back.git HEAD:feature"],
      [
        "git push https://github.com/WebJamApps/web-jam-back.git HEAD:feature | tail -1",
        " * [new branch]      HEAD -> feature",
      ],
      // The good result came from the other checkout.
      ["git push origin HEAD:other && git -C /tmp/elsewhere push origin HEAD", RESULT],
      ["git push origin HEAD; git -C /tmp/elsewhere push origin HEAD", RESULT],
      ["git push fork; git push origin HEAD", RESULT],
      ["git push origin HEAD:other", RESULT],
      ["git push fork | tail -1", "   1234567..89abcde  feature -> feature"],
      ["git push --all"],
      ["git push origin 1234567:feature"],
      ["git push || true"],
      ["false && git push; true"],
      ["exit 0 && git push"],
      ["git push & date"],
      ["git push | tail -1"],
      ["(git push)"],
      ["bash -c 'true || git push'"],
      ["git push", "Everything up-to-date"],
      [
        "git push",
        " ! [rejected]  feature -> feature (fetch first)\n   1234567..89abcde  x -> other",
      ],
      ["git push", RESULT.replace("web-jam-tools", "web-jam-back")],
      ["git push", RESULT.replace("89abcde", "7777777")],
      ["deno task push --director-run r --repo-dir /tmp/author"],
      // Git prints the same lines for a push that it only tries, whatever the option is called.
      ["git push --dry origin HEAD", RESULT],
      ["git push -o x origin HEAD", RESULT],
      ["git --help push origin HEAD", RESULT],
      ["deno task --help push"],
      ["deno task --help push", RESULT],
      ["deno task push --help", RESULT],
      ["deno task --filter x push"],
      // The line about this branch came from the push that was only tried.
      ...["-nu", "--dry-run", "--dry", "-d"].flatMap((option) => [
        [
          `git push --tags origin && git push ${option} origin HEAD`,
          "Everything up-to-date\n" + RESULT,
        ],
        [`git push ${option} origin HEAD && git push origin HEAD`, RESULT],
      ]),
      // A local copy or another host can hold the same words as the GitHub address.
      ...[
        "/tmp/backup mirror/github.com/WebJamApps/web-jam-tools.git",
        "/tmp/https://github.com/WebJamApps/web-jam-tools.git",
        "https://example.com/github.com/WebJamApps/web-jam-tools.git",
        "https://notgithub.com/WebJamApps/web-jam-tools.git",
        "git@example.com:github.com/WebJamApps/web-jam-tools.git",
        "https://github.com/WebJamApps/web-jam-tools.git/mirror",
      ].map((to) => [
        "git push backup HEAD",
        `To ${to}\n * [new branch]  HEAD -> feature`,
      ]),
      // A fetch lists what it brought in like a push.
      ...[
        ["origin", "From https://github.com/WebJamApps/web-jam-tools"],
        ["'/tmp/source repo'", "From /tmp/source repo"],
        ["origin && git push '/tmp/source repo' HEAD", "To /tmp/source repo"],
      ].map(([from, header]) => [
        `git push --tags origin && git fetch ${from} HEAD:feature`,
        "To https://github.com/WebJamApps/web-jam-tools.git\n * [new tag]  v1 -> v1\n" +
        `${header}\n * [new branch]  HEAD -> feature`,
      ]),
    ]
  ) {
    assertStringIncludes(
      attempt(text, checkout, {}, output),
      "does not show that its push published",
      text,
    );
  }
  for (
    const [text, reason, extra] of [
      ["echo git push", "no finished command"],
      ["git push --dry-run", "no finished command"],
      ["git push -nu origin HEAD", "no finished command", { output: RESULT }],
      ["git push origin HEAD -vn", "no finished command", { output: RESULT }],
      ["git push -du origin feature", "no finished command", { output: RESULT }],
      ["scripts/create-draft-pr.sh -h", "no finished command", { output: RESULT }],
      ["git stash push", "no finished command"],
      ["deno task --config push check", "no finished command"],
      ["scripts/create-draft-pr.sh --dry-run", "no finished command"],
      ["scripts/create-draft-pr.sh --director-handoff --summary-file s.md", "no finished command"],
      ["cat <<'E'\ngit push\nE", "no finished command"],
      ["grep -n 'git push' notes.md", "no finished command"],
      ['cd "$(mktemp -d)" && git push', "does not show which folder"],
      ["git push", "still running", { end: undefined }],
      ["git push", "no finished command", { start: 98_000, end: 99_990 }],
    ] as const
  ) assertStringIncludes(attempt(text, checkout, extra), reason, text);
});

Deno.test("the draft helper can stand between an author and the release, as real processes", () =>
  withDirectorFixture(async (fx) => {
    await DRAFT_AUTHORS.Codex(fx);
    const bin = join(fx.root, "bin");
    const config = fromFileUrl(new URL("../deno.json", import.meta.url));
    await Deno.mkdir(bin);
    await Deno.mkdir(fx.env(SESSION_B).HOME, { recursive: true });
    await Deno.copyFile("/bin/bash", join(bin, "codex"));
    await Deno.writeTextFile(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const run = async (name: string, command: string) => {
      const script = join(bin, name), result = join(fx.root, name + ".txt");
      await Deno.writeTextFile(
        script,
        `#!/usr/bin/env bash\ndeno task --config ${config} director ${command}\n`,
        { mode: 0o755 },
      );
      // The wait lets setsid leave, so that nothing which runs these tests stands above the host.
      await new Deno.Command("setsid", {
        args: [
          "-f",
          join(bin, "codex"),
          "-c",
          // The tool runs each command in a shell of its own.
          `sleep 0.3; /bin/bash -c '${script}; true' > ${result}.part 2>&1; mv ${result}.part ${result}`,
        ],
        clearEnv: true,
        env: {
          ...fx.env(SESSION_B),
          PATH: `${bin}:${Deno.env.get("PATH")}`,
          DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
        },
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      for (let i = 0; i < 300; i++) {
        try {
          return await Deno.readTextFile(result);
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      throw new Error("The release did not finish");
    };
    const [helper, other] = await Promise.all([
      run("create-draft-pr.sh", "release-draft web-jam-tools 7"),
      run("another.sh", "start-prs web-jam-tools queue"),
    ]);
    assertStringIncludes(helper, "Cannot read pull request");
    assertStringIncludes(other, "The caller is not a direct Codex invocation");
  }));
