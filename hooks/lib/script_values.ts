/**
 * Works out what a Codex script saves with `store` and which options it gives its commands.
 *
 * A variable holds what it was declared with only while nothing can have changed it. An object can
 * also change through another name or inside a function, so any use that is not a plain read leaves
 * it in doubt, and nothing may then count as an approval.
 *
 * Used by detect_missing_gate1_choices.ts.
 */

import { anyOrder, writeOrder } from "./command_folder.ts";
import { expressionAt } from "./split_written_text.ts";

/** A `store("name", value)` in a Codex script. */
export interface SavedValue {
  key: string;
  /** What it saves, with the declarations of the variables that it uses. */
  value: string;
  /** Whether the script always reaches it. */
  sure: boolean;
  /** Whether a variable that it uses can have changed since it was declared. */
  changed: boolean;
  /** Whether it is an object that shows the name of every option in it. */
  shown: boolean;
  /** Whether one of the options that it shows is a command. */
  command?: boolean;
  /** The saved value that its own command comes from, if it loads one. */
  loads?: string;
}

/** Whether a saved value names a command, or nothing when that cannot be told. */
export type NamesCommand = (key: string) => boolean | undefined;

/** A program in a command can hold its own strings, so their escapes are read as well. */
export const unescaped = (text: string): string =>
  text.replace(/\\n/g, "\n").replace(/\\(["'`])/g, "$1");

interface Declaration {
  name: string;
  /** Where its name and its first value start. */
  at: number;
  from: number;
}

const TOKEN = /\/\/[^\n]*|\/\*[^]*?\*\/|`(?:\\[^]|[^\\`])*`|(["'])(?:\\[^]|(?!\1)[^\\\n])*\1/g;
/** The script with its comments and plain strings blanked out, each character in its place. */
const code = (script: string): string =>
  script.replace(TOKEN, (text) => text.startsWith("`") ? text : " ".repeat(text.length));

/** Matches every use of the variable `name`, which can hold a `$`. */
const usesOf = (name: string, flags = ""): RegExp =>
  new RegExp(`(?<![\\w$.])${name.replaceAll("$", "\\$&")}(?![\\w$])`, flags);

/** Every variable that a script declares with a value, the last one first. */
const declarations = (masked: string): Declaration[] =>
  [...masked.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=/g)].map((match) => ({
    name: match[1],
    at: match.index + match[0].search(/[\w$]+\s*=$/),
    from: match.index + match[0].length,
  })).reverse();

