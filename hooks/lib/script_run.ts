/**
 * Follows a Codex script through its variables, helpers, branches and saved values, and tells which
 * commands it surely ran. It works on values only. It never executes anything.
 *
 * A value that the script gets from elsewhere is `UNKNOWN`, and so is one that can have changed in a
 * way this cannot follow. Code that perhaps runs is followed too, but what it runs is not sure and
 * what it changes becomes unknown. So a command counts as an approval only when nothing is in doubt.
 *
 * Used by detect_missing_gate1_choices.ts.
 */

import { type Node, parseScript } from "./script_syntax.ts";

const UNKNOWN: unique symbol = Symbol("unknown");
/** Stands for the part of a text that is unknown. */
const GAP = "\uE000";

/** Something that the script can change, and how certain the script was to get there when it began. */
class Holder {
  /** It can change at a moment that this cannot tell, so what it holds is never known. */
  lost = false;
  constructor(readonly made: number, readonly level: number) {}
}
class Variable extends Holder {
  /** A `const`, or a name that is used before its declaration. Changing either one fails. */
  fixed = false;
  /** Its declaration has not been reached yet. */
  unset = false;
  constructor(made: number, level: number, public value: Value) {
    super(made, level);
  }
}
class List extends Holder {
  constructor(made: number, level: number, public items: Value[]) {
    super(made, level);
  }
}
class Options extends Holder {
  /** It can have options that are not in `fields`. */
  open = false;
  constructor(made: number, level: number, readonly fields: Map<string, Value>) {
    super(made, level);
  }
}
class Helper {
  lost = false;
  constructor(
    readonly node: Node & { t: "function" },
    readonly scope: Scope,
    /** What `this` always is in it. Any other helper gets that from the call. */
    readonly bound?: { self: Value },
  ) {}
}
/** Something that the script is given, such as `tools.exec_command`. */
class Given {
  constructor(readonly path: string) {}
}
/** What an async helper returns before it is done, and the commands that it runs if awaited. */
class Later {
  constructor(readonly value: Value, readonly owed: readonly Command[]) {}
}
type Value =
  | typeof UNKNOWN
  | string
  | number
  | boolean
  | null
  | undefined
  | List
  | Options
  | Helper
  | Given
  | Later;
type Plain = string | number | boolean | null | undefined;

/** A value as `store` keeps it. Nothing can change it there. */
export type Kept =
  | typeof UNKNOWN
  | Plain
  | readonly Kept[]
  | { readonly fields: ReadonlyMap<string, Kept>; readonly open: boolean };

/** A command that the script starts. */
export interface Command {
  /** The name of the tool that runs it. */
  tool: string;
  /** Its text. An unknown part reads as `${_}`, and a list of words as JSON. */
  text?: string;
  /** The folder that the call names, if it names one. */
  folder?: string;
  /** Whether the call can name a folder that is unknown. */
  moved: boolean;
  /** Whether the script surely starts it. */
  sure: boolean;
  /** Whether it can run at the same time as others. */
  overlaps: boolean;
}

export interface ScriptRun {
  commands: Command[];
  /** Each value that it saves. Under `undefined` stands one whose name is unknown. */
  saved: Map<string | undefined, Kept>;
}

class Scope {
  readonly names = new Map<string, Variable>();
  constructor(readonly outer?: Scope, readonly whole = false) {}

  find(name: string): Variable | undefined {
    return this.names.get(name) ?? this.outer?.find(name);
  }
  /** Where a `var` belongs. */
  get body(): Scope {
    return this.whole || !this.outer ? this : this.outer.body;
  }
}

/** A helper that is running. */
interface Frame {
  self: Value;
  /** What it returned on a path that it perhaps took. */
  returned: Value[];
  /** Whether whoever called it waits for it. */
  awaited: boolean;
  /** Set when nobody waits for it, so that the caller goes on at its first `await`. */
  loose?: { level: number; paused: boolean; owed: Command[] };
}

type Leave = { how: "return"; value: Value } | { how: "break" | "continue" };
/** The script surely throws here. */
class Thrown extends Error {
  constructor(readonly value: Value) {
    super("thrown");
  }
}
/** The script ends here. */
class Ended extends Error {}
/** An `a?.b.c` stops here. */
class Missing extends Error {}

const MOST_STEPS = 40_000, MOST_CALLS = 60, MOST_TEXT = 400_000;
/** Loops whose end is unknown are followed this often, so that each change reaches what uses it. */
const PASSES = 3;
const SHELLS = /^tools\.(?:exec_command|shell|shell_command)$/;
const GLOBALS =
  /^(?:tools|text|image|notify|store|load|exit|yield_control|eval|ALL_TOOLS|console|JSON|Object|Array|Promise|Math|String|Number|Boolean|Date|RegExp|Map|Set|Error|Symbol|Intl|URL|globalThis|parseInt|parseFloat|isNaN|encodeURIComponent|decodeURIComponent|structuredClone|setTimeout|clearTimeout|setInterval|clearInterval|queueMicrotask|Infinity|NaN|TextEncoder|TextDecoder|Uint8Array)$/;
/** Objects that every part of a script uses, so a change to one can change what any call does. */
const SHARED = /^(?:tools|globalThis|JSON|Object|Array|Promise|String)$|\.prototype$/;
/** These only read what they are given. */
const READS =
  /^(?:text|image|notify|console\.\w+|String|Number|Boolean|parseInt|parseFloat|isNaN|encodeURIComponent|decodeURIComponent|tools\.\w+|Math\.\w+|Object\.keys|Date(?:\.\w+)?|clearTimeout|clearInterval|yield_control|Array\.isArray|Error)$/;
/** These fail on a text that they cannot read. */
const FAILS = /^(?:JSON\.parse|decodeURIComponent|RegExp|URL)$/;
/** What a text can be asked without a pattern. */
const TEXT_METHODS =
  /^(?:trim|trimStart|trimEnd|slice|substring|split|replace|replaceAll|includes|startsWith|endsWith|concat|toUpperCase|toLowerCase|toString|at|charAt|indexOf|lastIndexOf|repeat|padStart|padEnd)$/;

const isPlain = (value: Value): value is Plain =>
  value === null || (typeof value !== "object" && typeof value !== "symbol");
/** Whether all of `value` is known, and it is no object. */
const known = (value: Value): value is Plain =>
  isPlain(value) && !(typeof value === "string" && value.includes(GAP));

/** Whether `value` counts as true, or nothing when that is unknown. */
function truth(value: Value): boolean | undefined {
  if (value === UNKNOWN) return undefined;
  if (typeof value === "string" && value.includes(GAP)) {
    return value.replaceAll(GAP, "") ? true : undefined;
  }
  return !!value;
}

