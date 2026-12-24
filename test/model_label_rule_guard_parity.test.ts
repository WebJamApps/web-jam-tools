import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  decide,
  loadModelLabels as loadGuardLabels,
} from "../hooks/lib/check_model_label_on_issue_create.ts";
import { loadModelLabels, modelLabelViolation } from "../src/shared/model_label_rule.ts";
import { MODEL_LABEL_CASES } from "./support/model_label_cases.ts";

Deno.test("guard and shared label check agree on every model-label case", () => {
  const tiers = loadModelLabels();
  const guardTiers = loadGuardLabels(
    new URL("../skills/fix-labels/model-labels.json", import.meta.url).pathname,
  );
  assertEquals(MODEL_LABEL_CASES.length, 46);
  for (const { labels, reason, error } of MODEL_LABEL_CASES) {
    const sharedPass = modelLabelViolation(labels, tiers, reason) === undefined;
    assertEquals(sharedPass, !error, JSON.stringify({ labels, reason }));
    for (const mode of ["cli", "mcp"] as const) {
      assertEquals(
        decide(labels, guardTiers, reason, undefined, mode) === "PASS",
        sharedPass,
        `${mode}: ${JSON.stringify({ labels, reason })}`,
      );
    }
  }
});

Deno.test("a list without Hydrogen refuses it as retired and keeps every Helium decision", () => {
  const tiers = new Set([...loadModelLabels()].filter((label) => label !== "Hydrogen"));
  const check = (labels: string[], reason?: string) => [
    modelLabelViolation(labels, tiers, reason),
    ...(["cli", "mcp"] as const).map((mode) => decide(labels, tiers, reason, undefined, mode)),
  ];
  const mixed = [["Opus", "Hydrogen"], ["Helium", "Hydrogen"]].map((labels) => ({ labels }));
  for (const { labels, reason } of [...MODEL_LABEL_CASES, ...mixed] as typeof MODEL_LABEL_CASES) {
    if (!labels.includes("Hydrogen")) continue;
    for (const result of check(labels, reason)) {
      assertStringIncludes(result ?? "", "retired model label", JSON.stringify(labels));
    }
  }
  for (const { labels, reason, error } of MODEL_LABEL_CASES) {
    if (labels.includes("Hydrogen") && labels.includes("Helium")) continue;
    const renamed = labels.map((label) => label === "Hydrogen" ? "Helium" : label);
    const [shared, ...guard] = check(renamed, reason);
    assertEquals(shared === undefined, !error, JSON.stringify({ renamed, reason }));
    for (const result of guard) assertEquals(result === "PASS", !error, JSON.stringify(renamed));
  }
});

Deno.test("guard and shared vocabulary loaders both refuse a missing sidecar", async () => {
  const directory = await Deno.makeTempDir();
  const file = `${directory}/model-labels.json`;
  try {
    assertThrows(() => loadGuardLabels(file));
    assertThrows(() => loadModelLabels(file));
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
