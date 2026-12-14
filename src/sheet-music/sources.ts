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

const NON_MELODY_INSTRUMENTS = new Set([
  "accompaniment",
  "backing-chord",
  "chord",
  "drums",
  "percussion",
]);

export type ReconciliationStatus =
  | "reconciled"
  | "waiting-for-melody"
  | "missing-melody"
  | "incomplete-release";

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
  waitingFor?: "melody-source" | "missing-parts";
  sungNotePitchesOpen: boolean;
  sungNoteLengthsOpen: boolean;
  openChordWordPositions: OpenChordWordPosition[];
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

interface DeclaredPathEntry {
  kind: SourceKind;
  label: string;
  filePath: string;
  editedByHuman?: boolean;
}

function collectDeclaredSourcePaths(input: ArrangementSourcesInput): DeclaredPathEntry[] {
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
 * Cleans up the private temporary conversion workspace directory.
 */
export async function cleanupPrivateWorkspace(workspace: PrivateWorkspace): Promise<void> {
  if (workspace.cleanedUp) return;
  await Deno.remove(workspace.rootDir, { recursive: true }).catch(() => undefined);
  workspace.cleanedUp = true;
}

/**
 * Filters raw detected recording events to separate likely sung melody notes
 * from transient noise, backing-chord accompaniment, low-confidence hits, and overtones.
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
    const voiceLower = (event.voice ?? "").toLowerCase();
    const instLower = (event.instrument ?? "").toLowerCase();
    if (voiceLower === "noise" || NON_MELODY_INSTRUMENTS.has(instLower)) {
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

  // Group by (measure, quantized beat) to eliminate spurious overtone/backing duplicates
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
    // Keep highest-confidence event (break ties by explicit melody voice, then higher vocal pitch)
    const sorted = [...group].sort((a, b) => {
      const confDiff = (b.confidence ?? 0.8) - (a.confidence ?? 0.8);
      if (Math.abs(confDiff) > 0.001) return confDiff;
      const aMelody = (a.voice ?? "").toLowerCase() === "melody" ? 1 : 0;
      const bMelody = (b.voice ?? "").toLowerCase() === "melody" ? 1 : 0;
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

/**
 * Extracts and validates chord-over-word placements from a guitar chord & lyric sheet.
 * Each placement leaves sung pitches and durations explicitly open.
 */
export function extractChordWordPositions(
  chordSheet: ChordLyricSource,
): { song: SongDefinition; positions: OpenChordWordPosition[] } {
  const song = validateSongDefinition(chordSheet.song);
  const positions: OpenChordWordPosition[] = [];
  const mode = song.metadata.mode ?? (song.metadata.capo ? "dual-tier" : "single-tier");

  for (const section of song.sections) {
    for (let lineIdx = 0; lineIdx < section.lines.length; lineIdx++) {
      const line = section.lines[lineIdx];
      // Reuse builder.ts validation and layout logic so syntax errors fail closed consistently.
      const rendered = parseAndLayoutLine(line, { mode, capo: song.metadata.capo });
      for (const r of rendered) {
        const chordRow = (r.guitarChords || r.chords || "").trimEnd();
        const regex = /\S+/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(chordRow)) !== null) {
          const col = match.index;
          const chord = match[0];
          const word = findWordNearColumn(r.lyrics, col);
          positions.push({
            sectionTitle: section.title,
            lineIndex: lineIdx,
            chord,
            word,
            sungPitchOpen: true,
            sungLengthOpen: true,
          });
        }
      }
    }
  }

  return { song, positions };
}

function findWordNearColumn(lyrics: string, col: number): string {
  const wordRegex = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = wordRegex.exec(lyrics)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (col >= start && col <= end) {
      return match[0];
    }
  }
  return col >= lyrics.length ? "<line-end>" : "<gap>";
}

