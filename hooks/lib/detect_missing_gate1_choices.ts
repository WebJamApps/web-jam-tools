/**
 * Refuses a reply that asks Josh to approve a design without offering the other model's review.
 *
 * Requirement: publications/design-issue-2.55.0.md, "A second model's review at Gate 1". Every
 * Gate 1 presentation by Opus or Astra ends with two numbered choices: approve the design, or have
 * the other model review it first.
 *
 * A reply needs both choices when either is true:
 *   - a design was presented with `design:gate1` since Josh last wrote, and not approved; or
 *   - it asks Josh to approve a design. A question about one option, approach,
 *     decision or issue plan is not a Gate 1 presentation.
 *
 * Only Opus and Astra make the offer. When the presenting model is unknown, an unreadable
 * transcript included, the choices are required and either reviewer is accepted.
 *
 * Reads the Stop payload on stdin and the reply from MSG_FOR_PY, the name the other Stop
 * detectors use. Prints the refusal, or nothing. Used by hooks/require-clear-communication.sh.
 */

import { stripCode } from "./detect_bare_issue_refs.ts";
import { findQuestionPositions, stripNonProse } from "./detect_clear_communication_violations.ts";
import {
  isHumanPrompt,
  parseTranscriptJsonl,
  selectSessionModel,
  type TranscriptEntry,
} from "./select_transcript_entry.ts";

const PRESENT_COMMAND = /\bdesign:gate1(?![\w-])/;
const PRESENTED = /^\[design:gate1\] Gate 1 record opened: /m;
const APPROVE_COMMAND = /\bdesign:gate1-approve(?![\w-])/;
const APPROVED = /\bGate 1 approval recorded\b/;

const ASIDE = /\bapprove(?:\s+[\w-]+){0,2}\s+(?:options?|approach|decisions?|issue plan|gate 2)\b/i;

/** Whether a question in `text` asks Josh to approve a whole design. */
export function asksForDesignApproval(text: string): boolean {
  const prose = stripNonProse(text);
  return findQuestionPositions(text).some((end) => {
    // A full stop inside a version number is not the end of a sentence.
    const sentence = prose.slice(0, end).split(/[.!?]\s|\n/).at(-1) ?? "";
    return /\b(?:approv\w*|sign off)\b/i.test(sentence) &&
      /\b(?:designs?|gate 1)\b/i.test(sentence) && !ASIDE.test(sentence);
  });
}

/**
 * Whether a design was presented since Josh's last message and not approved. A hook's feedback, a
 * skill body and a task notice also look like user turns, so only his own prompt starts afresh.
 */
export function presentedSincePrompt(entries: readonly TranscriptEntry[]): boolean {
  const start = entries.findLastIndex(isHumanPrompt);
  const commands = new Map<string, string>();
  let open = false;
  for (const entry of entries.slice(start + 1)) {
    if (entry.isSidechain === true || !Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content) {
      if (block.type === "tool_use") {
        const command = (block.input as { command?: unknown } | undefined)?.command;
        if (typeof command === "string") commands.set(String(block.id), command);
      } else if (block.type === "tool_result") {
        // The command must be the one that printed it: a file being read can hold the same line.
        const command = commands.get(String(block.tool_use_id)) ?? "";
        const output = typeof block.content === "string"
          ? block.content
          : JSON.stringify(block.content ?? "").replaceAll("\\n", "\n");
        if (PRESENT_COMMAND.test(command) && PRESENTED.test(output)) open = true;
        else if (APPROVE_COMMAND.test(command) && APPROVED.test(output)) open = false;
      }
    }
  }
  return open;
}

/** The model that must be offered, both when the presenter is unknown, none when no offer is due. */
export function reviewersFor(model: string): string[] {
  if (/opus/i.test(model)) return ["Astra"];
  if (/astra/i.test(model)) return ["Opus"];
  return model ? [] : ["Astra", "Opus"];
}

/** Whether `text` lists the approval as choice 1 and the other model's review as choice 2. */
export function offersBothChoices(text: string, reviewers: readonly string[]): boolean {
  const lines = stripCode(text).split("\n");
  const choice = (number: number) =>
    lines.filter((line) => new RegExp(`^\\s*(?:\\*\\*)?${number}[.)]\\s`).test(line));
  return choice(1).some((line) => /\bapprove\b/i.test(line)) &&
    choice(2).some((line) =>
      /\breview/i.test(line) && reviewers.some((name) => new RegExp(`\\b${name}\\b`).test(line))
    );
}

export function gate1ChoicesReport(
  text: string,
  entries: readonly TranscriptEntry[],
  model: string,
): string {
  if (!asksForDesignApproval(text) && !presentedSincePrompt(entries)) return "";
  const reviewers = reviewersFor(model);
  if (!reviewers.length || offersBothChoices(text, reviewers)) return "";
  return [
    "Rule 6 — a design is waiting for Josh's approval without both of his choices:",
    "  End the message with these two lines, then the question:",
    "    1. Approve the design.",
    `    2. Have ${reviewers.join(" or ")} review it first.`,
    "(rule: gate1-offers-the-other-model — if this asks about one part of a design, call it an option, approach or decision)",
  ].join("\n");
}

if (import.meta.main) {
  const payload = JSON.parse(await new Response(Deno.stdin.readable).text());
  const path = payload.transcript_path;
  const entries = typeof path === "string" && path
    ? parseTranscriptJsonl(await Deno.readTextFile(path).catch(() => ""))
    : [];
  const model = typeof payload.model === "string" ? payload.model : selectSessionModel(entries);
  const report = gate1ChoicesReport(Deno.env.get("MSG_FOR_PY") ?? "", entries, model);
  if (report) console.log(report);
}
