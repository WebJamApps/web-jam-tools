/** A single reader for gh-api-guard and the merge guard. Never run the supplied command. */
import {
  ASSIGN_RE,
  MAX_WRAPPER_RECURSION_DEPTH,
  resolveThroughWrappers,
  splitOnOperators,
  splitShellTokens,
  stripHeredocs,
} from "./normalize_command.ts";

export type GhApiDecision = "allow" | "ask" | "deny";
export type LinkCommand = "block-issue" | "unblock-issue";
export interface GhApiVerdict {
  decision: GhApiDecision;
  link?: LinkCommand;
  reason?: "unreadable" | "wrapped";
}

const DEPENDENCY_PATH = /(^|\/)repos\/[^/]+\/[^/]+\/issues\/[^/]+\/dependencies(\/|\?|$)/;
const CONTROL_WORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!"]);
const SWITCHES = new Set([
  "--include",
  "-i",
  "--paginate",
  "--slurp",
  "--silent",
  "--verbose",
  "--help",
  "-h",
]);
const VALUES = new Set([
  "--jq",
  "-q",
  "--template",
  "-t",
  "--header",
  "-H",
  "--preview",
  "-p",
  "--hostname",
  "--cache",
]);
const FIELDS = new Set(["--field", "-F", "--raw-field", "-f", "--input"]);

export interface GhApiCall {
  endpoint: string;
  methods: string[];
  args: string[];
  /** Argument positions containing unknown shell output, for lookup consumers. */
  dynamic: number[];
  redirected: boolean;
  change: boolean;
  unreadable: boolean;
}

// Preserve shell syntax that would otherwise be lost on quote removal. Markers never
// come from the submitted text. A substitution's commands are checked independently.
const DYNAMIC = "\u0001";
const REDIRECT = "\u0002";
const OPEN = "\u0003";
const CLOSE = "\u0004";

function substitutionEnd(text: string, start: number): number {
  const tick = text[start] === "`";
  let depth = 1;
  let quote = "";
  for (let i = start + (tick ? 1 : 2); i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && quote !== "'") i++;
    else if (tick && ch === "`") return i;
    else if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  throw new Error("Unterminated substitution");
}

function prepareShell(text: string) {
  let out = "";
  let quote = "";
  let plain = true;
  const nested: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && quote !== "'") {
      out += ch + (text[++i] ?? "");
      continue;
    }
    if (quote !== "'" && (ch === "`" || text.startsWith("$(", i))) {
      const end = substitutionEnd(text, i);
      nested.push(text.slice(i + (ch === "`" ? 1 : 2), end));
      out += DYNAMIC;
      plain = false;
      i = end;
      continue;
    }
    if (quote !== "'" && ch === "$" && text[i + 1] !== "'") {
      out += DYNAMIC;
      plain = false;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      const end = text.indexOf("\n", i);
      if (end === -1) break;
      i = end - 1;
      continue;
    } else if (ch === "<" || ch === ">" || text.startsWith("&>", i)) {
      const op = text.slice(i).match(/^(?:&>>?|<<<|<<-?|<>|>>|>\||[<>]&?)/)![0];
      // An adjacent file descriptor belongs to the redirection, not to argv.
      out = out.replace(/(^|[\s;&|])\d+$/, "$1") + " " + REDIRECT + " ";
      plain = false;
      i += op.length - 1;
      continue;
    } else if (ch === "{" && text[i + 1] && !/\s/.test(text[i + 1])) {
      // Keep gh placeholders and xargs replacement strings in the same shell word.
      out += OPEN;
      if (!/^\{(owner|repo|branch)\}/.test(text.slice(i))) plain = false;
      continue;
    } else if (ch === "}" && i && !/[\s;]/.test(text[i - 1])) {
      out += CLOSE;
      continue;
    } else if (/[;&|()*?\[\]\n]/.test(ch)) plain = false;
    out += ch;
  }
  return { out, nested, plain };
}

function restoreBraces(word: string): string {
  return word.replaceAll(OPEN, "{").replaceAll(CLOSE, "}");
}

function unmark(word: string): string {
  return restoreBraces(word).replaceAll(DYNAMIC, "$");
}

