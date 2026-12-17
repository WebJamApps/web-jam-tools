// test/sheet_music_sources.test.ts
// Tests for sheet music source reconciliation, workspace preservation, MusicXML rhythm/harmony,
// CLI launcher safety, and release-source rules (web-jam-tools#2172).

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import * as path from "@std/path";
import { generateSongDocxBuffer } from "../src/sheet-music/builder.ts";
import { computeSha256Hex } from "../src/sheet-music/generate_docx.ts";
import { formatUsage, parseReconcileArgs, runCli } from "../src/sheet-music/reconcile.ts";
import {
  buildReconciliationMusicXml,
  cleanupPrivateWorkspace,
  extractChordWordPositions,
  filterRecordingNotes,
  parsePitchToMidi,
  preparePrivateWorkspace,
  probeAudioFile,
  reconcileArrangementSources,
  toMusicXmlPitch,
  verifySourcePreservation,
} from "../src/sheet-music/sources.ts";
import type { ArrangementSourcesInput, SongDefinition } from "../src/sheet-music/types.ts";

const CHORD_LYRIC_FIXTURE: SongDefinition = {
  metadata: {
    title: "Truth",
    composer: "Josh Sherman",
    mode: "single-tier",
  },
  sections: [
    {
      title: "VERSE 1",
      lines: [
        { lyrics: "[G]Hold fast to the [D]morning [Em]light" },
        { lyrics: "[C]Sing through the [G]shadow [D]line" },
      ],
    },
  ],
};

async function commandExists(name: string): Promise<boolean> {
  try {
    const out = await new Deno.Command("which", { args: [name], stdout: "null", stderr: "null" })
      .output();
    return out.success;
  } catch {
    return false;
  }
}

Deno.test("pitch helpers parse scientific pitches, enharmonics, and MusicXML parts cleanly", () => {
  assertEquals(parsePitchToMidi("C4"), 60);
  assertEquals(parsePitchToMidi("A4"), 69);
  assertEquals(parsePitchToMidi("Bb4"), 70);
  assertEquals(parsePitchToMidi("A#4"), 70);
  assertEquals(parsePitchToMidi("Gb3"), 54);
  assertEquals(parsePitchToMidi("not-a-pitch"), null);

  assertEquals(toMusicXmlPitch("Bb4"), { step: "B", alter: -1, octave: 4 });
  assertEquals(toMusicXmlPitch("F##5"), { step: "F", alter: 2, octave: 5 });
  assertEquals(toMusicXmlPitch("bad", 61), { step: "C", alter: 1, octave: 4 });
});

Deno.test("chord-only input leaves Word lead sheet available and waits for melody source", async () => {
  const result = await reconcileArrangementSources(
    {
      songTitle: "Boogie Board Rash",
      chordLyricSheet: {
        id: "bbr-scan",
        label: "BoogieBoardRash.pdf",
        song: CHORD_LYRIC_FIXTURE,
      },
    },
    { requestedOutput: "both", staffScope: "piano-and-voices" },
  );

  assertEquals(result.status, "waiting-for-melody");
  assertEquals(result.sourceMode, "chord-only");
  assertEquals(result.leadSheetAvailable, true);
  assertEquals(result.leadSheetDefinition?.metadata.title, "Truth");
  assertEquals(result.melodyEstablished, false);
  assertEquals(result.arrangementReady, false);
  assertEquals(result.waitingFor, "melody-source");
  assertEquals(result.sungNotePitchesOpen, true);
  assertEquals(result.sungNoteLengthsOpen, true);
  assertEquals(result.generatedAccompanimentCount, 0);
  assertEquals(result.parts.length, 0);
  assertEquals(
    result.openChordWordPositions.map((p) => `${p.chord}:${p.word}`),
    ["G:Hold", "D:morning", "Em:light", "C:Sing", "G:shadow", "D:line"],
  );
  assert(result.openChordWordPositions.every((p) => p.sungPitchOpen && p.sungLengthOpen));

  const extracted = extractChordWordPositions({
    id: "bbr-scan",
    song: CHORD_LYRIC_FIXTURE,
  });
  assertEquals(extracted.positions[0].chord, "G");
});

Deno.test("multiple recordings stop for selection unless selectedRecordingId picks one take", async () => {
  const multiInput: ArrangementSourcesInput = {
    songTitle: "Dirty Water",
    recordings: [
      {
        id: "studio",
        label: "Originals take",
        performanceId: "dw-originals",
        durationSeconds: 186.4,
        notes: [
          { pitch: "G4", measure: 1, beat: 1, durationBeats: 2 },
          { pitch: "A4", measure: 1, beat: 3, durationBeats: 2 },
        ],
      },
      {
        id: "zoom",
        label: "Beast of Blacksburg live",
        performanceId: "dw-live",
        durationSeconds: 165.3,
        notes: [
          { pitch: "E5", measure: 1, beat: 1, durationBeats: 1 },
          { pitch: "C5", measure: 1, beat: 2, durationBeats: 1 },
          { pitch: "F5", measure: 1, beat: 3, durationBeats: 2 },
        ],
      },
    ],
  };

  // Without selection: refuses to blend performances together.
  const pending = await reconcileArrangementSources(multiInput);
  assertEquals(pending.status, "selection-required");
  assertEquals(pending.waitingFor, "recording-selection");
  assertEquals(pending.melodyEstablished, false);
  assertEquals(pending.arrangementReady, false);
  assertEquals(pending.confirmedNotes.length, 0);
  assertEquals(pending.distinctPerformances.map((p) => [p.id, p.durationSeconds, p.selected]), [
    ["studio", 186.4, false],
    ["zoom", 165.3, false],
  ]);

  // With selection: uses ONLY the chosen performance.
  const selected = await reconcileArrangementSources(multiInput, { selectedRecordingId: "studio" });
  assertEquals(selected.status, "reconciled");
  assertEquals(selected.confirmedNotes.map((n) => [n.pitch, n.beat, n.durationBeats]), [
    ["G4", 1, 2],
    ["A4", 3, 2],
  ]);
  assertEquals(selected.distinctPerformances.map((p) => [p.id, p.selected]), [
    ["studio", true],
    ["zoom", false],
  ]);

  await assertRejects(
    () => reconcileArrangementSources(multiInput, { selectedRecordingId: "nonexistent" }),
    Error,
    "Unknown selectedRecordingId",
  );
});

Deno.test("recording-only output-mode handles lead-sheet with chords/lyrics, missing lead sheet inputs, and staff scopes", async () => {
  const scopes: Array<{
    output: "staff-score" | "both";
    scope: "melody" | "harmony" | "melody-and-harmony" | "piano-and-voices";
    expectedParts: string[];
  }> = [
    { output: "staff-score", scope: "melody", expectedParts: ["melody"] },
    { output: "staff-score", scope: "harmony", expectedParts: ["harmony"] },
    { output: "both", scope: "melody-and-harmony", expectedParts: ["melody", "harmony"] },
    { output: "both", scope: "piano-and-voices", expectedParts: ["melody", "harmony", "piano"] },
  ];

  const textedRecording: ArrangementSourcesInput = {
    songTitle: "Truth",
    composer: "Josh Sherman",
    recordings: [
      {
        id: "take-1",
        label: "Original recording",
        durationSeconds: 215.4,
        chords: [
          { measure: 1, beat: 1, chord: "G" },
          { measure: 1, beat: 3, chord: "D" },
        ],
        notes: [
          {
            pitch: "G4",
            measure: 1,
            beat: 1,
            durationBeats: 2,
            lyric: "Hold",
            startSeconds: 0.5,
            endSeconds: 1.1,
          },
          {
            pitch: "B4",
            measure: 1,
            beat: 3,
            durationBeats: 2,
            lyric: "fast",
            confidence: 0.55,
            startSeconds: 1.2,
            endSeconds: 1.8,
          },
          { pitch: "D4", measure: 1, beat: 1, durationBeats: 4, voice: "harmony" },
        ],
      },
    ],
  };

  for (const cfg of scopes) {
    const res = await reconcileArrangementSources(textedRecording, {
      requestedOutput: cfg.output,
      staffScope: cfg.scope,
    });
    assertEquals(res.status, "reconciled");
    assertEquals(res.leadSheetAvailable, true);
    assertEquals(res.leadSheetDefinition?.sections[0].lines[0].lyrics, "[G]Hold [D]fast");
    assertEquals(res.parts.map((p) => p.partName), cfg.expectedParts);
    assertEquals(res.confirmedNotes.map((n) => [n.pitch, n.beat, n.chordSymbol]), [
      ["G4", 1, "G"],
      ["B4", 3, "D"],
    ]);
    assert(res.musicXml?.includes("<score-partwise"));
  }

  // lead-sheet only mode produces leadSheetDefinition and omits MusicXML.
  const leadOnly = await reconcileArrangementSources(textedRecording, {
    requestedOutput: "lead-sheet",
  });
  assertEquals(leadOnly.status, "reconciled");
  assertEquals(leadOnly.leadSheetAvailable, true);
  assertEquals(leadOnly.musicXml, undefined);

  // Untexted/unchorded recording requesting lead-sheet fails closed with missing inputs!
  const untextedLead = await reconcileArrangementSources(
    {
      songTitle: "No Words Or Chords",
      recordings: [
        { id: "r1", notes: [{ pitch: "G4", measure: 1, beat: 1, durationBeats: 4 }] },
      ],
    },
    { requestedOutput: "lead-sheet" },
  );
  assertEquals(untextedLead.status, "missing-lead-sheet-content");
  assertEquals(untextedLead.leadSheetAvailable, false);
  assertEquals(untextedLead.arrangementReady, false);
  assertEquals(untextedLead.waitingFor, "lyrics-and-chords");
  assertEquals(untextedLead.missingLeadSheetInputs, ["lyrics", "chord-changes"]);
});

