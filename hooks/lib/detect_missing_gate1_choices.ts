/**
 * Refuses a reply that asks Josh to approve a design without offering the other model's review.
 *
 * Requirement: publications/design-issue.md, "A second model's review at Gate 1" (interim
 * two-choice rule). Every Gate 1 presentation by Opus or Astra ends with two numbered choices:
 * approve the design, or have the other model review it first.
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
  anyOrder,
  callFolder,
  fileIn,
  type Folder,
  folderAt,
  mayBeSame,
  moves,
  type NamedFile,
  REPLACED,
  writeOrder,
} from "./command_folder.ts";
import { stripCode } from "./detect_bare_issue_refs.ts";
import { findQuestionPositions, stripNonProse } from "./detect_clear_communication_violations.ts";
import { type Command, followScript, type Kept, UNSEEN_VALUE } from "./script_run.ts";
import {
  type LoadAt,
  loadsIn,
  reorders,
  savedValues,
  showsOptions,
  unescaped,
} from "./script_values.ts";
import {
  isHumanPrompt,
  parseTranscriptJsonl,
  selectSessionModel,
  type TranscriptEntry,
} from "./select_transcript_entry.ts";
import { splitScript, type SplitText, splitWrittenText } from "./split_written_text.ts";

// Where a shell command can start: a new line, after an operator or keyword, or at the opening of a
// string that a Codex script passes on. A command that is only searched for follows a space instead.
const START =
  `(?:^|[;&|({!]|\\b(?:do|then|else|time)\\s|(?:^|[[(,:=>+?])\\s*(?:String\\.raw)?["'\`]|\\s-\\w*c\\s+["']|\\beval\\s+["']?)\\s*` +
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
  /** The files that it writes or edits, in that order. */
  changes: readonly Change[];
}

/** A file that a command writes or changes. */
interface Change {
  folder: Folder;
  path: string;
  /** Whether it surely happens, and in its place among the others. */
  sure: boolean;
  /** What the file then holds, unless this transcript does not show it. */
  text?: { parts: Runnable["parts"]; unknown: boolean; added: boolean };
}

/** What a call changed. None of it is certain if the call then fails or never runs. */
interface Effects {
  changes: Change[];
  /** The values that Codex saved, each with what it held before. */
  values: Map<string, Runnable | undefined>;
  /** The number of the call, if following it found that it saves a value. */
  saving?: number;
  /** The logs that it wrote, each with what it held before. */
  logs: Map<string, Origin | undefined>;
}

/** Something that this transcript does not show. */
const UNSEEN: Origin = {
  presents: false,
  approves: false,
  waits: false,
  unknown: true,
  changes: [],
};
/** What is left of `origin` when its text may be another one: it never counts as an approval. */
const doubtful = (origin: Origin): Origin => ({
  ...origin,
  approves: false,
  changes: origin.changes.map((one) => ({ ...one, sure: false })),
});
/** The same for a text that this transcript does not show. */
const changed = (origin: Origin): Origin => ({ ...doubtful(origin), unknown: true });
/** The presenting command in part, as when `xargs deno task` is given the rest. */
const NAMES_PRESENT = /\bdesign:(?:gate1|cli)(?![\w-])|\bdesign-issue\/cli\.ts/;

