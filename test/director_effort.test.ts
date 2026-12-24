import { assertEquals, assertRejects } from "@std/assert";
import { chooseEffort, codexEfforts } from "../src/director/effort.ts";
import { join } from "@std/path";

Deno.test("automatic effort distinguishes sensitivity and repeated defects from new findings", () => {
  const supported = ["high", "xhigh"];
  for (
    const [context, expected] of [["ordinary", "high"], ["sensitive", "xhigh"], [
      "repeated-defect",
      "xhigh",
    ], ["new-finding", "high"]] as const
  ) {
    const result = chooseEffort({ context, supported });
    assertEquals("effort" in result ? result.effort : "error", expected);
  }
  assertEquals(
    chooseEffort({ context: "sensitive", supported: ["high"], supportedDefault: "high" }),
    { effort: "high", reason: "xhigh is unavailable; using the verified provider default" },
  );
  assertEquals(
    "error" in chooseEffort({ context: "ordinary", supported: ["high"], explicit: "xhigh" }),
    true,
  );
  assertEquals(chooseEffort({ context: "sensitive", supported, explicit: "high" }), {
    effort: "high",
    reason: "Explicit operator selection",
  });
});

Deno.test("Codex effort support is read from one unambiguous local model entry", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-models-" });
  try {
    const path = join(root, "models_cache.json");
    const model = {
      slug: "gpt-6.1-terra",
      supported_reasoning_levels: [{ effort: "high" }, { effort: "xhigh" }],
    };
    await Deno.writeTextFile(path, JSON.stringify({ models: [model] }));
    assertEquals(await codexEfforts(model.slug, root), ["high", "xhigh"]);
    const held = { ...model, slug: "gpt-6.2-sol" };
    await Deno.writeTextFile(path, JSON.stringify({ models: [held] }));
    await assertRejects(() => codexEfforts(held.slug, root), Error, "unavailable");
    await Deno.writeTextFile(path, JSON.stringify({ models: [model, model] }));
    await assertRejects(() => codexEfforts(model.slug, root));
    await assertRejects(() => codexEfforts("unknown", root));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
