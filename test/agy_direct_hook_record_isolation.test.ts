import { assertEquals, assertMatch, assertRejects } from "@std/assert";

const targetedCases: ReadonlyArray<readonly [file: string, filter: string]> = [
  [
    "test/backend_mutation_guard.test.ts",
    "shared script selection reaches backend guard on Claude, agy and Codex",
  ],
  [
    "test/block_private_folder_read_hook.test.ts",
    "the private-folder guard inspects hook verification on all three surfaces",
  ],
  [
    "test/block_production_media_change_hook.test.ts",
    "the production-media guard inspects hook verification on all three surfaces",
  ],
  ["test/block_secret_dumps_hook.test.ts", "cp .env <dest> is allowed"],
  [
    "test/block_agy_gmail_send_delete_hook.test.ts",
    "Gmail fence: shell entry point classifies literal fixtures and denies unreadable input",
  ],
  ["test/block_agy_gmail_send_delete_hook.test.ts", "Gmail fence: shim preserves"],
  [
    "test/agy_model_guard_hook.test.ts",
    "agy-native model guard: an approved modelName driven through the shim yields decision:allow",
  ],
];

Deno.test("direct hook tests leave an inherited recording sentinel unchanged", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const record = `${dir}/record.jsonl`;
    const identityDir = `${record}.identities`;
    const sentinel = new TextEncoder().encode("sentinel\n");
    await Deno.writeFile(record, sentinel);
    for (const [file, filter] of targetedCases) {
      const result = await new Deno.Command(Deno.execPath(), {
        args: ["test", "--no-check", "--no-prompt", "-A", "--filter", filter, file],
        env: { AGY_HOOK_RECORD_PATH: record },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
      // `deno test --filter` exits 0 when the name matches nothing, so a renamed test would
      // leave its case running nothing; require at least one passing test.
      assertMatch(
        new TextDecoder().decode(result.stdout),
        /\b[1-9]\d* passed\b/,
        `filter ${JSON.stringify(filter)} in ${file} matched no test`,
      );
      assertEquals(await Deno.readFile(record), sentinel);
      await assertRejects(
        () => Deno.lstat(identityDir),
        Deno.errors.NotFound,
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
