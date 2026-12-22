/**
 * Read only Bash commands whose success proves exactly what they did (web-jam-tools#2475).
 *
 * A plain command is literal words in steps joined by `&&`, so it succeeds only when every step
 * did. Anything else, however harmless, is not read at all: the caller treats it as unknown.
 */
import { basename, dirname, join, resolve } from "@std/path";

export interface PlainStep {
  argv: string[];
  /** The folder the step runs in. */
  cwd: string;
  /** The file that receives the step's output. */
  output?: string;
  /** The text the step is given to read. */
  input?: string;
}

/** Every builtin and keyword that can change what later steps do, or that is not a simple command. */
const SHELL_WORDS = new Set(
  (". : [ alias bg bind break builtin caller command compgen complete compopt continue declare dirs " +
    "disown enable eval exec exit export false fc fg getopts hash help history jobs kill let local " +
    "logout mapfile popd pushd read readarray readonly return set shift shopt source suspend times " +
    "trap type typeset ulimit umask unalias unset wait if then else elif fi case esac for select " +
    "while until do done in function time coproc").split(" "),
);

/** A line continued inside a word joins its two halves, so a space has to come first. */
const SPACE = /[ \t](?:[ \t]|\\\n)*/y;
const AND = /&&[ \t\n]*/y;
const END = /\s*$/y;
/** The usual way to give a message several lines; its text is literal. */
const LITERAL_CAT = /"\$\(cat <<(['"])(\w+)\1\n([^]*?)\n\2\n\s*\)"/y;
const HERE_DOCUMENT = /<<(['"])(\w+)\1/y;
const OUTPUT = />>?[ \t]*(?![&|(>])/y;
const ERRORS = /2>(?:&1|[ \t]*\/dev\/null)(?=\s|$)/y;
const HOME = /~(?=[/\s]|$)/y;
const FRAGMENTS: [RegExp, (text: string) => string][] = [
  [/[\w@%+=:,./^-]+/y, (text) => text],
  [/'[^']*'/y, (text) => text.slice(1, -1)],
  [
    /"(?:[^"$`\\]|\\["$`\\])*"/y,
    (text) => text.slice(1, -1).replace(/\\(["$`\\])/g, "$1"),
  ],
];

/** The folder a program opens: unlike `cd`, it follows a link before going up from it. */
function openedFolder(from: string, path: string): string {
  if (!path.split("/").includes("..")) return resolve(from, path);
  return path.split("/").reduce((folder, name) => {
    if (name !== "..") return join(folder, name);
    try {
      return dirname(Deno.realPathSync(folder));
    } catch {
      return dirname(folder); // It is gone, so only its name is left to go by.
    }
  }, path.startsWith("/") ? "/" : from);
}

/** The steps of a plain command, or undefined for any other command. */
export function plainSteps(command: string, cwd: string, home: string): PlainStep[] | undefined {
  let at = 0;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const found = pattern.exec(command);
    if (found) at += found[0].length;
    return found;
  };
  /** One literal word, or undefined where none starts or it is not literal throughout. */
  const word = (): string | undefined => {
    let text = take(HOME) ? home : undefined;
    for (let found = true; found;) {
      found = false;
      const message = take(LITERAL_CAT);
      if (message) {
        // A line that ends the text early would leave the rest to run as code.
        if (message[3].split("\n").includes(message[2])) return undefined;
        text = (text ?? "") + message[3];
        found = true;
      }
      for (const [pattern, read] of FRAGMENTS) {
        const fragment = take(pattern);
        if (!fragment) continue;
        text = (text ?? "") + read(fragment[0]);
        found = true;
      }
    }
    return text;
  };

  const steps: PlainStep[] = [];
  let folder = cwd;
  take(/\s*/y);
  while (true) {
    const argv: string[] = [];
    let output: string | undefined, delimiter: string | undefined, spaced = true;
    let input: string | undefined;
    let more = false, marker = 0;
    while (true) {
      if (take(SPACE)) spaced = true;
      if (at === command.length || command[at] === "\n") break;
      if (take(AND)) {
        more = true;
        break;
      }
      // Without a space before it, a redirection belongs to the word or number in front of it.
      if (!spaced) return undefined;
      spaced = false;
      if (take(ERRORS)) continue;
      const here = take(HERE_DOCUMENT);
      if (here) {
        if (delimiter !== undefined) return undefined;
        delimiter = here[2];
        marker = at;
        continue;
      }
      const redirected = take(OUTPUT);
      const text = word();
      if (text === undefined || redirected && (output !== undefined || !text)) return undefined;
      if (redirected) output = join(openedFolder(folder, dirname(text)), basename(text));
      else argv.push(text);
    }
    if (delimiter !== undefined) {
      // The text starts on the next line and ends the command.
      const body = command.slice(at + 1).split("\n");
      const end = body.indexOf(delimiter);
      if (more || end < 0 || command.indexOf("\n", marker) !== at) return undefined;
      at += 1 + body.slice(0, end + 1).join("\n").length;
      input = body.slice(0, end).join("\n");
    }
    const [name] = argv;
    if (!name || !/^[\w./+-]+$/.test(name) || SHELL_WORDS.has(name)) return undefined;
    // `printf -v` sets a variable, such as the one that says where commands are found.
    if (name === "printf" && argv[1]?.startsWith("-")) return undefined;
    steps.push({ argv, cwd: folder, output, input });
    if (name === "cd") {
      if (argv.length !== 2 || !argv[1] || argv[1].startsWith("-") || output) return undefined;
      folder = resolve(folder, argv[1]);
    }
    if (!more) return take(END) ? steps : undefined;
  }
}

/** Options of `git commit` that leave it committing, and those followed by a value. */
const COMMIT_OPTION =
  /^(?:-[aqvsn]+|-[aqvsn]*m.+|--(?:all|quiet|verbose|signoff|no-verify|amend|no-edit|allow-empty|no-gpg-sign|(?:message|file|author|date|trailer)=[^]*))$/s;
const COMMIT_VALUE = /^(?:-[aqvsn]*m|-F|--(?:message|file|author|date|trailer))$/;
/** Options with which it only shows what it would do. */
const SHOWS_ONLY = /^(?:--dry-run|--short|--porcelain(?:=.*)?|--long|--null|-z)$/;
/** Text that can run a commit, or name one, in a way that is not read here. */
export const MAY_COMMIT = /\bgit\b[^]*\bcommit\b|\bcommit\b[^]*\bgit\b/;

/** The folder a step commits in: false when it does not commit, null when that is not known. */
export function commitFolder({ argv, cwd, input = "" }: PlainStep): string | false | null {
  // Another program may run what it is given.
  const unread = () => MAY_COMMIT.test(`${argv.join(" ")} ${input}`) ? null : false;
  if (/^(?:echo|printf|test|cd|cat)$/.test(argv[0])) return false;
  if (argv[0] !== "git") return unread();
  let i = 1, folder = cwd;
  for (; argv[i] === "-C"; i += 2) folder = openedFolder(folder, argv[i + 1] ?? "");
  if (argv[i] !== "commit") {
    // `git log --grep commit` only reads; `git submodule foreach "git commit"` does not.
    return argv[i]?.startsWith("-") || MAY_COMMIT.test(argv.slice(i).join(" ")) ? unread() : false;
  }
  let shows = false;
  for (i++; i < argv.length && argv[i] !== "--"; i++) {
    if (SHOWS_ONLY.test(argv[i])) shows = true;
    else if (COMMIT_VALUE.test(argv[i])) i++;
    else if (argv[i].startsWith("-") && !COMMIT_OPTION.test(argv[i])) return null;
  }
  return shows ? false : folder;
}
