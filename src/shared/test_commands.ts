// src/shared/test_commands.ts
//
// The check behind "Test commands an issue names" in
// ~/Dropbox/web-jam-llms/Token_Savings/design-issue-file-issue-design-2026-08-23.md
// (web-jam-tools#2001): an issue names only test commands that the repository they run in
// provides. `deno task create-issue`, `deno task design:file-plan`, `deno task design:lint-plan`
// and `deno task edit-issue` call it before they write anything. Every file is read from the
// repository's `dev` branch on GitHub through `gh api`, so Claude Code, agy and Codex all read the
// same files.

import { ACTIVE_REPOS, type CommandRunner, REPO_OWNER } from "./repos.ts";

/** One command the check reads: `npm test`, `npm run <name>`, `npx <name>` or `deno task <name>`. */
export type CheckedCommand =
  | { form: "npm-script"; text: string; name: string }
  | { form: "npx"; text: string; name: string }
  | { form: "deno-task"; text: string; name: string; configRepo?: string };

/** What a file read returned: its parsed JSON, or GitHub's answer that the file does not exist. */
type FileRead = { kind: "ok"; json: Record<string, unknown> } | { kind: "missing" };

/** A file that could not be read: `gh` failed for another reason, or the text was not JSON. */
class UnreadableFile extends Error {
  constructor(readonly repo: string, readonly file: string, detail: string) {
    super(
      `${repo}${repo.endsWith("s") ? "'" : "'s"} \`${file}\` on dev could not be read (${detail})`,
    );
  }
}

const SECTION_NAMES = ["how to test locally", "acceptance criteria"];

// ---------------------------------------------------------------------------------------------
// Reading the commands out of a body or a plan cell
// ---------------------------------------------------------------------------------------------

/** The lines of each `## <name>` section of `body`, with headings inside fences ignored. */
function sectionLines(body: string, names: string[]): string[][] {
  const sections: string[][] = [];
  let current: string[] | null = null;
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence === null && /^#{1,2}\s/.test(line)) {
      const heading = line.replace(/^#{1,2}\s+/, "").trim().toLowerCase();
      current = names.includes(heading) ? [] : null;
      if (current) sections.push(current);
      continue;
    }
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    }
    current?.push(line);
  }
  return sections;
}

/** The text of each backtick span in `text`. A backslash-escaped backtick is text. */
export function backtickSpans(text: string): string[] {
  const spans: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\" && text[i + 1] === "`") {
      i += 2;
      continue;
    }
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let run = 0;
    while (text[i + run] === "`") run++;
    const ticks = "`".repeat(run);
    let close = -1;
    for (let j = i + run; j < text.length;) {
      if (text[j] !== "`") {
        j++;
        continue;
      }
      let len = 0;
      while (text[j + len] === "`") len++;
      if (len === run) {
        close = j;
        break;
      }
      j += len;
    }
    if (close === -1) {
      i += run;
      continue;
    }
    spans.push(text.slice(i + run, close).trim());
    i = close + ticks.length;
  }
  return spans;
}

/** Each command line in the fenced blocks of `lines`, and the text outside them. */
function splitFences(lines: string[]): { fenced: string[]; prose: string } {
  const fenced: string[] = [];
  const prose: string[] = [];
  let fence: string | null = null;
  let pending = "";
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence === null) {
      if (fenceMatch) {
        fence = fenceMatch[1];
        continue;
      }
      prose.push(line);
      continue;
    }
    if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) {
      if (pending.trim()) fenced.push(pending.trim());
      pending = "";
      fence = null;
      continue;
    }
    // A shell joins a continued line by dropping only the backslash and the newline, so the
    // whitespace on both sides stays as written and a word split across the lines stays one word.
    let text = pending ? `${pending}${line.trimEnd()}` : line.trim();
    if (!pending) {
      if (text === "" || text.startsWith("#")) continue;
      text = text.replace(/^\$ /, "");
    }
    if (text.endsWith("\\")) {
      pending = text.slice(0, -1);
      continue;
    }
    pending = "";
    fenced.push(text.trim());
  }
  if (pending.trim()) fenced.push(pending.trim());
  return { fenced, prose: prose.join("\n") };
}