Deno.test("handwritten staff alone checks uncertain notes and matches texted words without misassigning chords", async () => {
  const res = await reconcileArrangementSources({
    songTitle: "Truth",
    handwrittenStaves: [
      {
        id: "staff-1",
        label: "Handwritten treble melody",
        editedByHuman: true,
        notes: [
          { pitch: "G4", measure: 1, beat: 1, durationBeats: 1, lyric: "Hold" },
          { pitch: "G4", measure: 1, beat: 2, durationBeats: 1, lyric: "fast" },
          { pitch: "A4", measure: 1, beat: 3, durationBeats: 1, lyric: "to" },
          { pitch: "B4", measure: 1, beat: 4, durationBeats: 1, lyric: "the" },
          { pitch: "D5", measure: 2, beat: 1, durationBeats: 2, lyric: "morning", uncertain: true },
          { pitch: "B4", measure: 2, beat: 3, durationBeats: 1, lyric: "light", tieStart: true },
          { pitch: "B4", measure: 3, beat: 1, durationBeats: 2, tieStop: true },
        ],
      },
    ],
    chordLyricSheet: {
      id: "chords-1",
      song: CHORD_LYRIC_FIXTURE,
    },
  });

  assertEquals(res.status, "reconciled");
  assertEquals(res.sourceMode, "handwritten-staff-only");
  assertEquals(res.melodyEstablished, true);
  // Notes retain exact words ("fast", "to", "the" are never replaced or shifted)
  assertEquals(
    res.confirmedNotes.map((n) => [n.pitch, n.lyric, n.chordSymbol]),
    [
      ["G4", "Hold", "G"],
      ["G4", "fast", undefined],
      ["A4", "to", undefined],
      ["B4", "the", undefined],
      ["D5", "morning", "D"],
      ["B4", "light", "Em"],
      ["B4", undefined, undefined],
    ],
  );
  // Uncertain handwritten note on m.2 beat 1 is surfaced even without a recording!
  assertEquals(res.uncertainPassages.length, 1);
  assertEquals(res.uncertainPassages[0].measure, 2);
  assertEquals(res.uncertainPassages[0].beat, 1);
  assertEquals(res.uncertainPassages[0].reason, "explicit-uncertain");

  // Untexted notes with a chord-lyric sheet leave all chord positions open instead of guessing.
  const untexted = await reconcileArrangementSources({
    handwrittenStaves: [
      {
        id: "s-untexted",
        notes: [
          { pitch: "G4", measure: 1, beat: 1, durationBeats: 2 },
          { pitch: "A4", measure: 1, beat: 3, durationBeats: 2 },
        ],
      },
    ],
    chordLyricSheet: { id: "c1", song: CHORD_LYRIC_FIXTURE },
  });
  assertEquals(untexted.confirmedNotes.map((n) => [n.chordSymbol, n.lyric]), [
    [undefined, undefined],
    [undefined, undefined],
  ]);
  assert(untexted.openChordWordPositions.every((p) => !p.matchedToNote));
});

Deno.test("dual sources reconcile enharmonics and flag both recording-only and staff-only mismatches", async () => {
  const res = await reconcileArrangementSources({
    songTitle: "Reconciled Tune",
    handwrittenStaves: [
      {
        id: "hand-1",
        notes: [
          { pitch: "Bb4", measure: 1, beat: 1, durationBeats: 1, lyric: "Hold" },
          { pitch: "G4", measure: 1, beat: 2, durationBeats: 1, lyric: "fast" },
          { pitch: "C5", measure: 1, beat: 4, durationBeats: 1, lyric: "stay" }, // missing in recording!
          { pitch: "F4", measure: 2, beat: 1, durationBeats: 2, lyric: "now" },
        ],
      },
    ],
    recordings: [
      {
        id: "rec-1",
        notes: [
          {
            pitch: "A#4",
            measure: 1,
            beat: 1.05,
            durationBeats: 1,
            startSeconds: 1.0,
            endSeconds: 1.5,
          },
          {
            pitch: "F#4",
            measure: 1,
            beat: 2,
            durationBeats: 1,
            startSeconds: 1.5,
            endSeconds: 2.0,
          },
          {
            pitch: "F4",
            measure: 2,
            beat: 1,
            durationBeats: 0.5,
            startSeconds: 2.0,
            endSeconds: 2.3,
          },
          {
            pitch: "A4",
            measure: 2,
            beat: 3,
            durationBeats: 1,
            startSeconds: 3.0,
            endSeconds: 3.5,
          },
        ],
      },
    ],
  });

  assertEquals(res.status, "reconciled");
  assertEquals(res.sourceMode, "both");
  assertEquals(res.confirmedNotes[0].pitch, "Bb4");
  assertEquals(res.confirmedNotes[0].provenance, "both");
  assertEquals(res.confirmedNotes[0].confirmed, true);

  const reasons = res.uncertainPassages.map((u) => `${u.measure}:${u.beat}:${u.reason}`);
  assertEquals(reasons, [
    "1:2:source-disagreement",
    "1:4:staff-only-addition",
    "2:1:duration-mismatch",
    "2:3:recording-only-addition",
  ]);
});

Deno.test("filterRecordingNotes rejects harmony/piano/non-melody tracks regardless of confidence", async () => {
  const mixed = [
    { pitch: "G4", measure: 1, beat: 1, durationBeats: 1, confidence: 0.75, voice: "melody" },
    { pitch: "E3", measure: 1, beat: 1, durationBeats: 1, confidence: 0.99, voice: "harmony" },
    { pitch: "C3", measure: 1, beat: 2, durationBeats: 2, confidence: 0.99, instrument: "piano" },
    { pitch: "E3", measure: 1, beat: 3, durationBeats: 1, confidence: 0.99, voice: "harmony" },
    { pitch: "F#6", measure: 1, beat: 2, durationBeats: 0.5, confidence: 0.18 },
    { pitch: "C5", measure: 1, beat: 3, durationBeats: 0.05, confidence: 0.9 },
    { pitch: "Perc?", measure: 1, beat: 4, durationBeats: 0.5, confidence: 0.8 },
  ];

  const { kept, filtered } = filterRecordingNotes(mixed);
  assertEquals(kept.map((n) => [n.pitch, n.measure, n.beat]), [["G4", 1, 1]]);
  assertEquals(filtered.length, 6);

  // Release mode recording with ONLY piano + harmony fails closed as missing-melody!
  const noVocal = await reconcileArrangementSources(
    {
      songTitle: "Instrumental Only",
      recordings: [{ id: "r1", notes: mixed.slice(1, 4) }],
    },
    { releaseMode: true },
  );
  assertEquals(noVocal.status, "missing-melody");
  assertEquals(noVocal.melodyEstablished, false);
  assertEquals(noVocal.confirmedNotes.length, 0);
});