/** Consume each option's value immediately. It can look exactly like another option. */
function readOptions(words: string[], redirected: boolean): GhApiCall {
  const args = words.map(unmark);
  const dynamic = words.flatMap((word, index) => word.includes(DYNAMIC) ? [index] : []);
  const call: GhApiCall = {
    args,
    redirected,
    dynamic,
    methods: [],
    endpoint: "",
    change: false,
    unreadable: false,
  };
  let options = true;
  let help = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (words[i].startsWith(DYNAMIC)) call.unreadable = true;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (!options || !arg.startsWith("-") || arg === "-") {
      if (!arg || call.endpoint) call.unreadable = true;
      else call.endpoint = arg;
      if (arg === "graphql") call.change = true;
      continue;
    }
    const long = arg.startsWith("--");
    const equal = arg.indexOf("=");
    for (let j = 1; j < arg.length; j++) {
      const name = long ? (equal < 0 ? arg : arg.slice(0, equal)) : "-" + arg[j];
      if (SWITCHES.has(name)) {
        if (name === "--help" || name === "-h") help = true;
        if (long) break;
        continue;
      }
      const method = name === "-X" || name === "--method";
      if (!method && !FIELDS.has(name) && !VALUES.has(name)) {
        call.change = true;
        if (long) break;
        continue;
      }
      const attached = long ? equal >= 0 : j + 1 < arg.length;
      const suffix = long ? arg.slice(equal) : arg.slice(j + 1);
      const value = attached ? suffix.replace(/^=/, "") : args[++i];
      if (value === undefined) call.unreadable = true;
      if (FIELDS.has(name)) call.change = true;
      if (method) {
        const verb = value?.toUpperCase();
        if (!verb || dynamic.includes(i)) call.unreadable = true;
        if (verb) call.methods.push(verb);
        if (verb !== "GET" && verb !== "HEAD") call.change = true;
      }
      break;
    }
  }
  if (!help && !call.endpoint) call.unreadable = true;
  return call;
}

// A replacement can occur inside a known address or value. Without a replacement
// string, xargs can append any number of words, including additional options.
function readWrappedCall(prefix: string[], args: string[], redirected: boolean): GhApiCall {
  const xargs = prefix.findIndex((word) => /(^|\/)xargs$/.test(word));
  if (xargs < 0) return readOptions(args, redirected);

  const flags = prefix.slice(xargs + 1).map(restoreBraces);
  const replace = flags.findIndex((word) => word.startsWith("-I") || word.startsWith("--replace"));
  const flag = flags[replace];
  const marker = flag === "-I" ? flags[replace + 1] : flag?.replace(/^(?:-I|--replace=?)/, "");
  if (!marker) return { ...readOptions(args, redirected), unreadable: true };
  return readOptions(
    args.map((word) => restoreBraces(word).replaceAll(marker, DYNAMIC)),
    redirected,
  );
}

function scanCalls(command: string, depth: number, calls: GhApiCall[]): boolean {
  if (depth > MAX_WRAPPER_RECURSION_DEPTH) throw new Error("Wrapper recursion limit");
  const { out, nested, plain } = prepareShell(stripHeredocs(command));
  const { segments, unterminated } = splitOnOperators(out);
  if (unterminated) throw new Error("Unterminated shell syntax");
  for (const sub of nested) scanCalls(sub, depth + 1, calls);
  for (const segment of segments) {
    const words = splitShellTokens(segment);
    const redirected = words.includes(REDIRECT);
    const tokens = words.filter((word, i) => word !== REDIRECT && words[i - 1] !== REDIRECT);
    while (CONTROL_WORDS.has(tokens[0])) tokens.shift();
    const resolved = resolveThroughWrappers(tokens);
    if (resolved.kind === "cap-exceeded") throw new Error("Wrapper iteration limit");
    if (resolved.kind === "nested") {
      scanCalls(unmark(resolved.command), depth + 1, calls);
      continue;
    }
    const argv = resolved.argv;
    let i = 0;
    while (ASSIGN_RE.test(argv[i] ?? "")) i++;
    const program = argv[i]?.split("/").pop();
    if (program === "gh") {
      if (argv[i + 1] !== "api") continue;
      const prefix = tokens.slice(0, tokens.length - argv.length);
      calls.push(readWrappedCall(prefix, argv.slice(i + 2), redirected));
    } else if (!["echo", "printf"].includes(program ?? "")) {
      // Retain the conservative check for commands carried by unresolved wrappers.
      const pos = tokens.findIndex((word, j) => /(^|\/)gh$/.test(word) && tokens[j + 1] === "api");
      if (pos >= 0) calls.push(readOptions(tokens.slice(pos + 2), redirected));
      else {
        for (const word of tokens) {
          if (/\bgh\s+api\b/.test(word)) scanCalls(unmark(word), depth + 1, calls);
        }
      }
    }
  }
  return plain && segments.length === 1 &&
    /^(?:(?:env|command) +gh|gh|\/usr\/bin\/gh) +api(?: |$)/.test(command);
}

