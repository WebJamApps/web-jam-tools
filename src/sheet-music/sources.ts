/**
 * src/sheet-music/sources.ts
 *
 * Reconciles recordings, scans/chord-lyric charts, handwritten melody staves,
 * and musician parts into an arrangement plan while preserving source files
 * and hand edits (web-jam-tools#2172).
 */

import * as path from "@std/path";
import { parseAndLayoutLine, validateSongDefinition } from "./builder.ts";
import { computeSha256Hex, type DocxGuardStatus, inspectExistingDocx } from "./generate_docx.ts";
import type {
  ArrangementSourcesInput,
  ChordLyricSource,
  MelodyNoteEvent,
  MusicianCorrection,
  MusicianPartSource,
  PartOrigin,
  ReconcileOptions,
  RecordingChordCue,
  RecordingSource,
  RequestedArrangementOutput,
  SongDefinition,
  SourceKind,
  StaffScoreScope,
  TimeSignatureSpec,
} from "./types.ts";

const NOTE_SEMITONES: Readonly<Record<string, number>> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

const MELODY_VOICES = new Set(["", "melody", "lead", "vocal", "vocals", "voice", "sung"]);
const MELODY_INSTRUMENTS = new Set(["", "melody", "lead", "vocal", "vocals", "voice"]);

export type ReconciliationStatus =
  | "reconciled"
  | "waiting-for-melody"
  | "missing-melody"
  | "incomplete-release"
  | "selection-required"
  | "missing-lead-sheet-content";

export type SourceMode =
  | "recording-only"
  | "handwritten-staff-only"
  | "both"
  | "chord-only"
  | "musician-parts"
  | "none";

export interface AudioProbeInfo {
  filePath: string;
  durationSeconds?: number;
  codecName?: string;
  channels?: number;
  sampleRate?: number;
  error?: string;
}

export interface SourceFileSnapshot {
  kind: SourceKind;
  label: string;
  originalPath: string;
  workspaceCopyPath: string;
  sha256: string;
  editedByHuman: boolean;
  docxGuardStatus?: DocxGuardStatus;
  preserved: boolean;
}

export interface PrivateWorkspace {
  runId: string;
  rootDir: string;
  sourcesDir: string;
  snapshots: SourceFileSnapshot[];
  audioProbes: AudioProbeInfo[];
  candidateMusicXmlPath?: string;
  cleanedUp: boolean;
}

export interface NoiseFilteredEvent {
  event: MelodyNoteEvent;
  reason:
    | "low-confidence"
    | "short-transient"
    | "non-melody-track"
    | "unpitched-noise"
    | "spurious-overtone";
}

export interface ReconciledNote extends MelodyNoteEvent {
  provenance:
    | "both"
    | "handwritten-staff"
    | "recording"
    | "human-midi"
    | "human-transcription"
    | "human-correction";
  confirmed: boolean;
  chordSymbol?: string;
}

export interface UncertainPassage {
  measure: number;
  beat: number;
  reason:
    | "source-disagreement"
    | "recording-only-addition"
    | "staff-only-addition"
    | "low-confidence-note"
    | "explicit-uncertain"
    | "duration-mismatch";
  detail: string;
  startSeconds?: number;
  endSeconds?: number;
  handwrittenCandidate?: MelodyNoteEvent;
  recordingCandidate?: MelodyNoteEvent;
}

export interface OpenChordWordPosition {
  sectionTitle: string;
  lineIndex: number;
  chord: string;
  word: string;
  matchedToNote?: boolean;
  sungPitchOpen: true;
  sungLengthOpen: true;
}

export interface PartMeasureGap {
  partName: string;
  missingMeasures: number[];
  reason: string;
  leftOpenForMusician: true;
}

export interface OutputPartPlan {
  partName: string;
  role: string;
  origin: PartOrigin | "reconciled-sources" | "open-placeholder";
  notes: ReconciledNote[];
  measuresCovered: number[];
  missingMeasures: number[];
  isExperimental: boolean;
  isOpenPlaceholder: boolean;
}

export interface PerformanceSummary {
  id: string;
  label?: string;
  performanceId?: string;
  audioPath?: string;
  durationSeconds?: number;
  tempoBpm?: number;
  selected?: boolean;
}

export interface LyricWordToken {
  sectionTitle: string;
  lineIndex: number;
  word: string;
  norm: string;
  chord?: string;
  positionIndex?: number;
}

export interface UnappliedCorrection {
  partName: string;
  measure: number;
  beat?: number;
  description?: string;
  reason: string;
}

export interface ReconciliationResult {
  status: ReconciliationStatus;
  sourceMode: SourceMode;
  requestedOutput: RequestedArrangementOutput;
  staffScope: StaffScoreScope;
  releaseMode: boolean;
  melodyEstablished: boolean;
  arrangementReady: boolean;
  leadSheetAvailable: boolean;
  leadSheetDefinition?: SongDefinition;
  missingLeadSheetInputs?: string[];
  waitingFor?:
    | "melody-source"
    | "missing-parts"
    | "recording-selection"
    | "lyrics-and-chords";
  sungNotePitchesOpen: boolean;
  sungNoteLengthsOpen: boolean;
  openChordWordPositions: OpenChordWordPosition[];
  chordCues?: RecordingChordCue[];
  distinctPerformances: PerformanceSummary[];
  confirmedNotes: ReconciledNote[];
  uncertainPassages: UncertainPassage[];
  noiseFiltered: NoiseFilteredEvent[];
  parts: OutputPartPlan[];
  experimentalParts: OutputPartPlan[];
  excludedAiExperiments: { id: string; partName: string; reason: string }[];
  missingParts: PartMeasureGap[];
  missingMelodyMeasures: number[];
  appliedCorrections: { partName: string; measure: number; description?: string }[];
  unappliedCorrections: UnappliedCorrection[];
  generatedAccompanimentCount: number;
  sourceSnapshots: SourceFileSnapshot[];
  audioProbes: AudioProbeInfo[];
  sourcesPreserved: boolean;
  musicXml?: string;
  workspaceDir?: string;
  candidateMusicXmlPath?: string;
}

/**
 * Parses a scientific pitch string (e.g. "C4", "F#4", "Bb4") into a MIDI note number.
 */