function reconcileHandwrittenAndRecording(
  handwrittenNotes: MelodyNoteEvent[],
  recordingNotes: MelodyNoteEvent[],
  maxBeatDelta: number,
): { notes: ReconciledNote[]; uncertain: UncertainPassage[] } {
  const sortedHand = [...handwrittenNotes].sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  const sortedRec = [...recordingNotes].sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  const usedRecIndices = new Set<number>();
  const handwrittenMeasures = new Set(sortedHand.map((n) => n.measure));
  const notes: ReconciledNote[] = [];
  const uncertain: UncertainPassage[] = [];

  for (const hNote of sortedHand) {
    let bestIdx = -1;
    let bestDelta = Infinity;
    for (let idx = 0; idx < sortedRec.length; idx++) {
      if (usedRecIndices.has(idx)) continue;
      const rNote = sortedRec[idx];
      if (rNote.measure !== hNote.measure) continue;
      const delta = Math.abs(rNote.beat - hNote.beat);
      if (delta <= maxBeatDelta && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = idx;
      }
    }

    if (bestIdx === -1) {
      notes.push({
        ...hNote,
        provenance: "handwritten-staff",
        confirmed: false,
      });
      continue;
    }

    usedRecIndices.add(bestIdx);
    const rNote = sortedRec[bestIdx];
    const pitchMatch = arePitchesEnharmonicEqual(hNote, rNote);
    const durationDelta = Math.abs(hNote.durationBeats - rNote.durationBeats);

    if (pitchMatch && durationDelta <= 0.5 && !hNote.uncertain && !rNote.uncertain) {
      notes.push({
        ...hNote,
        lyric: hNote.lyric ?? rNote.lyric,
        startSeconds: hNote.startSeconds ?? rNote.startSeconds,
        endSeconds: hNote.endSeconds ?? rNote.endSeconds,
        provenance: "both",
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
      ...hNote,
      lyric: hNote.lyric ?? rNote.lyric,
      startSeconds: hNote.startSeconds ?? rNote.startSeconds,
      endSeconds: hNote.endSeconds ?? rNote.endSeconds,
      uncertain: true,
      provenance: "handwritten-staff",
      confirmed: false,
    });

    uncertain.push({
      measure: hNote.measure,
      beat: hNote.beat,
      reason,
      detail: !pitchMatch
        ? `Handwritten staff has ${hNote.pitch} while recording detected ${rNote.pitch}`
        : `Handwritten staff duration (${hNote.durationBeats}) differs from recording (${rNote.durationBeats})`,
      startSeconds: rNote.startSeconds ?? hNote.startSeconds,
      endSeconds: rNote.endSeconds ?? hNote.endSeconds,
      handwrittenCandidate: hNote,
      recordingCandidate: rNote,
    });
  }

  for (let idx = 0; idx < sortedRec.length; idx++) {
    if (usedRecIndices.has(idx)) continue;
    const rNote = sortedRec[idx];
    const recNote: ReconciledNote = {
      ...rNote,
      provenance: "recording",
      confirmed: false,
    };
    notes.push(recNote);

    if (
      handwrittenMeasures.has(rNote.measure) ||
      rNote.uncertain ||
      (typeof rNote.confidence === "number" && rNote.confidence < 0.7)
    ) {
      uncertain.push({
        measure: rNote.measure,
        beat: rNote.beat,
        reason: rNote.uncertain
          ? "explicit-uncertain"
          : handwrittenMeasures.has(rNote.measure)
          ? "recording-only-addition"
          : "low-confidence-note",
        detail: handwrittenMeasures.has(rNote.measure)
          ? `Recording contains extra note ${rNote.pitch} absent from handwritten staff in measure ${rNote.measure}`
          : `Recording note ${rNote.pitch} in measure ${rNote.measure} needs musical verification`,
        startSeconds: rNote.startSeconds,
        endSeconds: rNote.endSeconds,
        recordingCandidate: rNote,
      });
    }
  }

  notes.sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  uncertain.sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  return { notes, uncertain };
}

function collectRecordingUncertainPassages(notes: MelodyNoteEvent[]): UncertainPassage[] {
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
        recordingCandidate: note,
      });
    } else if (typeof note.confidence === "number" && note.confidence < 0.7) {
      uncertain.push({
        measure: note.measure,
        beat: note.beat,
        reason: "low-confidence-note",
        detail: `Low pitch confidence (${note.confidence.toFixed(2)}) for ${note.pitch}`,
        startSeconds: note.startSeconds,
        endSeconds: note.endSeconds,
        recordingCandidate: note,
      });
    }
  }
  return uncertain;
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

