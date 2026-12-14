// test/sheet_music_sources.test.ts
// Tests for sheet music source reconciliation, workspace preservation, and release-source rules (web-jam-tools#2172).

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
  assertEquals(result.melodyEstablished, false);
  assertEquals(result.arrangementReady, false);
  assertEquals(result.waitingFor, "melody-source");
  assertEquals(result.sungNotePitchesOpen, true);
  assertEquals(result.sungNoteLengthsOpen, true);
  assertEquals(result.generatedAccompanimentCount, 0);
  assertEquals(result.parts.length, 0);
  assert(result.openChordWordPositions.length >= 4);
  assert(result.openChordWordPositions.every((p) => p.sungPitchOpen && p.sungLengthOpen));

  const extracted = extractChordWordPositions({
    id: "bbr-scan",
    song: CHORD_LYRIC_FIXTURE,
  });
  assertEquals(extracted.positions[0].chord, "G");
});

Deno.test("recording-only input supports lead sheet, staff score, both, and requested staff scopes", async () => {
  const scopes: Array<{
    output: "lead-sheet" | "staff-score" | "both";
    scope: "melody" | "harmony" | "melody-and-harmony" | "piano-and-voices";
    expectedParts: string[];
  }> = [
    { output: "lead-sheet", scope: "melody", expectedParts: ["melody"] },
    { output: "staff-score", scope: "harmony", expectedParts: ["harmony"] },
    { output: "both", scope: "melody-and-harmony", expectedParts: ["melody", "harmony"] },
    { output: "both", scope: "piano-and-voices", expectedParts: ["melody", "harmony", "piano"] },
  ];

  const baseInput: ArrangementSourcesInput = {
    songTitle: "Truth",
    recordings: [
      {
        id: "take-1",
        label: "Original recording",
        performanceId: "truth-studio-v1",
        durationSeconds: 215.4,
        tempoBpm: 96,
        notes: [
          {
            pitch: "G4",
            measure: 1,
            beat: 1,
            durationBeats: 1,
            startSeconds: 0.5,
            endSeconds: 1.1,
          },
          {
            pitch: "B4",
            measure: 1,
            beat: 2,
            durationBeats: 1,
            confidence: 0.55,
            startSeconds: 1.2,
            endSeconds: 1.8,
          },
          {
            pitch: "D5",
            measure: 2,
            beat: 1,
            durationBeats: 2,
            uncertain: true,
            startSeconds: 2.0,
            endSeconds: 3.1,
          },
          {
            pitch: "D4",
            measure: 1,
            beat: 1,
            durationBeats: 2,
            voice: "harmony",
          },
        ],
      },
      {
        id: "take-2",
        label: "Rehearsal Zoom take",
        performanceId: "truth-zoom-live",
        durationSeconds: 198.2,
        notes: [],
      },
    ],
  };

  for (const cfg of scopes) {
    const res = await reconcileArrangementSources(baseInput, {
      requestedOutput: cfg.output,
      staffScope: cfg.scope,
      releaseMode: false,
    });
    assertEquals(res.status, "reconciled");
    assertEquals(res.sourceMode, "recording-only");
    assertEquals(res.melodyEstablished, true);
    assertEquals(res.arrangementReady, true);
    assertEquals(res.distinctPerformances.length, 2);
    assertEquals(res.distinctPerformances[0].durationSeconds, 215.4);
    assertEquals(res.distinctPerformances[1].durationSeconds, 198.2);
    assertEquals(
      res.parts.map((p) => p.partName),
      cfg.expectedParts,
    );
    assertEquals(res.uncertainPassages.length, 2);
    assertEquals(res.leadSheetAvailable, cfg.output !== "staff-score");
    assert(res.musicXml && res.musicXml.includes("<score-partwise"));
  }
});

