/**
 * Shared command normalization for the PreToolUse Bash guards.
 *
 * Reads the raw command from the CMD_FOR_PY environment variable and prints a
 * normalized, whitespace-collapsed form for the guards to pattern-match against.
 *
 * Two transformations, both about the same question: *is this text going to be
 * executed, or is it prose being recorded?*
 *
 * 1. stripHeredocs — drops heredoc BODIES, because a heredoc is usually how a
 *    PR body / commit message / issue text gets passed inline, and prose that
 *    merely mentions a dangerous command must not trip a guard.
 *
 *    ⚠️ EXCEPT when the heredoc feeds an interpreter. `bash <<EOF ... EOF`
 *    EXECUTES its body. Stripping that would turn every guard into a one-line
 *    bypass, so a body fed to a RECOGNIZED interpreter/source form (see
 *    INTERPRETER below — bare or path-qualified sh-family/python/node/deno/
 *    perl/ruby/awk/xargs, or a `source`/`.` command word) is kept in scope,
 *    including its delimiter so the shared reader can validate the enclosing shell separately.
 *    This was a live hole: before web-jam-tools#272 the secret guard stripped
 *    those bodies too, and before web-jam-tools#813's Must Fix #1 fix, a
 *    path-qualified or `source`/`.` spelling of an interpreter (`/bin/bash`,
 *    `source /dev/stdin`) was misclassified as data and stripped anyway.
 *    The mirror-image mistake matters just as much: an interpreter name must
 *    END its command token, or a data heredoc redirected to a path whose
 *    filename merely STARTS with one (`/tmp/deno-notes.md`, `tee
 *    /tmp/perl.md`) gets misread as executed code and the guard denies an
 *    ordinary file write.
 *
 * 2. dropProse — drops the values of flags that carry free-form authored text
 *    (--body, -m, --title, ...). Deliberately does NOT include -c: sh/bash/
 *    python3/node payloads are executed and must stay in scope.
 */

import * as path from "node:path";

// Only these literal, non-user-controlled directory queries are resolved.
const SCRIPT_FOLDER = '$(dirname "${BASH_SOURCE[0]}")';
const REAL_SCRIPT_FOLDER = '$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")';
const OWN_FOLDER_ASSIGNMENTS = new Map<string, { real: boolean; parent: boolean }>(
  [SCRIPT_FOLDER, REAL_SCRIPT_FOLDER].flatMap((query, index) =>
    [
      [`"$(cd "${query}" && pwd)"`, { real: index === 1, parent: false }],
      [`"$(cd "${query}/.." && pwd)"`, { real: index === 1, parent: true }],
      [`"$(cd "${query}"/.. && pwd)"`, { real: index === 1, parent: true }],
    ] as const
  ),
);

export function resolveShellScriptOwnFolders(source: string, filename: string): string {
  let quote: Quote = null;
  let heredoc: Marker | null = null;
  let continued = false;
  return source.split("\n").map((line) => {
    if (heredoc) {
      const [end, stripTabs] = heredoc;
      if ((stripTabs ? line.replace(/^\t+/, "") : line).replace(/\r$/, "") === end) {
        heredoc = null;
      }
      return line;
    }
    const assignment = !quote && !continued && /^([ \t]*[A-Za-z_][A-Za-z0-9_]*=)(.*)$/.exec(
      line.trimEnd(),
    );
    const form = assignment && OWN_FOLDER_ASSIGNMENTS.get(assignment[2]);
    if (assignment && form) {
      const folder = path.dirname(form.real ? Deno.realPathSync(filename) : filename);
      const directory = form.parent ? path.dirname(folder) : folder;
      return assignment[1] + "'" + directory.replaceAll("'", "'\\''") + "'";
    }
    const scanned = scanHeredocLine(line, quote);
    quote = scanned.quote;
    heredoc = scanned.marker;
    continued = (scanned.executableLine.match(/\\+$/)?.[0].length ?? 0) % 2 === 1;
    return line;
  }).join("\n");
}

// Commands that EXECUTE a heredoc body rather than consume it as data. A body
// fed to one of these must stay in scope for matching.
//
// The interpreter-name alternative matches a BARE word (`bash`, `sh`,
// `python3`, ...) or the same word PATH-QUALIFIED (`/bin/bash`,
// `/usr/local/bin/python3`, ...) — `(\S*/)?` optionally consumes any
// non-whitespace run ending in `/` right before the interpreter name, so a
// path prefix doesn't defeat the match (web-jam-tools#813 Must Fix #1: e.g.
// `/bin/sh <<EOF` was previously misclassified as data and its body
// silently dropped from scope).
//
// The interpreter name must END the command token: the trailing lookahead
// `(?=[\s;&|)<]|$)` requires whitespace, a shell operator, or end-of-line
// right after it. A plain `\b` there is NOT enough, because `(\S*/)?`
// consumes any run ending in `/` — so with `\b` an interpreter name could
// run straight into the rest of a FILENAME and a data heredoc redirected to
// e.g. `/tmp/deno-notes.md`, `tee /tmp/perl.md` or `>> /home/j/bash-x.md`
// was misclassified as executed code (web-jam-tools#813 Must Fix #2: the
// Must Fix #1 widening over-corrected). `-` and `.` are not in the class,
// so `deno-notes.md` and `perl.md` are rejected, while `/bin/sh <<EOF`,
// `cat <<'EOF' | /bin/bash` and `/usr/bin/python3 <<EOF` still match.
//
// The second alternative recognizes `source` and `.` as command WORDS
// (not interpreter binaries — they're shell builtins) that also execute a
// heredoc body fed to them (`source /dev/stdin <<EOF`, `. /dev/stdin <<EOF`).
// The lookahead requires the word be followed by whitespace or end-of-line,
// so `./script.sh` (no space after the dot) never matches.
const INTERPRETER =
  /(^|[\s;&|(])(env\s+)?(\S*\/)?((ba|z|k|da)?sh|python3?|node|deno|perl|ruby|awk|xargs)(?=[\s;&|)<]|$)|(^|[\s;&|(])(source|\.)(?=\s|$)/;

// A shell comment starts a word, not the middle of an argument such as hello#world.
function startsShellComment(text: string, index: number): boolean {
  if (text[index] !== "#") return false;
  const escapedAt = (position: number) => {
    let slashes = 0;
    while (position > 0 && text[--position] === "\\") slashes++;
    return slashes % 2 === 1;
  };
  let previous = index - 1;
  // A continued newline contributes no word boundary to the shell.
  while (previous >= 0 && text[previous] === "\n" && escapedAt(previous)) previous -= 2;
  return previous < 0 || (/[\s;&|()<>]/.test(text[previous]) && !escapedAt(previous));
}

// `$'` marks Bash ANSI-C quoting, where a backslash escapes the next character, an apostrophe included.
export type Quote = "'" | '"' | "$'" | null;
type Marker = [string, boolean];

export function scanHeredocLine(line: string, quote: Quote = null): {
  marker: Marker | null;
  markerIndex: number;
  quote: Quote;
  executableLine: string;
} {
  let marker: Marker | null = null;
  let markerIndex = -1;
  let i = 0;
  const n = line.length;

  while (i < n) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === "$'") {
      if (ch === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i++;
      continue;
    }
    if (startsShellComment(line, i)) {
      return { marker, markerIndex, quote, executableLine: line.slice(0, i) };
    }
    if (ch === "$" && line[i + 1] === "'") {
      quote = "$'";
      i += 2;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      i++;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      i += 2;
      continue;
    }
    if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<" && line[i - 1] !== "<") {
      let j = i + 2;
      let stripTabs = false;
      if (j < n && line[j] === "-") {
        stripTabs = true;
        j++;
      }
      while (j < n && line[j] === " ") j++;
      if (j < n && (line[j] === "'" || line[j] === '"')) j++;
      const start = j;
      while (j < n && /[A-Za-z0-9_]/.test(line[j])) j++;
      const word = line.slice(start, j);
      if (word && !marker) {
        marker = [word, stripTabs];
        markerIndex = i;
      }
      i += 2;
      continue;
    }
    i++;
  }
  return { marker, markerIndex, quote, executableLine: line };
}

export function findHeredocMarker(line: string): Marker | null {
  return scanHeredocLine(line).marker;
}

interface CommandRegion {
  kind: "shell" | "data" | "script";
  text: string;
  closing?: string;
}

function interpreterKind(segment: string): CommandRegion["kind"] {
  const tokens = splitShellTokens(segment);
  const argv: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    // Redirections can precede the command or occur between a wrapper and its command.
    const redirect = tokens[i].match(/^(?:\d*|&)(?:<<<|<<-?|>>?|[<>]&?)/)?.[0];
    if (redirect) {
      if (redirect === tokens[i]) i++;
    } else argv.push(tokens[i]);
  }
  let receiver = argv;
  for (let depth = 0; depth <= MAX_WRAPPER_ITERATIONS; depth++) {
    const resolved = resolveThroughWrappers(receiver);
    if (resolved.kind === "cap-exceeded") break;
    if (resolved.kind === "nested") return "shell";
    const index = resolved.argv.findIndex((token) => !ASSIGN_RE.test(token));
    if (index < 0) break;
    const name = resolved.argv[index].split("/").pop() ?? "";
    if (/^(python3?|node|deno)$/.test(name)) return "script";
    if (INTERPRETER.test(name) || SHELL_INTERPRETER_NAMES.has(name) || name === "coproc") {
      return "shell";
    }
    // Shell execution prefixes belong to the receiver; their words are not data arguments.
    if (
      ![
        "!",
        "if",
        "then",
        "elif",
        "else",
        "while",
        "until",
        "do",
        "exec",
        "builtin",
        "time",
        "noglob",
      ].includes(name)
    ) return "data";
    let next = index + 1;
    while (resolved.argv[next]?.startsWith("-")) {
      const flag = resolved.argv[next++];
      if (flag === "--") break;
      if (
        (name === "exec" && flag === "-a") ||
        (name === "time" && ["-f", "--format", "-o", "--output"].includes(flag))
      ) next++;
    }
    receiver = resolved.argv.slice(next);
  }
  throw new Error("unreadable heredoc receiver");
}

