import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import * as path from "@std/path";
import {
  CheckoutBoundaryError,
  compareHookRuntimeDependencies,
  discoverRuntimeDependencies,
  resolveCheckedFile,
} from "../scripts/check-hook-runtime-deps.ts";

const REPO_ROOT = path.resolve(path.fromFileUrl(new URL("..", import.meta.url)));

Deno.test("discoverRuntimeDependencies resolves git-hooks/pre-push configured-Deno task entry point", () => {
  const deps = discoverRuntimeDependencies(REPO_ROOT, {
    includeBin: true,
    includeGit: true,
  });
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
