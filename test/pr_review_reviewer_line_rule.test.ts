import { assert, assertStringIncludes } from "@std/assert";

Deno.test("initial template and follow-up require actual reviewer attribution", async () => {
  const text = await Deno.readTextFile("skills/pr-review/SKILL.md");
  const initial = text.slice(text.indexOf("### Step 3:"), text.indexOf("### Step 4:"));
  const follow = text.slice(text.indexOf("### Step 4:"));
  assertStringIncludes(initial, "🤖 Reviewed by <tool> — <model>");
  assertStringIncludes(initial, "naming the tool and model actually reviewing");
  assertStringIncludes(follow, "final actual reviewer line");
  assertStringIncludes(follow, "deno task post-pr-comment");
  assert(initial.indexOf("### 🔵 Nits") < initial.indexOf("🤖 Reviewed by <tool> — <model>"));
});
