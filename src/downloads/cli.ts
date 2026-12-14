/**
 * CLI for release download preparation and archive verification
 * ("Download formats" and "Album downloads", web-jam-tools#2244).
 */

import { parseArgs } from "@std/cli/parse-args";
import * as path from "@std/path";
import { normalizeLocalPath } from "../shared/local_path.ts";
import {
  buildPublicTrackTags,
  defaultMediaRunner,
  type MediaRunner,
  validateCoverImage,
  validateMasterWav,
  verifyExportedTrack,
} from "./media.ts";
import { prepareReleaseDownloads, verifyArchiveAgainstSpec } from "./prepare.ts";
import type { AudioFormat, ReleaseSpec } from "./types.ts";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  runner?: MediaRunner;
}

const defaultIo: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

function printHelp(out: (line: string) => void): void {
  out(`Release Download Preparation CLI (web-jam-tools#2244)

Usage:
  deno task downloads:prepare --spec <release-spec.json> [--releases-dir <dir>] [--force] [--json]
  deno task downloads:verify-archive --zip <archive.zip> --spec <release-spec.json> --format <mp3|flac> [--downloads-dir <dir>] [--json]
  deno task downloads:verify-track --file <exported.mp3|flac> --spec <release-spec.json> --recording-id <id> [--json]

Commands:
  prepare         Export checked 320 kbps MP3 and lossless FLAC files from approved
                  stereo master WAVs, verify tags/artwork/PCM/bitrate, stage cover art
                  and separate MP3/FLAC ZIP archives atomically.
  verify-archive  Validate an album/EP ZIP archive against the ordered track list,
                  individual download checksums, cover artwork, tags, and audio format.
  verify-track    Verify a single exported MP3 or FLAC file against the spec's approved
                  master WAV, cover art, public tags, and format requirements.
`);
}

function resolveUserPath(raw: string): string {
  return normalizeLocalPath(raw);
}

async function readReleaseSpec(specPath: string): Promise<ReleaseSpec> {
  const resolved = resolveUserPath(specPath);
  const text = await Deno.readTextFile(resolved);
  const parsed = JSON.parse(text) as ReleaseSpec;
  return {
    ...parsed,
    coverPath: resolveUserPath(parsed.coverPath),
    tracks: Array.isArray(parsed.tracks)
      ? parsed.tracks.map((t) => ({
        ...t,
        masterWavPath: resolveUserPath(t.masterWavPath),
      }))
      : parsed.tracks,
  };
}

