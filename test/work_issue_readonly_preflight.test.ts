import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { reserveStandaloneClaim } from "../src/work-issue/claims.ts";

Deno.test("read-only preflight checks external status without creating work or authorizing a start", async () => {
  const root = await Deno.makeTempDir({ prefix: "work-preflight-" });
  try {
    const gh = join(root, "gh");
    await Deno.writeTextFile(
      gh,
      `#!/bin/sh
if [ "$1" = issue ]; then jq -n --arg body "$TEST_BODY" '{title:"Test",body:$body,comments:[]}'; exit 0; fi
if [ "$1" = api ]; then printf '%s' '[{"state":"open","number":2,"title":"Parent","repository":{"name":"example"}}]'; exit 0; fi
exit 1
`,
    );
    await Deno.chmod(gh, 0o700);
    const script = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
    const run = async (body: string, flags: string[]) => {
      const result = await new Deno.Command("bash", {
        args: [script, ...flags, "example#1"],
        env: {
          ...Deno.env.toObject(),
          PATH: `${root}:${Deno.env.get("PATH") ?? ""}`,
          AGY_WEBJAM_ROOT: root,
          TEST_BODY: body,
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      return {
        code: result.code,
        stdout: new TextDecoder().decode(result.stdout),
        stderr: new TextDecoder().decode(result.stderr),
      };
    };
    const safe = await run("Need the published function", ["--setup-only", "--validate-only"]);
    assertEquals(safe.code, 0);
    assertStringIncludes(safe.stdout, "READ_ONLY_PREFLIGHT_OK");
    const held = await run("DO NOT START until credentials arrive", [
      "--setup-only",
      "--validate-only",
    ]);
    assertEquals(held.code, 1);
    assertStringIncludes(held.stderr, "still contains a BLOCKED");
    const direct = await run("Need the published function", ["--setup-only"]);
    assertEquals(direct.code, 1);
    assertStringIncludes(direct.stderr, "OPEN native blocked_by dependency");
    const invalid = await run("Need the published function", ["--validate-only"]);
    assertEquals(invalid.code, 1);
    assertStringIncludes(invalid.stderr, "cannot launch work");
    assertEquals([...Deno.readDirSync(root)].map((entry) => entry.name), ["gh"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("legacy setup sees an existing standalone claim before model or branch writes", async () => {
  const root = await Deno.makeTempDir({ prefix: "legacy-claim-" });
  try {
    const home = join(root, "home");
    const webjam = join(root, "workspace");
    await Deno.mkdir(home);
    await Deno.mkdir(join(webjam, "example"), { recursive: true });
    const stateDir = join(home, ".local", "state", "web-jam-tools", "director");
    await reserveStandaloneClaim(
      stateDir,
      { repo: "WebJamApps/example", number: 1 },
      "WebJamApps/example",
      "fixture-session",
      "a".repeat(32),
      "gpt-6.3-astra",
      "Terra",
    );
    const gh = join(root, "gh");
    await Deno.writeTextFile(
      gh,
      `#!/bin/sh
if [ "$1" = issue ]; then printf '%s' '{"title":"Test","body":"Implement the task","comments":[]}'; exit 0; fi
if [ "$1" = api ]; then printf '%s' '[]'; exit 0; fi
exit 1
`,
    );
    await Deno.chmod(gh, 0o700);
    const script = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
    const result = await new Deno.Command("bash", {
      args: [script, "--setup-only", "example#1"],
      env: {
        ...Deno.env.toObject(),
        HOME: home,
        PATH: `${root}:${Deno.env.get("PATH") ?? ""}`,
        AGY_WEBJAM_ROOT: webjam,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 1);
    assertStringIncludes(new TextDecoder().decode(result.stderr), "existing standalone work claim");
    assertEquals([...Deno.readDirSync(join(webjam, "example"))], []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("assessed setup routes only a valid attempt to the shared supervisor", async () => {
  const root = await Deno.makeTempDir({ prefix: "assessment-route-" });
  try {
    const deno = join(root, "deno");
    const log = join(root, "args");
    await Deno.writeTextFile(deno, `#!/bin/sh\nprintf '%s\n' "$@" > "$TEST_ARGS"\n`);
    await Deno.chmod(deno, 0o700);
    const script = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
    const run = (flags: string[]) =>
      new Deno.Command("bash", {
        args: [script, ...flags, "example#1"],
        env: {
          ...Deno.env.toObject(),
          PATH: `${root}:${Deno.env.get("PATH") ?? ""}`,
          TEST_ARGS: log,
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
    const valid = await run([
      "--setup-only",
      "--assessment-id",
      "a".repeat(32),
      "--repo",
      "target",
    ]);
    assertEquals(valid.code, 0);
    const args = (await Deno.readTextFile(log)).trim().split("\n");
    assertEquals(args.slice(-5), [
      "setup",
      "WebJamApps/example#1",
      "WebJamApps/target",
      "--assessment-id",
      "a".repeat(32),
    ]);
    const before = await Deno.readTextFile(log);
    assertEquals((await run(["--headless", "--assessment-id", "a".repeat(32)])).code, 1);
    assertEquals((await run(["--setup-only", "--assessment-id", "../bad"])).code, 1);
    assertEquals(await Deno.readTextFile(log), before);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
