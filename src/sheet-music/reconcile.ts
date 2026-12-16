#!/usr/bin/env -S deno run --allow-env=TMPDIR --allow-read --allow-write --allow-run=ffprobe
/**
 * src/sheet-music/reconcile.ts
 *
 * CLI entrypoint for reconciling sheet-music recordings, chord/lyric charts,
 * handwritten melody staves, and musician parts (web-jam-tools#2172).
 */

import { parseArgs } from "@std/cli/parse-args";
import { findConflictingOutputPath, reconcileArrangementSources } from "./sources.ts";
import type {
  ArrangementSourcesInput,
  ReconcileOptions,
  RequestedArrangementOutput,
  StaffScoreScope,
} from "./types.ts";

export interface ReconcileCliOptions {
  inputPath?: string;
  jsonString?: string;
  outputPath?: string;
  workspaceBaseDir?: string;
  keepWorkspace: boolean;
  probeAudio: boolean;
  releaseMode: boolean;
  failOnIncomplete: boolean;
  requestedOutput?: RequestedArrangementOutput;
  staffScope?: StaffScoreScope;
  requestedParts?: string[];
  selectedRecordingId?: string;
  totalMeasures?: number;
  help: boolean;
}

const VALID_OUTPUTS = new Set<RequestedArrangementOutput>(["lead-sheet", "staff-score", "both"]);
const VALID_SCOPES = new Set<StaffScoreScope>([
  "melody",
  "harmony",
  "melody-and-harmony",
  "piano-and-voices",
]);

/**
 * Parses CLI flags for `deno task sheet-music:reconcile`.
 */
export function parseReconcileArgs(args: string[]): ReconcileCliOptions {
  const flags = parseArgs(args, {
    string: [
      "input",
      "i",
      "json",
      "j",
      "output",
      "o",
      "workspace-base",
      "output-mode",
      "staff-scope",
      "parts",
      "recording-id",
      "total-measures",
    ],
    boolean: [
      "help",
      "h",
      "release",
      "probe-audio",
      "keep-workspace",
      "fail-on-incomplete",
    ],
    alias: {
      i: "input",
      j: "json",
      o: "output",
      h: "help",
    },
  });

  const requestedOutputRaw = flags["output-mode"];
  if (
    requestedOutputRaw !== undefined &&
    !VALID_OUTPUTS.has(requestedOutputRaw as RequestedArrangementOutput)
  ) {
    throw new Error(
      `Invalid --output-mode "${requestedOutputRaw}": expected lead-sheet, staff-score, or both`,
    );
  }

  const staffScopeRaw = flags["staff-scope"];
  if (staffScopeRaw !== undefined && !VALID_SCOPES.has(staffScopeRaw as StaffScoreScope)) {
    throw new Error(
      `Invalid --staff-scope "${staffScopeRaw}": expected melody, harmony, melody-and-harmony, or piano-and-voices`,
    );
  }

  let totalMeasures: number | undefined;
  if (flags["total-measures"] !== undefined) {
    const parsed = Number(flags["total-measures"]);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(
        `Invalid --total-measures "${flags["total-measures"]}": expected integer >= 1`,
      );
    }
    totalMeasures = parsed;
  }

  const requestedParts = flags.parts
    ? flags.parts.split(",").map((s) => s.trim()).filter((s) => s.length > 0)
    : undefined;

  return {
    inputPath: flags.input || (flags._.length > 0 ? String(flags._[0]) : undefined),
    jsonString: flags.json,
    outputPath: flags.output,
    workspaceBaseDir: flags["workspace-base"],
    keepWorkspace: Boolean(flags["keep-workspace"]),
    probeAudio: Boolean(flags["probe-audio"]),
    releaseMode: Boolean(flags.release),
    failOnIncomplete: Boolean(flags["fail-on-incomplete"]),
    requestedOutput: requestedOutputRaw as RequestedArrangementOutput | undefined,
    staffScope: staffScopeRaw as StaffScoreScope | undefined,
    requestedParts,
    selectedRecordingId: flags["recording-id"],
    totalMeasures,
    help: Boolean(flags.help),
  };
}

