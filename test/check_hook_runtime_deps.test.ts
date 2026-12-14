import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import * as path from "@std/path";
import {
  CheckoutBoundaryError,
  compareHookRuntimeDependencies,
  discoverRuntimeDependencies,
  discoverRuntimeDependencyGraph,
  resolveCheckedFile,
} from "../scripts/check-hook-runtime-deps.ts";

const REPO_ROOT = path.resolve(path.fromFileUrl(new URL("..", import.meta.url)));

Deno.test("discoverRuntimeDependencies resolves git-hooks/pre-push configured-Deno task entry point and caller-relative helpers", () => {
  const graph = discoverRuntimeDependencyGraph(REPO_ROOT, {
    includeBin: true,
    includeGit: true,
  });
  const deps = graph.files;
  assert(deps.has("src/design-issue/cli.ts"), "expected src/design-issue/cli.ts in runtime deps");
  assert(
    deps.has("src/design-issue/check_copies.ts"),
    "expected transitive import src/design-issue/check_copies.ts in runtime deps",
  );
  assert(deps.has("src/memory-index/cli.ts"), "expected src/memory-index/cli.ts in runtime deps");
  assert(
    deps.has("src/prune-local-permission-allows/prune.ts"),
    "expected transitive import src/prune-local-permission-allows/prune.ts in runtime deps",
  );
  assert(deps.has("scripts/update-all.sh"), "expected scripts/update-all.sh in runtime deps");
  assert(
    deps.has("scripts/install-rustledger.sh"),
    "expected caller-relative helper scripts/install-rustledger.sh in runtime deps",
  );
  assert(
    deps.has("scripts/reaper-update.sh"),
    "expected caller-relative helper scripts/reaper-update.sh in runtime deps",
  );
  assert(!deps.has("deno.json"), "deno.json should not be byte-compared as a whole file");
  assert(graph.usesDenoConfig, "expected usesDenoConfig to be true");
  assert(graph.denoTasks.has("design:check-copies"), "expected design:check-copies task");
  assert(graph.denoTasks.has("check-token-expiry"), "expected check-token-expiry task");
  assert(graph.denoTasks.has("check-snap-updates"), "expected check-snap-updates task");
  assert(graph.denoTasks.has("health-report"), "expected health-report task");
  assert(!graph.denoTasks.has("fmt"), "prose mention in hook message must not be a reachable task");
  assert(!graph.denoTasks.has("test"), "prose mention in echo must not be a reachable task");
  assertEquals(
    discoverRuntimeDependencies(REPO_ROOT, { includeBin: true, includeGit: true }),
    deps,
  );
});

