import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";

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
