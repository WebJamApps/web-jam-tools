/**
 * Where each character of a shell command runs, so that a variable one part sets or clears is applied
 * only to the commands it reaches (web-jam-tools#2475).
 */

/**
 * One nesting level. A "shell" (parentheses, a pipeline stage, a background job) keeps its changes to
 * itself. A "branch" (after `&&` or `||`) may never have run once its list is over.
 */
export interface Scope {
  kind: "shell" | "branch";
  /** A branch after `||`, which runs only when what came before it failed. */
  fallback?: boolean;
}

interface Frame {
  quote: string;
  base: Scope[];
  branches: Scope[];
  /** Where the current list and pipeline stage began. */
  list: number;
  stage: number;
  piped: boolean;
  /** The list's last operator was `||`, so what follows does not depend on the part before it. */
  or: boolean;
}

/**
 * The scopes open at each character. `clear` is false for syntax this does not follow, such as
 * braces, backquotes and here-documents.
 */
export function scopesAt(command: string): { at: Scope[][]; clear: boolean } {
  const at: Scope[][] = [];
  const outer: Frame[] = [];
  let clear = !command.includes("<<");
  const open = (base: Scope[], start: number): Frame => ({
    quote: "",
    base,
    branches: [],
    list: start,
    stage: start,
    piped: false,
    or: false,
  });
  let now = open([], 0);
  /** A pipe or `&` shows only at its end that what came before it ran in a shell of its own. */
  const wrap = (from: number, to: number, depth: number) => {
    const shell: Scope = { kind: "shell" };
    for (let i = from; i < to; i++) {
      at[i] = [...at[i].slice(0, depth), shell, ...at[i].slice(depth)];
    }
  };
  const endStage = (end: number) => {
    if (now.piped) wrap(now.stage, end, now.base.length + now.branches.length);
  };
  const endList = (next: number) => {
    now = { ...open(now.base, next), quote: now.quote };
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i], next = command[i + 1], before = command[i - 1];
    const wordStart = i === 0 || /[\s;&|(]/.test(before);
    at[i] = [...now.base, ...now.branches];
    if (char === "\\" && now.quote !== "'") {
      if (next !== undefined) at[i + 1] = at[i];
      i++;
    } else if (char === "(" && (!now.quote || now.quote === '"' && before === "$")) {
      if (next === ")") clear = false; // A function runs later, or never.
      outer.push(now);
      now = open([...at[i], { kind: "shell" }], i + 1);
    } else if (now.quote) {
      if (char === "`" && now.quote === '"') clear = false;
      if (char === now.quote) now.quote = "";
    } else if (char === "'" || char === '"') now.quote = char;
    else if (char === "`" || char === "{" && wordStart) clear = false;
    else if (char === ")") {
      endStage(i);
      const parent = outer.pop();
      if (parent) now = parent;
      else clear = false;
    } else if (char === "#" && wordStart) {
      const fresh = !command.slice(now.stage, i).trim();
      for (; i + 1 < command.length && command[i + 1] !== "\n"; i++) at[i + 1] = at[i];
      if (fresh) now.stage = i + 1;
    } else if (char === "|" && before !== ">" || char === "&" && next === "&") {
      endStage(i);
      const branch: Scope = { kind: "branch", fallback: char === "|" };
      if (char === next) {
        // `c` in `a && b && c` runs only after `b` did. After an `||`, either side may have run.
        const branches = char === "&" && !now.or ? [...now.branches, branch] : [branch];
        now = { ...now, branches, piped: false, or: char === "|" };
        at[++i] = at[i - 1];
      } else {
        if (!now.piped) wrap(now.stage, i, now.base.length + now.branches.length);
        now.piped = true;
        if (next === "&") at[++i] = at[i - 1];
      }
      now.stage = i + 1;
    } else if (char === "&" && before !== ">" && before !== "<" && next !== ">") {
      endStage(i);
      wrap(now.list, i, now.base.length);
      endList(i + 1);
    } else if (char === ";" || char === "\n") {
      // A line that ends in an operator continues on the next one.
      const continues = char === "\n" && (now.piped || now.branches.length > 0) &&
        !command.slice(now.stage, i).trim();
      if (!continues) {
        endStage(i);
        endList(i + 1);
      }
    }
  }
  endStage(command.length);
  return { at, clear: clear && !outer.length && !now.quote };
}

/**
 * Whether a change made in `from` holds for a command in `to`: true, false, or null when it cannot be
 * known.
 */
export function reaches(from: readonly Scope[], to: readonly Scope[]): boolean | null {
  const own = from.filter((scope) => !to.includes(scope));
  if (own.some((scope) => scope.kind === "shell")) return false;
  return own.length ? null : true;
}
