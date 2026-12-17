/**
 * Deterministic pure-TypeScript ZIP builder and strict reader/validator.
 *
 * Uses STORE (method 0) when building archives for pre-compressed audio/cover
 * assets (MP3, FLAC, PNG, JPEG) and supports reading/verifying both STORE (0)
 * and DEFLATE (8) entries with full CRC-32, central-directory, and boundary
 * checks so tampered or broken archives are always rejected loudly.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const UTF8_FLAG = 0x0800;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const LOCAL_FILE_SIG = 0x04034b50;
const DATA_DESCRIPTOR_SIG = 0x08074b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const DEFAULT_DOS_TIME = 0x0000;
const DEFAULT_DOS_DATE = 0x5821; // 2024-01-01 normalized deterministic timestamp

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export interface ZipWriteEntry {
  name: string;
  data: Uint8Array;
}

export interface ZipReadEntry {
  name: string;
  compressionMethod: number;
  crc32: number;
  uncompressedSize: number;
  data: Uint8Array;
}

/** Computes IEEE 802.3 CRC-32 checksum over raw bytes. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function assertSafeEntryName(name: string): string {
  if (!name || name.trim().length === 0) {
    throw new Error("ZIP entry name must not be empty");
  }
  if (name.startsWith("/") || name.startsWith("\\") || /^[A-Za-z]:/.test(name)) {
    throw new Error(`ZIP entry name must be relative: ${name}`);
  }
  if (name.includes("\\") || name.includes("\0")) {
    throw new Error(`ZIP entry name contains invalid path separator or NUL byte: ${name}`);
  }
  const segments = name.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    throw new Error(`ZIP entry name contains unsafe path segment: ${name}`);
  }
  return name;
}

async function inflateRawStrict(compressed: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(compressed as unknown as BodyInit).body!.pipeThrough(
    new DecompressionStream("deflate-raw"),
  );
  return await new Response(stream).bytes();
}

/**
 * Builds a deterministic uncompressed (STORE) ZIP archive preserving exact entry order.
 */
export function buildZipArchive(entries: readonly ZipWriteEntry[]): Uint8Array {
  if (entries.length === 0) {
    throw new Error("Cannot build an empty release ZIP archive");
  }
  if (entries.length > 0xffff) {
    throw new Error("ZIP archive entry count exceeds 16-bit ZIP limit");
  }

  const seen = new Set<string>();
  const prepared = entries.map((entry) => {
    const safeName = assertSafeEntryName(entry.name);
    if (seen.has(safeName)) {
      throw new Error(`Duplicate ZIP entry name refused: ${safeName}`);
    }
    seen.add(safeName);
    const nameBytes = textEncoder.encode(safeName);
    if (nameBytes.length > 0xffff) {
      throw new Error(`ZIP entry name too long: ${safeName}`);
    }
    const size = entry.data.length;
    if (size > 0xffffffff) {
      throw new Error(`ZIP entry exceeds 4 GiB standard ZIP limit: ${safeName}`);
    }
    return {
      nameBytes,
      data: entry.data,
      crc: crc32(entry.data),
      size,
    };
  });

  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const item of prepared) {
    const localHeader = new Uint8Array(30 + item.nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, LOCAL_FILE_SIG, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, UTF8_FLAG, true);
    lv.setUint16(8, METHOD_STORE, true);
    lv.setUint16(10, DEFAULT_DOS_TIME, true);
    lv.setUint16(12, DEFAULT_DOS_DATE, true);
    lv.setUint32(14, item.crc, true);
    lv.setUint32(18, item.size, true);
    lv.setUint32(22, item.size, true);
    lv.setUint16(26, item.nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(item.nameBytes, 30);

    const centralHeader = new Uint8Array(46 + item.nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, CENTRAL_DIR_SIG, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, UTF8_FLAG, true);
    cv.setUint16(10, METHOD_STORE, true);
    cv.setUint16(12, DEFAULT_DOS_TIME, true);
    cv.setUint16(14, DEFAULT_DOS_DATE, true);
    cv.setUint32(16, item.crc, true);
    cv.setUint32(20, item.size, true);
    cv.setUint32(24, item.size, true);
    cv.setUint16(28, item.nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(item.nameBytes, 46);

    localParts.push(localHeader, item.data);
    centralParts.push(centralHeader);
    offset += localHeader.length + item.data.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const part of centralParts) {
    cdSize += part.length;
  }

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, EOCD_SIG, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, prepared.length, true);
  ev.setUint16(10, prepared.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, 0, true);

  const totalLength = cdOffset + cdSize + eocd.length;
  const archive = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of localParts) {
    archive.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    archive.set(part, cursor);
    cursor += part.length;
  }
  archive.set(eocd, cursor);
  return archive;
}

/**
 * Whether the data descriptor an entry's flags promise sits at `offset`, inside the data region
 * that ends at `limit`, and repeats the Central Directory's CRC-32 and sizes. A descriptor is the
 * CRC-32, compressed size and uncompressed size (32-bit each), usually after a 4-byte signature.
 */
function hasMatchingDataDescriptor(
  view: DataView,
  offset: number,
  limit: number,
  crc: number,
  compressedSize: number,
  uncompressedSize: number,
): boolean {
  const matchesAt = (at: number): boolean =>
    at + 12 <= limit &&
    view.getUint32(at, true) === crc &&
    view.getUint32(at + 4, true) === compressedSize &&
    view.getUint32(at + 8, true) === uncompressedSize;
  if (offset + 4 > limit) return false;
  return (view.getUint32(offset, true) === DATA_DESCRIPTOR_SIG && matchesAt(offset + 4)) ||
    matchesAt(offset);
}

