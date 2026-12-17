/**
 * Types and contracts for release download preparation ("Download formats" and
 * "Album downloads" in web-jam-music-media-design.md, web-jam-tools#2244).
 */

export type ReleaseType = "single" | "ep" | "studio-album" | "live-album";

export type AudioFormat = "mp3" | "flac";

export interface ReleaseTrackSpec {
  /** 1-based track index in the approved release sequence. */
  trackNumber: number;
  /** Stable catalog recording identifier (distinct per take/version). */
  recordingId: string;
  /** Cleared public song title. */
  title: string;
  /** Optional cleared recording/mix version name (e.g. "Studio", "Live at Stave & Cork"). */
  version?: string;
  /** Publicly cleared writing credits only (never split percentages or private notes). */
  writers: string[];
  /** Optional cleared ISRC identifier. */
  isrc?: string;
  /** Path to the private approved stereo master WAV. */
  masterWavPath: string;
  /** Recorded SHA-256 hex digest of the approved stereo master WAV. */
  approvedWavSha256: string;
  /** Explicit mutual approval flag from Josh and Maria for this master version. */
  bothMusiciansApproved: boolean;
}

export interface ReleaseSpec {
  /** URL-safe release identifier used under audio/releases/<releaseId>/<version>/. */
  releaseId: string;
  /** URL-safe immutable release version segment (e.g. "v1.0.0"). */
  version: string;
  /** Public release title written to the album tag. */
  releaseTitle: string;
  /** Release kind; multi-track releases also stage MP3 and FLAC album/EP ZIP archives. */
  releaseType: ReleaseType;
  /** Primary display artist (e.g. "Josh & Maria Sherman"). */
  artist: string;
  /** Album artist tag (e.g. "Josh & Maria Sherman"). */
  albumArtist: string;
  /** Path to the approved release cover artwork (.png or .jpg/.jpeg). */
  coverPath: string;
  /** Recorded SHA-256 hex digest of the approved cover artwork. */
  coverSha256: string;
  /** Optional release year or ISO date tag (YYYY or YYYY-MM-DD). */
  year?: string;
  /** Ordered approved track list (consecutive 1..N). */
  tracks: ReleaseTrackSpec[];
}

export interface PublicTrackTags {
  title: string;
  subtitle?: string;
  artist: string;
  album_artist: string;
  album: string;
  composer: string;
  track: string;
  date?: string;
  isrc?: string;
}

export interface MasterWavInfo {
  wavPath: string;
  sha256: string;
  sampleRate: number;
  bitDepth: number;
  channels: number;
  durationSeconds: number;
  /**
   * Sample frames per channel the master decodes to; an MP3 export must decode to within one MP3
   * frame of this, scaled to the MP3's sample rate when a higher-rate master was resampled.
   */
  sampleFrames: number;
  pcmSha256: string;
}

export interface CoverInfo {
  coverPath: string;
  ext: "png" | "jpg";
  codec: "png" | "mjpeg";
  sha256: string;
  sizeBytes: number;
  width: number;
  height: number;
}

export interface PreparedTrackFormatArtifact {
  format: AudioFormat;
  trackNumber: number;
  recordingId: string;
  title: string;
  version?: string;
  filename: string;
  sha256: string;
  sizeBytes: number;
  durationSeconds: number;
  sampleRate: number;
  bitDepth?: number;
  bitrateBps: number;
  channels: number;
  coverSha256: string;
  tags: PublicTrackTags;
  reusedFromPrior: boolean;
}

export interface PreparedArchiveArtifact {
  format: AudioFormat;
  filename: string;
  sha256: string;
  sizeBytes: number;
  coverEntryName: string;
  trackFilenames: string[];
  reusedFromPrior: boolean;
}

export interface ReleaseDownloadsManifest {
  releaseId: string;
  version: string;
  releaseTitle: string;
  releaseType: ReleaseType;
  artist: string;
  albumArtist: string;
  coverFilename: string;
  coverSha256: string;
  coverSizeBytes: number;
  tracks: Array<{
    trackNumber: number;
    recordingId: string;
    title: string;
    version?: string;
    writers: string[];
    isrc?: string;
    mp3: PreparedTrackFormatArtifact;
    flac: PreparedTrackFormatArtifact;
  }>;
  archives: {
    mp3?: PreparedArchiveArtifact;
    flac?: PreparedArchiveArtifact;
  };
}

export interface TrackBuildState {
  recordingId: string;
  trackNumber: number;
  fingerprint: string;
  mp3Filename: string;
  mp3Sha256: string;
  flacFilename: string;
  flacSha256: string;
}

export interface ArchiveBuildState {
  filename: string;
  sha256: string;
  fingerprint: string;
}

export interface ReleasePreparationState {
  schemaVersion: 1;
  releaseId: string;
  version: string;
  coverSha256: string;
  coverFilename: string;
  sequenceFingerprint: string;
  tracks: TrackBuildState[];
  archives: {
    mp3?: ArchiveBuildState;
    flac?: ArchiveBuildState;
  };
  manifest: ReleaseDownloadsManifest;
}