function heredocKind(line: string, markerIndex: number): CommandRegion["kind"] {
  const owner = splitPlainOperators(line.slice(0, markerIndex), true, true).segments.length - 1;
  const { segments, operators } = splitPlainOperators(line, true, true);
  for (let i = owner; i < segments.length; i++) {
    const kind = interpreterKind(segments[i]);
    if (kind !== "data") return kind;
    // A data producer can pipe the body to an interpreter (`cat <<EOF | node`).
    // Stop at every other operator: a separate command never owns this heredoc.
    if (operators[i] !== "|") break;
  }
  return "data";
}

/** Keep interpreter bodies separate until the enclosing shell has been validated. */
function commandRegions(text: string): { regions: CommandRegion[]; unterminated: boolean } {
  const lines = text.split("\n");
  const regions: CommandRegion[] = [];
  let shell: string[] = [];
  let quote: Quote = null;
  let unterminated = false;
  let i = 0;
  const n = lines.length;

  while (i < n) {
    const line = lines[i];
    shell.push(line);
    const scanned = scanHeredocLine(line, quote);
    quote = scanned.quote;
    const marker = scanned.marker;
    if (marker) {
      const [word, stripTabs] = marker;
      const kind = heredocKind(scanned.executableLine, scanned.markerIndex);
      let j = i + 1;
      const body: string[] = [];
      let terminated = false;

      while (j < n) {
        const probe = stripTabs ? lines[j].replace(/^\t+/, "") : lines[j];
        if (probe.replace(/\r$/, "") === word) {
          terminated = true;
          j++;
          break;
        }
        body.push(lines[j]);
        j++;
      }

      regions.push({ kind: "shell", text: shell.join("\n") });
      shell = [];
      regions.push({
        kind,
        text: body.join("\n"),
        closing: terminated ? lines[j - 1] : undefined,
      });
      if (!terminated) unterminated = true;
      i = j;
      continue;
    }
    i++;
  }

  if (shell.length) regions.push({ kind: "shell", text: shell.join("\n") });
  return { regions, unterminated };
}

export function stripHeredocs(text: string): string {
  return commandRegions(text).regions.flatMap((region) => {
    const body = region.kind === "data" && region.closing !== undefined ? [] : [region.text];
    // Retain the delimiter: flattening executable bodies loses their language and makes their
    // comments participate in outer-shell quote validation on the next parse.
    return region.closing === undefined ? body : [...body, region.closing];
  }).join("\n");
}

