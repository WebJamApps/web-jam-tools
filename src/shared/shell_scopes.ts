/**
 * Where each character of a shell command runs, so that a variable one part sets or clears is applied
 * only to the commands it reaches, and so that a command which may have been skipped or may have
 * failed is never taken as done (web-jam-tools#2475).
 */

/**
 * One nesting level. A "shell" (parentheses, a pipeline stage, a background job) keeps its changes to
 * itself. A "branch" (after `&&` or `||`) may never have run once its list is over.
 */
export interface Scope {
  kind: "shell" | "branch";
  /** A shell that runs in the background. */
  job?: boolean;
}

interface Frame {
  quote: string;
  base: Scope[];
  branches: Scope[];
  /** Whether this level's own success is lost, as in `$(…)`. */
  hidden: boolean;
  /** Opened by `{`, so it runs in the shell around it. */
  brace: boolean;
  /** Where this level began, and where its last finished list ended. */
  start: number;
  ended?: number;
  /** Where the current list and pipeline stage began. */
  list: number;
  stage: number;
  piped: boolean;
  /** The list's last operator was `||`, so what follows does not depend on the part before it. */
  or: boolean;
  /** The pipeline began with `!`, so it succeeds when its command fails. */
  negated: boolean;
}

/** An alternative that always fails, so the list succeeds only when what came before it did. */
const FAILS = /^\s*(?:exit\s+[1-9]\d?|false)\s*(?:$|[;\n)]|&&)/;

/** What can stand before a command, or before a `{` that opens a group. */
export const COMMAND_LEAD = /^\s*(?:(?:if|then|elif|else|while|until|do|time|!|\{)\s+)*/;

/** The command with each here-document's text blanked, so every position stays the same. */
function withoutHereDocuments(command: string): string {
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const marks = lines[i].matchAll(/(?<!<)<<(?!<)(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([\w.-]+))/g);
    for (const [, tabs, single, double, bare] of marks) {
      const end = lines.findIndex((line, at) =>
        at > i && (tabs ? line.replace(/^\t+/, "") : line) === (single ?? double ?? bare)
      );
      while (i < end) {
        i++;
        lines[i] = " ".repeat(lines[i].length);
      }
    }
  }
  return lines.join("\n");
}

export interface CommandScopes {
  /** The scopes open at each character. */
  at: Scope[][];
  /** Whether the whole command could only have succeeded if what stands here ran and succeeded. */
  proven: boolean[];
  /** The same, but only that it ran: its own result may be lost, as in `it | tail -1`. */
  ran: boolean[];
  /** False when text may be out of order, as in a function, which runs later or never. */
  ordered: boolean;
  /** Also false for syntax whose scopes are not followed: braces, backquotes, here-documents. */
  clear: boolean;
}

