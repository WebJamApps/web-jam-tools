/**
 * Comprehensive tests for release download preparation ("Download formats" and
 * "Album downloads", web-jam-tools#2244): synthetic master WAVs (24-bit/48kHz
 * and 16-bit/44.1kHz), cover art, tag privacy, PCM lossless check, MP3 320kbps
 * check, atomic hold-on-failure, incremental rebuilds, broken archives, and CLI.
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import * as path from "@std/path";
import { runDownloadsCli } from "../../src/downloads/cli.ts";
import {
  assertCleanPublicMetadataValue,
  buildPublicTrackTags,
  decodePcmBytes,
  defaultMediaRunner,
  exportTrackFormat,
  extractEmbeddedCoverBytes,
  type FfprobeReport,
  type MediaRunner,
  mp3SampleRateFor,
  normalizeSha256,
  pcmFormatForBitDepth,
  probeMedia,
  sha256Bytes,
  sha256File,
  validateCoverImage,
  validateMasterWav,
  verifyExportedTrack,
} from "../../src/downloads/media.ts";
import {
  ArchiveValidationError,
  formatArchiveFilename,
  formatTrackFilename,
  getDefaultReleasesDir,
  prepareReleaseDownloads,
  sanitizeFilenameSegment,
  validateReleaseSpecStructure,
  verifyArchiveAgainstSpec,
} from "../../src/downloads/prepare.ts";
import type { ReleaseSpec } from "../../src/downloads/types.ts";
import { buildZipArchive, crc32, readZipArchive } from "../../src/downloads/zip.ts";

const REPO_ROOT = new URL("../../", import.meta.url).pathname;

async function runFfmpegRaw(args: string[]): Promise<void> {
  const res = await new Deno.Command("ffmpeg", {
    args: ["-y", "-v", "error", ...args],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (res.code !== 0) {
    throw new Error(`ffmpeg setup failed: ${new TextDecoder().decode(res.stderr)}`);
  }
}

async function createSyntheticStereoWav(
  outPath: string,
  opts: { sampleRate: number; bitDepth: 16 | 24; freqL: number; freqR: number; extraTag?: string },
): Promise<string> {
  const codec = opts.bitDepth === 24 ? "pcm_s24le" : "pcm_s16le";
  const args = [
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${opts.freqL}:sample_rate=${opts.sampleRate}:duration=0.25`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${opts.freqR}:sample_rate=${opts.sampleRate}:duration=0.25`,
    "-filter_complex",
    "[0:a][1:a]amerge=inputs=2[a]",
    "-map",
    "[a]",
    "-c:a",
    codec,
  ];
  if (opts.extraTag) {
    args.push("-metadata", `comment=${opts.extraTag}`);
  }
  args.push(outPath);
  await runFfmpegRaw(args);
  return await sha256File(outPath);
}

async function createSyntheticCover(outPath: string, color = "purple"): Promise<string> {
  await runFfmpegRaw([
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=200x200`,
    "-frames:v",
    "1",
    outPath,
  ]);
  return await sha256File(outPath);
}

/**
 * Copies a WAV and appends the session marker a recording program writes: a `cue `
 * point plus an `adtl` `labl` label. FFmpeg's own WAV writer drops chapters, so this
 * is the only way to give a master a chapter that export must strip.
 */
async function addCueMarkerChapter(
  sourcePath: string,
  outputPath: string,
  label: string,
  sampleOffset: number,
): Promise<void> {
  const encoder = new TextEncoder();
  const source = await Deno.readFile(sourcePath);
  const sourcePad = source.length % 2;

  const cue = new Uint8Array(36);
  const cueView = new DataView(cue.buffer);
  cue.set(encoder.encode("cue "), 0);
  cueView.setUint32(4, 28, true);
  cueView.setUint32(8, 1, true); // one cue point
  cueView.setUint32(12, 1, true); // cue point id
  cue.set(encoder.encode("data"), 20);
  cueView.setUint32(32, sampleOffset, true);

  const text = encoder.encode(`${label}\0`);
  const lablSize = 4 + text.length;
  const lablPad = lablSize % 2;
  const list = new Uint8Array(8 + 4 + 8 + lablSize + lablPad);
  const listView = new DataView(list.buffer);
  list.set(encoder.encode("LIST"), 0);
  listView.setUint32(4, 4 + 8 + lablSize + lablPad, true);
  list.set(encoder.encode("adtl"), 8);
  list.set(encoder.encode("labl"), 12);
  listView.setUint32(16, lablSize, true);
  listView.setUint32(20, 1, true); // label for cue point id 1
  list.set(text, 24);

  const output = new Uint8Array(source.length + sourcePad + cue.length + list.length);
  output.set(source, 0);
  output.set(cue, source.length + sourcePad);
  output.set(list, source.length + sourcePad + cue.length);
  new DataView(output.buffer).setUint32(4, output.length - 8, true);
  await Deno.writeFile(outputPath, output);
}

async function deflateRawBytes(raw: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(raw as unknown as BodyInit).body!.pipeThrough(
    new CompressionStream("deflate-raw"),
  );
  return await new Response(stream).bytes();
}

Deno.test("deno.json registers downloads tasks with scoped permissions (Rule 12, Rule 21)", async () => {
  const raw = await Deno.readTextFile(path.join(REPO_ROOT, "deno.json"));
  const cfg = JSON.parse(raw) as { tasks?: Record<string, string> };
  const tasks = cfg.tasks ?? {};

  for (const name of ["downloads:prepare", "downloads:verify-archive", "downloads:verify-track"]) {
    const cmd = tasks[name];
    assert(typeof cmd === "string", `Missing task ${name} in deno.json`);
    assert(!/\s(-A|--allow-all)\b/.test(cmd), `${name} must not use blanket -A/--allow-all`);
    assert(!/--allow-net\b/.test(cmd), `${name} must not allow network`);
    assert(cmd.includes("--allow-env=HOME"), `${name} must scope --allow-env=HOME`);
    assert(
      cmd.includes("--allow-run=ffmpeg,ffprobe"),
      `${name} must scope --allow-run=ffmpeg,ffprobe`,
    );
    assert(
      cmd.includes("--allow-read=.,/tmp,$HOME/Dropbox/joshandmariamusic"),
      `${name} must scope --allow-read`,
    );
    assert(!/--allow-read(?!=)/.test(cmd), `${name} must not use unscoped --allow-read`);
    assert(!/--allow-write(?!=)/.test(cmd), `${name} must not use unscoped --allow-write`);
    if (name === "downloads:prepare") {
      assert(
        cmd.includes("--allow-write=/tmp,$HOME/Dropbox/joshandmariamusic/audio/releases"),
        "downloads:prepare must scope --allow-write to /tmp and releases dir",
      );
    } else {
      assert(cmd.includes("--allow-write=/tmp"), `${name} must scope --allow-write to /tmp`);
    }
  }
});