const SHELL_OP = /\$\(|`/;

const PROSE_FLAGS = new Set([
  "--body",
  "--body-file",
  "-m",
  "--message",
  "--summary",
  "--summary-file",
  "--test-plan",
  "--test-plan-file",
  "--test-evidence",
  "--test-evidence-file",
  "--notes",
  "--title",
  "-t",
]);

// The characters Bash's ANSI-C quoting gives each one-letter escape.
const ANSI_C_ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

/** Decode the escape after a backslash inside `$'...'`, as Bash does; `index` follows the backslash. */
function readAnsiCEscape(text: string, index: number): { value: string; next: number } {
  const ch = text[index];
  if (ch === undefined) return { value: "\\", next: index };
  if (Object.hasOwn(ANSI_C_ESCAPES, ch)) return { value: ANSI_C_ESCAPES[ch], next: index + 1 };
  const digitsEnd = (pattern: RegExp, start: number, max: number) => {
    let end = start;
    while (end < text.length && end - start < max && pattern.test(text[end])) end++;
    return end;
  };
  if (/[0-7]/.test(ch)) {
    const end = digitsEnd(/[0-7]/, index, 3);
    return { value: String.fromCharCode(parseInt(text.slice(index, end), 8) & 0xff), next: end };
  }
  if (ch === "x" || ch === "u" || ch === "U") {
    const end = digitsEnd(/[0-9A-Fa-f]/, index + 1, ch === "x" ? 2 : ch === "u" ? 4 : 8);
    const code = parseInt(text.slice(index + 1, end), 16);
    if (end > index + 1 && code <= 0x10ffff) {
      // Half of a surrogate pair is not a character, and no filename read as text can hold one.
      return { value: String.fromCodePoint(code).toWellFormed(), next: end };
    }
  }
  if (ch === "c" && index + 1 < text.length) {
    return { value: String.fromCharCode(text.charCodeAt(index + 1) & 0x1f), next: index + 2 };
  }
  // Bash keeps an unrecognised escape as written, backslash included.
  return { value: "\\" + ch, next: index + 1 };
}

export function splitShellTokens(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSquote = false;
  let inAnsiC = false;
  let inDquote = false;
  let escaped = false;
  let inToken = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      current += ch;
      escaped = false;
      inToken = true;
      continue;
    }
    // Bash keeps every character between single quotes literally, a backslash included.
    if (inSquote) {
      if (ch === "'") {
        inSquote = false;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    // In `$'...'` a backslash starts an escape sequence, so an escaped apostrophe stays in the word.
    if (inAnsiC) {
      if (ch === "'") {
        inAnsiC = false;
      } else if (ch === "\\") {
        const escape = readAnsiCEscape(text, i + 1);
        current += escape.value;
        i = escape.next - 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\") {
      // Outside single quotes a backslash-newline continues the line: Bash drops both characters,
      // so neither ends the word nor starts a new argument.
      if (text[i + 1] === "\n") {
        i++;
        continue;
      }
      escaped = true;
      inToken = true;
      continue;
    }
    if (inDquote) {
      if (ch === '"') {
        inDquote = false;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === "$" && text[i + 1] === "'") {
      inAnsiC = true;
      inToken = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSquote = true;
      inToken = true;
      continue;
    }
    if (ch === '"') {
      inDquote = true;
      inToken = true;
      continue;
    }
    if (startsShellComment(text, i)) {
      while (i < text.length && text[i] !== "\n") i++;
      i--;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

// A leading `VAR=value` environment-assignment prefix on a simple command
// (e.g. `FOO=bar git push -d branch`). Shared by every guard that needs to
// find the REAL command name after skipping any such prefixes.
export const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Split raw command text into simple-command segments on unquoted `&&`,
 * `||`, `;`, `|`, or a bare newline — WITHOUT requiring surrounding
 * whitespace (unlike a token-boundary split), so `false||git push -d x` and
 * `echo hi;git push origin :x` split correctly, not just the
 * whitespace-padded form. Also reports whether a quote was left open (an
 * unterminated quote is an ambiguous parse — the caller fails closed on
 * that).
 *
 * A bare newline is treated the same as `;`: without this, a real
 * multi-line script like
 *
 *   git status
 *   git push origin --delete some-branch
 *
 * would otherwise need to be recognized as two separate commands, not one
 * merged argv list — `splitShellTokens` alone treats `\n` as ordinary
 * whitespace, not a command boundary.
 *
 * A bare `&` (background/sequencing — `cmd1 & cmd2` runs cmd1 backgrounded
 * and cmd2 right after, two simple commands) is also a boundary, same as
 * `;`. This is deliberately NOT applied when the `&` is part of a redirect
 * rather than an operator: fd-duplication (`2>&1`, `>&2`, `<&3` — `&`
 * directly follows `>`/`<`) or the bash `&>`/`&>>` stdout+stderr redirect
 * (`&` directly precedes `>`). Those forms stay in the current segment.
 *
 * Unquoted `(`, `)`, `{` and `}` are also boundaries, same as `;` — they
 * bound subshell grouping (`( gh issue create ... )`) and brace grouping
 * (`{ gh issue create ...; }`), and are otherwise discarded (not appended
 * to either neighboring segment) rather than kept as their own token. A
 * grouping character can also appear as ordinary command SYNTAX ($(...)
 * command substitution, ${...} parameter expansion, $((...)) arithmetic,
 * `foo() { ...; }` function definitions, `{a,b}` brace expansion) — this
 * function does not try to distinguish those from real grouping and
 * splits on them too. Every matcher this file feeds (git-push-deletion,
 * dangerous-deploy, issue-creation) is a POSITIONAL check anchored on a
 * segment's own `tokens[0]`, so an extra split never invents a match out of
 * text that contains no gated command at all — it can only surface one a
 * merged segment would have hidden.
 *
 * It CAN, however, surface a gated command that appears in a position where
 * it would not actually run: `cleanup() { git push origin --delete b; }`
 * merely DEFINES a function, but splitting on `{` leaves a segment whose
 * `tokens[0]` is `git`, so the deletion guard blocks it. That is deliberate.
 * Over-blocking a definition is the safe direction for guards whose whole
 * purpose is to stop an irreversible operation, and unpicking definition
 * from invocation would mean parsing shell grammar rather than splitting it.
 *
 * Shared by hooks/lib/check_irreversible_operations.ts,
 * hooks/lib/check_dangerous_git_deploy.ts,
 * hooks/lib/check_issue_approval_token.ts and
 * hooks/lib/check_model_label_on_issue_create.ts — do not duplicate this in
 * any of them; import it from here.
 */
function splitPlainOperators(
  text: string,
  shellComments = true,
  preserveSubstitutions = false,
): {
  segments: string[];
  operators: string[];
  unterminated: boolean;
} {
  const segments: string[] = [];
  const operators: string[] = [];
  let current = "";
  let inSquote = false;
  let inAnsiC = false;
  let inDquote = false;
  let escaped = false;
  let substitutionDepth = 0;
  let braceExpansionDepth = 0;
  let inBacktick = false;
  let i = 0;
  const n = text.length;

  const flush = (operator = "") => {
    segments.push(current);
    operators.push(operator);
    current = "";
  };

  while (i < n) {
    const ch = text[i];
    if (escaped) {
      current += ch;
      escaped = false;
      i++;
      continue;
    }
    // A backslash between single quotes is literal, so it never hides the closing quote.
    if (inSquote) {
      current += ch;
      if (ch === "'") inSquote = false;
      i++;
      continue;
    }
    // In `$'...'` a backslash escapes the next character, so `\'` never closes the string.
    if (inAnsiC) {
      current += ch;
      if (ch === "\\" && i + 1 < n) {
        current += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === "'") inAnsiC = false;
      i++;
      continue;
    }
    if (ch === "\\") {
      current += ch;
      escaped = true;
      i++;
      continue;
    }
    if (preserveSubstitutions && inBacktick) {
      current += ch;
      if (ch === "`") inBacktick = false;
      i++;
      continue;
    }
    if (inDquote) {
      current += ch;
      if (ch === '"') inDquote = false;
      i++;
      continue;
    }
    if (shellComments && startsShellComment(text, i)) {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "$" && text[i + 1] === "'") {
      inAnsiC = true;
      current += "$'";
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSquote = true;
      current += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDquote = true;
      current += ch;
      i++;
      continue;
    }
    if (preserveSubstitutions) {
      // Substitutions are arguments of the receiver, not a different heredoc-owning command.
      if (ch === "`") inBacktick = true;
      if (ch === "(" && (substitutionDepth > 0 || text[i - 1] === "$")) substitutionDepth++;
      else if (ch === ")" && substitutionDepth > 0) {
        substitutionDepth--;
        current += ch;
        i++;
        continue;
      }
      if (substitutionDepth > 0 || inBacktick) {
        current += ch;
        i++;
        continue;
      }
    }
    if (ch === "\n" || ch === ";") {
      flush(ch);
      i++;
      continue;
    }
    if ((ch === "&" && text[i + 1] === "&") || (ch === "|" && text[i + 1] === "|")) {
      flush(ch + text[i + 1]);
      i += 2;
      continue;
    }
    if (ch === "|") {
      flush(ch);
      i++;
      continue;
    }
    if (ch === "&") {
      const prevCh = i > 0 ? text[i - 1] : "";
      const nextCh = i + 1 < n ? text[i + 1] : "";
      if (prevCh === ">" || prevCh === "<" || nextCh === ">") {
        // Part of a redirect (`2>&1`, `>&2`, `<&3`, `&>file`, `&>>file`),
        // not the background/sequencing operator — keep it in the segment.
        current += ch;
        i++;
        continue;
      }
      flush(ch);
      i++;
      continue;
    }
    if (ch === "{" && (braceExpansionDepth > 0 || text[i - 1] === "$")) {
      braceExpansionDepth++;
      current += ch;
      i++;
      continue;
    }
    if (ch === "}" && braceExpansionDepth > 0) {
      braceExpansionDepth--;
      current += ch;
      i++;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      flush(ch);
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  flush();

  return { segments, operators, unterminated: inSquote || inAnsiC || inDquote };
}

const HEREDOC_OPERATOR = /<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|()<>'"\\])+)/y;

/** The index after the `<<` at `index`; a heredoc's delimiter is added to `markers`. */
function skipHeredocOperator(text: string, index: number, markers: Marker[]): number {
  if (text[index + 2] === "<") return index + 3; // `<<<` is a here-string, with no body.
  HEREDOC_OPERATOR.lastIndex = index;
  const match = HEREDOC_OPERATOR.exec(text);
  if (!match) return index + 2;
  markers.push([match[2].replace(/['"]/g, "").replace(/\\(.)/g, "$1"), match[1] === "-"]);
  return HEREDOC_OPERATOR.lastIndex;
}

function lineEnd(text: string, index: number): number {
  const newline = text.indexOf("\n", index);
  return newline < 0 ? text.length : newline;
}

/** The newline that ends the last delimiter of `markers`, whose first body starts at `index`. */
function skipHeredocBodies(text: string, index: number, markers: Marker[]): number {
  for (const [word, stripTabs] of markers) {
    while (index < text.length) {
      const end = lineEnd(text, index);
      const line = text.slice(index, end);
      index = end + 1;
      if ((stripTabs ? line.replace(/^\t+/, "") : line).replace(/\r$/, "") === word) break;
    }
  }
  return index - 1;
}

/** The index after a `'...'` or `$'...'` string starting at `index`, or null when none does. */
function skipLiteral(text: string, index: number): number | null {
  const ansiC = text.startsWith("$'", index);
  if (!ansiC && text[index] !== "'") return null;
  let i = index + (ansiC ? 2 : 1);
  while (i < text.length && text[i] !== "'") i += ansiC && text[i] === "\\" ? 2 : 1;
  return i + 1;
}

/** Where a `$(...)` starts, and the index after it. */
type Span = [start: number, end: number];

/**
 * The index after the character at `index`, or after the whole quoted string or expansion it opens.
 * Inside double quotes an apostrophe is an ordinary character, but Bash pairs it inside `${...}`.
 * A caller inside double quotes passes `quoted` to collect each `$(...)` passed on the way.
 */
function skipShellPiece(
  text: string,
  index: number,
  inDquote: boolean,
  quoted?: Span[],
): number {
  // Arithmetic, backticks and the quotes in `"${v:-'...'}"` do not stop Bash running a `$(...)`.
  const collectBetween = (start: number, end: number) => {
    if (quoted) skipThrough(text.slice(0, end), start, "", true, quoted);
    return end;
  };
  // `$$` is the process number, so the `(` in `"$$("` opens nothing.
  if (text[index] === "\\" || text.startsWith("$$", index)) return index + 2;
  if (text[index] === '"') return skipThrough(text, index + 1, '"', true, quoted);
  if (text[index] === "`") {
    let i = index + 1;
    while (i < text.length && text[i] !== "`") i += text[i] === "\\" ? 2 : 1;
    return collectBetween(index + 1, i) + 1;
  }
  if (text.startsWith("${", index)) return skipThrough(text, index + 2, "}", false, quoted);
  if (text.startsWith("$(", index)) {
    const arithmetic = arithmeticEnd(text, index + 1);
    if (arithmetic !== null) return collectBetween(index + 3, arithmetic - 2) + 2;
    const end = substitutionEnd(text, index + 2);
    quoted?.push([index, end]);
    return end;
  }
  const literal = inDquote ? null : skipLiteral(text, index);
  return literal === null ? index + 1 : collectBetween(index + 1, literal - 1) + 1;
}

function skipThrough(
  text: string,
  index: number,
  closer: string,
  inDquote: boolean,
  quoted?: Span[],
): number {
  while (index < text.length && text[index] !== closer) {
    index = skipShellPiece(text, index, inDquote, quoted);
  }
  return index + 1;
}

// Text that only looks like arithmetic is read a second time as commands. Remembering each answer
// for the text being read keeps nested ones from doubling the work at every level.
let arithmeticText = "";
const arithmeticEnds = new Map<number, number | null>();

/** The index after the `((...))` at `index`; null when it is a group inside another, `( (...) )`. */
function arithmeticEnd(text: string, index: number): number | null {
  if (!text.startsWith("((", index)) return null;
  if (text !== arithmeticText) {
    arithmeticText = text;
    arithmeticEnds.clear();
  }
  let end = arithmeticEnds.get(index);
  if (end !== undefined) return end;
  end = null;
  let depth = 0;
  for (let i = index + 2; i < text.length;) {
    if (text[i] === ")" && depth-- === 0) {
      if (text[i + 1] === ")") end = i + 2;
      break;
    }
    if (text[i] === "(") depth++;
    i = /[()]/.test(text[i]) ? i + 1 : skipShellPiece(text, i, false);
  }
  arithmeticEnds.set(index, end);
  return end;
}

// Bash reads a word as reserved at the start of a command and after each of these, and as an
// ordinary argument after any other word. `-p` and `--` are the options of `time`.
const BEFORE_RESERVED_WORD = new Set(
  "if then else elif fi while until do done esac { } ! time -p -- coproc".split(" "),
);
const REDIRECTION = /&>>?|>[>&|]?|<[>&]?/y;

/**
 * The index after the `)` closing the command substitution or group whose commands start at
 * `start`. Quotes, comments, heredoc bodies and `case` patterns may each hold a `)` that closes
 * nothing. An unclosed one throws, so a guard answers it as it answers any command it cannot read.
 * `plainWords` reads the words of an array or a pattern, where none is reserved.
 */
function substitutionEnd(text: string, start: number, plainWords = false): number {
  // Each open `case` block, as the part of it being read.
  const cases: Array<"pattern" | "body"> = [];
  // The part of a `case <subject> in` header still to come.
  let header: "subject" | "in" | null = null;
  let named = false; // the next word may be a name: `for x`, `function f`, `coproc c`
  let inTest = false; // inside `[[ ... ]]`
  let reserved = !plainWords; // the next word may be a reserved word
  let markers: Marker[] = [];
  for (let i = start; i < text.length;) {
    const ch = text[i];
    const inPattern = cases.at(-1) === "pattern";
    const onlyWords = plainWords || inTest;
    if (startsShellComment(text, i)) {
      i = lineEnd(text, i);
    } else if (ch === "\n" && markers.length) {
      i = skipHeredocBodies(text, i + 1, markers);
      markers = [];
    } else if (text.startsWith("\\\n", i)) {
      i += 2;
    } else if (ch === ")") {
      if (!cases.length) return i + 1;
      if (!inPattern) break;
      cases[cases.length - 1] = "body";
      reserved = true;
      i++;
    } else if (ch === "(") {
      const arithmetic = arithmeticEnd(text, i);
      const commands = reserved || (!onlyWords && !inPattern && /^\(\s*\)/.test(text.slice(i)));
      if (inPattern && reserved) {
        i = substitutionEnd(text, i + 1, true);
        cases[cases.length - 1] = "body";
      } else {
        i = arithmetic ?? substitutionEnd(text, i + 1, !commands);
        reserved = commands || (arithmetic !== null && !onlyWords && !inPattern);
      }
      named = false;
    } else if (text.startsWith("<<", i)) {
      i = skipHeredocOperator(text, i, markers);
      reserved = false;
    } else if (/[<>]/.test(ch) && text[i + 1] !== "(" || text.startsWith("&>", i)) {
      REDIRECTION.lastIndex = i;
      REDIRECTION.test(text);
      i = REDIRECTION.lastIndex;
      reserved = false;
    } else if (/[\s;&|]/.test(ch)) {
      const clauseEnd = cases.length && /^(?:;;&?|;&)/.exec(text.slice(i, i + 3))?.[0];
      if (clauseEnd) cases[cases.length - 1] = "pattern";
      if (!/[^\S\n]/.test(ch)) reserved = !onlyWords && !(inPattern && ch === "|");
      i += clauseEnd ? clauseEnd.length : 1;
    } else {
      let end = i;
      while (
        end < text.length &&
        (/[<>]\(/.test(text.slice(end, end + 2)) || !/[\s;&|()<>]/.test(text[end]))
      ) {
        end = /[<>]/.test(text[end])
          ? substitutionEnd(text, end + 2)
          : skipShellPiece(text, end, false);
      }
      const word = text.slice(i, end).replaceAll("\\\n", "");
      i = end;
      if (header === "subject") header = "in";
      else if (header === "in") {
        header = null;
        reserved = word === "in";
        if (reserved) cases.push("pattern");
      } else if (inPattern) {
        // After `esac` another reserved word may follow at once, as in `fi esac`.
        if (reserved && word === "esac") cases.pop();
        else reserved = false;
      } else if (inTest) {
        inTest = word !== "]]";
        reserved = !inTest;
      } else {
        const keyword = reserved ? word : "";
        reserved = BEFORE_RESERVED_WORD.has(keyword) || (named && !plainWords);
        named = /^(?:for|select|function|coproc)$/.test(keyword);
        if (named && keyword !== "coproc") reserved = false;
        if (keyword === "esac") cases.pop();
        else if (keyword === "case") header = "subject";
        else if (keyword === "[[") inTest = true;
        if (header || inTest) reserved = false;
      }
    }
  }
  throw new Error("unterminated command substitution");
}

const QUOTED_OUTPUT = /\$\{__WJT_OUTPUT_(\d+)__\}/g;

/**
 * Take every `$(...)` out of double quotes: Bash runs it, while the splitter reads quoted text as
 * one argument. Its output stays a single unresolved word where it was, as a variable no guard can
 * give a value, and its commands are appended to `taken`. A heredoc body is left as it is.
 *
 * Any other `"` inside the quotes, as in `"${v:-"x"}"`, is escaped. The word keeps its value, and
 * the splitter, which ends a string at the next bare `"`, ends it where Bash does.
 */
function takeQuotedSubstitutions(text: string, taken: string[]): string {
  let result = "";
  let copied = 0;
  let markers: Marker[] = [];
  let dataEnd = 0; // `#` and `<<` are ordinary text inside `${...}` and `((...))`
  for (let i = 0; i < text.length;) {
    if (i >= dataEnd) {
      if (text.startsWith("${", i)) dataEnd = skipShellPiece(text, i, false);
      else if (text.startsWith("((", i)) dataEnd = arithmeticEnd(text, i) ?? 0;
    }
    if (text[i] === '"') {
      const quoted: Span[] = [];
      const end = skipThrough(text, i + 1, '"', true, quoted);
      let body = "";
      let from = i + 1;
      for (const [start, after] of quoted) {
        body += text.slice(from, start) + `\${__WJT_OUTPUT_${taken.length}__}`;
        taken.push(text.slice(start + 2, after - 1));
        from = after;
      }
      body += text.slice(from, end - 1);
      body = body.replace(/\\[^]|"/g, (found) => found === '"' ? '\\"' : found);
      result += `${text.slice(copied, i)}"${body}${end > text.length ? "" : '"'}`;
      i = copied = end;
    } else if (i >= dataEnd && startsShellComment(text, i)) {
      i = lineEnd(text, i);
    } else if (text[i] === "\n" && markers.length) {
      i = skipHeredocBodies(text, i + 1, markers);
      markers = [];
    } else if (i >= dataEnd && text.startsWith("<<", i)) {
      i = skipHeredocOperator(text, i, markers);
    } else {
      i = skipLiteral(text, i) ?? i + (text[i] === "\\" ? 2 : 1);
    }
  }
  return result + text.slice(copied);
}

/** Which substitutions' output stands in `text`, in the order Bash runs them. */
export function quotedSubstitutionsIn(text: string): number[] {
  return [...text.matchAll(QUOTED_OUTPUT)].map((match) => Number(match[1]));
}

/** Put each substitution back as written, so a guard judges and names the argument Bash was given. */
export function restoreQuotedSubstitutions(text: string, substitutions: string[]): string {
  return text.replace(QUOTED_OUTPUT, (output, index) => {
    const command = substitutions[Number(index)];
    return command === undefined ? output : `$(${command})`;
  });
}

/**
 * `splitOnOperators`, plus the commands Bash runs inside double-quoted `$(...)`. Each segment holds
 * the output in its argument position; `text` is the command as it was split. The caller inspects
 * each entry of `substitutions` as a command of its own, in the folder and with the variables in
 * effect at the segment holding it.
 */
export function splitWithQuotedSubstitutions(command: string): {
  segments: string[];
  unterminated: boolean;
  text: string;
  substitutions: string[];
} {
  const substitutions: string[] = [];
  const text = takeQuotedSubstitutions(command, substitutions);
  const { segments, unterminated } = splitOnOperatorsWithDelimiters(text, substitutions);
  return { segments, unterminated, text, substitutions };
}

/** `taken` collects the double-quoted substitutions of heredoc bodies that a shell runs. */
function splitOnOperatorsWithDelimiters(text: string, taken?: string[]): {
  segments: string[];
  operators: string[];
  unterminated: boolean;
} {
  const parsed = commandRegions(text);
  const segments: string[] = [];
  const operators: string[] = [];
  let unterminated = parsed.unterminated;
  for (const region of parsed.regions) {
    if (region.kind === "data" && region.closing !== undefined) continue;
    const result = region.kind === "shell" && region.closing !== undefined
      ? splitOnOperatorsWithDelimiters(
        taken ? takeQuotedSubstitutions(region.text, taken) : region.text,
        taken,
      )
      : splitPlainOperators(region.text, region.kind !== "script");
    segments.push(...result.segments);
    operators.push(...result.operators);
    // An interpreter body's quotes never alter the enclosing shell's state. Its code remains
    // available to the existing positional matchers, without stripping native comments or
    // interpreting JavaScript regex/template syntax. This does not evaluate interpreter APIs.
    if (region.kind !== "script") unterminated ||= result.unterminated;
  }
  return { segments, operators, unterminated };
}

export function splitOnOperators(text: string): { segments: string[]; unterminated: boolean } {
  const { segments, unterminated } = splitOnOperatorsWithDelimiters(text);
  return { segments, unterminated };
}

/** A null folder is deliberately unknown, rather than the session's original folder. */
export interface CommandPart {
  text: string;
  cwd: string | null;
  /** The immediately preceding shell operator was a pipeline. */
  pipedIn?: boolean;
  script?: boolean;
  invocation?: InterpreterInvocation;
}

/**
 * Resolve only literal shell paths, plus the existing HOME shorthand. `keepParents` leaves each ".."
 * in place for a path a file is written to: the kernel resolves it after following the symlink
 * before it, so collapsing it here could name a different file.
 */
export function resolveCommandPath(
  raw: string,
  cwd: string | null,
  home: string,
  keepParents = false,
): string | null {
  let path = raw.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  if (!path || /[$`]/.test(path)) return null;
  if (!path.startsWith("/")) {
    if (cwd === null) return null;
    path = `${cwd.replace(/\/+$/, "")}/${path}`;
  }
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && !keepParents) parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

interface DirState {
  cwd: string | null;
  previousCwd: string | null;
  dirStack: Array<string | null>;
}

const cloneDirState = (s: DirState): DirState => ({
  cwd: s.cwd,
  previousCwd: s.previousCwd,
  dirStack: [...s.dirStack],
});

const unknownDirState = (): DirState => ({
  cwd: null,
  previousCwd: null,
  dirStack: [],
});

const REDIR_OP_ONLY_RE = /^(?:\d+)?(?:>>?|<<?|<&|>&|<>|&>>?)$/;
const REDIR_INLINE_RE = /^(?:\d+)?(?:>>?|<<?|<&|>&|<>|&>>?).+/;
const DIR_BUILTINS = new Set(["cd", "pushd", "popd"]);
const SHELL_FLOW_PREFIXES = new Set(["if", "then", "else", "elif", "while", "until", "do", "!"]);

function stripRedirectionTokens(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (REDIR_OP_ONLY_RE.test(tokens[i])) {
      i++;
      continue;
    }
    if (REDIR_INLINE_RE.test(tokens[i])) continue;
    out.push(tokens[i]);
  }
  return out;
}

function resolveDirectoryCommand(
  cmdName: string,
  args: string[],
  state: DirState,
  home: string,
): DirState | null {
  if (cmdName === "cd") {
    const dashDash = args.indexOf("--");
    const flags = dashDash >= 0
      ? args.slice(0, dashDash)
      : args.filter((a) => a.startsWith("-") && a !== "-");
    const positionals = dashDash >= 0
      ? args.slice(dashDash + 1)
      : args.filter((a) => !a.startsWith("-") || a === "-");
    if (flags.some((f) => !/^-[LP]+$/.test(f)) || positionals.length > 1) return null;
    const target = positionals[0];
    const nextCwd = target === "-"
      ? state.previousCwd
      : resolveCommandPath(target ?? home, state.cwd, home);
    return { cwd: nextCwd, previousCwd: state.cwd, dirStack: [...state.dirStack] };
  }
  if (cmdName === "pushd") {
    if (args.length === 0) {
      if (state.dirStack.length === 0) return null;
      const nextStack = [...state.dirStack];
      const top = nextStack.pop()!;
      nextStack.push(state.cwd);
      return { cwd: top, previousCwd: state.cwd, dirStack: nextStack };
    }
    if (args.length > 1 || args[0].startsWith("-") || args[0].startsWith("+")) return null;
    const nextCwd = resolveCommandPath(args[0], state.cwd, home);
    return { cwd: nextCwd, previousCwd: state.cwd, dirStack: [...state.dirStack, state.cwd] };
  }
  if (args.length > 0 || state.dirStack.length === 0) return null;
  const nextStack = [...state.dirStack];
  const nextCwd = nextStack.pop()!;
  return { cwd: nextCwd, previousCwd: state.cwd, dirStack: nextStack };
}

function isExitOrReturnCommand(segment: string): boolean {
  const tokens = splitShellTokens(segment).filter((token) => token !== "{" && token !== "}");
  if (tokens.length === 0) return false;
  const cmdTokens = [...tokens];
  while (SHELL_FLOW_PREFIXES.has(cmdTokens[0] ?? "")) cmdTokens.shift();
  const resolved = resolveThroughWrappers(cmdTokens);
  if (resolved.kind !== "argv") return false;
  let start = 0;
  while (
    ASSIGN_RE.test(resolved.argv[start] ?? "") ||
    resolved.argv[start] === "builtin"
  ) {
    start++;
  }
  const argv = stripRedirectionTokens(resolved.argv.slice(start));
  const cmdName = argv[0]?.split("/").pop() ?? "";
  return cmdName === "exit" || cmdName === "return";
}

/**
 * True when the `||` fallback starting at `startIdx` unconditionally exits the
 * current shell/function (`exit`/`return`, bare or as the last unconditional
 * statement of a `{ ...; }` group that is not piped or backgrounded).
 */
function orFallbackAlwaysExits(
  segments: string[],
  operators: string[],
  startIdx: number,
): boolean {
  let cursor = startIdx;
  while (cursor < segments.length && segments[cursor].trim() === "" && operators[cursor] === "\n") {
    cursor++;
  }
  if (cursor >= segments.length) return false;

  const first = segments[cursor] ?? "";
  const firstOp = operators[cursor] ?? "";
  if (first.trim() !== "") {
    if (firstOp === "|" || firstOp === "&" || firstOp === "(" || firstOp === "{") return false;
    return isExitOrReturnCommand(first);
  }
  if (firstOp !== "{") return false;

  let braceDepth = 1;
  let parenDepth = 0;
  let controlDepth = 0;
  let prevOp = "{";
  const topLevelSegments: Array<{ text: string; leadingOp: string; trailingOp: string }> = [];

  for (let k = cursor + 1; k < segments.length; k++) {
    const segText = segments[k] ?? "";
    const op = operators[k] ?? "";
    const rawToks = splitShellTokens(segText).filter((token) => token !== "{" && token !== "}");
    const lead = rawToks[0];

    if (braceDepth === 1 && parenDepth === 0) {
      if (
        lead === "if" ||
        lead === "while" ||
        lead === "until" ||
        lead === "for" ||
        lead === "case"
      ) {
        controlDepth++;
      } else if ((lead === "fi" || lead === "done" || lead === "esac") && controlDepth > 0) {
        controlDepth--;
      }
      if (controlDepth === 0 && rawToks.length > 0) {
        topLevelSegments.push({ text: segText, leadingOp: prevOp, trailingOp: op });
      }
    }

    if (op === "(") parenDepth++;
    else if (op === ")" && parenDepth > 0) parenDepth--;
    else if (op === "{") braceDepth++;
    else if (op === "}") {
      braceDepth--;
      if (braceDepth === 0) {
        const afterText = segments[k + 1] ?? "";
        const afterOp = operators[k + 1] ?? "";
        if (afterText.trim() === "" && (afterOp === "|" || afterOp === "&" || afterOp === "||")) {
          return false;
        }
        const last = topLevelSegments.at(-1);
        if (!last) return false;
        if (last.leadingOp !== "{" && last.leadingOp !== ";" && last.leadingOp !== "\n") {
          return false;
        }
        if (last.trailingOp !== ";" && last.trailingOp !== "\n" && last.trailingOp !== "}") {
          return false;
        }
        return isExitOrReturnCommand(last.text);
      }
    }
    prevOp = op;
  }
  return false;
}

interface OrBranchPending {
  targetState: DirState;
  exits: boolean;
  braceDepth: number;
  waitingStart: boolean;
}

/** Keep every shell part and interpreter body beside the folder in effect when it runs. */
export function commandPartsInFolders(
  command: string,
  initialCwd: string | null,
  home: string,
): CommandPart[] {
  const parts: CommandPart[] = [];
  let state: DirState = { cwd: initialCwd, previousCwd: null, dirStack: [] };
  const subshellStack: Array<{
    dir: DirState;
    controlDepth: number;
    braceDepth: number;
    conditionalAndMutated: boolean;
    orPending: OrBranchPending | null;
    funcCandidate: string | null;
  }> = [];
  const braceStack: Array<{
    isFunction: boolean;
    funcName?: string;
    savedDir: DirState;
    mutated: boolean;
    controlDepth: number;
  }> = [];
  const controlStack: Array<{
    kind: "if" | "loop" | "case";
    baseState: DirState;
    conditionMutated: boolean;
    branchMutated: boolean;
    inCondition: boolean;
  }> = [];
  const mutatedFunctions = new Set<string>();
  let conditionalAndMutated = false;
  let orPending: OrBranchPending | null = null;
  let lastClosedFuncName: string | null = null;
  let justClosedBraceSavedDir: DirState | null = null;
  let heredocInvocations: InterpreterInvocation[] = [];
  let legacyHeredoc = false;
  let heredocCwd = initialCwd;

  const markScopeMutated = () => {
    const minControlDepth = subshellStack.at(-1)?.controlDepth ?? 0;
    for (let k = controlStack.length - 1; k >= minControlDepth; k--) {
      const frame = controlStack[k];
      if (frame.inCondition) frame.conditionMutated = true;
      else frame.branchMutated = true;
      break;
    }
    const minBraceDepth = subshellStack.at(-1)?.braceDepth ?? 0;
    for (let k = braceStack.length - 1; k >= minBraceDepth; k--) {
      braceStack[k].mutated = true;
      break;
    }
  };

  for (const region of commandRegions(command).regions) {
    if (region.kind === "data" && !legacyHeredoc) continue;
    if (region.kind === "script" || (legacyHeredoc && region.closing !== undefined)) {
      if (legacyHeredoc) parts.push({ text: region.text, cwd: heredocCwd, script: true });
      for (const invocation of heredocInvocations) {
        parts.push({ text: region.text, cwd: heredocCwd, script: true, invocation });
      }
      continue;
    }
    if (region.closing !== undefined) {
      parts.push(...commandPartsInFolders(region.text, heredocCwd, home));
      continue;
    }
    let leadingOp = "\n";
    const { segments, operators } = splitOnOperatorsWithDelimiters(region.text);
    for (let idx = 0; idx < segments.length; idx++) {
      const text = segments[idx];
      const trailingOp = operators[idx] ?? "";
      const rawTokens = splitShellTokens(text).filter((token) => token !== "{" && token !== "}");
      const lead = rawTokens[0];
      const topControl = controlStack.at(-1);

      // Inside `case ... esac`, `;;` ends the current arm; the next arm starts at `baseState`.
      if (
        topControl?.kind === "case" && leadingOp === ";" && trailingOp === ";" &&
        rawTokens.length === 0
      ) {
        state = topControl.conditionMutated
          ? unknownDirState()
          : cloneDirState(topControl.baseState);
      }

      // Restore directory across `{ ... } | ...` or `{ ... } & ...` (pipeline/bg subshell).
      if (
        justClosedBraceSavedDir && rawTokens.length === 0 &&
        (trailingOp === "|" || trailingOp === "&")
      ) {
        state = justClosedBraceSavedDir;
      }
      justClosedBraceSavedDir = null;

      // Apply control-flow branch entries before emitting this segment's part.
      if (lead === "elif" || lead === "else") {
        const top = controlStack.at(-1);
        if (top?.kind === "if") {
          state = top.conditionMutated ? unknownDirState() : cloneDirState(top.baseState);
          top.inCondition = lead === "elif";
        } else {
          state = unknownDirState();
        }
      } else if (lead === "fi" || lead === "done" || lead === "esac") {
        const expected = lead === "fi" ? "if" : lead === "done" ? "loop" : "case";
        const top = controlStack.at(-1);
        if (top?.kind === expected) {
          controlStack.pop();
          if (top.conditionMutated || top.branchMutated) {
            state = unknownDirState();
            markScopeMutated();
          }
        } else {
          state = unknownDirState();
        }
      } else if (lead === "if") {
        controlStack.push({
          kind: "if",
          baseState: cloneDirState(state),
          conditionMutated: false,
          branchMutated: false,
          inCondition: true,
        });
      } else if (lead === "while" || lead === "until" || lead === "for") {
        controlStack.push({
          kind: "loop",
          baseState: cloneDirState(state),
          conditionMutated: false,
          branchMutated: false,
          inCondition: true,
        });
      } else if (lead === "case") {
        controlStack.push({
          kind: "case",
          baseState: cloneDirState(state),
          conditionMutated: false,
          branchMutated: false,
          inCondition: false,
        });
      } else if (lead === "then" && controlStack.at(-1)?.kind === "if") {
        controlStack.at(-1)!.inCondition = false;
      } else if (lead === "do" && controlStack.at(-1)?.kind === "loop") {
        controlStack.at(-1)!.inCondition = false;
      }

      parts.push({ text, cwd: state.cwd, ...(leadingOp === "|" ? { pipedIn: true } : {}) });
      if (findHeredocMarker(text)) heredocCwd = state.cwd;

      const cmdTokens = [...rawTokens];
      while (SHELL_FLOW_PREFIXES.has(cmdTokens[0] ?? "")) cmdTokens.shift();
      const resolved = resolveThroughWrappers(cmdTokens);

      let startedOrBranchThisSegment = false;
      if (resolved.kind === "nested") {
        let aIdx = 0;
        while (aIdx < cmdTokens.length && ASSIGN_RE.test(cmdTokens[aIdx] ?? "")) aIdx++;
        if (cmdTokens[aIdx] === "eval" && /\b(?:cd|pushd|popd)\b|[$`]/.test(resolved.command)) {
          state = unknownDirState();
          markScopeMutated();
        }
      } else if (resolved.kind === "argv") {
        let start = 0;
        while (
          ASSIGN_RE.test(resolved.argv[start] ?? "") ||
          resolved.argv[start] === "builtin"
        ) {
          start++;
        }
        const argv = stripRedirectionTokens(resolved.argv.slice(start));
        const cmdName = argv[0]?.split("/").pop() ?? "";
        if (mutatedFunctions.has(cmdName) && trailingOp !== "(") {
          state = unknownDirState();
          markScopeMutated();
        } else if (DIR_BUILTINS.has(cmdName)) {
          if (trailingOp === "|" || trailingOp === "&") {
            // Left side of a pipe or background command executes in a subshell.
          } else if (leadingOp === "|" || leadingOp === "||") {
            state = unknownDirState();
            markScopeMutated();
          } else if (trailingOp === "||") {
            // In `cd X || fallback`, `fallback` runs only if `cd X` failed (parent cwd).
            // If `fallback` always exits (`exit`/`return`), commands after the list run in `X`.
            const targetState = resolveDirectoryCommand(cmdName, argv.slice(1), state, home) ??
              unknownDirState();
            orPending = {
              targetState,
              exits: orFallbackAlwaysExits(segments, operators, idx + 1),
              braceDepth: braceStack.length,
              waitingStart: true,
            };
            startedOrBranchThisSegment = true;
            markScopeMutated();
          } else {
            const next = resolveDirectoryCommand(cmdName, argv.slice(1), state, home);
            state = next ?? unknownDirState();
            if (leadingOp === "&&") conditionalAndMutated = true;
            markScopeMutated();
          }
        }
      }

      if (
        !startedOrBranchThisSegment &&
        orPending &&
        orPending.waitingStart &&
        text.trim() === "" &&
        trailingOp === "\n"
      ) {
        // Blank newline directly after `||` continues the fallback expression.
      } else {
        if (orPending) orPending.waitingStart = false;
        if (
          !startedOrBranchThisSegment &&
          orPending &&
          braceStack.length <= orPending.braceDepth &&
          trailingOp !== "||" &&
          trailingOp !== ")" &&
          trailingOp !== "{"
        ) {
          state = orPending.exits ? orPending.targetState : unknownDirState();
          orPending = null;
        }
      }
      if (
        conditionalAndMutated &&
        trailingOp !== "&&" &&
        trailingOp !== "(" &&
        trailingOp !== ")" &&
        trailingOp !== ""
      ) {
        state = unknownDirState();
        conditionalAndMutated = false;
      }

      const trimmed = text.trim();
      if (trailingOp === "(") {
        const funcMatch = /^(?:function\s+)?([A-Za-z_][A-Za-z0-9_-]*)$/.exec(trimmed);
        subshellStack.push({
          dir: cloneDirState(state),
          controlDepth: controlStack.length,
          braceDepth: braceStack.length,
          conditionalAndMutated,
          orPending: orPending ? { ...orPending } : null,
          funcCandidate: funcMatch ? funcMatch[1] : null,
        });
        lastClosedFuncName = null;
      } else if (trailingOp === ")") {
        const popped = subshellStack.pop();
        if (popped) {
          state = popped.dir;
          controlStack.length = popped.controlDepth;
          braceStack.length = popped.braceDepth;
          conditionalAndMutated = popped.conditionalAndMutated;
          orPending = popped.orPending;
          lastClosedFuncName = trimmed === "" ? popped.funcCandidate : null;
        } else {
          state = unknownDirState();
          conditionalAndMutated = false;
          orPending = null;
          lastClosedFuncName = null;
        }
      } else if (trailingOp === "{") {
        const funcKeyword = /^function\s+([A-Za-z_][A-Za-z0-9_-]*)$/.exec(trimmed);
        const isFunc = Boolean(funcKeyword) || (trimmed === "" && lastClosedFuncName !== null);
        braceStack.push({
          isFunction: isFunc,
          funcName: funcKeyword?.[1] ??
            (trimmed === "" ? lastClosedFuncName ?? undefined : undefined),
          savedDir: cloneDirState(state),
          mutated: false,
          controlDepth: controlStack.length,
        });
        lastClosedFuncName = null;
      } else if (trailingOp === "}") {
        const poppedBrace = braceStack.pop();
        if (poppedBrace) {
          if (poppedBrace.isFunction) {
            if (poppedBrace.mutated && poppedBrace.funcName) {
              mutatedFunctions.add(poppedBrace.funcName);
            }
            state = poppedBrace.savedDir;
            controlStack.length = poppedBrace.controlDepth;
          } else {
            justClosedBraceSavedDir = poppedBrace.savedDir;
          }
        } else {
          state = unknownDirState();
        }
        lastClosedFuncName = null;
      } else if (trimmed !== "") {
        lastClosedFuncName = null;
      }

      leadingOp = trailingOp;
    }
    // commandRegions ends this shell region at the marker line, before its body.
    const header = region.text.split("\n").at(-1) ?? "";
    heredocInvocations = readInterpreterHeredocs(header);
    legacyHeredoc = splitShellTokens(header).some((token) => {
      const name = token.split("/").pop() ?? "";
      return /^(?:perl|ruby|python\d+(?:\.\d+)*|nodejs)$/.test(name) && name !== "python3";
    });
  }
  return parts;
}

export function dropProse(text: string): string {
  const tokens = splitShellTokens(text);
  const kept: string[] = [];
  let prevFlag: string | null = null;

  for (const tok of tokens) {
    if (tok.includes("=")) {
      const idx = tok.indexOf("=");
      const flag = tok.slice(0, idx);
      const value = tok.slice(idx + 1);
      if (PROSE_FLAGS.has(flag) && !SHELL_OP.test(value)) {
        kept.push(flag);
        prevFlag = null;
        continue;
      }
    }
    if (prevFlag !== null && !SHELL_OP.test(tok)) {
      prevFlag = null;
      continue;
    }
    kept.push(tok);
    prevFlag = PROSE_FLAGS.has(tok) ? tok : null;
  }
  return kept.join(" ");
}

export function normalize(cmd: string): string {
  let result: string;
  try {
    result = dropProse(stripHeredocs(cmd));
  } catch {
    result = cmd;
  }
  return result.replace(/\s+/g, " ").trim();
}

/**
 * Wrapper-program resolution (web-jam-tools, guard-wrapper-bypass fix).
 *
 * Both positional guards (`check_irreversible_operations.ts`'s
 * `isGitPushDeletion`, `check_dangerous_git_deploy.ts`'s `checkSegment`)
 * require the REAL command to sit at argv[0] (after skipping `VAR=value`
 * assignment prefixes). That's true for a bare `git push --delete x`, but a
 * wrapper program that execs its argument — `xargs`, `env`, `sudo`, `nohup`,
 * `timeout`, `stdbuf`, `command`, `nice`, `ionice`, `setsid`, or an
 * interpreter/eval/ssh form that carries a nested command STRING
 * (`bash -c "..."`, `eval "..."`, `ssh host "..."`) — puts a different word
 * at argv[0] and defeats the check entirely, even though the wrapped command
 * still runs for real. `SUBSTRING_RULES`-style flat-text regex checks are
 * unaffected (they see the whole command text regardless of argv shape);
 * this only matters for POSITIONAL checks.
 *
 * `resolveWrapperLayer` peels exactly ONE layer: either returning the argv
 * of whatever comes after the wrapper's own name/flags/required positionals,
 * or — for the nested-string forms — the payload as a fresh command STRING
 * that must be re-parsed (it may itself contain operators, further
 * wrappers, etc.), or `null` if argv[0] isn't a recognized wrapper (i.e. is
 * already the real command, or an ordinary unrelated command).
 *
 * `resolveThroughWrappers` loops that until it bottoms out, caps iterations
 * so a crafted `sudo sudo sudo ...` chain can't hang the hook, and reports a
 * `nested` command string separately from a fully-resolved `argv` so callers
 * can recurse into their OWN top-level checker (with its own depth cap) for
 * the nested-string case, while just re-checking `argv` positionally for the
 * plain wrapper-peel case.
 */

// Prefix wrappers: argv[0] is the wrapper name, then flags, then (for
// `timeout`) one required positional (the duration), then the real command's
// own argv continues as further tokens — no re-parsing needed, just skip
// forward.
interface PrefixWrapperSpec {
  // Flags that consume the NEXT token as their value when they appear as an
  // exact standalone token (e.g. `-u joshua`, `-n 1`). An attached form like
  // `-oL` or `-I{}` is a single token and is skipped on its own, no lookahead
  // — that's deliberately conservative: worst case we skip one token too few
  // and the loop below still finds the real command a token later.
  valueFlags: Set<string>;
  // Required non-flag positional arguments after the flags (e.g. timeout's
  // DURATION) that belong to the wrapper, not the wrapped command.
  positionals: number;
}

const PREFIX_WRAPPERS: Record<string, PrefixWrapperSpec> = {
  xargs: {
    valueFlags: new Set([
      "-I",
      "-n",
      "-P",
      "-L",
      "-s",
      "-a",
      "-E",
      "-e",
      "-d",
      "-l",
      "-p",
      "-x",
      "--delimiter",
      "--max-args",
      "--max-procs",
      "--replace",
      "--arg-file",
    ]),
    positionals: 0,
  },
  env: {
    valueFlags: new Set([
      "-u",
      "--unset",
      "-C",
      "--chdir",
      "-S",
      "--split-string",
      "--block-signal",
      "--ignore-signal",
      "--default-signal",
      "--argv0",
    ]),
    positionals: 0,
  },
  sudo: {
    valueFlags: new Set([
      "-u",
      "--user",
      "-g",
      "--group",
      "-p",
      "--prompt",
      "-r",
      "--role",
      "-t",
      "--type",
      "-C",
      "--close-from",
      "-h",
      "--host",
    ]),
    positionals: 0,
  },
  nohup: { valueFlags: new Set(), positionals: 0 },
  timeout: {
    valueFlags: new Set(["-s", "--signal", "-k", "--kill-after"]),
    positionals: 1,
  },
  stdbuf: {
    valueFlags: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
    positionals: 0,
  },
  command: { valueFlags: new Set(), positionals: 0 },
  nice: { valueFlags: new Set(["-n", "--adjustment"]), positionals: 0 },
  ionice: {
    valueFlags: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid"]),
    positionals: 0,
  },
  setsid: { valueFlags: new Set(), positionals: 0 },
};

// Shells whose `-c` flag executes its next argument as shell code.
export const SHELL_INTERPRETER_NAMES = new Set(["bash", "sh", "zsh", "ksh", "dash", "ash"]);

// Flags for `ssh` that consume a following value token, so the host isn't
// mistaken for a flag's value or vice versa.
const SSH_VALUE_FLAGS = new Set([
  "-i",
  "-p",
  "-o",
  "-l",
  "-F",
  "-J",
  "-L",
  "-R",
  "-D",
  "-W",
  "-B",
  "-b",
  "-c",
  "-e",
  "-Q",
  "-E",
]);

function basename(tok: string): string {
  return tok.split("/").pop() ?? tok;
}

export type WrapperLayer =
  | { kind: "argv"; argv: string[] }
  | { kind: "nested"; command: string };

/**
 * Peel exactly one wrapper layer from `argv`. Returns `null` if argv[0]
 * (after skipping `VAR=value` prefixes) is not a recognized wrapper — the
 * caller should treat `argv` as already resolved.
 */
export function resolveWrapperLayer(argv: string[]): WrapperLayer | null {
  let i = 0;
  while (i < argv.length && ASSIGN_RE.test(argv[i])) i++;
  if (i >= argv.length) return null;

  const name = basename(argv[i]);

  // `bash -c "..."` / `sh -c "..."` etc. — the payload is a nested command
  // STRING, not more argv for the same command.
  if (SHELL_INTERPRETER_NAMES.has(name) && argv[i + 1] === "-c" && i + 2 < argv.length) {
    return { kind: "nested", command: argv.slice(i + 2).join(" ") };
  }

  // `eval "..."` — eval joins ALL its arguments with a space and re-parses
  // the result as shell code.
  if (name === "eval" && i + 1 < argv.length) {
    return { kind: "nested", command: argv.slice(i + 1).join(" ") };
  }

  // `ssh host "..."` — everything after the (possibly-flagged) host is the
  // remote command string.
  if (name === "ssh") {
    let j = i + 1;
    while (j < argv.length && argv[j].startsWith("-") && argv[j] !== "-") {
      j += SSH_VALUE_FLAGS.has(argv[j]) ? 2 : 1;
    }
    if (j >= argv.length) return null; // no host — nothing to resolve
    j++; // skip the host itself
    if (j >= argv.length) return null; // interactive session, no remote command
    return { kind: "nested", command: argv.slice(j).join(" ") };
  }

  const spec = PREFIX_WRAPPERS[name];
  if (!spec) return null;

  let j = i + 1;
  while (j < argv.length && argv[j].startsWith("-") && argv[j] !== "-") {
    j += spec.valueFlags.has(argv[j]) ? 2 : 1;
  }
  j += spec.positionals;
  return { kind: "argv", argv: argv.slice(Math.min(j, argv.length)) };
}

// A "sane" cap on how many prefix-wrapper layers may be peeled for a single
// simple command — nothing legitimate nests this deep; this exists so a
// crafted `sudo sudo sudo ...` chain can't hang the hook. Hitting it fails
// CLOSED (block), same contract as every other parse failure in these
// guards.
export const MAX_WRAPPER_ITERATIONS = 25;

export type InterpreterScript =
  | { kind: "file"; path: string }
  | { kind: "inline"; code: string }
  | { kind: "heredoc" };

export interface InterpreterInvocation {
  language: "python" | "javascript" | "typescript";
  script: InterpreterScript | null;
  /** Local files that run before the script; read and judged like a script file. */
  preloads: string[];
  /** Code that runs before the script (a Deno `data:` preload); judged like inline code. */
  inlinePreloads: string[];
  args: string[];
}

const PYTHON_SCRIPT_VALUE_FLAGS = new Set(["-W", "-X", "--check-hash-based-pycs"]);
const NODE_SCRIPT_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--input-type",
  "--title",
  "--redirect-warnings",
  "--cpu-prof-dir",
  "--heapsnapshot-signal",
  "--watch-path",
  "--test-name-pattern",
]);
const DENO_SCRIPT_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "--ext",
  "--import-map",
  "--node-modules-linker",
  "--lock",
  "--cert",
  "--min-dep-age",
  "--inspect-publish-uid",
  "--location",
  "--seed",
  "--preload",
  "--require",
  "--conditions",
]);
const DENO_SUBCOMMANDS = new Set([
  "add",
  "approve-scripts",
  "audit",
  "bench",
  "bundle",
  "cache",
  "check",
  "clean",
  "compile",
  "completions",
  "coverage",
  "create",
  "deploy",
  "desktop",
  "doc",
  "eval",
  "fmt",
  "help",
  "info",
  "init",
  "install",
  "jupyter",
  "lint",
  "link",
  "list",
  "lsp",
  "outdated",
  "pack",
  "publish",
  "remove",
  "repl",
  "run",
  "sandbox",
  "serve",
  "task",
  "test",
  "transpile",
  "types",
  "uninstall",
  "unlink",
  "update",
  "upgrade",
  "vendor",
  "watch",
  "why",
  "x",
  "bump-version",
  "ci",
]);

/**
 * Deno module specifiers that name no local file: registry, built-in and web modules, and the
 * private-folder guard's slash-free stand-in for a web address. Lower case only, as Deno writes
 * them; anything else stays a local path, which a guard reads or refuses.
 */
const DENO_NON_LOCAL_MODULE = /^(?:npm:|jsr:|node:|https?:\/\/)|^https:wjt-url$/;

/**
 * The local path a `file:` address names, read as a URL the way Deno reads it: only the path
 * counts (never a query or fragment), percent-decoded like `fromFileUrl`, and only for an empty
 * or `localhost` host. Anything else is null, so the caller keeps the text as a path to refuse.
 */
export function fileUrlPath(value: string): string | null {
  if (!value.startsWith("file:")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "file:" || (url.hostname !== "" && url.hostname !== "localhost")) {
    return null;
  }
  try {
    return decodeURIComponent(url.pathname.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return url.pathname;
  }
}

/** What a `data:` address holds: the code it carries, or an address Deno cannot decode. */
type DenoDataUrl = { kind: "code"; code: string } | { kind: "undecodable" };

/**
 * Read a `data:` address the way Deno loads it: parsed as a URL, so a fragment is dropped and a
 * query stays part of the code; the body after the first comma is percent-decoded (a `%` without
 * two hex digits stays as written), then base64-decoded when the media type ends in `;base64`.
 * Deno refuses to load an address with no comma, that does not parse, or whose base64 does not
 * decode, so no code runs from it: that is returned as `undecodable`, never as code.
 */
function denoDataUrl(value: string): DenoDataUrl | null {
  if (!value.startsWith("data:")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { kind: "undecodable" };
  }
  url.hash = "";
  const body = url.href.slice("data:".length);
  const comma = body.indexOf(",");
  if (comma < 0) return { kind: "undecodable" };
  const bytes = body.slice(comma + 1).replace(
    /%([0-9A-Fa-f]{2})/g,
    (_, hex) => String.fromCharCode(parseInt(hex, 16)),
  );
  let decoded = bytes;
  if (/;[ ]*base64$/i.test(body.slice(0, comma).trimEnd())) {
    try {
      decoded = atob(bytes);
    } catch {
      return { kind: "undecodable" };
    }
  }
  const code = new TextDecoder().decode(Uint8Array.from(decoded, (c) => c.charCodeAt(0)));
  return { kind: "code", code };
}

/**
 * Select an interpreter's script without reading or executing it. Only flags
 * before the script are options; everything after it belongs to the script.
 * Redirections should already be removed; heredoc markers on a header line are
 * also accepted, so its delimiter cannot be mistaken for a filename.
 * Unsupported programs/subcommands return null. A supported invocation with no
 * script returns a result with script:null (help, version, or a Python module).
 */
export function readInterpreterScript(
  argv: string[],
  hasHeredoc = false,
): InterpreterInvocation | null {
  let start = 0;
  while (start < argv.length && ASSIGN_RE.test(argv[start])) start++;
  argv = argv.slice(start);
  const name = (argv[0] ?? "").split("/").pop();
  const python = name === "python3" || name === "python";
  const node = name === "node";
  const deno = name === "deno";
  if (!python && !node && !deno) return null;
  const language = python ? "python" : node ? "javascript" : "typescript";
  const result: InterpreterInvocation = {
    language,
    script: null,
    preloads: [],
    inlinePreloads: [],
    args: [],
  };
  // Headers retain <<EOF or << EOF; their bodies are handled by the caller.
  const words: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    if (hasHeredoc && /^\d*<<-?$/.test(argv[i])) i++;
    else if (!(hasHeredoc && /^\d*<<-?\S/.test(argv[i]))) words.push(argv[i]);
  }
  const valueFlags = python
    ? PYTHON_SCRIPT_VALUE_FLAGS
    : node
    ? NODE_SCRIPT_VALUE_FLAGS
    : DENO_SCRIPT_VALUE_FLAGS;
  let subIndex = 0;
  while (deno && subIndex < words.length && words[subIndex].startsWith("-")) {
    if (words[subIndex].includes("=")) subIndex += 1;
    else if (valueFlags.has(words[subIndex])) subIndex += 2;
    else subIndex += 1;
  }
  const sub = deno ? words[subIndex] : undefined;
  if (
    deno &&
    sub !== undefined &&
    DENO_SUBCOMMANDS.has(sub) &&
    sub !== "run" &&
    sub !== "eval" &&
    sub !== "repl"
  ) {
    return null;
  }
  const evalMode = deno && sub === "eval";
  const denoRepl = deno && (sub === "repl" || sub === undefined);
  let args = words;
  if (deno && (sub === "run" || sub === "eval" || sub === "repl")) {
    args = words.filter((_, idx) => idx !== subIndex);
  }
  const heredocScript: InterpreterScript | null = hasHeredoc ? { kind: "heredoc" } : null;
  const finish = (script: InterpreterScript | null, from: number) => {
    result.script = script;
    result.args = args.slice(from);
    return result;
  };
  // `deno run` takes a module specifier: a registry, built-in or web module is no local script
  // (like `python3 -m`), a file:// address names a local file, and a data: address is inline code
  // (or, when Deno cannot decode it, no script: Deno refuses to load it).
  const denoScript = (value: string): InterpreterScript | null => {
    if (DENO_NON_LOCAL_MODULE.test(value)) return null;
    const data = denoDataUrl(value);
    if (data) return data.kind === "code" ? { kind: "inline", code: data.code } : null;
    return { kind: "file", path: fileUrlPath(value) ?? value };
  };
  const positional = (value: string | undefined, from: number) =>
    finish(
      value === undefined
        ? heredocScript
        : value === "-" || value === "/dev/stdin"
        ? { kind: "heredoc" }
        : evalMode
        ? { kind: "inline", code: value }
        : deno
        ? denoScript(value)
        : { kind: "file", path: value },
      from,
    );
  const preload = (flag: string, value: string | undefined) => {
    if (!value) return;
    const executes = deno
      ? flag === "--preload" || flag === "--require"
      : node && ["-r", "--require", "--import"].includes(flag);
    if (!executes) return;
    if (deno) {
      // Registry, built-in and web preloads are not local files, like Node's package preloads.
      if (DENO_NON_LOCAL_MODULE.test(value)) return;
      // A data: preload is code that runs before the script, judged like inline code; one Deno
      // cannot decode runs nothing.
      const data = denoDataUrl(value);
      if (data) {
        if (data.kind === "code") result.inlinePreloads.push(data.code);
      } else result.preloads.push(fileUrlPath(value) ?? value);
      return;
    }
    // Node package specifiers such as dotenv/config are not local script files.
    if (/^(?:[./~$]|file:|[A-Za-z]:[\\/])/.test(value)) result.preloads.push(value);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return positional(args[i + 1], i + 2);
    if (["--help", "--version", "-h", ...(node ? ["-v"] : ["-V"])].includes(arg)) {
      return { ...result, preloads: [], inlinePreloads: [] };
    }
    if (denoRepl) continue;
    if (python && arg === "-m") return finish(heredocScript, i + 2);
    if (python && arg.startsWith("-m") && arg.length > 2) return finish(heredocScript, i + 1);
    const codeFlag = python
      ? /^-[bBdEhiIOqsSuvVx]*c([\s\S]*)$/.exec(arg)
      : node
      ? /^-[ic]*(?:pe|ep|e|p)([\s\S]*)$/.exec(arg)
      : null;
    if (codeFlag) {
      return finish(
        { kind: "inline", code: codeFlag[1] || args[i + 1] || "" },
        i + (codeFlag[1] ? 1 : 2),
      );
    }
    if (node && ["--eval", "--print"].includes(arg)) {
      return finish({ kind: "inline", code: args[i + 1] ?? "" }, i + 2);
    }
    if (node && /^(?:--eval|--print)=/.test(arg)) {
      return finish({ kind: "inline", code: arg.slice(arg.indexOf("=") + 1) }, i + 1);
    }
    const equals = arg.indexOf("=");
    if (arg.startsWith("--") && equals >= 0) {
      preload(arg.slice(0, equals), arg.slice(equals + 1));
      continue;
    }
    if (valueFlags.has(arg)) {
      preload(arg, args[++i]);
      continue;
    }
    const shortValue = arg.slice(0, 2);
    if (arg.length > 2 && !arg.startsWith("--") && valueFlags.has(shortValue)) {
      preload(shortValue, arg.slice(2));
      continue;
    }
    if (!arg.startsWith("-") || arg === "-") return positional(arg, i + 1);
  }
  return positional(undefined, args.length);
}

/** Interpreters that actually consume a heredoc, including a piped stdin reader. */
export function readInterpreterHeredocs(line: string): InterpreterInvocation[] {
  if (!findHeredocMarker(line)) return [];
  const invocations: InterpreterInvocation[] = [];
  for (const segment of splitOnOperators(line).segments) {
    const resolved = resolveThroughWrappers(splitShellTokens(segment));
    if (resolved.kind !== "argv") continue;
    const invocation = readInterpreterScript(resolved.argv, true);
    if (invocation?.script?.kind === "heredoc") invocations.push(invocation);
  }
  return invocations;
}

// A "sane" cap on how many NESTED command strings (`bash -c`, `eval`, `ssh`)
// a caller should recurse through. Hitting it also fails CLOSED.
export const MAX_WRAPPER_RECURSION_DEPTH = 6;

export type WrapperResolution =
  | { kind: "argv"; argv: string[] }
  | { kind: "nested"; command: string }
  | { kind: "cap-exceeded" };

/**
 * Resolve `argv` through as many prefix-wrapper layers as needed to reach
 * either the real command's own argv, or a nested command STRING that must
 * be re-parsed by the caller (recursing into its own top-level checker with
 * an incremented depth, capped at MAX_WRAPPER_RECURSION_DEPTH).
 */
export function resolveThroughWrappers(argv: string[]): WrapperResolution {
  let current = argv;
  let iterations = 0;
  while (true) {
    const layer = resolveWrapperLayer(current);
    if (layer === null) return { kind: "argv", argv: current };
    if (layer.kind === "nested") return { kind: "nested", command: layer.command };
    current = layer.argv;
    iterations++;
    if (iterations > MAX_WRAPPER_ITERATIONS) return { kind: "cap-exceeded" };
  }
}

if (import.meta.main) {
  const cmd = Deno.env.get("CMD_FOR_PY") || Deno.args[0] || "";
  if (Deno.env.get("NORMALIZE_MODE") === "heredoc-only") {
    try {
      console.log(stripHeredocs(cmd));
    } catch {
      console.log(cmd);
    }
  } else {
    console.log(normalize(cmd));
  }
}

// Git global options (written between `git` and the subcommand), web-jam-tools#1223.
const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
  "--attr-source",
  "--shallow-file",
]);
const GIT_GLOBAL_OPTS_WITH_EQUALS = [
  "--git-dir=",
  "--work-tree=",
  "--namespace=",
  "--config-env=",
  "--exec-path=",
  "--attr-source=",
];
const GIT_GLOBAL_OPTS_NO_VALUE = new Set([
  "-p",
  "--paginate",
  "-P",
  "--no-pager",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-advice",
  "--bare",
  "--literal-pathspecs",
  "--no-literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);

/**
 * If `argv` is a `git` invocation (after any `VAR=value` prefixes), drop git's
 * global options so the subcommand sits at the next index, exactly as in the
 * plain command. `hadGlobalOptions` says whether any were dropped. An
 * unrecognised option stops the skipping (the argv is left as-is from there)
 * and sets `unrecognisedOption`: it is never skipped, because one that takes
 * a separate value would hide the subcommand behind that value. The caller
 * decides what an unrecognised option means for its own rule.
 * Shared by both push guards so they never duplicate this parser.
 */
export function stripGitGlobalOptions(
  argv: string[],
): { argv: string[]; hadGlobalOptions: boolean; unrecognisedOption: boolean } {
  let i = 0;
  while (i < argv.length && ASSIGN_RE.test(argv[i])) i++;
  if (i >= argv.length || argv[i].split("/").pop() !== "git") {
    return { argv, hadGlobalOptions: false, unrecognisedOption: false };
  }
  let j = i + 1;
  while (j < argv.length) {
    const t = argv[j];
    if (GIT_GLOBAL_OPTS_WITH_VALUE.has(t)) {
      j += 2;
    } else if (
      GIT_GLOBAL_OPTS_NO_VALUE.has(t) || GIT_GLOBAL_OPTS_WITH_EQUALS.some((p) => t.startsWith(p))
    ) {
      j += 1;
    } else break;
  }
  const unrecognisedOption = j < argv.length && argv[j].startsWith("-");
  if (j === i + 1) return { argv, hadGlobalOptions: false, unrecognisedOption };
  return {
    argv: [...argv.slice(0, i + 1), ...argv.slice(Math.min(j, argv.length))],
    hadGlobalOptions: true,
    unrecognisedOption,
  };
}