Deno.test("draft mode isolates AI-generated recordings and staves into experimentalParts", async () => {
  const res = await reconcileArrangementSources(
    {
      songTitle: "Human Plus AI",
      recordings: [
        { id: "human-rec", notes: [{ pitch: "G4", measure: 1, beat: 1, durationBeats: 4 }] },
        {
          id: "ai-rec",
          label: "AI melody experiment",
          origin: "ai-experiment",
          notes: [{ pitch: "C6", measure: 1, beat: 1, durationBeats: 4 }],
        },
      ],
      handwrittenStaves: [
        {
          id: "ai-staff",
          label: "AI staff experiment",
          origin: "ai-experiment",
          notes: [{ pitch: "D6", measure: 1, beat: 1, durationBeats: 4 }],
        },
      ],
    },
    { releaseMode: false, selectedRecordingId: "human-rec" },
  );

  assertEquals(res.status, "reconciled");
  assertEquals(res.confirmedNotes.map((n) => n.pitch), ["G4"]);
  assertEquals(res.parts[0].notes.map((n) => [n.pitch, n.provenance]), [["G4", "recording"]]);
  assertEquals(res.experimentalParts.map((p) => p.notes[0].pitch), ["C6", "D6"]);
  assertFalse(res.musicXml?.includes("<octave>6</octave>"));
});

Deno.test("release mode prioritizes human MIDI melody and handles deletions, unapplied, collision, and settled uncertainties", async () => {
  const res = await reconcileArrangementSources(
    {
      songTitle: "Dark Light",
      musicianParts: [
        {
          id: "p-mel",
          partName: "melody",
          role: "melody",
          origin: "human-midi",
          notes: [
            { pitch: "C5", measure: 1, beat: 1, durationBeats: 2, lyric: "Dark" },
            { pitch: "D5", measure: 1, beat: 3, durationBeats: 2, lyric: "light" },
            { pitch: "E5", measure: 2, beat: 1, durationBeats: 2, lyric: "shine" },
            { pitch: "F5", measure: 2, beat: 3, durationBeats: 2, lyric: "on" },
          ],
        },
        {
          id: "p-flute",
          partName: "flute",
          role: "flute",
          origin: "human-midi",
          measuresCovered: [1],
          notes: [{ pitch: "B5", measure: 1, beat: 1, durationBeats: 4 }],
        },
        {
          id: "p-ai-piano",
          partName: "piano",
          role: "piano",
          origin: "ai-experiment",
          notes: [{ pitch: "C3", measure: 1, beat: 1, durationBeats: 4 }],
        },
      ],
      recordings: [
        {
          id: "guide-rec",
          notes: [
            { pitch: "A4", measure: 1, beat: 1, durationBeats: 2 }, // conflicts with human-midi C5
            { pitch: "F4", measure: 1, beat: 3, durationBeats: 2 }, // conflicts with human-midi D5
            { pitch: "E5", measure: 2, beat: 1, durationBeats: 2 },
            { pitch: "F5", measure: 2, beat: 3, durationBeats: 2 },
          ],
        },
      ],
      corrections: [
        // Fix disputed note m.1 beat 1 -> settles that uncertainty!
        {
          partName: "melody",
          measure: 1,
          beat: 1,
          description: "Confirm C5 on m.1 b.1",
          replacementNotes: [{ pitch: "C5", measure: 1, beat: 1, durationBeats: 2, lyric: "Dark" }],
        },
        // Delete E5 on m.2 beat 1 with empty replacementNotes: []
        {
          partName: "melody",
          measure: 2,
          beat: 1,
          description: "Delete E5 on m.2 b.1",
          replacementNotes: [],
        },
        // Two whole-measure corrections on flute m.1 -> first superseded cleanly
        {
          partName: "flute",
          measure: 1,
          description: "First flute draft",
          replacementNotes: [{ pitch: "A5", measure: 1, beat: 1, durationBeats: 4 }],
        },
        {
          partName: "flute",
          measure: 1,
          description: "Final flute revision",
          replacementNotes: [{ pitch: "G5", measure: 1, beat: 1, durationBeats: 4 }],
        },
        // Correction targeting absent part -> reported in unappliedCorrections
        {
          partName: "cello",
          measure: 1,
          description: "Not in score",
          replacementNotes: [{ pitch: "G2", measure: 1, beat: 1, durationBeats: 4 }],
        },
      ],
    },
    {
      releaseMode: true,
      requestedParts: ["melody", "flute", "piano"],
      totalMeasures: 3,
    },
  );

  // Human MIDI melody wins over recording (C5, D5 preserved; E5 deleted; F5 kept)
  assertEquals(res.confirmedNotes.map((n) => [n.pitch, n.measure, n.beat, n.provenance]), [
    ["C5", 1, 1, "human-correction"],
    ["D5", 1, 3, "human-midi"],
    ["F5", 2, 3, "human-midi"],
  ]);
  // Disagreement at m.1 b.1 was settled by correction; only m.1 b.3 remains uncertain!
  assertEquals(res.uncertainPassages.map((u) => [u.measure, u.beat]), [[1, 3]]);

  // Corrections reporting: deletion applied, superseded whole-measure flute moved to unapplied, cello reported unapplied
  assertEquals(res.appliedCorrections.map((c) => c.description), [
    "Confirm C5 on m.1 b.1",
    "Delete E5 on m.2 b.1",
    "Final flute revision",
  ]);
  assertEquals(res.unappliedCorrections.length, 2);
  assertStringIncludes(res.unappliedCorrections[0].reason, "not present");
  assertStringIncludes(res.unappliedCorrections[1].reason, "Superseded");
  assertEquals(res.parts.find((p) => p.partName === "flute")?.notes.map((n) => n.pitch), ["G5"]);

  // AI piano experiment excluded
  assertEquals(res.excludedAiExperiments.length, 1);
  assertEquals(res.status, "incomplete-release");
});

Deno.test("buildReconciliationMusicXml honors beat gaps, <chord/> stacking, 6/8 timing, pickup m.0, and harmony tags", () => {
  // 1) Beat gaps, <chord/> stacking, pickup measure 0, and complex chords in 4/4
  const xml44 = buildReconciliationMusicXml(
    "Me & You <Live>",
    [
      {
        partName: "melody",
        role: "melody",
        origin: "reconciled-sources",
        notes: [
          {
            pitch: "G4",
            measure: 0,
            beat: 1,
            durationBeats: 1,
            lyric: "Pick",
            provenance: "both",
            confirmed: true,
          },
          {
            pitch: "D5",
            measure: 1,
            beat: 3,
            durationBeats: 2,
            chordSymbol: "D/F#",
            provenance: "both",
            confirmed: true,
          },
          {
            pitch: "B4",
            measure: 2,
            beat: 1,
            durationBeats: 4,
            chordSymbol: "Bdim",
            provenance: "both",
            confirmed: true,
          },
          {
            pitch: "A4",
            measure: 3,
            beat: 1,
            durationBeats: 4,
            chordSymbol: "Am7",
            provenance: "both",
            confirmed: true,
          },
        ],
        measuresCovered: [1, 2, 3],
        missingMeasures: [],
        isExperimental: false,
        isOpenPlaceholder: false,
      },
      {
        partName: "piano",
        role: "piano",
        origin: "human-midi",
        notes: [
          {
            pitch: "C4",
            measure: 1,
            beat: 1,
            durationBeats: 4,
            provenance: "human-midi",
            confirmed: true,
          },
          {
            pitch: "E4",
            measure: 1,
            beat: 1,
            durationBeats: 4,
            provenance: "human-midi",
            confirmed: true,
          },
          {
            pitch: "G4",
            measure: 1,
            beat: 1,
            durationBeats: 4,
            provenance: "human-midi",
            confirmed: true,
          },
        ],
        measuresCovered: [1],
        missingMeasures: [2, 3],
        isExperimental: false,
        isOpenPlaceholder: false,
      },
    ],
    3,
    { beats: 4, beatType: 4 },
  );

  assertStringIncludes(xml44, '<measure number="0" implicit="yes">');
  assertStringIncludes(xml44, "<divisions>24</divisions>");
  // Beat 3 note in 4/4 has preceding half-rest of duration 48 (2 * 24)
  assertStringIncludes(xml44, "<note><rest/><duration>48</duration><voice>1</voice></note>");
  // Simultaneous C4-E4-G4 triad has <chord/> on E4 and G4 (2 <chord/> tags) and no trailing extra whole notes
  assertEquals((xml44.match(/<chord\/>/g) ?? []).length, 2);
  // Chord symbols: D/F#, Bdim, Am7
  assertStringIncludes(xml44, '<kind text="Bdim">diminished</kind>');
  assertStringIncludes(xml44, '<kind text="Am7">minor-seventh</kind>');
  assertStringIncludes(
    xml44,
    "<bass><bass-step>F</bass-step><bass-alter>1</bass-alter></bass>",
  );

  // 2) 6/8 empty measure gets duration 72 at divisions=24 (6 * 12 = 72)
  const xml68 = buildReconciliationMusicXml(
    "Six Eight",
    [
      {
        partName: "melody",
        role: "melody",
        origin: "open-placeholder",
        notes: [],
        measuresCovered: [],
        missingMeasures: [1],
        isExperimental: false,
        isOpenPlaceholder: true,
      },
    ],
    1,
    { beats: 6, beatType: 8 },
  );
  assertStringIncludes(xml68, "<beats>6</beats><beat-type>8</beat-type>");
  assertStringIncludes(xml68, '<note><rest measure="yes"/><duration>72</duration></note>');
});