export function parsePitchToMidi(pitch: string): number | null {
  const match = pitch.trim().match(/^([A-Ga-g])(#{1,2}|b{1,2})?(-?\d+)$/);
  if (!match) return null;
  const letter = match[1].toUpperCase();
  const accidental = match[2] ?? "";
  const octave = Number(match[3]);
  const base = NOTE_SEMITONES[letter];
  if (base === undefined || !Number.isInteger(octave)) return null;
  let offset = 0;
  for (const ch of accidental) {
    offset += ch === "#" ? 1 : -1;
  }
  const midi = (octave + 1) * 12 + base + offset;
  return midi >= 0 && midi <= 127 ? midi : null;
}

/**
 * Converts a pitch string or MIDI number into MusicXML pitch elements.
 */
export function toMusicXmlPitch(
  pitch: string,
  fallbackMidi?: number,
): { step: string; alter: number; octave: number } {
  const match = pitch.trim().match(/^([A-Ga-g])(#{1,2}|b{1,2})?(-?\d+)$/);
  if (match) {
    const step = match[1].toUpperCase();
    const accidental = match[2] ?? "";
    const octave = Number(match[3]);
    let alter = 0;
    for (const ch of accidental) {
      alter += ch === "#" ? 1 : -1;
    }
    return { step, alter, octave };
  }
  const midi = fallbackMidi !== undefined && Number.isFinite(fallbackMidi)
    ? Math.max(0, Math.min(127, Math.round(fallbackMidi)))
    : 60;
  const steps = ["C", "C", "D", "D", "E", "F", "F", "G", "G", "A", "A", "B"];
  const alters = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0];
  const pc = ((midi % 12) + 12) % 12;
  return {
    step: steps[pc],
    alter: alters[pc],
    octave: Math.floor(midi / 12) - 1,
  };
}

function getEventMidi(event: MelodyNoteEvent): number | null {
  if (typeof event.midi === "number" && Number.isFinite(event.midi)) {
    return Math.round(event.midi);
  }
  return parsePitchToMidi(event.pitch);
}

function arePitchesEnharmonicEqual(a: MelodyNoteEvent, b: MelodyNoteEvent): boolean {
  const midiA = getEventMidi(a);
  const midiB = getEventMidi(b);
  if (midiA !== null && midiB !== null) {
    return midiA === midiB;
  }
  return a.pitch.trim().toUpperCase() === b.pitch.trim().toUpperCase();
}

/**
 * Probes an audio file on disk using local `ffprobe` for duration, channels, and sample rate.
 */
export async function probeAudioFile(filePath: string): Promise<AudioProbeInfo> {
  try {
    const cmd = new Deno.Command("ffprobe", {
      args: [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_name,channels,sample_rate",
        "-of",
        "json",
        filePath,
      ],
      stdout: "piped",
      stderr: "piped",
    });
    const out = await cmd.output();
    if (!out.success) {
      const errText = new TextDecoder().decode(out.stderr).trim();
      return { filePath, error: errText || `ffprobe exited with status ${out.code}` };
    }
    const raw = JSON.parse(new TextDecoder().decode(out.stdout)) as {
      format?: { duration?: string };
      streams?: Array<{ codec_name?: string; channels?: number; sample_rate?: string }>;
    };
    const stream = raw.streams?.[0];
    const durationNum = raw.format?.duration ? Number(raw.format.duration) : undefined;
    const sampleRateNum = stream?.sample_rate ? Number(stream.sample_rate) : undefined;
    return {
      filePath,
      durationSeconds: Number.isFinite(durationNum) ? durationNum : undefined,
      codecName: stream?.codec_name,
      channels: typeof stream?.channels === "number" ? stream.channels : undefined,
      sampleRate: Number.isFinite(sampleRateNum) ? sampleRateNum : undefined,
    };
  } catch (err) {
    return {
      filePath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface DeclaredPathEntry {
  kind: SourceKind;
  label: string;
  filePath: string;
  editedByHuman?: boolean;
}

/**
 * Collects every declared filesystem path referenced inside an ArrangementSourcesInput.
 */
export function collectDeclaredSourcePaths(input: ArrangementSourcesInput): DeclaredPathEntry[] {
  const entries: DeclaredPathEntry[] = [];
  for (const rec of input.recordings ?? []) {
    if (rec.audioPath) {
      entries.push({
        kind: "recording",
        label: rec.label ?? rec.id,
        filePath: rec.audioPath,
      });
    }
  }
  for (const staff of input.handwrittenStaves ?? []) {
    if (staff.filePath) {
      entries.push({
        kind: "handwritten-staff",
        label: staff.label ?? staff.id,
        filePath: staff.filePath,
        editedByHuman: staff.editedByHuman,
      });
    }
  }
  if (input.chordLyricSheet?.filePath) {
    entries.push({
      kind: "chord-lyric-sheet",
      label: input.chordLyricSheet.label ?? input.chordLyricSheet.id,
      filePath: input.chordLyricSheet.filePath,
      editedByHuman: input.chordLyricSheet.editedByHuman,
    });
  }
  for (const part of input.musicianParts ?? []) {
    if (part.filePath) {
      entries.push({
        kind: "musician-part",
        label: part.partName || part.id,
        filePath: part.filePath,
        editedByHuman: part.editedByHuman,
      });
    }
  }
  if (input.existingMasterPath) {
    entries.push({
      kind: "score-master",
      label: "existing-master",
      filePath: input.existingMasterPath,
      editedByHuman: true,
    });
  }
  return entries;
}

async function canonicalPath(filePath: string, depth = 0): Promise<string> {
  if (depth > 40) {
    throw new Error(`Too many symbolic link levels while checking path: ${filePath}`);
  }
  const resolved = path.resolve(filePath);
  try {
    return await Deno.realPath(resolved);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) {
      throw err;
    }
  }
  try {
    const st = await Deno.lstat(resolved);
    if (st.isSymlink) {
      const target = await Deno.readLink(resolved);
      return await canonicalPath(path.resolve(path.dirname(resolved), target), depth + 1);
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) {
      throw err;
    }
  }
  const missing: string[] = [];
  let cursor = resolved;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    missing.unshift(path.basename(cursor));
    cursor = parent;
    try {
      const realBase = await Deno.realPath(cursor);
      return path.join(realBase, ...missing);
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) {
        throw err;
      }
    }
  }
}

/** What is at `filePath` (following symbolic links), or `null` when there is nothing there. */
async function statIfPresent(filePath: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.stat(filePath);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }
}

/**
 * Returns the conflicting protected path if `outputPath` is the CLI input file or any declared
 * source/master file, whether by resolved path or as a hard link to it (a second name with the
 * same device and inode, which a resolved path does not reveal); returns `null` when safe to
 * write. A path with no file yet creates a new file and cannot overwrite a source, so it is safe
 * without reading the folder it is in.
 */
export async function findConflictingOutputPath(
  outputPath: string,
  input: ArrangementSourcesInput,
  cliInputPath?: string,
): Promise<string | null> {
  const outStat = await statIfPresent(outputPath);
  if (!outStat) return null;
  const outResolved = await canonicalPath(outputPath);
  const candidates = collectDeclaredSourcePaths(input).map((e) => e.filePath);
  if (cliInputPath) candidates.push(cliInputPath);

  for (const protectedPath of candidates) {
    if (await canonicalPath(protectedPath) === outResolved) {
      return protectedPath;
    }
    const protectedStat = await statIfPresent(protectedPath);
    if (
      protectedStat && outStat.ino !== null && protectedStat.dev === outStat.dev &&
      protectedStat.ino === outStat.ino
    ) {
      return protectedPath;
    }
  }
  return null;
}

/**
 * Creates a private temporary conversion workspace `/tmp/sheet-music-<run>/`
 * holding copies of input files and SHA-256 fingerprints so original sources
 * and hand edits remain byte-for-byte untouched.
 */
export async function preparePrivateWorkspace(
  input: ArrangementSourcesInput,
  options?: { workspaceBaseDir?: string; probeAudio?: boolean },
): Promise<PrivateWorkspace> {
  const baseDir = options?.workspaceBaseDir ?? Deno.env.get("TMPDIR") ?? "/tmp";
  await Deno.mkdir(baseDir, { recursive: true });
  const runId = crypto.randomUUID().slice(0, 8);
  const rootDir = await Deno.makeTempDir({ dir: baseDir, prefix: `sheet-music-${runId}-` });
  const sourcesDir = path.join(rootDir, "sources");
  await Deno.mkdir(sourcesDir, { recursive: true });

  const entries = collectDeclaredSourcePaths(input);
  const seenByPath = new Map<string, SourceFileSnapshot>();
  const snapshots: SourceFileSnapshot[] = [];
  const audioProbes: AudioProbeInfo[] = [];

  try {
    let index = 0;
    for (const entry of entries) {
      const resolvedPath = path.resolve(entry.filePath);
      const existing = seenByPath.get(resolvedPath);
      if (existing) {
        snapshots.push(existing);
        continue;
      }
      index += 1;
      const bytes = await Deno.readFile(resolvedPath);
      const sha256 = await computeSha256Hex(bytes);
      const safeName = `${String(index).padStart(2, "0")}-${
        path.basename(resolvedPath).replace(/[^a-zA-Z0-9._-]/g, "_")
      }`;
      const copyPath = path.join(sourcesDir, safeName);
      await Deno.writeFile(copyPath, bytes);

      let docxGuardStatus: DocxGuardStatus | undefined;
      let editedByHuman = Boolean(entry.editedByHuman);
      if (resolvedPath.toLowerCase().endsWith(".docx")) {
        const inspected = await inspectExistingDocx(resolvedPath);
        docxGuardStatus = inspected.status;
        if (inspected.status === "modified" || inspected.status === "untagged") {
          editedByHuman = true;
        }
      }

      if (options?.probeAudio && entry.kind === "recording") {
        audioProbes.push(await probeAudioFile(copyPath));
      }

      const snapshot: SourceFileSnapshot = {
        kind: entry.kind,
        label: entry.label,
        originalPath: resolvedPath,
        workspaceCopyPath: copyPath,
        sha256,
        editedByHuman,
        docxGuardStatus,
        preserved: true,
      };
      seenByPath.set(resolvedPath, snapshot);
      snapshots.push(snapshot);
    }
  } catch (err) {
    await Deno.remove(rootDir, { recursive: true }).catch(() => undefined);
    throw err;
  }

  return {
    runId,
    rootDir,
    sourcesDir,
    snapshots,
    audioProbes,
    cleanedUp: false,
  };
}

/**
 * Re-reads every original source file and verifies its SHA-256 matches the
 * starting fingerprint so source files and hand edits are guaranteed intact.
 */
export async function verifySourcePreservation(
  snapshots: SourceFileSnapshot[],
): Promise<{ ok: boolean; snapshots: SourceFileSnapshot[]; violations: string[] }> {
  const violations: string[] = [];
  const verified: SourceFileSnapshot[] = [];

  for (const snap of snapshots) {
    try {
      const currentBytes = await Deno.readFile(snap.originalPath);
      const currentSha = await computeSha256Hex(currentBytes);
      const intact = currentSha === snap.sha256;
      if (!intact) {
        violations.push(
          `Source modified during run: ${snap.originalPath} (expected ${snap.sha256}, found ${currentSha})`,
        );
      }
      verified.push({ ...snap, preserved: intact });
    } catch (err) {
      violations.push(
        `Source unreadable during verification: ${snap.originalPath} (${
          err instanceof Error ? err.message : String(err)
        })`,
      );
      verified.push({ ...snap, preserved: false });
    }
  }

  return { ok: violations.length === 0, snapshots: verified, violations };
}

/**
 * Verifies every source and stops the run when one changed or cannot be read. Every path that
 * returns a result, early ones included, calls this, so none can report success over a lost source.
 */
async function requireSourcePreservation(
  snapshots: SourceFileSnapshot[],
): Promise<Awaited<ReturnType<typeof verifySourcePreservation>>> {
  const preservation = await verifySourcePreservation(snapshots);
  if (!preservation.ok) {
    throw new Error(`Source preservation check failed: ${preservation.violations.join("; ")}`);
  }
  return preservation;
}

/**
 * Cleans up the private temporary conversion workspace directory.
 */
export async function cleanupPrivateWorkspace(workspace: PrivateWorkspace): Promise<void> {
  if (workspace.cleanedUp) return;
  await Deno.remove(workspace.rootDir, { recursive: true }).catch(() => undefined);
  workspace.cleanedUp = true;
}

/** True for an event on the sung-melody track, false for a harmony, piano or other backing track. */
function isMelodyTrackEvent(event: MelodyNoteEvent): boolean {
  return MELODY_VOICES.has((event.voice ?? "").trim().toLowerCase()) &&
    MELODY_INSTRUMENTS.has((event.instrument ?? "").trim().toLowerCase());
}

/**
 * Filters raw detected recording events to separate likely sung melody notes
 * from transient noise, accompaniment/harmony voices, low-confidence hits, and overtones.
 */
export function filterRecordingNotes(
  notes: MelodyNoteEvent[],
  options?: { minConfidence?: number; minDurationBeats?: number },
): { kept: MelodyNoteEvent[]; filtered: NoiseFilteredEvent[] } {
  const minConfidence = options?.minConfidence ?? 0.35;
  const minDurationBeats = options?.minDurationBeats ?? 0.125;
  const preliminary: MelodyNoteEvent[] = [];
  const filtered: NoiseFilteredEvent[] = [];

  for (const event of notes) {
    if (!isMelodyTrackEvent(event)) {
      filtered.push({ event, reason: "non-melody-track" });
      continue;
    }
    if (typeof event.confidence === "number" && event.confidence < minConfidence) {
      filtered.push({ event, reason: "low-confidence" });
      continue;
    }
    if (!Number.isFinite(event.durationBeats) || event.durationBeats < minDurationBeats) {
      filtered.push({ event, reason: "short-transient" });
      continue;
    }
    if (getEventMidi(event) === null) {
      filtered.push({ event, reason: "unpitched-noise" });
      continue;
    }
    preliminary.push(event);
  }

  // Group by (measure, quantized beat) to eliminate spurious overtone/backing duplicates.
  const slotGroups = new Map<string, MelodyNoteEvent[]>();
  for (const event of preliminary) {
    const slotKey = `${event.measure}:${Math.round(event.beat * 8) / 8}`;
    const list = slotGroups.get(slotKey) ?? [];
    list.push(event);
    slotGroups.set(slotKey, list);
  }

  const kept: MelodyNoteEvent[] = [];
  for (const group of slotGroups.values()) {
    if (group.length === 1) {
      kept.push(group[0]);
      continue;
    }
    const sorted = [...group].sort((a, b) => {
      const confDiff = (b.confidence ?? 0.8) - (a.confidence ?? 0.8);
      if (Math.abs(confDiff) > 0.001) return confDiff;
      const aMelody = MELODY_VOICES.has((a.voice ?? "").trim().toLowerCase()) && a.voice ? 1 : 0;
      const bMelody = MELODY_VOICES.has((b.voice ?? "").trim().toLowerCase()) && b.voice ? 1 : 0;
      if (aMelody !== bMelody) return bMelody - aMelody;
      return (getEventMidi(b) ?? 0) - (getEventMidi(a) ?? 0);
    });
    kept.push(sorted[0]);
    for (let i = 1; i < sorted.length; i++) {
      filtered.push({ event: sorted[i], reason: "spurious-overtone" });
    }
  }

  kept.sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  return { kept, filtered };
}

interface ChordWordExtraction {
  song: SongDefinition;
  positions: OpenChordWordPosition[];
  lyricWords: LyricWordToken[];
}

function extractChordWordModel(chordSheet: ChordLyricSource): ChordWordExtraction {
  const song = validateSongDefinition(chordSheet.song);
  const positions: OpenChordWordPosition[] = [];
  const lyricWords: LyricWordToken[] = [];
  const mode = song.metadata.mode ?? (song.metadata.capo ? "dual-tier" : "single-tier");

  for (const section of song.sections) {
    for (let lineIdx = 0; lineIdx < section.lines.length; lineIdx++) {
      const line = section.lines[lineIdx];
      const rendered = parseAndLayoutLine(line, { mode, capo: song.metadata.capo });
      for (const r of rendered) {
        const spans: Array<{ start: number; end: number; word: string; lyricWordIdx: number }> = [];
        const wordRegex = /\S+/g;
        let wMatch: RegExpExecArray | null;
        while ((wMatch = wordRegex.exec(r.lyrics)) !== null) {
          const word = wMatch[0];
          const lyricWordIdx = lyricWords.length;
          lyricWords.push({
            sectionTitle: section.title,
            lineIndex: lineIdx,
            word,
            norm: normalizeWord(word),
          });
          spans.push({
            start: wMatch.index,
            end: wMatch.index + word.length,
            word,
            lyricWordIdx,
          });
        }

        const chordRow = (r.guitarChords || r.chords || "").trimEnd();
        const chordRegex = /\S+/g;
        let cMatch: RegExpExecArray | null;
        while ((cMatch = chordRegex.exec(chordRow)) !== null) {
          const col = cMatch.index;
          const chord = cMatch[0];
          const matchedSpan = spans.find((sp) => col >= sp.start && col <= sp.end);
          const word = matchedSpan
            ? matchedSpan.word
            : col >= r.lyrics.length
            ? "<line-end>"
            : "<gap>";
          const posIdx = positions.length;
          positions.push({
            sectionTitle: section.title,
            lineIndex: lineIdx,
            chord,
            word,
            sungPitchOpen: true,
            sungLengthOpen: true,
          });
          if (matchedSpan && lyricWords[matchedSpan.lyricWordIdx].positionIndex === undefined) {
            lyricWords[matchedSpan.lyricWordIdx].chord = chord;
            lyricWords[matchedSpan.lyricWordIdx].positionIndex = posIdx;
          }
        }
      }
    }
  }

  return { song, positions, lyricWords };
}

/**
 * Extracts and validates chord-over-word placements from a guitar chord & lyric sheet.
 * Each placement leaves sung pitches and durations explicitly open.
 */
export function extractChordWordPositions(
  chordSheet: ChordLyricSource,
): { song: SongDefinition; positions: OpenChordWordPosition[] } {
  const { song, positions } = extractChordWordModel(chordSheet);
  return { song, positions };
}

function collectUncertainFromNotes(
  notes: MelodyNoteEvent[],
  candidateField: "handwrittenCandidate" | "recordingCandidate",
): UncertainPassage[] {
  const uncertain: UncertainPassage[] = [];
  for (const note of notes) {
    if (note.uncertain) {
      uncertain.push({
        measure: note.measure,
        beat: note.beat,
        reason: "explicit-uncertain",
        detail:
          `Marked uncertain on pitch ${note.pitch} at measure ${note.measure}, beat ${note.beat}`,
        startSeconds: note.startSeconds,
        endSeconds: note.endSeconds,
        [candidateField]: note,
      });
    } else if (typeof note.confidence === "number" && note.confidence < 0.7) {
      uncertain.push({
        measure: note.measure,
        beat: note.beat,
        reason: "low-confidence-note",
        detail: `Low pitch confidence (${note.confidence.toFixed(2)}) for ${note.pitch}`,
        startSeconds: note.startSeconds,
        endSeconds: note.endSeconds,
        [candidateField]: note,
      });
    }
  }
  return uncertain;
}

interface ReconcileSecondaryOptions {
  maxBeatDelta: number;
  primaryProvenance: ReconciledNote["provenance"];
  primaryLabel: string;
  secondaryLabel: string;
  secondaryCandidateField: "handwrittenCandidate" | "recordingCandidate";
  primaryMissingReason: UncertainPassage["reason"];
  secondaryAdditionReason: UncertainPassage["reason"];
  appendNonOverlappingSecondary: boolean;
}

function notesOverlapInMeasure(a: MelodyNoteEvent, b: MelodyNoteEvent): boolean {
  if (a.measure !== b.measure) return false;
  const aStart = a.beat - 1;
  const aEnd = aStart + Math.max(0, a.durationBeats);
  const bStart = b.beat - 1;
  const bEnd = bStart + Math.max(0, b.durationBeats);
  return aStart < bEnd - 1e-6 && bStart < aEnd - 1e-6;
}

function reconcilePrimaryWithSecondary(
  primaryNotes: MelodyNoteEvent[],
  secondaryNotes: MelodyNoteEvent[],
  opts: ReconcileSecondaryOptions,
): { notes: ReconciledNote[]; uncertain: UncertainPassage[] } {
  const sortedPrimary = [...primaryNotes].sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  const sortedSecondary = [...secondaryNotes].sort((a, b) =>
    a.measure - b.measure || a.beat - b.beat
  );
  const usedSecIndices = new Set<number>();
  const notes: ReconciledNote[] = [];
  const uncertain: UncertainPassage[] = [];

  for (const pNote of sortedPrimary) {
    let bestIdx = -1;
    let bestDelta = Infinity;
    for (let idx = 0; idx < sortedSecondary.length; idx++) {
      if (usedSecIndices.has(idx)) continue;
      const sNote = sortedSecondary[idx];
      if (sNote.measure !== pNote.measure) continue;
      const delta = Math.abs(sNote.beat - pNote.beat);
      if (delta <= opts.maxBeatDelta && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = idx;
      }
    }

    if (bestIdx === -1) {
      notes.push({
        ...pNote,
        uncertain: opts.primaryProvenance === "handwritten-staff" ? true : pNote.uncertain,
        provenance: opts.primaryProvenance,
        confirmed: opts.primaryProvenance !== "handwritten-staff",
      });
      uncertain.push({
        measure: pNote.measure,
        beat: pNote.beat,
        reason: pNote.uncertain ? "explicit-uncertain" : opts.primaryMissingReason,
        detail:
          `${opts.primaryLabel} note ${pNote.pitch} at m.${pNote.measure} beat ${pNote.beat} has no matching note in the ${opts.secondaryLabel.toLowerCase()}`,
        startSeconds: pNote.startSeconds,
        endSeconds: pNote.endSeconds,
        handwrittenCandidate: opts.primaryProvenance === "handwritten-staff" ? pNote : undefined,
      });
      continue;
    }

    usedSecIndices.add(bestIdx);
    const sNote = sortedSecondary[bestIdx];
    const pitchMatch = arePitchesEnharmonicEqual(pNote, sNote);
    const durationDelta = Math.abs(pNote.durationBeats - sNote.durationBeats);

    if (pitchMatch && durationDelta <= 0.5 && !pNote.uncertain && !sNote.uncertain) {
      notes.push({
        ...pNote,
        lyric: pNote.lyric ?? sNote.lyric,
        startSeconds: pNote.startSeconds ?? sNote.startSeconds,
        endSeconds: pNote.endSeconds ?? sNote.endSeconds,
        provenance: opts.primaryProvenance === "handwritten-staff"
          ? "both"
          : opts.primaryProvenance,
        confirmed: true,
      });
      continue;
    }

    const reason = !pitchMatch
      ? "source-disagreement"
      : durationDelta > 0.5
      ? "duration-mismatch"
      : "explicit-uncertain";

    notes.push({
      ...pNote,
      lyric: pNote.lyric ?? sNote.lyric,
      startSeconds: pNote.startSeconds ?? sNote.startSeconds,
      endSeconds: pNote.endSeconds ?? sNote.endSeconds,
      uncertain: true,
      provenance: opts.primaryProvenance,
      confirmed: opts.primaryProvenance !== "handwritten-staff",
    });

    const discrepancy: UncertainPassage = {
      measure: pNote.measure,
      beat: pNote.beat,
      reason,
      detail: !pitchMatch
        ? `${opts.primaryLabel} has ${pNote.pitch} while ${opts.secondaryLabel.toLowerCase()} has ${sNote.pitch}`
        : `${opts.primaryLabel} duration (${pNote.durationBeats}) differs from ${opts.secondaryLabel.toLowerCase()} (${sNote.durationBeats})`,
      startSeconds: sNote.startSeconds ?? pNote.startSeconds,
      endSeconds: sNote.endSeconds ?? pNote.endSeconds,
      handwrittenCandidate: opts.primaryProvenance === "handwritten-staff" ? pNote : undefined,
      [opts.secondaryCandidateField]: sNote,
    };
    uncertain.push(discrepancy);
  }

  for (let idx = 0; idx < sortedSecondary.length; idx++) {
    if (usedSecIndices.has(idx)) continue;
    const sNote = sortedSecondary[idx];
    const overlapsPrimary = sortedPrimary.some((pNote) => notesOverlapInMeasure(pNote, sNote));
    if (opts.appendNonOverlappingSecondary && !overlapsPrimary) {
      notes.push({
        ...sNote,
        provenance: opts.secondaryCandidateField === "handwrittenCandidate"
          ? "handwritten-staff"
          : "recording",
        confirmed: false,
      });
    }
    uncertain.push({
      measure: sNote.measure,
      beat: sNote.beat,
      reason: sNote.uncertain
        ? "explicit-uncertain"
        : typeof sNote.confidence === "number" && sNote.confidence < 0.7
        ? "low-confidence-note"
        : opts.secondaryAdditionReason,
      detail:
        `${opts.secondaryLabel} contains note ${sNote.pitch} absent from ${opts.primaryLabel} at m.${sNote.measure} beat ${sNote.beat}`,
      startSeconds: sNote.startSeconds,
      endSeconds: sNote.endSeconds,
      [opts.secondaryCandidateField]: sNote,
    });
  }

  notes.sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  uncertain.sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  return { notes, uncertain };
}

function resolveRequestedPartNames(
  staffScope: StaffScoreScope,
  explicitParts?: string[],
): string[] {
  if (explicitParts && explicitParts.length > 0) {
    return [...explicitParts];
  }
  switch (staffScope) {
    case "melody":
      return ["melody"];
    case "harmony":
      return ["harmony"];
    case "melody-and-harmony":
      return ["melody", "harmony"];
    case "piano-and-voices":
      return ["melody", "harmony", "piano"];
  }
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, "");
}

/**
 * Attaches chord symbols ONLY when timing (`RecordingChordCue`, at most one closest note per cue)
 * or unambiguous full-lyric word alignment establishes the correspondence. Repeated or ambiguous
 * lyric words stay explicitly open instead of jumping to an earlier or later matching word.
 */
function alignTimedChordsAndMatchingWords(
  notes: ReconciledNote[],
  timedChords: RecordingChordCue[],
  chordPositions: OpenChordWordPosition[],
  lyricWords: LyricWordToken[] = [],
): { notes: ReconciledNote[]; positions: OpenChordWordPosition[] } {
  const updatedPositions = chordPositions.map((p) => ({ ...p }));
  const claimedByNote = new Map<number, { chord: string; lyric?: string }>();

  // 1. Bind each timed chord cue to at most one closest unclaimed note within 0.25 beat.
  for (const cue of timedChords) {
    let bestNoteIdx = -1;
    let bestDelta = Infinity;
    for (let i = 0; i < notes.length; i++) {
      if (claimedByNote.has(i)) continue;
      if (notes[i].measure !== cue.measure) continue;
      const delta = Math.abs(cue.beat - notes[i].beat);
      if (delta <= 0.25 + 1e-6 && delta < bestDelta - 1e-6) {
        bestDelta = delta;
        bestNoteIdx = i;
      }
    }
    if (bestNoteIdx !== -1) {
      claimedByNote.set(bestNoteIdx, { chord: cue.chord, lyric: cue.lyric });
    }
  }

  // 2. Align texted notes against the full lyric word stream (including unchorded words).
  const matchedWordChordByNote = new Map<number, string>();
  const textedNotes: Array<{ noteIdx: number; norm: string }> = [];
  for (let i = 0; i < notes.length; i++) {
    const rawLyric = notes[i].lyric ?? claimedByNote.get(i)?.lyric;
    if (!rawLyric) continue;
    const norm = normalizeWord(rawLyric);
    if (norm.length > 0) {
      textedNotes.push({ noteIdx: i, norm });
    }
  }

  if (textedNotes.length > 0 && lyricWords.length > 0) {
    const nLen = textedNotes.length;
    const mLen = lyricWords.length;
    const pref: number[][] = Array.from({ length: nLen + 1 }, () => new Array(mLen + 1).fill(0));
    const suff: number[][] = Array.from({ length: nLen + 1 }, () => new Array(mLen + 1).fill(0));

    for (let i = 1; i <= nLen; i++) {
      for (let j = 1; j <= mLen; j++) {
        if (textedNotes[i - 1].norm === lyricWords[j - 1].norm) {
          pref[i][j] = Math.max(pref[i - 1][j - 1] + 1, pref[i - 1][j], pref[i][j - 1]);
        } else {
          pref[i][j] = Math.max(pref[i - 1][j], pref[i][j - 1]);
        }
      }
    }
    for (let i = nLen - 1; i >= 0; i--) {
      for (let j = mLen - 1; j >= 0; j--) {
        if (textedNotes[i].norm === lyricWords[j].norm) {
          suff[i][j] = Math.max(suff[i + 1][j + 1] + 1, suff[i + 1][j], suff[i][j + 1]);
        } else {
          suff[i][j] = Math.max(suff[i + 1][j], suff[i][j + 1]);
        }
      }
    }

    const bestScore = pref[nLen][mLen];
    if (bestScore > 0) {
      const edgesByRank = new Map<number, Array<{ a: number; b: number }>>();
      for (let i = 0; i < nLen; i++) {
        for (let j = 0; j < mLen; j++) {
          if (
            textedNotes[i].norm === lyricWords[j].norm &&
            pref[i][j] + 1 + suff[i + 1][j + 1] === bestScore
          ) {
            const rank = pref[i][j];
            const list = edgesByRank.get(rank) ?? [];
            list.push({ a: i, b: j });
            edgesByRank.set(rank, list);
          }
        }
      }

      for (let r = 0; r < bestScore; r++) {
        const candidates = edgesByRank.get(r);
        if (!candidates || candidates.length !== 1) continue;
        const { a, b } = candidates[0];
        const noteIdx = textedNotes[a].noteIdx;
        const token = lyricWords[b];
        if (token.chord && !claimedByNote.has(noteIdx)) {
          matchedWordChordByNote.set(noteIdx, token.chord);
          if (token.positionIndex !== undefined) {
            updatedPositions[token.positionIndex].matchedToNote = true;
          }
        } else if (
          token.chord &&
          token.positionIndex !== undefined &&
          claimedByNote.get(noteIdx)?.chord === token.chord
        ) {
          updatedPositions[token.positionIndex].matchedToNote = true;
        }
      }
    }
  }

  const updatedNotes = notes.map((note, idx) => {
    const timed = claimedByNote.get(idx);
    if (timed) {
      return {
        ...note,
        chordSymbol: timed.chord,
        lyric: note.lyric ?? timed.lyric,
      };
    }
    const wordChord = matchedWordChordByNote.get(idx);
    if (wordChord) {
      return {
        ...note,
        chordSymbol: wordChord,
      };
    }
    return note;
  });

  return { notes: updatedNotes, positions: updatedPositions };
}

function buildLeadSheetFromRecording(
  title: string,
  composer: string | undefined,
  notes: ReconciledNote[],
  chords: RecordingChordCue[],
): SongDefinition | undefined {
  const timeline: Array<{ measure: number; beat: number; chord?: string; lyric?: string }> = [];
  for (const note of notes) {
    const cue = chords.find(
      (c) => c.measure === note.measure && Math.abs(c.beat - note.beat) <= 0.25,
    );
    const chord = cue?.chord;
    const lyric = note.lyric ?? cue?.lyric;
    if (chord || lyric) {
      timeline.push({ measure: note.measure, beat: note.beat, chord, lyric });
    }
  }
  for (const cue of chords) {
    const already = timeline.some(
      (t) => t.measure === cue.measure && Math.abs(t.beat - cue.beat) <= 0.25,
    );
    if (!already && (cue.chord || cue.lyric)) {
      timeline.push({
        measure: cue.measure,
        beat: cue.beat,
        chord: cue.chord,
        lyric: cue.lyric,
      });
    }
  }
  if (timeline.length === 0) return undefined;
  const hasAnyWord = timeline.some((t) => Boolean(t.lyric && t.lyric.trim()));
  const hasAnyChord = timeline.some((t) => Boolean(t.chord && t.chord.trim()));
  if (!hasAnyWord || !hasAnyChord) return undefined;

  timeline.sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  const byMeasure = new Map<number, typeof timeline>();
  for (const item of timeline) {
    const list = byMeasure.get(item.measure) ?? [];
    list.push(item);
    byMeasure.set(item.measure, list);
  }
  const tokens: string[] = [];
  for (const [, items] of [...byMeasure.entries()].sort((a, b) => a[0] - b[0])) {
    const parts = items.map((item) => {
      const marker = item.chord ? `[${item.chord}]` : "";
      const word = item.lyric ? item.lyric.trim() : "";
      return `${marker}${word}`;
    }).filter((s) => s.length > 0);
    if (parts.length > 0) tokens.push(parts.join(" "));
  }
  if (tokens.length === 0) return undefined;

  const song: SongDefinition = {
    metadata: { title, composer, mode: "single-tier" },
    sections: [{ title: "SONG", lines: [{ lyrics: tokens.join(" ") }] }],
  };
  return validateSongDefinition(song);
}

function normalizeOriginToProvenance(origin: PartOrigin): ReconciledNote["provenance"] {
  switch (origin) {
    case "human-midi":
      return "human-midi";
    case "human-correction":
      return "human-correction";
    case "human-transcription":
      return "human-transcription";
    case "recording-draft":
    case "ai-experiment":
      return "recording";
  }
}

interface ActiveAppliedCorrection {
  uid: number;
  partName: string;
  measure: number;
  beat?: number;
  description?: string;
  isDeletion: boolean;
  remainingNotes: number;
}

interface TrackedCorrectionNote extends ReconciledNote {
  _corrUid?: number;
}

function applyCorrectionsToNotes(
  partName: string,
  baseNotes: ReconciledNote[],
  corrections: MusicianCorrection[],
): {
  notes: ReconciledNote[];
  applied: { partName: string; measure: number; description?: string }[];
  unapplied: UnappliedCorrection[];
  settled: Array<{ measure: number; beat?: number }>;
} {
  const partCorrections = corrections.filter(
    (c) => c.partName.toLowerCase() === partName.toLowerCase(),
  );
  if (partCorrections.length === 0) {
    return { notes: baseNotes, applied: [], unapplied: [], settled: [] };
  }

  let updated: TrackedCorrectionNote[] = baseNotes.map((n) => ({ ...n }));
  const active: ActiveAppliedCorrection[] = [];
  const unapplied: UnappliedCorrection[] = [];
  const settled: Array<{ measure: number; beat?: number }> = [];
  let nextUid = 1;

  for (const corr of partCorrections) {
    if (!Array.isArray(corr.replacementNotes)) {
      unapplied.push({
        partName,
        measure: corr.measure,
        beat: corr.beat,
        description: corr.description,
        reason: "Correction omitted replacementNotes array",
      });
      continue;
    }

    const matchesTarget = (n: TrackedCorrectionNote) =>
      n.measure === corr.measure &&
      (corr.beat === undefined || Math.abs(n.beat - corr.beat) < 0.01);

    const matchedNotes = updated.filter(matchesTarget);
    if (corr.replacementNotes.length === 0 && matchedNotes.length === 0) {
      unapplied.push({
        partName,
        measure: corr.measure,
        beat: corr.beat,
        description: corr.description,
        reason: `No matching note found to delete on ${partName} m.${corr.measure}${
          corr.beat !== undefined ? ` beat ${corr.beat}` : ""
        }`,
      });
      continue;
    }

    for (const removed of matchedNotes) {
      if (removed._corrUid !== undefined) {
        const owner = active.find((a) => a.uid === removed._corrUid);
        if (owner) owner.remainingNotes = Math.max(0, owner.remainingNotes - 1);
      }
    }
    updated = updated.filter((n) => !matchesTarget(n));

    const supersededReason = corr.beat === undefined
      ? `Superseded by later whole-measure correction on ${partName} m.${corr.measure}`
      : `Superseded by later correction on ${partName} m.${corr.measure} beat ${corr.beat}`;

    for (let idx = active.length - 1; idx >= 0; idx--) {
      const prev = active[idx];
      if (prev.measure !== corr.measure) continue;
      const allReplaced = !prev.isDeletion && prev.remainingNotes === 0;
      const deletionCovered = prev.isDeletion &&
        (corr.beat === undefined ||
          (prev.beat !== undefined && Math.abs(prev.beat - corr.beat) < 0.01));
      if (allReplaced || deletionCovered) {
        active.splice(idx, 1);
        unapplied.push({
          partName,
          measure: prev.measure,
          beat: prev.beat,
          description: prev.description,
          reason: supersededReason,
        });
      }
    }

    const uid = nextUid;
    nextUid += 1;
    for (const rep of corr.replacementNotes) {
      updated.push({
        ...rep,
        provenance: "human-correction",
        confirmed: true,
        _corrUid: uid,
      });
    }
    const desc = corr.description ??
      (corr.replacementNotes.length === 0 ? `Deleted note(s) at m.${corr.measure}` : undefined);
    active.push({
      uid,
      partName,
      measure: corr.measure,
      beat: corr.beat,
      description: desc,
      isDeletion: corr.replacementNotes.length === 0,
      remainingNotes: corr.replacementNotes.length,
    });
    settled.push({ measure: corr.measure, beat: corr.beat });
  }

  const cleaned: ReconciledNote[] = updated.map(({ _corrUid: _, ...rest }) => rest);
  cleaned.sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  const applied = active.map((a) => ({
    partName: a.partName,
    measure: a.measure,
    description: a.description,
  }));
  return { notes: cleaned, applied, unapplied, settled };
}

const XML_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => XML_ENTITIES[ch]);
}

