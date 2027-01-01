/**
 * Separates what a shell command runs from the text it only writes or prints.
 *
 * `printf '%s\n' 'deno task x' | sh` runs that text, `| xargs echo` only shows it, and a program this
 * file does not know might do either. Those are three different answers: text that might run can have
 * presented a design, and only text that certainly ran can have approved one.
 *
 * Used by detect_missing_gate1_choices.ts.
 */

import {
  ASSIGN_RE,
  MAX_WRAPPER_ITERATIONS,
  MAX_WRAPPER_RECURSION_DEPTH,
  readInterpreterScript,
  resolveWrapperLayer,
  SHELL_INTERPRETER_NAMES,
  splitShellTokens,
} from "./normalize_command.ts";

/** `text` from `start` to the first of `ends` outside quotes and brackets. */
export function expressionAt(text: string, start: number, ends: string): string {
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

interface Word {
  text: string;
  /** False when the shell would replace part of it with something the text does not show. */
  known: boolean;
  /** Commands that the shell runs to build this word. */
  runs: string[];
}

interface Redirect {
  fd: string;
  op: string;
  target: Word;
}

interface Stage {
  start: number;
  words: Word[];
  redirects: Redirect[];
}

/** The expansion that starts at `at`, if one does, and the command inside it. */
function expansionAt(text: string, at: number): { end: number; runs?: string } | undefined {
  if (text[at] === "`") {
    const inside = /(?:[^`\\]|\\[\s\S])*/y;
    inside.lastIndex = at + 1;
    const runs = inside.exec(text)![0];
    return { end: at + runs.length + 2, runs };
  }
  if (text[at] !== "$") return undefined;
  const open = text[at + 1];
  if (open === "(" || open === "{") {
    const body = expressionAt(text, at + 2, open === "(" ? ")" : "}");
    const end = at + body.length + 3;
    return open === "(" && body[0] !== "(" ? { end, runs: body } : { end };
  }
  const name = /\$(?:\w+|[@*#?!$-])/y;
  name.lastIndex = at;
  return name.test(text) ? { end: name.lastIndex } : undefined;
}

/** Text in which only expansions are special, such as an unquoted heredoc or a `"` string. */
function expandable(text: string): Word {
  const word: Word = { text, known: true, runs: [] };
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    const expansion = expansionAt(text, i);
    if (!expansion) continue;
    word.known = false;
    if (expansion.runs !== undefined) word.runs.push(expansion.runs);
    i = expansion.end - 1;
  }
  return word;
}

/** Where the string that opens at `at` closes, or -1. An escape does not close it. */
function closingQuote(text: string, at: number, escapes: boolean): number {
  for (let i = at + 1; i < text.length; i++) {
    if (escapes && text[i] === "\\") i++;
    else if (escapes && text.startsWith("$(", i)) i = expansionAt(text, i)!.end - 1;
    else if (text[i] === text[at]) return i;
  }
  return -1;
}

const REDIRECT = /&>>?|<<<|<<-?|<>|[<>]&|>>|>\||[<>](?!\()/y;

/**
 * The pipeline that starts at `at`, as the shell splits it into words. It ends at an operator, at
 * `stop`, or at a quote that never closes, which is the end of a string holding this command.
 */
function readPipeline(text: string, at: number, stop = ""): { stages: Stage[]; end: number } {
  const stages: Stage[] = [{ start: at, words: [], redirects: [] }];
  let word: Word | undefined, redirect: Omit<Redirect, "target"> | undefined;
  const put = (value: string, known = true, runs: string[] = []) => {
    word ??= { text: "", known: true, runs: [] };
    word.text += value;
    word.known &&= known;
    word.runs.push(...runs);
  };
  const finish = () => {
    const stage = stages[stages.length - 1];
    if (word && redirect) stage.redirects.push({ ...redirect, target: word });
    else if (word) stage.words.push(word);
    if (word) word = redirect = undefined;
  };
  let i = at;
  while (i < text.length && text[i] !== stop) {
    const char = text[i];
    if (char === "\\") {
      if (text[i + 1] !== "\n") put(text[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (char === "'" || char === '"' || text.startsWith("$'", i)) {
      const open = char === "$" ? i + 1 : i;
      const close = closingQuote(text, open, char !== "'");
      if (close < 0) break;
      const inside = text.slice(open + 1, close);
      if (char === '"') {
        const { known, runs } = expandable(inside);
        put(inside.replace(/\\(?:\n|(["`$\\]))/g, "$1"), known, runs);
      } else put(char === "$" ? splitShellTokens(text.slice(i, close + 1))[0] ?? "" : inside);
      i = close + 1;
      continue;
    }
    const expansion = expansionAt(text, i);
    if (expansion) {
      put(
        text.slice(i, expansion.end),
        false,
        expansion.runs === undefined ? [] : [expansion.runs],
      );
      i = expansion.end;
      continue;
    }
    if (/^[<>]\($/.test(text.slice(i, i + 2))) {
      const body = expressionAt(text, i + 2, ")");
      put(text.slice(i, i + body.length + 3), false, [body]);
      i += body.length + 3;
      continue;
    }
    REDIRECT.lastIndex = i;
    const op = REDIRECT.exec(text)?.[0];
    if (op) {
      let fd = "";
      if (word && /^\d+$/.test(word.text)) {
        fd = word.text;
        word = undefined;
      } else finish();
      redirect = { fd, op };
      i += op.length;
      continue;
    }
    if (char === "|" && text[i + 1] !== "|") {
      finish();
      i += text[i + 1] === "&" ? 2 : 1;
      stages.push({ start: i, words: [], redirects: [] });
      continue;
    }
    // A pipeline can carry on after a line break that follows its `|`.
    const waiting = stages.length > 1 && !word && !stages[stages.length - 1].words.length;
    if ("|;&)".includes(char) || (char === "\n" && !waiting) || (char === "#" && !word)) break;
    if (/\s/.test(char)) finish();
    else if (char === "(") {
      finish();
      put(char, false);
      finish();
    } else put(char, !/[*?[]/.test(char) && !(char === "{" && text[i + 1] !== "}"));
    i++;
  }
  finish();
  return { stages, end: i };
}

/** What a program does with the text it is given. */
type Use = "runs" | "maybe" | "alters" | "passes";

/** Programs that can only show, change or store their input. */
const INERT = new Set(
  ("echo printf grep egrep fgrep rg sed head tail sort uniq wc tr cut column fold nl rev tac paste jq " +
    "diff cmp base64 md5sum sha1sum sha256sum od xxd hexdump true false test ls gh git curl less more " +
    "xclip xsel wl-copy pbcopy clip.exe").split(" "),
);
/** Shell words that only hand over to the command after them. */
const PREFIX = /^(?:time|exec|builtin|!)$/;

/** Whether `cat` with these arguments prints exactly its input, and no other file. */
function copiesInput(args: string[]): boolean {
  const end = args.indexOf("--");
  const isInput = (arg: string) => arg === "-" || arg === "/dev/stdin";
  return args.every((arg, at) =>
    at === end || isInput(arg) || ((end < 0 || at < end) && /^-u+$/.test(arg))
  );
}

function shellUse(args: string[], depth: number): Use {
  let readsInput = false, runsArgument = false, i = 0;
  for (; i < args.length && /^[-+]./.test(args[i]); i++) {
    const arg = args[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (/^--(?:help|version)$/.test(arg)) return "alters";
    if (/^--(?:rcfile|init-file)$/.test(arg)) i++;
    if (arg.startsWith("--")) continue;
    const on = arg[0] === "-";
    // With `-n` or `-o noexec` the shell checks the text and runs none of it.
    if (on && arg.includes("n")) return "alters";
    if (on && arg.includes("c")) runsArgument = true;
    if (on && arg.includes("s")) readsInput = true;
    if (/o/i.test(arg) && args[++i] === "noexec" && on) return "alters";
  }
  if (runsArgument) return commandUse(args[i], depth + 1);
  return readsInput || i >= args.length || /^(?:-|\/dev\/stdin)$/.test(args[i]) ? "runs" : "maybe";
}

/** What the command in a string does with the input of the shell that runs it. */
function commandUse(command: string | undefined, depth: number): Use {
  if (!command || depth > MAX_WRAPPER_RECURSION_DEPTH) return "maybe";
  const { stages, end } = readPipeline(command, 0);
  if (command.slice(end).trim()) return "maybe";
  const { use, altered } = follow(stages, depth);
  return use === "unused" ? altered ? "alters" : "passes" : use === "runs" ? "runs" : "maybe";
}

function xargsUse(options: string[], argv: string[], depth: number): Use {
  if (!argv.length || INERT.has(argv[0].split("/").pop()!)) return "alters";
  const script = argv[2];
  const shell = SHELL_INTERPRETER_NAMES.has(argv[0].split("/").pop()!) && argv[1] === "-c";
  if (!shell || argv.length > 3) return "maybe";
  // The whole text must arrive as the script: split on spaces, `sh -c` runs its first word alone.
  const whole = options.some((one) => /^(?:-0|--null|-d\S*|--delimiter\S*)$/.test(one));
  const at = options.findIndex((one) => /^-I/.test(one));
  const mark = at < 0 ? undefined : options[at].slice(2) || options[at + 1];
  if (script === undefined ? whole : script === mark) return "runs";
  return script !== undefined && mark === undefined && commandUse(script, depth + 1) === "alters"
    ? "alters"
    : "maybe";
}

function stageUse(stage: Stage, depth: number): Use {
  const parts = [...stage.words, ...stage.redirects.map((one) => one.target)];
  if (parts.some((one) => one.runs.length) || stage.words[0]?.known === false) return "maybe";
  const input = stage.redirects.findLast((one) => one.op[0] === "<" && /^0?$/.test(one.fd));
  if (input && !/^(?:0|\/dev\/stdin)$/.test(input.target.text)) return "maybe";
  let argv = stage.words.map((one) => one.text);
  for (let layer = 0; layer <= MAX_WRAPPER_ITERATIONS; layer++) {
    while (argv.length && (ASSIGN_RE.test(argv[0]) || PREFIX.test(argv[0]))) argv = argv.slice(1);
    const name = argv[0]?.split("/").pop();
    if (!name) return "maybe";
    if (SHELL_INTERPRETER_NAMES.has(name)) return shellUse(argv.slice(1), depth);
    if (name === "tee") return "passes";
    if (name === "cat") return copiesInput(argv.slice(1)) ? "passes" : "alters";
    if (INERT.has(name)) return "alters";
    if (name === "source" || name === ".") return argv[1] === "/dev/stdin" ? "runs" : "maybe";
    // `env -S` splits a string into the command, which the shared resolver skips as a value.
    if (name === "env" && argv.some((one) => /^(?:-\w*S|--split-string)/.test(one))) return "maybe";
    const inner = resolveWrapperLayer(argv);
    if (inner?.kind === "nested") return commandUse(inner.command, depth + 1);
    if (!inner) break;
    if (name === "xargs") {
      return xargsUse(argv.slice(1, argv.length - inner.argv.length), inner.argv, depth);
    }
    argv = inner.argv;
  }
  const program = readInterpreterScript(argv, true);
  return program?.script?.kind === "heredoc" && !argv.some((one) => /^-m/.test(one))
    ? "runs"
    : "maybe";
}

interface Destination {
  path: string;
  added: boolean;
  altered: boolean;
}

interface Followed {
  /** `altered` text ran, but only after a program could have changed it. */
  use: "runs" | "altered" | "maybe" | "unused";
  altered: boolean;
  files: Destination[];
}

/** Follows text given to the first stage through the rest of its pipeline. */
function follow(stages: readonly Stage[], depth = 0): Followed {
  let altered = false, use: Followed["use"] = "unused";
  const files: Destination[] = [];
  for (const stage of stages) {
    const does = stageUse(stage, depth);
    if (does === "runs") return { use: altered ? "altered" : "runs", altered, files };
    if (does === "maybe") use = "maybe";
    if (does !== "passes") altered = true;
    const save = (path: string, added: boolean) => {
      if (!path.startsWith("/dev/")) files.push({ path, added, altered });
    };
    const args = stage.words.map((one) => one.text);
    const tee = args.findIndex((one) => /^(?:\/\S*\/)?tee$/.test(one));
    if (tee >= 0) {
      const added = args.some((one) => /^(?:-\w*a\w*|--append)$/.test(one));
      for (const path of args.slice(tee + 1)) if (!path.startsWith("-")) save(path, added);
    }
    const out = stage.redirects.filter((one) =>
      /^&?>/.test(one.op) && /^1?$/.test(one.fd) &&
      !(one.op === ">&" && one.target.text === "1") && one.target.text !== "/dev/stdout"
    );
    for (const { op, target } of out) {
      if (op !== ">&" || !/^(?:\d+|-)$/.test(target.text)) save(target.text, op.includes(">>"));
    }
    // Sent elsewhere, the text never reaches the next program.
    if (out.length) break;
  }
  return { use, altered, files };
}

/** Stands for a file that the command does not name. */
const ANY_FILE = "{}";
/** Options of `sed` and `perl` that can be joined, then one that can take the rest as its value. */
const SED_OPTIONS = /^-[Enrsuz]*(?:([a-zA-Z])([\s\S]*))?$/;
const PERL_OPTIONS =
  /^-(?:[acfnpstuwSTUWX]|0(?:x[\da-fA-F]+|[0-7]*)|l[0-7]*)*(?:([a-zA-Z])([\s\S]*))?$/;

/** The files that `sed` or `perl` changes in place with these arguments. */
function inPlaceFiles(perl: boolean, args: readonly string[]): string[] {
  const operands: string[] = [];
  let inPlace = false, hasProgram = false, ended = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (ended || !/^-./.test(arg)) {
      operands.push(arg);
      ended ||= perl;
    } else if (arg === "--") ended = true;
    else if (arg.startsWith("--")) {
      const takesValue = /^--(?:e|fi|l)/.test(arg);
      inPlace ||= arg.startsWith("--i");
      hasProgram ||= /^--(?:e|fi)/.test(arg);
      if (takesValue && !arg.includes("=")) i++;
    } else {
      const [, option, value] = (perl ? PERL_OPTIONS : SED_OPTIONS).exec(arg) ?? [];
      const program = option && (perl ? "eE" : "ef").includes(option);
      inPlace ||= option === "i";
      hasProgram ||= !!program;
      if (!value && (program || option === (perl ? "I" : "l"))) i++;
    }
  }
  if (!inPlace) return [];
  const files = hasProgram ? operands : operands.slice(1);
  return files.length ? files : [ANY_FILE];
}

/** A string that another program is given to run, such as a Python helper's shell command. */
const PASSED = /(?:[[(,:=]\s*|\s-\w*c\s+|\beval\s+)(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;

/** Every file that the commands in `text`, which follow `before`, change in place. */
function editedFiles(text: string, before = ""): EditedFile[] {
  if (!/\b(?:sed|perl)\s/.test(text)) return [];
  const files = [...text.matchAll(PASSED)].flatMap((match) =>
    editedFiles(match[2], `${before}${text.slice(0, match.index)}${match[1]}`)
  );
  for (let at = 0; at < text.length;) {
    const { stages, end } = readPipeline(text, at);
    const lead = before + text.slice(0, at);
    for (const { words } of stages) {
      const names = words.map((one) => one.text);
      const program = names.findIndex((one) => /^(?:\S*\/)?g?(?:sed|perl)$/.test(one));
      if (program >= 0) {
        const edited = inPlaceFiles(names[program].endsWith("perl"), names.slice(program + 1));
        files.push(...edited.map((path) => ({ path, lead })));
        // `xargs` adds the files it was given.
        if (edited.length && names.slice(0, program).some((one) => /^(?:\S*\/)?xargs$/.test(one))) {
          files.push({ path: ANY_FILE, lead });
        }
      }
      for (const { runs } of words) {
        files.push(...runs.flatMap((one) => editedFiles(one, `${lead}(`)));
      }
    }
    // After a comment or a quote that never closes, the next command is on the next line.
    const next = /[#"'$]/.test(text[end] ?? "") ? text.indexOf("\n", end) : end;
    if (next < 0) break;
    at = next + 1;
  }
  return files;
}

const PRINTF_SPEC = /%(%|[-+ #0]*(?:\d+)?(?:\.\d+)?([a-zA-Z]))/g;

function unescapePrintf(text: string): { text: string; uncertain: boolean } {
  let uncertain = false;
  const known: Record<string, string> = {
    n: "\n",
    t: "\t",
    r: "\r",
    "\\": "\\",
    '"': '"',
    "'": "'",
  };
  const out = text.replace(/\\([\s\S])/g, (whole, char) => {
    if (!(char in known)) uncertain = true;
    return known[char] ?? whole;
  });
  return { text: out, uncertain };
}

/** What `echo` or `printf` prints for these words. `uncertain` when it could print something else. */
function renderPrinted(words: readonly Word[]): { content: string; uncertain: boolean } {
  let uncertain = false;
  const decode = (text: string) => {
    const decoded = unescapePrintf(text);
    uncertain ||= decoded.uncertain;
    return decoded.text;
  };
  const args = words.slice(1).map((one) => one.text);
  if (words[0]?.text.endsWith("echo")) {
    let escapes = false;
    while (/^-[neE]+$/.test(args[0] ?? "")) escapes = args.shift()!.includes("e") || escapes;
    const joined = args.join(" ");
    return { content: escapes ? decode(joined) : joined, uncertain };
  }
  if (args[0] === "--") args.shift();
  else if (args[0]?.startsWith("-")) return { content: args.join("\n"), uncertain: true };
  const format = args.shift() ?? "";
  const specs = [...format.matchAll(PRINTF_SPEC)].filter((one) => one[1] !== "%").length;
  let content = "";
  do {
    let last = 0;
    for (const match of format.matchAll(PRINTF_SPEC)) {
      content += decode(format.slice(last, match.index));
      last = match.index + match[0].length;
      if (match[1] === "%") content += "%";
      else {
        const arg = args.shift() ?? "";
        content += match[2] === "b" ? decode(arg) : arg;
        uncertain ||= !/^%[sb]$/.test(match[0]);
      }
    }
    content += decode(format.slice(last));
  } while (specs && args.length);
  return { content, uncertain };
}

export interface EditedFile {
  path: string;
  /** What comes before the command that names it, which can change the folder `path` starts from. */
  lead: string;
}

export interface WrittenText extends EditedFile {
  content: string;
  /** It is added to what the file already holds. */
  added: boolean;
  /** Part of it is not in the command, so the file can hold more than `content` shows. */
  uncertain: boolean;
  /** A program or format could have changed it, so the file may not run what `content` shows. */
  altered: boolean;
}

export interface SplitText {
  /** The command without the text that it only writes or prints. */
  commands: string;
  written: WrittenText[];
  /** The files that it changes in place, as the command spells them. */
  edited: EditedFile[];
  /** Text given to a program that might run it. */
  possible: string[];
  /** It runs text that the command does not show. */
  unknown: boolean;
}

const HEREDOC =
  /(?<!<)<<-?[ \t]*(["']?)([A-Za-z_]\w*)\1([^\n]*)\n(?:|([\s\S]*?)\n)\t*\2(?=\s*(?:$|[\n"'`)]))/g;
const PRINTER =
  /((?:^|[;&|({\n"'`]|\b(?:do|then|else)\s)\s*)((?:[A-Za-z_]\w*=\S*\s+)*(?:(?:command|builtin|env|time|!)\s+)*)(?:\/\S*\/)?(?:echo|printf)(?=\s)/g;
/** A command in a string that a shell runs. One built by a substitution is read where it stands. */
const NESTED =
  /(\b(?:(?:bash|sh|zsh|dash|ksh)\b[^\n;|&'"]{0,200}?\s-\w*c|eval)\s+)(?:'([^']*)'|"(?!\$\(|`)((?:[^"\\]|\\[\s\S])*)")(?=[\s;|&)]|$)/g;
const WRITER = /(?<![^\s"'`({])(?:\/\S*\/)?(?:cat|tee)(?=\s|>|$)(?!.*\s(?:cat|tee)(?:\s|>|$))/;
/** What can stand before the command on its line. `2>&1` and `&>` do not start a new command. */
const LEAD = /^.*(?:[;|]|(?<![<>])&(?!>)|[({`]|\b(?:do|then|else)\s)/;
/** The shell runs what the substitution that opens here prints. */
const RUN_BY =
  /(?:\beval|\b(?:bash|sh|zsh|dash|ksh)\b[^\n;|&]*\s-\w*c|(?:\b(?:bash|sh|zsh|source)|(?:^|\s)\.)\s+<|(?:^|[;&|\n])\s*(?=["']?\$))\s*["']?\$?\(\s*$/;
/** Something later in the command might run it. */
const MAY_RUN_BY = /(?:<|\b\w+=["']?\$)\(\s*$/;
const GROUP_END = /(?:[)}]|\b(?:done|fi|esac))(?=[^\S\n]*(?:\d*>[^|;\n]*)?\|(?!\|))/g;

export function splitWrittenText(text: string, depth = 0): SplitText {
  const result: SplitText = {
    commands: "",
    written: [],
    edited: [],
    possible: [],
    unknown: false,
  };
  if (depth > MAX_WRAPPER_RECURSION_DEPTH) return { ...result, commands: text, unknown: true };
  const shown: string[] = [];
  const nested = (source: string, lead: string) => {
    const part = splitWrittenText(source, depth + 1);
    result.written.push(...part.written.map((one) => ({ ...one, lead: lead + one.lead })));
    result.edited.push(...part.edited.map((one) => ({ ...one, lead: lead + one.lead })));
    result.possible.push(...part.possible);
    result.unknown ||= part.unknown;
    return part.commands;
  };
  /** Records where `content` goes and returns what is left of the command that handled it. */
  const place = (
    before: string,
    own: string,
    stages: Stage[],
    rest: string,
    content: string,
    { known, runs }: Pick<Word, "known" | "runs">,
    exact = true,
  ) => {
    const followed = follow(stages);
    const lead = result.commands + before;
    let use = followed.use;
    if (use === "unused" && RUN_BY.test(before)) use = followed.altered ? "altered" : "runs";
    else if (use === "unused" && MAY_RUN_BY.test(before)) use = "maybe";
    if (use === "runs" && !exact) use = "altered";
    const inside = runs.map((one) => `\n(${nested(one, `${lead}(`)})`).join("");
    const redirects = stages[0].redirects.map(({ fd, op, target }) => ` ${fd}${op} ${target.text}`);
    const tail = () => redirects.join("") + (rest ? ` |${nested(rest, lead)}` : "");
    if (use === "runs") {
      result.unknown ||= !known;
      return `${own}${inside}\n${nested(content, `${lead}(`)}\n:${tail()}`;
    }
    if (use === "unused" && followed.files.length) {
      for (const { path, added, altered } of followed.files) {
        const changed = altered || !exact;
        result.written.push({
          path,
          lead,
          content,
          added,
          uncertain: !known || changed,
          altered: changed,
        });
      }
      return own + inside;
    }
    if (use === "unused") shown.push(content);
    else {
      result.possible.push(content);
      result.unknown ||= use === "altered" || !known;
    }
    return own + inside + tail();
  };

  let at = 0, from = 0;
  /** The next place each pattern matches, kept until the reader has passed it. */
  const ahead = new Map<RegExp, RegExpExecArray | null>();
  while (true) {
    const found = [HEREDOC, PRINTER, NESTED].flatMap((pattern) => {
      let match = ahead.get(pattern);
      if (match === undefined || (match && match.index < from)) {
        pattern.lastIndex = from;
        match = pattern.exec(text);
        ahead.set(pattern, match);
      }
      return match ? [{ pattern, match }] : [];
    }).sort((one, other) => one.match.index - other.match.index)[0];
    if (!found) break;
    const { pattern, match } = found;
    const before = text.slice(at, match.index);
    if (pattern === NESTED) {
      const body = match[2] ?? match[3].replace(/\\(?:\n|(["`$\\]))/g, "$1");
      const lead = `${before}${match[1]}'`;
      result.commands += `${lead}${nested(body, result.commands + lead)}'`;
      at = from = match.index + match[0].length;
    } else if (pattern === PRINTER) {
      const start = match.index + match[1].length + match[2].length;
      const quote = match[1].trimEnd().slice(-1);
      const { stages, end } = readPipeline(text, start, /["'`]/.test(quote) ? quote : "");
      from = start + 1;
      // A heredoc further along is what the last command reads.
      if (stages.some((stage) => stage.redirects.some((one) => /^<<-?$/.test(one.op)))) continue;
      const [{ words, redirects }, ...rest] = stages;
      const { content, uncertain } = renderPrinted(words);
      result.commands += before + match[1] + place(
        before + match[1],
        ":",
        [{ start, words: [{ text: "cat", known: true, runs: [] }], redirects }, ...rest],
        rest.length ? text.slice(rest[0].start, end) : "",
        content,
        { known: words.every((one) => one.known), runs: words.flatMap((one) => one.runs) },
        !uncertain,
      );
      at = from = end;
    } else {
      const [whole, quote, , after, body = ""] = match;
      const line = text.slice(text.lastIndexOf("\n", match.index) + 1, match.index);
      const writer = WRITER.exec(line);
      // The command that reads the heredoc is the last one on its line.
      const own = writer && !/[;|]|(?<![<>])&(?!>)/.test(line.slice(writer.index))
        ? line.slice(writer.index)
        : line.replace(LEAD, "");
      const head = readPipeline(own, 0).stages[0], { stages, end } = readPipeline(after, 0);
      const first: Stage = {
        start: 0,
        words: [...head.words, ...stages[0].words],
        redirects: [...head.redirects, ...stages[0].redirects],
      };
      const pipeline = [first, ...stages.slice(1)];
      const lead = before.endsWith(own) ? before.slice(0, before.length - own.length) : before;
      if (follow([first]).use === "runs") {
        // The text can write a file of its own, so what it holds is read like any other command.
        const bodyStart = match.index + whole.indexOf("\n");
        result.commands += text.slice(at, bodyStart);
        at = from = bodyStart;
        continue;
      }
      result.commands += lead + place(
        lead,
        WRITER.exec(own)?.index === 0 ? ":" : own,
        pipeline,
        stages.length > 1 ? after.slice(stages[1].start, end) : "",
        body,
        quote ? { known: true, runs: [] } : expandable(body),
      ) + `${after.slice(end)}\n`;
      at = from = match.index + whole.length;
    }
  }
  result.commands += text.slice(at);
  result.edited.push(...editedFiles(result.commands));
  // Text printed inside a group goes wherever the whole group is sent.
  for (const end of shown.length ? result.commands.matchAll(GROUP_END) : []) {
    const { stages } = readPipeline(result.commands, end.index + end[0].length);
    if (follow(stages.slice(1)).use !== "unused") result.possible.push(...shown);
  }
  return result;
}

const ESCAPED: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v" };

/** A JavaScript string's value. */
function unescapeScript(text: string): string {
  return text.replace(
    /\\(?:u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|\r?\n|([\s\S]))/gi,
    (_, braces, four, two, one) => {
      const code = braces ?? four ?? two;
      if (code) return String.fromCodePoint(Math.min(parseInt(code, 16), 0x10ffff));
      return one === undefined ? "" : ESCAPED[one] ?? one;
    },
  );
}

/**
 * The same for the script Codex runs, which holds its shell commands in strings. Each string is read
 * as the shell would receive it, with `${load("dir")}` written as `${dir}`.
 */
export function splitScript(source: string): SplitText {
  const result: SplitText = {
    commands: "",
    written: [],
    edited: [],
    possible: [],
    unknown: false,
  };
  const add = (part: SplitText, lead: string) => {
    const placed = <T extends EditedFile>(one: T): T => ({ ...one, lead: lead + one.lead });
    result.written.push(...part.written.map(placed));
    result.edited.push(...part.edited.map(placed));
    result.possible.push(...part.possible);
    result.unknown ||= part.unknown;
    return part.commands;
  };
  let i = 0;
  while (i < source.length) {
    const skipped = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?<=[(,=:[!&|?{;\n]\s*)\/(?:[^/\\\n]|\\.)+\//y;
    skipped.lastIndex = i;
    const other = skipped.exec(source)?.[0];
    const quote = source[i];
    if (other || !"\"'`".includes(quote)) {
      result.commands += other ?? quote;
      i += other?.length ?? 1;
      continue;
    }
    const raw = source.endsWith("String.raw", i);
    const read = (text: string) => raw ? text : unescapeScript(text);
    let value = "", extra = "", from = i + 1, end = from;
    for (; end < source.length && source[end] !== quote; end++) {
      if (source[end] === "\\") end++;
      else if (source[end] === "\n" && quote !== "`") break;
      else if (quote === "`" && source.startsWith("${", end)) {
        const expression = expressionAt(source, end + 2, "}");
        const saved = /^\s*load\(\s*(["'`])(.+?)\1\s*\)\s*$/.exec(expression)?.[2];
        value += `${read(source.slice(from, end))}\${${saved ?? expression.replace(/\W+/g, "_")}}`;
        if (!saved && /\W/.test(expression)) {
          extra += ` (${add(splitScript(expression), `${result.commands}(`)})`;
        }
        end += expression.length + 2;
        from = end + 1;
      }
    }
    if (source[end] !== quote) {
      // An apostrophe in plain text opens no string.
      result.commands += quote;
      i++;
      continue;
    }
    value += read(source.slice(from, end));
    result.commands += quote + add(splitWrittenText(value), result.commands + quote) + quote +
      extra;
    i = end + 1;
  }
  return result;
}
