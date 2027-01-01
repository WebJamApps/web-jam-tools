/**
 * Refuses a reply that asks Josh to approve a design without offering the other model's review.
 *
 * Requirement: publications/design-issue-2.56.0.md, "A second model's review at Gate 1". Every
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

// Where a shell command can start: a new line, after an operator or keyword, or at the opening of a
// string that a Codex script passes on. A command that is only searched for follows a space instead.
const START =
  `(?:^|[;&|({!]|\\b(?:do|then|else|time)\\s|(?:^|[[(,:=>+?])\\s*["'\`]|\\s-l?c\\s+["'])\\s*` +
  `(?:[A-Z_]\\w*=\\S*\\s+)*(?:(?:env|nohup|command|timeout(?:\\s+-\\S+)*\\s+\\w+)\\s+)*`;
const TASK = `deno(?:\\s+-\\S+)*\\s+task(?:\\s+-\\S+(?:[ =](?!["']?design:)\\S+)?)*\\s+["']?`;
const CLI = `deno\\s+run\\b[^\\n;|&]*design-issue/cli\\.ts["']?\\s+`;
/** The same command as an argument list, the way a Python helper starts it. */
const ARGUMENTS = `["']deno["'],\\s*["']task["'],\\s*(?:["']-[^"']*["'],\\s*)*["']`;
const RUNS_PRESENT = new RegExp(
  `${START}(?:${TASK}design:(?:gate1|cli)(?![\\w-])` +
    `|${CLI}(?:--\\S+\\s+)*["']?(?:\\$|[~./]|[\\w-]+[./]))` +
    `|${ARGUMENTS}design:gate1["']`,
  "m",
);
const RUNS_APPROVE = new RegExp(
  `${START}(?:${TASK}design:gate1-approve(?![\\w-])|${CLI}gate1-approve\\b)|${ARGUMENTS}design:gate1-approve["']`,
  "m",
);
/** A script run from a file. Its path is the capture. */
const RUNS_SCRIPT = new RegExp(
  `${START}(?:(?:bash|sh|source|\\.|python3?|node|deno\\s+run(?:\\s+-\\S+)*)\\s+["']?(?!-)` +
    `|(?=[~.\\w-]*/\\S+\\.(?:sh|ts|js|py)\\b))([^\\s"'\`;|&)]+)`,
  "gm",
);
/** Scripts in this repository that are known not to present a design without naming the command. */
const OWN_SCRIPT = /design-issue\/cli\.ts$|web-jam-tools\/scripts\/[\w-]+\.(?:sh|ts)$/;

// The record path follows --state-dir, so it can be relative. Codex can print a result as JSON, which
// escapes its line breaks, and a file reader can number the lines.
const LINE = String.raw`(?:^|\\n|")(?:\s*\d+[\t→])?`;
const PRESENTED = new RegExp(
  `${LINE}\\[design:gate1\\] Gate 1 record opened: [^\\n$]*?\\.json\\b`,
  "gm",
);
const APPROVED = new RegExp(`${LINE}\\[design:gate1-approve\\] Gate 1 approved for /`, "gm");

// What is being approved. "The design" and "version 1.2 of the Director design" are the design. "The
// issue plan for the design" and "the design's approach" are not, whatever else the sentence names.
const ARTICLE = "(?:the|this|that|these|both|all|my|your|our|an?)";
const PART = "(?:options?|approach(?:es)?|decisions?|choices?|questions?|sections?" +
  "|(?:issue )?plans?|issues?|implementation|PRs?|pull requests?)";
const WORDS =
  "(?:(?!(?:of|for|from|in|on|to|by|or|after|with|options?|approach|decisions?)\\b)[\\w.'’/&-]+\\s+){0,7}?";
const NAMED =
  `${WORDS}designs?(?:\\s+doc(?:ument)?s?)?(?:\\s+(?:version\\s+)?v?\\d[\\d.]*(?<=\\d))?` +
  `(?!['’\\w-]|\\s+(?:doc(?:ument)?s?\\s+)?${PART}\\b)`;
