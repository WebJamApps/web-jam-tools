import { assertStringIncludes } from "@std/assert";

Deno.test("test-file exceptions and CI version check remain bounded", async () => {
  const text = await Deno.readTextFile("skills/pr-review/SKILL.md");
  for (
    const value of [
      "Test-file raw `any` and leftover debug output are Suggestions",
      "`*.test.*`",
      "`*.spec.*`",
      "`test/`",
      "`tests/`",
      "`__tests__/`",
      "`__mocks__/`",
      "`e2e/`",
      "do not apply the exception",
      "A second version bump without a",
      "web-jam-tools` has no per-PR `deno.json` version bump",
      "version-bump-only failure or unresolved version check is a Suggestion",
    ]
  ) assertStringIncludes(text, value);
});
