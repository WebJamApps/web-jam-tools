import { assert, assertStringIncludes } from "@std/assert";

Deno.test("review template distinguishes body prose nits and empty sections", async () => {
  const text = await Deno.readTextFile("skills/pr-review/SKILL.md");
  for (
    const value of [
      "Body prose defects are Nits",
      "### 🔵 Nits",
      "### Nits",
      "✅ None",
      "no checklist, Nits, or repeated findings",
    ]
  ) assertStringIncludes(text, value);
  assert(text.indexOf("### 🟡 Suggestions") < text.indexOf("### 🔵 Nits"));
});
