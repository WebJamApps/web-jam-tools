// fix_labels_generate_model_labels.test.ts — web-jam-tools#265 CI fix
//
// Unit tests for src/fix-labels/generate-model-labels.ts's generate()
// function, using temp schema/output files so nothing touches the real
// skills/fix-labels/model-labels.json.

import { assertEquals, assertRejects } from "@std/assert";
import { generate, generatePersonnelLabels } from "../src/fix-labels/generate-model-labels.ts";

const SCHEMA_YAML = `
repoClasses:
  frontend:
    - RepoA
  other:
    - RepoB
labels:
  - name: Zeta
    hex: "111111"
    repos: all
    modelTier: true
  - name: Alpha
    hex: "222222"
    repos: all
    modelTier: true
  - name: Tim
    hex: "795548"
    repos: all
    personnel: true
  - name: Andrew
    hex: "795548"
    repos: all
    personnel: true
  - name: NotAModel
    hex: "333333"
    repos: all
keep: {}
`;

const REVERSED_SCHEMA_YAML = `
repoClasses:
  frontend:
    - RepoA
  other:
    - RepoB
labels:
  - name: NotAModel
    hex: "333333"
    repos: all
  - name: Andrew
    hex: "795548"
    repos: all
    personnel: true
  - name: Tim
    hex: "795548"
    repos: all
    personnel: true
  - name: Alpha
    hex: "222222"
    repos: all
    modelTier: true
  - name: Zeta
    hex: "111111"
    repos: all
    modelTier: true
keep: {}
`;

async function withTempPaths(
  fn: (schemaPath: string, outputPath: string) => Promise<void>,
  yaml: string = SCHEMA_YAML,
): Promise<void> {
  const schemaPath = await Deno.makeTempFile({ suffix: ".yaml" });
  const outputPath = await Deno.makeTempFile({ suffix: ".json" });
  try {
    await Deno.writeTextFile(schemaPath, yaml);
    await fn(schemaPath, outputPath);
  } finally {
    await Deno.remove(schemaPath);
    await Deno.remove(outputPath);
  }
}

Deno.test("generate: writes a sorted modelLabels JSON array and returns it", async () => {
  await withTempPaths(async (schemaPath, outputPath) => {
    const result = await generate(schemaPath, outputPath);
    assertEquals(result, ["Alpha", "Zeta"]);

    const written = JSON.parse(await Deno.readTextFile(outputPath));
    assertEquals(written, { modelLabels: ["Alpha", "Zeta"] });
  });
});

Deno.test("generate: excludes entries without modelTier: true", async () => {
  await withTempPaths(async (schemaPath, outputPath) => {
    const result = await generate(schemaPath, outputPath);
    assertEquals(result.includes("NotAModel"), false);
    assertEquals(result.includes("Tim"), false);
  });
});

Deno.test("generatePersonnelLabels: writes a sorted personnelLabels JSON array and excludes non-personnel entries", async () => {
  await withTempPaths(async (schemaPath, outputPath) => {
    const result = await generatePersonnelLabels(schemaPath, outputPath);
    assertEquals(result, ["Andrew", "Tim"]);

    const written = JSON.parse(await Deno.readTextFile(outputPath));
    assertEquals(written, { personnelLabels: ["Andrew", "Tim"] });
  });
});

Deno.test("generate and generatePersonnelLabels: deterministic byte-for-byte output independent of entry order", async () => {
  const out1 = await Deno.makeTempFile({ suffix: ".json" });
  const out2 = await Deno.makeTempFile({ suffix: ".json" });
  const outRev = await Deno.makeTempFile({ suffix: ".json" });
  const schemaA = await Deno.makeTempFile({ suffix: ".yaml" });
  const schemaB = await Deno.makeTempFile({ suffix: ".yaml" });
  try {
    await Deno.writeTextFile(schemaA, SCHEMA_YAML);
    await Deno.writeTextFile(schemaB, REVERSED_SCHEMA_YAML);

    await generate(schemaA, out1);
    await generate(schemaA, out2);
    await generate(schemaB, outRev);
    const m1 = await Deno.readFile(out1);
    assertEquals(m1, await Deno.readFile(out2));
    assertEquals(m1, await Deno.readFile(outRev));

    await generatePersonnelLabels(schemaA, out1);
    await generatePersonnelLabels(schemaA, out2);
    await generatePersonnelLabels(schemaB, outRev);
    const p1 = await Deno.readFile(out1);
    assertEquals(p1, await Deno.readFile(out2));
    assertEquals(p1, await Deno.readFile(outRev));
  } finally {
    await Promise.all([
      Deno.remove(out1),
      Deno.remove(out2),
      Deno.remove(outRev),
      Deno.remove(schemaA),
      Deno.remove(schemaB),
    ]);
  }
});

Deno.test("generatePersonnelLabels: refuses unreadable schema without writing output", async () => {
  const outputPath = await Deno.makeTempFile({ suffix: ".json" });
  try {
    await Deno.writeTextFile(outputPath, "sentinel");
    await assertRejects(() => generatePersonnelLabels("/nonexistent/labels.yaml", outputPath));
    assertEquals(await Deno.readTextFile(outputPath), "sentinel");
  } finally {
    await Deno.remove(outputPath);
  }
});
