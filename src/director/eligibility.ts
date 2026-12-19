/** Check the current issue's model labels before starting work. */
import { canWorkModelLabels, modelLabelViolation } from "../shared/model_label_rule.ts";

export type Eligibility = { eligible: true } | { eligible: false; reason: string };

/**
 * An unreadable issue or roster is not an unlabelled issue. The caller reads both immediately
 * before claiming an assignment. A Fable label also needs Josh's explicit choice of Fable.
 */
export function checkIssueEligibility(
  labels: readonly string[] | undefined,
  modelLabels: ReadonlySet<string> | undefined,
  workerLabel: string,
  fableChosen: boolean,
): Eligibility {
  if (!labels || !modelLabels || modelLabels.size === 0) {
    return { eligible: false, reason: "Issue labels or model roster are unreadable" };
  }
  if (!modelLabels.has(workerLabel)) {
    return { eligible: false, reason: `Unknown worker model label ${workerLabel}` };
  }
  const violation = modelLabelViolation(labels, modelLabels, null, false);
  const matched = labels.filter((label) => modelLabels.has(label));
  if (
    violation &&
    !(violation.startsWith("forbidden model-label combination") && matched.includes(workerLabel))
  ) {
    return { eligible: false, reason: violation };
  }
  if (!matched.length) return { eligible: false, reason: "Issue has no model assignment" };
  if (workerLabel === "Fable" && (!matched.includes("Fable") || !fableChosen)) {
    return { eligible: false, reason: "Fable requires its label and Josh's explicit choice" };
  }
  if (!canWorkModelLabels(workerLabel, matched)) {
    return { eligible: false, reason: `${workerLabel} is outside the issue's assigned lane` };
  }
  return { eligible: true };
}