function classifyChordKind(qualityRaw: string): string {
  const q = qualityRaw.trim();
  const qLower = q.toLowerCase();
  if (q === "ø" || q.startsWith("ø") || q === "m7b5" || qLower === "min7b5") {
    return "half-diminished";
  }
  if (q === "°7" || qLower.startsWith("dim7")) return "diminished-seventh";
  if (q === "°" || qLower.startsWith("dim")) return "diminished";
  if (qLower.startsWith("aug") || q.startsWith("+")) return "augmented";
  if (q === "mMaj7" || qLower === "mmaj7" || qLower === "minmaj7") return "major-minor";

  // Check major forms ("M...", "maj...") BEFORE minor ("m...", "min...") so "CM", "Cmaj", "Cmaj6" never turn minor.
  if (q.startsWith("M13") || qLower.startsWith("maj13")) return "major-13th";
  if (q.startsWith("M11") || qLower.startsWith("maj11")) return "major-11th";
  if (q.startsWith("M9") || qLower.startsWith("maj9")) return "major-ninth";
  if (q.startsWith("M7") || qLower.startsWith("maj7") || q.startsWith("Δ")) return "major-seventh";
  if (q.startsWith("M6") || qLower.startsWith("maj6")) return "major-sixth";
  if (q === "M" || qLower === "maj" || q.startsWith("M(") || qLower.startsWith("maj")) {
    return "major";
  }

  const isMinorQuality = qLower.startsWith("min") ||
    (q.startsWith("m") && !qLower.startsWith("maj"));
  if (isMinorQuality) {
    if (q.startsWith("m13") || qLower.startsWith("min13")) return "minor-13th";
    if (q.startsWith("m11") || qLower.startsWith("min11")) return "minor-11th";
    if (q.startsWith("m9") || qLower.startsWith("min9")) return "minor-ninth";
    if (q.startsWith("m7") || qLower.startsWith("min7")) return "minor-seventh";
    if (q.startsWith("m6") || qLower.startsWith("min6")) return "minor-sixth";
    return "minor";
  }

  if (qLower.startsWith("sus2")) return "suspended-second";
  if (qLower.startsWith("sus")) return "suspended-fourth";
  if (qLower.startsWith("13")) return "dominant-13th";
  if (qLower.startsWith("11")) return "dominant-11th";
  if (qLower.startsWith("9")) return "dominant-ninth";
  if (qLower.startsWith("7")) return "dominant";
  if (qLower.startsWith("6")) return "major-sixth";
  if (qLower === "5") return "power";
  return "major";
}

