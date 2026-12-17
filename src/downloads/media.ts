/**
 * Local FFmpeg/FFprobe export and verification for verified stereo masters
 * ("Download formats" in web-jam-music-media-design.md, web-jam-tools#2244).
 */

import type {
  AudioFormat,
  CoverInfo,
  MasterWavInfo,
  PublicTrackTags,
  ReleaseSpec,
  ReleaseTrackSpec,
} from "./types.ts";

export interface CommandOutput {
  code: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

export interface MediaRunner {
  runFfmpeg(args: string[]): Promise<CommandOutput>;
  runFfprobe(args: string[]): Promise<CommandOutput>;
}

const textDecoder = new TextDecoder();

/** Samples per channel in one MPEG-1 Layer III frame: the most an MP3 export may differ from its master. */
const MP3_FRAME_SAMPLES = 1152;

/** The lowest master rate accepted: the lowest rate any MP3 profile (MPEG-2.5) can carry. */
const MIN_MASTER_SAMPLE_RATE = 8000;
/** The highest master rate accepted: the highest rate the FLAC format can carry. */
const MAX_MASTER_SAMPLE_RATE = 655350;
/** Only MPEG-1 Layer III, at these rates, allows the 320 kbps the MP3 export requires. */
const MP3_320K_SAMPLE_RATES = [32000, 44100, 48000] as const;

/**
 * Sample rate of the MP3 export for a master at `masterSampleRate`, or undefined when that is not
 * a whole-number rate FLAC and MP3 can both carry. FLAC keeps the master's rate. MP3 is encoded
 * straight from the WAV at 32, 44.1 or 48 kHz, the only rates that allow 320 kbps: a master in
 * the 44.1 kHz or 48 kHz family goes to the family rate that divides it (96 and 192 kHz to 48 kHz,
 * 88.2 and 176.4 kHz to 44.1 kHz), and any other rate to the lowest of the three that keeps the
 * master's whole bandwidth, or 48 kHz when the master is above them.
 */
export function mp3SampleRateFor(masterSampleRate: number): number | undefined {
  if (
    !Number.isInteger(masterSampleRate) || masterSampleRate < MIN_MASTER_SAMPLE_RATE ||
    masterSampleRate > MAX_MASTER_SAMPLE_RATE
  ) {
    return undefined;
  }
  if (masterSampleRate % 44100 === 0) return 44100;
  if (masterSampleRate % 48000 === 0) return 48000;
  return MP3_320K_SAMPLE_RATES.find((rate) => rate >= masterSampleRate) ?? 48000;
}

function requireMp3SampleRate(masterSampleRate: number): number {
  const rate = mp3SampleRateFor(masterSampleRate);
  if (rate === undefined) {
    throw new Error(
      `Master sample rate ${masterSampleRate} Hz has no MP3 export rate; expected a whole number from ${MIN_MASTER_SAMPLE_RATE} to ${MAX_MASTER_SAMPLE_RATE} Hz`,
    );
  }
  return rate;
}

const PATH_LEAK_RE = /(?:^|[\s"'(=])(?:~\/|\/home\/|\/Users\/|\/tmp\/|[A-Za-z]:\\)/;

export const ALLOWED_PUBLIC_TAG_KEYS_BY_FORMAT: Record<AudioFormat, ReadonlySet<string>> = {
  mp3: new Set([
    "title",
    "tit3",
    "artist",
    "album_artist",
    "album",
    "composer",
    "track",
    "date",
    "tsrc",
    "encoder",
  ]),
  flac: new Set([
    "title",
    "subtitle",
    "artist",
    "album_artist",
    "album",
    "composer",
    "track",
    "date",
    "isrc",
    "encoder",
  ]),
};

async function execLiteralCommand(
  cmd: "ffmpeg" | "ffprobe",
  args: string[],
): Promise<CommandOutput> {
  const result = await new Deno.Command(cmd, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export const defaultMediaRunner: MediaRunner = {
  runFfmpeg: (args) => execLiteralCommand("ffmpeg", args),
  runFfprobe: (args) => execLiteralCommand("ffprobe", args),
};

/** Computes lowercase hex SHA-256 of raw bytes. */
export async function sha256Bytes(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as unknown as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Computes lowercase hex SHA-256 of a file on disk. */
export async function sha256File(filePath: string): Promise<string> {
  const bytes = await Deno.readFile(filePath);
  return await sha256Bytes(bytes);
}

/** Normalizes and validates a 64-character hex SHA-256 digest. */
export function normalizeSha256(raw: string, label: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`${label} must be a 64-character lowercase hex SHA-256 digest`);
  }
  return normalized;
}

/** Ensures a public metadata string is non-empty and free of local path leaks. */
export function assertCleanPublicMetadataValue(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Public metadata field '${fieldName}' must not be empty`);
  }
  if (PATH_LEAK_RE.test(trimmed)) {
    throw new Error(`Public metadata field '${fieldName}' appears to contain a private file path`);
  }
  if (/\.wav\b/i.test(trimmed)) {
    throw new Error(`Public metadata field '${fieldName}' must not reference a master .wav file`);
  }
  return trimmed;
}

/** Builds strictly public allow-listed tags for both MP3 and FLAC exports. */
export function buildPublicTrackTags(
  spec: Pick<ReleaseSpec, "releaseTitle" | "artist" | "albumArtist" | "year">,
  track: Pick<ReleaseTrackSpec, "trackNumber" | "title" | "version" | "writers" | "isrc">,
  totalTracks: number,
): PublicTrackTags {
  if (!Array.isArray(track.writers) || track.writers.length === 0) {
    throw new Error(
      `Track ${track.trackNumber} (${track.title}) must name cleared public writers`,
    );
  }
  const writers = track.writers.map((w, idx) =>
    assertCleanPublicMetadataValue(w, `tracks[${track.trackNumber}].writers[${idx}]`)
  );
  const padWidth = Math.max(2, String(totalTracks).length);
  const trackTag = `${String(track.trackNumber).padStart(padWidth, "0")}/${
    String(totalTracks).padStart(padWidth, "0")
  }`;

  const tags: PublicTrackTags = {
    title: assertCleanPublicMetadataValue(track.title, `tracks[${track.trackNumber}].title`),
    artist: assertCleanPublicMetadataValue(spec.artist, "artist"),
    album_artist: assertCleanPublicMetadataValue(spec.albumArtist, "albumArtist"),
    album: assertCleanPublicMetadataValue(spec.releaseTitle, "releaseTitle"),
    composer: writers.join("; "),
    track: trackTag,
  };

  if (track.version !== undefined && track.version.trim().length > 0) {
    tags.subtitle = assertCleanPublicMetadataValue(
      track.version,
      `tracks[${track.trackNumber}].version`,
    );
  }
  if (spec.year !== undefined && spec.year.trim().length > 0) {
    const year = spec.year.trim();
    if (!/^\d{4}(?:-\d{2}-\d{2})?$/.test(year)) {
      throw new Error(`Release year/date must be YYYY or YYYY-MM-DD (got '${spec.year}')`);
    }
    tags.date = year;
  }
  if (track.isrc !== undefined && track.isrc.trim().length > 0) {
    const isrc = track.isrc.trim().toUpperCase();
    if (!/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc)) {
      throw new Error(`Invalid ISRC '${track.isrc}' on track ${track.trackNumber}`);
    }
    tags.isrc = isrc;
  }
  return tags;
}

export interface FfprobeStream {
  index?: number;
  codec_name?: string;
  codec_type?: string;
  sample_fmt?: string;
  sample_rate?: string;
  channels?: number;
  bits_per_sample?: number;
  bits_per_raw_sample?: string;
  duration?: string;
  bit_rate?: string;
  width?: number;
  height?: number;
  disposition?: Record<string, number>;
  tags?: Record<string, string>;
}

export interface FfprobeFormat {
  format_name?: string;
  duration?: string;
  size?: string;
  bit_rate?: string;
  tags?: Record<string, string>;
}

export interface FfprobeReport {
  streams?: FfprobeStream[];
  chapters?: unknown[];
  format?: FfprobeFormat;
}

export async function probeMedia(
  filePath: string,
  runner: MediaRunner = defaultMediaRunner,
): Promise<FfprobeReport> {
  const res = await runner.runFfprobe([
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    "-show_chapters",
    filePath,
  ]);
  if (res.code !== 0) {
    const err = textDecoder.decode(res.stderr).trim();
    throw new Error(`ffprobe failed for ${filePath}: ${err || `exit ${res.code}`}`);
  }
  try {
    return JSON.parse(textDecoder.decode(res.stdout)) as FfprobeReport;
  } catch (error) {
    throw new Error(`ffprobe returned invalid JSON for ${filePath}: ${error}`);
  }
}

export function pcmFormatForBitDepth(
  bitDepth: number,
): { containerFmt: string; codecName: string } {
  if (bitDepth === 16) return { containerFmt: "s16le", codecName: "pcm_s16le" };
  if (bitDepth === 24) return { containerFmt: "s24le", codecName: "pcm_s24le" };
  throw new Error(`Unsupported master bit depth ${bitDepth}; expected 16-bit or 24-bit PCM`);
}

function parseStreamBitDepth(stream: FfprobeStream): number {
  if (stream.bits_per_raw_sample && /^\d+$/.test(stream.bits_per_raw_sample)) {
    const parsed = Number(stream.bits_per_raw_sample);
    if (parsed > 0) return parsed;
  }
  if (typeof stream.bits_per_sample === "number" && stream.bits_per_sample > 0) {
    return stream.bits_per_sample;
  }
  if (stream.codec_name === "pcm_s24le") return 24;
  if (stream.codec_name === "pcm_s16le") return 16;
  return 0;
}

/** Decodes raw audio samples from a media file using FFmpeg, failing on decode errors. */
export async function decodePcmBytes(
  mediaPath: string,
  bitDepth: number,
  runner: MediaRunner = defaultMediaRunner,
): Promise<Uint8Array> {
  const { containerFmt, codecName } = pcmFormatForBitDepth(bitDepth);
  const res = await runner.runFfmpeg([
    "-v",
    "error",
    "-xerror",
    "-i",
    mediaPath,
    "-vn",
    "-map",
    "0:a:0",
    "-f",
    containerFmt,
    "-c:a",
    codecName,
    "-",
  ]);
  const stderrText = textDecoder.decode(res.stderr).trim();
  if (res.code !== 0 || stderrText.length > 0) {
    throw new Error(
      `FFmpeg PCM decode failed for ${mediaPath}: ${stderrText || `exit ${res.code}`}`,
    );
  }
  if (res.stdout.length === 0) {
    throw new Error(`FFmpeg decoded 0 PCM bytes from ${mediaPath}`);
  }
  return res.stdout;
}

/** Extracts attached cover picture bytes from an exported MP3 or FLAC file. */
export async function extractEmbeddedCoverBytes(
  mediaPath: string,
  runner: MediaRunner = defaultMediaRunner,
): Promise<Uint8Array> {
  const res = await runner.runFfmpeg([
    "-v",
    "error",
    "-i",
    mediaPath,
    "-an",
    "-vcodec",
    "copy",
    "-f",
    "image2pipe",
    "-",
  ]);
  if (res.code !== 0) {
    const err = textDecoder.decode(res.stderr).trim();
    throw new Error(
      `FFmpeg cover extraction failed for ${mediaPath}: ${err || `exit ${res.code}`}`,
    );
  }
  if (res.stdout.length === 0) {
    throw new Error(`No embedded cover bytes extracted from ${mediaPath}`);
  }
  return res.stdout;
}

/**
 * Validates the approved stereo master WAV against its recorded SHA-256 and
 * inspects format, stereo channels, sample rate, bit depth, duration, and PCM hash.
 */
export async function validateMasterWav(
  wavPath: string,
  expectedSha256: string,
  runner: MediaRunner = defaultMediaRunner,
): Promise<MasterWavInfo> {
  const targetSha = normalizeSha256(expectedSha256, "approvedWavSha256");
  let actualSha: string;
  try {
    actualSha = await sha256File(wavPath);
  } catch (error) {
    throw new Error(
      `Cannot read approved master WAV '${wavPath}': ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (actualSha !== targetSha) {
    throw new Error(
      `Master WAV checksum mismatch for '${wavPath}' (expected ${targetSha}, got ${actualSha}); recheck approval for changed master`,
    );
  }

  const probe = await probeMedia(wavPath, runner);
  const formatNames = (probe.format?.format_name ?? "").split(",");
  if (!formatNames.includes("wav")) {
    throw new Error(
      `Master file '${wavPath}' is not a WAV container (${probe.format?.format_name})`,
    );
  }

  const audioStreams = (probe.streams ?? []).filter((s) => s.codec_type === "audio");
  if (audioStreams.length !== 1) {
    throw new Error(
      `Master WAV '${wavPath}' must have exactly 1 audio stream (found ${audioStreams.length})`,
    );
  }
  const stream = audioStreams[0];
  if (stream.channels !== 2) {
    throw new Error(`Master WAV '${wavPath}' must be stereo (2 channels, got ${stream.channels})`);
  }
  const sampleRate = Number(stream.sample_rate ?? 0);
  if (mp3SampleRateFor(sampleRate) === undefined) {
    throw new Error(
      `Master WAV '${wavPath}' has unsupported sample rate (${stream.sample_rate}); expected a whole number from ${MIN_MASTER_SAMPLE_RATE} to ${MAX_MASTER_SAMPLE_RATE} Hz for MP3/FLAC export`,
    );
  }
  const bitDepth = parseStreamBitDepth(stream);
  pcmFormatForBitDepth(bitDepth);

  const durationSeconds = Number(stream.duration ?? probe.format?.duration ?? 0);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error(`Master WAV '${wavPath}' has invalid duration (${stream.duration})`);
  }

  const pcmBytes = await decodePcmBytes(wavPath, bitDepth, runner);
  const pcmSha256 = await sha256Bytes(pcmBytes);
  const sampleFrames = pcmBytes.length / (stream.channels * (bitDepth / 8));

  return {
    wavPath,
    sha256: actualSha,
    sampleRate,
    bitDepth,
    channels: stream.channels,
    durationSeconds,
    sampleFrames,
    pcmSha256,
  };
}

/** Validates cover image checksum, magic bytes, and probed image geometry. */
export async function validateCoverImage(
  coverPath: string,
  expectedSha256: string,
  runner: MediaRunner = defaultMediaRunner,
): Promise<CoverInfo> {
  const targetSha = normalizeSha256(expectedSha256, "coverSha256");
  let bytes: Uint8Array;
  try {
    bytes = await Deno.readFile(coverPath);
  } catch (error) {
    throw new Error(
      `Cannot read approved cover image '${coverPath}': ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const actualSha = await sha256Bytes(bytes);
  if (actualSha !== targetSha) {
    throw new Error(
      `Cover artwork checksum mismatch for '${coverPath}' (expected ${targetSha}, got ${actualSha})`,
    );
  }

  const isPng = bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!isPng && !isJpeg) {
    throw new Error(`Cover artwork '${coverPath}' must be a valid PNG or JPEG image`);
  }

  const probe = await probeMedia(coverPath, runner);
  const videoStream = (probe.streams ?? []).find((s) => s.codec_type === "video");
  if (!videoStream || !videoStream.width || !videoStream.height) {
    throw new Error(`Cover artwork '${coverPath}' has no valid image stream`);
  }

  return {
    coverPath,
    ext: isPng ? "png" : "jpg",
    codec: isPng ? "png" : "mjpeg",
    sha256: actualSha,
    sizeBytes: bytes.length,
    width: videoStream.width,
    height: videoStream.height,
  };
}

function metadataArgsFor(tags: PublicTrackTags, format: AudioFormat): string[] {
  const entries: Array<[string, string | undefined]> = [
    ["title", tags.title],
    [format === "mp3" ? "TIT3" : "subtitle", tags.subtitle],
    ["artist", tags.artist],
    ["album_artist", tags.album_artist],
    ["album", tags.album],
    ["composer", tags.composer],
    ["track", tags.track],
    ["date", tags.date],
    [format === "mp3" ? "TSRC" : "isrc", tags.isrc],
  ];
  const args: string[] = [];
  for (const [key, value] of entries) {
    if (value !== undefined) {
      args.push("-metadata", `${key}=${value}`);
    }
  }
  return args;
}

/**
 * Exports one checked audio file (MP3 320 kbps CBR or lossless FLAC preserving
 * master sample rate and bit depth) with embedded cover art and public tags only.
 */
export async function exportTrackFormat(params: {
  master: MasterWavInfo;
  cover: CoverInfo;
  tags: PublicTrackTags;
  format: AudioFormat;
  outputPath: string;
  runner?: MediaRunner;
}): Promise<void> {
  const { master, cover, tags, format, outputPath, runner = defaultMediaRunner } = params;
  const metaArgs = metadataArgsFor(tags, format);
  const args = format === "flac"
    ? [
      "-y",
      "-v",
      "error",
      "-i",
      master.wavPath,
      "-i",
      cover.coverPath,
      "-map",
      "0:a:0",
      "-map",
      "1:v:0",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-c:a",
      "flac",
      "-sample_fmt",
      master.bitDepth === 16 ? "s16" : "s32",
      "-ar",
      String(master.sampleRate),
      "-c:v",
      "copy",
      "-disposition:v:0",
      "attached_pic",
      ...metaArgs,
      outputPath,
    ]
    : [
      "-y",
      "-v",
      "error",
      "-i",
      master.wavPath,
      "-i",
      cover.coverPath,
      "-map",
      "0:a:0",
      "-map",
      "1:v:0",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "320k",
      "-minrate",
      "320k",
      "-maxrate",
      "320k",
      "-ar",
      String(requireMp3SampleRate(master.sampleRate)),
      "-id3v2_version",
      "3",
      "-c:v",
      "copy",
      "-disposition:v:0",
      "attached_pic",
      "-metadata:s:v",
      "title=Album cover",
      "-metadata:s:v",
      "comment=Cover (front)",
      ...metaArgs,
      outputPath,
    ];

  const res = await runner.runFfmpeg(args);
  if (res.code !== 0) {
    const err = textDecoder.decode(res.stderr).trim();
    throw new Error(
      `FFmpeg ${format.toUpperCase()} export failed for '${outputPath}': ${
        err || `exit ${res.code}`
      }`,
    );
  }
}

function normalizeTagMap(raw?: Record<string, string>): Map<string, string> {
  const normalized = new Map<string, string>();
  if (!raw) return normalized;
  for (const [key, value] of Object.entries(raw)) {
    normalized.set(key.toLowerCase(), value);
  }
  return normalized;
}

export interface VerifiedTrackMetadata {
  sizeBytes: number;
  sha256: string;
  durationSeconds: number;
  sampleRate: number;
  bitDepth?: number;
  bitrateBps: number;
  channels: number;
}

/**
 * Verifies an exported MP3 or FLAC track against master audio, format specs,
 * duration, stereo channels, public-only tags, and embedded cover artwork bytes.
 */
export async function verifyExportedTrack(params: {
  filePath: string;
  format: AudioFormat;
  master: MasterWavInfo;
  cover: CoverInfo;
  expectedTags: PublicTrackTags;
  runner?: MediaRunner;
}): Promise<VerifiedTrackMetadata> {
  const { filePath, format, master, cover, expectedTags, runner = defaultMediaRunner } = params;
  const bytes = await Deno.readFile(filePath);
  if (bytes.length === 0) {
    throw new Error(`Exported ${format.toUpperCase()} file '${filePath}' is empty`);
  }
  const fileSha256 = await sha256Bytes(bytes);

  const probe = await probeMedia(filePath, runner);
  if (Array.isArray(probe.chapters) && probe.chapters.length > 0) {
    throw new Error(
      `Exported file '${filePath}' must not contain chapters (found ${probe.chapters.length})`,
    );
  }
  const streams = probe.streams ?? [];
  const audioStream = streams.find((s) => s.codec_type === "audio");
  if (!audioStream) {
    throw new Error(`Exported file '${filePath}' has no audio stream`);
  }
  if (audioStream.channels !== 2) {
    throw new Error(
      `Exported file '${filePath}' must be stereo (2 channels, got ${audioStream.channels})`,
    );
  }
  const sampleRate = Number(audioStream.sample_rate ?? 0);
  const expectedSampleRate = format === "mp3"
    ? requireMp3SampleRate(master.sampleRate)
    : master.sampleRate;
  if (sampleRate !== expectedSampleRate) {
    throw new Error(
      `Exported file '${filePath}' sample rate mismatch (expected ${expectedSampleRate}, got ${sampleRate})`,
    );
  }

  const durationSeconds = Number(audioStream.duration ?? probe.format?.duration ?? 0);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error(`Exported file '${filePath}' has invalid duration (${audioStream.duration})`);
  }
  const maxDurationDelta = format === "flac" ? 0.02 : 0.15;
  if (Math.abs(durationSeconds - master.durationSeconds) > maxDurationDelta) {
    throw new Error(
      `Exported file '${filePath}' duration ${durationSeconds}s deviates from master ${master.durationSeconds}s`,
    );
  }

  let bitrateBps: number;
  let bitDepth: number | undefined;
  if (format === "flac") {
    if (audioStream.codec_name !== "flac") {
      throw new Error(`Expected FLAC codec in '${filePath}', got '${audioStream.codec_name}'`);
    }
    bitDepth = parseStreamBitDepth(audioStream);
    if (bitDepth !== master.bitDepth) {
      throw new Error(
        `FLAC bit depth mismatch in '${filePath}' (expected ${master.bitDepth}, got ${bitDepth})`,
      );
    }
    const decodedPcm = await decodePcmBytes(filePath, master.bitDepth, runner);
    const decodedSha = await sha256Bytes(decodedPcm);
    if (decodedSha !== master.pcmSha256) {
      throw new Error(
        `Decoded FLAC PCM samples do not match master WAV in '${filePath}' (expected ${master.pcmSha256}, got ${decodedSha})`,
      );
    }
    bitrateBps = Number(probe.format?.bit_rate ?? audioStream.bit_rate ?? 0);
  } else {
    if (audioStream.codec_name !== "mp3") {
      throw new Error(`Expected MP3 codec in '${filePath}', got '${audioStream.codec_name}'`);
    }
    bitrateBps = Number(audioStream.bit_rate ?? 0);
    if (bitrateBps !== 320000) {
      throw new Error(
        `MP3 bitrate mismatch in '${filePath}' (expected 320000 bps, got ${bitrateBps})`,
      );
    }
    const decodedMp3Pcm = await decodePcmBytes(filePath, master.bitDepth, runner);
    // FFmpeg decodes a complete export to the master's sample count at the MP3's rate (the
    // master's count scaled when the MP3 was resampled), so any shortfall beyond one MP3
    // frame is audio missing from the end of the song.
    const decodedFrames = decodedMp3Pcm.length / (master.channels * (master.bitDepth / 8));
    const expectedFrames = master.sampleFrames * expectedSampleRate / master.sampleRate;
    if (Math.abs(decodedFrames - expectedFrames) > MP3_FRAME_SAMPLES) {
      throw new Error(
        `Decoded MP3 audio length ${decodedFrames} samples deviates from master ${expectedFrames} samples (${master.sampleFrames} at ${master.sampleRate} Hz, scaled to ${expectedSampleRate} Hz) by more than one MP3 frame (${MP3_FRAME_SAMPLES} samples) in '${filePath}'`,
      );
    }
  }

  // Verify embedded cover artwork stream and exact extracted bytes
  const coverStream = streams.find(
    (s) => s.codec_type === "video" && s.disposition?.attached_pic === 1,
  );
  if (!coverStream) {
    throw new Error(`Exported file '${filePath}' is missing an attached cover picture stream`);
  }
  if (coverStream.width !== cover.width || coverStream.height !== cover.height) {
    throw new Error(
      `Embedded cover dimensions mismatch in '${filePath}' (${coverStream.width}x${coverStream.height} vs ${cover.width}x${cover.height})`,
    );
  }
  const extractedCover = await extractEmbeddedCoverBytes(filePath, runner);
  const extractedCoverSha = await sha256Bytes(extractedCover);
  if (extractedCoverSha !== cover.sha256) {
    throw new Error(
      `Embedded cover bytes mismatch in '${filePath}' (expected ${cover.sha256}, got ${extractedCoverSha})`,
    );
  }

  // Verify public tags round-tripped cleanly with zero unexpected private keys
  const allowedTags = ALLOWED_PUBLIC_TAG_KEYS_BY_FORMAT[format];
  const actualTags = normalizeTagMap(probe.format?.tags);
  for (const [key, value] of actualTags.entries()) {
    if (!allowedTags.has(key)) {
      throw new Error(`Unexpected non-allowlisted tag '${key}' found in '${filePath}'`);
    }
    if (PATH_LEAK_RE.test(value)) {
      throw new Error(`Tag '${key}' in '${filePath}' contains a private file path leak`);
    }
  }

  const expectedEntries: Array<[string, string | undefined]> = [
    ["title", expectedTags.title],
    [format === "mp3" ? "tit3" : "subtitle", expectedTags.subtitle],
    ["artist", expectedTags.artist],
    ["album_artist", expectedTags.album_artist],
    ["album", expectedTags.album],
    ["composer", expectedTags.composer],
    ["track", expectedTags.track],
    ["date", expectedTags.date],
    [format === "mp3" ? "tsrc" : "isrc", expectedTags.isrc],
  ];
  for (const [key, expectedVal] of expectedEntries) {
    const actualVal = actualTags.get(key);
    if (expectedVal === undefined) {
      if (actualVal !== undefined) {
        throw new Error(`Unexpected tag '${key}' ('${actualVal}') in '${filePath}'`);
      }
    } else if (actualVal !== expectedVal) {
      throw new Error(
        `Tag '${key}' mismatch in '${filePath}' (expected '${expectedVal}', got '${actualVal}')`,
      );
    }
  }

  return {
    sizeBytes: bytes.length,
    sha256: fileSha256,
    durationSeconds,
    sampleRate,
    bitDepth,
    bitrateBps,
    channels: audioStream.channels,
  };
}
