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

/** Whether a script can run its parts in another order than it gives them. */
export const reorders = (script: string): boolean => anyOrder(code(script));

/** Each `load` that the script itself runs, not one inside a text that it saves or runs later. */
export const loadsIn = (script: string, masked = code(script)): LoadAt[] =>
  [...masked.matchAll(/\bload\(/g)].flatMap(({ index }) => {
    const key = /^load\(\s*(["'`])(.+?)\1/.exec(script.slice(index))?.[2];
    return key === undefined ? [] : [{ key, at: index }];
  });

/** What each `store` in a script saves, in that order. */
export function savedValues(script: string): SavedValue[] {
  const masked = code(script), declared = declarations(masked), loads = loadsIn(script, masked);
  const stores = [...script.matchAll(/\bstore\(\s*(["'`])(.+?)\1\s*,/g)].map((match) => {
    const from = match.index + match[0].length, value = expressionAt(script, from, ")");
    return { key: match[2], at: match.index, value, span: [from, from + value.length] as const };
  });
  const reads = stores.map(({ span }): [number, number] => [...span]);
  return stores.map(({ key, at, value: own, span }) => {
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
    return {
      key,
      at,
      value,
      sure: writeOrder(script, at, "/") === "before",
      changed,
      shown,
      held: loads.filter((one) => spans.some(([from, to]) => one.at >= from && one.at < to)),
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
