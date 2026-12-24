// src/design-issue/cli.ts
// Multi-command CLI for design-issue tooling:
// - deno task design:gate1 <doc.md> (web-jam-tools#741)
// - deno task design:gate1-adopt <doc.md> --reply <text> (web-jam-tools#1229)
// - deno task design:lint-doc <doc.md> (web-jam-tools#742)
// - deno task design:lint-runbook <runbook.md> (web-jam-tools#743)
// - deno task design:candidates (web-jam-tools#745)
// - deno task design:stale-bodies <doc.md> --issues <list> (web-jam-tools#746)
// - deno task design:lint-plan <plan.md> --design-doc <doc.md> (web-jam-tools#796, #1156)
// - deno task design:file-plan <plan.json> (web-jam-tools#748)
// - deno task design:verify-citations <doc.md> (web-jam-tools#1025)
// - deno task design:check-copies (web-jam-tools#1813)

import * as path from "@std/path";
import { parseArgs } from "@std/cli/parse-args";
import { runCandidatesCli } from "./candidates.ts";
import { runCheckCopiesCli } from "./check_copies.ts";
import {
  type DesignRunRecord,
  formatDesignRunStarted,
  loadDesignRun,
  runDesignRunCli,
  startDesignRun,
} from "./design_run.ts";
import { runFilePlanCli } from "./file_plan.ts";
import { physicalRoot } from "./skill_design.ts";
import {
  DesignDocResolutionRefusal,
  expandHome,
  formatCanonicalDesignDocResolution,
  type Gate1Options,
  resolveCanonicalDesignDoc,
  type ResolveCanonicalDesignDocOptions,
  resolveDesignDocsRoot,
  runGate1,
} from "./gate1.ts";
import {
  adoptGate1Record,
  approveGate1Record,
  formatGate1Status,
  getGate1Status,
  recordSweepNote,
  syncApprovedCopyOnMatch,
  type SyncApprovedCopyResult,
} from "./gate1_record.ts";
import { formatApprovalDateLabel } from "../../scripts/render_design_doc.ts";
import { verifyReplyTypedByJosh } from "./gate1_reply.ts";
import { runLintDocCli } from "./lint_doc.ts";
import { runLintPlanCli } from "./lint_plan.ts";
import { runLintRunbookCli } from "./lint_runbook.ts";
import { runRenameDocCli } from "./rename_doc.ts";
import { runStaleBodiesCli } from "./stale_bodies.ts";
import { runVerifyCitationsCli } from "./verify_citations.ts";

export {
  runCandidatesCli,
  runCheckCopiesCli,
  runFilePlanCli,
  runLintDocCli,
  runLintPlanCli,
  runLintRunbookCli,
  runStaleBodiesCli,
  runVerifyCitationsCli,
};

export type Gate1CliOptions = Partial<Gate1Options> & {
  log?: (msg: string) => void;
  errorLog?: (msg: string) => void;
};