Deno.test("private /tmp/sheet-music workspace preserves source files, hand-edited docx, and probes WAV audio", async () => {
  const tempRoot = await Deno.makeTempDir({ prefix: "sheet-music-sources-test-" });
  const workspaceBase = path.join(tempRoot, "workspaces");
  const wavPath = path.join(tempRoot, "truth-clip.wav");
  const docxPath = path.join(tempRoot, "hand-edited.docx");
  const masterPath = path.join(tempRoot, "Truth - arrangement.mscz");

  try {
    if (await commandExists("ffmpeg")) {
      const gen = await new Deno.Command("ffmpeg", {
        args: [
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=0.5",
          "-ar",
          "22050",
          "-ac",
          "1",
          "-y",
          wavPath,
        ],
        stdout: "null",
        stderr: "null",
      }).output();
      assert(gen.success, "ffmpeg failed to create synthetic WAV fixture");
    } else {
      await Deno.writeFile(wavPath, new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]));
    }

    const docxBytes = await generateSongDocxBuffer(CHORD_LYRIC_FIXTURE);
    await Deno.writeFile(docxPath, docxBytes);
    await Deno.writeTextFile(masterPath, "MOCK_MSCZ_BINARY_BYTES");

    const origWavHash = await computeSha256Hex(await Deno.readFile(wavPath));
    const origDocxHash = await computeSha256Hex(await Deno.readFile(docxPath));
    const hasFfprobe = await commandExists("ffprobe");

    const input: ArrangementSourcesInput = {
      songTitle: "Truth",
      existingMasterPath: masterPath,
      recordings: [
        {
          id: "rec-wav",
          audioPath: wavPath,
          notes: [{ pitch: "A4", measure: 1, beat: 1, durationBeats: 2 }],
        },
      ],
      chordLyricSheet: {
        id: "hand-docx",
        filePath: docxPath,
        song: CHORD_LYRIC_FIXTURE,
      },
    };

    const res = await reconcileArrangementSources(input, {
      workspaceBaseDir: workspaceBase,
      keepWorkspace: false,
      probeAudio: hasFfprobe,
    });

    assertEquals(res.sourcesPreserved, true);
    assertEquals(res.sourceSnapshots.length, 3);
    const docxSnap = res.sourceSnapshots.find((s) => s.originalPath === path.resolve(docxPath));
    assert(docxSnap);
    assertEquals(docxSnap.editedByHuman, true);
    assertEquals(docxSnap.docxGuardStatus, "untagged");

    if (hasFfprobe) {
      assertEquals(res.audioProbes.length, 1);
      assert((res.audioProbes[0].durationSeconds ?? 0) > 0.3);
      assert((res.distinctPerformances[0].durationSeconds ?? 0) > 0.3);
    }

    assertEquals(await computeSha256Hex(await Deno.readFile(wavPath)), origWavHash);
    assertEquals(await computeSha256Hex(await Deno.readFile(docxPath)), origDocxHash);

    const keptWs = await preparePrivateWorkspace(input, { workspaceBaseDir: workspaceBase });
    try {
      await Deno.writeTextFile(masterPath, "TAMPERED");
      const tamperCheck = await verifySourcePreservation(keptWs.snapshots);
      assertEquals(tamperCheck.ok, false);
      assertEquals(tamperCheck.violations.length, 1);
    } finally {
      await cleanupPrivateWorkspace(keptWs);
    }
  } finally {
    await Deno.remove(tempRoot, { recursive: true });
  }
});

