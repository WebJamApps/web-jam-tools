import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  type PrerequisiteEvidence,
  prerequisiteFingerprint,
} from "../src/work-issue/prerequisite.ts";
import { saveAssessment } from "../src/work-issue/assessment_store.ts";
import { createDependentCheckout } from "../src/work-issue/dependent_checkout.ts";
import { readStandaloneClaim } from "../src/work-issue/claims.ts";
import { setupAssessedIssue, type SetupIdentity } from "../src/work-issue/standalone_setup.ts";
import { guardDependentPublication } from "../src/work-issue/dependent_guard.ts";
import { reassessClaim } from "../src/work-issue/reassess.ts";

Deno.test("locked assessment starts one isolated child at the published commit and preserves parent", async () => {
  const root = await Deno.makeTempDir({ prefix: "dependent-checkout-" });
  const source = join(root, "source"), remote = join(root, "remote.git"), main = join(root, "main");
  let checkout: string | undefined;
  let crossCheckout: string | undefined;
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
      labels: ["Terra"],
      comments: [],
    };
    const prerequisite = { ...targetIssue, ref: upstream, title: "Parent work" };
    const pull = {
      issue: upstream,
      repository: target.repo,
      number: 20,
      title: "Parent pull request",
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
    const stateDir = join(root, "director-state");
    const create = (session = "fixture-session", attempt = id) => {
      const identity: SetupIdentity = {
        session,
        surface: "codex",
        author: "Codex — GPT-6.1 Terra",
        label: "Terra",
        model: "gpt-6.1-terra",
      };
      return setupAssessedIssue(
        target,
        target.repo,
        attempt,
        identity,
        () => Promise.resolve(identity),
        verify,
        () => Promise.resolve(),
        {
          home: root,
          stateDir,
          repoDir: main,
          worktreeRoot: join(root, "checkouts"),
          fresh: () => Promise.resolve(evidence),
          reviewer: () => Promise.resolve("gpt-6.3-astra"),
          existingWork: () => Promise.resolve(false),
          recordModel: () => Promise.resolve(),
          verifyOrigin: (url) => url === remote,
        },
      );
    };
    const [first, second] = await Promise.allSettled([create(), create("other-session", otherId)]);
    assertEquals([first, second].filter((row) => row.status === "fulfilled").length, 1);
    const successful = first.status === "fulfilled"
      ? first.value
      : second.status === "fulfilled"
      ? second.value
      : undefined;
    checkout = successful?.path;
    assertEquals(await git(checkout!, "rev-parse", "HEAD"), parent);
    assertEquals(await git(main, "rev-parse", "refs/remotes/origin/topic/parent"), parent);
    assertEquals(await git(source, "rev-parse", "HEAD"), parent);
    assertEquals(await git(main, "symbolic-ref", "--short", "HEAD"), "dev");
    const savedClaim = await readStandaloneClaim(stateDir, target);
    assertEquals(savedClaim?.state, "checkout");
    assertEquals(savedClaim?.path, checkout);
    const guardIdentity: SetupIdentity = {
      session: savedClaim!.session,
      surface: "codex",
      author: "Codex — GPT-6.1 Terra",
      label: "Terra",
      model: "gpt-6.1-terra",
    };
    const guardDeps = {
      stateDir,
      home: root,
      origin: (url: string) => url === remote ? target.repo : undefined,
      identity: () => Promise.resolve(guardIdentity),
      reviewer: () => Promise.resolve("gpt-6.3-astra"),
      fresh: () => Promise.resolve(evidence),
      source: () => Promise.resolve(true),
      history: { read: () => Promise.resolve([]) },
    };
    const allowed = await guardDependentPublication(
      checkout!,
      savedClaim!.branch!,
      "topic/parent",
      guardDeps,
    );
    assertEquals(allowed && allowed.start, parent);
    const reviewIdentity: SetupIdentity = {
      session: "reviewer-session",
      surface: "codex",
      author: "Codex — GPT-6.3 Astra",
      label: "Astra",
      model: "gpt-6.3-astra",
    };
    const review = await guardDependentPublication(checkout!, savedClaim!.branch!, "topic/parent", {
      ...guardDeps,
      mode: "review",
      identity: () => Promise.resolve(reviewIdentity),
    });
    assertEquals(Boolean(review), true);
    await assertRejects(
      () =>
        guardDependentPublication(checkout!, savedClaim!.branch!, "topic/parent", {
          ...guardDeps,
          mode: "review",
          identity: () => Promise.resolve({ ...reviewIdentity, model: "gpt-6.2-astra" }),
        }),
      Error,
      "reviewer",
    );
    await assertRejects(
      () =>
        guardDependentPublication(checkout!, savedClaim!.branch!, "topic/parent", {
          ...guardDeps,
          mode: "review",
        }),
      Error,
      "reviewer",
    );
    await assertRejects(
      () => guardDependentPublication(checkout!, savedClaim!.branch!, "dev", guardDeps),
      Error,
      "must target",
    );
    const changed = structuredClone(evidence);
    changed.pulls[0].reviews = [{ body: "New finding" }];
    await assertRejects(
      () =>
        guardDependentPublication(checkout!, savedClaim!.branch!, "topic/parent", {
          ...guardDeps,
          fresh: () => Promise.resolve(changed),
        }),
      Error,
      "evidence changed",
    );
    const refreshedJudgment = { ...judgment, fingerprint: await prerequisiteFingerprint(changed) };
    const newId = await saveAssessment(
      root,
      savedClaim!.session,
      changed,
      refreshedJudgment,
      verify,
    );
    await reassessClaim(
      target,
      target.repo,
      newId,
      guardIdentity,
      () => Promise.resolve(guardIdentity),
      verify,
      () => Promise.resolve(),
      {
        home: root,
        stateDir,
        fresh: () => Promise.resolve(changed),
        guard: (path, branch, base, opts) =>
          guardDependentPublication(path, branch, base, {
            ...guardDeps,
            ...opts,
            fresh: () => Promise.resolve(changed),
          }),
      },
    );
    assertEquals((await readStandaloneClaim(stateDir, target))?.attempt, newId);
    assertEquals(
      Boolean(
        await guardDependentPublication(checkout!, savedClaim!.branch!, "topic/parent", {
          ...guardDeps,
          fresh: () => Promise.resolve(changed),
        }),
      ),
      true,
    );
    await assertRejects(
      () =>
        reassessClaim(
          target,
          target.repo,
          newId,
          { ...guardIdentity, session: "other-session" },
          () => Promise.resolve({ ...guardIdentity, session: "other-session" }),
          verify,
          () => Promise.resolve(),
          { home: root, stateDir, fresh: () => Promise.resolve(changed) },
        ),
      Error,
      "not owned",
    );
    const moved = structuredClone(changed);
    moved.candidate!.head = "a".repeat(40);
    moved.pulls[0].head = "a".repeat(40);
    const movedJudgment = {
      ...judgment,
      fingerprint: await prerequisiteFingerprint(moved),
      inputs: judgment.inputs.map((input) => ({ ...input, commit: "a".repeat(40) })),
    };
    const movedId = await saveAssessment(root, savedClaim!.session, moved, movedJudgment, verify);
    await assertRejects(
      () =>
        reassessClaim(
          target,
          target.repo,
          movedId,
          guardIdentity,
          () => Promise.resolve(guardIdentity),
          verify,
          () => Promise.resolve(),
          { home: root, stateDir, fresh: () => Promise.resolve(moved) },
        ),
      Error,
      "Starting commit or prerequisite identity changed",
    );
    assertEquals((await readStandaloneClaim(stateDir, target))?.attempt, newId);
    const crossTarget = { repo: target.repo, number: 3 };
    const crossRef = { repo: "WebJamApps/other", number: 8 };
    const crossIssue = { ...prerequisite, ref: crossRef, title: "External contract" };
    const crossEvidence: PrerequisiteEvidence = {
      ...evidence,
      target: { ...targetIssue, ref: crossTarget, title: "Use contract" },
      issues: [crossIssue],
      edges: [{ issue: crossTarget, blockedBy: crossRef }],
      pulls: [],
      candidate: null,
      comparisons: [],
      crossRepository: [{ issue: crossIssue, pulls: [] }],
    };
    const crossJudgment = {
      fingerprint: await prerequisiteFingerprint(crossEvidence),
      inputs: [{
        prerequisite: crossRef,
        requirement: "Target contract",
        source: "base.txt",
        commit: dev,
        reviewEffect: "No relevant findings",
        reason: "The target contract is independently verified",
        satisfied: true,
      }],
      external: [
        { issue: crossTarget, reason: "No external hold", clear: true },
        { issue: crossRef, reason: "Delivery independently verified", clear: true },
      ],
    };
    await assertRejects(
      () =>
        saveAssessment(root, guardIdentity.session, crossEvidence, {
          ...crossJudgment,
          external: crossJudgment.external.map((item) => ({ ...item, clear: false })),
        }, verify),
      Error,
      "External conditions",
    );
    const crossId = await saveAssessment(
      root,
      guardIdentity.session,
      crossEvidence,
      crossJudgment,
      verify,
    );
    const cross = await setupAssessedIssue(
      crossTarget,
      target.repo,
      crossId,
      guardIdentity,
      () => Promise.resolve(guardIdentity),
      verify,
      () => Promise.resolve(),
      {
        home: root,
        stateDir,
        repoDir: main,
        worktreeRoot: join(root, "checkouts"),
        fresh: () => Promise.resolve(crossEvidence),
        reviewer: () => Promise.resolve("gpt-6.3-astra"),
        existingWork: () => Promise.resolve(false),
        recordModel: () => Promise.resolve(),
        verifyOrigin: (url) => url === remote,
      },
    );
    crossCheckout = cross.path;
    assertEquals(cross.target, "dev");
    assertEquals(cross.start, dev);
    assertEquals(await git(cross.path, "rev-parse", "HEAD"), dev);
    const crossGuard = await guardDependentPublication(cross.path, cross.branch, "dev", {
      ...guardDeps,
      fresh: () => Promise.resolve(crossEvidence),
    });
    assertEquals(crossGuard && crossGuard.start, dev);
    await assertRejects(() => create(), Error, "claim needs reconciliation");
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
    if (crossCheckout) await git(main, "worktree", "remove", crossCheckout);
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