function inspect(command: string) {
  const calls: GhApiCall[] = [];
  try {
    if ([OPEN, CLOSE, DYNAMIC, REDIRECT].some((marker) => command.includes(marker))) {
      throw new Error("Reserved shell marker");
    }
    const plain = scanCalls(command, 0, calls);
    return { calls, plain, malformed: false };
  } catch {
    return { calls, plain: false, malformed: /\bgh\b[\s\S]*\bapi\b/.test(command) };
  }
}

export function readGhApiCalls(command: string): GhApiCall[] {
  return inspect(command).calls;
}

export function ghApiVerdict(command: string, surface = ""): GhApiVerdict {
  const { calls, plain, malformed } = inspect(command);
  for (const call of calls) {
    if (call.change && DEPENDENCY_PATH.test(call.endpoint)) {
      return {
        decision: "deny",
        link: call.methods.includes("DELETE") ? "unblock-issue" : "block-issue",
      };
    }
  }
  if (malformed || calls.some((call) => call.unreadable)) {
    return { decision: "deny", reason: "unreadable" };
  }
  if (calls.some((call) => call.methods.includes("DELETE"))) return { decision: "deny" };
  if (!calls.some((call) => call.change)) return { decision: "allow" };
  if (surface === "codex" && (!plain || calls.length !== 1)) {
    return { decision: "deny", reason: "wrapped" };
  }
  return { decision: "ask" };
}

export function checkGhApi(command: string): GhApiDecision {
  return ghApiVerdict(command).decision;
}

const LINK_USAGE: Record<LinkCommand, string> = {
  "block-issue":
    "add a blocked-by link with: deno task block-issue --repo <owner/repo> --issue <n> --blocker <m>",
  "unblock-issue":
    "remove a blocked-by link with: deno task unblock-issue --repo <owner/repo> --issue <n> --blocker <m>",
};

if (import.meta.main) {
  const payload = JSON.parse(await new Response(Deno.stdin.readable).text());
  const command: unknown = payload?.tool_input?.command ?? payload?.toolCall?.args?.CommandLine;
  if (command !== undefined && typeof command !== "string") throw new Error("Invalid command");
  const { decision, link, reason } = ghApiVerdict(command ?? "", Deno.env.get("WJT_SURFACE"));
  if (reason) {
    console.error(
      reason === "wrapped"
        ? "BLOCKED (gh api guard): Look up any values first. Run the change by itself as one plain gh api command so Codex asks for approval."
        : "BLOCKED (gh api guard): Write the address and every option out in a plain gh api command.",
    );
    Deno.exit(2);
  }
  if (link) {
    console.error(
      "BLOCKED (gh api guard): a raw gh api write to an issue's dependency path is refused.",
    );
    console.error(`Instead, ${LINK_USAGE[link]}`);
    console.error("It prints the command that undoes the change.");
    Deno.exit(2);
  }
  if (decision === "deny") {
    console.error("BLOCKED (gh api guard): gh api DELETE is denied (irreversible state change).");
    console.error(
      "This is Josh's decision to make — propose the command and let Josh run it manually.",
    );
    Deno.exit(2);
  }
  // Codex's own prompt rule handles write consent (web-jam-tools#1140).
  if (decision === "ask" && Deno.env.get("WJT_SURFACE") !== "codex") {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: "gh api state-changing command requires user confirmation",
      },
    }));
  }
}