Deno.test("CLI and scoped launcher refuse --output overwriting sources and accept --json, positional, and comma paths", async () => {
  const denoJson = JSON.parse(
    await Deno.readTextFile(new URL("../deno.json", import.meta.url).pathname),
  ) as { tasks?: Record<string, string> };
  const taskCmd = denoJson.tasks?.["sheet-music:reconcile"];
  assert(taskCmd, "sheet-music:reconcile must exist in deno.json");
  assertStringIncludes(taskCmd, "scripts/sheet-music-reconcile.sh");
  assertFalse(
    taskCmd.includes("--allow-read") || taskCmd.includes("--allow-write") || taskCmd.includes("-A"),
  );

  const tempDir = await Deno.makeTempDir({ prefix: "reconcile-cli-a,b-" });
  const inputFile = path.join(tempDir, "sources,v1.json");
  const staffFile = path.join(tempDir, "staff,scan.txt");
  const outputFile = path.join(tempDir, "report,out.json");
  const launcherPath = new URL("../scripts/sheet-music-reconcile.sh", import.meta.url).pathname;

  try {
    await Deno.writeTextFile(staffFile, "ORIGINAL_STAFF_SCAN");
    const staffHash = await computeSha256Hex(await Deno.readFile(staffFile));

    const realSourceInput: ArrangementSourcesInput = {
      songTitle: "Comma Song",
      handwrittenStaves: [
        {
          id: "staff-real",
          filePath: staffFile,
          notes: [{ pitch: "G4", measure: 1, beat: 1, durationBeats: 4 }],
        },
      ],
    };
    await Deno.writeTextFile(inputFile, JSON.stringify(realSourceInput));
    const inputHash = await computeSha256Hex(await Deno.readFile(inputFile));

    // 1. Refuse --output pointing to declared source file (both CLI and launcher!)
    assertEquals(await runCli(["--input", inputFile, "--output", staffFile]), 1);
    assertEquals(await runCli(["--input", inputFile, "--output", inputFile]), 1);
    const badLauncherOut = await new Deno.Command("bash", {
      args: [launcherPath, "--input", inputFile, "--output", staffFile],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(badLauncherOut.code, 1);
    assertEquals(await computeSha256Hex(await Deno.readFile(staffFile)), staffHash);
    assertEquals(await computeSha256Hex(await Deno.readFile(inputFile)), inputHash);

    // 2. Comma in directory/filenames WITH a declared real source file succeeds!
    const runWithRealSource = await new Deno.Command("bash", {
      args: [launcherPath, "--input", inputFile, "--output", outputFile],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(
      runWithRealSource.code,
      0,
      new TextDecoder().decode(runWithRealSource.stderr),
    );
    const written = JSON.parse(await Deno.readTextFile(outputFile));
    assertEquals(written.status, "reconciled");
    assertEquals(written.sourceSnapshots[0].originalPath, path.resolve(staffFile));
    assertEquals(written.confirmedNotes[0].pitch, "G4");

    // 3. Positional input file naming a real source file succeeds!
    const positionalOut = await new Deno.Command("bash", {
      args: [launcherPath, inputFile],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(positionalOut.code, 0, new TextDecoder().decode(positionalOut.stderr));
    const posParsed = JSON.parse(new TextDecoder().decode(positionalOut.stdout));
    assertEquals(posParsed.confirmedNotes[0].pitch, "G4");

    // 4. --json naming a real source file succeeds!
    const jsonOut = await new Deno.Command("bash", {
      args: [launcherPath, "--json", JSON.stringify(realSourceInput)],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(jsonOut.code, 0, new TextDecoder().decode(jsonOut.stderr));
    const jsonParsed = JSON.parse(new TextDecoder().decode(jsonOut.stdout));
    assertEquals(jsonParsed.sourceSnapshots[0].originalPath, path.resolve(staffFile));

    // 5. Invalid CLI options & missing files fail closed
    assert(formatUsage().includes("--recording-id"));
    assertEquals(parseReconcileArgs(["--help"]).help, true);
    assertEquals(await runCli(["--help"]), 0);
    assertEquals(await runCli([]), 1);
    assertEquals(await runCli(["--output-mode", "bad"]), 1);
    assertEquals(await runCli(["--staff-scope", "bad"]), 1);
    assertEquals(await runCli(["--total-measures", "0"]), 1);
    assertEquals(
      await probeAudioFile("/tmp/nonexistent-audio-fixture-999999.wav").then((p) =>
        Boolean(p.error)
      ),
      true,
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("sources fail closed on empty input, invalid pitches/measures, and missing files", async () => {
  await assertRejects(() => reconcileArrangementSources({}), Error, "No arrangement sources");
  await assertRejects(
    () =>
      reconcileArrangementSources({
        handwrittenStaves: [
          { id: "bad", notes: [{ pitch: "ZZ9", measure: 1, beat: 1, durationBeats: 1 }] },
        ],
      }),
    Error,
    "Invalid pitch",
  );
  await assertRejects(
    () =>
      reconcileArrangementSources({
        recordings: [
          { id: "bad-m", notes: [{ pitch: "C4", measure: -1, beat: 1, durationBeats: 1 }] },
        ],
      }),
    Error,
    "Invalid measure",
  );
  await assertRejects(
    () =>
      reconcileArrangementSources({
        recordings: [
          {
            id: "missing-audio",
            audioPath: "/tmp/nonexistent-audio-fixture-999999.wav",
            notes: [],
          },
        ],
      }),
    Error,
  );
});

Deno.test("launcher and CLI refuse --output through symlinks and unreadable paths", async () => {
  const tempRoot = await Deno.makeTempDir({ prefix: "reconcile-symlink-test-" });
  const realDir = path.join(tempRoot, "real");
  const linkedDir = path.join(tempRoot, "linked");
  const staffFile = path.join(realDir, "staff.png");
  const linkToStaff = path.join(tempRoot, "alias-staff.json");
  const linkedOutputToStaff = path.join(linkedDir, "staff.png");
  const inputFile = path.join(realDir, "sources.json");
  const lockedDir = path.join(tempRoot, "locked");
  const launcherPath = new URL("../scripts/sheet-music-reconcile.sh", import.meta.url).pathname;

  try {
    await Deno.mkdir(realDir);
    await Deno.mkdir(lockedDir);
    await Deno.writeTextFile(staffFile, "PNG_SOURCE_BYTES");
    await Deno.symlink(realDir, linkedDir);
    await Deno.symlink(staffFile, linkToStaff);
    const input: ArrangementSourcesInput = {
      songTitle: "Symlink Guard",
      handwrittenStaves: [
        {
          id: "staff-1",
          filePath: staffFile,
          notes: [{ pitch: "G4", measure: 1, beat: 1, durationBeats: 4 }],
        },
      ],
    };
    await Deno.writeTextFile(inputFile, JSON.stringify(input));

    for (const dangerousOut of [linkedOutputToStaff, linkToStaff]) {
      assertEquals(await runCli(["--input", inputFile, "--output", dangerousOut]), 1);
      const res = await new Deno.Command("bash", {
        args: [launcherPath, "--input", inputFile, "--output", dangerousOut],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(res.code, 1);
      assertStringIncludes(new TextDecoder().decode(res.stderr), "Refusing --output");
      assertEquals(await Deno.readTextFile(staffFile), "PNG_SOURCE_BYTES");
    }

    // Unreadable directory cannot be checked and must fail closed in launcher.
    await Deno.chmod(lockedDir, 0o000);
    const lockedRes = await new Deno.Command("bash", {
      args: [launcherPath, "--input", inputFile, "--output", path.join(lockedDir, "out.json")],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(lockedRes.code, 1);
  } finally {
    await Deno.chmod(lockedDir, 0o755).catch(() => undefined);
    await Deno.remove(tempRoot, { recursive: true });
  }
});

/**
 * Runs `run` with a stand-in `ffprobe` that edits (or removes) `target` once the run has
 * fingerprinted its sources, which is how a source changes while the run is going.
 */
async function withSourceChangedMidRun(
  target: string,
  change: "edit" | "remove",
  run: () => Promise<void>,
): Promise<void> {
  const binDir = await Deno.makeTempDir({ prefix: "reconcile-probe-bin-" });
  const originalPathEnv = Deno.env.get("PATH") ?? "";
  const touch = change === "edit" ? `echo "edited mid-run" >> "${target}"` : `rm -f "${target}"`;
  try {
    await Deno.writeTextFile(
      path.join(binDir, "ffprobe"),
      `#!/usr/bin/env bash
${touch}
echo '{"format":{"duration":"1.0"},"streams":[{"codec_name":"pcm_s16le","channels":1,"sample_rate":"44100"}]}'
`,
      { mode: 0o755 },
    );
    Deno.env.set("PATH", `${binDir}:${originalPathEnv}`);
    await run();
  } finally {
    Deno.env.set("PATH", originalPathEnv);
    await Deno.remove(binDir, { recursive: true });
  }
}

Deno.test("every return path stops the run when a source changes or disappears while it runs", async (t) => {
  const tempRoot = await Deno.makeTempDir({ prefix: "reconcile-preserve-test-" });
  const takeOne = path.join(tempRoot, "take-1.wav");
  const takeTwo = path.join(tempRoot, "take-2.wav");
  const noMelodyRecording = {
    id: "r1",
    audioPath: takeOne,
    chords: [
      { measure: 1, beat: 1, chord: "G", lyric: "Hold" },
      { measure: 1, beat: 3, chord: "D", lyric: "fast" },
    ],
    notes: [{ pitch: "C3", measure: 1, beat: 1, durationBeats: 4, instrument: "piano" }],
  };
  const cases: Array<{
    name: string;
    change: "edit" | "remove";
    input: ArrangementSourcesInput;
    options: NonNullable<Parameters<typeof reconcileArrangementSources>[1]>;
  }> = [
    {
      name: "main path (control: it already stops)",
      change: "edit",
      input: {
        recordings: [{
          id: "r1",
          audioPath: takeOne,
          notes: [{ pitch: "C5", measure: 1, beat: 1, durationBeats: 4 }],
        }],
      },
      options: {},
    },
    {
      name: "selection required between two recordings",
      change: "edit",
      input: {
        recordings: [
          { id: "r1", audioPath: takeOne, notes: [] },
          { id: "r2", audioPath: takeTwo, notes: [] },
        ],
      },
      options: {},
    },
    {
      name: "chord sheet only, waiting for a melody",
      change: "edit",
      input: {
        chordLyricSheet: { id: "c1", song: CHORD_LYRIC_FIXTURE },
        recordings: [{ id: "ai", audioPath: takeOne, origin: "ai-experiment", notes: [] }],
      },
      options: { releaseMode: true },
    },
    {
      name: "lead sheet built without melody notes",
      change: "edit",
      input: { recordings: [noMelodyRecording] },
      options: { requestedOutput: "lead-sheet" },
    },
    {
      name: "lead sheet built without melody notes, source removed",
      change: "remove",
      input: { recordings: [noMelodyRecording] },
      options: { requestedOutput: "lead-sheet" },
    },
    {
      name: "missing melody",
      change: "edit",
      input: { recordings: [noMelodyRecording] },
      options: {},
    },
  ];

  try {
    for (const c of cases) {
      await t.step(c.name, async () => {
        await Deno.writeTextFile(takeOne, "AUDIO_ONE");
        await Deno.writeTextFile(takeTwo, "AUDIO_TWO");
        await withSourceChangedMidRun(takeOne, c.change, async () => {
          await assertRejects(
            () =>
              reconcileArrangementSources(c.input, {
                ...c.options,
                probeAudio: true,
                workspaceBaseDir: tempRoot,
              }),
            Error,
            "Source preservation check failed",
          );
        });
      });
    }

    await t.step("the command exits 1 and writes no report", async () => {
      const inputFile = path.join(tempRoot, "sources.json");
      const reportPath = path.join(tempRoot, "report.json");
      await Deno.writeTextFile(takeOne, "AUDIO_ONE");
      await Deno.writeTextFile(inputFile, JSON.stringify({ recordings: [noMelodyRecording] }));
      await withSourceChangedMidRun(takeOne, "edit", async () => {
        const code = await runCli([
          "--input",
          inputFile,
          "--output",
          reportPath,
          "--output-mode",
          "lead-sheet",
          "--probe-audio",
        ]);
        assertEquals(code, 1);
      });
      await assertRejects(() => Deno.stat(reportPath), Deno.errors.NotFound);
    });
  } finally {
    await Deno.remove(tempRoot, { recursive: true });
  }
});

Deno.test("launcher and CLI refuse --output that is a hard link to a source or to the input file", async () => {
  const tempRoot = await Deno.makeTempDir({ prefix: "reconcile-hardlink-test-" });
  const staffFile = path.join(tempRoot, "staff.png");
  const inputFile = path.join(tempRoot, "sources.json");
  const hardLinkToStaff = path.join(tempRoot, "out-staff.json");
  const hardLinkToInput = path.join(tempRoot, "out-input.json");
  const launcherPath = new URL("../scripts/sheet-music-reconcile.sh", import.meta.url).pathname;

  try {
    await Deno.writeTextFile(staffFile, "PNG_SOURCE_BYTES");
    const inputText = JSON.stringify({
      songTitle: "Hard Link Guard",
      handwrittenStaves: [
        {
          id: "staff-1",
          filePath: staffFile,
          notes: [{ pitch: "G4", measure: 1, beat: 1, durationBeats: 4 }],
        },
      ],
    });
    await Deno.writeTextFile(inputFile, inputText);
    // A hard link is a second name for the same file: its resolved path differs from the source's.
    await Deno.link(staffFile, hardLinkToStaff);
    await Deno.link(inputFile, hardLinkToInput);

    for (const dangerousOut of [hardLinkToStaff, hardLinkToInput]) {
      assertEquals(await runCli(["--input", inputFile, "--output", dangerousOut]), 1);
      const res = await new Deno.Command("bash", {
        args: [launcherPath, "--input", inputFile, "--output", dangerousOut],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(res.code, 1);
      assertStringIncludes(new TextDecoder().decode(res.stderr), "Refusing --output");
    }
    assertEquals(await Deno.readTextFile(staffFile), "PNG_SOURCE_BYTES");
    assertEquals(await Deno.readTextFile(inputFile), inputText);
  } finally {
    await Deno.remove(tempRoot, { recursive: true });
  }
});

Deno.test("launcher gives read access to the output file, never to the folder it is in", async () => {
  const tempRoot = await Deno.makeTempDir({ prefix: "reconcile-readgrant-test-" });
  const homeDir = await Deno.realPath(await Deno.makeTempDir({ dir: tempRoot, prefix: "home-" }));
  const privateNotes = path.join(homeDir, "private", "notes.txt");
  const staffFile = path.join(tempRoot, "staff.png");
  const inputFile = path.join(tempRoot, "sources.json");
  const reportPath = path.join(homeDir, "report.json");
  const capturedPerms = path.join(tempRoot, "captured-permissions.json");
  const wrapper = path.join(tempRoot, "deno-wrapper.sh");
  const launcherPath = new URL("../scripts/sheet-music-reconcile.sh", import.meta.url).pathname;

  try {
    await Deno.mkdir(path.dirname(privateNotes));
    await Deno.writeTextFile(privateNotes, "NOT PART OF THIS RUN");
    await Deno.writeTextFile(staffFile, "PNG_SOURCE_BYTES");
    await Deno.writeTextFile(
      inputFile,
      JSON.stringify({
        songTitle: "Read Grant",
        handwrittenStaves: [
          {
            id: "staff-1",
            filePath: staffFile,
            notes: [{ pitch: "G4", measure: 1, beat: 1, durationBeats: 4 }],
          },
        ],
      }),
    );
    // The launcher deletes its permission file on exit, so the wrapper keeps a copy of it.
    await Deno.writeTextFile(
      wrapper,
      `#!/usr/bin/env bash
prev=""
for arg in "$@"; do
  if [ "$prev" = "--config" ] && grep -q '"launcher"' "$arg" 2>/dev/null; then cp "$arg" "${capturedPerms}"; fi
  prev="$arg"
done
exec "${Deno.execPath()}" "$@"
`,
      { mode: 0o755 },
    );

    // The report does not exist yet, so the run must still manage without reading its folder.
    const res = await new Deno.Command("bash", {
      args: [launcherPath, "--input", inputFile, "--output", reportPath],
      env: { DENO_BIN: wrapper },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(res.code, 0, new TextDecoder().decode(res.stderr));
    assertStringIncludes(await Deno.readTextFile(reportPath), "Read Grant");

    const { permissions } = JSON.parse(await Deno.readTextFile(capturedPerms));
    const reads: string[] = permissions.launcher.read;
    assert(reads.includes(reportPath), "the output file itself stays readable");
    // Deno read access to a folder covers everything inside it.
    const covering = reads.filter((p) => privateNotes === p || privateNotes.startsWith(p + "/"));
    assertEquals(covering, []);
  } finally {
    await Deno.remove(tempRoot, { recursive: true });
  }
});

Deno.test("MusicXML exports exact measure lengths for overlapping voices, triplets, barline ties, pickups, major/6-9 chords, and trailing harmony", async () => {
  // 1. Overlapping piano voices (<backup>), triplets, barline ties, and 1-beat pickup alignment
  const res = await reconcileArrangementSources(
    {
      songTitle: "Timing Test",
      musicianParts: [
        {
          id: "mel",
          partName: "melody",
          role: "melody",
          origin: "human-midi",
          notes: [
            // 1-beat pickup in m.0
            { pitch: "G4", measure: 0, beat: 1, durationBeats: 1, lyric: "Oh" },
            // 3 eighth-note triplets on beat 1 + note held across m.1->m.2 barline (beat 3 dur 4)
            { pitch: "C5", measure: 1, beat: 1, durationBeats: 1 / 3 },
            { pitch: "D5", measure: 1, beat: 1 + 1 / 3, durationBeats: 1 / 3 },
            { pitch: "E5", measure: 1, beat: 1 + 2 / 3, durationBeats: 1 / 3 },
            { pitch: "F5", measure: 1, beat: 3, durationBeats: 4, lyric: "hold" },
            { pitch: "G5", measure: 2, beat: 3, durationBeats: 2 },
          ],
        },
        {
          id: "pno",
          partName: "piano",
          role: "piano",
          origin: "human-midi",
          measuresCovered: [1, 2],
          notes: [
            // Silent in m.0! Whole C3 under 4 moving quarter notes in m.1:
            { pitch: "C3", measure: 1, beat: 1, durationBeats: 4 },
            { pitch: "E4", measure: 1, beat: 1, durationBeats: 1 },
            { pitch: "F4", measure: 1, beat: 2, durationBeats: 1 },
            { pitch: "G4", measure: 1, beat: 3, durationBeats: 1 },
            { pitch: "A4", measure: 1, beat: 4, durationBeats: 1 },
            { pitch: "C4", measure: 2, beat: 1, durationBeats: 4 },
          ],
        },
      ],
    },
    { releaseMode: true, staffScope: "piano-and-voices", requestedParts: ["melody", "piano"] },
  );

  assertEquals(res.arrangementReady, true);
  assert(res.musicXml);
  const xml = res.musicXml;
  // Divisions=24 represents triplets with <duration>8</duration> and NO intervening 16th rest
  assertStringIncludes(xml, "<divisions>24</divisions>");
  assertEquals((xml.match(/<duration>8<\/duration>/g) ?? []).length >= 3, true);
  // Note held over barline from m.1 beat 3 (dur 4) splits and ties into m.2
  assertStringIncludes(xml, '<tie type="start"/>');
  assertStringIncludes(xml, '<tie type="stop"/>');
  assertEquals((xml.match(/<text>hold<\/text>/g) ?? []).length, 1);
  // Silent piano gets 1-beat rest (24) in pickup m.0 instead of full 4-beat (96) measure rest
  const pianoBody = xml.split('<part id="P2">')[1];
  const pianoM0 = pianoBody.split('<measure number="0" implicit="yes">')[1].split("</measure>")[0];
  assertStringIncludes(pianoM0, "<note><rest/><duration>24</duration><voice>1</voice></note>");
  assertFalse(pianoM0.includes("<duration>96</duration>"));
  // Overlapping piano m.1 uses <backup><duration>96</duration></backup>
  const pianoM1 = pianoBody.split('<measure number="1">')[1].split("</measure>")[0];
  assertStringIncludes(pianoM1, "<backup><duration>96</duration></backup>");
  assertStringIncludes(pianoM1, "<voice>2</voice>");

  // 2. Staff whole note beside a recording that hears two half notes does NOT append overlapping recording half note
  const overlapRec = await reconcileArrangementSources({
    songTitle: "Staff Overlap",
    handwrittenStaves: [
      { id: "s1", notes: [{ pitch: "C4", measure: 1, beat: 1, durationBeats: 4, lyric: "Whole" }] },
    ],
    recordings: [
      {
        id: "r1",
        notes: [
          { pitch: "C4", measure: 1, beat: 1, durationBeats: 2 },
          { pitch: "D4", measure: 1, beat: 3, durationBeats: 2 },
        ],
      },
    ],
  });
  assertEquals(overlapRec.confirmedNotes.length, 1);
  assertEquals(
    overlapRec.uncertainPassages.some((u) => u.reason === "recording-only-addition"),
    true,
  );

  // 3. Major chords & 6/9 slash chords export accurately (never minor!)
  const chordXml = buildReconciliationMusicXml(
    "Chords",
    [
      {
        partName: "melody",
        role: "melody",
        origin: "reconciled-sources",
        notes: [
          {
            pitch: "C4",
            measure: 1,
            beat: 1,
            durationBeats: 1,
            chordSymbol: "Cmaj",
            provenance: "both",
            confirmed: true,
          },
          {
            pitch: "D4",
            measure: 1,
            beat: 2,
            durationBeats: 1,
            chordSymbol: "CM",
            provenance: "both",
            confirmed: true,
          },
          {
            pitch: "E4",
            measure: 1,
            beat: 3,
            durationBeats: 1,
            chordSymbol: "Cmaj6",
            provenance: "both",
            confirmed: true,
          },
          {
            pitch: "F4",
            measure: 1,
            beat: 4,
            durationBeats: 1,
            chordSymbol: "C6/9",
            provenance: "both",
            confirmed: true,
          },
          {
            pitch: "G4",
            measure: 2,
            beat: 1,
            durationBeats: 2,
            chordSymbol: "C6/9/G",
            provenance: "both",
            confirmed: true,
          },
          {
            pitch: "A4",
            measure: 2,
            beat: 3,
            durationBeats: 2,
            chordSymbol: "Cm",
            provenance: "both",
            confirmed: true,
          },
        ],
        measuresCovered: [1, 2],
        missingMeasures: [],
        isExperimental: false,
        isOpenPlaceholder: false,
      },
    ],
    2,
  );
  assertStringIncludes(chordXml, '<kind text="Cmaj">major</kind>');
  assertStringIncludes(chordXml, '<kind text="CM">major</kind>');
  assertStringIncludes(chordXml, '<kind text="Cmaj6">major-sixth</kind>');
  assertStringIncludes(chordXml, '<kind text="C6/9">major-sixth</kind>');
  assertStringIncludes(chordXml, '<kind text="C6/9/G">major-sixth</kind>');
  assertStringIncludes(chordXml, "<bass><bass-step>G</bass-step></bass>");
  assertStringIncludes(chordXml, '<kind text="Cm">minor</kind>');

  // 4. Recorded harmony continuing into measure 2 expands score totalMeasures & flags missing melody
  const harmonyPast = await reconcileArrangementSources(
    {
      songTitle: "Harmony Tail",
      recordings: [
        {
          id: "rec-tail",
          notes: [
            { pitch: "G4", measure: 1, beat: 1, durationBeats: 4 },
            { pitch: "B3", measure: 1, beat: 1, durationBeats: 4, voice: "harmony" },
            { pitch: "C4", measure: 2, beat: 1, durationBeats: 4, voice: "harmony" },
          ],
        },
      ],
    },
    { staffScope: "melody-and-harmony", releaseMode: false },
  );
  assertEquals(harmonyPast.missingMelodyMeasures, [2]);
  assertEquals(harmonyPast.parts.find((p) => p.partName === "harmony")?.measuresCovered, [1, 2]);
  assertEquals(harmonyPast.parts.find((p) => p.partName === "melody")?.missingMeasures, [2]);
  assertStringIncludes(harmonyPast.musicXml ?? "", '<measure number="2">');
});

Deno.test("aligns repeated lyric words against full lyrics, writes off-note chord cues once, and handles lead-sheet-only recordings", async () => {
  // 1a. Repeated words: "[G]Sing, oh sing, oh [D]sing" puts D on the THIRD "sing", not the second!
  const repeatedSameLine = await reconcileArrangementSources({
    songTitle: "Sing Repeated",
    handwrittenStaves: [
      {
        id: "s1",
        notes: [
          { pitch: "G4", measure: 1, beat: 1, durationBeats: 1, lyric: "Sing" },
          { pitch: "A4", measure: 1, beat: 2, durationBeats: 1, lyric: "oh" },
          { pitch: "B4", measure: 1, beat: 3, durationBeats: 1, lyric: "sing" },
          { pitch: "A4", measure: 1, beat: 4, durationBeats: 1, lyric: "oh" },
          { pitch: "D5", measure: 2, beat: 1, durationBeats: 4, lyric: "sing" },
        ],
      },
    ],
    chordLyricSheet: {
      id: "cl1",
      song: {
        metadata: { title: "Sing Repeated", mode: "single-tier" },
        sections: [{ title: "V1", lines: [{ lyrics: "[G]Sing, oh sing, oh [D]sing" }] }],
      },
    },
  });
  assertEquals(repeatedSameLine.confirmedNotes.map((n) => [n.lyric, n.chordSymbol]), [
    ["Sing", "G"],
    ["oh", undefined],
    ["sing", undefined],
    ["oh", undefined],
    ["sing", "D"],
  ]);

  // 1b. Repeated words across two lines: "[G]Hold the light till [D]morning" + "[C]Sing the [G]light"
  const twoLines = await reconcileArrangementSources({
    songTitle: "Two Lines",
    handwrittenStaves: [
      {
        id: "s2",
        notes: [
          { pitch: "G4", measure: 1, beat: 1, durationBeats: 1, lyric: "Hold" },
          { pitch: "G4", measure: 1, beat: 2, durationBeats: 1, lyric: "the" },
          { pitch: "A4", measure: 1, beat: 3, durationBeats: 1, lyric: "light" },
          { pitch: "A4", measure: 1, beat: 4, durationBeats: 1, lyric: "till" },
          { pitch: "D5", measure: 2, beat: 1, durationBeats: 1, lyric: "morning" },
          { pitch: "C5", measure: 2, beat: 2, durationBeats: 1, lyric: "Sing" },
          { pitch: "B4", measure: 2, beat: 3, durationBeats: 1, lyric: "the" },
          { pitch: "G4", measure: 2, beat: 4, durationBeats: 1, lyric: "light" },
        ],
      },
    ],
    chordLyricSheet: {
      id: "cl2",
      song: {
        metadata: { title: "Two Lines", mode: "single-tier" },
        sections: [{
          title: "V1",
          lines: [
            { lyrics: "[G]Hold the light till [D]morning" },
            { lyrics: "[C]Sing the [G]light" },
          ],
        }],
      },
    },
  });
  assertEquals(twoLines.confirmedNotes.map((n) => [n.lyric, n.chordSymbol]), [
    ["Hold", "G"],
    ["the", undefined],
    ["light", undefined],
    ["till", undefined],
    ["morning", "D"],
    ["Sing", "C"],
    ["the", undefined],
    ["light", "G"],
  ]);

  // 1c. Ambiguous match when repeated words match multiple positions leaves those chord positions open
  const unclear = await reconcileArrangementSources({
    songTitle: "Unclear",
    handwrittenStaves: [
      {
        id: "s3",
        notes: [
          { pitch: "E4", measure: 1, beat: 1, durationBeats: 1, lyric: "Hold" },
          { pitch: "G4", measure: 1, beat: 2, durationBeats: 1, lyric: "shine" },
          { pitch: "A4", measure: 1, beat: 3, durationBeats: 1, lyric: "oh" },
          { pitch: "B4", measure: 1, beat: 4, durationBeats: 1, lyric: "sing" },
        ],
      },
    ],
    chordLyricSheet: {
      id: "cl3",
      song: {
        metadata: { title: "Unclear", mode: "single-tier" },
        sections: [{ title: "V1", lines: [{ lyrics: "[G]Hold, [C]shine, oh sing, oh [D]sing" }] }],
      },
    },
  });
  assertEquals(unclear.confirmedNotes.map((n) => [n.lyric, n.chordSymbol]), [
    ["Hold", "G"],
    ["shine", "C"],
    ["oh", undefined],
    ["sing", undefined],
  ]);

  // 2. Chord cues under held whole note, on rests, and on 16th notes without duplicating
  const cuesRes = await reconcileArrangementSources({
    songTitle: "Chord Cues",
    recordings: [
      {
        id: "rec-cue",
        notes: [
          // m.1: held whole note with chord change D on beat 3
          { pitch: "G4", measure: 1, beat: 1, durationBeats: 4 },
          // m.2: four 16th notes at beat 1 (G chord written ONCE), rest on beat 3 (D chord written there)
          { pitch: "G4", measure: 2, beat: 1, durationBeats: 0.25 },
          { pitch: "A4", measure: 2, beat: 1.25, durationBeats: 0.25 },
          { pitch: "B4", measure: 2, beat: 1.5, durationBeats: 0.25 },
          { pitch: "C5", measure: 2, beat: 1.75, durationBeats: 0.25 },
          { pitch: "G4", measure: 2, beat: 4, durationBeats: 1 },
        ],
        chords: [
          { measure: 1, beat: 1, chord: "G" },
          { measure: 1, beat: 3, chord: "D" },
          { measure: 2, beat: 1, chord: "G" },
          { measure: 2, beat: 3, chord: "D" },
        ],
      },
    ],
  });
  assertEquals(cuesRes.chordCues?.length, 4);
  const xmlCues = cuesRes.musicXml ?? "";
  const m1Xml = xmlCues.split('<measure number="1">')[1].split("</measure>")[0];
  const m2Xml = xmlCues.split('<measure number="2">')[1].split("</measure>")[0];
  assertEquals((m1Xml.match(/<kind text="D">/g) ?? []).length, 1);
  assertStringIncludes(m1Xml, "<backup><duration>48</duration></backup>");
  assertEquals((m2Xml.match(/<kind text="G">/g) ?? []).length, 1);
  assertEquals((m2Xml.match(/<kind text="D">/g) ?? []).length, 1);

  // 3. Recording with words + chords and no usable melody notes STILL succeeds in lead-sheet mode
  const recLeadOnly = await reconcileArrangementSources(
    {
      songTitle: "Chords Only Rec",
      recordings: [
        {
          id: "rec-no-mel",
          chords: [
            { measure: 1, beat: 1, chord: "G", lyric: "Hold" },
            { measure: 1, beat: 3, chord: "D", lyric: "fast" },
          ],
          notes: [{ pitch: "C3", measure: 1, beat: 1, durationBeats: 4, instrument: "piano" }],
        },
      ],
    },
    { requestedOutput: "lead-sheet" },
  );
  assertEquals(recLeadOnly.status, "reconciled");
  assertEquals(recLeadOnly.arrangementReady, true);
  assertEquals(recLeadOnly.leadSheetAvailable, true);
  assertEquals(recLeadOnly.melodyEstablished, false);
  assertEquals(recLeadOnly.leadSheetDefinition?.sections[0].lines[0].lyrics, "[G]Hold [D]fast");
});

Deno.test("lead sheet built without melody notes leaves out the harmony singer's words", async () => {
  const res = await reconcileArrangementSources(
    {
      songTitle: "Harmony Words",
      recordings: [
        {
          id: "rec-harmony",
          chords: [
            { measure: 1, beat: 1, chord: "G", lyric: "Hold" },
            { measure: 1, beat: 3, chord: "D", lyric: "fast" },
          ],
          notes: [
            {
              pitch: "E4",
              measure: 1,
              beat: 2,
              durationBeats: 1,
              voice: "harmony",
              confidence: 0.9,
              lyric: "ooh",
            },
            {
              pitch: "C3",
              measure: 1,
              beat: 4,
              durationBeats: 1,
              instrument: "piano",
              confidence: 0.9,
              lyric: "la",
            },
          ],
        },
      ],
    },
    { requestedOutput: "lead-sheet" },
  );
  assertEquals(res.status, "reconciled");
  assertEquals(res.melodyEstablished, false);
  assertEquals(res.leadSheetDefinition?.sections[0].lines[0].lyrics, "[G]Hold [D]fast");
});

Deno.test("tracks superseded/unmatched corrections, merges staff lyrics without phantom recording blame, keeps unreviewed staff notes unconfirmed, and checks single-recording IDs", async () => {
  // 1. Corrections: 3 whole-measure revisions, whole-measure superseding single-beat, duplicate beat, and no-match deletion
  const corrRes = await reconcileArrangementSources({
    songTitle: "Corrections Edge Cases",
    musicianParts: [
      {
        id: "mel",
        partName: "melody",
        role: "melody",
        origin: "human-midi",
        notes: [
          { pitch: "C5", measure: 1, beat: 1, durationBeats: 4 },
          { pitch: "D5", measure: 2, beat: 2, durationBeats: 1 },
        ],
      },
    ],
    corrections: [
      {
        partName: "melody",
        measure: 1,
        description: "WM 1",
        replacementNotes: [{ pitch: "D5", measure: 1, beat: 1, durationBeats: 4 }],
      },
      {
        partName: "melody",
        measure: 1,
        description: "WM 2",
        replacementNotes: [{ pitch: "E5", measure: 1, beat: 1, durationBeats: 4 }],
      },
      {
        partName: "melody",
        measure: 1,
        description: "WM 3",
        replacementNotes: [{ pitch: "F5", measure: 1, beat: 1, durationBeats: 4 }],
      },
      {
        partName: "melody",
        measure: 2,
        beat: 2,
        description: "Beat A",
        replacementNotes: [{ pitch: "A4", measure: 2, beat: 2, durationBeats: 1 }],
      },
      {
        partName: "melody",
        measure: 2,
        beat: 2,
        description: "Beat B",
        replacementNotes: [{ pitch: "B4", measure: 2, beat: 2, durationBeats: 1 }],
      },
      {
        partName: "melody",
        measure: 2,
        description: "Whole m2",
        replacementNotes: [{ pitch: "C5", measure: 2, beat: 1, durationBeats: 4 }],
      },
      {
        partName: "melody",
        measure: 9,
        beat: 1,
        description: "Ghost delete",
        replacementNotes: [],
      },
    ],
  });
  assertEquals(corrRes.appliedCorrections.map((c) => c.description), ["WM 3", "Whole m2"]);
  assertEquals(
    corrRes.unappliedCorrections.map((c) => c.description).sort(),
    ["Beat A", "Beat B", "Ghost delete", "WM 1", "WM 2"],
  );

  // 2. Musician MIDI melody + handwritten staff with lyrics & disagreement (no recording)
  const midiWithStaff = await reconcileArrangementSources({
    songTitle: "MIDI Plus Staff",
    musicianParts: [
      {
        id: "p-mel",
        partName: "melody",
        role: "melody",
        origin: "human-midi",
        notes: [
          { pitch: "C5", measure: 1, beat: 1, durationBeats: 2 },
          { pitch: "D5", measure: 1, beat: 3, durationBeats: 2 },
        ],
      },
    ],
    handwrittenStaves: [
      {
        id: "staff-lyrics",
        notes: [
          { pitch: "C5", measure: 1, beat: 1, durationBeats: 2, lyric: "Dark" },
          { pitch: "E5", measure: 1, beat: 3, durationBeats: 2, lyric: "light" },
          { pitch: "G5", measure: 2, beat: 1, durationBeats: 2, lyric: "extra" },
        ],
      },
    ],
  });
  assertEquals(midiWithStaff.confirmedNotes.map((n) => [n.pitch, n.lyric]), [
    ["C5", "Dark"],
    ["D5", "light"],
  ]);
  for (const u of midiWithStaff.uncertainPassages) {
    assertFalse(u.detail.toLowerCase().includes("recording"));
    assertEquals(u.recordingCandidate, undefined);
  }
  assertEquals(
    midiWithStaff.uncertainPassages.some((u) => u.reason === "staff-only-addition"),
    true,
  );

  // 3. Unreviewed handwritten-staff-only notes (incl. low-confidence 0.40) remain confirmed: false
  const unreviewedStaff = await reconcileArrangementSources({
    songTitle: "Unreviewed Staff",
    handwrittenStaves: [
      {
        id: "s-raw",
        notes: [
          { pitch: "G4", measure: 1, beat: 1, durationBeats: 2 },
          { pitch: "A4", measure: 1, beat: 3, durationBeats: 2, confidence: 0.4 },
        ],
      },
    ],
  });
  assertEquals(unreviewedStaff.confirmedNotes.every((n) => n.confirmed === false), true);
  assertEquals(unreviewedStaff.uncertainPassages.length, 1);

  // 4. Unknown --recording-id fails even when only one eligible recording exists
  await assertRejects(
    () =>
      reconcileArrangementSources(
        {
          recordings: [{
            id: "only-take",
            notes: [{ pitch: "G4", measure: 1, beat: 1, durationBeats: 4 }],
          }],
        },
        { selectedRecordingId: "typo" },
      ),
    Error,
    "Unknown selectedRecordingId",
  );
});
