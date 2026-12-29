/** Prepared-repair force-push request formatting and strict binding checks. */
import {
  activeAssignment,
  type PendingQuestion,
  type RepairPushQuestionBinding,
  type RunRecord,
} from "./record.ts";
import type { RepairPushSnapshot } from "./repair_gate.ts";

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const NUMBERED_LINE = /^\s*\d+[.)]\s/m;
const LABELED_SHA_LINE =
  /^\s*(?:[-*]\s*)?([A-Za-z][A-Za-z ]*?)\s*:\s*`?([0-9a-f]{40}|[0-9a-f]{64})`?(?=$|\s|[),.;])/i;
const PR_REF_WORD = /[A-Za-z0-9_/-]/;

function hasUnsafeControls(text: string, allowLines: boolean): boolean {
  return [...text].some((character) => {
    const code = character.charCodeAt(0);
    return code === 127 || (code < 32 && !(allowLines && (code === 9 || code === 10)));
  });
}

function containsToken(
  haystack: string,
  needle: string,
  opts: {
    ignoreCase?: boolean;
    leftOk: (ch: string | undefined) => boolean;
    rightOk: (ch: string | undefined) => boolean;
  },
): boolean {
  const source = opts.ignoreCase ? haystack.toLowerCase() : haystack;
  const target = opts.ignoreCase ? needle.toLowerCase() : needle;
  if (!target) return false;
  for (let at = source.indexOf(target); at >= 0; at = source.indexOf(target, at + 1)) {
    const before = at > 0 ? source[at - 1] : undefined;
    const after = at + target.length < source.length ? source[at + target.length] : undefined;
    if (opts.leftOk(before) && opts.rightOk(after)) return true;
  }
  return false;
}

export function repairPushBindingFromSnapshot(
  snapshot: RepairPushSnapshot,
): RepairPushQuestionBinding {
  return {
    runId: snapshot.runId,
    coordinatorSessionId: snapshot.coordinatorSession,
    coordinatorGeneration: snapshot.coordinatorGeneration,
    assignment: snapshot.assignmentKey,
    handoffId: snapshot.handoffId,
    repository: snapshot.repository,
    pullRequest: snapshot.pullRequest,
    branch: snapshot.targetBranch,
    localCommit: snapshot.localCommit,
    remoteCommit: snapshot.remoteCommit,
    baseCommit: snapshot.baseCommit,
  };
}

export function matchesRepairPushTarget(
  binding: RepairPushQuestionBinding,
  snapshot: RepairPushSnapshot,
): boolean {
  return binding.runId === snapshot.runId &&
    binding.assignment === snapshot.assignmentKey &&
    binding.handoffId === snapshot.handoffId &&
    binding.repository.toLowerCase() === snapshot.repository.toLowerCase() &&
    binding.pullRequest === snapshot.pullRequest &&
    binding.branch === snapshot.targetBranch &&
    binding.localCommit === snapshot.localCommit &&
    binding.remoteCommit === snapshot.remoteCommit &&
    binding.baseCommit === snapshot.baseCommit;
}

export function matchesRepairPushSnapshot(
  binding: RepairPushQuestionBinding,
  snapshot: RepairPushSnapshot,
): boolean {
  return matchesRepairPushTarget(binding, snapshot) &&
    binding.coordinatorSessionId === snapshot.coordinatorSession &&
    binding.coordinatorGeneration === snapshot.coordinatorGeneration;
}

/**
 * Format the single prepared-repair force-push request required by "One command for a prepared
 * repair". Keeps numbers out of the request so Josh replies with the exact command or refuses.
 */