const DESIGN = `${ARTICLE}\\s+${NAMED}`;
const VERSION =
  `(?:${ARTICLE}\\s+(?:[\\w-]+\\s+)?)?(?:version|revision|draft)(?:\\s+v?[\\d.]*\\d)?(?![\\w-])`;
const WHOLE_DESIGN = `(?:${DESIGN}|${VERSION}\\s+of\\s+${DESIGN}|gate 1\\b)`;
// These stand for the design only when it is the last thing named before them.
const STAND_IN = `(?:(?:it|this|that|them)\\b|${VERSION})(?=\\s*(?:$|[.,;:!?(—–-]` +
  `|(?:now|as|and|or|so|yet|first|again|today|here|before|with|without)\\b))`;
const NOUN =
  /\b(?:(designs?|gate 1)|(?:option|approach|decision|plan|gate 2|push|pull request|PR|merge|change|fix)(?:\s+[\w-]+)?(?:\s+(?:of|for|in|from|to)\s+(?:the|this)\s+(?:[\w-]+\s+){0,4}?designs?)?)\b/gi;

const APPROVAL = "(?:approval|sign-?off)";
const APPROVES = "(?:\\bapprov(?:e|ing)(?: of)?|\\b(?:have|has) you (?:now )?approved" +
  "|\\bsign(?:ing)?[ -]off on)";
const ASK = `(?:${APPROVES}|\\b${APPROVAL} (?:of|for|on|to))`;
const ASKS_WHOLE = new RegExp(
  [
    `${ASK}\\s+${WHOLE_DESIGN}`,
    `${APPROVES}\\s+(?!\\w+ing\\b)${NAMED}`,
    `${ASK}\\s+(?:everything|anything|all)\\b[^,;:]*\\bdesign`,
    `\\bgate 1 ${APPROVAL}\\b`,
    `(?<!\\b(?:of|for|from|in|on)\\s+)\\b${WHOLE_DESIGN}[^,;:]*` +
    `\\b(?:have|has|get|need|needs|for|with)\\s+(?:your|his|josh's)\\s+${APPROVAL}\\b`,
    // "Is the design approved?" asks for approval. "Is the approved design ready?" does not.
    `(?:^|[,;:])\\s*(?:(?:so|and|then)\\s+)?(?:is|are|has|have|can|could|may|should)\\s+` +
    `${WHOLE_DESIGN}(?:\\s+(?:for|of|in|with|and)\\s[^,;:]*?)?` +
    `(?:\\s+(?:now|yet|fully|be|been|considered))*\\s+approved\\b`,
  ].join("|"),
  "i",
);
const ASKS_STAND_IN = new RegExp(
  `(?:${ASK}|\\bsign(?:ing)?[ -]off)\\s*(?:$|(?=[,;:(—–]|(?:now|or)\\b)|${STAND_IN})`,
  "i",
);
// Background to the question, such as "now that the design is approved" or "after your approval". It
// ends at a comma or, when it opens the sentence without one, where the question itself starts.
const BACKGROUND = "(?:now that|since|after|once|because|given)\\b";
const QUESTION_START = "\\b(?:do|does|did|are|is|can|could|would|will|should|shall|may|have|has)" +
  "\\s+(?:you|i|we|it|this|that|the)\\b";
const OPENING_BACKGROUND = new RegExp(
  `^\\s*(?:(?:so|and|then)\\s+)?${BACKGROUND}[^,;:]*?(?=[,;:]|${QUESTION_START}|$)`,
  "i",
);
const LATER_BACKGROUND = new RegExp(`\\b${BACKGROUND}[^,;:]*`, "gi");

