import { assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";

const generator = fromFileUrl(new URL("../scripts/audit/gen-npm-manifest.ts", import.meta.url));

Deno.test("audit uses the locked release of a transitive override and refuses ambiguity", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "deno.lock");
    const generate = async (versions: string[]) => {
      await Deno.writeTextFile(
        path,
        JSON.stringify({
          specifiers: { "npm:parent@^1": "1.2.3" },
          workspace: { packageJson: { overrides: { child: "^2.0.0" } } },
          npm: Object.fromEntries(versions.map((version) => [`child@${version}`, {}])),
        }),
      );
      return await new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-read", "--allow-write", generator, path, dir],
      }).output();
    };
    assertEquals((await generate(["2.1.0"])).code, 0);
    const manifest = JSON.parse(await Deno.readTextFile(join(dir, "package.json")));
    assertEquals(manifest.dependencies, { parent: "1.2.3" });
    assertEquals(manifest.overrides, { child: "2.1.0" });
    for (const versions of [[], ["2.1.0", "2.2.0"]]) {
      const result = await generate(versions);
      assertEquals(result.success, false);
      assertStringIncludes(new TextDecoder().decode(result.stderr), "single locked version");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