/** How a result says that its call, or a command in it, failed. */
const FAILED =
  /^Script (?:failed|error)\b|\bexit(?:_code"?| code)\W{1,3}[1-9]|\bexited with code [1-9]|\bcd: .*: No such file/im;

/** How many pieces one file is followed through before its text counts as unseen. */
const MOST_PARTS = 50;

/**
 * The same changes with one for each file, which leaves the same text behind. Scripts that run each
 * other could otherwise list a file more times than memory holds.
 */
function lastOfEach(changes: readonly Change[]): Change[] {
  const last = new Map<string, Change>();
  let newest = "";
  for (let change of changes) {
    const key = JSON.stringify([change.folder ?? null, change.path]), before = last.get(key);
    const { sure, text } = change;
    if (before && sure && text?.added) {
      // Text added to a file needs what the file held, and nothing in between may have changed it.
      const parts = [...before.text?.parts ?? [], ...text.parts];
      change = before.sure && before.text && newest === key && parts.length <= MOST_PARTS
        ? {
          ...change,
          text: { parts, unknown: before.text.unknown || text.unknown, added: before.text.added },
        }
        : { ...change, sure: false };
    }
    last.delete(key);
    last.set(key, change);
    newest = key;
  }
  return [...last.values()];
}

function combine(origins: readonly Origin[]): Origin {
  return {
    presents: origins.some((one) => one.presents),
    approves: origins.some((one) => one.approves),
    waits: origins.some((one) => one.waits),
    unknown: origins.some((one) => one.unknown),
    changes: lastOfEach(origins.flatMap((one) => one.changes)),
  };
}

/** Text that a later command can run: a script file, or a value that Codex saved. */
interface Runnable {
  parts: { text: string; altered: boolean }[];
  /** It can also hold something this transcript does not show. */
  unknown: boolean;
  /** Its text is a Codex script. */
  script: boolean;
  /** It may hold something else, so it approves nothing and names no folder. */
  doubted?: boolean;
  /** It is an object that shows the name of every option in it. */
  shown?: boolean;
  /** What the values that it was made from held at that moment. */
  held?: Held;
  /** Tells it apart from another value under the same name. */
  id?: number;
}

/** Saved values as they were at one moment. One that did not exist yet has no value. */
type Held = ReadonlyMap<string, Runnable | undefined>;
const NOTHING_HELD: Held = new Map();

/** A change to a file, and where the text that makes it stands. */
type Write = Change & { at: number };

/** What is left once `text` reaches its command at `run`, or its own end. */
function changesBy(text: string, writes: readonly Write[], run?: number): Change[] {
  const place = ({ at }: Write) => Number.isNaN(at) ? Infinity : at;
  const ordered: Change[] = [], anytime: Change[] = [];
  for (const { at, ...write } of [...writes].sort((one, other) => place(one) - place(other) || 0)) {
    const order = writeOrder(text, at, write.path, run);
    if (order === "before") ordered.push(write);
    else if (order === "perhaps") ordered.push({ ...write, sure: false });
    // A write that can happen at any time can also replace what was written for certain.
    else if (order === "anytime") anytime.push({ ...write, sure: false });
  }
  return lastOfEach([...ordered, ...anytime]);
}

/** A script file that some text runs, the folder that it runs from and where the text names it. */
interface ScriptRun {
  file: NamedFile;
  from: Folder;
  at: number;
}

/** How many scripts one call may lead to before the rest count as unseen. */
const MOST_READS = 500;

/**
 * Follows each result back to the command that printed it. The command can sit in the call itself,
 * in a value Codex saved earlier, in a script file, or in an earlier call that was still running or
 * wrote its output to a file this turn. Reading an old log reaches none of these.
 */
class CommandTrace {
  #calls = new Map<string, Origin>();
  /** What each call changed, until its result tells whether it ran. */
  #effects = new Map<string, Effects>();
  #saved = new Map<string, Runnable>();
  /** What following each script found that it saved, and the number of the call that saved it. */
  #values = new Map<string, { value: Kept; call: number }>();
  #callCount = 0;
  /** The saved values that the text being read took at an earlier moment. */
  #held: Held = NOTHING_HELD;
  #lastId = 0;
  #scripts = new Map<string, Runnable>();
  #logs = new Map<string, Origin>();
  #running: { ids: Set<string>; origin: Origin }[] = [];
  /** What each script and saved value does from each folder, until one of them changes. */
  #reads = new Map<string, Origin>();
  #reading = new Set<string>();
  #readsLeft = MOST_READS;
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

  /** What a saved value holds for the text being read. */
  #value(key: string): Runnable | undefined {
    return this.#held.has(key) ? this.#held.get(key) : this.#saved.get(key);
  }

  /**
   * Records each value that a script saves. One that is made from another keeps what that one held
   * then, so it stays the same when the other is replaced. Returns what the script's own loads find,
   * as one that stands before a `store` still gets the older value.
   */
  #store(own: string): { keys: Set<string>; before: Effects["values"]; held: Held } {
    const before: Effects["values"] = new Map(), made: { key: string; at: number }[] = [];
    const versions: (LoadAt & { value: Runnable })[] = [];
    /** The value under `key` once the script reaches `at`. */
    const asOf = (key: string, at: number): Runnable | undefined => {
      const last = versions.findLast((one) => one.key === key && one.at < at)?.value;
      return last ?? (before.has(key) ? before.get(key) : this.#saved.get(key));
    };
    for (const { key, at, value, sure, changed, held, ...rest } of savedValues(own)) {
      // A script that perhaps skips this leaves the older value, if there is one.
      const older = this.#saved.get(key), kept = sure ? undefined : older;
      const saved: Runnable = {
        parts: [
          ...kept?.parts.map(({ text }) => ({ text, altered: true })) ?? [],
          { text: value, altered: !!kept },
        ],
        // The script shows every command that the value could have been changed to.
        unknown: !!kept || (changed && NAMES_PRESENT.test(own)),
        script: true,
        doubted: changed,
        ...rest,
        held: new Map(held.map((one) => [one.key, asOf(one.key, one.at)])),
        id: ++this.#lastId,
      };
      if (!before.has(key)) before.set(key, older);
      versions.push({ key, at, value: saved });
      made.push({ key, at });
      this.#saved.set(key, saved);
      this.#reads.clear();
    }
    const held = new Map<string, Runnable | undefined>();
    const loads = made.length ? loadsIn(own) : [], unordered = reorders(own);
    for (const key of before.keys()) {
      const stores = made.filter((one) => one.key === key).map(({ at }) => at);
      const found = new Set(
        loads.filter((one) => one.key === key).map(({ at }) =>
          unordered && at < stores.at(-1)! ? undefined : asOf(key, at)
        ),
      );
      const [only] = found;
      if (found.size === 1 && (only || !unordered)) held.set(key, only);
      // It can hold either value, so neither is certain.
      else if (found.size) {
        held.set(key, { ...this.#saved.get(key)!, unknown: true, doubted: true });
      }
    }
    return { keys: new Set(before.keys()), before, held };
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

  /** Makes one change. A file that it perhaps left alone is no longer certain. */
  #apply({ folder, path, sure, text }: Change) {
    if (sure && text) this.#save(folder, path, text.parts, text.unknown, text.added);
    else this.#alter(folder, path);
  }

  /** The same for a log that another path could name. */
  #doubtLog(folder: Folder, path: string, exact = false) {
    const { path: file } = fileIn(folder, path);
    for (const [log, origin] of this.#logs) {
      if ((exact || log !== file) && mayBeSame(log, file)) this.#logs.set(log, changed(origin));
    }
  }

  /** Notes what a file now holds the output of, or that it holds none. */
  #log(folder: Folder, path: string, sure: boolean, origin?: Origin) {
    const file = fileIn(folder, path), before = this.#logs.get(file.path);
    // A command that perhaps did not run leaves the older output in place.
    if (!sure && before) origin = combine([before, ...origin ? [origin] : []]);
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
    this.#readsLeft = MOST_READS;
    const logs = new Map(this.#logs);
    const { keys, before: values, held } = this.#store(script ? own : "");
    this.#held = held;
    const runs = !RUNS_NOTHING.test(String(name));
    const parts: SplitText = runs
      ? split(own, script)
      : { commands: own, written: [], edited: [], possible: [], unknown: false };
    const { commands: text, written } = parts;
    const said = typeof input === "string" ? input : JSON.stringify(input) ?? "";
    const from = this.#moving.size ? undefined : this.#start;
    const folder = runs ? this.#folder(`${name}\n${said}`, script, from, keys) : from;
    const follow = (lead: string) => folderAt(lead, lead.length, folder);
    const happens = (at: number, path: string) => writeOrder(text, at, path) === "before";
    const writes: Write[] = [
      ...runs ? this.#writes(parts, folder) : [],
      ...patchedPaths(String(name), input, own).map(({ path, at }) => ({
        folder: folderAt(own, at, folder),
        path,
        at: NaN,
        sure: true,
      })),
    ];
    const outputs = (runs ? writtenPaths(text) : []).map(({ path, at }) => ({
      folder: folderAt(text, at, folder),
      path,
      at,
    }));
    for (const { folder, path } of writes) if (!REPLACED.test(path)) this.#doubtLog(folder, path);
    for (const { path, lead, added } of written) {
      if (!added) this.#log(follow(lead), path, happens(unescaped(lead).length, path));
    }
    if (!runs) { for (const write of writes) this.#apply(write); }
    const followed = script ? this.#follow(String(input), from, folder) : undefined;
    const origins = [runs ? this.#readParts(own, parts, folder, writes, script) : combine([])];
    this.#held = NOTHING_HELD;
    if (followed) {
      // A script approves only with a command that it surely runs. Its text can hold others.
      const { presents, approves } = followed;
      origins[0] = { ...origins[0], presents: origins[0].presents || presents, approves };
    }
    for (const change of origins[0].changes) {
      if (!REPLACED.test(change.path)) this.#doubtLog(change.folder, change.path, true);
      // What is written to a path that the shell fills in says nothing about the other scripts.
      if (change.sure || !change.text || !REPLACED.test(change.path)) this.#apply(change);
      else this.#save(change.folder, change.path, [], true);
    }
    origins.push(...this.#logged(text, folder));
    if (origins[0].waits) {
      const words = new Set(own.match(/[\w-]+/g));
      for (const { ids, origin } of this.#running) {
        if ([...ids].some((one) => words.has(one))) origins.push(origin);
      }
    }
    const origin = combine(origins);
    const logged = origin.presents || origin.approves || origin.unknown ? origin : undefined;
    for (const { folder, path, at } of outputs) {
      if (!REPLACED.test(path)) this.#doubtLog(folder, path);
      this.#log(folder, path, happens(at, path), logged);
    }
    // Printed text can hold the output of a command that ran inside it.
    for (const { path, lead, uncertain } of written) {
      if (uncertain && logged) this.#log(follow(lead), path, true, logged);
    }
    if (
      isRecord(input) && typeof input.file_path === "string" && typeof input.content === "string"
    ) {
      this.#save(from, input.file_path, [{ text: input.content, altered: false }]);
      writes.push({ folder: from, path: input.file_path, at: NaN, sure: true });
    }
    this.#calls.set(String(id), origin);
    this.#effects.set(String(id), {
      changes: [...writes, ...origins[0].changes],
      values,
      saving: followed?.saving,
      logs: new Map(
        [...new Set([...logs.keys(), ...this.#logs.keys()])]
          .filter((log) => logs.get(log) !== this.#logs.get(log))
          .map((log) => [log, logs.get(log)]),
      ),
    });
    // Claude Code keeps one shell, and its next row gives the folder that this leaves it in.
    if (name === "Bash" && moves(text)) {
      this.#moving.add(String(id));
      this.#start = undefined;
    }
  }

  /**
   * Follows a Codex script, started in `from`, and tells what the commands that it reaches do. They
   * are read one after the other, each with the files as they are by then. `shown` is the folder that
   * the script's text gives. A command runs there or nowhere that is certain.
   */
  #follow(
    source: string,
    from: Folder,
    shown: Folder,
  ): { presents: boolean; approves: boolean; saving?: number } {
    const call = ++this.#callCount;
    const run = followScript(source, (key) => this.#values.get(key)?.value ?? UNSEEN_VALUE);
    // Nothing shows what a script saved that cannot be read, or under a name that is not known.
    if (!run || run.saved.has(undefined)) this.#values.clear();
    for (const [key, value] of run?.saved ?? []) {
      if (key !== undefined) this.#values.set(key, { value, call });
    }
    const folderOf = ({ folder, moved }: Command): Folder => {
      if (moved || shown === undefined || (folder && REPLACED.test(folder))) return undefined;
      const named = folder ? fileIn(from, folder) : undefined;
      if (named && !named.certain) return undefined;
      return (named ? named.path : from) === shown ? shown : undefined;
    };
    const commands = (run?.commands ?? []).filter(({ text }) => text !== undefined);
    const before = this.#scripts, reads = this.#reads;
    this.#scripts = new Map(before);
    this.#reads = new Map();
    const read = (one: Command) => this.#read(one.text!, false, folderOf(one));
    // Commands that run at the same time can change a file before or after another one uses it.
    if (commands.some(({ overlaps }) => overlaps)) {
      for (const change of commands.flatMap((one) => read(one).changes)) {
        this.#alter(change.folder, change.path);
      }
    }
    let presents = false, approves = false;
    for (const one of commands) {
      const origin = read(one), sure = one.sure && !one.overlaps;
      presents ||= origin.presents;
      approves ||= one.sure && origin.approves;
      for (const change of origin.changes) this.#apply({ ...change, sure: change.sure && sure });
    }
    this.#scripts = before;
    this.#reads = reads;
    return { presents, approves, ...(run?.saved.size ? { saving: call } : {}) };
  }

  /** Notes that a call may have changed nothing, or stopped before all of its changes. */
  #doubt({ changes, values, saving, logs }: Effects) {
    // Every value saved since then can be made from one that this call saved.
    for (const [key, { call }] of this.#values) {
      if (saving !== undefined && call >= saving) this.#values.delete(key);
    }
    for (const { folder, path } of changes) {
      // A path that the shell fills in was in doubt from the start.
      if (!REPLACED.test(path)) this.#alter(folder, path);
    }
    for (const [key, before] of values) {
      // A copy that was made from it since then is in the same doubt.
      const saved = this.#saved.get(key)!;
      Object.assign(saved, {
        parts: [...before?.parts ?? [], ...saved.parts].slice(-MOST_PARTS),
        unknown: saved.unknown || !!before?.unknown,
        doubted: true,
      });
    }
    for (const [log, before] of logs) {
      const held = [before, this.#logs.get(log)].filter((one) => one !== undefined);
      this.#logs.set(log, changed(combine(held)));
    }
    this.#reads.clear();
  }

  /** Whether this result left a design waiting, or nothing when it says neither. */
  result(id: unknown, output: string, failed = false): boolean | undefined {
    this.#moving.delete(String(id));
    const effects = this.#effects.get(String(id));
    this.#effects.delete(String(id));
    if (effects && (failed || FAILED.test(output))) this.#doubt(effects);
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
   * The folder that a call or a saved value names. Options loaded from a value that Codex saved are
   * read with it when it shows all of them, unless this same script saves that value again.
   */
  #folder(input: string, script: boolean, from: Folder, again = new Set<string>()): Folder {
    if (!script) return callFolder(input, from);
    const loaded: string[] = [];
    const text = input.replace(
      /(\.\.\.\s*)?\bload\(\s*(["'`])(.+?)\2\s*\)(?=(\s*[,}])?)/g,
      (all, copied, _, key, whole) => {
        const saved = this.#value(key);
        if (!saved || saved.unknown || saved.doubted || again.has(key)) return all;
        const value = saved.parts.map((one) => one.text).join("\n");
        loaded.push(value);
        return copied && whole && saved.shown ? "" : all;
      },
    );
    const known = (key: string) => {
      const saved = this.#value(key);
      return !!saved?.shown && !saved.unknown && !saved.doubted && !again.has(key);
    };
    if (!showsOptions(input, known)) return undefined;
    return callFolder([text, ...loaded].join("\n"), from, true);
  }

  /** The files that the commands in `parts` write or edit. */
  #writes({ commands: text, written, edited }: SplitText, folder: Folder): Write[] {
    const place = (lead: string) => ({
      folder: folderAt(lead, lead.length, folder),
      at: unescaped(lead).length,
      sure: true,
    });
    return [
      ...written.map(({ path, lead, content, added, uncertain, altered }) => ({
        ...place(lead),
        path,
        text: { parts: [{ text: content, altered }], unknown: uncertain, added },
      })),
      ...edited.map(({ path, lead }) => ({ ...place(lead), path })),
      // What a program wrote is not in the transcript, so running it later could do anything.
      ...writtenPaths(text).map(({ path, at }) => ({
        folder: folderAt(text, at, folder),
        path,
        at,
        sure: true,
        text: { parts: [], unknown: true, added: false },
      })),
    ];
  }

  /**
   * What some text does, with every script that it runs read as it stood at that moment. The changes
   * are those that the whole text leaves behind, the ones made by its scripts included.
   */
  #readParts(
    source: string,
    parts: SplitText,
    folder: Folder,
    writes: readonly Write[],
    script: boolean,
  ): Origin {
    const text = parts.commands, scripts = this.#ran(text, folder), loads = /\bload\(/.test(source);
    const readAt = (at: number, all: readonly Write[], read: () => Origin): Origin => {
      const changes = changesBy(text, all, at);
      if (!changes.length) return read();
      const before = this.#scripts, reads = this.#reads;
      this.#scripts = new Map(before);
      this.#reads = new Map();
      for (const change of changes) this.#apply(change);
      const origin = read();
      this.#scripts = before;
      this.#reads = reads;
      return origin;
    };
    const madeBy = (origin: Origin, at: number) => origin.changes.map((one) => ({ ...one, at }));
    /** The place where a saved value runs is unknown. */
    const readOwn = (all: readonly Write[]) =>
      readAt(NaN, loads ? all : [], () => this.#readText(source, parts, folder, script));
    let own = readOwn(writes);
    const ran = scripts.map(() => combine([])), repeats = anyOrder(text);
    const made = (but?: number) => [
      ...writes,
      ...madeBy(own, NaN),
      ...ran.flatMap((one, index) => index === but ? [] : madeBy(one, scripts[index].at)),
    ];
    const readScripts = () =>
      scripts.forEach((one, index) => {
        // Its own changes come after it, unless it can run again.
        const all = made(repeats ? undefined : index);
        ran[index] = readAt(one.at, all, () => this.#run(one));
      });
    readScripts();
    // A script can also meet the changes of one that stands after it.
    if (repeats && ran.some(({ changes }) => changes.length)) readScripts();
    if (loads && ran.some(({ changes }) => changes.length)) own = readOwn(made());
    return { ...combine([own, ...ran]), changes: changesBy(text, made()) };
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
    const name = JSON.stringify([key, saved?.id ?? null]);
    if (!saved || this.#reading.has(name)) return UNSEEN;
    // Text that was added to a file runs after what the file held.
    const parts = saved.script || saved.parts.some(({ altered }) => altered)
      ? saved.parts
      : [{ text: saved.parts.map(({ text }) => text).join("\n"), altered: false }];
    const id = JSON.stringify([name, folder ?? null]);
    let origin = this.#reads.get(id);
    if (!origin) {
      if (this.#readsLeft-- <= 0) return UNSEEN;
      this.#reading.add(name);
      const held = this.#held;
      this.#held = saved.held ?? NOTHING_HELD;
      origin = combine([
        ...parts.map(({ text, altered }) => {
          const from = saved.script ? this.#folder(text, true, folder) : folder;
          const part = this.#read(text, saved.script, from);
          return altered ? changed(part) : part;
        }),
        ...saved.unknown ? [UNSEEN] : [],
      ]);
      if (saved.doubted) origin = doubtful(origin);
      this.#held = held;
      this.#reading.delete(name);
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
    const origin = this.#readParts(
      source,
      parts,
      folder,
      this.#writes(parts, folder),
      script,
    );
    return { ...origin, changes: origin.changes.filter(({ path }) => !REPLACED.test(path)) };
  }

  /** The same without the script files that it runs or writes. */
  #readText(
    source: string,
    parts: SplitText,
    folder: Folder,
    script: boolean,
  ): Origin {
    const { commands: text, possible, unknown } = parts;
    // Text that a program might run can have presented a design. It never counts as an approval.
    const mightPresent = possible.some((one) => {
      const { presents, unknown } = this.#read(one, false, undefined);
      return presents || unknown || NAMES_PRESENT.test(one);
    });
    const origins: Origin[] = [{
      presents: RUNS_PRESENT.test(text),
      // `#follow` tells this for a script.
      approves: !script && RUNS_APPROVE.test(text),
      waits: /\b(?:write_stdin|wait|TaskOutput|BashOutput)\b/.test(text),
      unknown: unknown || mightPresent || [...source.matchAll(/\bload\(\s*(["'`])(.+?)\1\s*\)/g)]
        .some((match) => !this.#value(match[2])),
      changes: [],
    }];
    if (/\bload\(/.test(source)) {
      const named = [/(["'`])([^"'`\n]+)\1/g, /\bload\(\s*(["'`])(.+?)\1/g]
        .flatMap((quoted) => [...source.matchAll(quoted)].map((match) => match[2]));
      for (const key of new Set(named)) {
        const saved = this.#value(key);
        if (saved) origins.push(this.#use(`value ${key}`, saved, folder));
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
        open = trace.result(
          block.tool_use_id,
          outputText(block.content),
          block.is_error === true,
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
