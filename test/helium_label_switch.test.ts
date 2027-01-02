// The Helium switch rehearsed on two staged installations that read one design file, as the real ones
// do (tier-order design, "Replacing the Hydrogen label"). Nothing live is read or changed.
import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { INSTALLED_TIER_ORDER } from "./support/model_label_cases.ts";
import { REPO, type StagedRun, withStagedList } from "./support/staged_labels.ts";

/** Ask the installation's own code to review past Hydrogen work and new Helium work. */
const PROBE =
  `import { readReviewRanks, reviewerEligible } from "./src/director/reviewer_eligibility.ts";
const ranks = await readReviewRanks();
console.log(JSON.stringify([
  reviewerEligible("gemini-4-hydrogen-high", "Astra", [], ranks),
  reviewerEligible("gemini-4-hydrogen-high", "Helium", [], ranks),
  reviewerEligible("gemini-helium-high", "claude-sonnet-5-6", [], ranks),
  reviewerEligible("gemini-helium-high", "gpt-6.1-terra", [], ranks),
]));`;
const EXPECTED = [true, true, true, false];

Deno.test("old and new installations agree once the rank line changes, and a bad file stops both", () =>
  withStagedList([], (oldRun, oldRoot) =>
    withStagedList(["Hydrogen"], async (newRun, newRoot) => {
      const home = join(oldRoot, "home");
      for (const root of [oldRoot, newRoot]) {
        await Deno.mkdir(join(root, "publications"), { recursive: true });
        await Deno.writeTextFile(join(root, "probe.ts"), PROBE);
      }
      const cache = Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno");
      const ask = async (run: StagedRun) => {
        const env = { HOME: home, DENO_DIR: cache };
        const result = await run("deno", ["run", "-A", "probe.ts"], env);
        return result.code === 0 ? JSON.parse(result.stdout) : result.stderr;
      };
      const install = async (line: string) => {
        for (const root of [oldRoot, newRoot]) {
          await Deno.writeTextFile(join(root, "publications", "model-tier-order-1.32.0.md"), line);
        }
        return await Promise.all([oldRun, newRun].map(ask));
      };
      const helium = INSTALLED_TIER_ORDER.replace("Hydrogen", "Helium");

      const [previous, early] = await install(INSTALLED_TIER_ORDER);
      assertEquals(previous, EXPECTED);
      assertStringIncludes(early, "The model tier order is ambiguous");
      assertEquals(await install(helium), [EXPECTED, EXPECTED]);
      for (const result of await install(helium.replace(" = Carbon", ""))) {
        assertStringIncludes(result, "The model tier order is incomplete");
      }
      assertEquals(await install(helium), [EXPECTED, EXPECTED]);
    })));

Deno.test("dropping Hydrogen from the label schema regenerates exactly the staged list", () =>
  withStagedList([], async (run, root) => {
    const schema = await Deno.readTextFile(join(REPO, "skills/fix-labels/labels.yaml"));
    const entry = /^ {2}- name: Hydrogen\n(?: {4}.*\n)+/m;
    assertEquals(entry.test(schema), true);
    await Deno.writeTextFile(
      join(root, "skills/fix-labels/labels.yaml"),
      schema.replace(entry, ""),
    );
    const list = join(root, "skills/fix-labels/model-labels.json");
    const before: string[] = JSON.parse(await Deno.readTextFile(list)).modelLabels;
    const made = await run("deno", ["run", "-A", "src/fix-labels/generate-model-labels.ts"]);
    assertEquals(made.code, 0, made.stderr);
    assertEquals(
      JSON.parse(await Deno.readTextFile(list)).modelLabels,
      before.filter((label) => label !== "Hydrogen"),
    );
  }));
