// generate-model-labels.ts — web-jam-tools#265 CI fix, web-jam-tools#2346
//
// Regenerates committed JSON sidecars from skills/fix-labels/labels.yaml:
//   - skills/fix-labels/model-labels.json (`modelTier: true`, sorted)
//   - skills/fix-labels/personnel-labels.json (`personnel: true`, sorted)
// hooks/require-model-label-on-issue-create.sh reads the JSON sidecars with
// stdlib `json` instead of parsing labels.yaml itself, because the CircleCI
// image has no PyYAML and the hook must not depend on it.
//
// labels.yaml stays the single hand-edited source of truth; this script and
// test/fix_labels_model_labels_parity.test.ts exist so the sidecars can never
// silently drift from it — the test fails CI if someone edits labels.yaml's
// modelTier or personnel entries without re-running the matching generator.
//
// Run:
//   deno task fix-labels:generate-model-labels
//   deno task fix-labels:generate-personnel-labels

import {
  computeModelLabels,
  computePersonnelLabels,
  DEFAULT_SCHEMA_PATH,
  loadSchema,
} from "./diff.ts";

export const DEFAULT_OUTPUT_PATH =
  new URL("../../skills/fix-labels/model-labels.json", import.meta.url).pathname;

export const DEFAULT_PERSONNEL_OUTPUT_PATH =
  new URL("../../skills/fix-labels/personnel-labels.json", import.meta.url).pathname;

export async function generate(
  schemaPath: string = DEFAULT_SCHEMA_PATH,
  outputPath: string = DEFAULT_OUTPUT_PATH,
): Promise<string[]> {
  const schema = await loadSchema(schemaPath);
  const modelLabels = computeModelLabels(schema);
  const json = JSON.stringify({ modelLabels }, null, 2) + "\n";
  await Deno.writeTextFile(outputPath, json);
  return modelLabels;
}

export async function generatePersonnelLabels(
  schemaPath: string = DEFAULT_SCHEMA_PATH,
  outputPath: string = DEFAULT_PERSONNEL_OUTPUT_PATH,
): Promise<string[]> {
  const schema = await loadSchema(schemaPath);
  const personnelLabels = computePersonnelLabels(schema);
  const json = JSON.stringify({ personnelLabels }, null, 2) + "\n";
  await Deno.writeTextFile(outputPath, json);
  return personnelLabels;
}

if (import.meta.main) {
  if (Deno.args.length === 0) {
    const modelLabels = await generate();
    console.log(`wrote ${modelLabels.length} model labels to ${DEFAULT_OUTPUT_PATH}`);
  } else if (Deno.args.length === 1 && Deno.args[0] === "--personnel") {
    const personnelLabels = await generatePersonnelLabels();
    console.log(
      `wrote ${personnelLabels.length} personnel labels to ${DEFAULT_PERSONNEL_OUTPUT_PATH}`,
    );
  } else {
    console.error("Usage: generate-model-labels.ts [--personnel]");
    Deno.exit(1);
  }
}