export function formatRepairForcePushQuestion(
  snapshot: RepairPushSnapshot,
  details: { reason: string; outstandingCi?: string },
): string {
  const reason = details.reason.trim();
  const outstandingCi = (details.outstandingCi?.trim() || "None").trim();
  if (
    !reason || hasUnsafeControls(reason, false) || NUMBERED_LINE.test(reason) ||
    hasUnsafeControls(outstandingCi, false) || NUMBERED_LINE.test(outstandingCi)
  ) {
    throw new Error("The force-push reason or CI summary is missing or invalid");
  }
  if (
    !snapshot.title.trim() || !snapshot.checkSummary.trim() ||
    hasUnsafeControls(snapshot.title, false) || hasUnsafeControls(snapshot.checkSummary, true) ||
    NUMBERED_LINE.test(snapshot.title) || NUMBERED_LINE.test(snapshot.checkSummary)
  ) {
    throw new Error("The prepared repair summary cannot be safely formatted");
  }
  return [
    `Prepared force push for https://github.com/${snapshot.repository}/pull/${snapshot.pullRequest} ("${snapshot.title}")`,
    `Branch: ${snapshot.targetBranch}`,
    `Reason for rewrite: ${reason}`,
    `Checked local commit: ${snapshot.localCommit}`,
    `Expected remote commit: ${snapshot.remoteCommit}`,
    `Target tip: ${snapshot.baseCommit}`,
    "Local checks:",
    snapshot.checkSummary,
    `Outstanding CI: ${outstandingCi}`,
    "",
    `Reply with the exact command below to open the separate personal terminal confirmation prompt:`,
    `force push ${snapshot.repository}#${snapshot.pullRequest}`,
    'Or reply "no" to leave the repair local.',
  ].join("\n");
}

function labeledCommit(text: string, labels: readonly string[]): string | undefined {
  const allowed = new Set(labels.map((label) => label.toLowerCase()));
  const matches: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = LABELED_SHA_LINE.exec(line);
    if (!match) continue;
    if (allowed.has(match[1].trim().toLowerCase())) {
      matches.push(match[2].toLowerCase());
    }
  }
  const unique = [...new Set(matches)];
  return unique.length === 1 && OID.test(unique[0]) ? unique[0] : undefined;
}

function mentionsPullRequest(text: string, repo: string, pr: number): boolean {
  const notPrWord = (ch: string | undefined) => ch === undefined || !PR_REF_WORD.test(ch);
  const notWordOrSlash = (ch: string | undefined) => ch === undefined || !/[A-Za-z0-9_/]/.test(ch);
  return containsToken(text, `${repo}#${pr}`, {
    ignoreCase: true,
    leftOk: notPrWord,
    rightOk: notWordOrSlash,
  }) ||
    containsToken(text, `https://github.com/${repo}/pull/${pr}`, {
      ignoreCase: true,
      leftOk: notPrWord,
      rightOk: notWordOrSlash,
    });
}

function optionNamesPullRequest(line: string, repo: string, pr: number): boolean {
  const notDigit = (ch: string | undefined) => ch === undefined || !/[0-9]/.test(ch);
  const notWord = (ch: string | undefined) => ch === undefined || !/[A-Za-z0-9_]/.test(ch);
  return mentionsPullRequest(line, repo, pr) ||
    containsToken(line, `#${pr}`, {
      ignoreCase: true,
      leftOk: (ch) => ch === undefined || !/[A-Za-z0-9_/-]/.test(ch),
      rightOk: notDigit,
    }) ||
    containsToken(line, `pr ${pr}`, {
      ignoreCase: true,
      leftOk: notWord,
      rightOk: notDigit,
    }) ||
    containsToken(line, `pr #${pr}`, {
      ignoreCase: true,
      leftOk: notWord,
      rightOk: notDigit,
    });
}

export interface LegacyRepairCommits {
  assignment: string;
  handoffId: string;
  repository: string;
  pullRequest: number;
  localCommit: string;
  remoteCommit: string;
  baseCommit: string;
}

/**
 * Extract full-SHA repair evidence from an older numbered coordinator question. Short commit
 * names, worker questions, stale timestamps or arbitrary prose embedding a command return
 * undefined so the question stays under ordinary rules.
 */
