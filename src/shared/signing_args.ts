/**
 * How each command that signs work reads its own arguments.
 *
 * The commands import these parsers, and so does `claude_sonnet_author.ts`, which asks what a
 * recorded command really read. They stay out of the command scripts because those run on a
 * top-level `await`: importing one from inside its own signature check would wait forever.
 */
import { parseArgs } from "@std/cli/parse-args";

export interface ReviewArgs {
  repo?: string;
  pr?: number;
  bodyFile?: string;
  dryRun: boolean;
  headSha?: string;
  directorRun?: string;
  directorHandoff?: string;
  /**
   * True when `--head-sha` was supplied on the command line at all, regardless
   * of its value. Distinguishes "flag omitted" (headSha undefined, a
   * legitimate opt-out — see web-jam-tools#825) from "flag supplied with an
   * empty value" (a caller bug: the skill always passes this flag now, so an
   * empty value means the upstream SHA-capture command failed). `headSha`
   * alone can't tell those apart, since both leave it falsy.
   */
  headShaFlagPresent: boolean;
}

export function parseReviewArgs(args: string[]): ReviewArgs {
  const opts: ReviewArgs = { dryRun: false, headShaFlagPresent: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--repo") opts.repo = args[++i];
    else if (arg === "--pr") opts.pr = Number(args[++i]);
    else if (arg === "--body-file") opts.bodyFile = args[++i];
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--director-run") opts.directorRun = args[++i];
    else if (arg === "--director-handoff") opts.directorHandoff = args[++i];
    else if (arg === "--head-sha") {
      opts.headShaFlagPresent = true;
      opts.headSha = args[++i];
    }
  }
  return opts;
}

export interface CommentArgs {
  repo?: string;
  pr?: number;
  bodyFile?: string;
  /** The checkout whose commits a fix comment describes, as evidence of who made them. */
  workDir?: string;
  dryRun: boolean;
}

export function parseCommentArgs(args: string[]): CommentArgs {
  const opts: CommentArgs = { dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--repo") opts.repo = args[++i];
    else if (arg === "--pr") opts.pr = Number(args[++i]);
    else if (arg === "--body-file") opts.bodyFile = args[++i];
    else if (arg === "--work-dir") opts.workDir = args[++i];
    else if (arg === "--dry-run") opts.dryRun = true;
  }
  return opts;
}

export interface EditIssueArgs {
  repo?: string;
  issue?: number;
  dryRun: boolean;
  author?: string;
  priority?: string;
  priorityError?: string;
  type?: string;
  typeError?: string;
  parent?: string;
  parentError?: string;
  replaceParent: boolean;
  replaceParentError?: string;
  removeParent: boolean;
  removeParentError?: string;
  rest: string[];
}

function consumeFlagValue(
  args: string[],
  index: number,
  flag: string,
): { matched: boolean; value?: string; nextIndex: number } {
  const arg = args[index];
  if (arg === flag) return { matched: true, value: args[index + 1] ?? "", nextIndex: index + 1 };
  if (arg.startsWith(`${flag}=`)) {
    return { matched: true, value: arg.slice(flag.length + 1), nextIndex: index };
  }
  return { matched: false, nextIndex: index };
}

export function parseEditIssueArgs(args: string[]): EditIssueArgs {
  const opts: EditIssueArgs = {
    dryRun: false,
    replaceParent: false,
    removeParent: false,
    rest: [],
  };
  const bodyValues = new Set(
    findBodyFlags(args).filter((flag) => flag.span === 2)
      .map((flag) => flag.index + 1),
  );
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--repo") opts.repo = args[++i];
    else if (arg === "--issue") opts.issue = Number(args[++i]);
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (!bodyValues.has(i) && (arg === "--priority" || arg.startsWith("--priority="))) {
      const parsed = consumeFlagValue(args, i, "--priority");
      i = parsed.nextIndex;
      if (opts.priority !== undefined) opts.priorityError = "--priority is given more than once.";
      else opts.priority = parsed.value;
    } else if (!bodyValues.has(i) && (arg === "--type" || arg.startsWith("--type="))) {
      const parsed = consumeFlagValue(args, i, "--type");
      i = parsed.nextIndex;
      if (opts.type !== undefined) opts.typeError = "--type is given more than once.";
      else opts.type = parsed.value;
    } else if (!bodyValues.has(i) && (arg === "--parent" || arg.startsWith("--parent="))) {
      const parsed = consumeFlagValue(args, i, "--parent");
      i = parsed.nextIndex;
      if (opts.parent !== undefined) opts.parentError = "--parent is given more than once.";
      else opts.parent = parsed.value;
    } else if (
      !bodyValues.has(i) && (arg === "--replace-parent" || arg.startsWith("--replace-parent="))
    ) {
      if (arg.startsWith("--replace-parent=")) {
        opts.replaceParentError = "--replace-parent takes no value.";
      } else if (opts.replaceParent) {
        opts.replaceParentError = "--replace-parent is given more than once.";
      } else {
        opts.replaceParent = true;
      }
    } else if (
      !bodyValues.has(i) && (arg === "--remove-parent" || arg.startsWith("--remove-parent="))
    ) {
      if (arg.startsWith("--remove-parent=")) {
        opts.removeParentError = "--remove-parent takes no value.";
      } else if (opts.removeParent) {
        opts.removeParentError = "--remove-parent is given more than once.";
      } else {
        opts.removeParent = true;
      }
    } else if (arg === "--author") opts.author = args[++i] ?? "";
    else if (arg.startsWith("--author=")) opts.author = arg.slice("--author=".length);
    else opts.rest.push(arg);
  }
  return opts;
}

