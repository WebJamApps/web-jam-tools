/**
 * Release download preparation pipeline: verified MP3/FLAC exports, incremental
 * rebuilds, atomic staging, and album ZIP archive creation + verification
 * ("Download formats" and "Album downloads" in web-jam-music-media-design.md,
 * web-jam-tools#2244).
 */

import * as path from "@std/path";
import {
  buildPublicTrackTags,
  defaultMediaRunner,
  exportTrackFormat,
  type MediaRunner,
  sha256Bytes,
  sha256File,
  validateCoverImage,
  validateMasterWav,
  verifyExportedTrack,
} from "./media.ts";
import type {
  ArchiveBuildState,
  AudioFormat,
  CoverInfo,
  MasterWavInfo,
  PreparedArchiveArtifact,
  PreparedTrackFormatArtifact,
  PublicTrackTags,
  ReleaseDownloadsManifest,
  ReleasePreparationState,
  ReleaseSpec,
  TrackBuildState,
} from "./types.ts";
import { buildZipArchive, readZipArchive } from "./zip.ts";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class ArchiveValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveValidationError";
  }
}

export function getDefaultReleasesDir(): string {
  const home = Deno.env.get("HOME") || "/home/joshua";
  return path.join(home, "Dropbox", "joshandmariamusic", "audio", "releases");
}

function assertSafePathSegment(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!SAFE_SEGMENT_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(
      `Invalid ${fieldName} '${value}': must match ${SAFE_SEGMENT_RE.source} with no '..'`,
    );
  }
  return trimmed;
}