export async function runGate1Cli(
  args: string[],
  options?: Gate1CliOptions,
): Promise<number> {
  const log = options?.log ?? console.log;
  const errorLog = options?.errorLog ?? console.error;
  const flags = parseArgs(args, {
    boolean: ["no-open", "help"],
    string: ["doc", "screenshot-path", "state-dir", "changed", "dropbox-dir"],
    collect: ["changed"],
    alias: {
      h: "help",
    },
    default: {
      "no-open": false,
      help: false,
    },
  });

  if (flags.help) {
    log(`Usage: deno task design:gate1 <doc.md> [options]

Renders a markdown design document to HTML, verifies layout via headless screenshot,
and opens the rendered HTML in Google Chrome on the active display.

Arguments:
  <doc.md>                  Path to design document markdown file

Options:
  --doc <path>              Explicit design document path
  --changed <term>          Changed ruling term to check across other design docs (repeatable)
  --dropbox-dir <path>      Override the design-documents root (also DESIGN_DOCS_ROOT)
  --screenshot-path <path>  Override output screenshot file path
  --no-open                 Skip launching Google Chrome
  --state-dir <path>        Override Gate 1 state directory
  -h, --help                Show this help message
`);
    return 0;
  }

  const docPath = flags.doc || (flags._.length > 0 ? String(flags._[0]) : "") ||
    options?.docPath || "";
  if (!docPath) {
    errorLog("Error: Missing required design document path.");
    errorLog("Usage: deno task design:gate1 <doc.md>");
    return 1;
  }

  const rawChanged = flags.changed as string[] | undefined;
  const changedTerms = rawChanged !== undefined ? rawChanged.map(String) : options?.changedTerms;

  try {
    const result = await runGate1({
      docPath,
      screenshotPath: flags["screenshot-path"] || options?.screenshotPath,
      noOpen: flags["no-open"] || options?.noOpen,
      screenshotImpl: options?.screenshotImpl,
      openBrowserImpl: options?.openBrowserImpl,
      display: options?.display,
      stateDir: flags["state-dir"] || options?.stateDir,
      dropboxDir: flags["dropbox-dir"] ? String(flags["dropbox-dir"]) : options?.dropboxDir,
      changedTerms,
      nowImpl: options?.nowImpl,
      readOtherDesignDocImpl: options?.readOtherDesignDocImpl,
      verifyCitationsImpl: options?.verifyCitationsImpl,
    });

    log(`[design:gate1] Rendered HTML: ${result.htmlPath}`);
    log(
      `[design:gate1] Headless screenshot verified: ${result.screenshotPath} (${result.screenshotSizeBytes} bytes)`,
    );
    if (result.opened) {
      log(`[design:gate1] Opened ${result.htmlPath} in Google Chrome`);
    }
    if (result.recordPath) {
      log(`[design:gate1] Gate 1 record opened: ${result.recordPath}`);
    }
    if (result.otherDesignSweep) {
      log(
        `[design:gate1] Checked other designs for ${
          result.otherDesignSweep.terms.map((t) => `"${t}"`).join(", ")
        }: ${result.otherDesignSweep.entries.length} hit(s)/note(s) settled`,
      );
    }
    const rows = result.premiseRows;
    const source = rows.carried
      ? ` (from ${rows.source ?? "approval/adoption"} ${rows.sourceDate ?? "date unavailable"})`
      : "";
    log(
      `[design:gate1] Premise rows: ${rows.fresh} fresh, ${rows.carried} carried${source}`,
    );
    if (result.revisionBaseline?.status === "compared") {
      const count = result.revisionBaseline.changeCount ?? 0;
      const changeWord = count === 1 ? "change" : "changes";
      const dateSuffix = result.revisionBaseline.approvedDate
        ? ` against ${result.revisionBaseline.approvedDate} baseline`
        : "";
      log(
        `[design:gate1] Revision highlights: ${count} ${changeWord} highlighted in yellow${dateSuffix}`,
      );
    } else if (result.revisionBaseline?.status === "missing") {
      const lastApprovedPart = result.revisionBaseline.approvedDate
        ? ` (last approved ${result.revisionBaseline.approvedDate})`
        : "";
      log(
        `[design:gate1] WARNING: no .approved.md baseline found for previously approved document${lastApprovedPart} — rendering without yellow highlights.`,
      );
    }
    return 0;
  } catch (err) {
    errorLog(`[design:gate1] Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export interface Gate1ApproveCliOptions {
  docPath?: string;
  reply?: string;
  replyFile?: string;
  stateDir?: string;
  /** Environment lookup for the session-transcript check; tests point it at fixtures. */
  env?: (name: string) => string | undefined;
  log?: (msg: string) => void;
  errorLog?: (msg: string) => void;
}

/**
 * The session whose transcript holds Josh's reply: --session-id, else this session's own id from
 * the tool that is running the command (web-jam-tools#1412).
 */
export function sessionIdFor(
  flag: unknown,
  env: (name: string) => string | undefined,
): string {
  if (typeof flag === "string" && flag.trim()) return flag.trim();
  return env("CODEX_THREAD_ID") || env("AGY_CONVERSATION_ID") ||
    env("CLAUDE_CODE_SESSION_ID") || "";
}

export async function runGate1ApproveCli(
  args: string[],
  options?: Gate1ApproveCliOptions,
): Promise<number> {
  const log = options?.log ?? console.log;
  const errorLog = options?.errorLog ?? console.error;

  const flags = parseArgs(args, {
    boolean: ["help"],
    string: ["doc", "reply", "reply-file", "state-dir", "session-id"],
    alias: {
      h: "help",
    },
    default: {
      help: false,
    },
  });

  if (flags.help) {
    log(`Usage: deno task design:gate1-approve <doc.md> [options]

Records Gate 1 approval for a design document against its content fingerprint.

Arguments:
  <doc.md>              Path to design document markdown file

Options:
  --reply <text>        Verbatim text of the approving reply
  --reply-file <path>   Path to file containing verbatim text of the approving reply
  --session-id <id>     The session Josh replied in (defaults to this session's own id). The reply
                        is recorded only when it appears word for word in one of Josh's own turns
                        of that session after the latest design:gate1 presentation.
  --doc <path>          Explicit design document path
  --state-dir <path>    Override Gate 1 state directory
  -h, --help            Show this help message
`);
    return 0;
  }

  const docPath = flags.doc || (flags._.length > 0 ? String(flags._[0]) : "") ||
    options?.docPath || "";
  if (!docPath) {
    errorLog("Error: Missing required design document path.");
    errorLog(
      "Usage: deno task design:gate1-approve <doc.md> --reply <text> (or --reply-file <path>)",
    );
    return 1;
  }

  let reply = "";
  if (flags["reply-file"] || options?.replyFile) {
    const replyFilePath = path.resolve(
      expandHome(String(flags["reply-file"] || options?.replyFile)),
    );
    try {
      reply = await Deno.readTextFile(replyFilePath);
    } catch (err) {
      errorLog(
        `[design:gate1-approve] Error: Cannot read reply file at ${replyFilePath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return 1;
    }
  } else if (flags.reply !== undefined) {
    reply = String(flags.reply);
  } else if (options?.reply !== undefined) {
    reply = options.reply;
  } else {
    errorLog("Error: Missing required --reply or --reply-file argument.");
    errorLog(
      "Usage: deno task design:gate1-approve <doc.md> --reply <text> (or --reply-file <path>)",
    );
    return 1;
  }

  const stateDir = flags["state-dir"] || options?.stateDir;

  try {
    const env = options?.env ?? ((name: string) => Deno.env.get(name));
    const sessionId = sessionIdFor(flags["session-id"], env);
    // Trim once, so the text checked against the transcript is exactly the text stored.
    reply = reply.trim();
    const result = await approveGate1Record(docPath, reply, {
      stateDir,
      verifyReply: (presentedAt) =>
        verifyReplyTypedByJosh({ sessionId, reply, after: presentedAt, env }),
    });
    log(`[design:gate1-approve] Gate 1 approved for ${result.record.docPath}`);
    log(`[design:gate1-approve] Recorded reply: "${result.record.reply}"`);
    log(`[design:gate1-approve] Fingerprint: ${result.record.approvedFingerprint}`);
    if (result.copyWarning) {
      errorLog(`[design:gate1-approve] Warning: the approval is saved. ${result.copyWarning}`);
    }
    return 0;
  } catch (err) {
    errorLog(`[design:gate1-approve] Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export interface Gate1AdoptCliOptions {
  stateDir?: string;
  /** Environment lookup for the session-transcript check; tests point it at fixtures. */
  env?: (name: string) => string | undefined;
  log?: (msg: string) => void;
  errorLog?: (msg: string) => void;
}

export async function runGate1AdoptCli(
  args: string[],
  options?: Gate1AdoptCliOptions,
): Promise<number> {
  const log = options?.log ?? console.log;
  const errorLog = options?.errorLog ?? console.error;
  const flags = parseArgs(args, {
    boolean: ["help"],
    string: ["doc", "reply", "reply-file", "state-dir", "session-id"],
    alias: { h: "help" },
    default: { help: false },
  });

  if (flags.help) {
    log(`Usage: deno task design:gate1-adopt <doc.md> --reply <text> [options]

Stores a design document's current premise rows, with the dates they already carry, in its
Gate 1 record, for a document Josh approved before premise rows were kept. Records Josh's reply
verbatim. Does NOT approve Gate 1. Refuses when the record already holds premise rows, on an
empty reply, on a missing or malformed premises table or Proved date, or when the record or
document cannot be read, or when the reply is not text Josh typed in that session.

Options:
  --reply <text>        Josh's reply, verbatim
  --reply-file <path>   Path to a file containing Josh's reply
  --session-id <id>     The session Josh replied in (defaults to this session's own id). The reply
                        is recorded only when it appears word for word in one of Josh's own turns
                        of that session.
  --doc <path>          Explicit design document path
  --state-dir <path>    Override Gate 1 state directory
  -h, --help            Show this help message
`);
    return 0;
  }

  const usage =
    "Usage: deno task design:gate1-adopt <doc.md> --reply <text> (or --reply-file <path>)";
  const docPath = flags.doc || (flags._.length > 0 ? String(flags._[0]) : "");
  if (!docPath) {
    errorLog("Error: Missing required design document path.");
    errorLog(usage);
    return 1;
  }

  let reply: string;
  if (flags["reply-file"]) {
    const replyFilePath = path.resolve(expandHome(String(flags["reply-file"])));
    try {
      reply = await Deno.readTextFile(replyFilePath);
    } catch (err) {
      errorLog(
        `[design:gate1-adopt] Error: Cannot read reply file at ${replyFilePath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return 1;
    }
  } else if (flags.reply !== undefined) {
    reply = String(flags.reply);
  } else {
    errorLog("Error: Missing required --reply or --reply-file argument.");
    errorLog(usage);
    return 1;
  }

  try {
    const env = options?.env ?? ((name: string) => Deno.env.get(name));
    const sessionId = sessionIdFor(flags["session-id"], env);
    // Trim once, so the text checked against the transcript is exactly the text stored.
    reply = reply.trim();
    const result = await adoptGate1Record(docPath, reply, {
      stateDir: flags["state-dir"] || options?.stateDir,
      verifyReply: () => verifyReplyTypedByJosh({ sessionId, reply, env }),
    });
    log(
      `[design:gate1-adopt] Adopted ${
        result.record.premiseRows?.length ?? 0
      } premise row(s) for ${result.record.docPath}`,
    );
    log(`[design:gate1-adopt] Recorded reply: "${result.record.premiseRowsAdoptionReply}"`);
    log(`[design:gate1-adopt] Record: ${result.recordPath}`);
    return 0;
  } catch (err) {
    errorLog(`[design:gate1-adopt] Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export interface Gate1StatusCliOptions {
  docPath?: string;
  stateDir?: string;
  json?: boolean;
  log?: (msg: string) => void;
  errorLog?: (msg: string) => void;
}

export async function runGate1StatusCli(
  args: string[],
  options?: Gate1StatusCliOptions,
): Promise<number> {
  const log = options?.log ?? console.log;
  const errorLog = options?.errorLog ?? console.error;

  const flags = parseArgs(args, {
    boolean: ["help", "json"],
    string: ["doc", "state-dir"],
    alias: {
      h: "help",
    },
    default: {
      help: false,
      json: false,
    },
  });

  if (flags.help) {
    log(`Usage: deno task design:gate1-status <doc.md> [options]

Reports the Gate 1 status of a design document:
  - not presented: no record exists on disk
  - open: record exists but has not been approved yet
  - approved: record approved and document content matches approved fingerprint
  - changed since approval: record was approved but document content changed

Arguments:
  <doc.md>            Path to design document markdown file

Options:
  --doc <path>        Explicit design document path
  --state-dir <path>  Override Gate 1 state directory
  --json              Output status in JSON format
  -h, --help          Show this help message
`);
    return 0;
  }

  const docPath = flags.doc || (flags._.length > 0 ? String(flags._[0]) : "") ||
    options?.docPath || "";
  if (!docPath) {
    errorLog("Error: Missing required design document path.");
    errorLog("Usage: deno task design:gate1-status <doc.md>");
    return 1;
  }

  const stateDir = flags["state-dir"] || options?.stateDir;
  const outputJson = flags.json || options?.json;

  try {
    const result = await getGate1Status(docPath, { stateDir });
    if (outputJson) {
      log(JSON.stringify(result, null, 2));
    } else {
      for (const line of formatGate1Status(result)) {
        log(line);
      }
    }
    return 0;
  } catch (err) {
    errorLog(`[design:gate1-status] Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export interface MatchDesignCliOptions extends ResolveCanonicalDesignDocOptions {
  stateDir?: string;
  log?: (msg: string) => void;
  errorLog?: (msg: string) => void;
}

function formatMatchDesignBaselineStatus(syncResult: SyncApprovedCopyResult): string {
  if (syncResult.action === "copied" || syncResult.action === "replaced") {
    return `[design:match-design] Approved baseline: synced ${syncResult.copyPath}`;
  }
  if (syncResult.skipReason === "kept-existing") {
    return `[design:match-design] Approved baseline: kept existing ${syncResult.copyPath}`;
  }
  if (syncResult.skipReason === "missing") {
    const dateLabel = formatApprovalDateLabel(syncResult.approvedAt);
    const approvalPhrase = dateLabel ? `its ${dateLabel} approval` : "its prior approval";
    return `[design:match-design] Approved baseline: MISSING — document already differs from ${approvalPhrase} and no .approved.md copy exists; yellow highlights will be unavailable at Gate 1 until re-approved.`;
  }
  return "[design:match-design] Approved baseline: none (no prior Gate 1 approval)";
}

export async function runMatchDesignCli(
  args: string[],
  options?: MatchDesignCliOptions,
): Promise<number> {
  const log = options?.log ?? console.log;
  const errorLog = options?.errorLog ?? console.error;

  const flags = parseArgs(args, {
    boolean: ["help"],
    string: ["topic", "theme", "dropbox-dir", "state-dir", "run"],
    alias: {
      h: "help",
    },
    default: {
      help: false,
    },
  });

  if (flags.help) {
    log(`Usage: deno task design:match-design <path|citation|topic> [options]

Finds a design document from a path, an issue's body or a whole topic.
Uncertain results list candidates for Josh to choose from.

This is the canonical-document precondition of a design run: it runs before any decision is
put to Josh, whether or not the run will ever create a document. When resolving an approved
document whose content still matches its Gate 1 approval fingerprint, takes or refreshes the
approved baseline copy beside the Gate 1 record. Prints a one-line approved-baseline status after
resolving an existing document.

Options:
  --topic <topic>       Look up a path, issue citation or whole topic
  --theme <theme>       Scope search to specific theme directory
  --dropbox-dir <path>  Override the design-documents root (also DESIGN_DOCS_ROOT)
  --state-dir <path>    Override Gate 1 state directory
  --run <run-id>        Resume this design run instead of starting a new one
  -h, --help            Show this help message

Exit codes:
  0  A canonical design document was resolved; its path and decisions record are printed
  1  Missing argument
  2  could not tell — prints the reason and candidates, or the unreadable path`);
    return 0;
  }

  const query = flags.topic || flags._.map(String).join(" ");
  if (!query) {
    errorLog("Error: Missing required path, citation or topic argument.");
    errorLog("Usage: deno task design:match-design <path|citation|topic>");
    return 1;
  }

  const stateDir = flags["state-dir"] || options?.stateDir;
  const requestedRoot = flags["dropbox-dir"] || options?.dropboxDir;

  // A resumed run resolves the document under the root its snapshot was taken in, so its check
  // scans the same designs. A different root asked for by flag or environment is refused.
  let resumed: DesignRunRecord | undefined;
  if (flags.run) {
    try {
      resumed = await loadDesignRun(flags.run, stateDir);
      const envRoot = Deno.env.get("DESIGN_DOCS_ROOT") || Deno.env.get("DROPBOX_BASE_DIR");
      const override = requestedRoot || envRoot ? resolveDesignDocsRoot(requestedRoot) : null;
      if (override !== null && physicalRoot(override) !== physicalRoot(resumed.root)) {
        throw new Error(
          `design run ${resumed.runId} started under ${resumed.root}, not ${override}; resume it without a different design-documents root.`,
        );
      }
    } catch (err) {
      errorLog(
        `[design:match-design] Refused: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 2;
    }
  }

  let resolution;
  let baselineSync: SyncApprovedCopyResult | undefined;
  try {
    resolution = await resolveCanonicalDesignDoc({
      title: query,
      runner: options?.runner,
      theme: flags.theme || options?.theme,
      dropboxDir: resumed?.root ?? requestedRoot,
      stateDir,
    });
    if (resolution.outcome === "existing-document" && resolution.match) {
      baselineSync = await syncApprovedCopyOnMatch(resolution.match.path, undefined, { stateDir });
    }
  } catch (err) {
    if (err instanceof DesignDocResolutionRefusal) {
      errorLog(`[design:match-design] ${err.message}`);
      return 2;
    }
    errorLog(
      `[design:match-design] could not tell: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 2;
  }

  for (const line of formatCanonicalDesignDocResolution(resolution, "[design:match-design]")) {
    log(line);
  }
  if (baselineSync) {
    log(formatMatchDesignBaselineStatus(baselineSync));
  }

  if (resolution.outcome === "could-not-tell" || !resolution.match) {
    return 2;
  }

  try {
    if (resumed) {
      log(
        `[design:match-design] Design run ${resumed.runId} resumed with its starting snapshot of ${resumed.createdAt}.`,
      );
    } else {
      const run = await startDesignRun({ stateDir, root: requestedRoot });
      log(formatDesignRunStarted(run, "[design:match-design]"));
    }
  } catch (err) {
    errorLog(
      `[design:match-design] Refused: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 2;
  }

  log(`[design:match-design] Suggested action: Major Revision to existing design document.`);
  log(resolution.match.suggestion);
  return 0;
}

export interface SweepNoteCliOptions {
  stateDir?: string;
  nowImpl?: () => Date;
  log?: (msg: string) => void;
  errorLog?: (msg: string) => void;
}

export async function runSweepNoteCli(
  args: string[],
  options?: SweepNoteCliOptions,
): Promise<number> {
  const log = options?.log ?? console.log;
  const errorLog = options?.errorLog ?? console.error;

  const flags = parseArgs(args, {
    boolean: ["help"],
    string: ["doc", "other", "reason", "state-dir"],
    alias: { h: "help" },
    default: { help: false },
  });

  if (flags.help) {
    log(`Usage: deno task design:sweep-note <doc.md> <other.md> --reason "<why>" [options]

Records a note on <doc.md>'s Gate 1 record explaining why a hit in <other.md> is unaffected
or why <other.md> cannot be read.

Arguments:
  <doc.md>              Path to design document being presented at Gate 1
  <other.md>            Path to the other design document hit or unreadable

Options:
  --reason <why>        Explanation of why the other design is unaffected or unreadable
  --doc <path>          Explicit presented design document path
  --other <path>        Explicit other design document path
  --state-dir <path>    Override Gate 1 state directory
  -h, --help            Show this help message
`);
    return 0;
  }

  const positional = flags._.map(String);
  const docPath = flags.doc || positional[0] || "";
  const otherPath = flags.other || (flags.doc ? positional[0] : positional[1]) || "";
  const reason = flags.reason !== undefined ? String(flags.reason) : "";
  const usage = 'Usage: deno task design:sweep-note <doc.md> <other.md> --reason "<why>"';

  if (!docPath) {
    errorLog("Error: Missing required presented design document path.");
    errorLog(usage);
    return 1;
  }
  if (!otherPath) {
    errorLog("Error: Missing required other design document path.");
    errorLog(usage);
    return 1;
  }
  if (!reason.trim()) {
    errorLog("Error: Missing required --reason argument.");
    errorLog(usage);
    return 1;
  }

  try {
    const { record, recordPath } = await recordSweepNote(docPath, otherPath, reason, {
      stateDir: flags["state-dir"] || options?.stateDir,
      nowImpl: options?.nowImpl,
    });
    const lastNote = record.sweepNotes?.[record.sweepNotes.length - 1];
    log(
      `[design:sweep-note] Recorded note for ${
        lastNote?.otherPath ?? otherPath
      } on ${record.docPath}`,
    );
    log(`[design:sweep-note] Reason: "${lastNote?.reason ?? reason.trim()}"`);
    log(`[design:sweep-note] Record: ${recordPath}`);
    return 0;
  } catch (err) {
    errorLog(`[design:sweep-note] Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export async function runCli(
  args: string[],
  options?: Partial<Gate1Options>,
): Promise<number> {
  const firstArg = args.length > 0 ? String(args[0]) : "";

  if (firstArg === "rename-doc") {
    return await runRenameDocCli(args.slice(1));
  }

  if (firstArg === "lint-doc" || firstArg === "lint_doc") {
    return await runLintDocCli(args.slice(1), {
      dropboxDir: options?.dropboxDir ?? resolveDesignDocsRoot(),
    });
  }

  if (firstArg === "check-copies" || firstArg === "check_copies") {
    return await runCheckCopiesCli(args.slice(1));
  }

  if (firstArg === "verify-citations" || firstArg === "verify_citations") {
    return await runVerifyCitationsCli(args.slice(1));
  }

  if (firstArg === "lint-runbook" || firstArg === "lint_runbook") {
    return await runLintRunbookCli(args.slice(1));
  }

  if (firstArg === "candidates") {
    return await runCandidatesCli(args.slice(1));
  }

  if (
    firstArg === "match-design" || firstArg === "match_design" ||
    firstArg === "find-design" || firstArg === "find_design"
  ) {
    return await runMatchDesignCli(args.slice(1));
  }

  if (firstArg === "run") {
    return await runDesignRunCli(args.slice(1));
  }

  if (firstArg === "stale-bodies" || firstArg === "stale_bodies") {
    return await runStaleBodiesCli(args.slice(1));
  }

  if (firstArg === "lint-plan" || firstArg === "lint_plan") {
    return await runLintPlanCli(args.slice(1));
  }

  if (firstArg === "file-plan" || firstArg === "file_plan") {
    return await runFilePlanCli(args.slice(1));
  }

  if (firstArg === "gate1-approve" || firstArg === "gate1_approve") {
    return await runGate1ApproveCli(args.slice(1));
  }

  if (firstArg === "gate1-adopt" || firstArg === "gate1_adopt") {
    return await runGate1AdoptCli(args.slice(1));
  }

  if (firstArg === "gate1-status" || firstArg === "gate1_status") {
    return await runGate1StatusCli(args.slice(1));
  }

  if (firstArg === "sweep-note" || firstArg === "sweep_note") {
    return await runSweepNoteCli(args.slice(1));
  }

  if (firstArg === "gate1") {
    return await runGate1Cli(args.slice(1), options);
  }

  // If no subcommand was matched, default to Gate 1 (preserving backwards compatibility)
  return await runGate1Cli(args, options);
}

if (import.meta.main) {
  const exitCode = await runCli(Deno.args);
  if (exitCode !== 0) {
    Deno.exit(exitCode);
  }
}
