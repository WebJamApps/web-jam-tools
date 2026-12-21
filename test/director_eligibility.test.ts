import { assertEquals } from "@std/assert";
import { checkIssueEligibility } from "../src/director/eligibility.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";

Deno.test("issue assignment permits the named model and its shared lane", () => {
  const roster = loadModelLabels();
  assertEquals(checkIssueEligibility(["Helium"], roster, "Helium", false).eligible, true);
  assertEquals(checkIssueEligibility(["Hydrogen"], roster, "Helium", false).eligible, false);
  assertEquals(checkIssueEligibility(["Helium"], roster, "Hydrogen", false).eligible, false);
  assertEquals(checkIssueEligibility(["Terra", "Urgent"], roster, "Terra", false).eligible, true);
  assertEquals(checkIssueEligibility(["Terra"], roster, "Sonnet", false).eligible, true);
  assertEquals(checkIssueEligibility(["Terra"], roster, "Sol", false).eligible, false);
  assertEquals(checkIssueEligibility(["Terra", "Opus"], roster, "Terra", false).eligible, true);
  assertEquals(
    checkIssueEligibility(["Sonnet", "Hydrogen"], roster, "Terra", false).eligible,
    false,
  );
  assertEquals(
    checkIssueEligibility(["Sonnet", "Hydrogen"], roster, "Sonnet", false).eligible,
    true,
  );
});

Deno.test("missing evidence, retired labels and unnamed Fable do not authorize dispatch", () => {
  const roster = loadModelLabels();
  assertEquals(checkIssueEligibility(undefined, roster, "Terra", false).eligible, false);
  assertEquals(checkIssueEligibility(["Terra"], undefined, "Terra", false).eligible, false);
  assertEquals(checkIssueEligibility(["Flash", "Terra"], roster, "Terra", false).eligible, false);
  assertEquals(checkIssueEligibility(["Fable"], roster, "Fable", false).eligible, false);
  assertEquals(checkIssueEligibility(["Fable"], roster, "Fable", true).eligible, true);
});
