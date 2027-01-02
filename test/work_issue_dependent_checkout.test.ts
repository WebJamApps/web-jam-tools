import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { issueKey } from "../src/director/discovery.ts";
import {
  type PrerequisiteEvidence,
  prerequisiteFingerprint,
} from "../src/work-issue/prerequisite.ts";
import { consumeAssessment, saveAssessment } from "../src/work-issue/assessment_store.ts";
import { createDependentCheckout } from "../src/work-issue/dependent_checkout.ts";

Deno.test("locked assessment starts one isolated child at the published commit and preserves parent", async () => {
  const root = await Deno.makeTempDir({ prefix: "dependent-checkout-" });
  const source = join(root, "source"), remote = join(root, "remote.git"), main = join(root, "main");
  let checkout: string | undefined;
  const git = async (cwd: string, ...args: string[]) => {
    const result = await new Deno.Command("git", {
      cwd,
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!result.success) throw new Error("Disposable Git command failed");
    return new TextDecoder().decode(result.stdout).trim();
  };
  try {
    await Deno.mkdir(source);
    await git(source, "init", "-b", "dev");
    await git(source, "config", "user.name", "Fixture");
    await git(source, "config", "user.email", "fixture@example.invalid");
    await Deno.writeTextFile(join(source, "base.txt"), "base\n");
    await git(source, "add", "base.txt");
    await git(source, "commit", "-m", "base");
    const dev = await git(source, "rev-parse", "HEAD");
    await git(source, "clone", "--bare", source, remote);
    await git(source, "remote", "add", "origin", remote);
    await git(source, "switch", "-c", "topic/parent");
    await Deno.writeTextFile(join(source, "function.ts"), "export const ready = true;\n");
    await git(source, "add", "function.ts");
    await git(source, "commit", "-m", "parent");
    const parent = await git(source, "rev-parse", "HEAD");
    await git(source, "push", "origin", "topic/parent");
    await git(root, "clone", remote, main);
    const target = { repo: "WebJamApps/example", number: 1 };
    const upstream = { repo: "WebJamApps/example", number: 2 };
    const targetIssue = {
      ref: target,
      state: "open" as const,
      epic: false,
      title: "Child work",
      body: "Requirements",
      labels: [],
      comments: [],
    };
    const prerequisite = { ...targetIssue, ref: upstream, title: "Parent work" };
    const pull = {
      issue: upstream,
      repository: target.repo,
      number: 20,
      state: "open" as const,
      draft: true,
      owner: "worker",
      body: "Closes #2",
      headRepository: target.repo,
      headBranch: "topic/parent",
      head: parent,
      baseBranch: "dev",
      base: dev,
      reviews: [],
      checks: [],
    };
    const evidence: PrerequisiteEvidence = {
      repository: target.repo,
      target: targetIssue,
      parents: [],
      prerequisiteParents: [],
      issues: [prerequisite],
      edges: [{ issue: target, blockedBy: upstream }],
      pulls: [pull],
      crossRepository: [],
      comparisons: [{ number: 20, base: dev, mergeBase: dev, head: parent }],
      dev,
      candidate: pull,
    };
    const judgment = {
      fingerprint: await prerequisiteFingerprint(evidence),
      inputs: [{
        prerequisite: upstream,
        requirement: "Published function",
        source: "function.ts",
        commit: parent,
        reviewEffect: "No relevant findings",
        reason: "The published function is available",
        satisfied: true,
      }],
      external: [
        { issue: target, reason: "No external hold", clear: true },
        { issue: upstream, reason: "No external hold", clear: true },
      ],
    };
    const verify = () => Promise.resolve(true);
    const id = await saveAssessment(root, "fixture-session", evidence, judgment, verify);
    const otherId = await saveAssessment(root, "other-session", evidence, judgment, verify);
    const create = (session = "fixture-session", attempt = id) =>
      consumeAssessment(
        root,
        session,
        attempt,
        issueKey(target),
        () => Promise.resolve(evidence),
        verify,
        async (current) => {
          const created = await createDependentCheckout(
            current,
            main,
            join(root, "checkouts"),
            "codex",
            { verifyOrigin: (url) => url === remote },
          );
          checkout = created.path;
          return created;
        },
      );
    const [first, second] = await Promise.allSettled([create(), create("other-session", otherId)]);
    assertEquals([first, second].filter((row) => row.status === "fulfilled").length, 1);
    assertEquals(await git(checkout!, "rev-parse", "HEAD"), parent);
    assertEquals(await git(source, "rev-parse", "HEAD"), parent);
    assertEquals(await git(main, "symbolic-ref", "--short", "HEAD"), "dev");
    await assertRejects(() => create(), Error, "consumed");
    await git(source, "switch", "dev");
    await Deno.writeTextFile(join(source, "base.txt"), "new dev\n");
    await git(source, "commit", "-am", "advance dev");
    await git(source, "push", "origin", "dev");
    const before = await git(main, "worktree", "list", "--porcelain");
    await assertRejects(
      () =>
        createDependentCheckout(evidence, main, join(root, "checkouts"), "codex", {
          verifyOrigin: (url) => url === remote,
        }),
      Error,
      "moved",
    );
    assertEquals(await git(main, "worktree", "list", "--porcelain"), before);
    assertEquals(await git(source, "rev-parse", "refs/heads/topic/parent"), parent);
  } finally {
    if (checkout) await git(main, "worktree", "remove", checkout);
    const mainExists = await Deno.stat(main).then(() => true, () => false);
    let safeToRemove = true;
    if (mainExists) {
      const listing = await git(main, "worktree", "list", "--porcelain");
      const remaining = listing.split("\n").filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length)).filter((path) => path !== main);
      if (remaining.length) {
        console.error(`Preserve registered fixture worktrees in ${root}`);
        safeToRemove = false;
      }
    }
    if (safeToRemove) await Deno.remove(root, { recursive: true });
  }
});