export interface BodyFlag {
  kind: "text" | "file";
  /** Position of the flag in the argument list. */
  index: number;
  /** How many arguments the flag and its value take up (1 or 2). */
  span: number;
  /** The body text or the file path; undefined when the flag is last with no value. */
  value: string | undefined;
}

/**
 * Every body-replacing flag in `rest`, in every form `gh issue edit` accepts:
 * `--body <t>`, `--body=<t>`, `-b <t>`, `-b=<t>`, `-b<t>`, and the same five
 * for `--body-file` / `-F`. A value that follows a spaced flag is skipped, so
 * a body whose text is itself `-b` is not read as a second flag.
 */
export function findBodyFlags(rest: string[]): BodyFlag[] {
  const found: BodyFlag[] = [];
  const attached = (arg: string, short: string) =>
    arg.startsWith(`${short}=`) ? arg.slice(short.length + 1) : arg.slice(short.length);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--body" || arg === "-b") {
      found.push({ kind: "text", index: i, span: 2, value: rest[i + 1] });
      i++;
    } else if (arg === "--body-file" || arg === "-F") {
      found.push({ kind: "file", index: i, span: 2, value: rest[i + 1] });
      i++;
    } else if (arg.startsWith("--body=")) {
      found.push({ kind: "text", index: i, span: 1, value: arg.slice("--body=".length) });
    } else if (arg.startsWith("--body-file=")) {
      found.push({ kind: "file", index: i, span: 1, value: arg.slice("--body-file=".length) });
    } else if (arg.startsWith("-b") && !arg.startsWith("--")) {
      found.push({ kind: "text", index: i, span: 1, value: attached(arg, "-b") });
    } else if (arg.startsWith("-F") && !arg.startsWith("--")) {
      found.push({ kind: "file", index: i, span: 1, value: attached(arg, "-F") });
    }
  }
  return found;
}

/** The flags `push` accepts once the refusals that protect a branch have passed. */
export function parsePushFlags(
  args: string[],
): { forceWithLease: boolean; fixComment?: string; refusal?: { rule: string; reason: string } } {
  let forceWithLease = false;
  let fixComment: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--force-with-lease" && !forceWithLease) {
      forceWithLease = true;
    } else if (args[i] === "--fix-comment" && fixComment === undefined) {
      const file = args[++i];
      if (!file?.trim() || file.startsWith("-")) {
        return {
          forceWithLease,
          refusal: { rule: "missing-fix-comment", reason: "--fix-comment needs a file" },
        };
      }
      fixComment = file;
    } else {
      return {
        forceWithLease,
        refusal: {
          rule: "unaccepted-arguments",
          reason:
            "deno task push accepts --force-with-lease and, inside a fix run, --fix-comment <file>",
        },
      };
    }
  }
  return { forceWithLease, fixComment };
}

/** Take `push`'s leading `--repo-dir <path>`; `repoDir` is null when its folder is missing. */
export function takeRepoDir(
  given: string[],
): { repoDir: string | null | undefined; args: string[] } {
  if (given[0] !== "--repo-dir") return { repoDir: undefined, args: [...given] };
  const [, dir, ...args] = given;
  return { repoDir: !dir || dir.startsWith("--") ? null : dir, args };
}

export const parseFilePlanFlags = (args: string[]) =>
  parseArgs(args, {
    boolean: ["dry-run", "help"],
    string: ["plan", "plan-doc", "plan_doc", "author"],
    alias: { h: "help", d: "dry-run", p: "plan" },
    default: { "dry-run": false, help: false },
  });

/** The plan file: `--plan`, or else the first argument. */
export const filePlanPath = (flags: ReturnType<typeof parseFilePlanFlags>): string =>
  flags.plan || (flags._.length > 0 ? String(flags._[0]) : "");

const DRAFT_PR_SWITCHES = ["--local-step", "--part-of", "--no-close", "--dry-run", "--update"];
const DRAFT_PR_VALUES = [
  "--author",
  "--base",
  "--issue",
  "--title",
  "--summary",
  "--test-plan",
  "--test-evidence",
  "--screenshots",
  "--summary-file",
  "--test-plan-file",
  "--test-evidence-file",
  "--no-close-reason",
  "--no-close-reason-file",
];

/** The author `create-draft-pr.sh` signs as, or undefined when these arguments make it stop. */
export function draftPrAuthor(args: string[]): string | undefined {
  let author: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (DRAFT_PR_VALUES.includes(args[i])) {
      if (i + 1 >= args.length) return undefined;
      if (args[i++] === "--author") author = args[i];
    } else if (args[i] === "--closes") {
      if (i + 1 < args.length && !args[i + 1].startsWith("--")) i++;
    } else if (!DRAFT_PR_SWITCHES.includes(args[i])) return undefined;
  }
  return author;
}

const AGY_TASK_SWITCHES = [
  "--headless",
  "-H",
  "--director-turn",
  "--setup-only",
  "--dry-run",
  "--land",
  "--no-land",
];

/** The author `handle-agy-tasks.sh` signs as, which it does only for `--setup-only`. */
export function agySetupAuthor(args: string[]): string | undefined {
  let author: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const [flag, ...joined] = args[i].split("=");
    if (flag === "--author" || flag === "--repo") {
      const value = joined.length ? joined.join("=") : args[++i];
      if (!value || value.startsWith("-")) return undefined;
      if (flag === "--author") author = value;
    } else if (args[i].startsWith("-") && !AGY_TASK_SWITCHES.includes(args[i])) return undefined;
  }
  return args.includes("--setup-only") ? author : undefined;
}
