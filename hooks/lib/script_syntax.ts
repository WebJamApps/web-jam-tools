/**
 * Reads the JavaScript of a Codex script into a tree, so that script_run.ts can follow what it does.
 *
 * It covers what such scripts use. Anything else, such as a class or a label, throws, and a script
 * that cannot be read approves nothing.
 */

export type Node =
  | { t: "value"; value: string | number | boolean | null | undefined }
  | { t: "template"; raw: string[]; text: string[]; parts: Node[]; tag?: Node }
  | { t: "name"; name: string }
  | { t: "this" }
  /** A value that is not followed, such as a pattern to search with. */
  | { t: "other" }
  | { t: "list"; items: Node[] }
  | { t: "object"; fields: Field[] }
  | { t: "spread"; of: Node }
  | { t: "function"; name?: string; params: Node[]; body: Node[]; async: boolean; arrow: boolean }
  | { t: "unary"; op: string; of: Node }
  | { t: "update"; op: string; of: Node; before: boolean }
  | { t: "binary"; op: string; left: Node; right: Node }
  | { t: "assign"; op: string; to: Node; from: Node }
  | { t: "choose"; test: Node; yes: Node; no: Node }
  | { t: "member"; of: Node; key: Node; maybe: boolean }
  | { t: "call"; of: Node; args: Node[]; maybe: boolean; fresh?: boolean }
  /** The whole of an `a?.b.c`, which stops as one. */
  | { t: "chain"; of: Node }
  | { t: "sequence"; items: Node[] }
  | { t: "declare"; kind: string; items: { to: Node; from?: Node }[] }
  | { t: "expression"; of: Node }
  | { t: "block"; body: Node[] }
  | { t: "if"; test: Node; yes: Node; no?: Node }
  | { t: "for"; start?: Node; test?: Node; next?: Node; body: Node; after?: boolean }
  | { t: "each"; kind?: string; to: Node; of: Node; keys: boolean; waits: boolean; body: Node }
  | { t: "switch"; on: Node; cases: { test?: Node; body: Node[] }[] }
  | { t: "try"; body: Node; name?: Node; handler?: Node; last?: Node }
  | { t: "leave"; how: "return" | "break" | "continue" | "throw"; value?: Node };

export interface Field {
  key: Node;
  value: Node;
  /** A `get` or `set`, whose value is worked out on each use. */
  worked?: boolean;
}

interface Token {
  kind: "name" | "mark" | "string" | "number" | "template" | "pattern" | "end";
  text: string;
  /** Whether it starts a new line. */
  line: boolean;
  raw?: string[];
  cooked?: string[];
  parts?: Token[][];
}

const MARKS =
  /^(?:>>>=|\.\.\.|===|!==|\*\*=|<<=|>>=|>>>|&&=|\|\|=|\?\?=|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.(?!\d)|\+\+|--|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<|>>|\*\*|[-{}()[\];,<>+*/%&|^!~?:=.@#])/;
const ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  v: "\v",
  0: "\0",
  "\n": "",
};
/** Words after which a `/` starts a pattern. */
const BEFORE_VALUE =
  /^(?:return|typeof|case|in|of|do|else|void|delete|throw|new|await|instanceof)$/;
const RESERVED =
  /^(?:break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|finally|for|function|if|import|in|instanceof|new|return|super|switch|throw|try|typeof|var|void|while|with|yield)$/;

/** The text of a string as the script sees it. */
function cook(raw: string): string {
  return raw.replace(
    /\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|([^]))/g,
    (_, long, short, byte, one) => {
      const code = long ?? short ?? byte;
      return code ? String.fromCodePoint(parseInt(code, 16)) : ESCAPES[one] ?? one ?? "";
    },
  );
}