Deno.test("zip builder and reader roundtrip STORE and DEFLATE entries and reject broken archives", async () => {
  const enc = new TextEncoder();
  const payloadA = enc.encode("track one bytes");
  const payloadB = enc.encode("cover bytes");
  const zipBytes = buildZipArchive([
    { name: "01 - Track One.mp3", data: payloadA },
    { name: "cover.png", data: payloadB },
  ]);

  const parsed = await readZipArchive(zipBytes);
  assertEquals(parsed.map((e) => e.name), ["01 - Track One.mp3", "cover.png"]);
  assertEquals(parsed[0].data, payloadA);
  assertEquals(parsed[1].data, payloadB);

  // Also test DEFLATE reading by mutating a single-entry ZIP to method 8
  const rawContent = enc.encode("compressible repeated content ".repeat(10));
  const compressed = await deflateRawBytes(rawContent);
  const nameBytes = enc.encode("deflated.txt");
  const fileCrc = crc32(rawContent);
  const local = new Uint8Array(30 + nameBytes.length + compressed.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(6, 0x0800, true);
  lv.setUint16(8, 8, true);
  lv.setUint32(14, fileCrc, true);
  lv.setUint32(18, compressed.length, true);
  lv.setUint32(22, rawContent.length, true);
  lv.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  local.set(compressed, 30 + nameBytes.length);

  const cd = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(cd.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(8, 0x0800, true);
  cv.setUint16(10, 8, true);
  cv.setUint32(16, fileCrc, true);
  cv.setUint32(20, compressed.length, true);
  cv.setUint32(24, rawContent.length, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint32(42, 0, true);
  cd.set(nameBytes, 46);

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, local.length, true);

  const deflateZip = new Uint8Array(local.length + cd.length + eocd.length);
  deflateZip.set(local, 0);
  deflateZip.set(cd, local.length);
  deflateZip.set(eocd, local.length + cd.length);
  const parsedDeflate = await readZipArchive(deflateZip);
  assertEquals(parsedDeflate[0].data, rawContent);

  // Builder guards
  assertThrows(() => buildZipArchive([]), Error, "empty");
  assertThrows(
    () =>
      buildZipArchive([
        { name: "dup.mp3", data: payloadA },
        { name: "dup.mp3", data: payloadB },
      ]),
    Error,
    "Duplicate",
  );
  assertThrows(
    () => buildZipArchive([{ name: "../escape.mp3", data: payloadA }]),
    Error,
    "unsafe path segment",
  );
  assertThrows(
    () => buildZipArchive([{ name: "/abs.mp3", data: payloadA }]),
    Error,
    "relative",
  );
  assertThrows(
    () => buildZipArchive([{ name: "bad\\path.mp3", data: payloadA }]),
    Error,
    "path separator",
  );

  // Reader guards: truncated & CRC mismatch & trailing garbage
  await assertRejects(() => readZipArchive(new Uint8Array(10)), Error, "truncated");
  await assertRejects(
    () => readZipArchive(new Uint8Array([...zipBytes, 0x99])),
    Error,
    "End of Central Directory",
  );

  // Corrupt 1 byte inside first entry payload -> CRC-32 mismatch
  const badCrcZip = zipBytes.slice();
  const trackNameOffset = 30 + enc.encode("01 - Track One.mp3").length;
  badCrcZip[trackNameOffset] ^= 0xff;
  await assertRejects(() => readZipArchive(badCrcZip), Error, "CRC-32 mismatch");
});

async function unzipTest(zipPath: string): Promise<{ code: number; output: string }> {
  const res = await new Deno.Command("unzip", {
    args: ["-t", zipPath],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decoder = new TextDecoder();
  return { code: res.code, output: decoder.decode(res.stdout) + decoder.decode(res.stderr) };
}

Deno.test("zip reader rejects local headers that disagree with the Central Directory, as a standard extractor does", async () => {
  const enc = new TextEncoder();
  const payload = enc.encode("track one bytes");
  const name = "01 - Track One.mp3";
  const nameLen = enc.encode(name).length;
  const valid = buildZipArchive([
    { name, data: payload },
    { name: "cover.png", data: enc.encode("cover bytes") },
  ]);
  // The first entry's local header starts the archive: flags 6, method 8, CRC 14, sizes 18 and 22.
  const tampered = (mutate: (view: DataView) => void): Uint8Array => {
    const copy = valid.slice();
    mutate(new DataView(copy.buffer));
    return copy;
  };

  const tempDir = await Deno.makeTempDir({ prefix: "zip-local-header-" });
  try {
    const validPath = path.join(tempDir, "valid.zip");
    await Deno.writeFile(validPath, valid);
    assertEquals((await unzipTest(validPath)).code, 0, "the untampered archive must extract");
    assertEquals((await readZipArchive(valid)).length, 2);

    // Only the local method changes to DEFLATE: the Central Directory, names and CRCs still match.
    const badMethod = tampered((v) => v.setUint16(8, 8, true));
    const badMethodPath = path.join(tempDir, "bad-method.zip");
    await Deno.writeFile(badMethodPath, badMethod);
    const extracted = await unzipTest(badMethodPath);
    assert(extracted.code !== 0, "unzip must refuse the archive whose local method was changed");
    assertStringIncludes(extracted.output, "inflate");
    await assertRejects(
      () => readZipArchive(badMethod),
      Error,
      "local header compression method 8 mismatches Central Directory method 0",
    );

    await assertRejects(
      () => readZipArchive(tampered((v) => v.setUint16(6, 0, true))),
      Error,
      "local header flags 0x0 mismatch Central Directory 0x800",
    );
    await assertRejects(
      () => readZipArchive(tampered((v) => v.setUint32(14, crc32(payload) ^ 1, true))),
      Error,
      "local header checksum or sizes mismatch",
    );
    await assertRejects(
      () => readZipArchive(tampered((v) => v.setUint32(18, payload.length + 1, true))),
      Error,
      "local header checksum or sizes mismatch",
    );
    await assertRejects(
      () => readZipArchive(tampered((v) => v.setUint32(22, payload.length + 1, true))),
      Error,
      "local header checksum or sizes mismatch",
    );

    // A streamed entry sets the data-descriptor flag in both headers, leaves the local CRC and
    // sizes zero and follows its data with a descriptor of 32-bit words: an optional signature,
    // the CRC-32, the compressed size and the uncompressed size.
    const single = buildZipArchive([{ name, data: payload }]);
    const dataEnd = 30 + nameLen + payload.length;
    const streamedWith = (descriptorWords: number[]): Uint8Array => {
      const descriptorLen = descriptorWords.length * 4;
      const out = new Uint8Array(single.length + descriptorLen);
      out.set(single.subarray(0, dataEnd), 0);
      out.set(single.subarray(dataEnd), dataEnd + descriptorLen);
      const sv = new DataView(out.buffer);
      sv.setUint16(6, 0x0808, true);
      sv.setUint32(14, 0, true);
      sv.setUint32(18, 0, true);
      sv.setUint32(22, 0, true);
      descriptorWords.forEach((word, i) => sv.setUint32(dataEnd + i * 4, word, true));
      sv.setUint16(dataEnd + descriptorLen + 8, 0x0808, true); // Central Directory flags
      sv.setUint32(out.length - 22 + 16, dataEnd + descriptorLen, true); // Central Directory offset
      return out;
    };
    const sig = 0x08074b50;
    const crc = crc32(payload);
    const size = payload.length;

    // The standard extractor and this reader both accept a descriptor with or without its signature.
    for (
      const [label, words] of [["signed", [sig, crc, size, size]], ["unsigned", [
        crc,
        size,
        size,
      ]]] as const
    ) {
      const bytes = streamedWith([...words]);
      const streamedPath = path.join(tempDir, `streamed-${label}.zip`);
      await Deno.writeFile(streamedPath, bytes);
      assertEquals((await unzipTest(streamedPath)).code, 0, `the ${label} archive must extract`);
      const streamedEntries = await readZipArchive(bytes);
      assertEquals(streamedEntries.map((e) => e.name), [name]);
      assertEquals(streamedEntries[0].data, payload);
    }

    // The flag promises a descriptor, so one that is missing or cut short leaves an archive an
    // extractor refuses (it reports overlapped components); the reader must refuse it too.
    for (
      const [label, words] of [["missing", []], ["truncated", [sig, crc]]] as const
    ) {
      const bytes = streamedWith([...words]);
      const brokenPath = path.join(tempDir, `streamed-${label}.zip`);
      await Deno.writeFile(brokenPath, bytes);
      assert(
        (await unzipTest(brokenPath)).code !== 0,
        `unzip must refuse the archive whose data descriptor is ${label}`,
      );
      await assertRejects(
        () => readZipArchive(bytes),
        Error,
        `data descriptor is missing or disagrees with the Central Directory for ${name}`,
      );
    }

    // A descriptor that is present but disagrees with the Central Directory is refused as well.
    for (
      const [label, words] of [
        ["CRC", [sig, (crc ^ 1) >>> 0, size, size]],
        ["compressed size", [sig, crc, size + 1, size]],
        ["uncompressed size", [sig, crc, size, size + 1]],
        ["unsigned CRC", [(crc ^ 1) >>> 0, size, size]],
      ] as const
    ) {
      await assertRejects(
        () => readZipArchive(streamedWith([...words])),
        Error,
        "data descriptor is missing or disagrees with the Central Directory",
        `a descriptor with the wrong ${label}`,
      );
    }
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("public metadata sanitization, filename formatting, and spec validation refuse leaks", () => {
  assertEquals(normalizeSha256("  " + "A".repeat(64) + " ", "sha"), "a".repeat(64));
  let threw = false;
  try {
    normalizeSha256("not-a-sha", "sha");
  } catch {
    threw = true;
  }
  assert(threw);

  assertEquals(assertCleanPublicMetadataValue("  Quiet Light ", "title"), "Quiet Light");

  let pathLeaked = false;
  try {
    assertCleanPublicMetadataValue("Recorded at /home/joshua/audio/master.wav", "title");
  } catch {
    pathLeaked = true;
  }
  assert(pathLeaked);

  let wavLeaked = false;
  try {
    assertCleanPublicMetadataValue("Take from dirty-water.wav", "title");
  } catch {
    wavLeaked = true;
  }
  assert(wavLeaked);

  const tags = buildPublicTrackTags(
    {
      releaseTitle: "Evening Acoustic",
      artist: "Josh & Maria Sherman",
      albumArtist: "Josh & Maria Sherman",
      year: "2026",
    },
    {
      trackNumber: 2,
      title: "River Song",
      version: "Live at Stave & Cork",
      writers: ["Josh Sherman", "Maria Sherman"],
      isrc: "uswjm2600002",
    },
    10,
  );
  assertEquals(tags, {
    title: "River Song",
    subtitle: "Live at Stave & Cork",
    artist: "Josh & Maria Sherman",
    album_artist: "Josh & Maria Sherman",
    album: "Evening Acoustic",
    composer: "Josh Sherman; Maria Sherman",
    track: "02/10",
    date: "2026",
    isrc: "USWJM2600002",
  });

  assertEquals(
    formatTrackFilename(2, 10, "River: Song?", "Live / Roanoke", "flac"),
    "02 - River- Song (Live - Roanoke).flac",
  );
  assertEquals(
    formatArchiveFilename("evening-acoustic", "v1.0.0", "mp3"),
    "evening-acoustic-v1.0.0-mp3.zip",
  );
  assertEquals(sanitizeFilenameSegment("  Quiet   Water  "), "Quiet Water");
  assertStringIncludes(
    getDefaultReleasesDir(),
    path.join("joshandmariamusic", "audio", "releases"),
  );

  // Spec structural checks
  const baseSpec: ReleaseSpec = {
    releaseId: "test-ep",
    version: "v1",
    releaseTitle: "Test EP",
    releaseType: "single",
    artist: "Josh & Maria Sherman",
    albumArtist: "Josh & Maria Sherman",
    coverPath: "/tmp/c.png",
    coverSha256: "0".repeat(64),
    tracks: [
      {
        trackNumber: 1,
        recordingId: "rec-1",
        title: "One",
        writers: ["Josh Sherman"],
        masterWavPath: "/tmp/1.wav",
        approvedWavSha256: "1".repeat(64),
        bothMusiciansApproved: true,
      },
      {
        trackNumber: 2,
        recordingId: "rec-2",
        title: "Two",
        writers: ["Maria Sherman"],
        masterWavPath: "/tmp/2.wav",
        approvedWavSha256: "2".repeat(64),
        bothMusiciansApproved: true,
      },
    ],
  };

  let singleRejected = false;
  try {
    validateReleaseSpecStructure(baseSpec);
  } catch (err) {
    singleRejected = /exactly 1 track/.test(String(err));
  }
  assert(singleRejected);

  // Unapproved track fails closed
  const unapprovedSpec: ReleaseSpec = {
    ...baseSpec,
    releaseType: "ep",
    tracks: [
      baseSpec.tracks[0],
      { ...baseSpec.tracks[1], bothMusiciansApproved: false },
    ],
  };
  let approvalRejected = false;
  try {
    validateReleaseSpecStructure(unapprovedSpec);
  } catch (err) {
    approvalRejected = /bothMusiciansApproved/.test(String(err));
  }
  assert(approvalRejected);

  // Out-of-order trackNumbers fail closed
  const badOrderSpec: ReleaseSpec = {
    ...baseSpec,
    releaseType: "ep",
    tracks: [
      { ...baseSpec.tracks[0], trackNumber: 2 },
      { ...baseSpec.tracks[1], trackNumber: 1 },
    ],
  };
  let orderRejected = false;
  try {
    validateReleaseSpecStructure(badOrderSpec);
  } catch (err) {
    orderRejected = /sequence mismatch/.test(String(err));
  }
  assert(orderRejected);
});

Deno.test("single release (24-bit/48kHz stereo): strips WAV notes, preserves FLAC PCM samples, embeds cover, and checks 320k MP3", async () => {
  const tempRoot = await Deno.makeTempDir({ prefix: "wjt-dl-single-" });
  try {
    const mastersDir = path.join(tempRoot, "masters");
    const releasesDir = path.join(tempRoot, "releases");
    await Deno.mkdir(mastersDir, { recursive: true });

    const wavPath = path.join(mastersDir, "quiet-light.wav");
    const wavSha = await createSyntheticStereoWav(wavPath, {
      sampleRate: 48000,
      bitDepth: 24,
      freqL: 440,
      freqR: 660,
      extraTag: "PRIVATE_NOTES: /home/joshua/secret split=50%",
    });
    const coverPath = path.join(mastersDir, "cover.png");
    const coverSha = await createSyntheticCover(coverPath, "purple");

    const spec: ReleaseSpec = {
      releaseId: "quiet-light",
      version: "v1.0.0",
      releaseTitle: "Quiet Light",
      releaseType: "single",
      artist: "Josh & Maria Sherman",
      albumArtist: "Josh & Maria Sherman",
      coverPath,
      coverSha256: coverSha,
      year: "2026",
      tracks: [
        {
          trackNumber: 1,
          recordingId: "rec-quiet-light-studio",
          title: "Quiet Light",
          version: "Studio",
          writers: ["Josh Sherman", "Maria Sherman"],
          isrc: "USWJM2600010",
          masterWavPath: wavPath,
          approvedWavSha256: wavSha,
          bothMusiciansApproved: true,
        },
      ],
    };

    const res = await prepareReleaseDownloads(spec, { releasesDir });
    const track = res.manifest.tracks[0];

    // Confirm FLAC preserves 48kHz / 24-bit and decoded PCM matches master WAV byte-for-byte
    assertEquals(track.flac.sampleRate, 48000);
    assertEquals(track.flac.bitDepth, 24);
    assertEquals(track.flac.channels, 2);
    assertEquals(track.flac.reusedFromPrior, false);

    const masterPcm = await decodePcmBytes(wavPath, 24);
    const flacPath = path.join(res.downloadsDir, track.flac.filename);
    const flacPcm = await decodePcmBytes(flacPath, 24);
    assertEquals(await sha256Bytes(flacPcm), await sha256Bytes(masterPcm));

    // Confirm MP3 bitrate 320 kbps, standard TIT3/TSRC frames, 0 chapters, and exact cover bytes
    assertEquals(track.mp3.bitrateBps, 320000);
    assertEquals(track.mp3.sampleRate, 48000);
    assertEquals(track.mp3.channels, 2);
    const mp3Path = path.join(res.downloadsDir, track.mp3.filename);
    assertEquals(await sha256Bytes(await extractEmbeddedCoverBytes(mp3Path)), coverSha);
    assertEquals(await sha256Bytes(await extractEmbeddedCoverBytes(flacPath)), coverSha);

    const mp3Probe = await probeMedia(mp3Path);
    assertEquals(mp3Probe.chapters?.length ?? 0, 0);
    assertEquals(mp3Probe.format?.tags?.TIT3, "Studio");
    assertEquals(mp3Probe.format?.tags?.TSRC, "USWJM2600010");
    assertEquals(mp3Probe.format?.tags?.subtitle, undefined);
    assertEquals(mp3Probe.format?.tags?.isrc, undefined);

    // Confirm private master WAV, state, and extra archives are NOT in downloads/
    const stagedFiles: string[] = [];
    for await (const entry of Deno.readDir(res.downloadsDir)) {
      stagedFiles.push(entry.name);
    }
    assertEquals(stagedFiles.sort(), [
      "01 - Quiet Light (Studio).flac",
      "01 - Quiet Light (Studio).mp3",
      "cover.png",
    ]);
    assertEquals(res.manifest.archives.mp3, undefined);
    assertEquals(res.manifest.archives.flac, undefined);
  } finally {
    await Deno.remove(tempRoot, { recursive: true });
  }
});

for (
  const { sampleRate, bitDepth, mp3Rate } of [
    { sampleRate: 96000, bitDepth: 24, mp3Rate: 48000 },
    { sampleRate: 88200, bitDepth: 16, mp3Rate: 44100 },
    // Rates outside the 44.1 and 48 kHz families: FLAC keeps the master rate and MP3 takes the
    // lowest 320 kbps-capable rate that keeps the master's bandwidth, or 48 kHz above it.
    { sampleRate: 22050, bitDepth: 16, mp3Rate: 32000 },
    { sampleRate: 32000, bitDepth: 16, mp3Rate: 32000 },
    { sampleRate: 46000, bitDepth: 24, mp3Rate: 48000 },
    { sampleRate: 100000, bitDepth: 24, mp3Rate: 48000 },
  ] as const
) {
  Deno.test(`approved ${sampleRate} Hz / ${bitDepth}-bit master: FLAC keeps the master rate, MP3 is encoded from the WAV at ${mp3Rate} Hz, and an MP3 short of the master is still rejected`, async () => {
    const tempRoot = await Deno.makeTempDir({ prefix: "wjt-dl-hirate-" });
    try {
      const mastersDir = path.join(tempRoot, "masters");
      const releasesDir = path.join(tempRoot, "releases");
      await Deno.mkdir(mastersDir, { recursive: true });

      const wavPath = path.join(mastersDir, "high-rate.wav");
      const wavSha = await createSyntheticStereoWav(wavPath, {
        sampleRate,
        bitDepth,
        freqL: 440,
        freqR: 660,
      });
      const coverPath = path.join(mastersDir, "cover.png");
      const coverSha = await createSyntheticCover(coverPath, "teal");
      const spec: ReleaseSpec = {
        releaseId: "high-rate",
        version: "v1.0.0",
        releaseTitle: "High Rate",
        releaseType: "single",
        artist: "Josh & Maria Sherman",
        albumArtist: "Josh & Maria Sherman",
        coverPath,
        coverSha256: coverSha,
        year: "2026",
        tracks: [{
          trackNumber: 1,
          recordingId: "rec-high-rate-studio",
          title: "High Rate",
          version: "Studio",
          writers: ["Josh Sherman"],
          isrc: "USWJM2600020",
          masterWavPath: wavPath,
          approvedWavSha256: wavSha,
          bothMusiciansApproved: true,
        }],
      };

      const master = await validateMasterWav(wavPath, wavSha);
      assertEquals(master.sampleRate, sampleRate);
      assertEquals(master.bitDepth, bitDepth);

      // Both exports are prepared and verified; the manifest records each file's own rate.
      const res = await prepareReleaseDownloads(spec, { releasesDir });
      const track = res.manifest.tracks[0];
      assertEquals(track.flac.sampleRate, sampleRate);
      assertEquals(track.flac.bitDepth, bitDepth);
      assertEquals(track.mp3.sampleRate, mp3Rate);
      assertEquals(track.mp3.bitrateBps, 320000);

      // FLAC is lossless at the master's rate; MP3 decodes to the master's length at the MP3 rate.
      const flacPath = path.join(res.downloadsDir, track.flac.filename);
      assertEquals(
        await sha256Bytes(await decodePcmBytes(flacPath, bitDepth)),
        master.pcmSha256,
      );
      const mp3Path = path.join(res.downloadsDir, track.mp3.filename);
      const mp3Pcm = await decodePcmBytes(mp3Path, bitDepth);
      const mp3Frames = mp3Pcm.length / (master.channels * (bitDepth / 8));
      assert(
        Math.abs(mp3Frames - master.sampleFrames * mp3Rate / sampleRate) <= 1152,
        `MP3 decoded to ${mp3Frames} samples for a ${master.sampleFrames}-sample master`,
      );

      // Verification scales the master's length to the MP3 rate: the intact export passes, and an
      // export that is more than one MP3 frame short of that scaled length is rejected.
      const cover = await validateCoverImage(coverPath, coverSha);
      const verified = await verifyExportedTrack({
        filePath: mp3Path,
        format: "mp3",
        master,
        cover,
        expectedTags: track.mp3.tags,
      });
      assertEquals(verified.sampleRate, mp3Rate);
      const missingMp3Frames = 4 * 1152;
      await assertRejects(
        () =>
          verifyExportedTrack({
            filePath: mp3Path,
            format: "mp3",
            master: {
              ...master,
              sampleFrames: master.sampleFrames + missingMp3Frames * sampleRate / mp3Rate,
            },
            cover,
            expectedTags: track.mp3.tags,
          }),
        Error,
        "Decoded MP3 audio length",
      );
    } finally {
      await Deno.remove(tempRoot, { recursive: true });
    }
  });
}

Deno.test("album downloads (16-bit/44.1kHz + duplicate song title versions): packages ordered MP3/FLAC ZIPs, reuses unchanged artifacts, and holds prior verified release on failure", async () => {
  const tempRoot = await Deno.makeTempDir({ prefix: "wjt-dl-album-" });
  try {
    const mastersDir = path.join(tempRoot, "masters");
    const releasesDir = path.join(tempRoot, "releases");
    await Deno.mkdir(mastersDir, { recursive: true });

    const wav1 = path.join(mastersDir, "track1-studio.wav");
    const wav2 = path.join(mastersDir, "track2-live.wav");
    const wav3 = path.join(mastersDir, "track3-closing.wav");
    const sha1 = await createSyntheticStereoWav(wav1, {
      sampleRate: 44100,
      bitDepth: 16,
      freqL: 330,
      freqR: 440,
    });
    const sha2 = await createSyntheticStereoWav(wav2, {
      sampleRate: 44100,
      bitDepth: 16,
      freqL: 550,
      freqR: 660,
    });
    const sha3 = await createSyntheticStereoWav(wav3, {
      sampleRate: 44100,
      bitDepth: 16,
      freqL: 770,
      freqR: 880,
    });

    const coverPath = path.join(mastersDir, "cover.jpg");
    const coverSha = await createSyntheticCover(coverPath, "silver");

    const spec: ReleaseSpec = {
      releaseId: "salem-nights",
      version: "v2026.1",
      releaseTitle: "Salem Nights",
      releaseType: "live-album",
      artist: "Josh & Maria Sherman",
      albumArtist: "Josh & Maria Sherman",
      coverPath,
      coverSha256: coverSha,
      year: "2026",
      tracks: [
        {
          trackNumber: 1,
          recordingId: "rec-misty-studio",
          title: "Misty Morning",
          version: "Studio",
          writers: ["Josh Sherman"],
          masterWavPath: wav1,
          approvedWavSha256: sha1,
          bothMusiciansApproved: true,
        },
        {
          trackNumber: 2,
          recordingId: "rec-misty-live",
          title: "Misty Morning",
          version: "Live at Stave & Cork",
          writers: ["Josh Sherman", "Maria Sherman"],
          masterWavPath: wav2,
          approvedWavSha256: sha2,
          bothMusiciansApproved: true,
        },
        {
          trackNumber: 3,
          recordingId: "rec-goodnight",
          title: "Grace Upon Grace",
          writers: ["Maria Sherman"],
          masterWavPath: wav3,
          approvedWavSha256: sha3,
          bothMusiciansApproved: true,
        },
      ],
    };

    const first = await prepareReleaseDownloads(spec, { releasesDir });
    assertEquals(first.manifest.coverFilename, "cover.jpg");
    assert(first.manifest.archives.mp3);
    assert(first.manifest.archives.flac);
    assertEquals(first.manifest.archives.mp3.trackFilenames, [
      "01 - Misty Morning (Studio).mp3",
      "02 - Misty Morning (Live at Stave & Cork).mp3",
      "03 - Grace Upon Grace.mp3",
    ]);
    assertEquals(first.manifest.archives.flac.trackFilenames, [
      "01 - Misty Morning (Studio).flac",
      "02 - Misty Morning (Live at Stave & Cork).flac",
      "03 - Grace Upon Grace.flac",
    ]);

    // Validate both ZIPs via verifyArchiveAgainstSpec
    const mp3ZipPath = path.join(first.downloadsDir, first.manifest.archives.mp3.filename);
    const flacZipPath = path.join(first.downloadsDir, first.manifest.archives.flac.filename);
    const verifiedMp3Zip = await verifyArchiveAgainstSpec({
      zipPath: mp3ZipPath,
      spec,
      format: "mp3",
      downloadsDir: first.downloadsDir,
    });
    assertEquals(verifiedMp3Zip.entryNames, [
      "01 - Misty Morning (Studio).mp3",
      "02 - Misty Morning (Live at Stave & Cork).mp3",
      "03 - Grace Upon Grace.mp3",
      "cover.jpg",
    ]);
    const verifiedFlacZip = await verifyArchiveAgainstSpec({
      zipPath: flacZipPath,
      spec,
      format: "flac",
      downloadsDir: first.downloadsDir,
    });
    assertEquals(verifiedFlacZip.sha256, first.manifest.archives.flac.sha256);

    // Second run with unchanged inputs reuses every track & archive
    const second = await prepareReleaseDownloads(spec, { releasesDir });
    for (const t of second.manifest.tracks) {
      assertEquals(t.mp3.reusedFromPrior, true);
      assertEquals(t.flac.reusedFromPrior, true);
    }
    assertEquals(second.manifest.archives.mp3?.reusedFromPrior, true);
    assertEquals(second.manifest.archives.flac?.reusedFromPrior, true);

    // Broken-archive rejection suite (all against first verified downloads)
    const mp3Entries = await readZipArchive(await Deno.readFile(mp3ZipPath));
    const coverEntry = mp3Entries.find((e) => e.name === "cover.jpg")!;
    const trackEntries = mp3Entries.filter((e) => e.name !== "cover.jpg");

    const buildBrokenZip = async (
      name: string,
      entries: Array<{ name: string; data: Uint8Array }>,
    ): Promise<string> => {
      const p = path.join(tempRoot, name);
      await Deno.writeFile(p, buildZipArchive(entries));
      return p;
    };

    const brokenZipName = "salem-nights-v2026.1-mp3.zip";
    // 1) Missing track
    const missingDir = path.join(tempRoot, "b1");
    await Deno.mkdir(missingDir, { recursive: true });
    const b1 = path.join(missingDir, brokenZipName);
    await Deno.writeFile(b1, buildZipArchive([trackEntries[0], trackEntries[2], coverEntry]));
    await assertRejects(
      () =>
        verifyArchiveAgainstSpec({
          zipPath: b1,
          spec,
          format: "mp3",
          downloadsDir: first.downloadsDir,
        }),
      ArchiveValidationError,
      "missing track",
    );

    // 2) Out-of-order tracks
    const b2Dir = path.join(tempRoot, "b2");
    await Deno.mkdir(b2Dir, { recursive: true });
    const b2 = path.join(b2Dir, brokenZipName);
    await Deno.writeFile(
      b2,
      buildZipArchive([trackEntries[1], trackEntries[0], trackEntries[2], coverEntry]),
    );
    await assertRejects(
      () =>
        verifyArchiveAgainstSpec({
          zipPath: b2,
          spec,
          format: "mp3",
          downloadsDir: first.downloadsDir,
        }),
      ArchiveValidationError,
      "out of order",
    );

    // 3) Extra private/draft file (e.g. master.wav or notes.txt)
    const b3Dir = path.join(tempRoot, "b3");
    await Deno.mkdir(b3Dir, { recursive: true });
    const b3 = path.join(b3Dir, brokenZipName);
    await Deno.writeFile(
      b3,
      buildZipArchive([
        ...trackEntries,
        coverEntry,
        { name: "private-notes.txt", data: new TextEncoder().encode("split=50%") },
      ]),
    );
    await assertRejects(
      () =>
        verifyArchiveAgainstSpec({
          zipPath: b3,
          spec,
          format: "mp3",
          downloadsDir: first.downloadsDir,
        }),
      ArchiveValidationError,
      "unexpected or unapproved",
    );

    // 4) Missing cover art
    const b4Dir = path.join(tempRoot, "b4");
    await Deno.mkdir(b4Dir, { recursive: true });
    const b4 = path.join(b4Dir, brokenZipName);
    await Deno.writeFile(b4, buildZipArchive(trackEntries));
    await assertRejects(
      () =>
        verifyArchiveAgainstSpec({
          zipPath: b4,
          spec,
          format: "mp3",
          downloadsDir: first.downloadsDir,
        }),
      ArchiveValidationError,
      "missing cover artwork",
    );

    // 5) Altered cover bytes inside archive
    const b5Dir = path.join(tempRoot, "b5");
    await Deno.mkdir(b5Dir, { recursive: true });
    const b5 = path.join(b5Dir, brokenZipName);
    const badCoverBytes = coverEntry.data.slice();
    badCoverBytes[badCoverBytes.length - 1] ^= 0x55;
    await Deno.writeFile(
      b5,
      buildZipArchive([...trackEntries, { name: coverEntry.name, data: badCoverBytes }]),
    );
    await assertRejects(
      () =>
        verifyArchiveAgainstSpec({
          zipPath: b5,
          spec,
          format: "mp3",
          downloadsDir: first.downloadsDir,
        }),
      ArchiveValidationError,
      "bytes mismatch approved artwork",
    );

    // 6) Track bytes mismatch individual download (swap track 1 bytes into track 2)
    const b6Dir = path.join(tempRoot, "b6");
    await Deno.mkdir(b6Dir, { recursive: true });
    const b6 = path.join(b6Dir, brokenZipName);
    await Deno.writeFile(
      b6,
      buildZipArchive([
        trackEntries[0],
        { name: trackEntries[1].name, data: trackEntries[0].data },
        trackEntries[2],
        coverEntry,
      ]),
    );
    await assertRejects(
      () =>
        verifyArchiveAgainstSpec({
          zipPath: b6,
          spec,
          format: "mp3",
          downloadsDir: first.downloadsDir,
        }),
      ArchiveValidationError,
      "differs from individual download",
    );

    // 7) Wrong ZIP filename
    const wrongNameZip = await buildBrokenZip("wrong-name.zip", [...trackEntries, coverEntry]);
    await assertRejects(
      () =>
        verifyArchiveAgainstSpec({
          zipPath: wrongNameZip,
          spec,
          format: "mp3",
          downloadsDir: first.downloadsDir,
        }),
      ArchiveValidationError,
      "filename mismatch",
    );

    // Hold-on-failure test: change master WAV 2 without re-approving its checksum
    await createSyntheticStereoWav(wav2, {
      sampleRate: 44100,
      bitDepth: 16,
      freqL: 990,
      freqR: 990,
    });
    await assertRejects(
      () => prepareReleaseDownloads(spec, { releasesDir }),
      Error,
      "recheck approval for changed master",
    );
    // Verify previously approved downloads remain completely intact
    assertEquals(await sha256File(mp3ZipPath), first.manifest.archives.mp3.sha256);
    assertEquals(await sha256File(flacZipPath), first.manifest.archives.flac.sha256);

    // Restore track 2 wav checksum to match changed master & test CLI commands
    const updatedSha2 = await sha256File(wav2);
    const specUpdated: ReleaseSpec = {
      ...spec,
      tracks: [
        spec.tracks[0],
        { ...spec.tracks[1], approvedWavSha256: updatedSha2 },
        spec.tracks[2],
      ],
    };
    const specPath = path.join(tempRoot, "release-spec.json");
    await Deno.writeTextFile(specPath, JSON.stringify(specUpdated, null, 2));

    const outLines: string[] = [];
    const errLines: string[] = [];
    const cliPrepareCode = await runDownloadsCli(
      ["prepare", "--spec", specPath, "--releases-dir", releasesDir],
      { stdout: (l) => outLines.push(l), stderr: (l) => errLines.push(l) },
    );
    assertEquals(cliPrepareCode, 0, errLines.join("\n"));
    assert(outLines.some((l) => l.includes("Archives: salem-nights-v2026.1-mp3.zip")));

    const updatedDownloadsDir = path.join(releasesDir, "salem-nights", "v2026.1", "downloads");
    const cliVerifyArchCode = await runDownloadsCli(
      [
        "verify-archive",
        "--zip",
        path.join(updatedDownloadsDir, "salem-nights-v2026.1-flac.zip"),
        "--spec",
        specPath,
        "--format",
        "flac",
        "--downloads-dir",
        updatedDownloadsDir,
      ],
      { stdout: (l) => outLines.push(l), stderr: (l) => errLines.push(l) },
    );
    assertEquals(cliVerifyArchCode, 0, errLines.join("\n"));

    const cliVerifyTrackCode = await runDownloadsCli(
      [
        "verify-track",
        "--file",
        path.join(updatedDownloadsDir, "02 - Misty Morning (Live at Stave & Cork).mp3"),
        "--spec",
        specPath,
        "--recording-id",
        "rec-misty-live",
      ],
      { stdout: (l) => outLines.push(l), stderr: (l) => errLines.push(l) },
    );
    assertEquals(cliVerifyTrackCode, 0, errLines.join("\n"));
  } finally {
    await Deno.remove(tempRoot, { recursive: true });
  }
});

Deno.test("media verification unit guards reject bitrate mismatch, PCM mismatch, cover mismatch, leaked tags, and mono audio", async () => {
  const tempRoot = await Deno.makeTempDir({ prefix: "wjt-dl-guards-" });
  try {
    const wavPath = path.join(tempRoot, "m.wav");
    const wavSha = await createSyntheticStereoWav(wavPath, {
      sampleRate: 48000,
      bitDepth: 24,
      freqL: 440,
      freqR: 440,
    });
    const coverPath = path.join(tempRoot, "c.png");
    const coverSha = await createSyntheticCover(coverPath, "navy");
    const cover = await validateCoverImage(coverPath, coverSha);
    const master = await validateMasterWav(wavPath, wavSha);
    const tags = buildPublicTrackTags(
      {
        releaseTitle: "Guard Test",
        artist: "Josh & Maria Sherman",
        albumArtist: "Josh & Maria Sherman",
      },
      { trackNumber: 1, title: "Guard Song", writers: ["Josh Sherman"] },
      1,
    );

    const fakeFile = path.join(tempRoot, "track.flac");
    await Deno.writeFile(fakeFile, new Uint8Array([1, 2, 3, 4]));

    const makeMockRunner = (
      probeReport: FfprobeReport,
      pcm: Uint8Array = new Uint8Array([9, 9]),
      coverOut: Uint8Array = new Uint8Array([8, 8]),
    ): MediaRunner => ({
      runFfprobe: () =>
        Promise.resolve({
          code: 0,
          stdout: new TextEncoder().encode(JSON.stringify(probeReport)),
          stderr: new Uint8Array(),
        }),
      runFfmpeg: (args) => {
        const joined = args.join(" ");
        if (joined.includes("image2pipe")) {
          return Promise.resolve({ code: 0, stdout: coverOut, stderr: new Uint8Array() });
        }
        return Promise.resolve({ code: 0, stdout: pcm, stderr: new Uint8Array() });
      },
    });

    // Cover bytes from file match master cover for the tag/pcm checks below
    const realCoverBytes = await Deno.readFile(coverPath);
    const validMasterPcm = await decodePcmBytes(wavPath, 24);
    const baseTagsRecord = {
      title: tags.title,
      artist: tags.artist,
      album_artist: tags.album_artist,
      album: tags.album,
      composer: tags.composer,
      track: tags.track,
    };

    // 1. Leaked private tag key
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: fakeFile,
          format: "flac",
          master,
          cover,
          expectedTags: tags,
          runner: makeMockRunner(
            {
              streams: [
                {
                  codec_type: "audio",
                  codec_name: "flac",
                  channels: 2,
                  sample_rate: "48000",
                  bits_per_raw_sample: "24",
                  duration: "0.25",
                },
                {
                  codec_type: "video",
                  width: 200,
                  height: 200,
                  disposition: { attached_pic: 1 },
                },
              ],
              format: {
                bit_rate: "900000",
                duration: "0.25",
                tags: { ...baseTagsRecord, split_notes: "private 50%" },
              },
            },
            validMasterPcm,
            realCoverBytes,
          ),
        }),
      Error,
      "non-allowlisted tag",
    );

    // 2. FLAC decoded PCM mismatch
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: fakeFile,
          format: "flac",
          master,
          cover,
          expectedTags: tags,
          runner: makeMockRunner(
            {
              streams: [
                {
                  codec_type: "audio",
                  codec_name: "flac",
                  channels: 2,
                  sample_rate: "48000",
                  bits_per_raw_sample: "24",
                  duration: "0.25",
                },
                {
                  codec_type: "video",
                  width: 200,
                  height: 200,
                  disposition: { attached_pic: 1 },
                },
              ],
              format: { bit_rate: "900000", duration: "0.25", tags: baseTagsRecord },
            },
            new Uint8Array([1, 2, 3, 4]),
            realCoverBytes,
          ),
        }),
      Error,
      "PCM samples do not match",
    );

    // 3. MP3 wrong bitrate (192k instead of 320k)
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: fakeFile,
          format: "mp3",
          master,
          cover,
          expectedTags: tags,
          runner: makeMockRunner(
            {
              streams: [
                {
                  codec_type: "audio",
                  codec_name: "mp3",
                  channels: 2,
                  sample_rate: "48000",
                  bit_rate: "192000",
                  duration: "0.25",
                },
                {
                  codec_type: "video",
                  width: 200,
                  height: 200,
                  disposition: { attached_pic: 1 },
                },
              ],
              format: { bit_rate: "192000", duration: "0.25", tags: baseTagsRecord },
            },
            validMasterPcm,
            realCoverBytes,
          ),
        }),
      Error,
      "320000",
    );

    // 4. Mono audio rejection
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: fakeFile,
          format: "mp3",
          master,
          cover,
          expectedTags: tags,
          runner: makeMockRunner(
            {
              streams: [
                {
                  codec_type: "audio",
                  codec_name: "mp3",
                  channels: 1,
                  sample_rate: "48000",
                  bit_rate: "320000",
                  duration: "0.25",
                },
              ],
              format: { tags: baseTagsRecord },
            },
            validMasterPcm,
            realCoverBytes,
          ),
        }),
      Error,
      "stereo",
    );

    // 5. Unsupported PCM bit depth & CLI error branches
    assertEquals(pcmFormatForBitDepth(16).codecName, "pcm_s16le");
    const errOut: string[] = [];
    const helpOut: string[] = [];
    assertEquals(
      await runDownloadsCli(["--help"], {
        stdout: (l) => helpOut.push(l),
        stderr: (l) => errOut.push(l),
      }),
      0,
    );
    assert(helpOut.some((l) => l.includes("prepare")));
    assertEquals(
      await runDownloadsCli(["prepare"], { stdout: () => {}, stderr: (l) => errOut.push(l) }),
      1,
    );
    assertEquals(
      await runDownloadsCli([
        "verify-archive",
        "--zip",
        "a.zip",
        "--spec",
        "s.json",
        "--format",
        "wav",
      ], {
        stdout: () => {},
        stderr: (l) => errOut.push(l),
      }),
      1,
    );
    assertEquals(
      await runDownloadsCli([
        "verify-track",
        "--file",
        "a.wav",
        "--spec",
        "s.json",
        "--recording-id",
        "r",
      ], {
        stdout: () => {},
        stderr: (l) => errOut.push(l),
      }),
      1,
    );
    assertEquals(
      await runDownloadsCli(["unknown"], { stdout: () => {}, stderr: (l) => errOut.push(l) }),
      1,
    );
    // Keep defaultMediaRunner reference exercised by typecheck
    assert(typeof defaultMediaRunner.runFfmpeg === "function");

    // 6. CLI --json flags + missing args + single verify-archive refusal
    const singleSpecPath = path.join(tempRoot, "single-spec.json");
    const singleSpec: ReleaseSpec = {
      releaseId: "single-cli",
      version: "v1",
      releaseTitle: "Single CLI",
      releaseType: "single",
      artist: "Josh & Maria Sherman",
      albumArtist: "Josh & Maria Sherman",
      coverPath,
      coverSha256: coverSha,
      tracks: [
        {
          trackNumber: 1,
          recordingId: "rec-single",
          title: "One",
          writers: ["Josh Sherman"],
          masterWavPath: wavPath,
          approvedWavSha256: wavSha,
          bothMusiciansApproved: true,
        },
      ],
    };
    await Deno.writeTextFile(singleSpecPath, JSON.stringify(singleSpec));
    const singleReleasesDir = path.join(tempRoot, "single-cli-releases");
    const jsonLines: string[] = [];
    assertEquals(
      await runDownloadsCli(
        [
          "prepare",
          "--spec",
          singleSpecPath,
          "--releases-dir",
          singleReleasesDir,
          "--json",
          "--force",
        ],
        { stdout: (l) => jsonLines.push(l), stderr: (l) => errOut.push(l) },
      ),
      0,
    );
    const parsedPrep = JSON.parse(jsonLines.join("\n"));
    assertEquals(parsedPrep.manifest.releaseId, "single-cli");

    const singleTrackPath = path.join(
      parsedPrep.downloadsDir,
      parsedPrep.manifest.tracks[0].mp3.filename,
    );
    const trackJsonOut: string[] = [];
    assertEquals(
      await runDownloadsCli(
        [
          "verify-track",
          "--file",
          singleTrackPath,
          "--spec",
          singleSpecPath,
          "--recording-id",
          "rec-single",
          "--json",
        ],
        { stdout: (l) => trackJsonOut.push(l), stderr: (l) => errOut.push(l) },
      ),
      0,
    );
    assertEquals(JSON.parse(trackJsonOut.join("\n")).bitrateBps, 320000);

    assertEquals(
      await runDownloadsCli(
        [
          "verify-track",
          "--file",
          singleTrackPath,
          "--spec",
          singleSpecPath,
          "--recording-id",
          "missing",
        ],
        { stdout: () => {}, stderr: (l) => errOut.push(l) },
      ),
      1,
    );
    assertEquals(
      await runDownloadsCli(
        ["verify-archive", "--zip", "x.zip", "--spec", singleSpecPath, "--format", "mp3"],
        { stdout: () => {}, stderr: (l) => errOut.push(l) },
      ),
      1,
    );
    assertEquals(
      await runDownloadsCli(["verify-archive"], {
        stdout: () => {},
        stderr: (l) => errOut.push(l),
      }),
      1,
    );
    assertEquals(
      await runDownloadsCli(["verify-track"], { stdout: () => {}, stderr: (l) => errOut.push(l) }),
      1,
    );

    // 7. Cover and WAV validation edge guards
    await assertRejects(
      () => validateCoverImage(coverPath, "f".repeat(64)),
      Error,
      "checksum mismatch",
    );
    const badMagicCover = path.join(tempRoot, "bad.png");
    await Deno.writeTextFile(badMagicCover, "not an image");
    await assertRejects(
      () => validateCoverImage(badMagicCover, "0".repeat(64)),
      Error,
      "checksum mismatch",
    );
    const badMagicSha = await sha256File(badMagicCover);
    await assertRejects(
      () => validateCoverImage(badMagicCover, badMagicSha),
      Error,
      "valid PNG or JPEG",
    );
    await assertRejects(
      () => validateCoverImage(path.join(tempRoot, "missing-cover.png"), "0".repeat(64)),
      Error,
      "Cannot read approved cover image",
    );

    await assertRejects(
      () => validateMasterWav(path.join(tempRoot, "missing.wav"), "0".repeat(64)),
      Error,
      "Cannot read approved master WAV",
    );
    await assertRejects(
      () =>
        validateMasterWav(wavPath, wavSha, {
          runFfprobe: () =>
            Promise.resolve({
              code: 0,
              stdout: new TextEncoder().encode(JSON.stringify({
                format: { format_name: "mp3" },
                streams: [],
              })),
              stderr: new Uint8Array(),
            }),
          runFfmpeg: () =>
            Promise.resolve({ code: 1, stdout: new Uint8Array(), stderr: new Uint8Array() }),
        }),
      Error,
      "not a WAV container",
    );
    await assertRejects(
      () =>
        validateMasterWav(
          wavPath,
          wavSha,
          makeMockRunner({
            format: { format_name: "wav", duration: "0.25" },
            streams: [{
              codec_type: "audio",
              codec_name: "pcm_s16le",
              channels: 1,
              sample_rate: "44100",
              bits_per_sample: 16,
              duration: "0.25",
            }],
          }),
        ),
      Error,
      "stereo",
    );
    await assertRejects(
      () =>
        validateMasterWav(
          wavPath,
          wavSha,
          makeMockRunner({
            format: { format_name: "wav", duration: "0.25" },
            streams: [{
              codec_type: "audio",
              codec_name: "pcm_s16le",
              channels: 2,
              sample_rate: "4000",
              bits_per_sample: 16,
              duration: "0.25",
            }],
          }),
        ),
      Error,
      "unsupported sample rate (4000)",
    );
    await assertRejects(
      () =>
        validateMasterWav(
          wavPath,
          wavSha,
          makeMockRunner({
            format: { format_name: "wav", duration: "0" },
            streams: [{
              codec_type: "audio",
              codec_name: "pcm_s16le",
              channels: 2,
              sample_rate: "44100",
              bits_per_sample: 16,
              duration: "0",
            }],
          }),
        ),
      Error,
      "invalid duration",
    );

    // 8. Export cover mismatch & tag mismatch & wrong codec checks
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: fakeFile,
          format: "flac",
          master,
          cover,
          expectedTags: tags,
          runner: makeMockRunner(
            {
              streams: [
                {
                  codec_type: "audio",
                  codec_name: "flac",
                  channels: 2,
                  sample_rate: "48000",
                  bits_per_raw_sample: "24",
                  duration: "0.25",
                },
                { codec_type: "video", width: 200, height: 200, disposition: { attached_pic: 1 } },
              ],
              format: { bit_rate: "900000", duration: "0.25", tags: baseTagsRecord },
            },
            validMasterPcm,
            new Uint8Array([1, 2, 3]),
          ),
        }),
      Error,
      "Embedded cover bytes mismatch",
    );
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: fakeFile,
          format: "flac",
          master,
          cover,
          expectedTags: tags,
          runner: makeMockRunner(
            {
              streams: [
                {
                  codec_type: "audio",
                  codec_name: "flac",
                  channels: 2,
                  sample_rate: "48000",
                  bits_per_raw_sample: "24",
                  duration: "0.25",
                },
                { codec_type: "video", width: 200, height: 200, disposition: { attached_pic: 1 } },
              ],
              format: {
                bit_rate: "900000",
                duration: "0.25",
                tags: { ...baseTagsRecord, composer: "Wrong Writer" },
              },
            },
            validMasterPcm,
            realCoverBytes,
          ),
        }),
      Error,
      "Tag 'composer' mismatch",
    );

    // 9. Corrupt ZIP central directory / encrypted / unsupported method cases
    const goodZip = buildZipArchive([{ name: "track.mp3", data: new Uint8Array([1, 2, 3]) }]);
    const encryptedZip = goodZip.slice();
    const encryptedView = new DataView(encryptedZip.buffer);
    const cdStart = encryptedView.getUint32(encryptedZip.length - 6, true);
    encryptedView.setUint16(cdStart + 8, 0x0801, true); // set encrypted bit
    await assertRejects(() => readZipArchive(encryptedZip), Error, "Encrypted ZIP");

    const badMethodZip = goodZip.slice();
    new DataView(badMethodZip.buffer).setUint16(cdStart + 10, 99, true);
    await assertRejects(
      () => readZipArchive(badMethodZip),
      Error,
      "Unsupported ZIP compression method",
    );

    const badLocalSigZip = goodZip.slice();
    new DataView(badLocalSigZip.buffer).setUint32(0, 0x12345678, true);
    await assertRejects(
      () => readZipArchive(badLocalSigZip),
      Error,
      "invalid local header signature",
    );

    // 10. Truncated and damaged MP3s fail verification (Must Fix 1)
    const longWavPath = path.join(tempRoot, "long-master.wav");
    await runFfmpegRaw([
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=554:sample_rate=48000:duration=2",
      "-filter_complex",
      "[0:a][1:a]amerge=inputs=2[a]",
      "-map",
      "[a]",
      "-c:a",
      "pcm_s24le",
      longWavPath,
    ]);
    const twoSecWavSha = await sha256File(longWavPath);
    const twoSecMaster = await validateMasterWav(longWavPath, twoSecWavSha);
    const twoSecTags = buildPublicTrackTags(
      {
        releaseTitle: "Integrity",
        artist: "Josh & Maria Sherman",
        albumArtist: "Josh & Maria Sherman",
      },
      {
        trackNumber: 1,
        title: "Integrity",
        version: "Studio",
        writers: ["Josh Sherman"],
        isrc: "USWJM2600099",
      },
      1,
    );
    const goodMp3 = path.join(tempRoot, "integrity-good.mp3");
    await exportTrackFormat({
      master: twoSecMaster,
      cover,
      tags: twoSecTags,
      format: "mp3",
      outputPath: goodMp3,
    });
    const rawMp3 = await Deno.readFile(goodMp3);

    const truncatedMp3 = path.join(tempRoot, "integrity-truncated.mp3");
    await Deno.writeFile(truncatedMp3, rawMp3.slice(0, Math.floor(rawMp3.length / 2)));
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: truncatedMp3,
          format: "mp3",
          master: twoSecMaster,
          cover,
          expectedTags: twoSecTags,
        }),
      Error,
      "deviates from master",
    );

    const damagedMp3 = path.join(tempRoot, "integrity-damaged.mp3");
    const damagedBytes = rawMp3.slice();
    const damageStart = Math.floor(damagedBytes.length / 3);
    damagedBytes.fill(0, damageStart, damageStart + 8192);
    await Deno.writeFile(damagedMp3, damagedBytes);
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: damagedMp3,
          format: "mp3",
          master: twoSecMaster,
          cover,
          expectedTags: twoSecTags,
        }),
      Error,
      "FFmpeg PCM decode failed",
    );

    // A few KB cut off the end decodes without an FFmpeg error but loses the last of the song;
    // the master's sample count is exact, so any shortfall past one MP3 frame is rejected.
    assertEquals(twoSecMaster.sampleFrames, 2 * 48000);
    for (const cutBytes of [2000, 5000]) {
      const endCutMp3 = path.join(tempRoot, `integrity-end-cut-${cutBytes}.mp3`);
      await Deno.writeFile(endCutMp3, rawMp3.slice(0, rawMp3.length - cutBytes));
      await assertRejects(
        () =>
          verifyExportedTrack({
            filePath: endCutMp3,
            format: "mp3",
            master: twoSecMaster,
            cover,
            expectedTags: twoSecTags,
          }),
        Error,
        "Decoded MP3 audio length",
      );
    }

    // 11. Custom TXXX subtitle/isrc on MP3 is rejected (Must Fix 2)
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: fakeFile,
          format: "mp3",
          master,
          cover,
          expectedTags: twoSecTags,
          runner: makeMockRunner(
            {
              streams: [
                {
                  codec_type: "audio",
                  codec_name: "mp3",
                  channels: 2,
                  sample_rate: "48000",
                  bit_rate: "320000",
                  duration: "0.25",
                },
                { codec_type: "video", width: 200, height: 200, disposition: { attached_pic: 1 } },
              ],
              chapters: [],
              format: {
                bit_rate: "320000",
                duration: "0.25",
                tags: {
                  title: "Integrity",
                  subtitle: "Studio",
                  artist: "Josh & Maria Sherman",
                  album_artist: "Josh & Maria Sherman",
                  album: "Integrity",
                  composer: "Josh Sherman",
                  track: "01/01",
                  isrc: "USWJM2600099",
                },
              },
            },
            validMasterPcm,
            realCoverBytes,
          ),
        }),
      Error,
      "non-allowlisted tag 'subtitle'",
    );

    // 12. Master WAV session chapters are stripped on export & rejected if present (Must Fix 4)
    const ffmetaPath = path.join(tempRoot, "chapters.ffmeta");
    await Deno.writeTextFile(
      ffmetaPath,
      ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=100\nEND=200\ntitle=Private Take Note\n",
    );
    const chapterWavPath = path.join(tempRoot, "with-chapter.wav");
    const mp3WithChapter = path.join(tempRoot, "leaked-chapter.mp3");
    await runFfmpegRaw([
      "-i",
      wavPath,
      "-i",
      ffmetaPath,
      "-i",
      coverPath,
      "-map",
      "0:a:0",
      "-map",
      "2:v:0",
      "-map_chapters",
      "1",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "320k",
      "-minrate",
      "320k",
      "-maxrate",
      "320k",
      "-id3v2_version",
      "3",
      "-c:v",
      "copy",
      "-disposition:v:0",
      "attached_pic",
      "-metadata",
      `title=${tags.title}`,
      "-metadata",
      `artist=${tags.artist}`,
      "-metadata",
      `album_artist=${tags.album_artist}`,
      "-metadata",
      `album=${tags.album}`,
      "-metadata",
      `composer=${tags.composer}`,
      "-metadata",
      `track=${tags.track}`,
      mp3WithChapter,
    ]);
    const chapterProbe = await probeMedia(mp3WithChapter);
    assertEquals(chapterProbe.chapters?.length, 1);
    await assertRejects(
      () =>
        verifyExportedTrack({
          filePath: mp3WithChapter,
          format: "mp3",
          master,
          cover,
          expectedTags: tags,
        }),
      Error,
      "must not contain chapters",
    );
    await addCueMarkerChapter(wavPath, chapterWavPath, "Private Take Note", 4800);
    // The master really carries the session marker, so the export has a chapter to strip.
    assertEquals((await probeMedia(chapterWavPath)).chapters?.length, 1);
    const chapterWavSha = await sha256File(chapterWavPath);
    const chapterMaster = await validateMasterWav(chapterWavPath, chapterWavSha);
    const strippedMp3 = path.join(tempRoot, "stripped-chapter.mp3");
    await exportTrackFormat({
      master: chapterMaster,
      cover,
      tags,
      format: "mp3",
      outputPath: strippedMp3,
    });
    assertEquals((await probeMedia(strippedMp3)).chapters?.length ?? 0, 0);

    // 13. Transactional bundle promotion rollback on manifest rename failure keeps downloads + JSON intact (Must Fix 3)
    const txReleasesDir = path.join(tempRoot, "tx-releases");
    const txSpec: ReleaseSpec = {
      releaseId: "tx-single",
      version: "v1",
      releaseTitle: "TX Single",
      releaseType: "single",
      artist: "Josh & Maria Sherman",
      albumArtist: "Josh & Maria Sherman",
      coverPath,
      coverSha256: coverSha,
      tracks: [
        {
          trackNumber: 1,
          recordingId: "rec-tx-1",
          title: "TX Song",
          writers: ["Josh Sherman"],
          masterWavPath: wavPath,
          approvedWavSha256: wavSha,
          bothMusiciansApproved: true,
        },
      ],
    };
    const txFirst = await prepareReleaseDownloads(txSpec, { releasesDir: txReleasesDir });
    const liveMp3Path = path.join(txFirst.downloadsDir, txFirst.manifest.tracks[0].mp3.filename);
    const oldMp3Sha = await sha256File(liveMp3Path);
    const oldManifestText = await Deno.readTextFile(txFirst.manifestPath);
    const oldStateText = await Deno.readTextFile(txFirst.statePath);

    const txSpecChanged: ReleaseSpec = {
      ...txSpec,
      tracks: [{ ...txSpec.tracks[0], writers: ["Josh Sherman", "Maria Sherman"] }],
    };
    await assertRejects(
      () =>
        prepareReleaseDownloads(txSpecChanged, {
          releasesDir: txReleasesDir,
          promoteFsOps: {
            exists: async (p) => {
              try {
                await Deno.lstat(p);
                return true;
              } catch (e) {
                if (e instanceof Deno.errors.NotFound) return false;
                throw e;
              }
            },
            mkdir: (d) => Deno.mkdir(d, { recursive: true }),
            rename: async (oldP, newP) => {
              if (
                newP === txFirst.manifestPath &&
                !path.basename(path.dirname(oldP)).startsWith(".backup-")
              ) {
                throw new Error("Simulated manifest write failure");
              }
              await Deno.rename(oldP, newP);
            },
            remove: (p) => Deno.remove(p, { recursive: true }),
          },
        }),
      Error,
      "Simulated manifest write failure",
    );
    assertEquals(await sha256File(liveMp3Path), oldMp3Sha);
    assertEquals(await Deno.readTextFile(txFirst.manifestPath), oldManifestText);
    assertEquals(await Deno.readTextFile(txFirst.statePath), oldStateText);

    // 14. A 320 kbps MP3 needs MPEG-1 Layer III, so the MP3 rate is 32, 44.1 or 48 kHz: a master in
    // the 44.1 or 48 kHz family goes to the family rate that divides it, any other rate to the
    // lowest of the three that keeps its bandwidth (48 kHz above them). FLAC keeps the master rate.
    assertEquals(
      [44100, 48000, 88200, 96000, 176400, 192000, 384000].map(mp3SampleRateFor),
      [44100, 48000, 44100, 48000, 44100, 48000, 48000],
    );
    assertEquals(
      [8000, 11025, 22050, 24000, 32000, 44099, 44101, 46000, 47999, 48001, 50000, 100000, 655350]
        .map(mp3SampleRateFor),
      [32000, 32000, 32000, 32000, 32000, 44100, 48000, 48000, 48000, 48000, 48000, 48000, 48000],
    );
    // Only a rate that is not a whole number, or lies outside MP3's lowest rate and FLAC's highest,
    // is refused.
    for (const unsupported of [0, -48000, 7999, 655351, 47999.5, NaN, Infinity]) {
      assertEquals(mp3SampleRateFor(unsupported), undefined, `rate ${unsupported}`);
    }
    const wav4kPath = path.join(tempRoot, "master-4k.wav");
    const wav4kSha = await createSyntheticStereoWav(wav4kPath, {
      sampleRate: 4000,
      bitDepth: 24,
      freqL: 440,
      freqR: 440,
    });
    await assertRejects(
      () => validateMasterWav(wav4kPath, wav4kSha),
      Error,
      "unsupported sample rate (4000)",
    );
  } finally {
    await Deno.remove(tempRoot, { recursive: true });
  }
});