Deno.test("resolveCheckedFile enforces checkout boundary before reading symlinks", async () => {
  const temp = await Deno.makeTempDir({ prefix: "hook-runtime-deps-boundary-" });
  try {
    const checkout = path.join(temp, "checkout");
    const outside = path.join(temp, "outside");
    await Deno.mkdir(path.join(checkout, "src"), { recursive: true });
    await Deno.mkdir(outside, { recursive: true });

    const checkoutReal = Deno.realPathSync(checkout);
    const insideTarget = path.join(checkout, "src", "real.ts");
    const insideLink = path.join(checkout, "src", "inside-link.ts");
    const outsideTarget = path.join(outside, "secret.ts");
    const escapingLink = path.join(checkout, "src", "escape.ts");
    const brokenLink = path.join(checkout, "src", "broken.ts");

    await Deno.writeTextFile(insideTarget, "export const ok = 1;\n");
    await Deno.writeTextFile(outsideTarget, "export const secret = 1;\n");
    await Deno.symlink(insideTarget, insideLink);
    await Deno.symlink(outsideTarget, escapingLink);
    await Deno.symlink(path.join(checkout, "src", "does-not-exist.ts"), brokenLink);

    assertEquals(
      resolveCheckedFile(checkoutReal, "src/inside-link.ts"),
      Deno.realPathSync(insideTarget),
    );
    assertEquals(resolveCheckedFile(checkoutReal, "src/missing.ts"), null);
    assertEquals(resolveCheckedFile(checkoutReal, "../outside/secret.ts"), null);

    assertThrows(
      () => resolveCheckedFile(checkoutReal, "src/escape.ts"),
      CheckoutBoundaryError,
      "checkout boundary violation",
    );
    assertThrows(
      () => resolveCheckedFile(checkoutReal, "src/broken.ts"),
      CheckoutBoundaryError,
      "broken symlink",
    );
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("compareHookRuntimeDependencies refuses an escaping symlink in either checkout and rejects confined subprocess reads", async () => {
  const temp = await Deno.makeTempDir({ prefix: "hook-runtime-deps-compare-" });
  try {
    const primary = path.join(temp, "primary");
    const review = path.join(temp, "review");
    const outside = path.join(temp, "outside");
    for (const root of [primary, review]) {
      await Deno.mkdir(path.join(root, "git-hooks"), { recursive: true });
      await Deno.mkdir(path.join(root, "src", "design-issue"), { recursive: true });
      await Deno.writeTextFile(
        path.join(root, "deno.json"),
        JSON.stringify({ tasks: { "design:check-copies": "deno run src/design-issue/cli.ts" } }),
      );
      await Deno.writeTextFile(
        path.join(root, "git-hooks", "pre-push"),
        '#!/usr/bin/env bash\n"$DENO_BIN" task --config "$WJT_ROOT/deno.json" design:check-copies\n',
      );
      await Deno.writeTextFile(
        path.join(root, "src", "design-issue", "cli.ts"),
        "export const cli = true;\n",
      );
    }
    await Deno.mkdir(outside, { recursive: true });
    const outsideFile = path.join(outside, "external.ts");
    await Deno.writeTextFile(outsideFile, "export const cli = true;\n");

    const clean = compareHookRuntimeDependencies(review, primary, {
      includeBin: false,
      includeGit: true,
    });
    assertEquals(clean.driftMessages, []);
    assertEquals(clean.errorMessages, []);
    assert(clean.externalDeps.includes("src/design-issue/cli.ts"));

    // Replace review copy with a symlink escaping the checkout root.
    const reviewCli = path.join(review, "src", "design-issue", "cli.ts");
    await Deno.remove(reviewCli);
    await Deno.symlink(outsideFile, reviewCli);

    assertThrows(
      () =>
        compareHookRuntimeDependencies(review, primary, {
          includeBin: false,
          includeGit: true,
        }),
      CheckoutBoundaryError,
      "checkout boundary violation",
    );

    // Subprocess invocation with confined --allow-read permissions exits 2 and cannot read outside.
    const reviewReal = Deno.realPathSync(review);
    const primaryReal = Deno.realPathSync(primary);
    const scriptPath = path.join(REPO_ROOT, "scripts", "check-hook-runtime-deps.ts");
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-config",
        `--allow-read=${reviewReal},${primaryReal},${scriptPath}`,
        scriptPath,
        reviewReal,
        primaryReal,
        "0",
        "1",
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(out.code, 2);
    assertStringIncludes(
      new TextDecoder().decode(out.stderr),
      "error: failed to verify runtime hook dependencies",
    );
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

async function runVerifierSubprocess(
  review: string,
  primary: string,
  includeBin: boolean,
  includeGit: boolean,
): Promise<{ code: number; stderr: string }> {
  const reviewReal = Deno.realPathSync(review);
  const primaryReal = Deno.realPathSync(primary);
  const scriptPath = path.join(REPO_ROOT, "scripts", "check-hook-runtime-deps.ts");
  const out = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-config",
      `--allow-read=${reviewReal},${primaryReal},${scriptPath}`,
      scriptPath,
      reviewReal,
      primaryReal,
      includeBin ? "1" : "0",
      includeGit ? "1" : "0",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { code: out.code, stderr: new TextDecoder().decode(out.stderr) };
}

Deno.test("compareHookRuntimeDependencies catches a helper-only change invoked relative to its caller directory", async () => {
  const temp = await Deno.makeTempDir({ prefix: "hook-runtime-deps-relative-helper-" });
  try {
    const primary = path.join(temp, "primary");
    const review = path.join(temp, "review");
    for (const root of [primary, review]) {
      await Deno.mkdir(path.join(root, "scripts", "sub"), { recursive: true });
      await Deno.writeTextFile(
        path.join(root, "scripts", "agents.sh"),
        '#!/usr/bin/env bash\nREPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"\n"$REPO_DIR/scripts/update-all.sh"\n',
      );
      await Deno.chmod(path.join(root, "scripts", "agents.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "update-all.sh"),
        [
          "#!/usr/bin/env bash",
          'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
          'HELPER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
          'bash "$SCRIPT_DIR/install-rustledger.sh" "$HOME/.local/bin"',
          'bash "$HELPER_DIR/sub/extra.sh"',
          "",
        ].join("\n"),
      );
      await Deno.chmod(path.join(root, "scripts", "update-all.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "install-rustledger.sh"),
        "#!/usr/bin/env bash\necho v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "install-rustledger.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "sub", "extra.sh"),
        "#!/usr/bin/env bash\necho extra-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "sub", "extra.sh"), 0o755);
    }

    const matching = compareHookRuntimeDependencies(review, primary, {
      includeBin: true,
      includeGit: false,
    });
    assertEquals(matching.driftMessages, []);
    assert(matching.externalDeps.includes("scripts/install-rustledger.sh"));
    assert(matching.externalDeps.includes("scripts/sub/extra.sh"));
    assertEquals((await runVerifierSubprocess(review, primary, true, false)).code, 0);

    // Change only the caller-relative helper scripts/install-rustledger.sh in the review checkout.
    await Deno.writeTextFile(
      path.join(review, "scripts", "install-rustledger.sh"),
      "#!/usr/bin/env bash\necho v2\n",
    );

    const drifted = compareHookRuntimeDependencies(review, primary, {
      includeBin: true,
      includeGit: false,
    });
    assertEquals(drifted.driftMessages.length, 1);
    assertStringIncludes(drifted.driftMessages[0], "scripts/install-rustledger.sh");

    const cliDrift = await runVerifierSubprocess(review, primary, true, false);
    assertEquals(cliDrift.code, 1);
    assertStringIncludes(cliDrift.stderr, "scripts/install-rustledger.sh");

    // Restore install-rustledger.sh and verify custom dirname-derived helper drift too.
    await Deno.writeTextFile(
      path.join(review, "scripts", "install-rustledger.sh"),
      "#!/usr/bin/env bash\necho v1\n",
    );
    await Deno.writeTextFile(
      path.join(review, "scripts", "sub", "extra.sh"),
      "#!/usr/bin/env bash\necho extra-v2\n",
    );
    const customDrift = compareHookRuntimeDependencies(review, primary, {
      includeBin: true,
      includeGit: false,
    });
    assertEquals(customDrift.driftMessages.length, 1);
    assertStringIncludes(customDrift.driftMessages[0], "scripts/sub/extra.sh");
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("compareHookRuntimeDependencies ignores unrelated deno.json tasks and catches reachable task or execution-config drift", async () => {
  const temp = await Deno.makeTempDir({ prefix: "hook-runtime-deps-deno-config-" });
  try {
    const primary = path.join(temp, "primary");
    const review = path.join(temp, "review");

    const baseDenoJson = {
      version: "1.0.0",
      tasks: {
        "design:check-copies": {
          command: "deno run -A src/design-issue/cli.ts check-copies",
          description: "Check copies",
          dependencies: ["design:helper"],
        },
        "design:helper": "deno run src/design-issue/helper.ts",
        "docs:build": "deno doc src/design-issue/cli.ts",
      },
      imports: {
        "@std/assert": "jsr:@std/assert@^1.0.19",
        "@std/path": "jsr:@std/path@^1.1.6",
      },
      compilerOptions: {
        strict: true,
      },
      fmt: {
        lineWidth: 100,
      },
    };

    for (const root of [primary, review]) {
      await Deno.mkdir(path.join(root, "git-hooks"), { recursive: true });
      await Deno.mkdir(path.join(root, "src", "design-issue"), { recursive: true });
      await Deno.writeTextFile(
        path.join(root, "deno.json"),
        JSON.stringify(baseDenoJson, null, 2),
      );
      await Deno.writeTextFile(
        path.join(root, "git-hooks", "pre-push"),
        '#!/usr/bin/env bash\n"$DENO_BIN" task --config "$WJT_ROOT/deno.json" design:check-copies\n',
      );
      await Deno.writeTextFile(
        path.join(root, "src", "design-issue", "cli.ts"),
        "export const cli = true;\n",
      );
      await Deno.writeTextFile(
        path.join(root, "src", "design-issue", "helper.ts"),
        "export const helper = true;\n",
      );
    }

    // 1. Unrelated documentation task, non-runtime keys, description-only task change, and
    //    reordered import keys must all pass without drift.
    await Deno.writeTextFile(
      path.join(review, "deno.json"),
      JSON.stringify(
        {
          version: "1.0.1",
          tasks: {
            "design:check-copies": {
              command: "deno run -A src/design-issue/cli.ts check-copies",
              description: "Updated doc description only",
              dependencies: ["design:helper"],
            },
            "design:helper": "deno run src/design-issue/helper.ts",
            "docs:build": "deno doc --html src/design-issue/cli.ts",
            "docs:new": "echo new unrelated task",
          },
          imports: {
            "@std/path": "jsr:@std/path@^1.1.6",
            "@std/assert": "jsr:@std/assert@^1.0.19",
          },
          compilerOptions: {
            strict: true,
          },
          fmt: {
            lineWidth: 120,
          },
        },
        null,
        2,
      ),
    );

    const unrelated = compareHookRuntimeDependencies(review, primary, {
      includeBin: false,
      includeGit: true,
    });
    assertEquals(unrelated.driftMessages, []);
    assertEquals(unrelated.reachableTasks, ["design:check-copies", "design:helper"]);
    assert(!unrelated.externalDeps.includes("deno.json"));
    assertEquals((await runVerifierSubprocess(review, primary, false, true)).code, 0);

    // 2. Changing the invoked task definition must report drift (exit 1).
    await Deno.writeTextFile(
      path.join(review, "deno.json"),
      JSON.stringify(
        {
          ...baseDenoJson,
          tasks: {
            ...baseDenoJson.tasks,
            "design:check-copies": {
              command: "deno run --allow-read src/design-issue/cli.ts check-copies",
              description: "Check copies",
              dependencies: ["design:helper"],
            },
          },
        },
        null,
        2,
      ),
    );
    const invokedDrift = await runVerifierSubprocess(review, primary, false, true);
    assertEquals(invokedDrift.code, 1);
    assertStringIncludes(invokedDrift.stderr, 'deno.json task "design:check-copies"');

    // 3. Changing a transitive dependency task must report drift (exit 1).
    await Deno.writeTextFile(
      path.join(review, "deno.json"),
      JSON.stringify(
        {
          ...baseDenoJson,
          tasks: {
            ...baseDenoJson.tasks,
            "design:helper": "deno run --allow-env src/design-issue/helper.ts",
          },
        },
        null,
        2,
      ),
    );
    const depTaskDrift = await runVerifierSubprocess(review, primary, false, true);
    assertEquals(depTaskDrift.code, 1);
    assertStringIncludes(depTaskDrift.stderr, 'deno.json task "design:helper"');

    // 4. Changing execution-affecting config (`imports`) must report drift (exit 1).
    await Deno.writeTextFile(
      path.join(review, "deno.json"),
      JSON.stringify(
        {
          ...baseDenoJson,
          imports: {
            ...baseDenoJson.imports,
            "@std/path": "jsr:@std/path@^1.2.0",
          },
        },
        null,
        2,
      ),
    );
    const importsDrift = await runVerifierSubprocess(review, primary, false, true);
    assertEquals(importsDrift.code, 1);
    assertStringIncludes(importsDrift.stderr, 'deno.json config "imports"');

    // 5. Malformed deno.json must fail closed with exit 2.
    await Deno.writeTextFile(path.join(review, "deno.json"), "{ invalid json");
    const parseFailure = await runVerifierSubprocess(review, primary, false, true);
    assertEquals(parseFailure.code, 2);
    assertStringIncludes(parseFailure.stderr, "error: failed to verify runtime hook dependencies");
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("compareHookRuntimeDependencies prefers assigned parent directory over SCRIPT_DIR/HOOK_DIR name fallback", async () => {
  const temp = await Deno.makeTempDir({ prefix: "hook-runtime-deps-assigned-parent-" });
  try {
    const primary = path.join(temp, "primary");
    const review = path.join(temp, "review");
    for (const root of [primary, review]) {
      await Deno.mkdir(path.join(root, "git-hooks"), { recursive: true });
      await Deno.mkdir(path.join(root, "hooks"), { recursive: true });
      await Deno.mkdir(path.join(root, "scripts"), { recursive: true });
      await Deno.writeTextFile(
        path.join(root, "git-hooks", "pre-push"),
        [
          "#!/usr/bin/env bash",
          'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
          '"$SCRIPT_DIR/scripts/report.sh"',
          "",
        ].join("\n"),
      );
      await Deno.chmod(path.join(root, "git-hooks", "pre-push"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "hooks", "check.sh"),
        [
          "#!/usr/bin/env bash",
          'HOOK_DIR="$(dirname "$(dirname "${BASH_SOURCE[0]}")")"',
          '"$HOOK_DIR/scripts/hook-report.sh"',
          "",
        ].join("\n"),
      );
      await Deno.chmod(path.join(root, "hooks", "check.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "report.sh"),
        "#!/usr/bin/env bash\necho report-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "report.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "hook-report.sh"),
        "#!/usr/bin/env bash\necho hook-report-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "hook-report.sh"), 0o755);
    }

    const matching = compareHookRuntimeDependencies(review, primary, {
      includeBin: false,
      includeGit: true,
    });
    assertEquals(matching.driftMessages, []);
    assert(matching.externalDeps.includes("scripts/report.sh"));
    assert(matching.externalDeps.includes("scripts/hook-report.sh"));
    assertEquals((await runVerifierSubprocess(review, primary, false, true)).code, 0);

    // Changing only scripts/report.sh (resolved via parent-assigned SCRIPT_DIR) must report drift.
    await Deno.writeTextFile(
      path.join(review, "scripts", "report.sh"),
      "#!/usr/bin/env bash\necho report-v2\n",
    );
    const reportDrift = await runVerifierSubprocess(review, primary, false, true);
    assertEquals(reportDrift.code, 1);
    assertStringIncludes(reportDrift.stderr, "scripts/report.sh");

    // Restore report.sh and change only scripts/hook-report.sh (resolved via parent-assigned HOOK_DIR).
    await Deno.writeTextFile(
      path.join(review, "scripts", "report.sh"),
      "#!/usr/bin/env bash\necho report-v1\n",
    );
    await Deno.writeTextFile(
      path.join(review, "scripts", "hook-report.sh"),
      "#!/usr/bin/env bash\necho hook-report-v2\n",
    );
    const hookReportDrift = await runVerifierSubprocess(review, primary, false, true);
    assertEquals(hookReportDrift.code, 1);
    assertStringIncludes(hookReportDrift.stderr, "scripts/hook-report.sh");
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("compareHookRuntimeDependencies preserves child directory components in derived path assignments", async () => {
  const temp = await Deno.makeTempDir({ prefix: "hook-runtime-deps-derived-child-" });
  try {
    const primary = path.join(temp, "primary");
    const review = path.join(temp, "review");
    for (const root of [primary, review]) {
      await Deno.mkdir(path.join(root, "git-hooks"), { recursive: true });
      await Deno.mkdir(path.join(root, "scripts", "sub"), { recursive: true });
      await Deno.writeTextFile(
        path.join(root, "scripts", "agents.sh"),
        [
          "#!/usr/bin/env bash",
          'REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
          'SCRIPT_DIR="$(cd "$REPO_DIR/scripts" && pwd)"',
          'SUB_DIR="$(cd "$REPO_DIR/scripts/sub" && pwd)"',
          '"$SCRIPT_DIR/report.sh"',
          '"$SUB_DIR/nested.sh"',
          "",
        ].join("\n"),
      );
      await Deno.chmod(path.join(root, "scripts", "agents.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "git-hooks", "pre-push"),
        [
          "#!/usr/bin/env bash",
          'TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../scripts" && pwd)"',
          '"$TOOLS_DIR/prepush-helper.sh"',
          "",
        ].join("\n"),
      );
      await Deno.chmod(path.join(root, "git-hooks", "pre-push"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "report.sh"),
        "#!/usr/bin/env bash\necho report-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "report.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "sub", "nested.sh"),
        "#!/usr/bin/env bash\necho nested-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "sub", "nested.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "prepush-helper.sh"),
        "#!/usr/bin/env bash\necho prepush-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "prepush-helper.sh"), 0o755);
    }

    const matching = compareHookRuntimeDependencies(review, primary, {
      includeBin: true,
      includeGit: true,
    });
    assertEquals(matching.driftMessages, []);
    assert(matching.externalDeps.includes("scripts/report.sh"));
    assert(matching.externalDeps.includes("scripts/sub/nested.sh"));
    assert(matching.externalDeps.includes("scripts/prepush-helper.sh"));
    assertEquals((await runVerifierSubprocess(review, primary, true, true)).code, 0);

    // 1. Change only scripts/report.sh (reached through SCRIPT_DIR="$(cd "$REPO_DIR/scripts" && pwd)").
    await Deno.writeTextFile(
      path.join(review, "scripts", "report.sh"),
      "#!/usr/bin/env bash\necho report-v2\n",
    );
    const reportDrift = await runVerifierSubprocess(review, primary, true, true);
    assertEquals(reportDrift.code, 1);
    assertStringIncludes(reportDrift.stderr, "scripts/report.sh");

    // 2. Restore report.sh and change only scripts/sub/nested.sh.
    await Deno.writeTextFile(
      path.join(review, "scripts", "report.sh"),
      "#!/usr/bin/env bash\necho report-v1\n",
    );
    await Deno.writeTextFile(
      path.join(review, "scripts", "sub", "nested.sh"),
      "#!/usr/bin/env bash\necho nested-v2\n",
    );
    const nestedDrift = await runVerifierSubprocess(review, primary, true, true);
    assertEquals(nestedDrift.code, 1);
    assertStringIncludes(nestedDrift.stderr, "scripts/sub/nested.sh");

    // 3. Restore nested.sh and change only scripts/prepush-helper.sh (reached via ../scripts).
    await Deno.writeTextFile(
      path.join(review, "scripts", "sub", "nested.sh"),
      "#!/usr/bin/env bash\necho nested-v1\n",
    );
    await Deno.writeTextFile(
      path.join(review, "scripts", "prepush-helper.sh"),
      "#!/usr/bin/env bash\necho prepush-v2\n",
    );
    const prepushDrift = await runVerifierSubprocess(review, primary, true, true);
    assertEquals(prepushDrift.code, 1);
    assertStringIncludes(prepushDrift.stderr, "scripts/prepush-helper.sh");
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("compareHookRuntimeDependencies distinguishes link dir and canonical readlink -f target dir for in-checkout symlinks", async () => {
  const temp = await Deno.makeTempDir({ prefix: "hook-runtime-deps-symlink-dirs-" });
  try {
    const primary = path.join(temp, "primary");
    const review = path.join(temp, "review");
    for (const root of [primary, review]) {
      await Deno.mkdir(path.join(root, "scripts", "implementation"), { recursive: true });
      await Deno.writeTextFile(
        path.join(root, "scripts", "implementation", "launcher.sh"),
        [
          "#!/usr/bin/env bash",
          'REAL_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"',
          'SELF_PATH="$(readlink -f "${BASH_SOURCE[0]}")"',
          'TWO_STEP_DIR="$(cd "$(dirname "$SELF_PATH")" && pwd)"',
          'LINK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
          '"$REAL_DIR/report.sh"',
          '"$TWO_STEP_DIR/two-step.sh"',
          '"$LINK_DIR/link-helper.sh"',
          "",
        ].join("\n"),
      );
      await Deno.chmod(path.join(root, "scripts", "implementation", "launcher.sh"), 0o755);
      await Deno.symlink(
        path.join("implementation", "launcher.sh"),
        path.join(root, "scripts", "agents.sh"),
      );
      await Deno.writeTextFile(
        path.join(root, "scripts", "implementation", "report.sh"),
        "#!/usr/bin/env bash\necho report-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "implementation", "report.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "implementation", "two-step.sh"),
        "#!/usr/bin/env bash\necho two-step-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "implementation", "two-step.sh"), 0o755);
      await Deno.writeTextFile(
        path.join(root, "scripts", "link-helper.sh"),
        "#!/usr/bin/env bash\necho link-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "link-helper.sh"), 0o755);
      // Place an unreferenced file with the link-helper's name in implementation/ to prove
      // plain BASH_SOURCE[0] resolves to the link directory rather than the canonical target dir.
      await Deno.writeTextFile(
        path.join(root, "scripts", "implementation", "link-helper.sh"),
        "#!/usr/bin/env bash\necho unused-v1\n",
      );
      await Deno.chmod(path.join(root, "scripts", "implementation", "link-helper.sh"), 0o755);
    }

    const matching = compareHookRuntimeDependencies(review, primary, {
      includeBin: true,
      includeGit: false,
    });
    assertEquals(matching.driftMessages, []);
    assert(matching.externalDeps.includes("scripts/implementation/report.sh"));
    assert(matching.externalDeps.includes("scripts/implementation/two-step.sh"));
    assert(matching.externalDeps.includes("scripts/link-helper.sh"));
    assert(!matching.externalDeps.includes("scripts/implementation/link-helper.sh"));
    assertEquals((await runVerifierSubprocess(review, primary, true, false)).code, 0);

    // 1. Editing only scripts/implementation/report.sh (canonical readlink -f target dir) reports drift.
    await Deno.writeTextFile(
      path.join(review, "scripts", "implementation", "report.sh"),
      "#!/usr/bin/env bash\necho report-v2\n",
    );
    const canonDrift = await runVerifierSubprocess(review, primary, true, false);
    assertEquals(canonDrift.code, 1);
    assertStringIncludes(canonDrift.stderr, "scripts/implementation/report.sh");

    // 2. Restore report.sh; editing only scripts/implementation/two-step.sh reports drift.
    await Deno.writeTextFile(
      path.join(review, "scripts", "implementation", "report.sh"),
      "#!/usr/bin/env bash\necho report-v1\n",
    );
    await Deno.writeTextFile(
      path.join(review, "scripts", "implementation", "two-step.sh"),
      "#!/usr/bin/env bash\necho two-step-v2\n",
    );
    const twoStepDrift = await runVerifierSubprocess(review, primary, true, false);
    assertEquals(twoStepDrift.code, 1);
    assertStringIncludes(twoStepDrift.stderr, "scripts/implementation/two-step.sh");

    // 3. Restore two-step.sh; editing only scripts/link-helper.sh (plain BASH_SOURCE[0] dir) reports drift.
    await Deno.writeTextFile(
      path.join(review, "scripts", "implementation", "two-step.sh"),
      "#!/usr/bin/env bash\necho two-step-v1\n",
    );
    await Deno.writeTextFile(
      path.join(review, "scripts", "link-helper.sh"),
      "#!/usr/bin/env bash\necho link-v2\n",
    );
    const linkDrift = await runVerifierSubprocess(review, primary, true, false);
    assertEquals(linkDrift.code, 1);
    assertStringIncludes(linkDrift.stderr, "scripts/link-helper.sh");

    // 4. Restore link-helper.sh; editing the unreferenced scripts/implementation/link-helper.sh stays clean.
    await Deno.writeTextFile(
      path.join(review, "scripts", "link-helper.sh"),
      "#!/usr/bin/env bash\necho link-v1\n",
    );
    await Deno.writeTextFile(
      path.join(review, "scripts", "implementation", "link-helper.sh"),
      "#!/usr/bin/env bash\necho unused-v2\n",
    );
    assertEquals((await runVerifierSubprocess(review, primary, true, false)).code, 0);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("compareHookRuntimeDependencies inspects interpreter heredocs while skipping data heredocs", async () => {
  const temp = await Deno.makeTempDir({ prefix: "hook-runtime-deps-heredoc-exec-" });
  try {
    const primary = path.join(temp, "primary");
    const review = path.join(temp, "review");

    const baseDenoJson = {
      tasks: {
        "design:check-copies": "deno run src/design-issue/cli.ts check-copies",
        "design:piped": "deno run src/design-issue/piped.ts",
        "docs:build": "deno doc src/design-issue/cli.ts",
      },
    };

    for (const root of [primary, review]) {
      await Deno.mkdir(path.join(root, "git-hooks"), { recursive: true });
      await Deno.mkdir(path.join(root, "src", "design-issue"), { recursive: true });
      await Deno.writeTextFile(
        path.join(root, "deno.json"),
        JSON.stringify(baseDenoJson, null, 2),
      );
      await Deno.writeTextFile(
        path.join(root, "git-hooks", "pre-push"),
        [
          "#!/usr/bin/env bash",
          'WJT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
          "cat <<'HELP'",
          '  "$DENO_BIN" task --config "$WJT_ROOT/deno.json" docs:build',
          "HELP",
          "bash <<'EOF'",
          '"$DENO_BIN" task --config "$WJT_ROOT/deno.json" design:check-copies',
          "EOF",
          "cat <<'PIPE' | bash",
          '"$DENO_BIN" task --config "$WJT_ROOT/deno.json" design:piped',
          "PIPE",
          "",
        ].join("\n"),
      );
      await Deno.writeTextFile(
        path.join(root, "src", "design-issue", "cli.ts"),
        "export const cli = true;\n",
      );
      await Deno.writeTextFile(
        path.join(root, "src", "design-issue", "piped.ts"),
        "export const piped = true;\n",
      );
    }

    // 1. Editing only the task mentioned in the data heredoc (`docs:build`) must pass (exit 0).
    await Deno.writeTextFile(
      path.join(review, "deno.json"),
      JSON.stringify(
        {
          tasks: {
            ...baseDenoJson.tasks,
            "docs:build": "deno doc --html src/design-issue/cli.ts",
          },
        },
        null,
        2,
      ),
    );
    const dataOnly = compareHookRuntimeDependencies(review, primary, {
      includeBin: false,
      includeGit: true,
    });
    assertEquals(dataOnly.driftMessages, []);
    assertEquals(dataOnly.reachableTasks, ["design:check-copies", "design:piped"]);
    assertEquals((await runVerifierSubprocess(review, primary, false, true)).code, 0);

    // 2. Editing only the task executed inside `bash <<'EOF'` must report drift (exit 1).
    await Deno.writeTextFile(
      path.join(review, "deno.json"),
      JSON.stringify(
        {
          tasks: {
            ...baseDenoJson.tasks,
            "design:check-copies": "deno run --allow-read src/design-issue/cli.ts check-copies",
          },
        },
        null,
        2,
      ),
    );
    const bashHeredocDrift = await runVerifierSubprocess(review, primary, false, true);
    assertEquals(bashHeredocDrift.code, 1);
    assertStringIncludes(bashHeredocDrift.stderr, 'deno.json task "design:check-copies"');

    // 3. Editing only the task executed inside `cat <<'PIPE' | bash` must report drift (exit 1).
    await Deno.writeTextFile(
      path.join(review, "deno.json"),
      JSON.stringify(
        {
          tasks: {
            ...baseDenoJson.tasks,
            "design:piped": "deno run --allow-env src/design-issue/piped.ts",
          },
        },
        null,
        2,
      ),
    );
    const pipedHeredocDrift = await runVerifierSubprocess(review, primary, false, true);
    assertEquals(pipedHeredocDrift.code, 1);
    assertStringIncludes(pipedHeredocDrift.stderr, 'deno.json task "design:piped"');
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});
