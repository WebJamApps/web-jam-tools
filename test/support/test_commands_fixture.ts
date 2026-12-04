// The repositories' files on `dev` for "Test commands an issue names" (web-jam-tools#2001), as
// "Appendix D — Case Lists" sets them out, and a `gh api` stub that serves them.

import type { CommandResult, CommandRunner } from "../../src/shared/repos.ts";

export type Stub = Record<string, unknown | { error: string }>;

const LOCK_BACK = {
  lockfileVersion: 3,
  packages: {
    "": { name: "web-jam-back" },
    "node_modules/vitest": { bin: { vitest: "vitest.mjs" } },
    "node_modules/typescript": { bin: { tsc: "bin/tsc", tsserver: "bin/tsserver" } },
    "node_modules/eslint": { bin: "bin/eslint.js" },
    "node_modules/vitest/node_modules/nested": { bin: { mocha: "nested.js" } },
  },
};

/** The repositories' files on `dev`, exactly as the Appendix D list sets them out. */
export function appendixFiles(): Stub {
  return {
    "web-jam-back/package.json": {
      scripts: {
        test: "vitest",
        "test:unit": "vitest",
        "test:lint": "eslint",
        "lint:openapi": "x",
      },
    },
    "web-jam-back/package-lock.json": LOCK_BACK,
    "JaMmusic/package.json": {
      scripts: { test: "vitest", "test:e2e": "pw", "test:lint": "eslint" },
    },
    "JaMmusic/package-lock.json": {
      lockfileVersion: 3,
      packages: {
        "node_modules/vite": { bin: { vite: "bin/vite.js" } },
        "node_modules/vitest": { bin: { vitest: "vitest.mjs" } },
        "node_modules/playwright": { bin: { playwright: "cli.js" } },
      },
    },
    "web-jam-tools/deno.json": {
      tasks: { test: "x", check: "x", "install-skills": "x", "design:lint-runbook": "x" },
    },
  };
}

/** The answer to `gh api repos/WebJamApps/<repo>/branches/dev --jq .name`: the branch reads unless
 * `files` holds `<repo>/branches/dev` as `{ error }`. Undefined for any other call. */
function devBranchAnswer(args: string[], files: Stub): CommandResult | undefined {
  const match = args[1]?.match(/^repos\/WebJamApps\/([^/]+)\/branches\/dev$/);
  if (args[0] !== "api" || !match) return undefined;
  const value = files[`${match[1]}/branches/dev`];
  if (value && typeof value === "object" && "error" in value) {
    return { code: 1, stdout: "", stderr: String(value.error) };
  }
  return { code: 0, stdout: "dev\n", stderr: "" };
}

/** A `gh api repos/WebJamApps/<repo>/contents/<file>?ref=dev` stub over `files`; any other file
 * answers as GitHub does for a file that does not exist, and each repository's `dev` branch reads
 * unless `files` says otherwise. Records every call. */
export function stubGh(files: Stub, calls: string[][] = []): CommandRunner {
  return (args: string[]): Promise<CommandResult> => {
    calls.push(args);
    const branch = devBranchAnswer(args, files);
    if (branch) return Promise.resolve(branch);
    const match = args[1]?.match(/^repos\/WebJamApps\/([^/]+)\/contents\/(.+)\?ref=dev$/);
    if (args[0] !== "api" || !match) {
      return Promise.resolve({
        code: 1,
        stdout: "",
        stderr: `unexpected gh call: ${args.join(" ")}`,
      });
    }
    const value = files[`${match[1]}/${match[2]}`];
    if (value === undefined) {
      return Promise.resolve({ code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
    }
    if (typeof value === "string") return Promise.resolve({ code: 0, stdout: value, stderr: "" });
    if (value && typeof value === "object" && "error" in value) {
      return Promise.resolve({ code: 1, stdout: "", stderr: String(value.error) });
    }
    return Promise.resolve({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  };
}

/** For callers' existing tests: answers the test-command check's read-only
 * `gh api repos/WebJamApps/<repo>/contents/<file>?ref=dev` and `.../branches/dev` calls (web-jam-tools#2001) from the
 * Appendix D files, with web-jam-tools' real `deno.json` from this checkout. Returns undefined for
 * every other command, so a stub handles those as it did before. */
export function repoFileAnswer(cmd: string[]): CommandResult | undefined {
  const args = cmd[0] === "gh" ? cmd.slice(1) : cmd;
  const branch = devBranchAnswer(args, {});
  if (branch) return branch;
  const match = args[1]?.match(/^repos\/WebJamApps\/([^/]+)\/contents\/(.+)\?ref=dev$/);
  if (args[0] !== "api" || !match) return undefined;
  const files: Stub = {
    ...appendixFiles(),
    "web-jam-tools/deno.json": Deno.readTextFileSync(new URL("../../deno.json", import.meta.url)),
  };
  const value = files[`${match[1]}/${match[2]}`];
  if (value === undefined) return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
  return { code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" };
}

/** Wraps a stub `gh` runner (arguments after `gh`) so the test-command check's file reads are
 * answered by `repoFileAnswer` and never reach it. */
export function withRepoFiles(runner: CommandRunner): CommandRunner {
  return (args) => {
    const answer = repoFileAnswer(args);
    return answer ? Promise.resolve(answer) : runner(args);
  };
}