type ShellToken = { op: string } | { word: string; raw: string };

/** Reads `command` the way a shell splits it: words, with single and double quotes and backslash
 * escapes taken out of their values, and the `&&`, `||`, `;` and `|` that separate commands. An
 * operator inside quotes is part of a word. */
function shellTokens(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let word = "";
  let start = -1;
  const end = (at: number) => {
    if (start !== -1) tokens.push({ word, raw: command.slice(start, at) });
    word = "";
    start = -1;
  };
  let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (/\s/.test(c)) {
      end(i);
      i++;
      continue;
    }
    // An unquoted, unescaped `#` that starts a word begins a shell comment, which runs to the end of
    // the line: nothing in it is a word or an operator.
    if (c === "#" && start === -1) {
      const lineEnd = command.indexOf("\n", i);
      i = lineEnd === -1 ? command.length : lineEnd;
      continue;
    }
    const op = ["&&", "||", ";", "|"].find((o) => command.startsWith(o, i));
    if (op) {
      end(i);
      tokens.push({ op });
      i += op.length;
      continue;
    }
    if (start === -1) start = i;
    if (c === "\\") {
      word += command[i + 1] ?? "";
      i += 2;
    } else if (c === "'") {
      const close = command.indexOf("'", i + 1);
      const stop = close === -1 ? command.length : close;
      word += command.slice(i + 1, stop);
      i = stop + 1;
    } else if (c === '"') {
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && /["\\$`]/.test(command[i + 1] ?? "")) i++;
        word += command[i];
        i++;
      }
      i++;
    } else {
      word += c;
      i++;
    }
  }
  end(command.length);
  return tokens;
}

/** The unquoted words of the first command in `part`. */
export function shellWords(part: string): string[] {
  const words: string[] = [];
  for (const token of shellTokens(part)) {
    if ("op" in token) break;
    words.push(token.word);
  }
  return words;
}

/** Splits a command at the `&&`, `||`, `;` and `|` outside quotes, dropping leading `NAME=value`
 * settings. Each part keeps its words as written, quotes included. */
function commandParts(command: string): string[] {
  const parts: string[][] = [[]];
  for (const token of shellTokens(command)) {
    if ("op" in token) parts.push([]);
    else if (parts.at(-1)!.length > 0 || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.raw)) {
      parts.at(-1)!.push(token.raw);
    }
  }
  return parts.map((words) => words.join(" ")).filter(Boolean);
}