export function extractLegacyRepairQuestion(
  record: RunRecord,
  question: PendingQuestion,
): LegacyRepairCommits | undefined {
  if (
    question.repairPush !== undefined || question.allowance !== undefined ||
    question.from !== "coordinator" || !question.assignment || !question.savedAt
  ) return undefined;
  const assignment = activeAssignment(record, question.assignment);
  const handoff = assignment?.handoffs.at(-1);
  if (
    !assignment || assignment.key !== question.assignment || assignment.skill !== "fix-pr" ||
    !handoff || !assignment.pullRequest?.number || !assignment.worktree
  ) return undefined;
  const savedAt = Date.parse(question.savedAt);
  const coordSince = Date.parse(record.coordinator.since);
  const handoffAt = Date.parse(handoff.intendedAt);
  if (
    !Number.isFinite(savedAt) || !Number.isFinite(coordSince) || !Number.isFinite(handoffAt) ||
    savedAt < coordSince || savedAt < handoffAt
  ) return undefined;
  if (!/^\s*1[.)]\s/m.test(question.text)) return undefined;
  const repo = assignment.repository;
  const pr = assignment.pullRequest.number;
  if (!mentionsPullRequest(question.text, repo, pr)) return undefined;
  // Require a numbered option specifically offering the force push for this PR, not arbitrary text.
  const optionLine = question.text.split(/\r?\n/).some((line) =>
    /^\s*\d+[.)]\s+/.test(line) &&
    /\bforce(?:\s+|-)push\b/i.test(line) &&
    optionNamesPullRequest(line, repo, pr)
  );
  if (!optionLine) return undefined;
  const localCommit = labeledCommit(question.text, [
    "checked local commit",
    "local commit",
    "local head",
  ]);
  const remoteCommit = labeledCommit(question.text, [
    "expected remote commit",
    "remote commit",
    "expected remote head",
    "remote head",
  ]);
  const baseCommit = labeledCommit(question.text, [
    "target tip",
    "base commit",
    "base tip",
  ]);
  if (!localCommit || !remoteCommit || !baseCommit) return undefined;
  return {
    assignment: assignment.key,
    handoffId: handoff.id,
    repository: repo,
    pullRequest: pr,
    localCommit,
    remoteCommit,
    baseCommit,
  };
}

/** Verify that an older numbered question binds the live verified repair snapshot completely. */
export function matchesLegacyRepairQuestion(
  record: RunRecord,
  question: PendingQuestion,
  snapshot: RepairPushSnapshot,
): boolean {
  const legacy = extractLegacyRepairQuestion(record, question);
  if (!legacy) return false;
  if (
    legacy.assignment !== snapshot.assignmentKey ||
    legacy.handoffId !== snapshot.handoffId ||
    legacy.repository.toLowerCase() !== snapshot.repository.toLowerCase() ||
    legacy.pullRequest !== snapshot.pullRequest ||
    legacy.localCommit !== snapshot.localCommit ||
    legacy.remoteCommit !== snapshot.remoteCommit ||
    legacy.baseCommit !== snapshot.baseCommit
  ) return false;
  // A branch can itself contain commas, parentheses and quotes. Only the whole
  // parenthesized incident field or a standalone label gives it a boundary.
  const branches: string[] = [];
  for (const line of question.text.split(/\r?\n/)) {
    const labels = [...line.matchAll(/\bbranch\s*:?\s+/gi)];
    if (!labels.length) continue;
    if (labels.length !== 1) return false;
    const field = line.match(/\(branch\s+(.+)\)\.\s*$/i) ??
      line.match(/^\s*branch\s*:\s+(.+)\s*$/i);
    if (!field) return false;
    const branch = field[1];
    // Quoted fields are ambiguous because Git also permits literal quotes in refs.
    if (
      /^[`"'].*[`"']$/.test(branch) ||
      [...branch].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)
    ) return false;
    branches.push(branch);
  }
  return branches.length > 0 && branches.every((branch) => branch === snapshot.targetBranch);
}

/** A saved reply cannot authorize a different repair than the one it answered. */
export function assertReplyMatchesRepair(
  records: readonly RunRecord[],
  snapshot: RepairPushSnapshot,
  reply: { sessionId: string; messageId: string; timestamp: string },
): void {
  for (const record of records) {
    for (const question of record.pendingQuestions) {
      const saved = question.answer?.reply;
      if (!saved || saved.sessionId !== reply.sessionId || saved.messageId !== reply.messageId) {
        continue;
      }
      if (
        saved.timestamp !== reply.timestamp ||
        (question.repairPush
          ? !matchesRepairPushSnapshot(question.repairPush, snapshot)
          : !matchesLegacyRepairQuestion(record, question, snapshot))
      ) {
        throw new Error("The recorded reply belongs to different repair evidence");
      }
    }
  }
}