/** `value` as part of a text. */
function inText(value: Value): string {
  if (isPlain(value)) return String(value);
  if (value instanceof List && !value.lost) {
    return value.items.map((one) => one === undefined || one === null ? "" : inText(one)).join();
  }
  return GAP;
}

function plainResult(op: string, a: Plain, b: Plain): Value {
  // deno-lint-ignore no-explicit-any -- JavaScript's own rules decide what mixed values give.
  const [left, right] = [a, b] as [any, any];
  switch (op) {
    case "+":
      return left + right;
    case "-":
      return left - right;
    case "*":
      return left * right;
    case "/":
      return left / right;
    case "%":
      return left % right;
    case "**":
      return left ** right;
    case "==":
      return left == right;
    case "!=":
      return left != right;
    case "===":
      return left === right;
    case "!==":
      return left !== right;
    case "<":
      return left < right;
    case ">":
      return left > right;
    case "<=":
      return left <= right;
    case ">=":
      return left >= right;
  }
  return UNKNOWN;
}

/** The names that a pattern gives a value to. */
function namesIn(to: Node): string[] {
  switch (to.t) {
    case "name":
      return [to.name];
    case "assign":
      return namesIn(to.to);
    case "spread":
      return namesIn(to.of);
    case "list":
      return to.items.flatMap(namesIn);
    case "object":
      return to.fields.flatMap(({ value }) => namesIn(value));
  }
  return [];
}

/** Each name that a `var` anywhere in `body` declares. It exists in the whole helper or script. */
function varsIn(body: readonly (Node | undefined)[]): string[] {
  return body.flatMap((node): string[] => {
    switch (node?.t) {
      case "declare":
        return node.kind === "var" ? node.items.flatMap(({ to }) => namesIn(to)) : [];
      case "block":
        return varsIn(node.body);
      case "if":
        return varsIn([node.yes, node.no]);
      case "for":
        return varsIn([node.start, node.body]);
      case "each":
        return [...node.kind === "var" ? namesIn(node.to) : [], ...varsIn([node.body])];
      case "switch":
        return node.cases.flatMap(({ body }) => varsIn(body));
      case "try":
        return varsIn([node.body, node.handler, node.last]);
    }
    return [];
  });
}

class Follower {
  readonly commands: Command[] = [];
  readonly saved = new Map<string | undefined, Kept>();
  /** The saved values that the script can change, each from its first use on. */
  readonly #slots = new Map<string, Variable>();
  /** What each `load` gave. Changing one could change the saved value, and the others with it. */
  readonly #loads = new Map<Holder, { key: string; whole: Value }>();
  /** A value was saved under a name that is unknown, so every value can have changed. */
  #slotsLost = false;
  #steps = 0;
  #made = 0;
  #calls = 0;
  /** How many choices that are unknown lead to where the script is. */
  #branches = 0;
  /** How many of them can have left a helper or a loop, or ended the script, before this point. */
  readonly #left = { return: 0, loop: 0, throw: 0, end: 0 };
  /** How many async helpers that nobody waits for have paused. */
  #paused = 0;
  /** When the code began that runs at a moment this cannot tell. */
  #since: number | undefined;
  /** What that code read from outside it. */
  readonly #watched = new Set<Holder>();
  readonly #late: Command[] = [];
  /** Commands that can have been given something else than this found. */
  readonly #doubted = new Set<Command>();
  #frame: Frame = { self: undefined, returned: [], awaited: true };
  readonly #frames: Frame[] = [];

  constructor(readonly load: (key: string) => Kept) {}

