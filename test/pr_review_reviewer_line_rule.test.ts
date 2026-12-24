import { assert, assertStringIncludes } from "@std/assert";
import { runFormGuards } from "../scripts/gh-write/guard.ts";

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

Deno.test("compact initial template passes the guarded review form", async () => {
  const text = await Deno.readTextFile("skills/pr-review/SKILL.md");
  const template = text.match(/```md\n([\s\S]*?)\n```/)?.[1];
  assert(template, "initial template is missing");
  const body = template.replace("<tool> — <model>", "Codex — GPT-6.1 Terra");
  const result = runFormGuards(body, { requireReviewHeader: true, requireReviewerLine: true });
  assert(result.ok, JSON.stringify(result));
});