/** Sanitizes a human song title or version name into a safe single path segment. */
export function sanitizeFilenameSegment(raw: string): string {
  const withoutControls = Array.from(raw.trim(), (ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 ? "-" : ch;
  }).join("");
  const cleaned = withoutControls
    .replaceAll(/[\/\\:*?"<>|]/g, "-")
    .replaceAll(/\s+/g, " ")
    .replaceAll(/^[.\s-]+|[.\s-]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Cannot derive safe filename segment from '${raw}'`);
  }
  return cleaned;
}

/** Formats an individual or archive track filename with zero-padded track number. */
export function formatTrackFilename(
  trackNumber: number,
  totalTracks: number,
  title: string,
  version: string | undefined,
  format: AudioFormat,
): string {
  const padWidth = Math.max(2, String(totalTracks).length);
  const num = String(trackNumber).padStart(padWidth, "0");
  const safeTitle = sanitizeFilenameSegment(title);
  const versionSuffix = version && version.trim().length > 0
    ? ` (${sanitizeFilenameSegment(version)})`
    : "";
  return `${num} - ${safeTitle}${versionSuffix}.${format}`;
}

export function formatArchiveFilename(
  releaseId: string,
  version: string,
  format: AudioFormat,
): string {
  return `${assertSafePathSegment(releaseId, "releaseId")}-${
    assertSafePathSegment(version, "version")
  }-${format}.zip`;
}

export function formatCoverFilename(ext: "png" | "jpg"): string {
  return `cover.${ext}`;
}

async function computeFingerprint(payload: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return await sha256Bytes(bytes);
}

/** Validates structural invariants of a ReleaseSpec before reading/exporting media. */
export function validateReleaseSpecStructure(spec: ReleaseSpec): void {
  assertSafePathSegment(spec.releaseId, "releaseId");
  assertSafePathSegment(spec.version, "version");
  if (!["single", "ep", "studio-album", "live-album"].includes(spec.releaseType)) {
    throw new Error(`Unsupported releaseType '${spec.releaseType}'`);
  }
  if (!Array.isArray(spec.tracks) || spec.tracks.length === 0) {
    throw new Error("Release spec must contain at least one track");
  }
  if (spec.releaseType === "single" && spec.tracks.length !== 1) {
    throw new Error(
      `Release type 'single' must have exactly 1 track (got ${spec.tracks.length}); use 'ep', 'studio-album', or 'live-album' for multi-track releases`,
    );
  }

  const seenRecordings = new Set<string>();
  const seenMp3Names = new Set<string>();
  for (let i = 0; i < spec.tracks.length; i++) {
    const track = spec.tracks[i];
    const expectedNum = i + 1;
    if (!Number.isInteger(track.trackNumber) || track.trackNumber !== expectedNum) {
      throw new Error(
        `Track sequence mismatch at index ${i}: expected trackNumber ${expectedNum}, got ${track.trackNumber}`,
      );
    }
    const recId = track.recordingId.trim();
    if (!recId) {
      throw new Error(`Track ${track.trackNumber} is missing a stable recordingId`);
    }
    if (seenRecordings.has(recId)) {
      throw new Error(`Duplicate recordingId '${recId}' in release track list`);
    }
    seenRecordings.add(recId);

    if (track.bothMusiciansApproved !== true) {
      throw new Error(
        `Track ${track.trackNumber} (${track.title}, recording ${recId}) lacks mutual approval (bothMusiciansApproved !== true); holding release`,
      );
    }

    const mp3Name = formatTrackFilename(
      track.trackNumber,
      spec.tracks.length,
      track.title,
      track.version,
      "mp3",
    );
    if (seenMp3Names.has(mp3Name)) {
      throw new Error(`Duplicate track output filename '${mp3Name}' in release`);
    }
    seenMp3Names.add(mp3Name);
  }
}

export interface ExpectedArchiveTrack {
  filename: string;
  sha256: string;
  master: MasterWavInfo;
  expectedTags: PublicTrackTags;
}

export interface ValidateArchiveInput {
  zipPath: string;
  expectedReleaseId: string;
  expectedVersion: string;
  format: AudioFormat;
  coverFilename: string;
  cover: CoverInfo;
  tracks: readonly ExpectedArchiveTrack[];
  runner?: MediaRunner;
}

/**
 * Extracts and validates a release ZIP archive against the approved ordered track list,
 * individual export checksums, cover artwork, public tags, and format specs.
 */
export async function validateReleaseArchive(
  input: ValidateArchiveInput,
): Promise<{ sizeBytes: number; sha256: string; entryNames: string[] }> {
  const {
    zipPath,
    expectedReleaseId,
    expectedVersion,
    format,
    coverFilename,
    cover,
    tracks,
    runner = defaultMediaRunner,
  } = input;

  const expectedZipName = formatArchiveFilename(expectedReleaseId, expectedVersion, format);
  if (path.basename(zipPath) !== expectedZipName) {
    throw new ArchiveValidationError(
      `Archive filename mismatch: expected '${expectedZipName}', got '${path.basename(zipPath)}'`,
    );
  }

  let zipBytes: Uint8Array;
  try {
    zipBytes = await Deno.readFile(zipPath);
  } catch (error) {
    throw new ArchiveValidationError(
      `Cannot read archive '${zipPath}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const zipSha256 = await sha256Bytes(zipBytes);

  let entries;
  try {
    entries = await readZipArchive(zipBytes);
  } catch (error) {
    throw new ArchiveValidationError(
      `Corrupt archive '${zipPath}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const expectedTrackNames = tracks.map((t) => t.filename);
  const expectedTrackSet = new Set(expectedTrackNames);
  const seenEntries = new Set<string>();
  const duplicates: string[] = [];
  const extraFiles: string[] = [];
  const observedTrackOrder: string[] = [];
  let coverEntries = 0;

  for (const entry of entries) {
    if (seenEntries.has(entry.name)) {
      duplicates.push(entry.name);
    }
    seenEntries.add(entry.name);

    if (entry.name === coverFilename) {
      coverEntries++;
    } else if (expectedTrackSet.has(entry.name)) {
      observedTrackOrder.push(entry.name);
    } else {
      extraFiles.push(entry.name);
    }
  }

  if (duplicates.length > 0) {
    throw new ArchiveValidationError(
      `Archive '${zipPath}' contains duplicate entries: ${duplicates.join(", ")}`,
    );
  }
  if (extraFiles.length > 0) {
    throw new ArchiveValidationError(
      `Archive '${zipPath}' contains unexpected or unapproved files: ${extraFiles.join(", ")}`,
    );
  }
  if (coverEntries !== 1) {
    throw new ArchiveValidationError(
      `Archive '${zipPath}' is missing cover artwork '${coverFilename}'`,
    );
  }

  const missingTracks = expectedTrackNames.filter((name) => !seenEntries.has(name));
  if (missingTracks.length > 0) {
    throw new ArchiveValidationError(
      `Archive '${zipPath}' is missing track(s): ${missingTracks.join(", ")}`,
    );
  }

  for (let i = 0; i < expectedTrackNames.length; i++) {
    if (observedTrackOrder[i] !== expectedTrackNames[i]) {
      throw new ArchiveValidationError(
        `Archive '${zipPath}' tracks are out of order at position ${i + 1}: expected '${
          expectedTrackNames[i]
        }', found '${observedTrackOrder[i]}'`,
      );
    }
  }

  const entryByName = new Map(entries.map((e) => [e.name, e]));
  const coverEntry = entryByName.get(coverFilename)!;
  const actualCoverSha = await sha256Bytes(coverEntry.data);
  if (actualCoverSha !== cover.sha256) {
    throw new ArchiveValidationError(
      `Archive '${zipPath}' cover '${coverFilename}' bytes mismatch approved artwork (expected ${cover.sha256}, got ${actualCoverSha})`,
    );
  }

  // Extract each track into an isolated temp folder and verify byte-for-byte + tags/format
  const tempExtractDir = await Deno.makeTempDir({ prefix: "wjt-archive-verify-" });
  try {
    for (const track of tracks) {
      const entry = entryByName.get(track.filename)!;
      const extractedSha = await sha256Bytes(entry.data);
      if (extractedSha !== track.sha256) {
        throw new ArchiveValidationError(
          `Archive '${zipPath}' entry '${track.filename}' differs from individual download (${extractedSha} vs ${track.sha256})`,
        );
      }

      const extractedPath = path.join(tempExtractDir, track.filename);
      await Deno.writeFile(extractedPath, entry.data);
      try {
        await verifyExportedTrack({
          filePath: extractedPath,
          format,
          master: track.master,
          cover,
          expectedTags: track.expectedTags,
          runner,
        });
      } catch (error) {
        throw new ArchiveValidationError(
          `Archive '${zipPath}' entry '${track.filename}' failed media check: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  } finally {
    await Deno.remove(tempExtractDir, { recursive: true }).catch(() => {});
  }

  return {
    sizeBytes: zipBytes.length,
    sha256: zipSha256,
    entryNames: entries.map((e) => e.name),
  };
}

async function readJsonIfExists<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await Deno.readTextFile(filePath);
    return JSON.parse(raw) as T;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }
    throw new Error(
      `Cannot read existing build state '${filePath}': ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export interface PromoteFsOps {
  exists: (targetPath: string) => Promise<boolean>;
  mkdir: (dirPath: string) => Promise<void>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
  remove: (targetPath: string) => Promise<void>;
}

const defaultPromoteFsOps: PromoteFsOps = {
  exists: async (targetPath: string) => {
    try {
      await Deno.lstat(targetPath);
      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return false;
      }
      throw error;
    }
  },
  mkdir: async (dirPath: string) => {
    await Deno.mkdir(dirPath, { recursive: true });
  },
  rename: (oldPath: string, newPath: string) => Deno.rename(oldPath, newPath),
  remove: (targetPath: string) => Deno.remove(targetPath, { recursive: true }),
};

async function promotePreparedBundle(
  versionDir: string,
  items: ReadonlyArray<{ stage: string; live: string; backupName: string }>,
  fsOps: PromoteFsOps = defaultPromoteFsOps,
): Promise<void> {
  const backupDir = path.join(versionDir, `.backup-${crypto.randomUUID()}`);
  const backedUp: Array<{ backup: string; live: string }> = [];
  const promoted: string[] = [];

  try {
    await fsOps.mkdir(backupDir);
    for (const item of items) {
      if (await fsOps.exists(item.live)) {
        const backupPath = path.join(backupDir, item.backupName);
        await fsOps.rename(item.live, backupPath);
        backedUp.push({ backup: backupPath, live: item.live });
      }
    }

    for (const item of items) {
      await fsOps.rename(item.stage, item.live);
      promoted.push(item.live);
    }

    await fsOps.remove(backupDir).catch(() => {});
  } catch (error) {
    for (const livePath of promoted) {
      await fsOps.remove(livePath).catch(() => {});
    }
    const rollbackErrors: string[] = [];
    for (const entry of backedUp.reverse()) {
      try {
        await fsOps.rename(entry.backup, entry.live);
      } catch (restoreErr) {
        rollbackErrors.push(
          `${entry.live}: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
        );
      }
    }
    if (rollbackErrors.length === 0) {
      await fsOps.remove(backupDir).catch(() => {});
    }
    const rollbackNote = rollbackErrors.length > 0
      ? `; rollback preserved backup at '${backupDir}' after restore errors: ${
        rollbackErrors.join("; ")
      }`
      : "";
    throw new Error(
      `Failed promoting verified release bundle in '${versionDir}': ${
        error instanceof Error ? error.message : String(error)
      }${rollbackNote}`,
    );
  }
}

export interface PrepareReleaseOptions {
  releasesDir?: string;
  force?: boolean;
  runner?: MediaRunner;
  promoteFsOps?: PromoteFsOps;
}

export interface PrepareReleaseResult {
  versionDir: string;
  downloadsDir: string;
  statePath: string;
  manifestPath: string;
  manifest: ReleaseDownloadsManifest;
}

/**
 * Stages verified MP3 (320 kbps) and FLAC (lossless) individual track files,
 * approved cover art, and (for EPs/albums) verified MP3 and FLAC ZIP archives
 * under `<releasesDir>/<releaseId>/<version>/downloads/`.
 *
 * Keeps any previously verified `downloads/` intact on any error.
 */
export async function prepareReleaseDownloads(
  spec: ReleaseSpec,
  options: PrepareReleaseOptions = {},
): Promise<PrepareReleaseResult> {
  validateReleaseSpecStructure(spec);
  const runner = options.runner ?? defaultMediaRunner;
  const releasesDir = path.resolve(options.releasesDir ?? getDefaultReleasesDir());
  const versionDir = path.join(releasesDir, spec.releaseId, spec.version);
  const downloadsDir = path.join(versionDir, "downloads");
  const statePath = path.join(versionDir, "preparation-state.json");
  const manifestPath = path.join(versionDir, "release-manifest.json");

  // 1. Validate cover & all approved stereo masters BEFORE touching staging dirs
  const cover = await validateCoverImage(spec.coverPath, spec.coverSha256, runner);
  const coverFilename = formatCoverFilename(cover.ext);

  const totalTracks = spec.tracks.length;
  const validatedTracks: Array<{
    spec: ReleaseSpec["tracks"][number];
    master: MasterWavInfo;
    tags: PublicTrackTags;
    mp3Filename: string;
    flacFilename: string;
    fingerprint: string;
  }> = [];

  for (const trackSpec of spec.tracks) {
    const master = await validateMasterWav(
      trackSpec.masterWavPath,
      trackSpec.approvedWavSha256,
      runner,
    );
    const tags = buildPublicTrackTags(spec, trackSpec, totalTracks);
    const mp3Filename = formatTrackFilename(
      trackSpec.trackNumber,
      totalTracks,
      trackSpec.title,
      trackSpec.version,
      "mp3",
    );
    const flacFilename = formatTrackFilename(
      trackSpec.trackNumber,
      totalTracks,
      trackSpec.title,
      trackSpec.version,
      "flac",
    );
    const fingerprint = await computeFingerprint({
      wavSha256: master.sha256,
      coverSha256: cover.sha256,
      tags,
      mp3Filename,
      flacFilename,
    });
    validatedTracks.push({
      spec: trackSpec,
      master,
      tags,
      mp3Filename,
      flacFilename,
      fingerprint,
    });
  }

  const sequenceFingerprint = await computeFingerprint(
    validatedTracks.map((t) => ({
      recordingId: t.spec.recordingId,
      trackNumber: t.spec.trackNumber,
      fingerprint: t.fingerprint,
    })),
  );

  await Deno.mkdir(versionDir, { recursive: true });
  const priorState = options.force
    ? null
    : await readJsonIfExists<ReleasePreparationState>(statePath);
  const priorByRecording = new Map<string, TrackBuildState>();
  if (priorState && priorState.version === spec.version) {
    for (const t of priorState.tracks) {
      priorByRecording.set(t.recordingId, t);
    }
  }

  const stageParent = path.join(versionDir, `.staging-${crypto.randomUUID()}`);
  const stageDownloads = path.join(stageParent, "downloads");
  await Deno.mkdir(stageDownloads, { recursive: true });

  try {
    // Copy approved cover image into staging downloads
    await Deno.copyFile(cover.coverPath, path.join(stageDownloads, coverFilename));

    const manifestTracks: ReleaseDownloadsManifest["tracks"] = [];
    const nextTrackState: TrackBuildState[] = [];

    // Helper to build or reuse one track format inside staging
    const prepareFormatForTrack = async (
      item: typeof validatedTracks[number],
      format: AudioFormat,
      filename: string,
      priorCandidatePath: string | undefined,
      priorExpectedSha: string | undefined,
    ): Promise<PreparedTrackFormatArtifact> => {
      const stagedPath = path.join(stageDownloads, filename);
      let reused = false;

      if (priorCandidatePath && priorExpectedSha) {
        try {
          const verifiedExisting = await verifyExportedTrack({
            filePath: priorCandidatePath,
            format,
            master: item.master,
            cover,
            expectedTags: item.tags,
            runner,
          });
          if (verifiedExisting.sha256 === priorExpectedSha) {
            await Deno.copyFile(priorCandidatePath, stagedPath);
            reused = true;
          }
        } catch {
          reused = false;
        }
      }

      if (!reused) {
        await exportTrackFormat({
          master: item.master,
          cover,
          tags: item.tags,
          format,
          outputPath: stagedPath,
          runner,
        });
      }

      const verified = await verifyExportedTrack({
        filePath: stagedPath,
        format,
        master: item.master,
        cover,
        expectedTags: item.tags,
        runner,
      });

      return {
        format,
        trackNumber: item.spec.trackNumber,
        recordingId: item.spec.recordingId,
        title: item.spec.title,
        version: item.spec.version,
        filename,
        sha256: verified.sha256,
        sizeBytes: verified.sizeBytes,
        durationSeconds: verified.durationSeconds,
        sampleRate: verified.sampleRate,
        bitDepth: verified.bitDepth,
        bitrateBps: verified.bitrateBps,
        channels: verified.channels,
        coverSha256: cover.sha256,
        tags: item.tags,
        reusedFromPrior: reused,
      };
    };

    for (const item of validatedTracks) {
      const priorTrack = priorByRecording.get(item.spec.recordingId);
      const canReuse = !options.force && priorTrack?.fingerprint === item.fingerprint;

      const mp3Artifact = await prepareFormatForTrack(
        item,
        "mp3",
        item.mp3Filename,
        canReuse ? path.join(downloadsDir, priorTrack.mp3Filename) : undefined,
        canReuse ? priorTrack.mp3Sha256 : undefined,
      );
      const flacArtifact = await prepareFormatForTrack(
        item,
        "flac",
        item.flacFilename,
        canReuse ? path.join(downloadsDir, priorTrack.flacFilename) : undefined,
        canReuse ? priorTrack.flacSha256 : undefined,
      );

      manifestTracks.push({
        trackNumber: item.spec.trackNumber,
        recordingId: item.spec.recordingId,
        title: item.spec.title,
        version: item.spec.version,
        writers: [...item.spec.writers],
        isrc: item.spec.isrc,
        mp3: mp3Artifact,
        flac: flacArtifact,
      });

      nextTrackState.push({
        recordingId: item.spec.recordingId,
        trackNumber: item.spec.trackNumber,
        fingerprint: item.fingerprint,
        mp3Filename: mp3Artifact.filename,
        mp3Sha256: mp3Artifact.sha256,
        flacFilename: flacArtifact.filename,
        flacSha256: flacArtifact.sha256,
      });
    }

    // Build and validate separate MP3 and FLAC ZIP archives for EPs & albums
    const archives: ReleaseDownloadsManifest["archives"] = {};
    const archiveState: ReleasePreparationState["archives"] = {};

    if (spec.releaseType !== "single") {
      const coverBytes = await Deno.readFile(cover.coverPath);

      const prepareArchive = async (format: AudioFormat): Promise<{
        artifact: PreparedArchiveArtifact;
        state: ArchiveBuildState;
      }> => {
        const archiveFilename = formatArchiveFilename(spec.releaseId, spec.version, format);
        const stagedZipPath = path.join(stageDownloads, archiveFilename);

        const expectedTracks: ExpectedArchiveTrack[] = validatedTracks.map((item, idx) => {
          const trackArtifact = format === "mp3"
            ? manifestTracks[idx].mp3
            : manifestTracks[idx].flac;
          return {
            filename: trackArtifact.filename,
            sha256: trackArtifact.sha256,
            master: item.master,
            expectedTags: item.tags,
          };
        });

        const archiveFingerprint = await computeFingerprint({
          releaseId: spec.releaseId,
          version: spec.version,
          format,
          coverFilename,
          coverSha256: cover.sha256,
          sequenceFingerprint,
          tracks: expectedTracks.map((t) => ({ filename: t.filename, sha256: t.sha256 })),
        });

        const priorArch = priorState?.archives?.[format];
        let reused = false;
        if (!options.force && priorArch && priorArch.fingerprint === archiveFingerprint) {
          const priorZipPath = path.join(downloadsDir, priorArch.filename);
          try {
            const checkPrior = await validateReleaseArchive({
              zipPath: priorZipPath,
              expectedReleaseId: spec.releaseId,
              expectedVersion: spec.version,
              format,
              coverFilename,
              cover,
              tracks: expectedTracks,
              runner,
            });
            if (checkPrior.sha256 === priorArch.sha256) {
              await Deno.copyFile(priorZipPath, stagedZipPath);
              reused = true;
            }
          } catch {
            reused = false;
          }
        }

        if (!reused) {
          const zipEntries = await Promise.all(
            expectedTracks.map(async (track) => ({
              name: track.filename,
              data: await Deno.readFile(path.join(stageDownloads, track.filename)),
            })),
          );
          zipEntries.push({ name: coverFilename, data: coverBytes });
          const zipBytes = buildZipArchive(zipEntries);
          await Deno.writeFile(stagedZipPath, zipBytes);
        }

        const verifiedArchive = await validateReleaseArchive({
          zipPath: stagedZipPath,
          expectedReleaseId: spec.releaseId,
          expectedVersion: spec.version,
          format,
          coverFilename,
          cover,
          tracks: expectedTracks,
          runner,
        });

        return {
          artifact: {
            format,
            filename: archiveFilename,
            sha256: verifiedArchive.sha256,
            sizeBytes: verifiedArchive.sizeBytes,
            coverEntryName: coverFilename,
            trackFilenames: expectedTracks.map((t) => t.filename),
            reusedFromPrior: reused,
          },
          state: {
            filename: archiveFilename,
            sha256: verifiedArchive.sha256,
            fingerprint: archiveFingerprint,
          },
        };
      };

      const mp3Zip = await prepareArchive("mp3");
      const flacZip = await prepareArchive("flac");
      archives.mp3 = mp3Zip.artifact;
      archives.flac = flacZip.artifact;
      archiveState.mp3 = mp3Zip.state;
      archiveState.flac = flacZip.state;
    }

    const manifest: ReleaseDownloadsManifest = {
      releaseId: spec.releaseId,
      version: spec.version,
      releaseTitle: spec.releaseTitle,
      releaseType: spec.releaseType,
      artist: spec.artist,
      albumArtist: spec.albumArtist,
      coverFilename,
      coverSha256: cover.sha256,
      coverSizeBytes: cover.sizeBytes,
      tracks: manifestTracks,
      archives,
    };

    const nextState: ReleasePreparationState = {
      schemaVersion: 1,
      releaseId: spec.releaseId,
      version: spec.version,
      coverSha256: cover.sha256,
      coverFilename,
      sequenceFingerprint,
      tracks: nextTrackState,
      archives: archiveState,
      manifest,
    };

    const stageManifestPath = path.join(stageParent, "release-manifest.json");
    const stageStatePath = path.join(stageParent, "preparation-state.json");
    await Deno.writeTextFile(stageManifestPath, JSON.stringify(manifest, null, 2) + "\n");
    await Deno.writeTextFile(stageStatePath, JSON.stringify(nextState, null, 2) + "\n");

    // Promote only after ALL tracks, BOTH archives, AND both staged JSON files exist
    await promotePreparedBundle(
      versionDir,
      [
        { stage: stageDownloads, live: downloadsDir, backupName: "downloads" },
        { stage: stageManifestPath, live: manifestPath, backupName: "release-manifest.json" },
        { stage: stageStatePath, live: statePath, backupName: "preparation-state.json" },
      ],
      options.promoteFsOps,
    );

    return {
      versionDir,
      downloadsDir,
      statePath,
      manifestPath,
      manifest,
    };
  } finally {
    await Deno.remove(stageParent, { recursive: true }).catch(() => {});
  }
}

/**
 * Verifies an existing album/EP ZIP archive against a ReleaseSpec and staged
 * individual download files (or master WAVs when `--downloads-dir` is omitted).
 */
export async function verifyArchiveAgainstSpec(params: {
  zipPath: string;
  spec: ReleaseSpec;
  format: AudioFormat;
  downloadsDir?: string;
  runner?: MediaRunner;
}): Promise<{ sizeBytes: number; sha256: string; entryNames: string[] }> {
  const { zipPath, spec, format, downloadsDir, runner = defaultMediaRunner } = params;
  validateReleaseSpecStructure(spec);
  if (spec.releaseType === "single") {
    throw new ArchiveValidationError(
      "Singles do not package album ZIP archives; pass an 'ep', 'studio-album', or 'live-album' release spec",
    );
  }

  const cover = await validateCoverImage(spec.coverPath, spec.coverSha256, runner);
  const coverFilename = formatCoverFilename(cover.ext);
  const totalTracks = spec.tracks.length;

  const expectedTracks: ExpectedArchiveTrack[] = [];
  for (const trackSpec of spec.tracks) {
    const master = await validateMasterWav(
      trackSpec.masterWavPath,
      trackSpec.approvedWavSha256,
      runner,
    );
    const expectedTags = buildPublicTrackTags(spec, trackSpec, totalTracks);
    const filename = formatTrackFilename(
      trackSpec.trackNumber,
      totalTracks,
      trackSpec.title,
      trackSpec.version,
      format,
    );
    const individualPath = downloadsDir
      ? path.join(downloadsDir, filename)
      : path.join(getDefaultReleasesDir(), spec.releaseId, spec.version, "downloads", filename);
    const sha256 = await sha256File(individualPath);
    expectedTracks.push({
      filename,
      sha256,
      master,
      expectedTags,
    });
  }

  return await validateReleaseArchive({
    zipPath,
    expectedReleaseId: spec.releaseId,
    expectedVersion: spec.version,
    format,
    coverFilename,
    cover,
    tracks: expectedTracks,
    runner,
  });
}
