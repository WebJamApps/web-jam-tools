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
  /** The text of its own command, if the script writes it out. */
  literal?: string;
  /** Every `load` that gives it something when it is saved, and where each stands. */
  held: LoadAt[];
  /** Where the script saves it. */
  at: number;
}

/** A `load("name")` that a script runs itself, and where it stands. */
export interface LoadAt {
  key: string;
  at: number;
}

/** What is known about the values that were saved before. */
export interface Saved {
  /** Whether the value `key` names a command as a script reaches `at`, if that can be told. */
  names: (key: string, at: number) => boolean | undefined;
  /** The script that `key` holds as text, if that is certain. */
  script: (key: string) => string | undefined;
}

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
/** The script with its comments and strings blanked out, each character in its place. */
function code(script: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  return script.replace(TOKEN, (text) => {
    if (!text.startsWith("`")) return blank(text);
    // What a template works out is code as well.
    let out = "", from = 0;
    for (let at = 0; at < text.length; at++) {
      if (text[at] === "\\") at++;
      else if (text.startsWith("${", at)) {
        const inside = expressionAt(text, at + 2, "}");
        out += `${blank(text.slice(from, at))}\${${code(inside)}`;
        from = at += 2 + inside.length;
      }
    }
    return out + blank(text.slice(from, -1)).replace(/^ /, from ? "}" : " ") + " ";
  });
}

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
  plain = PLAIN.test(expressionAt(script, from, ";\n")),
): boolean {
  // A function can change it from further down.
  const last = anyOrder(masked) ? masked.length : end;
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
/** The start of a helper and the name of its first parameter. */
const HELPER =
  /^\s*(?:async\b\s*)?(?:function\b\s*[\w$]*\s*)?\(?\s*([\w$]+)\s*(?:,[^()]*)?\)?\s*(?:=>|\{)/;
/** What can keep a helper from reaching its command, when it stands before it. */
const SKIPS =
  /\b(?:if|else|for|while|switch|case|catch|throw|break|continue|function)\b|=>|&&|\|\||\?|\breturn\b(?![\s(]*(?:(?:await|text)\b[\s(]*)*(?:[\w$]+\.)*$)/;
/** A command written out as text, whole or in pieces. */
const WRITTEN = /^[\s(]*(?:["'`[]|String\.raw`)/;
/** What can turn that text into another one, or choose between two. */
const REWORKED = /&&|\|\||\?|\.(?!raw\b|(?:join|concat|trim|trimStart|trimEnd)\()[\w$]+\s*\(/;
/** A string that holds a script. */
const SCRIPT_TEXT = /=>|\b(?:tools\.|await\b|(?:store|load|text|eval|exec_command)\()/;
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

/**
 * Where a command comes from: the `load` that gives it, its own text or the parameter of a helper. It
 * can also be no command at all, or nothing that this can tell.
 */
type Source =
  | { at: number; sure: boolean; key?: string; literal?: string }
  | "none"
  | undefined;
/**
 * Finds what gives the command of the options, or of the text, from `from` to `to`. The last command
 * in an object is the one that runs. A copy can leave out a command, so beside another command it
 * counts only when `names` says that it has one. `parameter` stands for what a helper is given.
 */
function commandSource(
  script: string,
  masked: string,
  [from, to]: readonly [number, number],
  reads: readonly [number, number][],
  names: Saved["names"],
  parameter?: string,
): Source {
  const follow = (start: number, end: number) =>
    commandSource(script, masked, [start, end], reads, names, parameter);
  // Comments are blanked, so that every character keeps its place.
  const text = script.slice(from, to)
    .replace(TOKEN, (one) => one.startsWith("/") ? " ".repeat(one.length) : one);
  const key = loadedKey(text);
  if (key !== undefined) {
    const at = from + text.indexOf("load"), named = names(key, at);
    return named === false ? "none" : { key, at, sure: !!named };
  }
  if (/^[\w$]+$/.test(text.trim())) {
    if (text.trim() === parameter) return { at: from, sure: false };
    // A loop runs every command in its list.
    const list = new RegExp(
      `\\b(?:const|let|var)\\s+${text.trim().replaceAll("$", "\\$&")}\\s+of\\s+(?=\\[)`,
    ).exec(masked.slice(0, from));
    if (list) {
      const start = list.index + list[0].length;
      return follow(start, start + expressionAt(script, start, ")").length);
    }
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
  if (WRITTEN.test(text)) {
    return REWORKED.test(masked.slice(from, to))
      ? undefined
      : { at: from, sure: true, literal: script.slice(from, to) };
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

/** Whether a script can run its parts in another order than it gives them. */
export const reorders = (script: string): boolean => anyOrder(code(script));

/** Each `load` that the script itself runs, not one inside a text that it saves or runs later. */
export const loadsIn = (script: string, masked = code(script)): LoadAt[] =>
  [...masked.matchAll(/\bload\(/g)].flatMap(({ index }) => {
    const key = /^load\(\s*(["'`])(.+?)\1/.exec(script.slice(index))?.[2];
    return key === undefined ? [] : [{ key, at: index }];
  });

/**
 * What each `store` in a script saves, in that order. Each is worked out only when it is asked for,
 * so that `names` can already know the ones before it.
 */
export function* savedValues(script: string, names: Saved["names"]): Generator<SavedValue> {
  const masked = code(script), declared = declarations(masked), loads = loadsIn(script, masked);
  const stores = [...script.matchAll(/\bstore\(\s*(["'`])(.+?)\1\s*,/g)].map((match) => {
    const from = match.index + match[0].length, value = expressionAt(script, from, ")");
    return { key: match[2], at: match.index, value, span: [from, from + value.length] as const };
  });
  const reads = stores.map(({ span }): [number, number] => [...span]);
  for (const { key, at, value: own, span } of stores) {
    let value = own, changed = false;
    const spans: (readonly [number, number])[] = [span];
    const held = declared.find(({ name }) => name === own.trim());
    const [from, to] = held
      ? [held.from, held.from + expressionAt(script, held.from, ";\n").length]
      : span;
    const shown = showsNames(script, masked, from, to);
    for (const item of declared) {
      // A copy, as in `...name`, uses it too.
      if (!usesOf(item.name).test(value.replace(/\.+/g, " "))) continue;
      const given = expressionAt(script, item.from, ";\n");
      value += `\n${given}`;
      spans.push([item.from, item.from + given.length]);
      changed ||= mayChange(script, masked, item, span[1], reads);
    }
    const source = commandSource(script, masked, span, reads, names);
    const command = shown
      ? givesCommand(script, masked, from, to)
      : source === "none"
      ? false
      : source?.sure || undefined;
    yield {
      key,
      at,
      value,
      sure: writeOrder(script, at, "/") === "before",
      changed,
      shown,
      ...(command === undefined ? {} : { command }),
      ...(typeof source === "object" ? { loads: source.key, literal: source.literal } : {}),
      held: loads.filter((one) => spans.some(([from, to]) => one.at >= from && one.at < to)),
    };
  }
}

/** The options of every command that a script runs, and where they stand. */
const optionSpans = (script: string, masked: string): [number, number][] =>
  [...masked.matchAll(/\bexec_command\(/g)].map((match) => {
    const from = match.index + match[0].length;
    return [from, from + expressionAt(script, from, ",)").length];
  });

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

/** The text that a string holds, if `text` is one whole string. */
export const textOf = (text: string): string | undefined => {
  const inside = /^\s*(["'`])((?:\\[^]|(?!\1)[^\\])*)\1\s*$/.exec(text)?.[2];
  return inside === undefined ? undefined : unescaped(inside);
};

/**
 * Whether a helper surely passes the first value it is given to the one command that it runs. One
 * that prints the value, leaves it out, replaces it or can stop before its command runs nothing.
 */
function runsItsValue(helper: string, names: Saved["names"]): boolean {
  const masked = code(helper), head = HELPER.exec(masked), spans = optionSpans(helper, masked);
  if (!head || spans.length !== 1) return false;
  const [span] = spans, [from, to] = span, name = head[1];
  if (SKIPS.test(masked.slice(head[0].length, from).replace(/\bexec_command\($/, ""))) return false;
  const source = commandSource(helper, masked, span, spans, names, name);
  if (typeof source !== "object" || source.key !== undefined || source.literal !== undefined) {
    return false;
  }
  // Options can change through another name. A command is only text.
  const options = new RegExp(`(?:^|\\.\\.\\.)\\s*${name.replaceAll("$", "\\$&")}\\s*(?:$|[,}])`);
  const at = head[0].search(usesOf(name));
  return !mayChange(
    helper,
    masked,
    { name, at, from: at },
    to,
    spans,
    !options.test(
      masked.slice(from, to),
    ),
  );
}

/** What a script surely runs: the values that it loads, and the commands that it writes out. */
export interface Ran {
  keys: Set<string>;
  literals: string[];
}

/**
 * The saved values and the written commands that a script runs. One that it only prints, or that it
 * replaces with another command, is left out. So is one that it may have changed.
 */
export function ranCommands(script: string, saved: Saved): Ran {
  // A script can be saved as text, and so can a command.
  const text = textOf(script);
  if (text !== undefined) {
    return SCRIPT_TEXT.test(text)
      ? ranCommands(text, saved)
      : { keys: new Set(), literals: [script] };
  }
  const masked = code(script), spans = optionSpans(script, masked), literals: string[] = [];
  const keys = new Map<number, string>();
  const argument = (start: number, ends = ",)") =>
    spans.push([start, start + expressionAt(script, start, ends).length]);
  /** The script that `eval` is given, from a saved value or as text. */
  const evaluated = (given: string): string | undefined => {
    const key = loadedKey(given);
    return key === undefined ? textOf(given) : saved.script(key);
  };
  // `eval(load("run"))(load("command"))` runs both, if the first one runs what it is given.
  for (const match of masked.matchAll(/\beval\(/g)) {
    const from = match.index + match[0].length, given = expressionAt(script, from, ")");
    const to = from + given.length, helper = evaluated(given);
    if (loadedKey(given) !== undefined) argument(from, ")");
    else if (helper !== undefined) {
      const inside = ranCommands(given, saved);
      literals.push(...inside.literals);
      for (const key of inside.keys) keys.set(-1 - keys.size, key);
    }
    const call = /^\)\s*\(/.exec(masked.slice(to))?.[0];
    if (call && helper !== undefined && runsItsValue(helper, saved.names)) {
      argument(to + call.length);
    }
  }
  // So does a helper that the script keeps under a name.
  const helpers = [
    ...declarations(masked).map(({ name, from }) => {
      // Its body can start on the next line.
      const body = from + (/^[^;\n]*=>\s*/.exec(masked.slice(from))?.[0].length ?? 0);
      return { name, helper: script.slice(from, body) + expressionAt(script, body, ";\n") };
    }),
    ...[...masked.matchAll(/\b(?:async\s+)?function\s+([\w$]+)\s*\([^()]*\)\s*\{/g)].map(
      (match) => {
        const body = match.index + match[0].length;
        return {
          name: match[1],
          helper: `${script.slice(match.index, body)}${expressionAt(script, body, "}")}}`,
        };
      },
    ),
  ];
  for (const { name, helper } of helpers) {
    const given = /^\s*eval\(([^]*)\)\s*$/.exec(helper)?.[1];
    const body = given === undefined ? helper : evaluated(given);
    if (body === undefined || !runsItsValue(body, saved.names)) continue;
    for (const { index } of masked.matchAll(usesOf(name, "g"))) {
      const start = index + name.length + 1;
      if (masked[start - 1] === "(" && !/\bfunction\s+$/.test(masked.slice(0, index))) {
        argument(start);
      }
    }
  }
  // A list can hand each of its commands to one.
  for (const { index } of masked.matchAll(/\]\s*\.map\(/g)) {
    const start = masked.indexOf("(", index) + 1, given = expressionAt(script, start, ")");
    const known = helpers.find(({ name }) => name === given.trim())?.helper ?? given;
    const open = masked.lastIndexOf("[", index);
    if (runsItsValue(known, saved.names)) spans.push([open, index + 1]);
  }
  for (const span of spans) {
    const source = commandSource(script, masked, span, spans, saved.names);
    if (typeof source !== "object") continue;
    if (source.key !== undefined) keys.set(source.at, source.key);
    if (source.literal !== undefined) literals.push(source.literal);
  }
  const elsewhere = [...script.matchAll(/\bload\(\s*(["'`])(.+?)\1/g)].filter(({ index }) => {
    const before = masked.slice(0, index);
    return !keys.has(index) && !ONLY_READS.test(before) && !/\bif\s*\(\s*$/.test(before);
  }).map((match) => match[2]);
  return { keys: new Set([...keys.values()].filter((key) => !elsewhere.includes(key))), literals };
}
