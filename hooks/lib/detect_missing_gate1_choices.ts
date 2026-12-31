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
const PRESENTED = /^\[design:gate1\] Gate 1 record opened: \//gm;
const APPROVE_COMMAND = /\bdesign:gate1-approve(?![\w-])/;
const APPROVED = /^\[design:gate1-approve\] Gate 1 approved for \//gm;

const ASIDE =
  /\bapprove(?:\s+(?!everything|anything)[\w-]+ing\b|(?:\s+[\w-]+){0,2}\s+(?:options?|approach|decisions?|issue plan|gate 2)\b)/i;
// Background to the question, such as "now that the design is approved" or "after your approval".
const BACKGROUND = /\b(?:now that|since|after|once|because|given)\b[^,;:]*/gi;
const REQUEST = /\b(?:approve|approval|sign off)\b/i;
// "Is Gate 1 approved?" asks for approval. "Is the approved design ready?" does not.
const IS_APPROVED =
  /(?:^|[,;:])\s*(?:so |and |then )?(?:is|are)\b[^,;:]*\bapproved\b(?!\s+design)/i;

/** Whether a question in `text` asks Josh to approve a whole design. */
export function asksForDesignApproval(text: string): boolean {
  const prose = stripNonProse(text);
  return findQuestionPositions(text).some((end) => {
    // A full stop inside a version number is not the end of a sentence.
    const sentence = (prose.slice(0, end).split(/[.!?]\s|\n/).at(-1) ?? "")
      .replace(BACKGROUND, " ");
    return (REQUEST.test(sentence) || IS_APPROVED.test(sentence)) &&
      /\b(?:designs?|gate 1)\b/i.test(sentence) && !ASIDE.test(sentence);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The payload of a Codex `response_item`, or nothing for any other row. */
function codexItem(entry: TranscriptEntry): Record<string, unknown> | undefined {
  return entry.type === "response_item" && isRecord(entry.payload) ? entry.payload : undefined;
}

/** Codex also records skill text and notices as user messages. Only typed text is a prompt. */
function isCodexPrompt(entry: TranscriptEntry): boolean {
  const item = codexItem(entry);
  const meta = item?.internal_chat_message_metadata_passthrough;
  return item?.type === "message" && item.role === "user" && isRecord(meta) &&
    Array.isArray(meta.content_item_kinds) && meta.content_item_kinds.includes("user.text");
}

/** A command's printed text, whether it was saved whole or in parts. */
function outputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => isRecord(part) && typeof part.text === "string" ? part.text : "")
    .join("\n");
}

/** Whether the last matching line in `output` left a design waiting, or nothing if none matched. */
function openAfter(output: string, presents: boolean, approves: boolean): boolean | undefined {
  const last = (pattern: RegExp) => [...output.matchAll(pattern)].at(-1)?.index ?? -1;
  const presented = presents ? last(PRESENTED) : -1, approved = approves ? last(APPROVED) : -1;
  return presented === approved ? undefined : presented > approved;
}

/**
 * Whether a design was presented since Josh's last message and not approved. A hook's feedback, a
 * skill body and a task notice also look like user turns, so only his own prompt starts afresh.
 */
export function presentedSincePrompt(entries: readonly TranscriptEntry[]): boolean {
  const start = entries.findLastIndex((entry) => isHumanPrompt(entry) || isCodexPrompt(entry));
  const commands = new Map<string, string>();
  let open = false;
  for (const entry of entries.slice(start + 1)) {
    const item = codexItem(entry);
    if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
      // Codex can run a saved command or read its output in a later call, so the call often does
      // not name the command. The full line it prints, with its path, is the evidence.
      open = openAfter(outputText(item.output), true, true) ?? open;
      continue;
    }
    if (entry.isSidechain === true || !Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content) {
      if (block.type === "tool_use") {
        const command = (block.input as { command?: unknown } | undefined)?.command;
        if (typeof command === "string") commands.set(String(block.id), command);
      } else if (block.type === "tool_result") {
        // The command must be the one that printed it: a file being read can hold the same line.
        const command = commands.get(String(block.tool_use_id)) ?? "";
        open = openAfter(
          outputText(block.content),
          PRESENT_COMMAND.test(command),
          APPROVE_COMMAND.test(command),
        ) ?? open;
      }
    }
  }
  return open;
}

/** The model named by the transcript. Codex records it with each turn. */
export function presentingModel(entries: readonly TranscriptEntry[]): string {
  const turn = entries.findLast((entry) => entry.type === "turn_context")?.payload;
  return isRecord(turn) && typeof turn.model === "string"
    ? turn.model
    : selectSessionModel(entries);
}

/** The model that must be offered, both when the presenter is unknown, none when no offer is due. */
export function reviewersFor(model: string): string[] {
  if (/opus/i.test(model)) return ["Astra"];
  if (/astra/i.test(model)) return ["Opus"];
  return model ? [] : ["Astra", "Opus"];
}

/**
 * Whether the last numbered list in `text` offers the approval as choice 1 and the other model's
 * review as choice 2. The review must be on offer: a declined or finished one does not count.
 */
export function offersBothChoices(text: string, reviewers: readonly string[]): boolean {
  const lines = stripCode(text).split("\n").map((line) => line.replaceAll("**", "").trim());
  const first = lines.findLastIndex((line) => /^1[.)]\s/.test(line));
  const second = lines.slice(first + 1).find((line) => /^2[.)]\s/.test(line));
  if (first < 0 || !second || !/^1[.)]\s+approve\b/i.test(lines[first])) return false;
  const name = `(?:${reviewers.join("|")})`, names = `${name}(?: or ${name})?`;
  const subject = "(?:it|this|the|version)\\b";
  const offered = new RegExp(
    `^2[.)]\\s+(?:(?:(?:have|let|ask|get|start) )?${names} (?:to )?reviews? ${subject}` +
      `|(?:send|give) (?:it|this|the design) to ${names} (?:for|to) (?:a )?review\\b)`,
    "i",
  );
  return offered.test(second) &&
    !/\b(?:not|no|skip\w*|already|unnecessary)\b|n['’]t\b/i.test(second);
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
  const model = typeof payload.model === "string" ? payload.model : presentingModel(entries);
  const report = gate1ChoicesReport(Deno.env.get("MSG_FOR_PY") ?? "", entries, model);
  if (report) console.log(report);
}