/** Read where each character of a shell command runs, and what the command's success proves. */
export function scopesAt(text: string): CommandScopes {
  const command = withoutHereDocuments(text);
  const at: Scope[][] = [];
  // A here-document's own text is data, or a script whose result this does not follow.
  const proven = command.split("").map((char, i) => char === text[i]);
  const ran = [...proven];
  const disprove = (from: number, to: number) => {
    proven.fill(false, from, to);
    ran.fill(false, from, to);
  };
  /** The current stage's own result is lost, and with it what that showed about conditions inside. */
  const hideResult = (from: number, to: number) => {
    proven.fill(false, from, to);
    const depth = now.base.length + now.branches.length;
    for (let i = from; i < to; i++) {
      if (at[i].slice(depth).some((scope) => scope.kind === "branch")) ran[i] = false;
    }
  };
  let ordered = true;
  const outer: Frame[] = [];
  let clear = !command.includes("<<");
  const open = (base: Scope[], start: number, hidden = false): Frame => ({
    quote: "",
    base,
    branches: [],
    hidden,
    brace: false,
    start,
    list: start,
    stage: start,
    piped: false,
    or: false,
    negated: false,
  });
  let now = open([], 0);
  /** A pipe or `&` shows only at its end that what came before it ran in a shell of its own. */
  const wrap = (from: number, to: number, depth: number, job = false) => {
    const shell: Scope = { kind: "shell", job };
    for (let i = from; i < to; i++) {
      at[i] = [...at[i].slice(0, depth), shell, ...at[i].slice(depth)];
    }
  };
  const endStage = (end: number) => {
    if (now.piped) wrap(now.stage, end, now.base.length + now.branches.length);
    if (now.or) disprove(now.stage, end);
    if (now.negated) hideResult(now.stage, end);
  };
  const endList = (next: number) => {
    const { base, hidden, brace, start, quote } = now;
    now = { ...open(base, next, hidden), brace, start, quote, ended: next - 1 };
  };
  const close = (end: number, brace: boolean) => {
    endStage(end);
    if (now.hidden) disprove(now.start, end);
    if (now.brace !== brace) ordered = false;
    const parent = outer.pop();
    if (parent) now = parent;
    else ordered = false;
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i], next = command[i + 1], before = command[i - 1];
    const wordStart = i === 0 || /[\s;&|(]/.test(before);
    at[i] = [...now.base, ...now.branches];
    const closes = char === "}" && wordStart && /(?:^|[)}])\s*$/.test(command.slice(now.stage, i));
    // Only the last list's result is seen, so one that follows hides what the earlier ones did.
    if (now.ended !== undefined && !/[\s)]/.test(char) && !closes && !(char === "#" && wordStart)) {
      disprove(now.start, now.ended);
      now.ended = undefined;
    }
    if (char === "\\" && now.quote !== "'") {
      if (next !== undefined) at[i + 1] = at[i];
      i++;
    } else if (char === "(" && (!now.quote || now.quote === '"' && before === "$")) {
      if (next === ")") clear = ordered = false; // A function runs later, or never.
      outer.push(now);
      now = open([...at[i], { kind: "shell" }], i + 1, /[$<>]/.test(before ?? ""));
    } else if (now.quote) {
      if (char === "`" && now.quote === '"') clear = false;
      if (char === now.quote) now.quote = "";
    } else if (char === "'" || char === '"') now.quote = char;
    else if (char === "`") clear = false;
    else if (char === "{" && wordStart) {
      clear = false;
      const lead = command.slice(now.stage, i);
      if (/^\s$/.test(next ?? "") && lead.match(COMMAND_LEAD)![0] === lead) {
        outer.push(now);
        now = { ...open(at[i], i + 1), brace: true };
      }
    } else if (char === ")" || closes) close(i, closes);
    else if (char === "#" && wordStart) {
      const fresh = !command.slice(now.stage, i).trim();
      for (; i + 1 < command.length && command[i + 1] !== "\n"; i++) at[i + 1] = at[i];
      if (fresh) now.stage = i + 1;
    } else if (
      char === "!" && /^[\s(]$/.test(next ?? "") &&
      /^\s*(?:time\s+(?:-p\s+)?)?$/.test(command.slice(now.stage, i))
    ) now.negated = true;
    else if (char === "|" && before !== ">" || char === "&" && next === "&") {
      endStage(i);
      const branch: Scope = { kind: "branch" };
      if (char === next) {
        if (char === "|" && !FAILS.test(command.slice(i + 2))) disprove(now.list, i);
        // `c` in `a && b && c` runs only after `b` did. After an `||`, either side may have run.
        const branches = char === "&" && !now.or ? [...now.branches, branch] : [branch];
        now = { ...now, branches, piped: false, or: char === "|", negated: false };
        at[++i] = at[i - 1];
      } else {
        if (!now.piped) wrap(now.stage, i, now.base.length + now.branches.length);
        now.piped = true;
        hideResult(now.stage, i); // A pipeline reports only its last command.
        if (next === "&") at[++i] = at[i - 1];
      }
      now.stage = i + 1;
    } else if (char === "&" && before !== ">" && before !== "<" && next !== ">") {
      endStage(i);
      disprove(now.list, i);
      wrap(now.list, i, now.base.length, true);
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
  ordered &&= !outer.length && !now.quote;
  if (!ordered) disprove(0, command.length);
  return { at, proven, ran, ordered, clear: clear && ordered };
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
