/** A behavioral judgment is separate from the facts read from GitHub. */
import { issueKey, type IssueRef } from "../director/discovery.ts";
import { type PrerequisiteEvidence, prerequisiteFingerprint } from "./prerequisite.ts";

export interface InputJudgment {
  prerequisite: IssueRef;
  requirement: string;
  /** A file or test in the target repository at the selected starting commit. */
  source: string;
  commit: string;
  reviewEffect: string;
  reason: string;
  satisfied: boolean;
}

export interface ExternalJudgment {
  issue: IssueRef;
  /** Explain the checked external conditions, including an explicit absence of a hold. */
  reason: string;
  clear: boolean;
}

export interface PrerequisiteJudgment {
  fingerprint: string;
  inputs: InputJudgment[];
  external: ExternalJudgment[];
}

const meaningful = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length >= 3 && value === value.trim();
const sourcePath = (value: unknown): value is string =>
  meaningful(value) && !value.startsWith("/") && !value.includes("\\") &&
  value.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
  ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

/** A caller must independently establish that the named artifact exists at that commit. */
export async function validateJudgment(
  evidence: PrerequisiteEvidence,
  judgment: PrerequisiteJudgment,
  verifySource: (commit: string, path: string) => Promise<boolean>,
): Promise<void> {
  if (
    !judgment || judgment.fingerprint !== await prerequisiteFingerprint(evidence) ||
    !Array.isArray(judgment.inputs) || !Array.isArray(judgment.external)
  ) throw new Error("Prerequisite judgment is missing or stale");
  const needed = new Set(
    evidence.issues.filter((item) => item.state === "open" && !item.epic)
      .map((item) => issueKey(item.ref)),
  );
  const seen = new Set<string>();
  const selectedCommit = evidence.candidate?.head ?? evidence.dev;
  for (const input of judgment.inputs) {
    const key = issueKey(input.prerequisite);
    if (
      !needed.has(key) || input.satisfied !== true || !meaningful(input.requirement) ||
      !meaningful(input.reviewEffect) || !meaningful(input.reason) || !sourcePath(input.source) ||
      input.commit !== selectedCommit || !await verifySource(input.commit, input.source)
    ) throw new Error("Required input lacks verified behavioral evidence");
    seen.add(key);
  }
  if ([...needed].some((key) => !seen.has(key))) {
    throw new Error("A prerequisite lacks a behavioral judgment");
  }
  const relevant = new Set(
    [
      evidence.target,
      ...evidence.parents,
      ...evidence.prerequisiteParents,
      ...evidence.issues.filter((item) => item.state === "open"),
    ].map((item) => issueKey(item.ref)),
  );
  const external = new Set<string>();
  for (const item of judgment.external) {
    const key = issueKey(item.issue);
    if (
      !relevant.has(key) || external.has(key) || item.clear !== true || !meaningful(item.reason)
    ) {
      throw new Error("External conditions are missing or remain unresolved");
    }
    external.add(key);
  }
  if ([...relevant].some((key) => !external.has(key))) {
    throw new Error("External conditions were not assessed for every issue");
  }
}