  /** Nothing is in doubt at level 0. */
  get #level(): number {
    const { return: one, loop, throw: two, end } = this.#left;
    return this.#branches + this.#paused + one + loop + two + end;
  }

  follow(source: string) {
    const body = parseScript(source);
    try {
      const whole = new Scope(undefined, true);
      this.#hoist(body, whole);
      this.#run(body, whole);
    } catch (error) {
      if (error instanceof Ended || error instanceof Thrown) return;
      // It is too long to follow, and what comes after this point can replace any saved value.
      this.#loseSaved();
    }
  }

  // --- What the script can change ---

  #variable(value: Value): Variable {
    return new Variable(++this.#made, this.#level, value);
  }
  #list(items: Value[]): List {
    return new List(++this.#made, this.#level, items);
  }
  #options(fields: [string, Value][] = []): Options {
    return new Options(++this.#made, this.#level, new Map(fields));
  }

  /** Notes that `holder` was read. Code that runs later can find something else in it. */
  #read(holder: Holder) {
    if (this.#since !== undefined && holder.made <= this.#since) this.#watched.add(holder);
  }

  /** Whether `holder` can take exactly what it is given. Otherwise what it holds is in doubt. */
  #write(holder: Holder): boolean {
    if (this.#watched.has(holder)) {
      for (const one of this.#late) {
        one.sure = false;
        this.#doubted.add(one);
      }
    }
    if (this.#since !== undefined && holder.made <= this.#since) holder.lost = true;
    const source = this.#loads.get(holder);
    if (source) {
      this.#slot(source.key).value = UNKNOWN;
      this.saved.set(source.key, UNKNOWN);
      for (const [other, { key, whole }] of this.#loads) {
        if (key === source.key && whole !== source.whole) other.lost = true;
      }
    }
    return !holder.lost && this.#level <= holder.level;
  }

  #set(variable: Variable, value: Value) {
    if (this.#write(variable) || variable.value === value) variable.value = value;
    else variable.value = this.#either(variable.value, value);
  }

  #setField(options: Options, key: Value, value: Value) {
    const sure = this.#write(options);
    if (!known(key)) {
      this.#doubtFields(options);
      this.#lose(value);
      return;
    }
    const name = String(key), before = options.fields.get(name);
    // This gives an object options that it does not show.
    if (name === "__proto__") options.open = true;
    const other = options.fields.has(name) || !options.open ? before : UNKNOWN;
    options.fields.set(name, sure ? value : this.#either(other, value));
  }

  /** An option of an unknown name can replace any of these. */
  #doubtFields(options: Options) {
    options.open = true;
    for (const [name, value] of options.fields) {
      this.#lose(value);
      options.fields.set(name, UNKNOWN);
    }
  }

  /** What is known when it is one of these two. */
  #either(one: Value, other: Value): Value {
    if (one === other) return one;
    this.#lose(one);
    this.#lose(other);
    return UNKNOWN;
  }

  /** Something unknown can now change `value`, or call it. */
  #lose(value: Value) {
    if (value instanceof Later) this.#lose(value.value);
    // What the script was given can then be replaced.
    if (value instanceof Given && SHARED.test(value.path)) this.#left.end++;
    if (!(value instanceof List || value instanceof Options || value instanceof Helper)) return;
    if (value.lost) return;
    value.lost = true;
    if (value instanceof Helper) {
      this.#perhaps(() =>
        this.#afterwards(() =>
          this.#call(value, value.node.params.map(() => UNKNOWN), false, UNKNOWN)
        )
      );
      return;
    }
    this.#write(value);
    for (const one of value instanceof List ? value.items : value.fields.values()) this.#lose(one);
  }

  // --- What perhaps happens ---

  /** Follows code that perhaps runs. */
  #perhaps<T>(run: () => T): T | undefined {
    this.#branches++;
    try {
      return run();
    } catch (error) {
      if (error instanceof Thrown) this.#left.throw++;
      else if (error instanceof Ended) this.#left.end++;
      else throw error;
    } finally {
      this.#branches--;
    }
  }

  /** The same for a statement, which can also leave its loop or helper. */
  #perhapsRun(run: () => Leave | undefined) {
    const leave = this.#perhaps(run);
    if (!leave) return;
    if (leave.how === "return") {
      this.#frame.returned.push(leave.value);
      this.#left.return++;
    } else this.#left.loop++;
  }

  /** Follows code that runs at a moment this cannot tell. */
  #afterwards<T>(run: () => T): T {
    const before = this.#since;
    this.#since ??= this.#made;
    try {
      return run();
    } finally {
      this.#since = before;
    }
  }

  /** Notes commands that run once the script gets here. */
  #commit(commands: readonly Command[]) {
    const level = this.#level;
    if (this.#since !== undefined) this.#late.push(...commands);
    if (level === 0) {
      for (const one of commands) one.sure = !this.#doubted.has(one);
    } else {
      const waiting = [...this.#frames, this.#frame].findLast(({ loose }) =>
        loose?.paused && level === loose.level + 1
      );
      waiting?.loose?.owed.push(...commands);
    }
  }

  #await(value: Value): Value {
    // An awaited helper pauses the one that waits for it as well.
    const loose = [...this.#frames, this.#frame].findLast((frame) => frame.loose)?.loose;
    if (loose && !loose.paused) {
      loose.paused = true;
      this.#paused++;
      this.#since ??= this.#made;
    }
    if (!(value instanceof Later)) return value;
    this.#commit(value.owed);
    return this.#await(value.value);
  }

  // --- Statements ---

  #hoist(body: readonly Node[], scope: Scope) {
    for (const name of varsIn(body)) {
      if (!scope.names.has(name)) scope.names.set(name, this.#variable(undefined));
    }
  }

  #run(body: readonly Node[], scope: Scope): Leave | undefined {
    for (const node of body) {
      if (node.t === "declare" && node.kind !== "var") {
        for (const name of node.items.flatMap(({ to }) => namesIn(to))) {
          const variable = this.#variable(UNKNOWN);
          variable.fixed = variable.unset = true;
          scope.names.set(name, variable);
        }
      }
      if (node.t === "function" && node.name) {
        scope.names.set(node.name, this.#variable(new Helper(node, scope)));
      }
    }
    for (const node of body) {
      const leave = this.#statement(node, scope);
      if (leave) return leave;
    }
  }

  #step() {
    if (++this.#steps > MOST_STEPS) throw new RangeError("too many steps");
  }

  #statement(node: Node, scope: Scope): Leave | undefined {
    this.#step();
    switch (node.t) {
      case "function":
        return;
      case "expression":
        this.#value(node.of, scope);
        return;
      case "declare":
        for (const { to, from } of node.items) {
          // `var x;` leaves what it held.
          if (!from && node.kind === "var" && to.t === "name" && scope.find(to.name)) continue;
          this.#bind(to, from ? this.#value(from, scope) : undefined, scope, node.kind);
        }
        return;
      case "block":
        return this.#run(node.body, new Scope(scope));
      case "if": {
        const test = truth(this.#value(node.test, scope)), { yes, no } = node;
        if (test !== undefined) {
          const taken = test ? yes : no;
          return taken && this.#statement(taken, scope);
        }
        this.#perhapsRun(() => this.#statement(yes, scope));
        if (no) this.#perhapsRun(() => this.#statement(no, scope));
        return;
      }
      case "for":
        return this.#loop(node, new Scope(scope));
      case "each":
        return this.#each(node, scope);
      case "switch":
        return this.#switch(node, new Scope(scope));
      case "try":
        return this.#try(node, scope);
      case "leave": {
        if (node.how === "break" || node.how === "continue") return { how: node.how };
        const { awaited } = this.#frame;
        const value = node.value && this.#value(node.value, scope, awaited);
        if (node.how === "throw") throw new Thrown(value);
        return { how: "return", value };
      }
      default:
        throw new SyntaxError(`unexpected ${node.t}`);
    }
  }

  /** Runs `body` as a loop, which a `break` inside it only leaves. */
  #inLoop(body: () => Leave | undefined): Leave | undefined {
    const before = this.#left.loop;
    try {
      return body();
    } finally {
      this.#left.loop = before;
    }
  }

  #loop(node: Node & { t: "for" }, scope: Scope): Leave | undefined {
    if (node.start) {
      if (node.start.t === "declare") this.#statement(node.start, scope);
      else this.#value(node.start, scope);
    }
    return this.#inLoop(() => {
      for (let first = true;; first = false) {
        const test = (first && node.after) || !node.test
          ? true
          : truth(this.#value(node.test, scope));
        if (test === false) return;
        const turn = () => {
          const leave = this.#statement(node.body, scope);
          if (!leave || leave.how === "continue") {
            if (node.next) this.#value(node.next, scope);
            return;
          }
          return leave;
        };
        if (test === undefined) {
          for (let pass = 0; pass < PASSES; pass++) {
            this.#perhapsRun(turn);
            if (node.test) this.#perhaps(() => this.#value(node.test!, scope));
          }
          return;
        }
        const leave = turn();
        if (leave) return leave.how === "break" ? undefined : leave;
      }
    });
  }

  #each(node: Node & { t: "each" }, scope: Scope): Leave | undefined {
    const of = this.#value(node.of, scope);
    const turn = (value: Value) => {
      const inner = new Scope(scope);
      this.#bind(node.to, node.waits ? this.#await(value) : value, inner, node.kind);
      return this.#statement(node.body, inner);
    };
    const list = of instanceof List ? of : undefined;
    const options = of instanceof Options && node.keys ? of : undefined;
    const sure = () => list ? !list.lost : !!options && !options.lost && !options.open;
    if (!sure()) this.#lose(of);
    // Names are listed before the first turn. Values are read one by one, as the loop gets there.
    const names = !node.keys
      ? undefined
      : list
      ? list.items.map((_, index) => String(index))
      : [...options?.fields.keys() ?? []];
    return this.#inLoop(() => {
      for (let index = 0; sure(); index++) {
        if (list) this.#read(list);
        else if (options) this.#read(options);
        if (index >= (names ?? list!.items).length) return;
        // A name that is gone by now gets no turn.
        const gone = names &&
          (list ? index >= list.items.length : !options!.fields.has(names[index]));
        if (gone) continue;
        const leave = turn(names ? names[index] : list!.items[index]);
        if (leave?.how === "break") return;
        if (leave?.how === "return") return leave;
      }
      // What is left to do is unknown.
      for (let pass = 0; pass < PASSES; pass++) this.#perhapsRun(() => turn(UNKNOWN));
    });
  }

  #switch(node: Node & { t: "switch" }, scope: Scope): Leave | undefined {
    const on = this.#value(node.on, scope);
    return this.#inLoop(() => {
      let match = -1, doubt = false;
      for (const [index, { test }] of node.cases.entries()) {
        if (!test) continue;
        const check = () => truth(this.#compare("===", on, this.#value(test, scope)));
        // A later case is only compared when no earlier one matched.
        const same: boolean | undefined = doubt ? this.#perhaps(check) : check();
        if (same) {
          match = index;
          break;
        }
        doubt ||= same === undefined;
      }
      if (doubt) {
        for (const { body } of node.cases) this.#perhapsRun(() => this.#run(body, scope));
        return;
      }
      const start = match < 0 ? node.cases.findIndex(({ test }) => !test) : match;
      if (start < 0) return;
      const leave = this.#run(node.cases.slice(start).flatMap(({ body }) => body), scope);
      return leave?.how === "break" ? undefined : leave;
    });
  }

  #try({ body, name, handler, last }: Node & { t: "try" }, scope: Scope): Leave | undefined {
    const before = this.#left.throw;
    let leave: Leave | undefined, thrown: Thrown | undefined;
    const handle = (value: Value) => {
      const inner = new Scope(scope);
      if (name) this.#bind(name, value, inner, "let");
      return handler && this.#statement(handler, inner);
    };
    try {
      leave = this.#statement(body, scope);
    } catch (error) {
      if (!(error instanceof Thrown)) throw error;
      thrown = error;
    }
    const fails = this.#left.throw > before;
    if (handler) this.#left.throw = before;
    try {
      if (thrown && handler) {
        const { value } = thrown;
        thrown = undefined;
        leave = handle(value);
      } else if (handler) {
        const left = { ...this.#left };
        this.#perhapsRun(() => handle(UNKNOWN));
        // A tool that fails says so in its result. Only other code makes it likely to get here.
        if (!fails) Object.assign(this.#left, left);
      }
    } catch (error) {
      if (!(error instanceof Thrown)) throw error;
      thrown = error;
    }
    const final = last && this.#statement(last, scope);
    if (final) return final;
    if (thrown) throw thrown;
    return leave;
  }

  // --- Names ---

  #doubtName(name: string, scope: Scope) {
    const variable = scope.find(name);
    if (variable) variable.value = this.#either(variable.value, UNKNOWN);
  }

  /** Gives `value` to a name or to each name in a pattern. Without a `kind` they exist already. */
  #bind(to: Node, value: Value, scope: Scope, kind?: string): void {
    switch (to.t) {
      case "name": {
        if (kind) {
          const target = kind === "var" ? scope.body : scope, old = target.names.get(to.name);
          if (old && kind === "var") return this.#set(old, value);
          const made = this.#variable(value);
          made.fixed = kind === "const";
          target.names.set(to.name, made);
          return;
        }
        const variable = scope.find(to.name);
        if (variable?.fixed) throw new Thrown(UNKNOWN);
        if (variable) return this.#set(variable, value);
        // The script replaces something that it was given, or makes a name that every part shares.
        if (GLOBALS.test(to.name)) this.#left.end++;
        let whole = scope;
        while (whole.outer) whole = whole.outer;
        whole.names.set(to.name, this.#variable(this.#level ? UNKNOWN : value));
        return;
      }
      case "assign": {
        const missing = value === UNKNOWN ? undefined : value === undefined;
        if (missing === false) return this.#bind(to.to, value, scope, kind);
        const other = missing
          ? this.#value(to.from, scope)
          : this.#either(UNKNOWN, this.#perhaps(() => this.#value(to.from, scope)));
        return this.#bind(to.to, other, scope, kind);
      }
      case "list": {
        const whole = value instanceof List && !value.lost ? value : undefined;
        if (!whole) this.#lose(value);
        else this.#read(whole);
        to.items.forEach((item, index) => {
          if (item.t === "value") return;
          // A default value before this one can have changed the list.
          const list = whole?.lost ? undefined : whole;
          if (item.t === "spread") {
            const rest = list ? this.#list(list.items.slice(index)) : UNKNOWN;
            return this.#bind(item.of, rest, scope, kind);
          }
          this.#bind(item, list ? list.items[index] : UNKNOWN, scope, kind);
        });
        return;
      }
      case "object": {
        const used = new Set<string>();
        for (const field of to.fields) {
          if (field.value.t === "spread") {
            const rest = this.#copy(value);
            for (const name of used) rest.fields.delete(name);
            this.#bind(field.value.of, rest, scope, kind);
            continue;
          }
          const key = this.#value(field.key, scope);
          if (known(key)) used.add(String(key));
          this.#bind(field.value, this.#member(value, key), scope, kind);
        }
        return;
      }
      case "member": {
        const of = this.#value(to.of, scope), key = this.#value(to.key, scope);
        return this.#assignMember(of, key, value);
      }
      default:
        throw new SyntaxError("cannot be assigned");
    }
  }

  #assignMember(of: Value, key: Value, value: Value) {
    if (of instanceof Options) this.#setField(of, key, value);
    else if (of instanceof List) {
      const sure = this.#write(of), index = known(key) ? Number(key) : NaN;
      if (sure && Number.isInteger(index) && index >= 0 && index <= of.items.length) {
        of.items[index] = value;
      } else {
        this.#lose(of);
        this.#lose(value);
      }
    } else {
      // The script changes what it was given.
      if (of instanceof Given) this.#left.end++;
      if (of === undefined || of === null) throw new Thrown(UNKNOWN);
      this.#lose(value);
    }
  }

  // --- Values ---

  /** A new object with the options of `value`. */
  #copy(value: Value): Options {
    const made = this.#options();
    this.#copyInto(made, value);
    return made;
  }

  #copyInto(made: Options, value: Value) {
    if (value === undefined || value === null || typeof value === "number") return;
    if (!(value instanceof Options) || value.lost) {
      this.#lose(value);
      return this.#doubtFields(made);
    }
    this.#read(value);
    if (value.open) this.#doubtFields(made);
    for (const [name, one] of value.fields) made.fields.set(name, one);
  }

  #value(node: Node, scope: Scope, awaited = false): Value {
    this.#step();
    switch (node.t) {
      case "value":
        return node.value;
      case "other":
        return UNKNOWN;
      case "this":
        return this.#frame.self;
      case "name":
        return this.#named(node.name, scope);
      case "template": {
        const raw = node.tag && this.#value(node.tag, scope);
        const parts = node.parts.map((part) => this.#value(part, scope));
        if (node.tag && !(raw instanceof Given && raw.path === "String.raw")) {
          this.#lose(raw);
          for (const part of parts) this.#lose(part);
          return UNKNOWN;
        }
        const texts = node.tag ? node.raw : node.text;
        return this.#text(
          texts.map((one, index) => one + (index < parts.length ? inText(parts[index]) : "")).join(
            "",
          ),
        );
      }
      case "list": {
        const items = this.#items(node.items, scope);
        return items ? this.#list(items) : UNKNOWN;
      }
      case "object":
        return this.#object(node, scope);
      case "function":
        return new Helper(node, scope, node.arrow ? { self: this.#frame.self } : undefined);
      case "unary":
        return this.#unary(node, scope);
      case "update": {
        const before = this.#value(node.of, scope);
        const number = known(before) ? Number(before) : UNKNOWN;
        const after = number === UNKNOWN ? UNKNOWN : number + (node.op === "++" ? 1 : -1);
        this.#bind(node.of, after, scope);
        return node.before ? after : number;
      }
      case "binary":
        return this.#binary(node, scope, awaited);
      case "assign":
        return this.#assign(node, scope);
      case "choose": {
        const test = truth(this.#value(node.test, scope));
        if (test !== undefined) return this.#value(test ? node.yes : node.no, scope, awaited);
        const yes = this.#perhaps(() => this.#value(node.yes, scope, awaited));
        const no = this.#perhaps(() => this.#value(node.no, scope, awaited));
        return this.#either(yes, no);
      }
      case "chain":
        return this.#chain(node.of, scope, awaited);
      case "member": {
        const of = this.#value(node.of, scope);
        if (node.maybe) this.#goOn(of);
        const key = this.#value(node.key, scope);
        return this.#member(of, key);
      }
      case "call":
        return this.#callNode(node, scope, awaited);
      case "sequence":
        return node.items.map((item, index) =>
          this.#value(item, scope, awaited && index === node.items.length - 1)
        ).at(-1);
      default:
        throw new SyntaxError(`unexpected ${node.t}`);
    }
  }

  /** Follows an `a?.b.c`. Once it is unknown whether it goes on, the rest of it perhaps runs. */
  #chain(of: Node, scope: Scope, awaited: boolean): Value {
    const before = this.#branches;
    try {
      const value = this.#value(of, scope, awaited);
      return this.#branches > before ? this.#either(undefined, value) : value;
    } catch (error) {
      if (error instanceof Missing) return undefined;
      if (this.#branches === before) throw error;
      if (error instanceof Thrown) this.#left.throw++;
      else if (error instanceof Ended) this.#left.end++;
      else throw error;
      return UNKNOWN;
    } finally {
      this.#branches = before;
    }
  }

  /** Stops an `a?.b` when `value` is missing. */
  #goOn(value: Value) {
    if (value === undefined || value === null) throw new Missing();
    // It is unknown which other tools and functions there are.
    if (
      value === UNKNOWN ||
      (value instanceof Given && !SHELLS.test(value.path) && value.path.includes("."))
    ) {
      this.#branches++;
    }
  }

  #text(text: string): Value {
    return text.length > MOST_TEXT ? GAP : text;
  }

  #named(name: string, scope: Scope): Value {
    const variable = scope.find(name);
    if (variable) {
      if (variable.unset) throw new Thrown(UNKNOWN);
      this.#read(variable);
      return variable.lost ? UNKNOWN : variable.value;
    }
    return GLOBALS.test(name) ? new Given(name) : UNKNOWN;
  }

  /** The values of a list or a call, or nothing when it is unknown how many there are. */
  #items(nodes: readonly Node[], scope: Scope): Value[] | undefined {
    const items: Value[] = [];
    let whole = true;
    for (const node of nodes) {
      const value = this.#value(node.t === "spread" ? node.of : node, scope);
      if (node.t !== "spread") items.push(value);
      else if (value instanceof List && !value.lost) {
        this.#read(value);
        items.push(...value.items);
      } else {
        this.#lose(value);
        whole = false;
      }
    }
    if (whole) return items;
    for (const one of items) this.#lose(one);
  }

  #object(node: Node & { t: "object" }, scope: Scope): Options {
    const made = this.#options();
    for (const { key, value, worked } of node.fields) {
      if (value.t === "spread") {
        this.#copyInto(made, this.#value(value.of, scope));
        continue;
      }
      const name = this.#value(key, scope);
      let given = this.#value(value, scope);
      // Reading or changing the option runs this one.
      if (worked && value.t === "function") given = new Helper(value, scope, { self: made });
      if (worked) this.#lose(given);
      this.#setField(made, name, worked ? UNKNOWN : given);
    }
    return made;
  }

  #unary({ op, of }: Node & { t: "unary" }, scope: Scope): Value {
    if (op === "await") return this.#await(this.#value(of, scope, true));
    if (op === "delete") {
      const target = of.t === "chain" ? of.of : of;
      if (target.t !== "member") return UNKNOWN;
      const from = this.#value(target.of, scope), key = this.#value(target.key, scope);
      if (from instanceof Options && known(key) && this.#write(from)) {
        from.fields.delete(String(key));
      } else this.#lose(from);
      return true;
    }
    const value = this.#value(of, scope);
    if (op === "void") return undefined;
    if (op === "!") {
      const held = truth(value);
      return held === undefined ? UNKNOWN : !held;
    }
    if (op === "typeof") {
      return value instanceof Helper
        ? "function"
        : value instanceof List || value instanceof Options || value instanceof Later
        ? "object"
        : isPlain(value)
        ? value === null ? "object" : typeof value
        : UNKNOWN;
    }
    if (!known(value)) return UNKNOWN;
    return op === "-" ? -Number(value) : op === "+" ? Number(value) : ~Number(value);
  }

  #compare(op: string, left: Value, right: Value): Value {
    if (known(left) && known(right)) return plainResult(op, left, right);
    if (left === UNKNOWN || right === UNKNOWN || !/^[!=]==?$/.test(op)) return UNKNOWN;
    if (typeof left === "string" && typeof right === "string") return UNKNOWN;
    return isPlain(left) && isPlain(right) ? UNKNOWN : (left === right) === (op[0] === "=");
  }

  #join(op: string, left: Value, right: Value): Value {
    const texts = [left, right].some((one) =>
      typeof one === "string" || one instanceof List || one instanceof Options
    );
    if (op === "+" && texts && !(known(left) && known(right))) {
      return this.#text(inText(left) + inText(right));
    }
    const made = this.#compare(op, left, right);
    return typeof made === "string" ? this.#text(made) : made;
  }

  /** What `&&`, `||` or `??` gives when its first part is `left`. */
  #shortcut(op: string, left: Value, right: () => Value): Value {
    const held = op === "??"
      ? left === UNKNOWN ? undefined : left !== undefined && left !== null
      : truth(left);
    if (held !== undefined) return held === (op === "&&") ? right() : left;
    return this.#either(left, this.#perhaps(right));
  }

  #binary({ op, left, right }: Node & { t: "binary" }, scope: Scope, awaited: boolean): Value {
    const one = this.#value(left, scope);
    if (/^(?:&&|\|\||\?\?)$/.test(op)) {
      return this.#shortcut(op, one, () => this.#value(right, scope, awaited));
    }
    return this.#join(op, one, this.#value(right, scope));
  }

  #assign({ op, to, from }: Node & { t: "assign" }, scope: Scope): Value {
    if (op === "=") {
      const value = this.#value(from, scope);
      this.#bind(to, value, scope);
      return value;
    }
    const before = this.#value(to, scope), sign = op.slice(0, -1);
    const value = /^(?:&&|\|\||\?\?)$/.test(sign)
      ? this.#shortcut(sign, before, () => this.#value(from, scope))
      : this.#join(sign, before, this.#value(from, scope));
    this.#bind(to, value, scope);
    return value;
  }

  #member(of: Value, key: Value): Value {
    if (of === undefined || of === null) throw new Thrown(UNKNOWN);
    if (of instanceof Given) return known(key) ? new Given(`${of.path}.${key}`) : UNKNOWN;
    if (of instanceof Options) {
      this.#read(of);
      if (of.lost) return UNKNOWN;
      if (!known(key)) {
        this.#lose(of);
        return UNKNOWN;
      }
      const name = String(key);
      if (of.fields.has(name)) return of.fields.get(name);
      return of.open || name in Object.prototype ? UNKNOWN : undefined;
    }
    if (of instanceof List) {
      this.#read(of);
      if (of.lost) return UNKNOWN;
      if (key === "length") return of.items.length;
      if (known(key) && /^\d+$/.test(String(key))) return of.items[Number(key)];
      if (!known(key)) this.#lose(of);
      return UNKNOWN;
    }
    if (typeof of === "string" && known(of) && known(key)) {
      if (key === "length") return of.length;
      if (/^\d+$/.test(String(key))) return of[Number(key)];
    }
    return UNKNOWN;
  }

  // --- Calls ---

  #callNode(node: Node & { t: "call" }, scope: Scope, awaited: boolean): Value {
    const { of, maybe } = node;
    let self: Value = UNKNOWN, callee: Value, key: Value;
    if (of.t === "member") {
      self = this.#value(of.of, scope);
      if (of.maybe) this.#goOn(self);
      key = this.#value(of.key, scope);
      callee = this.#member(self, key);
    } else callee = this.#value(of, scope);
    if (maybe) this.#goOn(callee);
    const args = this.#items(node.args, scope);
    if (!args) {
      this.#lose(callee);
      this.#lose(self);
      return UNKNOWN;
    }
    if (node.fresh) {
      if (callee instanceof Given && FAILS.test(callee.path)) this.#left.throw++;
      this.#lose(callee);
      for (const one of args) this.#lose(one);
      return UNKNOWN;
    }
    if (callee instanceof Helper) return this.#call(callee, args, awaited, self);
    if (callee instanceof Given) {
      if (callee.path === "eval") return this.#evaluate(args[0], scope, awaited);
      return this.#given(callee.path, args, awaited);
    }
    if (of.t === "member" && callee === UNKNOWN) return this.#method(self, key, args, awaited);
    for (const one of args) this.#lose(one);
    // Without such a name the script fails here. Something else that it cannot call ends it too.
    if (callee !== UNKNOWN || (of.t === "name" && !scope.find(of.name))) this.#left.throw++;
    return UNKNOWN;
  }

  /** Calls `helper` on `receiver`, which only a call such as `a.b()` gives. */
  #call(
    helper: Helper,
    args: readonly Value[],
    awaited: boolean,
    receiver: Value = UNKNOWN,
  ): Value {
    const { node, scope, bound } = helper, self = bound ? bound.self : receiver;
    if (++this.#calls > MOST_CALLS) throw new RangeError("too many calls");
    const inner = new Scope(scope, true), outer = this.#frame, left = { ...this.#left };
    const paused = this.#paused, since = this.#since, level = this.#level;
    const loose = node.async && !awaited ? { level, paused: false, owed: [] } : undefined;
    this.#frames.push(outer);
    // A helper that is not async hands on what it returns, for its caller to wait for.
    this.#frame = { self, returned: [], awaited, loose };
    let value: Value;
    try {
      if (!node.arrow) inner.names.set("arguments", this.#variable(UNKNOWN));
      node.params.forEach((param, index) => {
        if (param.t === "spread") {
          this.#bind(param.of, this.#list(args.slice(index)), inner, "let");
        } else this.#bind(param, args[index], inner, "let");
      });
      this.#hoist(node.body, inner);
      const leave = this.#run(node.body, inner);
      value = leave?.how === "return" ? leave.value : undefined;
      if (node.async && value instanceof Later) {
        this.#commit(value.owed);
        value = value.value;
      }
      for (const other of this.#frame.returned) value = this.#either(value, other);
    } catch (error) {
      // The caller only learns that it failed when it waits for it.
      if (!loose || !(error instanceof Thrown)) throw error;
      value = UNKNOWN;
      left.throw++;
    } finally {
      this.#frame = outer;
      this.#frames.pop();
      this.#calls--;
      this.#left.return = left.return;
      this.#left.loop = left.loop;
      if (loose) {
        this.#left.throw = Math.max(left.throw, this.#left.throw);
        this.#paused = paused;
        this.#since = since;
      }
    }
    return loose ? new Later(value, loose.owed) : value;
  }

  /** Code that this cannot read runs here. It can change anything, a saved value included. */
  #unseen() {
    this.#left.end++;
    this.#loseSaved();
  }

  /** Runs `source` as `eval` does, and gives what its last expression gives. */
  #evaluate(source: Value, scope: Scope, awaited: boolean): Value {
    if (typeof source !== "string") {
      if (source === UNKNOWN) this.#unseen();
      return source;
    }
    if (!known(source)) {
      this.#unseen();
      return UNKNOWN;
    }
    let body: Node[];
    try {
      body = parseScript(source);
    } catch {
      this.#unseen();
      return UNKNOWN;
    }
    const inner = new Scope(scope, true), last = body.at(-1);
    this.#hoist(body, inner);
    // Its own names can also replace the ones around it.
    for (const name of inner.names.keys()) this.#doubtName(name, scope);
    for (const node of body) {
      if (node.t === "function" && node.name) this.#doubtName(node.name, scope);
    }
    if (++this.#calls > MOST_CALLS) throw new RangeError("too many calls");
    try {
      if (last?.t !== "expression") {
        this.#run(body, inner);
        return UNKNOWN;
      }
      if (this.#run(body.slice(0, -1), inner)) return UNKNOWN;
      return this.#value(last.of, inner, awaited);
    } finally {
      this.#calls--;
    }
  }

  /** Calls something that the script was given. */
  #given(path: string, args: readonly Value[], awaited: boolean): Value {
    const [first, second] = args;
    if (path.startsWith("tools.")) {
      this.#start(path, first, awaited);
      return awaited ? UNKNOWN : new Later(UNKNOWN, []);
    }
    switch (path) {
      case "exit":
        throw new Ended();
      case "load":
        return this.#loaded(first);
      case "store":
        this.#store(first, second);
        return undefined;
      case "structuredClone": {
        const copy = this.#keep(first);
        return this.#restore(copy);
      }
      case "String":
        return args.length ? inText(first) : "";
      case "Promise.resolve":
        return first instanceof Later ? first : new Later(first, []);
      case "Promise.all":
      case "Promise.allSettled": {
        if (!(first instanceof List) || first.lost) break;
        this.#read(first);
        const owed = first.items.flatMap((one) => one instanceof Later ? one.owed : []);
        const values = first.items.map((one) => one instanceof Later ? one.value : one);
        return new Later(path === "Promise.all" ? this.#list(values) : UNKNOWN, owed);
      }
      case "Object.assign": {
        if (!(first instanceof Options) || first.lost || !this.#write(first)) break;
        for (const one of args.slice(1)) this.#copyInto(first, one);
        return first;
      }
      case "Object.freeze":
        return first;
      case "JSON.stringify":
        if (args.length === 1 && typeof first === "string" && known(first)) {
          return JSON.stringify(first);
        }
        return GAP;
    }
    if (path === "JSON.parse" && args.length === 1 && known(first)) return this.#parsed(first);
    if (FAILS.test(path)) this.#left.throw++;
    if (!READS.test(path)) { for (const one of args) this.#lose(one); }
    return UNKNOWN;
  }

  #parsed(text: Plain): Value {
    const keep = (value: unknown): Kept =>
      Array.isArray(value) ? value.map(keep) : value && typeof value === "object"
        ? {
          open: Object.hasOwn(value, "__proto__"),
          fields: new Map(Object.entries(value).map(([name, one]) => [name, keep(one)])),
        }
        : value as Plain;
    let value: unknown;
    try {
      value = JSON.parse(String(text));
    } catch {
      throw new Thrown(UNKNOWN);
    }
    return this.#restore(keep(value));
  }

  /** Calls a method of something that is no object of the script's own making. */
  #method(self: Value, key: Value, args: readonly Value[], awaited: boolean): Value {
    const name = known(key) ? String(key) : "";
    if (typeof self === "string") {
      if (name === "concat") return this.#text([self, ...args].map(inText).join(""));
      if (known(self) && TEXT_METHODS.test(name) && args.every(known)) {
        return this.#textMethod(self, name, args as Plain[]);
      }
      return /^trim(?:Start|End)?$/.test(name) ? self : UNKNOWN;
    }
    if (self instanceof List && !self.lost) {
      const made = this.#listMethod(self, name, args);
      if (made !== undefined) return made.value;
    }
    if (self instanceof Later) {
      const [next] = args;
      if (name === "then" && next instanceof Helper) {
        // It runs once the first one is done, and only if that goes well.
        const body: Node = {
          t: "function",
          params: [],
          async: true,
          arrow: true,
          body: [
            { t: "expression", of: { t: "unary", op: "await", of: { t: "name", name: "first" } } },
            {
              t: "leave",
              how: "return",
              value: {
                t: "call",
                of: { t: "name", name: "next" },
                args: [{ t: "unary", op: "await", of: { t: "name", name: "first" } }],
                maybe: false,
              },
            },
          ],
        };
        const scope = new Scope(undefined, true);
        scope.names.set("first", this.#variable(self));
        scope.names.set("next", this.#variable(next));
        return this.#call(new Helper(body, scope), [], awaited);
      }
      for (const one of args) this.#lose(one);
      return name === "catch" || name === "finally"
        ? new Later(this.#either(UNKNOWN, self.value), self.owed)
        : UNKNOWN;
    }
    // It can change what it belongs to, and keep what it is given.
    this.#lose(self);
    for (const one of args) this.#lose(one);
    return UNKNOWN;
  }

  #textMethod(self: string, name: string, args: readonly Plain[]): Value {
    if (
      (name === "repeat" || name.startsWith("pad")) && self.length * Number(args[0]) > MOST_TEXT
    ) {
      return UNKNOWN;
    }
    try {
      const method = Reflect.get(String.prototype, name);
      const made: unknown = Reflect.apply(method, self, args);
      if (Array.isArray(made)) return this.#list(made.map(String));
      return typeof made === "string" ? this.#text(made) : made as number | boolean | undefined;
    } catch {
      throw new Thrown(UNKNOWN);
    }
  }

  /** What a list's method gives, or nothing when this does not follow that method. */
  #listMethod(list: List, name: string, args: readonly Value[]): { value: Value } | undefined {
    this.#read(list);
    const [first] = args, { items } = list;
    /** What each call gave and was given. The list can change before its next item is read. */
    const each = () => {
      const given: Value[] = [], made: Value[] = [];
      for (let index = 0, count = items.length; index < count; index++) {
        const call = (item: Value) => {
          given[index] = item;
          return this.#call(first as Helper, [item, index, list], false);
        };
        this.#read(list);
        if (list.lost) made[index] = this.#perhaps(() => call(UNKNOWN)) && UNKNOWN;
        else made[index] = index < items.length ? call(items[index]) : undefined;
        if (list.lost) made[index] = this.#either(made[index], UNKNOWN);
      }
      return { given, made };
    };
    switch (name) {
      case "map":
      case "flatMap":
        if (!(first instanceof Helper) || name === "flatMap") return undefined;
        return { value: this.#list(each().made) };
      case "forEach":
        if (!(first instanceof Helper)) return undefined;
        each();
        return { value: undefined };
      case "filter": {
        if (!(first instanceof Helper) && !(first instanceof Given && first.path === "Boolean")) {
          return undefined;
        }
        const { given, made } = first instanceof Helper ? each() : { given: items, made: items };
        const keep = made.map(truth);
        if (keep.includes(undefined)) return undefined;
        return { value: this.#list(given.filter((_, index) => keep[index])) };
      }
      case "join": {
        if (args.length && !known(first)) return undefined;
        const between = first === undefined ? "," : String(first);
        return {
          value: this.#text(
            items.map((one) => one === undefined || one === null ? "" : inText(one)).join(between),
          ),
        };
      }
      case "push":
        if (!this.#write(list)) return undefined;
        return { value: items.push(...args) };
      case "pop":
        if (!this.#write(list)) return undefined;
        return { value: items.pop() };
      case "slice":
        if (!args.every(known)) return undefined;
        return { value: this.#list(items.slice(...args.map(Number))) };
      case "concat":
        if (args.some((one) => one === UNKNOWN || (one instanceof List && one.lost))) {
          return undefined;
        }
        return {
          value: this.#list([
            ...items,
            ...args.flatMap((one): Value[] => one instanceof List ? one.items : [one]),
          ]),
        };
      case "at":
        return known(first) ? { value: items.at(Number(first)) } : undefined;
    }
    return undefined;
  }

  // --- Saved values and commands ---

  /** The saved value under `key`, as this script leaves it. */
  #slot(key: string): Variable {
    let slot = this.#slots.get(key);
    if (!slot) {
      // It held this before the script began.
      slot = new Variable(0, 0, this.#slotsLost ? UNKNOWN : this.#restore(this.load(key)));
      this.#slots.set(key, slot);
    }
    return slot;
  }

  #loaded(key: Value): Value {
    if (!known(key)) return UNKNOWN;
    const slot = this.#slot(String(key));
    this.#read(slot);
    if (slot.lost) return UNKNOWN;
    const whole = this.#restore(this.#keep(slot.value));
    const note = (value: Value) => {
      if (!(value instanceof List || value instanceof Options)) return;
      this.#loads.set(value, { key: String(key), whole });
      for (const one of value instanceof List ? value.items : value.fields.values()) note(one);
    };
    note(whole);
    return whole;
  }

  /** Any saved value can have been replaced. Only a later write under a known name settles one. */
  #loseSaved() {
    for (const slot of this.#slots.values()) {
      this.#write(slot);
      slot.value = UNKNOWN;
    }
    for (const key of this.saved.keys()) this.saved.set(key, UNKNOWN);
    this.#slotsLost = true;
    this.saved.set(undefined, UNKNOWN);
  }

  #store(key: Value, value: Value) {
    if (!known(key)) return this.#loseSaved();
    const slot = this.#slot(String(key));
    this.#set(slot, this.#restore(this.#keep(value)));
    this.saved.set(String(key), slot.lost ? UNKNOWN : this.#keep(slot.value));
  }

  #keep(value: Value, within: readonly Value[] = []): Kept {
    if (isPlain(value)) return value;
    if (!(value instanceof List || value instanceof Options)) return UNKNOWN;
    if (value.lost || within.includes(value)) return UNKNOWN;
    this.#read(value);
    const inside = [...within, value];
    if (value instanceof List) return value.items.map((one) => this.#keep(one, inside));
    return {
      open: value.open,
      fields: new Map([...value.fields].map(([name, one]) => [name, this.#keep(one, inside)])),
    };
  }

  #restore(kept: Kept): Value {
    if (Array.isArray(kept)) return this.#list(kept.map((one: Kept) => this.#restore(one)));
    if (typeof kept !== "object" || kept === null) return kept as Value;
    const { fields, open } = kept as Exclude<Kept, symbol | Plain | readonly Kept[]>;
    const made = this.#options([...fields].map(([name, one]) => [name, this.#restore(one)]));
    made.open = open;
    return made;
  }

  /** Notes a command, or another tool, that the script starts. */
  #start(path: string, options: Value, awaited: boolean) {
    const command: Command = {
      tool: path.slice("tools.".length),
      moved: false,
      sure: false,
      overlaps: !awaited || this.#since !== undefined ||
        [...this.#frames, this.#frame].some(({ loose }) => loose),
    };
    if (SHELLS.test(path)) {
      const option = (name: string) =>
        options instanceof Options ? this.#member(options, name) : UNKNOWN;
      const names = path === "tools.exec_command" ? ["cmd", "command"] : ["command", "cmd"];
      const value = option(names[0]) ?? option(names[1]);
      const folders = [option("workdir"), option("cwd")];
      if (typeof value === "string") command.text = value.replaceAll(GAP, "${_}");
      else if (value instanceof List && !value.lost && value.items.every(isPlain)) {
        command.text = JSON.stringify(value.items).replaceAll(GAP, "${_}");
      }
      const named = folders.filter((one) => one !== undefined);
      command.moved = named.length > 1 ||
        named.some((one) => typeof one !== "string" || !known(one));
      if (named.length && !command.moved) command.folder = String(named[0]);
    }
    this.commands.push(command);
    this.#commit([command]);
  }
}

/**
 * What `source` runs and saves, when `load` gives what was saved before. Returns nothing when the
 * script cannot be read.
 */
export function followScript(source: string, load: (key: string) => Kept): ScriptRun | undefined {
  const follower = new Follower(load);
  try {
    follower.follow(source);
  } catch {
    return undefined;
  }
  return { commands: follower.commands, saved: follower.saved };
}

/** A saved value of which nothing is known. */
export const UNSEEN_VALUE: Kept = UNKNOWN;