/**
 * Strictly parses a ZIP archive in central-directory order, validating headers,
 * bounds, UTF-8 names, compression methods, and CRC-32 checksums on every entry.
 */
export async function readZipArchive(bytes: Uint8Array): Promise<ZipReadEntry[]> {
  if (bytes.length < 22) {
    throw new Error("ZIP archive is truncated (smaller than EOCD minimum 22 bytes)");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid or truncated ZIP archive (End of Central Directory not found)");
  }

  const diskNum = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    throw new Error("Multi-disk ZIP archives are not supported");
  }
  if (cdOffset + cdSize !== eocdOffset) {
    throw new Error("Corrupt ZIP archive: Central Directory does not align cleanly with EOCD");
  }

  const entries: ZipReadEntry[] = [];
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > eocdOffset) {
      throw new Error(`Corrupt ZIP archive: Central Directory entry ${i} truncated`);
    }
    if (view.getUint32(pos, true) !== CENTRAL_DIR_SIG) {
      throw new Error(`Corrupt ZIP archive: bad Central Directory signature at entry ${i}`);
    }

    const flags = view.getUint16(pos + 8, true);
    if ((flags & 0x0001) !== 0) {
      throw new Error(`Encrypted ZIP entries are not allowed (entry ${i})`);
    }
    const compressionMethod = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);

    if (pos + 46 + nameLen + extraLen + commentLen > eocdOffset) {
      throw new Error(`Corrupt ZIP archive: Central Directory metadata overflow at entry ${i}`);
    }

    const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLen);
    const name = assertSafeEntryName(textDecoder.decode(nameBytes));

    if (localOffset + 30 > cdOffset) {
      throw new Error(`Corrupt ZIP archive: local header offset out of bounds for ${name}`);
    }
    if (view.getUint32(localOffset, true) !== LOCAL_FILE_SIG) {
      throw new Error(`Corrupt ZIP archive: invalid local header signature for ${name}`);
    }

    if (compressionMethod !== METHOD_STORE && compressionMethod !== METHOD_DEFLATE) {
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for ${name}`);
    }

    // An extractor reads the local header, so it must agree with the Central Directory this
    // reader trusts; otherwise an archive can verify here yet fail to extract for a listener.
    const localFlags = view.getUint16(localOffset + 6, true);
    if (localFlags !== flags) {
      throw new Error(
        `Corrupt ZIP archive: local header flags 0x${
          localFlags.toString(16)
        } mismatch Central Directory 0x${flags.toString(16)} for ${name}`,
      );
    }
    const localMethod = view.getUint16(localOffset + 8, true);
    if (localMethod !== compressionMethod) {
      throw new Error(
        `Corrupt ZIP archive: local header compression method ${localMethod} mismatches Central Directory method ${compressionMethod} for ${name}`,
      );
    }
    // With a data descriptor the local CRC and sizes are legitimately zero; otherwise they must match.
    if (
      (flags & DATA_DESCRIPTOR_FLAG) === 0 &&
      (view.getUint32(localOffset + 14, true) !== expectedCrc ||
        view.getUint32(localOffset + 18, true) !== compSize ||
        view.getUint32(localOffset + 22, true) !== uncompSize)
    ) {
      throw new Error(
        `Corrupt ZIP archive: local header checksum or sizes mismatch Central Directory for ${name}`,
      );
    }

    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const localNameStart = localOffset + 30;
    const dataStart = localNameStart + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) {
      throw new Error(
        `Corrupt ZIP archive: compressed payload extends past data region for ${name}`,
      );
    }
    // The flag promises a descriptor after the payload; an extractor reads past the payload for it,
    // so an archive that lacks one cannot be extracted even though the checks above passed.
    if (
      (flags & DATA_DESCRIPTOR_FLAG) !== 0 &&
      !hasMatchingDataDescriptor(
        view,
        dataStart + compSize,
        cdOffset,
        expectedCrc,
        compSize,
        uncompSize,
      )
    ) {
      throw new Error(
        `Corrupt ZIP archive: data descriptor is missing or disagrees with the Central Directory for ${name}`,
      );
    }

    const localName = textDecoder.decode(
      bytes.subarray(localNameStart, localNameStart + localNameLen),
    );
    if (localName !== name) {
      throw new Error(
        `Corrupt ZIP archive: local filename '${localName}' mismatches Central Directory '${name}'`,
      );
    }

    const compressed = bytes.subarray(dataStart, dataStart + compSize);
    let data: Uint8Array;
    if (compressionMethod === METHOD_STORE) {
      if (compSize !== uncompSize) {
        throw new Error(`Corrupt STORE ZIP entry ${name}: size mismatch`);
      }
      data = bytes.slice(dataStart, dataStart + compSize);
    } else {
      data = await inflateRawStrict(compressed);
    }

    if (data.length !== uncompSize) {
      throw new Error(
        `Corrupt ZIP entry ${name}: expected ${uncompSize} bytes, got ${data.length}`,
      );
    }
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC-32 mismatch for ZIP entry ${name}: expected ${expectedCrc.toString(16)}, got ${
          actualCrc.toString(16)
        }`,
      );
    }

    entries.push({
      name,
      compressionMethod,
      crc32: expectedCrc,
      uncompressedSize: uncompSize,
      data,
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  if (pos !== cdOffset + cdSize) {
    throw new Error("Corrupt ZIP archive: unparsed trailing bytes in Central Directory");
  }

  return entries;
}