/** Splits `source` from `at` into tokens, up to the `}` that closes a template's part if `inside`. */
function tokensFrom(source: string, at: number, inside: boolean): { tokens: Token[]; at: number } {
  const tokens: Token[] = [];
  let line = true, depth = 0;
  const add = (kind: Token["kind"], text: string, more: Partial<Token> = {}) => {
    tokens.push({ kind, text, line, ...more });
    line = false;
  };
  while (at < source.length) {
    const rest = source.slice(at, at + 2), char = source[at];
    if (/\s/.test(char)) {
      line ||= char === "\n";
      at++;
    } else if (rest === "//") {
      while (at < source.length && source[at] !== "\n") at++;
    } else if (rest === "/*") {
      const end = source.indexOf("*/", at + 2);
      if (end < 0) throw new SyntaxError("open comment");
      line ||= source.slice(at, end).includes("\n");
      at = end + 2;
    } else if (char === '"' || char === "'") {
      const from = ++at;
      while (source[at] !== char) {
        if (at >= source.length || source[at] === "\n") throw new SyntaxError("open string");
        at += source[at] === "\\" ? 2 : 1;
      }
      add("string", cook(source.slice(from, at++)));
    } else if (char === "`") {
      const raw: string[] = [], parts: Token[][] = [];
      let from = ++at;
      while (source[at] !== "`") {
        if (at >= source.length) throw new SyntaxError("open template");
        if (source.startsWith("${", at)) {
          raw.push(source.slice(from, at));
          const part = tokensFrom(source, at + 2, true);
          parts.push(part.tokens);
          from = at = part.at;
        } else at += source[at] === "\\" ? 2 : 1;
      }
      raw.push(source.slice(from, at++));
      add("template", "`", { raw, cooked: raw.map(cook), parts });
    } else if (/[\w$]/.test(char) || char > "\x7f" || (char === "." && /\d/.test(rest[1] ?? ""))) {
      const word = /[\d.]/.test(char)
        ? /(?:0[xXbBoO][\da-fA-F_]+|[\d_]*\.?[\d_]*(?:[eE][-+]?\d+)?)n?/y
        : /[\w$\u0080-\uffff]+/y;
      word.lastIndex = at;
      const text = word.exec(source)![0];
      add(/[\d.]/.test(char) ? "number" : "name", text);
      at += text.length;
    } else {
      const last = tokens.at(-1);
      const value = last &&
        (last.kind === "mark"
          ? /^[)\]}]$/.test(last.text)
          : last.kind !== "name" || !BEFORE_VALUE.test(last.text));
      if (char === "/" && !value) {
        const pattern = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/\w*/y;
        pattern.lastIndex = at;
        const text = pattern.exec(source)?.[0];
        if (!text) throw new SyntaxError("open pattern");
        add("pattern", text);
        at += text.length;
        continue;
      }
      const text = MARKS.exec(source.slice(at, at + 4))?.[0];
      if (!text) throw new SyntaxError(`unknown character ${char}`);
      if (inside && text === "}" && depth === 0) {
        add("end", "");
        return { tokens, at: at + 1 };
      }
      if (text === "{") depth++;
      if (text === "}") depth--;
      add("mark", text);
      at += text.length;
    }
  }
  if (inside) throw new SyntaxError("open template");
  line = true;
  add("end", "");
  return { tokens, at };
}

