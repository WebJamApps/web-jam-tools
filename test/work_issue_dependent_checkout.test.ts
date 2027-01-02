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
import {
  dependentDeliveryVerified,
  guardDependentPublication,
  recordDependentPublication,
} from "../src/work-issue/dependent_guard.ts";
import { reassessClaim } from "../src/work-issue/reassess.ts";

Deno.test("locked assessment starts one isolated child at the published commit and preserves parent", async () => {
  const root = await Deno.makeTempDir({ prefix: "dependent-checkout-" });
  const source = join(root, "source"), remote = join(root, "remote.git"), main = join(root, "main");
  let checkout: string | undefined;
  let crossCheckout: string | undefined;
  let mergedCheckout: string | undefined;
  let directorCheckout: string | undefined;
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
    const directorTarget = { repo: target.repo, number: 5 };
    const directorEvidence = {
      ...evidence,
      target: { ...targetIssue, ref: directorTarget, title: "Director work" },
      edges: [{ issue: directorTarget, blockedBy: upstream }],
    };
    const directorJudgment = {
      ...judgment,
      fingerprint: await prerequisiteFingerprint(directorEvidence),
      external: [
        { issue: directorTarget, reason: "No external hold", clear: true },
        { issue: upstream, reason: "No external hold", clear: true },
      ],
    };
    const directorIdentity = { ...guardIdentity, session: "codex:verified-worker:fixture-model" };
    const assigned = {
      status: "active",
      assignments: [{
        key: "WebJamApps/example#5",
        status: "dispatched",
        skill: "work-issue",
        worker: { tool: "codex", sessionRef: "verified-worker", model: "gpt-6.1-terra" },
        issueReviewer: "gpt-6.3-astra",
      }],
    };
    const directorRunId = "20270102T120000Z-12345678";
    await Deno.mkdir(join(stateDir, "runs", directorRunId), { recursive: true });
    const directorRuns = () =>
      Promise.resolve([{ runId: directorRunId, record: assigned }]) as ReturnType<
        NonNullable<import("../src/work-issue/standalone_setup.ts").SetupDependencies["runs"]>
      >;
    const directorId = await saveAssessment(
      root,
      directorIdentity.session,
      directorEvidence,
      directorJudgment,
      verify,
    );
    const directorOptions = {
      home: root,
      stateDir,
      repoDir: main,
      worktreeRoot: join(root, "checkouts"),
      fresh: () => Promise.resolve(directorEvidence),
      reviewer: (_worker: string, required?: string) =>
        Promise.resolve(required ?? "gpt-6.3-astra"),
      existingWork: () => Promise.resolve(false),
      recordModel: () => Promise.resolve(),
      verifyOrigin: (url: string) => url === remote,
      verifyDirectorWorker: () => Promise.resolve(directorIdentity.author),
      runs: directorRuns,
    };
    await assertRejects(
      () =>
        setupAssessedIssue(
          directorTarget,
          target.repo,
          directorId,
          directorIdentity,
          () => Promise.resolve(directorIdentity),
          verify,
          () => Promise.resolve(),
          { ...directorOptions, verifyDirectorWorker: () => Promise.resolve("Wrong worker") },
        ),
      Error,
      "Director assignment already owns",
    );
    const directorChild = await setupAssessedIssue(
      directorTarget,
      target.repo,
      directorId,
      directorIdentity,
      () => Promise.resolve(directorIdentity),
      verify,
      () => Promise.resolve(),
      directorOptions,
    );
    directorCheckout = directorChild.path;
    assertEquals(directorChild.reviewer, "gpt-6.3-astra");
    assertEquals(await git(directorCheckout, "rev-parse", "HEAD"), parent);
    await Deno.remove(join(stateDir, "runs", directorRunId, "run.lock"));
    await Deno.remove(join(stateDir, "runs", directorRunId));
    const mergeTarget = { repo: target.repo, number: 4 };
    const mergeEvidence: PrerequisiteEvidence = {
      ...evidence,
      target: { ...targetIssue, ref: mergeTarget, title: "Post merge work" },
      edges: [{ issue: mergeTarget, blockedBy: upstream }],
    };
    const mergeJudgment = {
      ...judgment,
      fingerprint: await prerequisiteFingerprint(mergeEvidence),
      external: [
        { issue: mergeTarget, reason: "No external hold", clear: true },
        { issue: upstream, reason: "No external hold", clear: true },
      ],
    };
    const mergeId = await saveAssessment(
      root,
      guardIdentity.session,
      mergeEvidence,
      mergeJudgment,
      verify,
    );
    const mergeChild = await setupAssessedIssue(
      mergeTarget,
      target.repo,
      mergeId,
      guardIdentity,
      () => Promise.resolve(guardIdentity),
      verify,
      () => Promise.resolve(),
      {
        home: root,
        stateDir,
        repoDir: main,
        worktreeRoot: join(root, "checkouts"),
        fresh: () => Promise.resolve(mergeEvidence),
        reviewer: () => Promise.resolve("gpt-6.3-astra"),
        existingWork: () => Promise.resolve(false),
        recordModel: () => Promise.resolve(),
        verifyOrigin: (url) => url === remote,
      },
    );
    mergedCheckout = mergeChild.path;
    await git(mergedCheckout, "config", "user.name", "Fixture");
    await git(mergedCheckout, "config", "user.email", "fixture@example.invalid");
    await Deno.writeTextFile(join(mergedCheckout, "child.txt"), "post-merge child\n");
    await git(mergedCheckout, "add", "child.txt");
    await git(mergedCheckout, "commit", "-m", "post merge child");
    await git(mergedCheckout, "push", "origin", mergeChild.branch);
    await recordDependentPublication(mergedCheckout, mergeChild.branch, {
      ...guardDeps,
      fresh: () => Promise.resolve(mergeEvidence),
    });
    await git(checkout!, "config", "user.name", "Fixture");
    await git(checkout!, "config", "user.email", "fixture@example.invalid");
    await Deno.writeTextFile(join(checkout!, "child.txt"), "child work\n");
    await git(checkout!, "add", "child.txt");
    await git(checkout!, "commit", "-m", "child work");
    const published = await git(checkout!, "rev-parse", "HEAD");
    await git(checkout!, "push", "origin", savedClaim!.branch!);
    await recordDependentPublication(checkout!, savedClaim!.branch!, {
      ...guardDeps,
      fresh: () => Promise.resolve(changed),
    });
    assertEquals((await readStandaloneClaim(stateDir, target))?.publishedHead, published);
    await Deno.writeTextFile(join(source, "new-parent.txt"), "parent moved\n");
    await git(source, "add", "new-parent.txt");
    await git(source, "commit", "-m", "move parent");
    const newParent = await git(source, "rev-parse", "HEAD");
    await git(source, "push", "origin", "topic/parent");
    await git(checkout!, "fetch", "origin", "topic/parent");
    await git(checkout!, "rebase", "--onto", newParent, parent);
    const refreshed = structuredClone(changed);
    refreshed.candidate!.head = newParent;
    refreshed.pulls[0].head = newParent;
    refreshed.comparisons[0].head = newParent;
    const currentJudgment = {
      ...judgment,
      fingerprint: await prerequisiteFingerprint(refreshed),
      inputs: judgment.inputs.map((input) => ({ ...input, commit: newParent })),
    };
    await Deno.writeTextFile(join(checkout!, "child.txt"), "unexpected change\n");
    await git(checkout!, "commit", "-am", "unexpected change");
    const mismatchedId = await saveAssessment(
      root,
      savedClaim!.session,
      refreshed,
      currentJudgment,
      verify,
    );
    await assertRejects(
      () =>
        reassessClaim(
          target,
          target.repo,
          mismatchedId,
          guardIdentity,
          () => Promise.resolve(guardIdentity),
          verify,
          () => Promise.resolve(),
          { home: root, stateDir, fresh: () => Promise.resolve(refreshed) },
        ),
      Error,
      "child-only changes",
    );
    assertEquals((await readStandaloneClaim(stateDir, target))?.attempt, newId);
    await git(checkout!, "revert", "--no-edit", "HEAD");
    const currentId = await saveAssessment(
      root,
      savedClaim!.session,
      refreshed,
      currentJudgment,
      verify,
    );
    await reassessClaim(
      target,
      target.repo,
      currentId,
      guardIdentity,
      () => Promise.resolve(guardIdentity),
      verify,
      () => Promise.resolve(),
      {
        home: root,
        stateDir,
        fresh: () => Promise.resolve(refreshed),
        guard: (path, branch, base, opts) =>
          guardDependentPublication(path, branch, base, {
            ...guardDeps,
            ...opts,
            fresh: () => Promise.resolve(refreshed),
          }),
      },
    );
    assertEquals((await readStandaloneClaim(stateDir, target))?.attempt, currentId);
    assertEquals(await git(source, "rev-parse", `refs/heads/topic/parent`), newParent);
    assertEquals(
      await git(checkout!, "ls-remote", "--heads", "origin", `refs/heads/${savedClaim!.branch}`),
      `${published}\trefs/heads/${savedClaim!.branch}`,
    );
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
    assertEquals(await git(source, "rev-parse", "refs/heads/topic/parent"), newParent);
    await Deno.writeTextFile(join(source, "function.ts"), "export const ready = true;\n");
    await git(source, "add", "function.ts");
    await git(source, "commit", "-m", "squash prerequisite to dev");
    await git(source, "push", "origin", "dev");
    const squash = await git(source, "rev-parse", "HEAD");
    await git(mergedCheckout, "fetch", "origin", "dev");
    await git(mergedCheckout, "rebase", "--onto", squash, parent);
    const afterMerge: PrerequisiteEvidence = {
      ...mergeEvidence,
      issues: [{ ...prerequisite, state: "closed" }],
      pulls: [],
      comparisons: [],
      candidate: null,
      dev: squash,
    };
    const afterJudgment = {
      fingerprint: await prerequisiteFingerprint(afterMerge),
      inputs: [],
      external: [{ issue: mergeTarget, reason: "No external hold", clear: true }],
    };
    const rejectId = await saveAssessment(
      root,
      guardIdentity.session,
      afterMerge,
      afterJudgment,
      verify,
    );
    await assertRejects(
      () =>
        reassessClaim(
          mergeTarget,
          target.repo,
          rejectId,
          guardIdentity,
          () => Promise.resolve(guardIdentity),
          verify,
          () => Promise.resolve(),
          {
            home: root,
            stateDir,
            fresh: () => Promise.resolve(afterMerge),
            merged: () => Promise.resolve(false),
          },
        ),
      Error,
      "prerequisite identity changed",
    );
    assertEquals((await readStandaloneClaim(stateDir, mergeTarget))?.attempt, mergeId);
    const afterId = await saveAssessment(
      root,
      guardIdentity.session,
      afterMerge,
      afterJudgment,
      verify,
    );
    await reassessClaim(
      mergeTarget,
      target.repo,
      afterId,
      guardIdentity,
      () => Promise.resolve(guardIdentity),
      verify,
      () => Promise.resolve(),
      {
        home: root,
        stateDir,
        fresh: () => Promise.resolve(afterMerge),
        merged: () => Promise.resolve(true),
        guard: (path, branch, base, opts) =>
          guardDependentPublication(path, branch, base, {
            ...guardDeps,
            ...opts,
            fresh: () => Promise.resolve(afterMerge),
          }),
      },
    );
    assertEquals((await readStandaloneClaim(stateDir, mergeTarget))?.attempt, afterId);
    const deliveredClaim = (await readStandaloneClaim(stateDir, mergeTarget))!;
    assertEquals(deliveredClaim.deliveredAttempt, afterId);
    const finalHead = await git(mergedCheckout, "rev-parse", "HEAD");
    const publishedClaim = { ...deliveredClaim, publishedHead: finalHead, publishedBase: squash };
    const finalPull = {
      repository: target.repo,
      number: 24,
      title: "Post merge child",
      state: "open" as const,
      draft: true,
      owner: "worker",
      headRepository: target.repo,
      headBranch: mergeChild.branch,
      head: finalHead,
      baseBranch: "dev",
      base: squash,
    };
    const deliveryDeps = { home: root, fresh: () => Promise.resolve(afterMerge), source: verify };
    assertEquals(await dependentDeliveryVerified(publishedClaim, finalPull, deliveryDeps), true);
    assertEquals(
      await dependentDeliveryVerified(publishedClaim, { ...finalPull, head: parent }, deliveryDeps),
      false,
    );
    assertEquals(
      await dependentDeliveryVerified(
        publishedClaim,
        { ...finalPull, baseBranch: "topic/parent" },
        deliveryDeps,
      ),
      false,
    );
    assertEquals(
      await dependentDeliveryVerified(publishedClaim, finalPull, {
        ...deliveryDeps,
        fresh: () => Promise.resolve({ ...afterMerge, issues: [prerequisite] }),
      }),
      false,
    );
  } finally {
    if (checkout) await git(main, "worktree", "remove", checkout);
    if (crossCheckout) await git(main, "worktree", "remove", crossCheckout);
    if (mergedCheckout) await git(main, "worktree", "remove", mergedCheckout);
    if (directorCheckout) await git(main, "worktree", "remove", directorCheckout);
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