const ASSIGNED = /^\s*(?:[-+*/%&|^?<>]*=(?![=>])|\+\+|--)/;
/** Text or a number. Only a new value can change it. */
const PLAIN = /^\s*(?:(["'`])(?:\\[^]|(?!\1)[^\\])*\1\s*(?:$|\+)|[\d.]+\s*$|(?:true|false)\s*$)/;
/** A command, what one returned, or a copy of some text. Reading these hands out no object. */
const RESULT_FIELD =
  /^\.(?:(?:cmd|output|exit_code|session_id|cell_id|length)\b(?!\s*[.[(])|(?:trim|slice|split|replace|replaceAll|includes|match|startsWith|endsWith|join)\()/;
/** What can stand before a value that is only printed or copied. */
const ONLY_READS =
  /(?:\$\{|\b(?:text|notify|eval|JSON\.stringify|structuredClone|Object\.keys)\()\s*$/;

/** Whether a variable can hold something else by `end` than it was declared with. */
function mayChange(
  script: string,
  masked: string,
  { name, at, from }: Declaration,
  end: number,
  reads: readonly [number, number][],
): boolean {
  const plain = PLAIN.test(expressionAt(script, from, ";\n"));
  // A function can change it from further down.
  const last = anyOrder(script) ? masked.length : end;
  return [...masked.slice(0, last).matchAll(usesOf(name, "g"))]
    .some(({ index }) => {
      if (index === at) return false;
      const before = masked.slice(0, index), after = masked.slice(index + name.length);
      // A second variable of that name, in another block or function, could be the one in use.
      if (/\b(?:const|let|var)\s+$/.test(before)) return true;
      if (ASSIGNED.test(after) || /(?:\+\+|--)\s*$/.test(before)) return true;
      if (/^[\s\w$,.]*[\]}]+\s*=(?![=>])/.test(after)) return true;
      if (plain) return false;
      const field = RESULT_FIELD.exec(after)?.[0];
      if (field) return ASSIGNED.test(after.slice(field.length));
      if (/\.\.\.\s*$/.test(before) && /^\s*[,}]/.test(after)) return false;
      if (ONLY_READS.test(before) && /^\s*[,})]/.test(after)) return false;
      // Joined to other text it is only read.
      if (/^\s*\+/.test(after)) return false;
      return !reads.some(([start, stop]) => index >= start && index < stop) ||
        !/^\s*(?:$|[,})])/.test(after);
    });
}

/** A copy of other options, as in `...name`. */
const COPY = /^\s*\.\.\.\s*/;
/**
 * Text that starts a command with a value, after nothing but whole commands, as in
 * `cd /repo && ${value}`. An `echo` in front of the value would only print it.
 */
const STARTS_WITH = new RegExp(
  "^\\s*(?:`(?:[^\"'`$\\\\#|]*(?:&&|[;\\n]))?\\s*\\$\\{" +
    "|([\"'])[^\"'`$\\\\#|]*(?:&&|;)\\s*\\1\\s*\\+" +
    "|(?=[^\"'`]))\\s*" +
    "((?:load\\(\\s*([\"'`])[^\"'`\\\\\\n]+\\3\\s*\\)|[\\w$]+)(?:\\.cmd)?)" +
    "\\s*(?:\\}(?=[\\s;&|`])|\\+|$)",
);
/** A helper that runs the one value it is given. */
const HELPER = new RegExp(
  "^\\s*(?:async\\s*)?\\(?\\s*([\\w$]+)\\s*\\)?\\s*=>[^]*\\bexec_command\\(\\s*(?:\\1|\\{\\s*cmd\\s*:\\s*\\1" +
    "(?:\\s*,\\s*(?!cmd\\b|command\\b)[\\w$]+\\s*:\\s*[\\w$.]+)*\\s*,?\\s*\\})\\s*\\)",
);
/** The name of the option that holds the command. */
const COMMAND = /(?<![\w$-])(?:cmd|command)["'`\]]*\s*:?$/;
/** One option of an object, up to where its value starts. Anything else hides the option's name. */
const OPTION =
  /^(?:\s|\/\/[^\n]*\n|\/\*[^]*?\*\/)*(?!["'`[]*__proto__\b)(?:[\w$]+|(["'])[\w$-]+\1|\[(["'`])[\w$-]+\2\])\s*(?::|$)/;
/** The name of a saved value, when the text loads all of it and does nothing else with it. */
const loadedKey = (text: string): string | undefined =>
  /^\s*load\(\s*(["'`])([^"'`\\\n]+)\1\s*\)\s*$/.exec(text)?.[2];

/** Where each option of the object from `from` to `to` stands, if that text is one whole object. */
function optionsIn(
  script: string,
  masked: string,
  from: number,
  to: number,
): [number, number][] | undefined {
  const open = from + masked.slice(from, to).search(/\S/), options: [number, number][] = [];
  if (script[open] !== "{") return undefined;
  for (let at = open + 1;;) {
    const end = at + expressionAt(masked, at, ",}").length, last = masked[end] === "}";
    if (end >= to) return undefined;
    // A comma can also stand after the last option.
    if (!last || masked.slice(at, end).trim()) options.push([at, end]);
    if (last) return masked.slice(end + 1, to).trim() ? undefined : options;
    at = end + 1;
  }
}

/**
 * Whether the text from `from` to `to` is one object that shows the name of every option in it. A
 * name that is worked out, escaped or given by a function could be the folder. So could any option
 * that is copied, unless the copy is one whole saved value that `known` says is shown.
 */
function showsNames(
  script: string,
  masked: string,
  from: number,
  to: number,
  known: (key: string) => boolean = () => false,
): boolean {
  return !!optionsIn(script, masked, from, to)?.every(([start, end]) => {
    const option = script.slice(start, end), copied = loadedKey(option.replace(COPY, ""));
    return OPTION.test(option) || (copied !== undefined && known(copied));
  });
}

/** Whether the object from `from` to `to` has an option for the command. */
const givesCommand = (script: string, masked: string, from: number, to: number): boolean =>
  !!optionsIn(script, masked, from, to)
    ?.some(([start, end]) => COMMAND.test(OPTION.exec(script.slice(start, end))?.[0] ?? ""));

/** Where a command comes from: the `load` that gives it, no command at all, or anything else. */
type Source = { key: string; at: number; sure: boolean } | "none" | undefined;

/**
 * Finds the `load` that gives the command of the options, or of the text, from `from` to `to`. The
 * last command in an object is the one that runs. A copy can leave out a command, so beside another
 * command it counts only when `names` says that it has one.
 */
function commandSource(
  script: string,
  masked: string,
  [from, to]: readonly [number, number],
  reads: readonly [number, number][],
  names: NamesCommand,
): Source {
  const follow = (start: number, end: number) =>
    commandSource(script, masked, [start, end], reads, names);
  // Comments are blanked, so that every character keeps its place.
  const text = script.slice(from, to)
    .replace(TOKEN, (one) => one.startsWith("/") ? " ".repeat(one.length) : one);
  const key = loadedKey(text);
  if (key !== undefined) {
    const named = names(key);
    return named === false ? "none" : { key, at: from + text.indexOf("load"), sure: !!named };
  }
  if (/^[\w$]+$/.test(text.trim())) {
    const item = declarations(masked).find(({ name, at }) => name === text.trim() && at < from);
    return item && !mayChange(script, masked, item, to, reads)
      ? follow(item.from, item.from + expressionAt(script, item.from, ";\n").length)
      : undefined;
  }
  const joined = STARTS_WITH.exec(text);
  if (joined) {
    const start = from + joined[0].lastIndexOf(joined[2]);
    return follow(start, start + joined[2].replace(/\.cmd$/, "").length);
  }
  const sources = optionsIn(script, masked, from, to)?.map(([start, end]): Source => {
    const option = script.slice(start, end), copy = COPY.exec(option)?.[0];
    if (copy) return follow(start + copy.length, end);
    const named = OPTION.exec(option)?.[0];
    if (!named) return undefined;
    if (!COMMAND.test(named)) return "none";
    // `{cmd}` stands for `{cmd: cmd}`.
    const given = follow(named.trimEnd().endsWith(":") ? start + named.length : start, end);
    return typeof given === "object" ? { ...given, sure: true } : undefined;
  }).filter((source) => source !== "none");
  if (!sources?.length) return sources && "none";
  const last = sources.at(-1);
  return typeof last === "object" && (last.sure || sources.length === 1) ? last : undefined;
}

/** What each `store` in a script saves. */
export function savedValues(script: string): SavedValue[] {
  const masked = code(script), declared = declarations(masked);
  const stores = [...script.matchAll(/\bstore\(\s*(["'`])(.+?)\1\s*,/g)].map((match) => {
    const from = match.index + match[0].length, value = expressionAt(script, from, ")");
    return { key: match[2], at: match.index, value, span: [from, from + value.length] as const };
  });
  const reads = stores.map(({ span }): [number, number] => [...span]);
  return stores.map(({ key, at, value: own, span }) => {
    let value = own, changed = false;
    const held = declared.find(({ name }) => name === own.trim());
    const [from, to] = held
      ? [held.from, held.from + expressionAt(script, held.from, ";\n").length]
      : span;
    const shown = showsNames(script, masked, from, to);
    for (const item of declared) {
      // A copy, as in `...name`, uses it too.
      if (!usesOf(item.name).test(value.replace(/\.+/g, " "))) continue;
      value += `\n${expressionAt(script, item.from, ";\n")}`;
      changed ||= mayChange(script, masked, item, span[1], reads);
    }
    const source = commandSource(script, masked, span, reads, () => undefined);
    return {
      key,
      value,
      sure: writeOrder(script, at, "/") === "before",
      changed,
      shown,
      ...(shown ? { command: givesCommand(script, masked, from, to) } : {}),
      ...(typeof source === "object" ? { loads: source.key } : {}),
    };
  });
}

/** The options of every command that a script runs, and where they stand. */
const optionSpans = (script: string, masked: string): [number, number][] =>
  [...masked.matchAll(/\bexec_command\(/g)].map((match) => {
    const from = match.index + match[0].length;
    return [from, from + expressionAt(script, from, ",)").length];
  });

/**
 * Whether a variable that holds a command matching `command` is never used or may hold another one
 * by the time it runs. Options copied from it can name another command beside the copy.
 */
export function mayReplace(script: string, command: RegExp): boolean {
  const masked = code(script), spans = optionSpans(script, masked);
  return declarations(masked).some((item) => {
    const value = expressionAt(script, item.from, ";\n");
    if (!command.test(value) || !(PLAIN.test(value) || /^\s*[[{]/.test(value))) return false;
    const uses = masked.match(usesOf(item.name, "g"))!;
    const copied = masked.split("...").slice(1)
      .some((after) => usesOf(item.name).exec(after.trimStart())?.index === 0);
    return uses.length < 2 || copied || mayChange(script, masked, item, masked.length, spans);
  });
}

/**
 * Whether a script shows the options of every command that it runs: written out in the call, held
 * by a variable that nothing changed, or loaded from a value that `known` says is shown.
 */
export function showsOptions(script: string, known: (key: string) => boolean): boolean {
  const masked = code(script), declared = declarations(masked);
  const shown = (from: number, to: number): boolean => {
    const loaded = loadedKey(script.slice(from, to));
    return loaded !== undefined ? known(loaded) : showsNames(script, masked, from, to, known);
  };
  return optionSpans(script, masked).every(([from, to]) => {
    const name = script.slice(from, to).trim();
    if (!/^[\w$]+$/.test(name)) return shown(from, to);
    const item = declared.find((one) => one.name === name);
    return !!item && shown(item.from, item.from + expressionAt(script, item.from, ";\n").length) &&
      !mayChange(script, masked, item, to, [[from, to]]);
  });
}

/**
 * The saved values whose own command a script runs. A value that it only prints, or whose command it
 * replaces with another one, is left out. So is one that it may have changed.
 */
export function ranValues(script: string, names: NamesCommand): Set<string> {
  // A script can be saved as text.
  const text = /^\s*(["'`])((?:\\[^]|(?!\1)[^\\])*)\1\s*$/.exec(script)?.[2];
  if (text !== undefined) return ranValues(unescaped(text), names);
  const masked = code(script), spans = optionSpans(script, masked);
  // `eval(load("run"))(load("command"))` runs both.
  for (const match of masked.matchAll(/\beval\(/g)) {
    const from = match.index + match[0].length, to = from + expressionAt(script, from, ")").length;
    spans.push([from, to]);
    const given = /^\)\s*\(/.exec(masked.slice(to))?.[0];
    if (given) {
      const start = to + given.length;
      spans.push([start, start + expressionAt(script, start, ")").length]);
    }
  }
  // So does a helper that the script keeps in a variable.
  for (const { name, from } of declarations(masked)) {
    const helper = expressionAt(script, from, ";\n");
    if (helper.split("exec_command(").length > 2) continue;
    if (!/^\s*eval\(/.test(helper) && !HELPER.test(helper)) continue;
    for (const { index } of masked.matchAll(usesOf(name, "g"))) {
      const start = index + name.length + 1;
      if (masked[start - 1] !== "(") continue;
      spans.push([start, start + expressionAt(script, start, ")").length]);
    }
  }
  const ran = new Map<number, string>();
  for (const span of spans) {
    const source = commandSource(script, masked, span, spans, names);
    if (typeof source === "object") ran.set(source.at, source.key);
  }
  const elsewhere = [...script.matchAll(/\bload\(\s*(["'`])(.+?)\1/g)].filter(({ index }) => {
    const before = masked.slice(0, index);
    return !ran.has(index) && !ONLY_READS.test(before) && !/\bif\s*\(\s*$/.test(before);
  }).map((match) => match[2]);
  return new Set([...ran.values()].filter((key) => !elsewhere.includes(key)));
}