/** Whether a question in `text` asks Josh to approve a whole design. */
export function asksForDesignApproval(text: string): boolean {
  const prose = stripNonProse(text);
  return findQuestionPositions(text).some((end) => {
    // A full stop inside a version number is not the end of a sentence.
    const sentences = prose.slice(0, end).split(/[.!?]\s|\n/).filter((part, at, all) =>
      part.trim() || at === all.length - 1
    );
    const sentence = sentences.at(-1) ?? "";
    const main = sentence.replace(OPENING_BACKGROUND, " ").replace(LATER_BACKGROUND, " ").trim();
    if (ASKS_WHOLE.test(main)) return true;
    const standIn = ASKS_STAND_IN.exec(main)?.[0].trim();
    if (!standIn) return false;
    const before = `${sentences.at(-2) ?? ""}\n${sentence.slice(0, sentence.lastIndexOf(standIn))}`;
    return [...before.matchAll(NOUN)].at(-1)?.[1] !== undefined;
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

/** Every string and number in a tool's input, one per line. */
function flatten(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(flatten).join("\n");
  return isRecord(value) ? Object.values(value).map(flatten).join("\n") : "";
}

/** The text a tool call ran: a Codex script as written, or the values of a structured input. */
function callText(name: unknown, input: unknown): string {
  let values = input;
  if (typeof input === "string" && input.startsWith("{")) {
    try {
      values = JSON.parse(input);
    } catch { /* A script can also open with a brace. */ }
  }
  return `${name}\n${flatten(values)}`;
}

/** `text` from `start` to the first of `ends` outside quotes and brackets. */
function expressionAt(text: string, start: number, ends: string): string {
  let depth = 0, quote = "";
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") i++;
    else if (quote) quote = char === quote ? "" : quote;
    else if ("\"'`".includes(char)) quote = char;
    else if (depth === 0 && ends.includes(char)) return text.slice(start, i);
    else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth--;
  }
  return text.slice(start);
}

/** What each `store("name", value)` in a Codex script saves, with the variables the value uses. */
function savedValues(script: string): [string, string][] {
  const declared = [...script.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=/g)].reverse();
  return [...script.matchAll(/\bstore\(\s*(["'`])(.+?)\1\s*,/g)].map((match) => {
    let value = expressionAt(script, match.index + match[0].length, ")");
    for (const item of declared) {
      if (new RegExp(`\\b${item[1]}\\b`).test(value)) {
        value += `\n${expressionAt(script, item.index + item[0].length, ";\n")}`;
      }
    }
    return [match[2], value];
  });
}

/** The files a command writes, by redirect or `tee`. */
function writtenPaths(text: string): string[] {
  return [...text.matchAll(/(?:(?<![=-])>>?|\btee\s(?:\s*-a\s)?)\s*["']?([^\s"'`;|&<>()]{3,})/g)]
    .map((match) => match[1]).filter((path) => !path.startsWith("/dev/"));
}

function mentions(text: string, path: string): boolean {
  const at = text.indexOf(path);
  return at >= 0 && !/[\w.-]/.test(text[at - 1] ?? "") &&
    !/[\w-]/.test(text[at + path.length] ?? "");
}

/** A script as the shell sees it, with `${load("dir")}` written as `${dir}`. */
function readable(text: string): string {
  return text.replace(/\\n/g, "\n").replace(/\\(["'`])/g, "$1")
    .replace(/\$\{load\(\s*["'`](.+?)["'`]\s*\)\}/g, "${$1}");
}

// Executable of a pipeline stage that runs the text piped into it.
const STAGE_RUNNER = new RegExp(
  `^\\s*(?:[A-Z_]\\w*=\\S*\\s+)*` +
    `(?:(?:(?:/\\S*/)?(?:env|nohup|command|time|sudo)|timeout(?:\\s+-\\S+)*\\s+\\w+)\\s+)*` +
    `(?:[A-Z_]\\w*=\\S*\\s+)*` +
    `["']?(?:\\S*/)?(?:bash|sh|zsh|dash|ksh|python3?|deno|node|xargs)(?![\\w./-])`,
);
const HEREDOC =
  /<<-?[ \t]*(["']?)([A-Za-z_]\w*)\1([^\n]*)\n(?:|([\s\S]*?)\n)\t*\2(?=\s*(?:$|[\n"'`)]))/g;
const PRINTED =
  /((?:^|[;&|({\n"'`]|\b(?:do|then|else)\s)\s*(?:echo|printf))((?:\s+(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|[^\s"'`;|&<>()]+))+)([^\n;&]*)/g;
const PRINTED_ARG = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|([^\s"'`;|&<>()]+)/g;
const PRINTF_SPEC = /%(%|[-+ #0]*(?:\d+)?(?:\.\d+)?([a-zA-Z]))/g;

/** Whether a single-`|` pipeline stage in `text` invokes a shell or interpreter. */
function pipesToRunner(text: string): boolean {
  const pipeline = /^(?:[^;&|]|\|(?!\|))*/.exec(text)?.[0] ?? "";
  return pipeline.split("|").slice(1).some((stage) => STAGE_RUNNER.test(stage));
}

function unescapePrintf(text: string): { text: string; uncertain: boolean } {
  let uncertain = false;
  const out = text.replace(
    /\\(?:\n|x[0-9a-fA-F]*|u[0-9a-fA-F]*|U[0-9a-fA-F]*|[0-7]{1,3}|[\s\S])/g,
    (seq) => {
      if (seq === "\\\n" || seq === "\\n") return "\n";
      if (seq === "\\t") return "\t";
      if (seq === "\\r") return "\r";
      if (seq === "\\\\") return "\\";
      if (seq === '\\"' || seq === "\\'") return seq[1];
      uncertain = true;
      return seq;
    },
  );
  return { text: out, uncertain };
}

/** Renders simple `echo`/`printf` arguments and flags expansions or formats it cannot resolve. */
function renderPrinted(command: string, content: string): { content: string; uncertain: boolean } {
  const isPrintf = /\bprintf\s*$/.test(command);
  const args: string[] = [];
  let uncertain = false;
  for (const [, single, double, bare] of content.matchAll(PRINTED_ARG)) {
    if (single !== undefined) {
      args.push(single);
    } else if (double !== undefined) {
      if (/(?<!\\)\$/.test(double)) uncertain = true;
      args.push(double.replace(/\\(["`$\\])/g, "$1"));
    } else {
      if (/(?<!\\)\$/.test(bare)) uncertain = true;
      args.push(bare);
    }
  }
  if (!args.length) return { content: "", uncertain };
  if (!isPrintf) {
    let i = 0, escapes = false;
    while (i < args.length && /^-[neE]+$/.test(args[i])) {
      if (args[i].includes("e")) escapes = true;
      i++;
    }
    const joined = args.slice(i).join(" ");
    if (!escapes) return { content: joined, uncertain };
    const decoded = unescapePrintf(joined);
    return { content: decoded.text, uncertain: uncertain || decoded.uncertain };
  }
  let i = 0;
  if (args[i] === "--") i++;
  if (args[i]?.startsWith("-")) return { content, uncertain: true };
  const format = args[i] ?? "", rest = args.slice(i + 1);
  const specCount = [...format.matchAll(PRINTF_SPEC)].filter((m) => m[1] !== "%").length;
  if (specCount === 0) {
    const decoded = unescapePrintf(format);
    return { content: decoded.text, uncertain: uncertain || decoded.uncertain || rest.length > 0 };
  }
  let out = "", pos = 0;
  const rounds = Math.max(1, Math.ceil(rest.length / specCount));
  for (let r = 0; r < rounds; r++) {
    let last = 0;
    for (const match of format.matchAll(PRINTF_SPEC)) {
      const lit = unescapePrintf(format.slice(last, match.index));
      out += lit.text;
      if (lit.uncertain) uncertain = true;
      last = match.index + match[0].length;
      if (match[1] === "%") out += "%";
      else if (match[2] === "s" || match[2] === "b") {
        const arg = rest[pos++] ?? "";
        if (match[2] === "b") {
          const decoded = unescapePrintf(arg);
          out += decoded.text;
          if (decoded.uncertain) uncertain = true;
        } else out += arg;
      } else {
        uncertain = true;
        out += rest[pos++] ?? "";
      }
    }
    const tail = unescapePrintf(format.slice(last));
    out += tail.text;
    if (tail.uncertain) uncertain = true;
  }
  return { content: out, uncertain };
}

interface WrittenText {
  path: string;
  content: string;
  /** It is added to what the file already holds. */
  added: boolean;
  /** Dynamic or complex formatting whose rendered output cannot be determined statically. */
  uncertain: boolean;
}

/**
 * A command without the text that it only writes or prints, and the files that text goes to. Text
 * given to a shell or another program as its input is still part of the command.
 */
function splitWrittenText(
  text: string,
): { commands: string; written: WrittenText[]; unknown: boolean } {
  const written: WrittenText[] = [];
  let unknown = false;
  const save = (command: string, content: string, uncertain = false) => {
    for (const path of writtenPaths(command)) {
      written.push({ path, content, added: /(?<![=-])>>|\btee\s+-a\b/.test(command), uncertain });
    }
  };
  let commands = "", at = 0;
  const heredocs = new RegExp(HEREDOC);
  for (let match = heredocs.exec(text); match; match = heredocs.exec(text)) {
    const [whole, quote, , after, body = ""] = match;
    const before = text.slice(at, match.index);
    const line = before.slice(Math.max(...[..."\n;|&"].map((end) => before.lastIndexOf(end))) + 1);
    const writer = /(?<![^\s"'`({])(?:cat|tee)(?=\s|>|$)(?!.*\s(?:cat|tee)(?:\s|>|$))/.exec(line);
    const own = /^(?:[^;&|]|\|(?!\|))*/.exec(after)![0];
    const runs = !writer || pipesToRunner(own) || (!quote && /\$\(|`/.test(body)) ||
      /(?:\beval|\s-l?c|<)\s*["']?\$?\(\s*$/.test(line.slice(0, writer.index));
    if (runs) {
      // The text can write a file of its own, so look inside it as well.
      heredocs.lastIndex = match.index + 2;
      continue;
    }
    save(line.slice(writer.index) + own, body);
    commands += `${before.slice(0, before.length - line.length + writer.index)}:${
      after.slice(own.length)
    }\n`;
    at = match.index + whole.length;
  }
  commands = (commands + text.slice(at)).replace(PRINTED, (whole, command, content, after) => {
    if (/"[^"]*(?:\$\(|`)/.test(content)) return whole;
    const rendered = renderPrinted(command, content);
    if (pipesToRunner(after)) {
      if (rendered.uncertain) unknown = true;
      return `${command.replace(/(?:echo|printf)\s*$/, "")}\n${rendered.content}\n${after}`;
    }
    save(after, rendered.content, rendered.uncertain);
    return writtenPaths(after).length ? command : command + after;
  });
  return { commands, written, unknown };
}

/** Claude Code tools that read, search or write text and never run it. */
const RUNS_NOTHING = /^(?:Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Glob)$/;

/** What a command, a saved value or a file is known to do. */
interface Origin {
  presents: boolean;
  approves: boolean;
  /** It collects the output of a command that was still running. */
  waits: boolean;
  /** It runs something this transcript does not show. */
  unknown: boolean;
}

function combine(origins: readonly Origin[]): Origin {
  return {
    presents: origins.some((one) => one.presents),
    approves: origins.some((one) => one.approves),
    waits: origins.some((one) => one.waits),
    unknown: origins.some((one) => one.unknown),
  };
}

/**
 * Follows each result back to the command that printed it. The command can sit in the call itself,
 * in a value Codex saved earlier, in a script file, or in an earlier call that was still running or
 * wrote its output to a file this turn. Reading an old log reaches none of these.
 */
class CommandTrace {
  #calls = new Map<string, Origin>();
  #saved = new Map<string, Origin>();
  #scripts = new Map<string, Origin>();
  #logs = new Map<string, Origin>();
  #running: { ids: Set<string>; origin: Origin }[] = [];

  newTurn() {
    this.#logs.clear();
  }

  call(id: unknown, name: unknown, input: unknown) {
    const own = callText(name, input);
    for (const [key, value] of savedValues(own)) this.#saved.set(key, this.#read(value));
    const runs = !RUNS_NOTHING.test(String(name));
    const { commands: text, written } = runs
      ? splitWrittenText(readable(own))
      : { commands: readable(own), written: [] };
    // A file can be written and run in one command, so its text is read first.
    for (const { path, content, added, uncertain } of written) {
      const before = added ? this.#scripts.get(path) : undefined;
      const extra = uncertain
        ? [{ presents: false, approves: false, waits: false, unknown: true }]
        : [];
      this.#scripts.set(
        path,
        combine([this.#read(content), ...extra, ...before ? [before] : []]),
      );
      if (!added) this.#logs.delete(path);
    }
    const origins = [runs ? this.#read(own) : combine([])];
    for (const [path, origin] of this.#logs) if (mentions(text, path)) origins.push(origin);
    if (origins[0].waits) {
      const named = new Set(own.match(/[\w-]+/g));
      for (const { ids, origin } of this.#running) {
        if ([...ids].some((one) => named.has(one))) origins.push(origin);
      }
    }
    const origin = combine(origins);
    for (const path of runs ? writtenPaths(text) : []) {
      this.#scripts.set(path, origin);
      if (origin.presents || origin.approves || origin.unknown) this.#logs.set(path, origin);
      else this.#logs.delete(path);
    }
    if (
      isRecord(input) && typeof input.file_path === "string" && typeof input.content === "string"
    ) this.#scripts.set(input.file_path, this.#read(input.content));
    this.#calls.set(String(id), origin);
  }

  /** Whether this result left a design waiting, or nothing when it says neither. */
  result(id: unknown, output: string): boolean | undefined {
    const origin = this.#calls.get(String(id)) ??
      { presents: false, approves: false, waits: false, unknown: true };
    const last = (pattern: RegExp) => [...output.matchAll(pattern)].at(-1)?.index ?? -1;
    // A source that cannot be seen may have presented a design, and never counts as an approval.
    const presented = origin.presents || origin.unknown ? last(PRESENTED) : -1;
    const approved = origin.approves ? last(APPROVED) : -1;
    if (presented !== approved) return presented > approved;
    if (origin.presents || origin.approves || origin.unknown) {
      const ids = output.matchAll(
        /\b(?:(?:cell|session)[ _]id|with id)\W+([\w-]+)|\b(\d{4,})\b/gi,
      );
      this.#running.push({ ids: new Set([...ids].map((one) => one[1] ?? one[2])), origin });
      const file = /Output is being written to: (\S+?)\.?(?:\s|$)/.exec(output)?.[1];
      if (file) this.#logs.set(file, origin);
    }
    return undefined;
  }

  /** What `source` does, with the saved values and script files it uses. */
  #read(source: string): Origin {
    const { commands: text, unknown } = splitWrittenText(readable(source));
    const origins: Origin[] = [{
      presents: RUNS_PRESENT.test(text),
      approves: RUNS_APPROVE.test(text),
      waits: /\b(?:write_stdin|wait|TaskOutput|BashOutput)\b/.test(text),
      unknown: unknown || [...source.matchAll(/\bload\(\s*(["'`])(.+?)\1\s*\)/g)]
        .some((match) => !this.#saved.has(match[2])),
    }];
    if (/\bload\(/.test(source)) {
      for (const match of source.matchAll(/(["'`])([^"'`\n]+)\1/g)) {
        const saved = this.#saved.get(match[2]);
        if (saved) origins.push(saved);
      }
    }
    for (const [, script] of text.matchAll(RUNS_SCRIPT)) {
      if (OWN_SCRIPT.test(script)) continue;
      const known = this.#scripts.get(script) ??
        [...this.#scripts].findLast(([path]) => script.endsWith(`/${path}`))?.[1];
      origins.push(known ?? { presents: false, approves: false, waits: false, unknown: true });
    }
    return combine(origins);
  }
}

/**
 * Whether a design was presented since Josh's last message and not approved. A hook's feedback, a
 * skill body and a task notice also look like user turns, so only his own prompt starts afresh.
 */
export function presentedSincePrompt(entries: readonly TranscriptEntry[]): boolean {
  const trace = new CommandTrace();
  let open = false;
  for (const entry of entries) {
    if (isHumanPrompt(entry) || isCodexPrompt(entry)) {
      trace.newTurn();
      open = false;
      continue;
    }
    const item = codexItem(entry);
    if (item?.type === "function_call" || item?.type === "custom_tool_call") {
      trace.call(item.call_id, item.name, item.input ?? item.arguments);
    } else if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
      open = trace.result(item.call_id, outputText(item.output)) ?? open;
    }
    if (entry.isSidechain === true || !Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content) {
      if (block.type === "tool_use") trace.call(block.id, block.name, block.input);
      else if (block.type === "tool_result") {
        open = trace.result(block.tool_use_id, outputText(block.content)) ?? open;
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

const OBJECT =
  `(?:${WHOLE_DESIGN}|(?!\\w+ing\\b)${NAMED}|it|this|${VERSION}|the (?:corrections|changes|update))(?![\\w'’-])`;
const APPROVE_CHOICE = new RegExp(
  `^1[.)]\\s+approve(?:\\s+${OBJECT})?(?:\\s+(?:now|as\\s+(?:it is|is|written)))?` +
    `\\s*(?:$|[.,;:(—–]|(?:and|so)\\b)`,
  "i",
);
// What may come next to the work to review. "In the pull request" would change what is on offer.
const TIMING = "(?:[,\\s—–-]+(?:first|again|now|here|at (?:low|medium|high|xhigh|max)(?: effort)?" +
  "|before\\s+(?:you\\s+(?:approve|decide|sign off)|(?:your\\s+|the\\s+|any\\s+)?" +
  "(?:approval|decision|sign-?off))(?:\\s+(?:it|this|the design))?))*";

/**
 * Whether the last numbered list in `text` offers approval of the design as choice 1 and the other
 * model's review of it, before approval, as choice 2. A declined, finished or later review does not
 * count, and neither does a review of other work.
 */
export function offersBothChoices(text: string, reviewers: readonly string[]): boolean {
  // A choice can wrap onto an indented line or one that carries on in lower case.
  const lines = stripCode(text).replaceAll("**", "")
    .replace(/\n(?:[ \t]+(?![ \t]|\d+[.)]\s|[-*]\s)|(?=[a-z]))/g, " ")
    .split("\n").map((line) => line.trim());
  const first = lines.findLastIndex((line) => /^1[.)]\s/.test(line));
  const second = lines.slice(first + 1).find((line) => /^2[.)]\s/.test(line));
  if (first < 0 || !second || !APPROVE_CHOICE.test(lines[first])) return false;
  const name = `(?:${reviewers.join("|")})`, names = `${name}(?: or ${name})?`;
  const offered = new RegExp(
    `^2[.)]\\s+(?:(?:(?:have|let|ask|get|start) )?${names} (?:to )?reviews? ${OBJECT}` +
      `|(?:send|give) ${OBJECT} to ${names} (?:for|to) (?:a )?review(?: it)?)` +
      `${TIMING}\\s*(?:$|[.,;:(—–]|(?:and )?then\\b|as\\b)`,
    "i",
  );
  return offered.test(second) &&
    !/\b(?:not|no|skip\w*|already|unnecessary|after\w*|once|later|until|following|when|during)\b|n['’]t\b/i
      .test(second);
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
  const model = typeof payload.model === "string" && payload.model.trim()
    ? payload.model
    : presentingModel(entries);
  const report = gate1ChoicesReport(Deno.env.get("MSG_FOR_PY") ?? "", entries, model);
  if (report) console.log(report);
}
