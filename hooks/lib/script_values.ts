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
}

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
/** What a command returned, or a copy of some text. Reading one of these hands out no object. */
const RESULT_FIELD =
  /^\.(?:(?:output|exit_code|session_id|cell_id|length)\b(?!\s*[.[(])|(?:trim|slice|split|replace|replaceAll|includes|match|startsWith|endsWith|join)\()/;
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
      return !reads.some(([start, stop]) => index >= start && index < stop) ||
        !/^\s*(?:$|[,})])/.test(after);
    });
}

/** One option of an object, up to where its value starts. Anything else hides the option's name. */
const OPTION =
  /^(?:\s|\/\/[^\n]*\n|\/\*[^]*?\*\/)*(?!["'`[]*__proto__\b)(?:[\w$]+|(["'])[\w$-]+\1|\[(["'`])[\w$-]+\2\])\s*(?::|$)/;
/** The name of a saved value, when the text loads all of it and does nothing else with it. */
const loadedKey = (text: string): string | undefined =>
  /^\s*load\(\s*(["'`])([^"'`\\\n]+)\1\s*\)\s*$/.exec(text)?.[2];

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
  const open = from + masked.slice(from, to).search(/\S/);
  if (script[open] !== "{") return false;
  for (let at = open + 1;;) {
    const end = at + expressionAt(masked, at, ",}").length, option = script.slice(at, end);
    const last = masked[end] === "}";
    if (end >= to) return false;
    const copied = loadedKey(option.replace(/^\s*\.\.\./, ""));
    // A comma can also stand after the last option.
    if (
      !OPTION.test(option) && !(copied !== undefined && known(copied)) &&
      !(last && !masked.slice(at, end).trim())
    ) return false;
    if (last) return !masked.slice(end + 1, to).trim();
    at = end + 1;
  }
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
    return { key, value, sure: writeOrder(script, at, "/") === "before", changed, shown };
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