/** The repository whose canonical clone holds `configPath`, when it is an active one. */
function repoOfConfigPath(configPath: string): string | undefined {
  const match = configPath.match(/^(?:~|\/home\/joshua)\/WebJamApps\/([^/]+)\//);
  if (!match) return undefined;
  return ACTIVE_REPOS.find((repo) => repo.toLowerCase() === match[1].toLowerCase());
}

/** The checked command one part takes the form of, or undefined for a part the check does not read. */
export function classifyCommand(part: string): CheckedCommand | undefined {
  const words = shellWords(part);
  if (words[0] === "npm") {
    if (words[1] === "test" || words[1] === "t") {
      return { form: "npm-script", text: `npm ${words[1]}`, name: "test" };
    }
    if (words[1] === "run" || words[1] === "run-script") {
      const name = words.slice(2).find((w) => !w.startsWith("-"));
      return name ? { form: "npm-script", text: `npm ${words[1]} ${name}`, name } : undefined;
    }
    return undefined;
  }
  if (words[0] === "npx") {
    const raw = words.slice(1).find((w) => !w.startsWith("-"));
    if (!raw) return undefined;
    const name = raw.replace(/^(.+?)@.*$/, "$1");
    return { form: "npx", text: `npx ${name}`, name };
  }
  if (words[0] === "deno" && words[1] === "task") {
    let configRepo: string | undefined;
    for (let i = 2; i < words.length; i++) {
      const word = words[i];
      if (word === "--config" || word === "-c" || word === "--cwd") {
        if (word !== "--cwd" && words[i + 1]) configRepo = repoOfConfigPath(words[i + 1]);
        i++;
        continue;
      }
      if (word.startsWith("--config=")) {
        configRepo = repoOfConfigPath(word.slice("--config=".length));
        continue;
      }
      if (word.startsWith("-")) continue;
      return { form: "deno-task", text: `deno task ${word}`, name: word, configRepo };
    }
    return undefined;
  }
  return undefined;
}

/** Every command part in the `## How to test locally` and `## Acceptance criteria` sections. */
export function testCommandParts(body: string): string[] {
  const parts: string[] = [];
  for (const lines of sectionLines(body, SECTION_NAMES)) {
    const { fenced, prose } = splitFences(lines);
    for (const command of [...backtickSpans(prose), ...fenced]) {
      parts.push(...commandParts(command));
    }
  }
  return parts;
}

/** Every command part anywhere in `body`: its backtick spans outside fences and its fenced lines,
 * with shell comment lines dropped. */
export function bodyCommandParts(body: string): string[] {
  const { fenced, prose } = splitFences(body.split(/\r?\n/));
  return [...backtickSpans(prose), ...fenced].flatMap(commandParts);
}

/** Every command part in the backtick spans of `cells`. */
export function cellCommandParts(cells: string[]): string[] {
  return cells.flatMap((cell) => backtickSpans(cell).flatMap(commandParts));
}

/** The text of the `## What this builds` section, where an issue names what it adds. */
function whatThisBuilds(body: string): string {
  return sectionLines(body, ["what this builds"]).map((lines) => lines.join("\n")).join("\n");
}

/** Whether `text` holds `name` as a whole name. A `:`, `_` or `-` beside it counts as part of a
 * longer name only when a letter or digit continues past it, so `apply-all` does not hold
 * `apply`, while a title such as `design:x: compare ...` still holds `design:x`. */
export function holdsName(text: string, name: string): boolean {
  if (!name) return false;
  const isNameChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);
  const joins = (c: string | undefined, beyond: string | undefined) =>
    isNameChar(c) || (c !== undefined && ":_-".includes(c) && isNameChar(beyond));
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    const end = at + name.length;
    if (!joins(text[at - 1], text[at - 2]) && !joins(text[end], text[end + 1])) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Reading the repositories' files
// ---------------------------------------------------------------------------------------------

function splitRepo(repo: string): { owner: string; name: string } {
  const [owner, name] = repo.includes("/") ? repo.split("/", 2) : [REPO_OWNER, repo];
  return { owner, name };
}

function firstLine(detail: string, code: number): string {
  return detail.split("\n")[0] || `gh exited ${code}`;
}

/** Reads `package.json`, `package-lock.json` and `deno.json` from each repository's `dev` branch,
 * once each per check, through read-only `gh api` calls. */
export class RepoFileReader {
  readonly #runGh: CommandRunner;
  readonly #cache = new Map<string, Promise<FileRead>>();
  readonly #branches = new Map<string, Promise<string | null>>();

  constructor(runGh: CommandRunner) {
    this.#runGh = runGh;
  }

  read(repo: string, file: string): Promise<FileRead> {
    const key = `${repo.toLowerCase()}\u0000${file}`;
    let pending = this.#cache.get(key);
    if (!pending) {
      pending = this.#fetch(repo, file);
      this.#cache.set(key, pending);
    }
    return pending;
  }

  /** Null when `owner/name`'s `dev` branch reads, otherwise why it does not. Read once per repo. */
  #devBranch(owner: string, name: string): Promise<string | null> {
    const key = `${owner}/${name}`.toLowerCase();
    let pending = this.#branches.get(key);
    if (!pending) {
      pending = this.#runGh(["api", `repos/${owner}/${name}/branches/dev`, "--jq", ".name"]).then(
        (result) =>
          result.code === 0
            ? null
            : firstLine(`${result.stderr}\n${result.stdout}`.trim(), result.code),
      );
      this.#branches.set(key, pending);
    }
    return pending;
  }

  async #fetch(repo: string, file: string): Promise<FileRead> {
    const { owner, name } = splitRepo(repo);
    const result = await this.#runGh([
      "api",
      `repos/${owner}/${name}/contents/${file}?ref=dev`,
      "-H",
      "Accept: application/vnd.github.raw+json",
    ]);
    if (result.code !== 0) {
      const detail = `${result.stderr}\n${result.stdout}`.trim();
      // GitHub answers 404 for a missing repository or `dev` ref as well as for a missing file,
      // so a 404 means the file is absent only once the repository's `dev` branch reads.
      if (/HTTP 404/.test(detail)) {
        const branch = await this.#devBranch(owner, name);
        if (branch === null) return { kind: "missing" };
        throw new UnreadableFile(name, file, `its dev branch could not be read: ${branch}`);
      }
      throw new UnreadableFile(name, file, firstLine(detail, result.code));
    }
    let json: unknown;
    try {
      json = JSON.parse(result.stdout);
    } catch {
      throw new UnreadableFile(name, file, "not valid JSON");
    }
    if (json === null || typeof json !== "object" || Array.isArray(json)) {
      throw new UnreadableFile(name, file, "not a JSON object");
    }
    return { kind: "ok", json: json as Record<string, unknown> };
  }
}