function attachChordWordsToMelody(
  notes: ReconciledNote[],
  chordPositions: OpenChordWordPosition[],
): ReconciledNote[] {
  if (chordPositions.length === 0 || notes.length === 0) {
    return notes;
  }
  return notes.map((note, idx) => {
    const pos = chordPositions[idx];
    if (!pos) return note;
    return {
      ...note,
      chordSymbol: pos.chord,
      lyric: note.lyric ?? (pos.word.startsWith("<") ? undefined : pos.word),
    };
  });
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

function applyCorrectionsToNotes(
  partName: string,
  baseNotes: ReconciledNote[],
  corrections: MusicianCorrection[],
): {
  notes: ReconciledNote[];
  applied: { partName: string; measure: number; description?: string }[];
} {
  const partCorrections = corrections.filter(
    (c) => c.partName.toLowerCase() === partName.toLowerCase(),
  );
  if (partCorrections.length === 0) {
    return { notes: baseNotes, applied: [] };
  }

  let updated = [...baseNotes];
  const applied: { partName: string; measure: number; description?: string }[] = [];

  for (const corr of partCorrections) {
    if (corr.replacementNotes && corr.replacementNotes.length > 0) {
      updated = updated.filter(
        (n) =>
          !(n.measure === corr.measure &&
            (corr.beat === undefined || Math.abs(n.beat - corr.beat) < 0.01)),
      );
      for (const rep of corr.replacementNotes) {
        updated.push({
          ...rep,
          provenance: "human-correction",
          confirmed: true,
        });
      }
      applied.push({ partName, measure: corr.measure, description: corr.description });
    }
  }
  updated.sort((a, b) => a.measure - b.measure || a.beat - b.beat);
  return { notes: updated, applied };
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

function renderHarmonyTag(chordSymbol: string): string {
  const match = chordSymbol.trim().match(/^([A-G])(#|b)?(.*)$/);
  if (!match) return "";
  const rootStep = match[1];
  const alter = match[2] === "#" ? 1 : match[2] === "b" ? -1 : 0;
  const kindText = match[3] || "";
  const kind = kindText.startsWith("m") && !kindText.startsWith("maj") ? "minor" : "major";
  return [
    "      <harmony>",
    `        <root><root-step>${rootStep}</root-step>${
      alter !== 0 ? `<root-alter>${alter}</root-alter>` : ""
    }</root>`,
    `        <kind text="${escapeXml(chordSymbol)}">${kind}</kind>`,
    "      </harmony>",
  ].join("\n");
}

/**
 * Generates an interchange MusicXML 4.0 document for the established score parts,
 * inserting explicit open rest measures where release parts have missing measures
 * instead of inventing accompaniment.
 */
export function buildReconciliationMusicXml(
  songTitle: string,
  parts: OutputPartPlan[],
  totalMeasures: number,
  timeSignature: TimeSignatureSpec = { beats: 4, beatType: 4 },
): string {
  const divisions = 4;
  const measureDuration = timeSignature.beats * divisions;
  const safeParts = parts.filter((p) => !p.isExperimental);

  const partListXml = safeParts
    .map(
      (part, idx) =>
        `    <score-part id="P${idx + 1}"><part-name>${
          escapeXml(part.partName)
        }</part-name></score-part>`,
    )
    .join("\n");

  const partBodies = safeParts
    .map((part, idx) => {
      const measuresXml: string[] = [];
      for (let m = 1; m <= totalMeasures; m++) {
        const lines: string[] = [`    <measure number="${m}">`];
        if (m === 1) {
          lines.push(
            `      <attributes><divisions>${divisions}</divisions><time><beats>${timeSignature.beats}</beats><beat-type>${timeSignature.beatType}</beat-type></time></attributes>`,
          );
        }
        const mNotes = part.notes.filter((n) => n.measure === m);
        if (mNotes.length === 0) {
          if (part.missingMeasures.includes(m) || part.isOpenPlaceholder) {
            lines.push(
              `      <direction placement="above"><direction-type><words>Open for musician (${
                escapeXml(part.partName)
              })</words></direction-type></direction>`,
            );
          }
          lines.push(
            `      <note><rest measure="yes"/><duration>${measureDuration}</duration></note>`,
          );
        } else {
          for (const note of mNotes) {
            if (note.chordSymbol) {
              lines.push(renderHarmonyTag(note.chordSymbol));
            }
            const xmlPitch = toMusicXmlPitch(note.pitch, note.midi);
            const dur = Math.max(1, Math.round(note.durationBeats * divisions));
            lines.push("      <note>");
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
            if (note.lyric) {
              lines.push(
                `        <lyric number="1"><text>${escapeXml(note.lyric)}</text></lyric>`,
              );
            }
            lines.push("      </note>");
          }
        }
        lines.push("    </measure>");
        measuresXml.push(lines.join("\n"));
      }
      return `  <part id="P${idx + 1}">\n${measuresXml.join("\n")}\n  </part>`;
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

function resolveTotalMeasures(
  explicitTotal: number | undefined,
  noteCollections: MelodyNoteEvent[][],
  partSources: MusicianPartSource[],
): number {
  let maxMeasure = explicitTotal ?? 0;
  for (const list of noteCollections) {
    for (const note of list) {
      if (note.measure > maxMeasure) maxMeasure = note.measure;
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
    // 1. Inspect chord & lyric sheet first so syntax errors fail closed and chord-only can be checked.
    let openChordWordPositions: OpenChordWordPosition[] = [];
    let validatedSong: SongDefinition | undefined;
    if (chordSheet) {
      const extracted = extractChordWordPositions(chordSheet);
      validatedSong = extracted.song;
      openChordWordPositions = extracted.positions;
    }

    const probeByPath = new Map<string, AudioProbeInfo>();
    for (const snap of workspace.snapshots) {
      if (snap.kind === "recording") {
        const probe = workspace.audioProbes.find((p) => p.filePath === snap.workspaceCopyPath);
        if (probe) probeByPath.set(snap.originalPath, probe);
      }
    }

    const distinctPerformances: PerformanceSummary[] = recordings.map((rec) => {
      const probed = rec.audioPath ? probeByPath.get(path.resolve(rec.audioPath)) : undefined;
      return {
        id: rec.id,
        label: rec.label,
        performanceId: rec.performanceId,
        audioPath: rec.audioPath,
        durationSeconds: rec.durationSeconds ?? probed?.durationSeconds,
        tempoBpm: rec.tempoBpm,
      };
    });

    // 2. Partition human musician parts vs private AI experiments ("Making the music").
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

    // Also isolate AI-origin recordings/staves in release mode.
    const eligibleRecordings = recordings.filter((r) => {
      if (releaseMode && r.origin === "ai-experiment") {
        excludedAiExperiments.push({
          id: r.id,
          partName: "melody",
          reason: "AI experiment recording excluded from release sources",
        });
        return false;
      }
      return true;
    });
    const eligibleStaves = handwrittenStaves.filter((s) => {
      if (releaseMode && s.origin === "ai-experiment") {
        excludedAiExperiments.push({
          id: s.id,
          partName: "melody",
          reason: "AI experiment staff excluded from release sources",
        });
        return false;
      }
      return true;
    });

    // 3. Chord-lyric-only input case: Word lead sheet available; arrangement waits for melody source.
    if (
      chordSheet &&
      eligibleRecordings.length === 0 &&
      eligibleStaves.length === 0 &&
      humanPartSources.length === 0
    ) {
      const preservation = await verifySourcePreservation(workspace.snapshots);
      return {
        status: "waiting-for-melody",
        sourceMode: "chord-only",
        requestedOutput,
        staffScope,
        releaseMode,
        melodyEstablished: false,
        arrangementReady: false,
        leadSheetAvailable: true,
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
        generatedAccompanimentCount: 0,
        sourceSnapshots: preservation.snapshots,
        audioProbes: workspace.audioProbes,
        sourcesPreserved: preservation.ok,
        workspaceDir: options.keepWorkspace ? workspace.rootDir : undefined,
      };
    }

    // 4. Filter recording notes for noise and validate handwritten staff pitches.
    const rawRecNotes = eligibleRecordings.flatMap((r) => r.notes);
    const { kept: cleanRecNotes, filtered: noiseFiltered } = filterRecordingNotes(rawRecNotes, {
      minConfidence: options.minConfidence,
      minDurationBeats: options.minDurationBeats,
    });

    const rawHandNotes = eligibleStaves.flatMap((s) => s.notes);
    for (const hNote of rawHandNotes) {
      if (getEventMidi(hNote) === null) {
        throw new Error(
          `Invalid pitch "${hNote.pitch}" on handwritten staff at m.${hNote.measure}`,
        );
      }
    }

    // Check if there is a human-supplied "melody" part inside musicianParts.
    const humanMelodyPart = humanPartSources.find(
      (p) => p.role.toLowerCase() === "melody" || p.partName.toLowerCase() === "melody",
    );

    const hasRecordingMelody = cleanRecNotes.length > 0;
    const hasHandwrittenMelody = rawHandNotes.length > 0;
    const hasHumanPartMelody = (humanMelodyPart?.notes.length ?? 0) > 0;

    // 5. Missing melody gate: refuse to invent a melody when none survives.
    if (!hasRecordingMelody && !hasHandwrittenMelody && !hasHumanPartMelody) {
      const totalMeasures = resolveTotalMeasures(
        options.totalMeasures,
        [rawRecNotes, rawHandNotes],
        humanPartSources,
      );
      const preservation = await verifySourcePreservation(workspace.snapshots);
      const missingMelodyMeasures = Array.from({ length: totalMeasures }, (_, i) => i + 1);
      return {
        status: "missing-melody",
        sourceMode: eligibleRecordings.length > 0 && eligibleStaves.length > 0
          ? "both"
          : eligibleRecordings.length > 0
          ? "recording-only"
          : eligibleStaves.length > 0
          ? "handwritten-staff-only"
          : humanPartSources.length > 0
          ? "musician-parts"
          : "none",
        requestedOutput,
        staffScope,
        releaseMode,
        melodyEstablished: false,
        arrangementReady: false,
        leadSheetAvailable: Boolean(chordSheet),
        waitingFor: "melody-source",
        sungNotePitchesOpen: true,
        sungNoteLengthsOpen: true,
        openChordWordPositions,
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
        generatedAccompanimentCount: 0,
        sourceSnapshots: preservation.snapshots,
        audioProbes: workspace.audioProbes,
        sourcesPreserved: preservation.ok,
        workspaceDir: options.keepWorkspace ? workspace.rootDir : undefined,
      };
    }

    // 6. Reconcile melody sources (either source alone, or both).
    let sourceMode: SourceMode = "none";
    let reconciledMelody: ReconciledNote[] = [];
    let uncertainPassages: UncertainPassage[] = [];

    if (hasHandwrittenMelody && hasRecordingMelody) {
      sourceMode = "both";
      const merged = reconcileHandwrittenAndRecording(rawHandNotes, cleanRecNotes, maxBeatDelta);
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
    } else if (hasRecordingMelody) {
      sourceMode = "recording-only";
      reconciledMelody = cleanRecNotes.map((n) => ({
        ...n,
        provenance: "recording" as const,
        confirmed: false,
      }));
      uncertainPassages = collectRecordingUncertainPassages(cleanRecNotes);
    } else if (humanMelodyPart) {
      sourceMode = "musician-parts";
      reconciledMelody = [...humanMelodyPart.notes]
        .sort((a, b) => a.measure - b.measure || a.beat - b.beat)
        .map((n) => ({
          ...n,
          provenance: normalizeOriginToProvenance(humanMelodyPart.origin),
          confirmed: true,
        }));
    }

    // Attach chord changes & lyrics from guitar chord/lyric sheet alongside melody sources.
    reconciledMelody = attachChordWordsToMelody(reconciledMelody, openChordWordPositions);

    // Apply musician corrections targeting melody.
    const appliedCorrections: { partName: string; measure: number; description?: string }[] = [];
    const melodyCorrectionsResult = applyCorrectionsToNotes(
      "melody",
      reconciledMelody,
      allCorrections,
    );
    reconciledMelody = melodyCorrectionsResult.notes;
    appliedCorrections.push(...melodyCorrectionsResult.applied);

    const totalMeasures = resolveTotalMeasures(
      options.totalMeasures,
      [reconciledMelody],
      humanPartSources,
    );

    const melodyMeasuresCovered = new Set(reconciledMelody.map((n) => n.measure));
    const missingMelodyMeasures = findMissingMeasures(melodyMeasuresCovered, totalMeasures);

    // 7. Assemble requested score parts cleanly without inventing accompaniment in release mode.
    const requestedPartNames = resolveRequestedPartNames(staffScope, options.requestedParts);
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

        const coveredSet = new Set([
          ...partNotes.map((n) => n.measure),
          ...(matchingHumanPart.measuresCovered ?? []),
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

      // Missing non-melody part (harmony, piano, flute, etc.).
      // In release mode ("Making the music") we NEVER invent accompaniment — always leave open.
      // Even in recording-only draft mode, if requested from recording alone, we identify it cleanly
      // or check for non-melody recording parts without fabricating release accompaniment.
      const recPartNotes = !releaseMode
        ? rawRecNotes
          .filter((n) => (n.voice ?? n.instrument ?? "").toLowerCase() === normalized)
          .map((n) => ({
            ...n,
            provenance: "recording" as const,
            confirmed: false,
          }))
        : [];
      const coveredSet = new Set(recPartNotes.map((n) => n.measure));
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

    const songTitle = input.songTitle ?? validatedSong?.metadata.title ??
      recordings[0]?.label ?? handwrittenStaves[0]?.label ?? "Untitled Arrangement";
    const timeSig = eligibleStaves[0]?.timeSignature ?? eligibleRecordings[0]?.timeSignature ??
      { beats: 4, beatType: 4 };

    let musicXml: string | undefined;
    let candidateMusicXmlPath: string | undefined;
    if (options.emitMusicXml !== false) {
      musicXml = buildReconciliationMusicXml(songTitle, parts, totalMeasures, timeSig);
      candidateMusicXmlPath = path.join(workspace.rootDir, "candidate.musicxml");
      await Deno.writeTextFile(candidateMusicXmlPath, musicXml);
      workspace.candidateMusicXmlPath = candidateMusicXmlPath;
    }

    const preservation = await verifySourcePreservation(workspace.snapshots);
    if (!preservation.ok) {
      throw new Error(`Source preservation check failed: ${preservation.violations.join("; ")}`);
    }

    const hasMissingReleaseParts = releaseMode && missingParts.length > 0;
    const status: ReconciliationStatus = hasMissingReleaseParts
      ? "incomplete-release"
      : "reconciled";

    return {
      status,
      sourceMode,
      requestedOutput,
      staffScope,
      releaseMode,
      melodyEstablished: true,
      arrangementReady: !hasMissingReleaseParts,
      leadSheetAvailable: Boolean(chordSheet) || requestedOutput === "lead-sheet" ||
        requestedOutput === "both",
      waitingFor: hasMissingReleaseParts ? "missing-parts" : undefined,
      sungNotePitchesOpen: false,
      sungNoteLengthsOpen: false,
      openChordWordPositions,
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