const ORDER: Record<string, number> = {
  "??": 1,
  "||": 2,
  "&&": 3,
  "|": 4,
  "^": 5,
  "&": 6,
  "==": 7,
  "!=": 7,
  "===": 7,
  "!==": 7,
  "<": 8,
  ">": 8,
  "<=": 8,
  ">=": 8,
  in: 8,
  instanceof: 8,
  "<<": 9,
  ">>": 9,
  ">>>": 9,
  "+": 10,
  "-": 10,
  "*": 11,
  "/": 11,
  "%": 11,
  "**": 12,
};
const ASSIGNS = /^(?:[-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=$/;
const text = (value: string): Node => ({ t: "value", value });

class Parser {
  #at = 0;
  constructor(readonly tokens: readonly Token[]) {}

  get #now(): Token {
    return this.tokens[this.#at];
  }
  #ahead(by = 1): Token {
    return this.tokens[Math.min(this.#at + by, this.tokens.length - 1)];
  }
  #is(value: string, token = this.#now): boolean {
    return token.text === value && (token.kind === "mark" || token.kind === "name");
  }
  #take(value: string): boolean {
    if (!this.#is(value)) return false;
    this.#at++;
    return true;
  }
  #need(value: string) {
    if (!this.#take(value)) throw new SyntaxError(`expected ${value}, found ${this.#now.text}`);
  }
  #name(): string {
    const { kind, text } = this.#now;
    if (kind !== "name") throw new SyntaxError(`expected a name, found ${text}`);
    this.#at++;
    return text;
  }
  /** A statement ends at a semicolon, a new line or the end of its block. */
  #end() {
    if (this.#take(";") || this.#is("}") || this.#now.kind === "end" || this.#now.line) return;
    throw new SyntaxError(`unexpected ${this.#now.text}`);
  }

  program(): Node[] {
    const body: Node[] = [];
    while (this.#now.kind !== "end") body.push(this.#statement());
    return body;
  }

  /** The one expression of a template's part. */
  whole(): Node {
    const value = this.#expression();
    if (this.#now.kind !== "end") throw new SyntaxError(`unexpected ${this.#now.text}`);
    return value;
  }

  #block(): Node[] {
    this.#need("{");
    const body: Node[] = [];
    while (!this.#take("}")) {
      if (this.#now.kind === "end") throw new SyntaxError("open block");
      body.push(this.#statement());
    }
    return body;
  }

  #parenthesized(): Node {
    this.#need("(");
    const value = this.#expression();
    this.#need(")");
    return value;
  }

  #declaration(noIn = false): Node & { t: "declare" } {
    const kind = this.#name(), items: { to: Node; from?: Node }[] = [];
    do {
      const to = this.#primary();
      items.push(this.#take("=") ? { to, from: this.#assignment(noIn) } : { to });
    } while (this.#take(","));
    return { t: "declare", kind, items };
  }

  #statement(): Node {
    const { kind, text: word } = this.#now;
    if (kind === "mark" && word === "{") return { t: "block", body: this.#block() };
    if (this.#take(";")) return { t: "block", body: [] };
    if (kind !== "name") return this.#simple();
    switch (word) {
      case "const":
      case "var":
      case "let": {
        const made = this.#declaration();
        this.#end();
        return made;
      }
      case "if": {
        this.#at++;
        const test = this.#parenthesized(), yes = this.#statement();
        return { t: "if", test, yes, ...(this.#take("else") ? { no: this.#statement() } : {}) };
      }
      case "while": {
        this.#at++;
        return { t: "for", test: this.#parenthesized(), body: this.#statement() };
      }
      case "do": {
        this.#at++;
        const body = this.#statement();
        this.#need("while");
        const test = this.#parenthesized();
        this.#take(";");
        return { t: "for", test, body, after: true };
      }
      case "for":
        return this.#loop();
      case "switch":
        return this.#switch();
      case "try": {
        this.#at++;
        const body: Node = { t: "block", body: this.#block() }, made: Node = { t: "try", body };
        if (this.#take("catch")) {
          if (this.#take("(")) {
            made.name = this.#primary();
            this.#need(")");
          }
          made.handler = { t: "block", body: this.#block() };
        }
        if (this.#take("finally")) made.last = { t: "block", body: this.#block() };
        return made;
      }
      case "return":
      case "throw":
      case "break":
      case "continue": {
        this.#at++;
        const ends = this.#is(";") || this.#is("}") || this.#now.kind === "end" || this.#now.line;
        // A label would leave another loop than the nearest one.
        const value = ends || word === "break" || word === "continue"
          ? undefined
          : this.#expression();
        this.#end();
        return { t: "leave", how: word, ...(value ? { value } : {}) };
      }
    }
    return this.#simple();
  }

  #simple(): Node {
    const by = this.#is("async") ? 1 : 0;
    if (this.#is("function", this.#ahead(by)) && this.#ahead(by + 1).kind === "name") {
      return this.#primary();
    }
    const of = this.#expression();
    this.#end();
    return { t: "expression", of };
  }

  #loop(): Node {
    this.#need("for");
    const waits = this.#take("await");
    this.#need("(");
    let start: Node | undefined;
    if (/^(?:const|let|var)$/.test(this.#now.text) && this.#now.kind === "name") {
      start = this.#declaration(true);
    } else if (!this.#is(";")) start = this.#expression(true);
    const keys = this.#is("in");
    if (start && (keys || this.#is("of"))) {
      this.#at++;
      const of = this.#expression();
      this.#need(")");
      const body = this.#statement();
      if (start.t !== "declare") return { t: "each", to: start, of, keys, waits, body };
      return { t: "each", kind: start.kind, to: start.items[0].to, of, keys, waits, body };
    }
    this.#need(";");
    const test = this.#is(";") ? undefined : this.#expression();
    this.#need(";");
    const next = this.#is(")") ? undefined : this.#expression();
    this.#need(")");
    return { t: "for", start, test, next, body: this.#statement() };
  }

  #switch(): Node {
    this.#need("switch");
    const on = this.#parenthesized(), cases: { test?: Node; body: Node[] }[] = [];
    this.#need("{");
    while (!this.#take("}")) {
      const test = this.#take("default") ? undefined : (this.#need("case"), this.#expression());
      this.#need(":");
      const body: Node[] = [];
      while (!this.#is("case") && !this.#is("default") && !this.#is("}")) {
        body.push(this.#statement());
      }
      cases.push({ test, body });
    }
    return { t: "switch", on, cases };
  }

  #expression(noIn = false): Node {
    const items = [this.#assignment(noIn)];
    while (this.#take(",")) items.push(this.#assignment(noIn));
    return items.length === 1 ? items[0] : { t: "sequence", items };
  }

  /** Whether an arrow function starts `by` tokens ahead. */
  #arrow(by = 0): boolean {
    const first = this.#ahead(by);
    if (first.kind === "name") return this.#is("=>", this.#ahead(by + 1));
    if (!this.#is("(", first)) return false;
    let depth = 0;
    for (let at = this.#at + by; at < this.tokens.length; at++) {
      const token = this.tokens[at];
      if (token.kind !== "mark") continue;
      if (/^[([{]$/.test(token.text)) depth++;
      if (/^[)\]}]$/.test(token.text) && --depth === 0) return this.#is("=>", this.tokens[at + 1]);
    }
    return false;
  }

  #params(): Node[] {
    if (!this.#is("(")) return [{ t: "name", name: this.#name() }];
    return this.#list("(", ")");
  }

  #function(async: boolean, arrow: boolean, name?: string): Node {
    const params = this.#params();
    if (arrow) this.#need("=>");
    if (this.#is("{")) return { t: "function", name, params, body: this.#block(), async, arrow };
    const value = this.#assignment();
    return {
      t: "function",
      name,
      params,
      body: [{ t: "leave", how: "return", value }],
      async,
      arrow,
    };
  }

  #assignment(noIn = false): Node {
    if (this.#is("async") && !this.#ahead().line && this.#arrow(1)) {
      this.#at++;
      return this.#function(true, true);
    }
    if (this.#arrow()) return this.#function(false, true);
    const to = this.#choice(noIn), { kind, text: op } = this.#now;
    if (kind !== "mark" || !ASSIGNS.test(op)) return to;
    if (!/^(?:name|member|list|object)$/.test(to.t)) throw new SyntaxError("cannot be assigned");
    this.#at++;
    return { t: "assign", op, to, from: this.#assignment(noIn) };
  }

  #choice(noIn: boolean): Node {
    const test = this.#binary(0, noIn);
    if (!this.#take("?")) return test;
    const yes = this.#assignment();
    this.#need(":");
    return { t: "choose", test, yes, no: this.#assignment(noIn) };
  }

  #binary(least: number, noIn: boolean): Node {
    let left = this.#unary();
    for (;;) {
      const { kind, text: op } = this.#now, order = Object.hasOwn(ORDER, op) ? ORDER[op] : 0;
      if ((kind !== "mark" && kind !== "name") || order <= least || (noIn && op === "in")) {
        return left;
      }
      this.#at++;
      const right = this.#binary(op === "**" ? order - 1 : order, noIn);
      left = { t: "binary", op, left, right };
    }
  }

  #unary(): Node {
    const { kind, text: op } = this.#now;
    if (kind === "mark" && (op === "++" || op === "--")) {
      this.#at++;
      return { t: "update", op, of: this.#unary(), before: true };
    }
    if (
      (kind === "mark" && /^[-+!~]$/.test(op)) ||
      (kind === "name" && /^(?:typeof|void|delete|await)$/.test(op))
    ) {
      this.#at++;
      return { t: "unary", op, of: this.#unary() };
    }
    const of = this.#chain();
    const after = this.#now;
    if (after.kind === "mark" && /^(?:\+\+|--)$/.test(after.text) && !after.line) {
      this.#at++;
      return { t: "update", op: after.text, of, before: false };
    }
    return of;
  }

  #chain(): Node {
    let of = this.#is("new") ? this.#fresh() : this.#primary(), stops = false;
    for (;;) {
      const maybe = this.#take("?.");
      stops ||= maybe;
      if (this.#is("(")) of = { t: "call", of, args: this.#list("(", ")"), maybe };
      else if (this.#take("[")) {
        of = { t: "member", of, key: this.#expression(), maybe };
        this.#need("]");
      } else if (maybe || this.#take(".")) {
        of = { t: "member", of, key: text(this.#name()), maybe };
      } else if (this.#now.kind === "template") of = this.#template(of);
      else return stops ? { t: "chain", of } : of;
    }
  }

  #fresh(): Node {
    this.#need("new");
    let of = this.#primary();
    while (this.#take(".")) of = { t: "member", of, key: text(this.#name()), maybe: false };
    return {
      t: "call",
      of,
      args: this.#is("(") ? this.#list("(", ")") : [],
      maybe: false,
      fresh: true,
    };
  }

  #template(tag?: Node): Node {
    const { raw, cooked, parts } = this.#now;
    this.#at++;
    return {
      t: "template",
      raw: raw!,
      text: cooked!,
      parts: parts!.map((part) => new Parser(part).whole()),
      ...(tag ? { tag } : {}),
    };
  }

  #list(open: string, close: string): Node[] {
    this.#need(open);
    const items: Node[] = [];
    while (!this.#take(close)) {
      if (this.#is(",")) items.push({ t: "value", value: undefined });
      else {
        items.push(
          this.#take("...") ? { t: "spread", of: this.#assignment() } : this.#assignment(),
        );
      }
      if (!this.#is(close)) this.#need(",");
    }
    return items;
  }

  #object(): Node {
    this.#need("{");
    const fields: Field[] = [];
    while (!this.#take("}")) {
      fields.push(this.#field());
      if (!this.#is("}")) this.#need(",");
    }
    return { t: "object", fields };
  }

  #field(): Field {
    if (this.#take("...")) {
      return { key: text(""), value: { t: "spread", of: this.#assignment() } };
    }
    const ends = (token: Token) => /^[:,}(=]$/.test(token.text) && token.kind === "mark";
    let async = false, worked = false;
    if (/^(?:async|get|set)$/.test(this.#now.text) && !ends(this.#ahead())) {
      const word = this.#name();
      async = word === "async";
      worked = !async;
    }
    const { kind, text: word } = this.#now;
    let key = text(word);
    if (this.#take("[")) {
      key = this.#assignment();
      this.#need("]");
    } else {
      if (kind !== "name" && kind !== "string" && kind !== "number") {
        throw new SyntaxError(`unexpected ${word}`);
      }
      this.#at++;
    }
    if (this.#is("(")) return { key, value: this.#function(async, false), worked };
    if (this.#take(":")) return { key, value: this.#assignment() };
    if (kind !== "name") throw new SyntaxError("an option without a value");
    const value: Node = { t: "name", name: word };
    return {
      key,
      value: this.#take("=")
        ? { t: "assign", op: "=", to: value, from: this.#assignment() }
        : value,
    };
  }

  #primary(): Node {
    const { kind, text: word } = this.#now;
    if (kind === "template") return this.#template();
    if (kind === "mark") {
      if (word === "(") return this.#parenthesized();
      if (word === "[") return { t: "list", items: this.#list("[", "]") };
      if (word === "{") return this.#object();
    }
    if (kind === "mark" || kind === "end") throw new SyntaxError(`unexpected ${word || "end"}`);
    this.#at++;
    if (kind === "string") return text(word);
    if (kind === "pattern") return { t: "other" };
    if (kind === "number") {
      return word.endsWith("n")
        ? { t: "other" }
        : { t: "value", value: Number(word.replaceAll("_", "")) };
    }
    if (word === "async" && this.#is("function") && !this.#now.line) {
      this.#at++;
      return this.#function(true, false, this.#is("(") ? undefined : this.#name());
    }
    if (word === "function") {
      return this.#function(false, false, this.#is("(") ? undefined : this.#name());
    }
    if (word === "true" || word === "false") return { t: "value", value: word === "true" };
    if (word === "null") return { t: "value", value: null };
    if (word === "undefined") return { t: "value", value: undefined };
    if (word === "this") return { t: "this" };
    if (RESERVED.test(word)) throw new SyntaxError(`unexpected ${word}`);
    return { t: "name", name: word };
  }
}

/** The statements of `source`. Throws when it uses something that this does not read. */
export const parseScript = (source: string): Node[] =>
  new Parser(tokensFrom(source, 0, false).tokens).program();