function keysOf(value: unknown): string[] {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.keys(value)
    : [];
}

/** The commands a lock file's top-level `node_modules/<package>` records install. */
function lockBins(lock: Record<string, unknown>): Set<string> {
  const bins = new Set<string>();
  const packages = lock.packages as Record<string, Record<string, unknown>> | undefined;
  for (const [key, record] of Object.entries(packages ?? {})) {
    const pkg = key.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)$/)?.[1];
    if (!pkg || record === null || typeof record !== "object") continue;
    const bin = record.bin;
    if (typeof bin === "string") bins.add(pkg.replace(/^@[^/]+\//, ""));
    for (const name of keysOf(bin)) bins.add(name);
  }
  return bins;
}

interface Provision {
  /** Whether the repository provides the command, or null when it has no applicable manifest. */
  provided: boolean | null;
  /** The file the answer came from. */
  file: string;
}

async function provides(
  reader: RepoFileReader,
  repo: string,
  command: CheckedCommand,
): Promise<Provision> {
  if (command.form === "deno-task") {
    const deno = await reader.read(repo, "deno.json");
    if (deno.kind === "missing") return { provided: null, file: "deno.json" };
    return { provided: keysOf(deno.json.tasks).includes(command.name), file: "deno.json" };
  }
  const pkg = await reader.read(repo, "package.json");
  if (pkg.kind === "missing") return { provided: null, file: "package.json" };
  // Deno can use package.json solely to override transitive npm dependencies.
  if (
    keysOf(pkg.json.overrides).length > 0 &&
    !["scripts", "dependencies", "devDependencies"].some((key) => Object.hasOwn(pkg.json, key)) &&
    (await reader.read(repo, "package-lock.json")).kind === "missing"
  ) {
    return { provided: null, file: "package.json" };
  }
  if (command.form === "npm-script") {
    return { provided: keysOf(pkg.json.scripts).includes(command.name), file: "package.json" };
  }
  const lock = await reader.read(repo, "package-lock.json");
  if (lock.kind === "ok") {
    return { provided: lockBins(lock.json).has(command.name), file: "package-lock.json" };
  }
  const deps = [...keysOf(pkg.json.dependencies), ...keysOf(pkg.json.devDependencies)];
  return { provided: deps.includes(command.name), file: "package.json" };
}

function describe(command: CheckedCommand): string {
  switch (command.form) {
    case "npm-script":
      return `\`${command.name}\` script`;
    case "npx":
      return `\`${command.name}\` command`;
    case "deno-task":
      return `\`${command.name}\` task`;
  }
}