Deno.test("handwritten staff alone establishes tune and integrates guitar chord & lyric sheet", async () => {
  const res = await reconcileArrangementSources({
    songTitle: "Truth",
    handwrittenStaves: [
      {
        id: "staff-1",
        label: "Handwritten treble melody",
        editedByHuman: true,
        notes: [
          { pitch: "G4", measure: 1, beat: 1, durationBeats: 1 },
          { pitch: "A4", measure: 1, beat: 2, durationBeats: 1 },
          { pitch: "B4", measure: 1, beat: 3, durationBeats: 2, tieStart: true },
          { pitch: "G4", measure: 2, beat: 1, durationBeats: 2, tieStop: true },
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
  assertEquals(res.confirmedNotes.length, 4);
  assertEquals(res.confirmedNotes[0].chordSymbol, "G");
  assertEquals(res.confirmedNotes[0].lyric, "Hold");
  assert(res.musicXml?.includes('<tie type="start"/>'));
  assert(res.musicXml?.includes("<harmony>"));
});

Deno.test("reconciling both recording and handwritten staff confirms enharmonics and flags disagreements", async () => {
  const res = await reconcileArrangementSources({
    songTitle: "Reconciled Tune",
    handwrittenStaves: [
      {
        id: "hand-1",
        notes: [
          { pitch: "Bb4", measure: 1, beat: 1, durationBeats: 1, lyric: "Hold" },
          { pitch: "G4", measure: 1, beat: 2, durationBeats: 1, lyric: "fast" },
          { pitch: "F4", measure: 2, beat: 1, durationBeats: 2, lyric: "now" },
        ],
      },
    ],
    recordings: [
      {
        id: "rec-1",
        notes: [
          // Enharmonic equivalent Bb4 == A#4 -> confirmed!
          {
            pitch: "A#4",
            measure: 1,
            beat: 1.05,
            durationBeats: 1,
            startSeconds: 1.0,
            endSeconds: 1.5,
          },
          // Pitch conflict G4 vs F#4 -> flagged!
          {
            pitch: "F#4",
            measure: 1,
            beat: 2,
            durationBeats: 1,
            startSeconds: 1.5,
            endSeconds: 2.0,
          },
          // Extra note in handwritten measure 2 -> flagged!
          {
            pitch: "A4",
            measure: 2,
            beat: 3,
            durationBeats: 1,
            startSeconds: 3.0,
            endSeconds: 3.5,
          },
          // Duration mismatch on m.2 beat 1 -> flagged!
          {
            pitch: "F4",
            measure: 2,
            beat: 1,
            durationBeats: 0.5,
            startSeconds: 2.0,
            endSeconds: 2.3,
          },
        ],
      },
    ],
  });

  assertEquals(res.status, "reconciled");
  assertEquals(res.sourceMode, "both");
  assertEquals(res.confirmedNotes[0].provenance, "both");
  assertEquals(res.confirmedNotes[0].confirmed, true);
  assertEquals(res.confirmedNotes[0].pitch, "Bb4"); // Preserves handwritten spelling

  const reasons = res.uncertainPassages.map((u) => u.reason);
  assert(reasons.includes("source-disagreement"));
  assert(reasons.includes("duration-mismatch"));
  assert(reasons.includes("recording-only-addition"));
});

Deno.test("noise filtering strips transients, low-confidence, accompaniment, unpitched, and overtones", async () => {
  const noisyEvents = [
    { pitch: "C4", measure: 1, beat: 1, durationBeats: 1, confidence: 0.92, voice: "melody" },
    // Duplicate simultaneous backing overtone at m.1 b.1
    { pitch: "G4", measure: 1, beat: 1, durationBeats: 1, confidence: 0.65, voice: "backing" },
    // Backing chord / accompaniment instrument
    { pitch: "E3", measure: 1, beat: 1, durationBeats: 2, instrument: "backing-chord" },
    // Low confidence glitch
    { pitch: "F#6", measure: 1, beat: 2, durationBeats: 0.5, confidence: 0.18 },
    // Ultra-short transient spike
    { pitch: "C5", measure: 1, beat: 3, durationBeats: 0.05, confidence: 0.9 },
    // Unpitched noise token
    { pitch: "Perc?", measure: 1, beat: 4, durationBeats: 0.5, confidence: 0.8 },
  ];

  const { kept, filtered } = filterRecordingNotes(noisyEvents);
  assertEquals(kept.length, 1);
  assertEquals(kept[0].pitch, "C4");
  assertEquals(filtered.length, 5);
  assertEquals(
    new Set(filtered.map((f) => f.reason)),
    new Set([
      "spurious-overtone",
      "non-melody-track",
      "low-confidence",
      "short-transient",
      "unpitched-noise",
    ]),
  );

  // Noise-only recording fails closed as missing-melody without inventing notes
  const noiseOnlyRes = await reconcileArrangementSources({
    songTitle: "Noisy Room",
    recordings: [{ id: "rec-noise", notes: noisyEvents.slice(2) }],
    chordLyricSheet: { id: "c1", song: CHORD_LYRIC_FIXTURE },
  });

  assertEquals(noiseOnlyRes.status, "missing-melody");
  assertEquals(noiseOnlyRes.melodyEstablished, false);
  assertEquals(noiseOnlyRes.arrangementReady, false);
  assertEquals(noiseOnlyRes.leadSheetAvailable, true);
  assertEquals(noiseOnlyRes.confirmedNotes.length, 0);
  assertEquals(noiseOnlyRes.noiseFiltered.length, 4);
  assertEquals(noiseOnlyRes.missingMelodyMeasures, [1]);
});

Deno.test("missing melody refuses synthesis when staff and recording have no vocal tune", async () => {
  const res = await reconcileArrangementSources(
    {
      songTitle: "Incomplete Draft",
      handwrittenStaves: [{ id: "empty-staff", notes: [] }],
      chordLyricSheet: { id: "c1", song: CHORD_LYRIC_FIXTURE },
    },
    { totalMeasures: 4 },
  );

  assertEquals(res.status, "missing-melody");
  assertEquals(res.melodyEstablished, false);
  assertEquals(res.missingMelodyMeasures, [1, 2, 3, 4]);
  assertEquals(res.generatedAccompanimentCount, 0);
});

Deno.test("release mode preserves human MIDI and corrections, isolates AI experiments, and leaves gaps open", async () => {
  const res = await reconcileArrangementSources(
    {
      songTitle: "Dark Light",
      musicianParts: [
        {
          id: "p-mel",
          partName: "melody",
          role: "melody",
          origin: "human-transcription",
          notes: [
            { pitch: "E4", measure: 1, beat: 1, durationBeats: 2, lyric: "Dark" },
            { pitch: "G4", measure: 2, beat: 1, durationBeats: 2, lyric: "light" },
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
      corrections: [
        {
          partName: "melody",
          measure: 2,
          beat: 1,
          description: "Maria raised m.2 beat 1 from G4 to A4",
          replacementNotes: [{
            pitch: "A4",
            measure: 2,
            beat: 1,
            durationBeats: 2,
            lyric: "light",
          }],
        },
      ],
    },
    {
      releaseMode: true,
      requestedParts: ["melody", "flute", "piano", "tenor"],
      totalMeasures: 3,
    },
  );

  assertEquals(res.status, "incomplete-release");
  assertEquals(res.waitingFor, "missing-parts");
  assertEquals(res.arrangementReady, false);
  assertEquals(res.generatedAccompanimentCount, 0);

  // Musician correction applied cleanly
  assertEquals(res.appliedCorrections.length, 1);
  assertEquals(res.confirmedNotes[1].pitch, "A4");
  assertEquals(res.confirmedNotes[1].provenance, "human-correction");

  // AI experiment rejected from release parts and MusicXML
  assertEquals(res.excludedAiExperiments.length, 1);
  assertEquals(res.excludedAiExperiments[0].partName, "piano");
  assertFalse(res.musicXml?.includes("<step>C</step><octave>3</octave>"));

  // Missing parts and partial gaps identified cleanly and left open
  const missingByPart = new Map(res.missingParts.map((m) => [m.partName, m.missingMeasures]));
  assertEquals(missingByPart.get("melody"), [3]);
  assertEquals(missingByPart.get("flute"), [2, 3]);
  assertEquals(missingByPart.get("piano"), [1, 2, 3]);
  assertEquals(missingByPart.get("tenor"), [1, 2, 3]);
  assertStringIncludes(res.musicXml ?? "", "Open for musician (piano)");
  assertStringIncludes(res.musicXml ?? "", '<rest measure="yes"/>');
});

Deno.test("private /tmp/sheet-music workspace preserves source files, hand-edited docx, and probes WAV audio", async () => {
  const tempRoot = await Deno.makeTempDir({ prefix: "sheet-music-sources-test-" });
  const workspaceBase = path.join(tempRoot, "workspaces");
  const wavPath = path.join(tempRoot, "truth-clip.wav");
  const docxPath = path.join(tempRoot, "hand-edited.docx");
  const masterPath = path.join(tempRoot, "Truth - arrangement.mscz");

  try {
    // Write a tiny valid RIFF/WAVE mono PCM audio file (or use ffmpeg when available).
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

    // Untagged docx buffer simulates human-authored or hand-edited Word file.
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
      assert(
        (res.audioProbes[0].durationSeconds ?? 0) > 0.3,
        "ffprobe should report positive WAV duration",
      );
      assert(
        (res.distinctPerformances[0].durationSeconds ?? 0) > 0.3,
        "Recording summary should inherit probed duration",
      );
    }

    // Verify originals stayed byte-for-byte untouched & temp workspace cleaned up.
    assertEquals(await computeSha256Hex(await Deno.readFile(wavPath)), origWavHash);
    assertEquals(await computeSha256Hex(await Deno.readFile(docxPath)), origDocxHash);
    const remaining = [];
    for await (const entry of Deno.readDir(workspaceBase)) {
      remaining.push(entry.name);
    }
    assertEquals(remaining.length, 0);

    // Direct workspace verification test + tamper detection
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

Deno.test("sources fail closed on empty input, invalid handwritten pitches, missing files, and bad CLI flags", async () => {
  await assertRejects(() => reconcileArrangementSources({}), Error, "No arrangement sources");
  await assertRejects(
    () =>
      reconcileArrangementSources({
        handwrittenStaves: [{
          id: "bad",
          notes: [{ pitch: "ZZ9", measure: 1, beat: 1, durationBeats: 1 }],
        }],
      }),
    Error,
    "Invalid pitch",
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

  // Also test probeAudioFile error path
  const badProbe = await probeAudioFile("/tmp/nonexistent-audio-fixture-999999.wav");
  assert(badProbe.error);

  assert(formatUsage().includes("sheet-music:reconcile"));
  assertEquals(parseReconcileArgs(["--help"]).help, true);
  assertEquals(
    parseReconcileArgs(["-i", "foo.json", "--release", "--total-measures", "4"]).totalMeasures,
    4,
  );
  assertEquals(await runCli(["--help"]), 0);
  assertEquals(await runCli([]), 1);
  assertEquals(await runCli(["--output-mode", "bad"]), 1);
  assertEquals(await runCli(["--staff-scope", "bad"]), 1);
  assertEquals(await runCli(["--total-measures", "0"]), 1);
  assertEquals(await runCli(["--json", "{}"]), 1);
  assertEquals(
    await runCli([
      "--json",
      JSON.stringify({
        recordings: [{ id: "r1", notes: [{ pitch: "C4", measure: 1, beat: 1, durationBeats: 1 }] }],
        musicianParts: [
          {
            id: "ai-draft",
            partName: "harmony",
            role: "harmony",
            origin: "ai-experiment",
            notes: [{ pitch: "E4", measure: 1, beat: 1, durationBeats: 1 }],
          },
        ],
      }),
      "--output-mode",
      "staff-score",
      "--staff-scope",
      "melody",
    ]),
    0,
  );
});

Deno.test("buildReconciliationMusicXml escapes titles/lyrics and isolates experimental parts", () => {
  const xml = buildReconciliationMusicXml(
    "Me & You <Live>",
    [
      {
        partName: "melody",
        role: "melody",
        origin: "reconciled-sources",
        notes: [{
          pitch: "C4",
          measure: 1,
          beat: 1,
          durationBeats: 4,
          lyric: "A & B",
          provenance: "both",
          confirmed: true,
        }],
        measuresCovered: [1],
        missingMeasures: [],
        isExperimental: false,
        isOpenPlaceholder: false,
      },
      {
        partName: "ai-draft",
        role: "harmony",
        origin: "ai-experiment",
        notes: [{
          pitch: "G5",
          measure: 1,
          beat: 1,
          durationBeats: 4,
          provenance: "recording",
          confirmed: false,
        }],
        measuresCovered: [1],
        missingMeasures: [],
        isExperimental: true,
        isOpenPlaceholder: false,
      },
    ],
    1,
  );
  assertStringIncludes(xml, "Me &amp; You &lt;Live&gt;");
  assertStringIncludes(xml, "A &amp; B");
  assertFalse(xml.includes("ai-draft"));
});

Deno.test("deno.json registers sheet-music:reconcile via scoped launcher (Rule 21) and executes end-to-end", async () => {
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
  const outputFile = path.join(tempDir, "report,out.json");
  const launcherPath = new URL("../scripts/sheet-music-reconcile.sh", import.meta.url).pathname;

  try {
    const chordInput: ArrangementSourcesInput = {
      chordLyricSheet: { id: "c1", song: CHORD_LYRIC_FIXTURE },
    };
    await Deno.writeTextFile(inputFile, JSON.stringify(chordInput));

    // Help through launcher
    const helpOut = await new Deno.Command("bash", {
      args: [launcherPath, "--help"],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(helpOut.code, 0);
    assertStringIncludes(
      new TextDecoder().decode(helpOut.stdout),
      "Usage: deno task sheet-music:reconcile",
    );

    // Chord-only with comma in paths and --fail-on-incomplete -> exit 2 and valid output JSON
    const runOut = await new Deno.Command("bash", {
      args: [launcherPath, "--input", inputFile, "--output", outputFile, "--fail-on-incomplete"],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(runOut.code, 2);
    const written = JSON.parse(await Deno.readTextFile(outputFile));
    assertEquals(written.status, "waiting-for-melody");
    assertEquals(written.leadSheetAvailable, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});