function renderHarmonyTag(chordSymbol: string): string {
  const trimmed = chordSymbol.trim();
  const slashMatch = trimmed.match(/^(.*)\/([A-G](?:#|b)?)$/);
  const mainPart = slashMatch ? slashMatch[1] : trimmed;
  const match = mainPart.match(/^([A-G])(#|b)?(.*)$/);
  if (!match) return "";
  const rootStep = match[1];
  const rootAlter = match[2] === "#" ? 1 : match[2] === "b" ? -1 : 0;
  const qualityRaw = match[3] ?? "";
  const bassToken = slashMatch?.[2];
  const bassStep = bassToken?.[0];
  const bassAlter = bassToken?.[1] === "#" ? 1 : bassToken?.[1] === "b" ? -1 : 0;
  const kind = classifyChordKind(qualityRaw);

  const lines = [
    "      <harmony>",
    `        <root><root-step>${rootStep}</root-step>${
      rootAlter !== 0 ? `<root-alter>${rootAlter}</root-alter>` : ""
    }</root>`,
    `        <kind text="${escapeXml(chordSymbol)}">${kind}</kind>`,
  ];
  if (bassStep) {
    lines.push(
      `        <bass><bass-step>${bassStep}</bass-step>${
        bassAlter !== 0 ? `<bass-alter>${bassAlter}</bass-alter>` : ""
      }</bass>`,
    );
  }
  lines.push("      </harmony>");
  return lines.join("\n");
}

function renderNoteXml(
  note: ReconciledNote,
  dur: number,
  isChordTone: boolean,
  voiceNumber: number,
  emitHarmony = true,
): string[] {
  const lines: string[] = [];
  if (emitHarmony && note.chordSymbol) {
    const harmony = renderHarmonyTag(note.chordSymbol);
    if (harmony) lines.push(harmony);
  }
  const xmlPitch = toMusicXmlPitch(note.pitch, note.midi);
  lines.push("      <note>");
  if (isChordTone) {
    lines.push("        <chord/>");
  }
  lines.push(
    `        <pitch><step>${xmlPitch.step}</step>${
      xmlPitch.alter !== 0 ? `<alter>${xmlPitch.alter}</alter>` : ""
    }<octave>${xmlPitch.octave}</octave></pitch>`,
  );
  lines.push(`        <duration>${dur}</duration>`);
  if (note.tieStart) {
    lines.push('        <tie type="start"/>');
  }
  if (note.tieStop) {
    lines.push('        <tie type="stop"/>');
  }
  lines.push(`        <voice>${voiceNumber}</voice>`);
  if (note.lyric) {
    lines.push(`        <lyric number="1"><text>${escapeXml(note.lyric)}</text></lyric>`);
  }
  lines.push("      </note>");
  return lines;
}

interface PlacedXmlNote {
  note: ReconciledNote;
  measure: number;
  startDivs: number;
  durDivs: number;
}

interface VoiceGroup {
  startDivs: number;
  durDivs: number;
  items: PlacedXmlNote[];
}

interface PackedVoice {
  voiceNumber: number;
  cursorDivs: number;
  groups: VoiceGroup[];
}

interface MeasureChordCue {
  measure: number;
  startDivs: number;
  chord: string;
}

function splitAndPlacePartNotes(
  notes: ReconciledNote[],
  beatDivs: number,
  measureDuration: number,
): PlacedXmlNote[] {
  const placed: PlacedXmlNote[] = [];
  for (const note of notes) {
    const startRaw = Math.max(0, Math.round((note.beat - 1) * beatDivs));
    const totalDur = Math.max(1, Math.round(note.durationBeats * beatDivs));

    if (note.measure === 0 && startRaw + totalDur <= measureDuration) {
      placed.push({ note, measure: 0, startDivs: startRaw, durDivs: totalDur });
      continue;
    }

    let curMeasure = note.measure >= 1 ? note.measure + Math.floor(startRaw / measureDuration) : 0;
    let curStart = note.measure >= 1 ? startRaw % measureDuration : startRaw;
    let remaining = totalDur;
    let chunkIndex = 0;

    while (remaining > 0) {
      const space = Math.max(1, measureDuration - curStart);
      const dur = Math.min(remaining, space);
      const isFirst = chunkIndex === 0;
      const isLast = remaining - dur === 0;
      placed.push({
        note: {
          ...note,
          lyric: isFirst ? note.lyric : undefined,
          chordSymbol: isFirst ? note.chordSymbol : undefined,
          tieStart: !isLast ? true : note.tieStart,
          tieStop: !isFirst ? true : note.tieStop,
        },
        measure: curMeasure,
        startDivs: curStart,
        durDivs: dur,
      });
      remaining -= dur;
      curMeasure += 1;
      curStart = 0;
      chunkIndex += 1;
    }
  }
  return placed;
}

function packMeasureIntoVoices(events: PlacedXmlNote[]): PackedVoice[] {
  const sorted = [...events].sort(
    (a, b) =>
      a.startDivs - b.startDivs ||
      b.durDivs - a.durDivs ||
      (getEventMidi(a.note) ?? 0) - (getEventMidi(b.note) ?? 0),
  );
  const voices: PackedVoice[] = [];

  for (const ev of sorted) {
    const chordGroupTarget = voices.find((v) => {
      const last = v.groups[v.groups.length - 1];
      return (
        last &&
        last.startDivs === ev.startDivs &&
        last.durDivs === ev.durDivs &&
        (last.items[0].note.voice ?? "") === (ev.note.voice ?? "")
      );
    });
    if (chordGroupTarget) {
      chordGroupTarget.groups[chordGroupTarget.groups.length - 1].items.push(ev);
      continue;
    }

    const freeVoice = voices.find((v) => v.cursorDivs <= ev.startDivs);
    if (freeVoice) {
      freeVoice.groups.push({ startDivs: ev.startDivs, durDivs: ev.durDivs, items: [ev] });
      freeVoice.cursorDivs = ev.startDivs + ev.durDivs;
      continue;
    }

    voices.push({
      voiceNumber: voices.length + 1,
      cursorDivs: ev.startDivs + ev.durDivs,
      groups: [{ startDivs: ev.startDivs, durDivs: ev.durDivs, items: [ev] }],
    });
  }

  return voices;
}

function emitRestSpanWithCues(
  lines: string[],
  fromDivs: number,
  toDivs: number,
  voiceNumber: number,
  cuesInSpan: MeasureChordCue[],
): void {
  if (toDivs <= fromDivs) return;
  const cuesByPos = new Map<number, MeasureChordCue[]>();
  for (const cue of cuesInSpan) {
    if (cue.startDivs >= fromDivs && cue.startDivs < toDivs) {
      const list = cuesByPos.get(cue.startDivs) ?? [];
      list.push(cue);
      cuesByPos.set(cue.startDivs, list);
    }
  }
  const splitPoints = [...cuesByPos.keys()].sort((a, b) => a - b);
  let cursor = fromDivs;
  for (const pos of splitPoints) {
    if (pos > cursor) {
      lines.push(
        `      <note><rest/><duration>${
          pos - cursor
        }</duration><voice>${voiceNumber}</voice></note>`,
      );
    }
    for (const cue of cuesByPos.get(pos) ?? []) {
      const h = renderHarmonyTag(cue.chord);
      if (h) lines.push(h);
    }
    cursor = pos;
  }
  if (toDivs > cursor) {
    lines.push(
      `      <note><rest/><duration>${
        toDivs - cursor
      }</duration><voice>${voiceNumber}</voice></note>`,
    );
  }
}

function computePickupDuration(placedByPart: PlacedXmlNote[][], measureDuration: number): number {
  let maxEnd = 0;
  for (const partEvents of placedByPart) {
    for (const ev of partEvents) {
      if (ev.measure === 0) {
        const endDivs = ev.startDivs + ev.durDivs;
        if (endDivs > maxEnd) maxEnd = endDivs;
      }
    }
  }
  return maxEnd > 0 ? Math.min(measureDuration, maxEnd) : 0;
}

/**
 * Generates an interchange MusicXML 4.0 document for the established score parts,
 * honoring measure 0 pickup alignment across parts, triplet-exact `divisions=24` timing,
 * multi-voice `<backup>` packing, barline tie splitting, off-note chord cues, and
 * explicit open rest measures where release parts have missing measures.
 */
export function buildReconciliationMusicXml(
  songTitle: string,
  parts: OutputPartPlan[],
  totalMeasures: number,
  timeSignature: TimeSignatureSpec = { beats: 4, beatType: 4 },
  chordCues: RecordingChordCue[] = [],
): string {
  const divisions = 24;
  const beatDivs = (divisions * 4) / timeSignature.beatType;
  const measureDuration = Math.max(1, Math.round(timeSignature.beats * beatDivs));
  const safeParts = parts.filter((p) => !p.isExperimental);
  const placedByPart = safeParts.map((p) =>
    splitAndPlacePartNotes(p.notes, beatDivs, measureDuration)
  );

  let effectiveTotal = Math.max(1, totalMeasures);
  for (const partEvents of placedByPart) {
    for (const ev of partEvents) {
      if (ev.measure > effectiveTotal) effectiveTotal = ev.measure;
    }
  }
  for (const cue of chordCues) {
    if (cue.measure > effectiveTotal) effectiveTotal = cue.measure;
  }

  const pickupDuration = computePickupDuration(placedByPart, measureDuration);
  const hasPickup = pickupDuration > 0 || chordCues.some((c) => c.measure === 0);
  const startMeasure = hasPickup ? 0 : 1;
  const effectivePickupDur = pickupDuration > 0 ? pickupDuration : beatDivs;

  // Build unattached cues (not already attached onto a note on the lead part).
  const leadPlaced = placedByPart[0] ?? [];
  const tolDivs = Math.round(0.25 * beatDivs);
  const extraCuesByMeasure = new Map<number, MeasureChordCue[]>();
  for (const cue of chordCues) {
    const startDivs = Math.max(0, Math.round((cue.beat - 1) * beatDivs));
    const alreadyOnLeadNote = leadPlaced.some(
      (ev) =>
        ev.measure === cue.measure &&
        ev.note.chordSymbol === cue.chord &&
        Math.abs(ev.startDivs - startDivs) <= tolDivs,
    );
    if (!alreadyOnLeadNote) {
      const list = extraCuesByMeasure.get(cue.measure) ?? [];
      list.push({ measure: cue.measure, startDivs, chord: cue.chord });
      extraCuesByMeasure.set(cue.measure, list);
    }
  }

  const partListXml = safeParts
    .map(
      (part, idx) =>
        `    <score-part id="P${idx + 1}"><part-name>${
          escapeXml(part.partName)
        }</part-name></score-part>`,
    )
    .join("\n");

  const partBodies = safeParts
    .map((part, partIdx) => {
      const partEvents = placedByPart[partIdx];
      const measuresXml: string[] = [];

      for (let m = startMeasure; m <= effectiveTotal; m++) {
        const targetMeasureDuration = m === 0 ? effectivePickupDur : measureDuration;
        const implicitAttr = m === 0 ? ' implicit="yes"' : "";
        const lines: string[] = [`    <measure number="${m}"${implicitAttr}>`];
        if (m === startMeasure) {
          lines.push(
            `      <attributes><divisions>${divisions}</divisions><time><beats>${timeSignature.beats}</beats><beat-type>${timeSignature.beatType}</beat-type></time></attributes>`,
          );
        }

        const mEvents = partEvents.filter((ev) => ev.measure === m);
        const measureExtraCues = partIdx === 0 ? [...(extraCuesByMeasure.get(m) ?? [])] : [];

        if (mEvents.length === 0) {
          if (part.missingMeasures.includes(m) || part.isOpenPlaceholder) {
            lines.push(
              `      <direction placement="above"><direction-type><words>Open for musician (${
                escapeXml(part.partName)
              })</words></direction-type></direction>`,
            );
          }
          if (measureExtraCues.length > 0) {
            emitRestSpanWithCues(lines, 0, targetMeasureDuration, 1, measureExtraCues);
          } else if (m === 0) {
            lines.push(
              `      <note><rest/><duration>${targetMeasureDuration}</duration><voice>1</voice></note>`,
            );
          } else {
            lines.push(
              `      <note><rest measure="yes"/><duration>${targetMeasureDuration}</duration></note>`,
            );
          }
        } else {
          const voices = packMeasureIntoVoices(mEvents);
          for (let vIdx = 0; vIdx < voices.length; vIdx++) {
            const voice = voices[vIdx];
            if (vIdx > 0) {
              lines.push(`      <backup><duration>${targetMeasureDuration}</duration></backup>`);
            }
            let cursor = 0;
            for (const group of voice.groups) {
              if (group.startDivs > cursor) {
                const restCues = vIdx === 0
                  ? measureExtraCues.filter((c) =>
                    c.startDivs >= cursor && c.startDivs < group.startDivs
                  )
                  : [];
                emitRestSpanWithCues(lines, cursor, group.startDivs, voice.voiceNumber, restCues);
              }
              if (vIdx === 0) {
                for (const c of measureExtraCues) {
                  if (c.startDivs === group.startDivs) {
                    const h = renderHarmonyTag(c.chord);
                    if (h) lines.push(h);
                  }
                }
              }
              for (let nIdx = 0; nIdx < group.items.length; nIdx++) {
                lines.push(
                  ...renderNoteXml(
                    group.items[nIdx].note,
                    group.durDivs,
                    nIdx > 0,
                    voice.voiceNumber,
                    nIdx === 0,
                  ),
                );
              }
              cursor = group.startDivs + group.durDivs;
              if (vIdx === 0) {
                const insideCues = measureExtraCues
                  .filter((c) => c.startDivs > group.startDivs && c.startDivs < cursor)
                  .sort((a, b) => a.startDivs - b.startDivs);
                if (insideCues.length > 0) {
                  let pos = cursor;
                  for (const cue of insideCues) {
                    const delta = pos - cue.startDivs;
                    if (delta > 0) {
                      lines.push(`      <backup><duration>${delta}</duration></backup>`);
                    } else if (delta < 0) {
                      lines.push(`      <forward><duration>${-delta}</duration></forward>`);
                    }
                    const h = renderHarmonyTag(cue.chord);
                    if (h) lines.push(h);
                    pos = cue.startDivs;
                  }
                  if (cursor > pos) {
                    lines.push(`      <forward><duration>${cursor - pos}</duration></forward>`);
                  }
                }
              }
            }
            if (cursor < targetMeasureDuration) {
              const tailCues = vIdx === 0
                ? measureExtraCues.filter((c) =>
                  c.startDivs >= cursor && c.startDivs < targetMeasureDuration
                )
                : [];
              emitRestSpanWithCues(
                lines,
                cursor,
                targetMeasureDuration,
                voice.voiceNumber,
                tailCues,
              );
            }
          }
        }
        lines.push("    </measure>");
        measuresXml.push(lines.join("\n"));
      }
      return `  <part id="P${partIdx + 1}">\n${measuresXml.join("\n")}\n  </part>`;
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<score-partwise version="4.0">',
    `  <work><work-title>${escapeXml(songTitle)}</work-title></work>`,
    "  <part-list>",
    partListXml,
    "  </part-list>",
    partBodies,
    "</score-partwise>",
    "",
  ].join("\n");
}

function noteSpannedMeasures(note: MelodyNoteEvent, beatsPerMeasure: number): number[] {
  if (!Number.isInteger(note.measure) || note.measure < 1) return [];
  const startOffset = Math.max(0, note.beat - 1);
  const endOffset = startOffset + Math.max(0.01, note.durationBeats) - 1e-6;
  const spanCount = Math.floor(endOffset / Math.max(1, beatsPerMeasure)) + 1;
  const spanned: number[] = [];
  for (let i = 0; i < spanCount; i++) {
    spanned.push(note.measure + i);
  }
  return spanned;
}

function resolveTotalMeasures(
  explicitTotal: number | undefined,
  noteCollections: MelodyNoteEvent[][],
  partSources: MusicianPartSource[],
  beatsPerMeasure = 4,
): number {
  let maxMeasure = explicitTotal ?? 0;
  for (const list of noteCollections) {
    for (const note of list) {
      if (note.measure > maxMeasure) maxMeasure = note.measure;
      for (const m of noteSpannedMeasures(note, beatsPerMeasure)) {
        if (m > maxMeasure) maxMeasure = m;
      }
    }
  }
  for (const p of partSources) {
    if (p.totalMeasures && p.totalMeasures > maxMeasure) maxMeasure = p.totalMeasures;
    for (const m of p.measuresCovered ?? []) {
      if (m > maxMeasure) maxMeasure = m;
    }
  }
  return Math.max(maxMeasure, 1);
}

function findMissingMeasures(covered: Set<number>, totalMeasures: number): number[] {
  const missing: number[] = [];
  for (let m = 1; m <= totalMeasures; m++) {
    if (!covered.has(m)) missing.push(m);
  }
  return missing;
}

function validateNoteMeasures(notes: MelodyNoteEvent[], label: string): void {
  for (const note of notes) {
    if (!Number.isInteger(note.measure) || note.measure < 0) {
      throw new Error(`Invalid measure ${note.measure} on ${label}`);
    }
  }
}

function partitionExperiments(
  recordings: RecordingSource[],
  handwrittenStaves: NonNullable<ArrangementSourcesInput["handwrittenStaves"]>,
  musicianParts: MusicianPartSource[],
  releaseMode: boolean,
): {
  eligibleRecordings: RecordingSource[];
  eligibleStaves: NonNullable<ArrangementSourcesInput["handwrittenStaves"]>;
  humanPartSources: MusicianPartSource[];
  experimentalParts: OutputPartPlan[];
  excludedAiExperiments: { id: string; partName: string; reason: string }[];
} {
  const excludedAiExperiments: { id: string; partName: string; reason: string }[] = [];
  const experimentalParts: OutputPartPlan[] = [];
  const humanPartSources: MusicianPartSource[] = [];

  for (const part of musicianParts) {
    if (part.origin === "ai-experiment") {
      if (releaseMode) {
        excludedAiExperiments.push({
          id: part.id,
          partName: part.partName,
          reason: "AI experiment excluded from release sources per 'Making the music'",
        });
      } else {
        const covered = [...new Set(part.notes.map((n) => n.measure))].sort((a, b) => a - b);
        experimentalParts.push({
          partName: part.partName,
          role: part.role,
          origin: "ai-experiment",
          notes: part.notes.map((n) => ({
            ...n,
            provenance: "recording",
            confirmed: false,
          })),
          measuresCovered: covered,
          missingMeasures: [],
          isExperimental: true,
          isOpenPlaceholder: false,
        });
      }
    } else {
      humanPartSources.push(part);
    }
  }

  const eligibleRecordings: RecordingSource[] = [];
  for (const r of recordings) {
    if (r.origin === "ai-experiment") {
      if (releaseMode) {
        excludedAiExperiments.push({
          id: r.id,
          partName: "melody",
          reason: "AI experiment recording excluded from release sources",
        });
      } else {
        const covered = [...new Set(r.notes.map((n) => n.measure))].sort((a, b) => a - b);
        experimentalParts.push({
          partName: r.label ?? r.id,
          role: "melody",
          origin: "ai-experiment",
          notes: r.notes.map((n) => ({
            ...n,
            provenance: "recording",
            confirmed: false,
          })),
          measuresCovered: covered,
          missingMeasures: [],
          isExperimental: true,
          isOpenPlaceholder: false,
        });
      }
    } else {
      eligibleRecordings.push(r);
    }
  }

  const eligibleStaves: NonNullable<ArrangementSourcesInput["handwrittenStaves"]> = [];
  for (const s of handwrittenStaves) {
    if (s.origin === "ai-experiment") {
      if (releaseMode) {
        excludedAiExperiments.push({
          id: s.id,
          partName: "melody",
          reason: "AI experiment staff excluded from release sources",
        });
      } else {
        const covered = [...new Set(s.notes.map((n) => n.measure))].sort((a, b) => a - b);
        experimentalParts.push({
          partName: s.label ?? s.id,
          role: "melody",
          origin: "ai-experiment",
          notes: s.notes.map((n) => ({
            ...n,
            provenance: "recording",
            confirmed: false,
          })),
          measuresCovered: covered,
          missingMeasures: [],
          isExperimental: true,
          isOpenPlaceholder: false,
        });
      }
    } else {
      eligibleStaves.push(s);
    }
  }

  return {
    eligibleRecordings,
    eligibleStaves,
    humanPartSources,
    experimentalParts,
    excludedAiExperiments,
  };
}

/**
 * Reconciles recordings, handwritten melody staves, guitar chord/lyric sheets,
 * and human musician parts according to "Sources for an arrangement" and "Making the music".
 */
export async function reconcileArrangementSources(
  input: ArrangementSourcesInput,
  options: ReconcileOptions = {},
): Promise<ReconciliationResult> {
  const recordings = input.recordings ?? [];
  const handwrittenStaves = input.handwrittenStaves ?? [];
  const musicianParts = input.musicianParts ?? [];
  const chordSheet = input.chordLyricSheet;

  if (
    recordings.length === 0 &&
    handwrittenStaves.length === 0 &&
    musicianParts.length === 0 &&
    !chordSheet
  ) {
    throw new Error(
      "No arrangement sources provided: supply a recording, a handwritten staff, a chord-lyric sheet, or musician parts.",
    );
  }

  const releaseMode = Boolean(options.releaseMode);
  const requestedOutput: RequestedArrangementOutput = options.requestedOutput ?? "staff-score";
  const staffScope: StaffScoreScope = options.staffScope ?? "melody";
  const maxBeatDelta = options.maxBeatDelta ?? 0.25;
  const allCorrections: MusicianCorrection[] = [
    ...(input.corrections ?? []),
    ...handwrittenStaves.flatMap((s) => s.corrections ?? []),
  ];

  const workspace = await preparePrivateWorkspace(input, {
    workspaceBaseDir: options.workspaceBaseDir,
    probeAudio: options.probeAudio,
  });

  try {
    // 1. Inspect chord & lyric sheet first so syntax errors fail closed.
    let openChordWordPositions: OpenChordWordPosition[] = [];
    let lyricWords: LyricWordToken[] = [];
    let validatedSong: SongDefinition | undefined;
    if (chordSheet) {
      const extracted = extractChordWordModel(chordSheet);
      validatedSong = extracted.song;
      openChordWordPositions = extracted.positions;
      lyricWords = extracted.lyricWords;
    }

    const probeByPath = new Map<string, AudioProbeInfo>();
    for (const snap of workspace.snapshots) {
      if (snap.kind === "recording") {
        const probe = workspace.audioProbes.find((p) => p.filePath === snap.workspaceCopyPath);
        if (probe) probeByPath.set(snap.originalPath, probe);
      }
    }

    const {
      eligibleRecordings,
      eligibleStaves,
      humanPartSources,
      experimentalParts,
      excludedAiExperiments,
    } = partitionExperiments(recordings, handwrittenStaves, musicianParts, releaseMode);

    // 2. Enforce distinct performance selection when a recording ID is given or multiple eligible recordings exist.
    let activeRecordings: RecordingSource[] = eligibleRecordings;
    if (options.selectedRecordingId) {
      const match = eligibleRecordings.find(
        (r) =>
          r.id === options.selectedRecordingId || r.performanceId === options.selectedRecordingId,
      );
      if (!match) {
        const available = eligibleRecordings.length > 0
          ? eligibleRecordings.map((r) => r.id).join(", ")
          : "(none)";
        throw new Error(
          `Unknown selectedRecordingId "${options.selectedRecordingId}": available IDs: ${available}`,
        );
      }
      activeRecordings = [match];
    } else if (eligibleRecordings.length > 1) {
      const distinctPerformances: PerformanceSummary[] = recordings.map((rec) => {
        const probed = rec.audioPath ? probeByPath.get(path.resolve(rec.audioPath)) : undefined;
        return {
          id: rec.id,
          label: rec.label,
          performanceId: rec.performanceId,
          audioPath: rec.audioPath,
          durationSeconds: rec.durationSeconds ?? probed?.durationSeconds,
          tempoBpm: rec.tempoBpm,
          selected: false,
        };
      });
      const preservation = await requireSourcePreservation(workspace.snapshots);
      return {
        status: "selection-required",
        sourceMode: "recording-only",
        requestedOutput,
        staffScope,
        releaseMode,
        melodyEstablished: false,
        arrangementReady: false,
        leadSheetAvailable: Boolean(validatedSong),
        leadSheetDefinition: validatedSong,
        waitingFor: "recording-selection",
        sungNotePitchesOpen: true,
        sungNoteLengthsOpen: true,
        openChordWordPositions,
        distinctPerformances,
        confirmedNotes: [],
        uncertainPassages: [],
        noiseFiltered: [],
        parts: [],
        experimentalParts,
        excludedAiExperiments,
        missingParts: [],
        missingMelodyMeasures: [],
        appliedCorrections: [],
        unappliedCorrections: [],
        generatedAccompanimentCount: 0,
        sourceSnapshots: preservation.snapshots,
        audioProbes: workspace.audioProbes,
        sourcesPreserved: preservation.ok,
        workspaceDir: options.keepWorkspace ? workspace.rootDir : undefined,
      };
    }

    const activeIds = new Set(activeRecordings.map((r) => r.id));
    const distinctPerformances: PerformanceSummary[] = recordings.map((rec) => {
      const probed = rec.audioPath ? probeByPath.get(path.resolve(rec.audioPath)) : undefined;
      return {
        id: rec.id,
        label: rec.label,
        performanceId: rec.performanceId,
        audioPath: rec.audioPath,
        durationSeconds: rec.durationSeconds ?? probed?.durationSeconds,
        tempoBpm: rec.tempoBpm,
        selected: activeIds.has(rec.id),
      };
    });

    // 3. Chord-lyric-only input case: Word lead sheet available; arrangement waits for melody source.
    if (
      chordSheet &&
      activeRecordings.length === 0 &&
      eligibleStaves.length === 0 &&
      humanPartSources.length === 0
    ) {
      const preservation = await requireSourcePreservation(workspace.snapshots);
      return {
        status: "waiting-for-melody",
        sourceMode: "chord-only",
        requestedOutput,
        staffScope,
        releaseMode,
        melodyEstablished: false,
        arrangementReady: false,
        leadSheetAvailable: true,
        leadSheetDefinition: validatedSong,
        waitingFor: "melody-source",
        sungNotePitchesOpen: true,
        sungNoteLengthsOpen: true,
        openChordWordPositions,
        distinctPerformances,
        confirmedNotes: [],
        uncertainPassages: [],
        noiseFiltered: [],
        parts: [],
        experimentalParts,
        excludedAiExperiments,
        missingParts: [],
        missingMelodyMeasures: [],
        appliedCorrections: [],
        unappliedCorrections: [],
        generatedAccompanimentCount: 0,
        sourceSnapshots: preservation.snapshots,
        audioProbes: workspace.audioProbes,
        sourcesPreserved: preservation.ok,
        workspaceDir: options.keepWorkspace ? workspace.rootDir : undefined,
      };
    }

    // 4. Filter active recording notes and validate handwritten staff / human part pitches.
    const rawRecNotes = activeRecordings.flatMap((r) => r.notes);
    validateNoteMeasures(rawRecNotes, "recording");
    const { kept: cleanRecNotes, filtered: noiseFiltered } = filterRecordingNotes(rawRecNotes, {
      minConfidence: options.minConfidence,
      minDurationBeats: options.minDurationBeats,
    });

    const rawHandNotes = eligibleStaves.flatMap((s) => s.notes);
    validateNoteMeasures(rawHandNotes, "handwritten staff");
    for (const hNote of rawHandNotes) {
      if (getEventMidi(hNote) === null) {
        throw new Error(
          `Invalid pitch "${hNote.pitch}" on handwritten staff at m.${hNote.measure}`,
        );
      }
    }

    const humanMelodyPart = humanPartSources.find(
      (p) => p.role.toLowerCase() === "melody" || p.partName.toLowerCase() === "melody",
    );
    if (humanMelodyPart) {
      validateNoteMeasures(humanMelodyPart.notes, humanMelodyPart.partName);
    }

    const hasRecordingMelody = cleanRecNotes.length > 0;
    const hasHandwrittenMelody = rawHandNotes.length > 0;
    const hasHumanPartMelody = (humanMelodyPart?.notes.length ?? 0) > 0;
    const songTitle = input.songTitle ?? validatedSong?.metadata.title ??
      activeRecordings[0]?.label ?? eligibleStaves[0]?.label ?? "Untitled Arrangement";
    const composer = input.composer ?? validatedSong?.metadata.composer;
    const timeSig = eligibleStaves[0]?.timeSignature ?? activeRecordings[0]?.timeSignature ??
      { beats: 4, beatType: 4 };
    const timedChords = activeRecordings.flatMap((r) => r.chords ?? []);

    // 5. Missing melody gate: still build any recording chord+lyric lead sheet, and succeed when
    //    `requestedOutput === "lead-sheet"` because a chord/lyric sheet needs no melody pitches.
    if (!hasRecordingMelody && !hasHandwrittenMelody && !hasHumanPartMelody) {
      // Only sung-melody-track notes carry words into the lead sheet, as when there is a melody:
      // a harmony or piano track's syllables are not the song's lyric.
      const melodyTrackNotes = rawRecNotes.filter(isMelodyTrackEvent);
      const noMelodyRawNotes: ReconciledNote[] = melodyTrackNotes.map((n) => ({
        ...n,
        provenance: "recording" as const,
        confirmed: false,
      }));
      const derivedLeadSheet = validatedSong ??
        buildLeadSheetFromRecording(songTitle, composer, noMelodyRawNotes, timedChords);
      const leadSheetAvail = Boolean(derivedLeadSheet);
      const preservation = await requireSourcePreservation(workspace.snapshots);
      const missingMelodySourceMode: SourceMode =
        activeRecordings.length > 0 && eligibleStaves.length > 0
          ? "both"
          : activeRecordings.length > 0
          ? "recording-only"
          : eligibleStaves.length > 0
          ? "handwritten-staff-only"
          : humanPartSources.length > 0
          ? "musician-parts"
          : "none";

      if (requestedOutput === "lead-sheet") {
        const missingLeadInputs: string[] = [];
        if (!leadSheetAvail) {
          const hasLyrics = noMelodyRawNotes.some((n) => Boolean(n.lyric?.trim())) ||
            timedChords.some((c) => Boolean(c.lyric?.trim()));
          const hasChords = timedChords.length > 0 || openChordWordPositions.length > 0;
          if (!hasLyrics) missingLeadInputs.push("lyrics");
          if (!hasChords) missingLeadInputs.push("chord-changes");
        }
        return {
          status: leadSheetAvail ? "reconciled" : "missing-lead-sheet-content",
          sourceMode: missingMelodySourceMode,
          requestedOutput,
          staffScope,
          releaseMode,
          melodyEstablished: false,
          arrangementReady: leadSheetAvail,
          leadSheetAvailable: leadSheetAvail,
          leadSheetDefinition: derivedLeadSheet,
          missingLeadSheetInputs: missingLeadInputs.length > 0 ? missingLeadInputs : undefined,
          waitingFor: leadSheetAvail ? undefined : "lyrics-and-chords",
          sungNotePitchesOpen: true,
          sungNoteLengthsOpen: true,
          openChordWordPositions,
          chordCues: timedChords.length > 0 ? [...timedChords] : undefined,
          distinctPerformances,
          confirmedNotes: [],
          uncertainPassages: [],
          noiseFiltered,
          parts: [],
          experimentalParts,
          excludedAiExperiments,
          missingParts: [],
          missingMelodyMeasures: [],
          appliedCorrections: [],
          unappliedCorrections: [],
          generatedAccompanimentCount: 0,
          sourceSnapshots: preservation.snapshots,
          audioProbes: workspace.audioProbes,
          sourcesPreserved: preservation.ok,
          workspaceDir: options.keepWorkspace ? workspace.rootDir : undefined,
        };
      }

      const totalMeasures = resolveTotalMeasures(
        options.totalMeasures,
        [rawRecNotes, rawHandNotes],
        humanPartSources,
        timeSig.beats,
      );
      const missingMelodyMeasures = Array.from({ length: totalMeasures }, (_, i) => i + 1);
      return {
        status: "missing-melody",
        sourceMode: missingMelodySourceMode,
        requestedOutput,
        staffScope,
        releaseMode,
        melodyEstablished: false,
        arrangementReady: false,
        leadSheetAvailable: leadSheetAvail,
        leadSheetDefinition: derivedLeadSheet,
        waitingFor: "melody-source",
        sungNotePitchesOpen: true,
        sungNoteLengthsOpen: true,
        openChordWordPositions,
        chordCues: timedChords.length > 0 ? [...timedChords] : undefined,
        distinctPerformances,
        confirmedNotes: [],
        uncertainPassages: [],
        noiseFiltered,
        parts: [],
        experimentalParts,
        excludedAiExperiments,
        missingParts: [
          {
            partName: "melody",
            missingMeasures: missingMelodyMeasures,
            reason: "No usable vocal melody notes found across supplied sources",
            leftOpenForMusician: true,
          },
        ],
        missingMelodyMeasures,
        appliedCorrections: [],
        unappliedCorrections: [],
        generatedAccompanimentCount: 0,
        sourceSnapshots: preservation.snapshots,
        audioProbes: workspace.audioProbes,
        sourcesPreserved: preservation.ok,
        workspaceDir: options.keepWorkspace ? workspace.rootDir : undefined,
      };
    }

    // 6. Reconcile melody sources while honoring musician-supplied MIDI/transcriptions first.
    let sourceMode: SourceMode = "none";
    let reconciledMelody: ReconciledNote[] = [];
    let uncertainPassages: UncertainPassage[] = [];

    if (hasHumanPartMelody && humanMelodyPart) {
      sourceMode = "musician-parts";
      const humanOrigin = normalizeOriginToProvenance(humanMelodyPart.origin);
      const sortedHuman = [...humanMelodyPart.notes].sort(
        (a, b) => a.measure - b.measure || a.beat - b.beat,
      );
      if (hasRecordingMelody) {
        const merged = reconcilePrimaryWithSecondary(sortedHuman, cleanRecNotes, {
          maxBeatDelta,
          primaryProvenance: humanOrigin,
          primaryLabel: humanMelodyPart.partName,
          secondaryLabel: "Recording",
          secondaryCandidateField: "recordingCandidate",
          primaryMissingReason: "staff-only-addition",
          secondaryAdditionReason: "recording-only-addition",
          appendNonOverlappingSecondary: false,
        });
        reconciledMelody = merged.notes;
        uncertainPassages.push(...merged.uncertain);
      } else {
        reconciledMelody = sortedHuman.map((n) => ({
          ...n,
          provenance: humanOrigin,
          confirmed: true,
        }));
      }
      if (hasHandwrittenMelody) {
        const staffDiff = reconcilePrimaryWithSecondary(reconciledMelody, rawHandNotes, {
          maxBeatDelta,
          primaryProvenance: humanOrigin,
          primaryLabel: humanMelodyPart.partName,
          secondaryLabel: "Handwritten staff",
          secondaryCandidateField: "handwrittenCandidate",
          primaryMissingReason: "source-disagreement",
          secondaryAdditionReason: "staff-only-addition",
          appendNonOverlappingSecondary: false,
        });
        reconciledMelody = staffDiff.notes;
        uncertainPassages.push(...staffDiff.uncertain);
      }
    } else if (hasHandwrittenMelody && hasRecordingMelody) {
      sourceMode = "both";
      const merged = reconcilePrimaryWithSecondary(rawHandNotes, cleanRecNotes, {
        maxBeatDelta,
        primaryProvenance: "handwritten-staff",
        primaryLabel: "Handwritten staff",
        secondaryLabel: "Recording",
        secondaryCandidateField: "recordingCandidate",
        primaryMissingReason: "staff-only-addition",
        secondaryAdditionReason: "recording-only-addition",
        appendNonOverlappingSecondary: true,
      });
      reconciledMelody = merged.notes;
      uncertainPassages = merged.uncertain;
    } else if (hasHandwrittenMelody) {
      sourceMode = "handwritten-staff-only";
      reconciledMelody = [...rawHandNotes]
        .sort((a, b) => a.measure - b.measure || a.beat - b.beat)
        .map((n) => ({
          ...n,
          provenance: "handwritten-staff" as const,
          confirmed: false,
        }));
      uncertainPassages = collectUncertainFromNotes(rawHandNotes, "handwrittenCandidate");
    } else if (hasRecordingMelody) {
      sourceMode = "recording-only";
      reconciledMelody = cleanRecNotes.map((n) => ({
        ...n,
        provenance: "recording" as const,
        confirmed: false,
      }));
      uncertainPassages = collectUncertainFromNotes(cleanRecNotes, "recordingCandidate");
    }

    // Align ONLY explicitly timed recording chord cues or word-matched texted syllables.
    const aligned = alignTimedChordsAndMatchingWords(
      reconciledMelody,
      timedChords,
      openChordWordPositions,
      lyricWords,
    );
    reconciledMelody = aligned.notes;
    openChordWordPositions = aligned.positions;

    // Apply musician corrections targeting melody and settle resolved uncertainties.
    const appliedCorrections: { partName: string; measure: number; description?: string }[] = [];
    const unappliedCorrections: UnappliedCorrection[] = [];
    const requestedPartNames = resolveRequestedPartNames(staffScope, options.requestedParts);
    const requestedPartSet = new Set(requestedPartNames.map((p) => p.toLowerCase()));

    for (const corr of allCorrections) {
      if (!requestedPartSet.has(corr.partName.toLowerCase())) {
        unappliedCorrections.push({
          partName: corr.partName,
          measure: corr.measure,
          beat: corr.beat,
          description: corr.description,
          reason: `Target part "${corr.partName}" is not present in requested score parts`,
        });
      }
    }

    if (requestedPartSet.has("melody")) {
      const melodyCorr = applyCorrectionsToNotes("melody", reconciledMelody, allCorrections);
      reconciledMelody = melodyCorr.notes;
      appliedCorrections.push(...melodyCorr.applied);
      unappliedCorrections.push(...melodyCorr.unapplied);
      if (melodyCorr.settled.length > 0) {
        uncertainPassages = uncertainPassages.filter((u) =>
          !melodyCorr.settled.some(
            (s) =>
              s.measure === u.measure &&
              (s.beat === undefined || Math.abs(s.beat - u.beat) <= maxBeatDelta),
          )
        );
      }
    }

    // Pre-extract any non-human recording parts used in draft mode so their measures expand totalMeasures.
    const recDraftNotesByPart = new Map<string, ReconciledNote[]>();
    if (!releaseMode) {
      for (const partName of requestedPartNames) {
        const normalized = partName.toLowerCase();
        if (normalized === "melody") continue;
        const hasHuman = humanPartSources.some(
          (p) => p.partName.toLowerCase() === normalized || p.role.toLowerCase() === normalized,
        );
        if (hasHuman) continue;
        const recNotes = rawRecNotes
          .filter((n) => (n.voice ?? n.instrument ?? "").toLowerCase() === normalized)
          .sort((a, b) => a.measure - b.measure || a.beat - b.beat)
          .map((n) => ({
            ...n,
            provenance: "recording" as const,
            confirmed: false,
          }));
        recDraftNotesByPart.set(normalized, recNotes);
      }
    }

    const totalMeasures = resolveTotalMeasures(
      options.totalMeasures,
      [
        reconciledMelody,
        ...humanPartSources.map((p) => p.notes),
        ...recDraftNotesByPart.values(),
      ],
      humanPartSources,
      timeSig.beats,
    );

    const melodyMeasuresCovered = new Set(
      reconciledMelody.flatMap((n) => noteSpannedMeasures(n, timeSig.beats)),
    );
    const missingMelodyMeasures = findMissingMeasures(melodyMeasuresCovered, totalMeasures);

    // 7. Assemble requested score parts cleanly without inventing accompaniment in release mode.
    const parts: OutputPartPlan[] = [];
    const missingParts: PartMeasureGap[] = [];

    for (const partName of requestedPartNames) {
      const normalized = partName.toLowerCase();
      if (normalized === "melody") {
        const covered = [...melodyMeasuresCovered].sort((a, b) => a - b);
        if (missingMelodyMeasures.length > 0) {
          missingParts.push({
            partName,
            missingMeasures: missingMelodyMeasures,
            reason: `Melody missing in measure(s): ${missingMelodyMeasures.join(", ")}`,
            leftOpenForMusician: true,
          });
        }
        parts.push({
          partName,
          role: "melody",
          origin: humanMelodyPart?.origin ?? "reconciled-sources",
          notes: reconciledMelody,
          measuresCovered: covered,
          missingMeasures: missingMelodyMeasures,
          isExperimental: false,
          isOpenPlaceholder: false,
        });
        continue;
      }

      const matchingHumanPart = humanPartSources.find(
        (p) => p.partName.toLowerCase() === normalized || p.role.toLowerCase() === normalized,
      );

      if (matchingHumanPart) {
        let partNotes: ReconciledNote[] = [...matchingHumanPart.notes]
          .sort((a, b) => a.measure - b.measure || a.beat - b.beat)
          .map((n) => ({
            ...n,
            provenance: normalizeOriginToProvenance(matchingHumanPart.origin),
            confirmed: true,
          }));
        const corrected = applyCorrectionsToNotes(partName, partNotes, allCorrections);
        partNotes = corrected.notes;
        appliedCorrections.push(...corrected.applied);
        unappliedCorrections.push(...corrected.unapplied);

        const coveredSet = new Set([
          ...partNotes.flatMap((n) => noteSpannedMeasures(n, timeSig.beats)),
          ...(matchingHumanPart.measuresCovered ?? []).filter((m) => m >= 1),
        ]);
        const missing = findMissingMeasures(coveredSet, totalMeasures);
        if (missing.length > 0) {
          missingParts.push({
            partName,
            missingMeasures: missing,
            reason: releaseMode
              ? `Release part "${partName}" missing measure(s) ${
                missing.join(", ")
              } — left open for musician`
              : `Part "${partName}" missing measure(s) ${missing.join(", ")}`,
            leftOpenForMusician: true,
          });
        }
        parts.push({
          partName,
          role: matchingHumanPart.role,
          origin: matchingHumanPart.origin,
          notes: partNotes,
          measuresCovered: [...coveredSet].sort((a, b) => a - b),
          missingMeasures: missing,
          isExperimental: false,
          isOpenPlaceholder: false,
        });
        continue;
      }

      const recPartNotes = recDraftNotesByPart.get(normalized) ?? [];
      const coveredSet = new Set(
        recPartNotes.flatMap((n) => noteSpannedMeasures(n, timeSig.beats)),
      );
      const missing = findMissingMeasures(coveredSet, totalMeasures);
      if (missing.length > 0) {
        missingParts.push({
          partName,
          missingMeasures: missing,
          reason: releaseMode
            ? `Missing release part "${partName}" — left open for musician without invented accompaniment`
            : `No supplied notes for "${partName}" in measure(s) ${missing.join(", ")}`,
          leftOpenForMusician: true,
        });
      }
      parts.push({
        partName,
        role: normalized,
        origin: recPartNotes.length > 0 ? "recording-draft" : "open-placeholder",
        notes: recPartNotes,
        measuresCovered: [...coveredSet].sort((a, b) => a - b),
        missingMeasures: missing,
        isExperimental: false,
        isOpenPlaceholder: recPartNotes.length === 0,
      });
    }

    // Build lead-sheet definition when supplied or derivable from recording chord+lyric content.
    const leadSheetDefinition = validatedSong ??
      buildLeadSheetFromRecording(songTitle, composer, reconciledMelody, timedChords);
    const leadSheetAvailable = Boolean(leadSheetDefinition);

    const missingLeadSheetInputs: string[] = [];
    if (!leadSheetAvailable && (requestedOutput === "lead-sheet" || requestedOutput === "both")) {
      const hasLyrics = reconciledMelody.some((n) => Boolean(n.lyric?.trim())) ||
        timedChords.some((c) => Boolean(c.lyric?.trim()));
      const hasChords = timedChords.length > 0 || openChordWordPositions.length > 0;
      if (!hasLyrics) missingLeadSheetInputs.push("lyrics");
      if (!hasChords) missingLeadSheetInputs.push("chord-changes");
    }

    const wantsStaffXml = requestedOutput !== "lead-sheet";
    let musicXml: string | undefined;
    let candidateMusicXmlPath: string | undefined;
    if (wantsStaffXml && options.emitMusicXml !== false) {
      musicXml = buildReconciliationMusicXml(songTitle, parts, totalMeasures, timeSig, timedChords);
      candidateMusicXmlPath = path.join(workspace.rootDir, "candidate.musicxml");
      await Deno.writeTextFile(candidateMusicXmlPath, musicXml);
      workspace.candidateMusicXmlPath = candidateMusicXmlPath;
    }

    const preservation = await requireSourcePreservation(workspace.snapshots);

    const hasMissingReleaseParts = releaseMode && missingParts.length > 0;
    const missingLeadSheetForRequest = !leadSheetAvailable &&
      (requestedOutput === "lead-sheet" || requestedOutput === "both");
    const status: ReconciliationStatus = hasMissingReleaseParts
      ? "incomplete-release"
      : missingLeadSheetForRequest
      ? "missing-lead-sheet-content"
      : "reconciled";

    return {
      status,
      sourceMode,
      requestedOutput,
      staffScope,
      releaseMode,
      melodyEstablished: true,
      arrangementReady: !hasMissingReleaseParts && !missingLeadSheetForRequest,
      leadSheetAvailable,
      leadSheetDefinition,
      missingLeadSheetInputs: missingLeadSheetInputs.length > 0
        ? missingLeadSheetInputs
        : undefined,
      waitingFor: hasMissingReleaseParts
        ? "missing-parts"
        : missingLeadSheetForRequest
        ? "lyrics-and-chords"
        : undefined,
      sungNotePitchesOpen: false,
      sungNoteLengthsOpen: false,
      openChordWordPositions,
      chordCues: timedChords.length > 0 ? [...timedChords] : undefined,
      distinctPerformances,
      confirmedNotes: reconciledMelody,
      uncertainPassages,
      noiseFiltered,
      parts,
      experimentalParts,
      excludedAiExperiments,
      missingParts,
      missingMelodyMeasures,
      appliedCorrections,
      unappliedCorrections,
      generatedAccompanimentCount: 0,
      sourceSnapshots: preservation.snapshots,
      audioProbes: workspace.audioProbes,
      sourcesPreserved: preservation.ok,
      musicXml,
      workspaceDir: options.keepWorkspace ? workspace.rootDir : undefined,
      candidateMusicXmlPath: options.keepWorkspace ? candidateMusicXmlPath : undefined,
    };
  } finally {
    if (!options.keepWorkspace) {
      await cleanupPrivateWorkspace(workspace);
    }
  }
}
