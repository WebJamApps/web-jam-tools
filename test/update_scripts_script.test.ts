// update_scripts_script.test.ts
//
// Exercises scripts/update-scripts.sh against a sandbox: a bare "origin" whose
// dev branch carries a stub scripts/install-hooks.sh, plus a clone of it. The
// real update-scripts.sh is run from an unrelated cwd to prove it works from any
// directory. The real ~/.claude and the real clone are never touched.
//
// The agy config step runs against a temporary HOME, with either a stub
// install-agy-config.sh or a copy of the real one. Config values are synthetic.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const UPDATE_SCRIPT = `${REPO_ROOT}scripts/update-scripts.sh`;

async function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
) {
  const out = await new Deno.Command(cmd, {
    args,
    cwd: opts.cwd,
    stdout: "piped",
    stderr: "piped",
    env: { ...Deno.env.toObject(), ...opts.env },
  }).output();
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await run("git", args, { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

interface Sandbox {
  root: string;
  origin: string;
  seed: string;
  clone: string;
  elsewhere: string;
  marker: string;
  log: string;
  home: string;
}

// How the sandbox's scripts/install-agy-config.sh behaves: a stub that logs and
// exits with the given status, or a copy of the real installer.
type AgyInstaller = { stubExit: number } | "real";

const SYNTHETIC_CONFIG = JSON.stringify(
  { mcpServers: { github: { command: "bash", args: ["-c", 'exec "$HOME/bin/server" stdio'] } } },
  null,
  2,
) + "\n";

async function makeSandbox(
  opts: { agy?: AgyInstaller; hooksExit?: number } = {},
): Promise<Sandbox> {
  const agy = opts.agy ?? { stubExit: 0 };
  const root = await Deno.makeTempDir({ prefix: "update-scripts-" });
  const origin = `${root}/origin.git`;
  const seed = `${root}/seed`;
  const clone = `${root}/clone`;
  const elsewhere = `${root}/elsewhere`;
  const home = `${root}/home`;
  await Deno.mkdir(elsewhere);
  await Deno.mkdir(home);
  await git(root, "init", "--bare", "-b", "dev", origin);
  await git(root, "init", "-b", "dev", seed);
  await git(seed, "config", "user.name", "Test");
  await git(seed, "config", "user.email", "test@example.com");
  await Deno.mkdir(`${seed}/scripts`);
  await Deno.writeTextFile(
    `${seed}/scripts/install-hooks.sh`,
    '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$UPDATE_HOOKS_MARKER"\n' +
      `echo "hooks $*" >> "$UPDATE_ORDER_LOG"\nexit ${opts.hooksExit ?? 0}\n`,
  );
  if (agy === "real") {
    await Deno.copyFile(
      `${REPO_ROOT}scripts/install-agy-config.sh`,
      `${seed}/scripts/install-agy-config.sh`,
    );
    await Deno.mkdir(`${seed}/hooks/lib`, { recursive: true });
    await Deno.copyFile(
      `${REPO_ROOT}hooks/lib/detect_credential_literal.ts`,
      `${seed}/hooks/lib/detect_credential_literal.ts`,
    );
    await Deno.mkdir(`${seed}/agy/config`, { recursive: true });
    await Deno.writeTextFile(`${seed}/agy/config/mcp_config.json`, SYNTHETIC_CONFIG);
  } else {
    await Deno.writeTextFile(
      `${seed}/scripts/install-agy-config.sh`,
      `#!/usr/bin/env bash\necho "agy $*" >> "$UPDATE_ORDER_LOG"\n` +
        `echo "stub agy installer ran"\nexit ${agy.stubExit}\n`,
    );
  }
  await git(seed, "add", ".");
  await git(seed, "commit", "-m", "initial");
  await git(seed, "remote", "add", "origin", origin);
  await git(seed, "push", "origin", "dev");
  await git(root, "clone", "-b", "dev", origin, clone);
  await git(clone, "config", "user.name", "Test");
  await git(clone, "config", "user.email", "test@example.com");
  return {
    root,
    origin,
    seed,
    clone,
    elsewhere,
    marker: `${root}/marker.txt`,
    log: `${root}/order.log`,
    home,
  };
}

function runUpdate(sb: Sandbox, args: string[] = []) {
  return run("bash", [UPDATE_SCRIPT, ...args], {
    cwd: sb.elsewhere,
    env: {
      WJT_REPO_DIR: sb.clone,
      UPDATE_HOOKS_MARKER: sb.marker,
      UPDATE_ORDER_LOG: sb.log,
      HOME: sb.home,
      // run() merges the ambient environment; blank these so a developer's own overrides
      // can never redirect the real installer away from the sandbox.
      AGY_MCP_CONFIG_PATH: "",
      AGY_MCP_SRC_CONFIG: "",
      DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
    },
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

function agyLink(sb: Sandbox): string {
  return `${sb.home}/.gemini/config/mcp_config.json`;
}

function warnings(stderr: string): string[] {
  return stderr.split("\n").filter((line) => line.startsWith("warning:"));
}

async function order(sb: Sandbox): Promise<string[]> {
  return (await Deno.readTextFile(sb.log)).split("\n").map((line) => line.trim()).filter(Boolean);
}

function backups(sb: Sandbox): string[] {
  return [...Deno.readDirSync(`${sb.home}/.gemini/config`)]
    .map((e) => e.name)
    .filter((name) => name.startsWith("mcp_config.json.bak-"));
}

Deno.test("update-scripts.sh refuses when the clone is not on dev", async () => {
  const sb = await makeSandbox();
  try {
    await git(sb.clone, "checkout", "-b", "feature/x");
    const before = await git(sb.clone, "rev-parse", "HEAD");

    const r = await runUpdate(sb, ["--check"]);

    assertEquals(r.code, 1, r.stderr);
    assertStringIncludes(r.stderr, "feature/x");
    assert(!(await exists(sb.marker)), "install-hooks.sh must not run");
    assert(!(await exists(sb.log)), "neither installer may run");
    assertEquals(await git(sb.clone, "rev-parse", "HEAD"), before);
    assertEquals(await git(sb.clone, "symbolic-ref", "--short", "HEAD"), "feature/x");
  } finally {
    await Deno.remove(sb.root, { recursive: true });
  }
});

Deno.test("update-scripts.sh pulls dev and passes args to install-hooks.sh from any cwd", async () => {
  const sb = await makeSandbox();
  try {
    await Deno.writeTextFile(`${sb.seed}/newer.txt`, "newer\n");
    await git(sb.seed, "add", ".");
    await git(sb.seed, "commit", "-m", "newer");
    await git(sb.seed, "push", "origin", "dev");
    const originHead = await git(sb.seed, "rev-parse", "HEAD");
    assert((await git(sb.clone, "rev-parse", "HEAD")) !== originHead);

    const r = await runUpdate(sb, ["--check"]);

    assertEquals(r.code, 0, r.stderr);
    assertEquals(await git(sb.clone, "rev-parse", "HEAD"), originHead);
    assertEquals((await Deno.readTextFile(sb.marker)).trim(), "--check");
  } finally {
    await Deno.remove(sb.root, { recursive: true });
  }
});

Deno.test("update-scripts.sh runs the agy config installer after the hook installer", async () => {
  const sb = await makeSandbox();
  try {
    const r = await runUpdate(sb);

    assertEquals(r.code, 0, r.stderr);
    assertEquals(await order(sb), ["hooks", "agy"]);
    assertEquals(warnings(r.stderr), []);
  } finally {
    await Deno.remove(sb.root, { recursive: true });
  }
});

Deno.test("update-scripts.sh --check runs the agy config installer read-only", async () => {
  const sb = await makeSandbox();
  try {
    const r = await runUpdate(sb, ["--check"]);

    assertEquals(r.code, 0, r.stderr);
    assertEquals(await order(sb), ["hooks --check", "agy --check"]);
  } finally {
    await Deno.remove(sb.root, { recursive: true });
  }
});

Deno.test("update-scripts.sh links a missing agy config to the clone's copy", async () => {
  const sb = await makeSandbox({ agy: "real" });
  try {
    const r = await runUpdate(sb);

    assertEquals(r.code, 0, r.stderr);
    assertEquals(
      await Deno.realPath(agyLink(sb)),
      await Deno.realPath(`${sb.clone}/agy/config/mcp_config.json`),
    );
    assertEquals(warnings(r.stderr), []);
  } finally {
    await Deno.remove(sb.root, { recursive: true });
  }
});

Deno.test("update-scripts.sh leaves a correct agy config link alone", async () => {
  const sb = await makeSandbox({ agy: "real" });
  try {
    await Deno.mkdir(`${sb.home}/.gemini/config`, { recursive: true });
    const target = `${sb.clone}/agy/config/mcp_config.json`;
    await Deno.symlink(target, agyLink(sb));

    const r = await runUpdate(sb);

    assertEquals(r.code, 0, r.stderr);
    assertStringIncludes(r.stdout, "ok (already linked)");
    assertEquals(await Deno.readLink(agyLink(sb)), target);
    assertEquals(backups(sb), []);
  } finally {
    await Deno.remove(sb.root, { recursive: true });
  }
});

Deno.test("update-scripts.sh backs up a real agy config file and replaces it with the link", async () => {
  const sb = await makeSandbox({ agy: "real" });
  try {
    await Deno.mkdir(`${sb.home}/.gemini/config`, { recursive: true });
    await Deno.writeTextFile(agyLink(sb), SYNTHETIC_CONFIG);

    const r = await runUpdate(sb);

    assertEquals(r.code, 0, r.stderr);
    assert((await Deno.lstat(agyLink(sb))).isSymlink, "the real file must be replaced by a link");
    assertEquals(
      await Deno.realPath(agyLink(sb)),
      await Deno.realPath(`${sb.clone}/agy/config/mcp_config.json`),
    );
    const saved = backups(sb);
    assertEquals(saved.length, 1);
    assertEquals(
      await Deno.readTextFile(`${sb.home}/.gemini/config/${saved[0]}`),
      SYNTHETIC_CONFIG,
    );
  } finally {
    await Deno.remove(sb.root, { recursive: true });
  }
});

Deno.test("update-scripts.sh prints one warning when the agy config installer fails and still exits 0", async () => {
  const sb = await makeSandbox({ agy: { stubExit: 4 } });
  try {
    const r = await runUpdate(sb);

    assertEquals(r.code, 0, r.stderr);
    const w = warnings(r.stderr);
    assertEquals(w.length, 1, r.stderr);
    assertStringIncludes(w[0], "install-agy-config.sh exited 4");
  } finally {
    await Deno.remove(sb.root, { recursive: true });
  }
});

Deno.test("update-scripts.sh keeps install-hooks.sh's failing exit status and still runs the agy config installer", async () => {
  const sb = await makeSandbox({ hooksExit: 3 });
  try {
    const r = await runUpdate(sb);

    assertEquals(r.code, 3, r.stderr);
    assertEquals(await order(sb), ["hooks", "agy"]);
  } finally {
    await Deno.remove(sb.root, { recursive: true });
  }
});