export function formatUsage(): string {
  return `Usage: deno task sheet-music:reconcile [options]

Reconciles recordings, handwritten melody staves, chord/lyric charts, and musician parts
in a private conversion workspace without modifying source files or hand edits.

Options:
  -i, --input <file.json>        Path to ArrangementSourcesInput JSON file
  -j, --json '<json>'            Inline ArrangementSourcesInput JSON string
  -o, --output <report.json>     Write full JSON report to this path
      --output-mode <mode>       lead-sheet | staff-score | both (default: staff-score)
      --staff-scope <scope>      melody | harmony | melody-and-harmony | piano-and-voices
      --parts <p1,p2,...>        Comma-separated requested part names
      --recording-id <id>        Choose one recording when multiple takes exist
      --total-measures <n>       Expected total measure count
      --release                  Enforce release rules ("Making the music")
      --probe-audio              Run ffprobe on audio file inputs
      --workspace-base <dir>     Base dir for temporary sheet-music-<run> workspace
      --keep-workspace           Keep the temporary workspace directory after run
      --fail-on-incomplete       Exit 2 when arrangement is waiting/missing-melody/incomplete
  -h, --help                     Show this help message`;
}

/**
 * Executes the CLI reconciliation command and returns the exit code.
 */
export async function runCli(args: string[]): Promise<number> {
  let opts: ReconcileCliOptions;
  try {
    opts = parseReconcileArgs(args);
  } catch (err) {
    console.error(`[sheet-music:reconcile] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (opts.help) {
    console.log(formatUsage());
    return 0;
  }

  let input: ArrangementSourcesInput;
  try {
    if (opts.jsonString) {
      input = JSON.parse(opts.jsonString) as ArrangementSourcesInput;
    } else if (opts.inputPath) {
      const raw = await Deno.readTextFile(opts.inputPath);
      input = JSON.parse(raw) as ArrangementSourcesInput;
    } else {
      console.error(
        "[sheet-music:reconcile] Missing required --input <file.json> or --json '<json>'.",
      );
      console.error(formatUsage());
      return 1;
    }
  } catch (err) {
    console.error(
      `[sheet-music:reconcile] Failed to read sources input: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return 1;
  }

  if (opts.outputPath) {
    try {
      const conflict = await findConflictingOutputPath(opts.outputPath, input, opts.inputPath);
      if (conflict) {
        console.error(
          `[sheet-music:reconcile] Refusing --output "${opts.outputPath}": resolves to source/input file "${conflict}".`,
        );
        return 1;
      }
    } catch (err) {
      console.error(
        `[sheet-music:reconcile] Refusing --output "${opts.outputPath}": unable to verify path safely: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return 1;
    }
  }

  const reconcileOpts: ReconcileOptions = {
    releaseMode: opts.releaseMode,
    requestedOutput: opts.requestedOutput,
    staffScope: opts.staffScope,
    requestedParts: opts.requestedParts,
    selectedRecordingId: opts.selectedRecordingId,
    totalMeasures: opts.totalMeasures,
    workspaceBaseDir: opts.workspaceBaseDir,
    keepWorkspace: opts.keepWorkspace,
    probeAudio: opts.probeAudio,
    emitMusicXml: true,
  };

  try {
    const result = await reconcileArrangementSources(input, reconcileOpts);
    const jsonOutput = JSON.stringify(result, null, 2);
    if (opts.outputPath) {
      await Deno.writeTextFile(opts.outputPath, jsonOutput + "\n");
    } else {
      console.log(jsonOutput);
    }
    if (opts.failOnIncomplete && result.status !== "reconciled") {
      return 2;
    }
    return 0;
  } catch (err) {
    console.error(
      `[sheet-music:reconcile] ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

if (import.meta.main) {
  const exitCode = await runCli(Deno.args);
  Deno.exit(exitCode);
}
