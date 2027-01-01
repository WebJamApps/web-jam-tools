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

import { normalize } from "node:path";
import {
  callFolder,
  fileIn,
  type Folder,
  folderAt,
  mayBeSame,
  moves,
  type NamedFile,
  REPLACED,
  writtenFirst,
} from "./command_folder.ts";
import { stripCode } from "./detect_bare_issue_refs.ts";
import { findQuestionPositions, stripNonProse } from "./detect_clear_communication_violations.ts";
import {
  isHumanPrompt,
  parseTranscriptJsonl,
  selectSessionModel,
  type TranscriptEntry,
} from "./select_transcript_entry.ts";
import {
  expressionAt,
  splitScript,
  type SplitText,
  splitWrittenText,
} from "./split_written_text.ts";

// Where a shell command can start: a new line, after an operator or keyword, or at the opening of a
// string that a Codex script passes on. A command that is only searched for follows a space instead.
const START =
  `(?:^|[;&|({!]|\\b(?:do|then|else|time)\\s|(?:^|[[(,:=>+?])\\s*["'\`]|\\s-\\w*c\\s+["']|\\beval\\s+["']?)\\s*` +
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

/** The text a tool call ran, and whether it is a Codex script or the values of a structured input. */
function callText(name: unknown, input: unknown): { text: string; script: boolean } {
  let values = input, script = false;
  if (typeof input === "string") {
    try {
      values = JSON.parse(input);
    } catch {
      script = /\b(?:tools\.|await\b|(?:store|load|text)\()/.test(input);
    }
  }
  return { text: `${name}\n${flatten(values)}`, script };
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

/** A path in some text, and where it stands there. */
interface PathAt {
  path: string;
  at: number;
}

/** The first capture of a match, with its place. It always ends the match. */
const captured = (match: RegExpMatchArray): PathAt => ({
  path: match[1],
  at: match.index! + match[0].length - match[1].length,
});

/** The files a command writes, by redirect or `tee`. */
function writtenPaths(text: string): PathAt[] {
  return [...text.matchAll(/(?:(?<![=-])>>?|\btee\s(?:\s*-a\s)?)\s*["']?([^\s"'`;|&<>()]{3,})/g)]
    .map(captured).filter(({ path }) => !path.startsWith("/dev/"));
}

/** Each file that an edit or a patch changes. */
function patchedPaths(name: string, input: unknown, own: string): PathAt[] {
  if (RUNS_NOTHING.test(name)) {
    return /^(?:Multi)?Edit$/.test(name) && isRecord(input)
      ? [{ path: String(input.file_path), at: 0 }]
      : [];
  }
  return [...own.matchAll(/\*\*\* Update File: ((?:(?!\\n)[^\n"'`])+)/g)].map((one) => ({
    path: one[1].trim(),
    at: one.index,
  }));
}

/** `text` with each path in it written the shortest way. */
function shortPaths(text: string): string {
  return text.replace(/[^\s"'`;|&<>()=]*\/[^\s"'`;|&<>()=]*/g, (path) => normalize(path));
}

/** Whether `text` names this exact file. A full stop can end the sentence or start an extension. */
function mentions(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    if (
      !/[\w.-]/.test(text[at - 1] ?? "") && !/^(?:[\w-]|\.\w)/.test(text.slice(at + path.length))
    ) return true;
  }
  return false;
}

/** Every word in `text` that could be a path to a file called `name`. */
function pathsTo(name: string, text: string): PathAt[] {
  return [...text.matchAll(/[^\s"'`;|&<>()=]+/g)].map((match) => ({
    path: match[0].replace(/[.,:]+$/, ""),
    at: match.index,
  })).filter(({ path }) => path.split("/").pop() === name);
}

/** A tool call, saved value or file, split into what it runs and what it only writes or prints. */
function split(source: string, script: boolean): SplitText {
  const parts = script ? splitScript(source) : splitWrittenText(source);
  return { ...parts, commands: unescaped(parts.commands) };
}

/** A program in a command can hold its own strings, so their escapes are read as well. */
const unescaped = (text: string) => text.replace(/\\n/g, "\n").replace(/\\(["'`])/g, "$1");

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
  /** The files that it writes or edits. */
  changes: readonly { folder: Folder; path: string }[];
}

/** Something that this transcript does not show. */
const UNSEEN: Origin = {
  presents: false,
  approves: false,
  waits: false,
  unknown: true,
  changes: [],
};
/** What is left of `origin` once its text may have changed: it never counts as an approval. */
const changed = (origin: Origin): Origin => ({ ...origin, approves: false, unknown: true });
/** The presenting command in part, as when `xargs deno task` is given the rest. */
const NAMES_PRESENT = /\bdesign:(?:gate1|cli)(?![\w-])|\bdesign-issue\/cli\.ts/;

function combine(origins: readonly Origin[]): Origin {
  return {
    presents: origins.some((one) => one.presents),
    approves: origins.some((one) => one.approves),
    waits: origins.some((one) => one.waits),
    unknown: origins.some((one) => one.unknown),
    changes: origins.flatMap((one) => one.changes),
  };
}

/** Text that a later command can run: a script file, or a value that Codex saved. */
interface Runnable {
  parts: { text: string; altered: boolean }[];
  /** It can also hold something this transcript does not show. */
  unknown: boolean;
  /** Its text is a Codex script. */
  script: boolean;
}

/** A file that one call writes or changes, and where its text does so. */
interface Write {
  folder: Folder;
  path: string;
  at: number;
  /** Records what the file then holds. */
  apply: () => void;
}

/** A script file that some text runs, the folder that it runs from and where the text names it. */
interface ScriptRun {
  file: NamedFile;
  from: Folder;
  at: number;
}

/**
 * Follows each result back to the command that printed it. The command can sit in the call itself,
 * in a value Codex saved earlier, in a script file, or in an earlier call that was still running or
 * wrote its output to a file this turn. Reading an old log reaches none of these.
 */
class CommandTrace {
  #calls = new Map<string, Origin>();
  #saved = new Map<string, Runnable>();
  #scripts = new Map<string, Runnable>();
  #logs = new Map<string, Origin>();
  #running: { ids: Set<string>; origin: Origin }[] = [];
  /** What each script and saved value does from each folder, until one of them changes. */
  #reads = new Map<string, Origin>();
  #reading = new Set<string>();
  #start: Folder = "";
  /** Calls still running that can leave the shell in another folder. */
  #moving = new Set<string>();

  newTurn() {
    this.#logs.clear();
    this.#moving.clear();
  }

  /** Notes the folder that the transcript gives for the commands that follow. */
  startIn(folder: unknown) {
    if (typeof folder === "string" && folder) this.#start = normalize(folder);
  }

  /** Records what a script now holds. The same file under another path is no longer certain. */
  #save(folder: Folder, path: string, parts: Runnable["parts"], unknown = false, added = false) {
    const file = fileIn(folder, path);
    const before = added ? this.#scripts.get(file.path) ?? { parts: [], unknown: true } : undefined;
    if (!REPLACED.test(path)) this.#alter(folder, path);
    this.#reads.clear();
    // Without its folder, no later command can be shown to run this file.
    if (!file.certain) return;
    this.#scripts.set(file.path, {
      parts: [...before?.parts ?? [], ...parts],
      unknown: unknown || !!before?.unknown,
      script: false,
    });
  }

  /** Notes that a script may not hold what this transcript last showed. */
  #alter(folder: Folder, path: string) {
    const { path: file } = fileIn(folder, path);
    this.#reads.clear();
    for (const [script, { parts, script: isScript }] of this.#scripts) {
      if (!mayBeSame(script, file)) continue;
      const altered = parts.map(({ text }) => ({ text, altered: true }));
      this.#scripts.set(script, { parts: altered, unknown: true, script: isScript });
    }
  }

  /** The same for a log that another path could name. */
  #doubtLog(folder: Folder, path: string, exact = false) {
    const { path: file } = fileIn(folder, path);
    for (const [log, origin] of this.#logs) {
      if ((exact || log !== file) && mayBeSame(log, file)) this.#logs.set(log, changed(origin));
    }
  }

  /** Notes what a file now holds the output of, or that it holds none. */
  #log(folder: Folder, path: string, origin?: Origin) {
    const file = fileIn(folder, path);
    if (origin) this.#logs.set(file.path, file.certain ? origin : changed(origin));
    else this.#logs.delete(file.path);
  }

  /** What the commands whose output `text` names did. */
  #logged(text: string, folder: Folder): Origin[] {
    const named = this.#logs.size ? shortPaths(text) : "";
    return [...this.#logs].flatMap(([log, origin]) => {
      if (log.startsWith("/") && mentions(named, log)) return [origin];
      const name = log.split("/").pop()!.replace(/^\*/, "");
      const files = pathsTo(name, text).map(({ path, at }) =>
        fileIn(folderAt(text, at, folder), path)
      );
      if (files.some((one) => one.certain && one.path === log)) return [origin];
      return files.some((one) => mayBeSame(one.path, log)) ? [changed(origin)] : [];
    });
  }

  call(id: unknown, name: unknown, input: unknown) {
    const { text: own, script } = callText(name, input);
    for (const [key, value] of script ? savedValues(own) : []) {
      this.#saved.set(key, {
        parts: [{ text: value, altered: false }],
        unknown: false,
        script: true,
      });
      this.#reads.clear();
    }
    const runs = !RUNS_NOTHING.test(String(name));
    const parts: SplitText = runs
      ? split(own, script)
      : { commands: own, written: [], edited: [], possible: [], unknown: false };
    const { commands: text, written, edited } = parts;
    const said = typeof input === "string" ? input : JSON.stringify(input) ?? "";
    const from = this.#moving.size ? undefined : this.#start;
    const folder = runs ? callFolder(`${name}\n${said}`, from) : from;
    const follow = (lead: string) => folderAt(lead, lead.length, folder);
    const writes: Write[] = [
      ...written.map(({ path, lead, content, added, uncertain, altered }) => ({
        folder: follow(lead),
        path,
        at: unescaped(lead).length,
        apply: () => this.#save(follow(lead), path, [{ text: content, altered }], uncertain, added),
      })),
      ...edited.map(({ path, lead }) => ({
        folder: follow(lead),
        path,
        at: unescaped(lead).length,
        apply: () => this.#alter(follow(lead), path),
      })),
      ...patchedPaths(String(name), input, own).map(({ path, at }) => ({
        folder: folderAt(own, at, folder),
        path,
        at: NaN,
        apply: () => this.#alter(folderAt(own, at, folder), path),
      })),
    ];
    for (const { folder, path } of writes) if (!REPLACED.test(path)) this.#doubtLog(folder, path);
    for (const { path, lead, added } of written) if (!added) this.#log(follow(lead), path);
    // What a program wrote is not in the transcript, so running it later could do anything.
    const outputs = (runs ? writtenPaths(text) : []).map(({ path, at }) => ({
      folder: folderAt(text, at, folder),
      path,
      at,
    }));
    writes.push(...outputs.map((one) => ({
      ...one,
      apply: () => this.#save(one.folder, one.path, [], true),
    })));
    if (!runs) { for (const { apply } of writes) apply(); }
    const origins = runs ? this.#readCall(own, parts, folder, writes) : [combine([])];
    origins.push(...this.#logged(text, folder));
    if (origins[0].waits) {
      const words = new Set(own.match(/[\w-]+/g));
      for (const { ids, origin } of this.#running) {
        if ([...ids].some((one) => words.has(one))) origins.push(origin);
      }
    }
    const origin = combine(origins);
    const logged = origin.presents || origin.approves || origin.unknown ? origin : undefined;
    for (const { folder, path } of outputs) {
      if (!REPLACED.test(path)) this.#doubtLog(folder, path);
      this.#log(folder, path, logged);
    }
    // Printed text can hold the output of a command that ran inside it.
    for (const { path, lead, uncertain } of written) {
      if (uncertain && logged) this.#log(follow(lead), path, logged);
    }
    if (
      isRecord(input) && typeof input.file_path === "string" && typeof input.content === "string"
    ) this.#save(from, input.file_path, [{ text: input.content, altered: false }]);
    this.#calls.set(String(id), origin);
    // Claude Code keeps one shell, and its next row gives the folder that this leaves it in.
    if (name === "Bash" && moves(text)) {
      this.#moving.add(String(id));
      this.#start = undefined;
    }
  }

  /** Whether this result left a design waiting, or nothing when it says neither. */
  result(id: unknown, output: string): boolean | undefined {
    this.#moving.delete(String(id));
    const origin = this.#calls.get(String(id)) ?? UNSEEN;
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

  /**
   * What each part of a call does, with every script read as it stood when the call ran it. The
   * files are then left as the whole call leaves them.
   */
  #readCall(source: string, parts: SplitText, folder: Folder, writes: readonly Write[]): Origin[] {
    const text = parts.commands, scripts = this.#ran(text, folder);
    const place = ({ at }: { at: number }) => Number.isNaN(at) ? Infinity : at;
    const sorted = (all: Write[]) => all.sort((one, other) => place(one) - place(other));
    /** The files that a script changes, in place of the command that runs it. */
    const changedBy = (origin: Origin, at: number): Write[] =>
      origin.changes.map(({ folder, path }) => ({
        folder,
        path,
        at,
        apply: () => this.#alter(folder, path),
      }));
    const before = this.#scripts;
    const readAt = (at: number, all: readonly Write[], read: () => Origin): Origin => {
      if (!all.length) return read();
      this.#scripts = new Map(before);
      const doubtful: Write[] = [];
      for (const write of all) {
        const first = writtenFirst(text, write.at, at);
        if (first) write.apply();
        else if (first === undefined) doubtful.push(write);
      }
      // A write that can happen at any time can also replace what was written for certain.
      for (const { folder, path } of doubtful) this.#alter(folder, path);
      const origin = read();
      this.#scripts = before;
      this.#reads.clear();
      return origin;
    };
    /** Every part, when the call makes these changes. The place where a saved value runs is unknown. */
    const readAll = (all: readonly Write[]) => [
      readAt(NaN, /\bload\(/.test(source) ? all : [], () => this.#readText(source, parts, folder)),
      ...scripts.map((one) => readAt(one.at, all, () => this.#run(one))),
    ];
    let all = sorted([...writes]), origins = readAll(all);
    const changes = origins.flatMap((one, index) => changedBy(one, scripts[index - 1]?.at ?? NaN));
    if (changes.length) {
      // A script can run a file before or after writing it, and so can the scripts after it.
      all = sorted([...writes, ...changes]);
      origins = readAll(all);
    }
    for (const { apply } of all) apply();
    for (const { folder, path } of changes) this.#doubtLog(folder, path, true);
    return origins;
  }

  /** Each script file that `text` runs. */
  #ran(text: string, folder: Folder): ScriptRun[] {
    return [...text.matchAll(RUNS_SCRIPT)].map(captured)
      .filter(({ path }) => !OWN_SCRIPT.test(path)).map(({ path, at }) => {
        const from = folderAt(text, at, folder);
        return { file: fileIn(from, path), from, at };
      });
  }

  /**
   * What a saved text does when it runs in `folder`. It is read then, so that it uses the scripts
   * as they are by that time. One that runs itself has an end this cannot see.
   */
  #use(key: string, saved: Runnable | undefined, folder: Folder): Origin {
    if (!saved || this.#reading.has(key)) return UNSEEN;
    const id = JSON.stringify([key, folder ?? null]);
    let origin = this.#reads.get(id);
    if (!origin) {
      this.#reading.add(key);
      origin = combine([
        ...saved.parts.map(({ text, altered }) => {
          const from = saved.script ? callFolder(text, folder) : folder;
          const part = this.#read(text, saved.script, from);
          return altered ? changed(part) : part;
        }),
        ...saved.unknown ? [UNSEEN] : [],
      ]);
      this.#reading.delete(key);
      this.#reads.set(id, origin);
    }
    return origin;
  }

  /** What a script file does as it stands now. */
  #run({ file, from }: ScriptRun): Origin {
    return this.#use(
      `file ${file.path}`,
      file.certain ? this.#scripts.get(file.path) : undefined,
      from,
    );
  }

  /** What `source` does in `folder`, with the saved values and script files it uses. */
  #read(source: string, script: boolean, folder: Folder): Origin {
    const parts = split(source, script);
    const { commands: text, written, edited } = parts;
    const named = <T extends { path: string }>(files: T[]) =>
      files.filter(({ path }) => !REPLACED.test(path));
    const changes = [
      ...[...named(written), ...edited].map(({ path, lead }) => ({
        folder: folderAt(lead, lead.length, folder),
        path,
      })),
      ...named(writtenPaths(text)).map(({ path, at }) => ({
        folder: folderAt(text, at, folder),
        path,
      })),
    ];
    return combine([
      { ...combine([]), changes },
      this.#readText(source, parts, folder),
      ...this.#ran(text, folder).map((one) => this.#run(one)),
    ]);
  }

  /** The same without the script files that it runs or writes. */
  #readText(source: string, parts: SplitText, folder: Folder): Origin {
    const { commands: text, possible, unknown } = parts;
    // Text that a program might run can have presented a design. It never counts as an approval.
    const mightPresent = possible.some((one) => {
      const { presents, unknown } = this.#read(one, false, undefined);
      return presents || unknown || NAMES_PRESENT.test(one);
    });
    const origins: Origin[] = [{
      presents: RUNS_PRESENT.test(text),
      approves: RUNS_APPROVE.test(text),
      waits: /\b(?:write_stdin|wait|TaskOutput|BashOutput)\b/.test(text),
      unknown: unknown || mightPresent || [...source.matchAll(/\bload\(\s*(["'`])(.+?)\1\s*\)/g)]
        .some((match) => !this.#saved.has(match[2])),
      changes: [],
    }];
    if (/\bload\(/.test(source)) {
      for (const match of source.matchAll(/(["'`])([^"'`\n]+)\1/g)) {
        const saved = this.#saved.get(match[2]);
        if (saved) origins.push(this.#use(`value ${match[2]}`, saved, folder));
      }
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
    if (entry.type === "turn_context" && isRecord(entry.payload)) trace.startIn(entry.payload.cwd);
    const item = codexItem(entry);
    if (item?.type === "function_call" || item?.type === "custom_tool_call") {
      trace.call(item.call_id, item.name, item.input ?? item.arguments);
    } else if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
      open = trace.result(item.call_id, outputText(item.output)) ?? open;
    }
    if (entry.isSidechain === true || !Array.isArray(entry.message?.content)) continue;
    trace.startIn(entry.cwd);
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