export async function runDownloadsCli(
  args: string[],
  io: CliIo = defaultIo,
): Promise<number> {
  const flags = parseArgs(args, {
    boolean: ["help", "force", "json"],
    string: [
      "spec",
      "releases-dir",
      "zip",
      "format",
      "downloads-dir",
      "file",
      "recording-id",
    ],
    alias: {
      h: "help",
      s: "spec",
      f: "format",
    },
    default: {
      help: false,
      force: false,
      json: false,
    },
  });

  const command = flags._.length > 0 ? String(flags._[0]) : "";
  if (flags.help || !command || command === "help") {
    printHelp(io.stdout);
    return 0;
  }

  const runner = io.runner ?? defaultMediaRunner;

  try {
    switch (command) {
      case "prepare": {
        if (!flags.spec) {
          io.stderr("Error: --spec <release-spec.json> is required for prepare.");
          return 1;
        }
        const spec = await readReleaseSpec(flags.spec);
        const result = await prepareReleaseDownloads(spec, {
          releasesDir: flags["releases-dir"] ? resolveUserPath(flags["releases-dir"]) : undefined,
          force: flags.force,
          runner,
        });
        if (flags.json) {
          io.stdout(JSON.stringify(result, null, 2));
        } else {
          io.stdout(`Prepared ${result.manifest.releaseTitle} (${result.manifest.version})`);
          io.stdout(`Downloads directory: ${result.downloadsDir}`);
          for (const track of result.manifest.tracks) {
            io.stdout(
              `  Track ${track.trackNumber}: ${track.mp3.filename} (${track.mp3.sizeBytes} bytes${
                track.mp3.reusedFromPrior ? ", reused" : ""
              }) | ${track.flac.filename} (${track.flac.sizeBytes} bytes${
                track.flac.reusedFromPrior ? ", reused" : ""
              })`,
            );
          }
          if (result.manifest.archives.mp3 && result.manifest.archives.flac) {
            io.stdout(
              `  Archives: ${result.manifest.archives.mp3.filename} (${result.manifest.archives.mp3.sizeBytes} bytes), ${result.manifest.archives.flac.filename} (${result.manifest.archives.flac.sizeBytes} bytes)`,
            );
          }
        }
        return 0;
      }

      case "verify-archive": {
        if (!flags.zip || !flags.spec || !flags.format) {
          io.stderr(
            "Error: --zip, --spec, and --format (<mp3|flac>) are required for verify-archive.",
          );
          return 1;
        }
        if (flags.format !== "mp3" && flags.format !== "flac") {
          io.stderr(`Error: --format must be 'mp3' or 'flac' (got '${flags.format}').`);
          return 1;
        }
        const format: AudioFormat = flags.format;
        const spec = await readReleaseSpec(flags.spec);
        const verified = await verifyArchiveAgainstSpec({
          zipPath: resolveUserPath(flags.zip),
          spec,
          format,
          downloadsDir: flags["downloads-dir"]
            ? resolveUserPath(flags["downloads-dir"])
            : undefined,
          runner,
        });
        if (flags.json) {
          io.stdout(JSON.stringify(verified, null, 2));
        } else {
          io.stdout(
            `Verified ${format.toUpperCase()} archive (${verified.sizeBytes} bytes, ${verified.entryNames.length} entries, sha256 ${verified.sha256})`,
          );
        }
        return 0;
      }

      case "verify-track": {
        if (!flags.file || !flags.spec || !flags["recording-id"]) {
          io.stderr(
            "Error: --file, --spec, and --recording-id are required for verify-track.",
          );
          return 1;
        }
        const filePath = resolveUserPath(flags.file);
        const ext = path.extname(filePath).toLowerCase();
        if (ext !== ".mp3" && ext !== ".flac") {
          io.stderr(`Error: --file must end in .mp3 or .flac (got '${filePath}').`);
          return 1;
        }
        const format: AudioFormat = ext === ".mp3" ? "mp3" : "flac";
        const spec = await readReleaseSpec(flags.spec);
        const trackSpec = spec.tracks.find((t) => t.recordingId === flags["recording-id"]);
        if (!trackSpec) {
          io.stderr(
            `Error: recordingId '${flags["recording-id"]}' was not found in release spec.`,
          );
          return 1;
        }
        const cover = await validateCoverImage(spec.coverPath, spec.coverSha256, runner);
        const master = await validateMasterWav(
          trackSpec.masterWavPath,
          trackSpec.approvedWavSha256,
          runner,
        );
        const expectedTags = buildPublicTrackTags(spec, trackSpec, spec.tracks.length);
        const verified = await verifyExportedTrack({
          filePath,
          format,
          master,
          cover,
          expectedTags,
          runner,
        });
        if (flags.json) {
          io.stdout(JSON.stringify(verified, null, 2));
        } else {
          io.stdout(
            `Verified ${format.toUpperCase()} track '${
              path.basename(filePath)
            }' (${verified.sizeBytes} bytes, ${verified.sampleRate} Hz, ${verified.bitrateBps} bps)`,
          );
        }
        return 0;
      }

      default:
        io.stderr(`Error: unknown command '${command}'. Run with --help for usage.`);
        return 1;
    }
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  const code = await runDownloadsCli(Deno.args);
  Deno.exit(code);
}