/** Why `command` fails in `repo`, or null when the repository, or the issue, provides it. */
async function refusalFor(
  reader: RepoFileReader,
  repo: string,
  command: CheckedCommand,
  addedText: string,
): Promise<string | null> {
  if (holdsName(addedText, command.name)) return null;
  const target = command.form === "deno-task" && command.configRepo ? command.configRepo : repo;
  const own = await provides(reader, target, command);
  const repoName = splitRepo(target).name;
  const owner = `${repoName}${repoName.endsWith("s") ? "'" : "'s"}`;
  if (own.provided === true) return null;
  if (own.provided === false) {
    return `\`${command.text}\`: ${owner} \`${own.file}\` on dev has no ${describe(command)}`;
  }
  // The repository has no applicable manifest, so the command runs in another one.
  const read: string[] = [];
  for (const other of ACTIVE_REPOS) {
    if (other.toLowerCase() === repoName.toLowerCase()) continue;
    const answer = await provides(reader, other, command);
    if (answer.provided === null) continue;
    if (answer.provided) return null;
    read.push(`${other}${other.endsWith("s") ? "'" : "'s"} \`${answer.file}\``);
  }
  const file = command.form === "deno-task" ? "deno.json" : "package.json";
  const where = read.length > 0
    ? `no file it read on dev (${read.join(", ")}) has a ${describe(command)}`
    : `no active repository has an applicable \`${file}\``;
  return `\`${command.text}\`: ${repoName} has no applicable \`${file}\`, and ${where}`;
}

const ADVICE =
  "Use a command that repository provides or, when the issue adds it, name it under `## What this builds`.";

/** Checks each command part against `repo`, returning the refusal for the first one that fails. */
async function checkParts(
  parts: string[],
  repo: string,
  addedText: string,
  subject: string,
  reader: RepoFileReader,
): Promise<string | null> {
  for (const part of parts) {
    const command = classifyCommand(part);
    if (!command) continue;
    let refusal: string | null;
    try {
      refusal = await refusalFor(reader, repo, command, addedText);
    } catch (error) {
      if (error instanceof UnreadableFile) {
        return `${subject}: ${error.message}, so its test commands cannot be checked.`;
      }
      throw error;
    }
    if (refusal) {
      return `${subject} names a command its repository does not provide — ${refusal}. ${ADVICE}`;
    }
  }
  return null;
}

/** Whether an issue is checked at all: an Epic and an issue labeled only `Josh` are not. */
export function testCommandsChecked(options: {
  isEpic: boolean;
  hasModelLabel: boolean;
  hasJoshLabel: boolean;
}): boolean {
  if (options.isEpic) return false;
  return !(options.hasJoshLabel && !options.hasModelLabel);
}

export interface IssueTestCommandInput {
  /** The repository the issue is in: `owner/name` or a bare WebJamApps repository name. */
  repo: string;
  title: string;
  body: string;
  /** The issue's current body, for `edit-issue`: commands it already holds word for word pass. */
  previousBody?: string;
  /** Read-only `gh` runner (arguments after `gh`). */
  runGh: CommandRunner;
  /** Shares file reads across several checks in one run; one is made from `runGh` otherwise. */
  reader?: RepoFileReader;
}

/** Checks an issue body's test commands. Returns the refusal message, or null when they pass. */
export function checkIssueTestCommands(input: IssueTestCommandInput): Promise<string | null> {
  const before = new Set(
    input.previousBody === undefined ? [] : testCommandParts(input.previousBody),
  );
  const parts = testCommandParts(input.body).filter((part) => !before.has(part));
  const addedText = `${input.title}\n${whatThisBuilds(input.body)}`;
  const reader = input.reader ?? new RepoFileReader(input.runGh);
  return checkParts(parts, input.repo, addedText, `Issue "${input.title}"`, reader);
}

/** Checks the backtick spans of a plan row's `Closes when` and `Tests` cells. */
export function checkPlanRowTestCommands(input: {
  repo: string;
  rowTitle: string;
  rowNumber: number;
  cells: string[];
  runGh: CommandRunner;
  reader?: RepoFileReader;
}): Promise<string | null> {
  return checkParts(
    cellCommandParts(input.cells),
    input.repo,
    input.rowTitle,
    `Row ${input.rowNumber} ("${input.rowTitle}")`,
    input.reader ?? new RepoFileReader(input.runGh),
  );
}
