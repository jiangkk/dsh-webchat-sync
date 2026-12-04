/**
 * Minimal ZIP reader and writer, enough for the DeepSeek export archive.
 *
 * Why hand-rolled: the export is a plain 55 MB archive with ~1,500 entries, and
 * the only operations needed are "read two small JSON entries" and "write a new
 * archive containing a subset of the source entries". A dependency would add a
 * supply-chain surface for those two operations.
 *
 * The writer never recompresses copied entries. DeepSeek's archive stores every
 * entry with a data descriptor (general-purpose flag bit 3) and zeroed sizes in
 * the local header; the central directory carries the real sizes. A copied entry
 * is therefore emitted as: the 30-byte local header rewritten with the central
 * directory's CRC and sizes (and bit 3 cleared), followed by the original
 * compressed bytes. That keeps the output self-describing and costs no CPU.
 *
 * Scope: no ZIP64, no encryption, no multi-disk. Anything outside that scope is
 * rejected with a stable code instead of being misread.
 */

import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

/** Entry names in this archive are ASCII, so the DOS timestamp is a fixed constant. */
const DOS_TIME = 0; // 00:00:00
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1; // 2020-01-01

/** A malformed or unsupported archive. */
export class ZipError extends Error {
  /**
   * @param {string} code - `unsupported` | `truncated` | `bad-signature` | `encrypted`.
   * @param {string} message - diagnostic naming the offending offset.
   */
  constructor(code, message) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

/**
 * Read a little-endian unsigned 16-bit value.
 * @param {Uint8Array} bytes - archive bytes.
 * @param {number} offset - byte offset.
 * @returns {number} the value.
 */
const u16 = (bytes, offset) => bytes[offset] | (bytes[offset + 1] << 8);

/**
 * Read a little-endian unsigned 32-bit value.
 * @param {Uint8Array} bytes - archive bytes.
 * @param {number} offset - byte offset.
 * @returns {number} the value.
 */
const u32 = (bytes, offset) => (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;

/**
 * Locate the end-of-central-directory record.
 *
 * The record sits at the very end unless the archive carries a comment, so the
 * scan walks backwards over the largest possible comment (64 KiB + 18 bytes).
 *
 * @param {Uint8Array} bytes - archive bytes.
 * @returns {{ offset: number, count: number, size: number, cdOffset: number }} the EOCD fields.
 */
export function findEndOfCentralDirectory(bytes) {
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= lowest; i -= 1) {
    if (u32(bytes, i) !== SIG_EOCD) continue;
    const count = u16(bytes, i + 10);
    const size = u32(bytes, i + 12);
    const cdOffset = u32(bytes, i + 16);
    if (count === 0xffff || size === 0xffffffff || cdOffset === 0xffffffff) {
      throw new ZipError('unsupported', 'ZIP64 archives are not supported');
    }
    return { offset: i, count, size, cdOffset };
  }
  throw new ZipError('truncated', 'no end-of-central-directory record found; the archive looks truncated');
}

/**
 * Read the central directory.
 *
 * @param {Uint8Array} bytes - archive bytes.
 * @returns {Array<{ name: string, method: number, flags: number, crc32: number, compressedSize: number, size: number, localOffset: number }>}
 *   one record per entry, in archive order.
 */
export function readCentralDirectory(bytes) {
  const eocd = findEndOfCentralDirectory(bytes);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const entries = [];
  let offset = eocd.cdOffset;
  for (let index = 0; index < eocd.count; index += 1) {
    if (offset + 46 > bytes.length || u32(bytes, offset) !== SIG_CENTRAL) {
      throw new ZipError('bad-signature', `central directory record ${index} is malformed at offset ${offset}`);
    }
    const flags = u16(bytes, offset + 8);
    const method = u16(bytes, offset + 10);
    const crc = u32(bytes, offset + 16);
    const compressedSize = u32(bytes, offset + 20);
    const size = u32(bytes, offset + 24);
    const nameLength = u16(bytes, offset + 28);
    const extraLength = u16(bytes, offset + 30);
    const commentLength = u16(bytes, offset + 32);
    const localOffset = u32(bytes, offset + 42);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('unsupported', `entry ${name} uses ZIP64 fields`);
    }
    if ((flags & 0x1) !== 0) throw new ZipError('encrypted', `entry ${name} is encrypted`);
    entries.push({ name, method, flags, crc32: crc, compressedSize, size, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * Read and decompress one entry's bytes.
 *
 * @param {Uint8Array} bytes - archive bytes.
 * @param {{ name: string, method: number, compressedSize: number, localOffset: number }} entry - record from {@link readCentralDirectory}.
 * @returns {Uint8Array} the entry's uncompressed bytes.
 */
export function readEntry(bytes, entry) {
  if (entry.localOffset + 30 > bytes.length || u32(bytes, entry.localOffset) !== SIG_LOCAL) {
    throw new ZipError('bad-signature', `local header for ${entry.name} is missing at offset ${entry.localOffset}`);
  }
  const nameLength = u16(bytes, entry.localOffset + 26);
  const extraLength = u16(bytes, entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > bytes.length) throw new ZipError('truncated', `entry ${entry.name} runs past the end of the archive`);
  const body = bytes.subarray(start, end);
  if (entry.method === 0) return body;
  if (entry.method === 8) return new Uint8Array(inflateRawSync(body));
  throw new ZipError('unsupported', `entry ${entry.name} uses compression method ${entry.method}`);
}

/**
 * Describe a source entry so {@link buildArchive} can copy it without
 * decompressing or recompressing anything.
 *
 * @param {Uint8Array} bytes - archive bytes.
 * @param {{ name: string, method: number, crc32: number, compressedSize: number, size: number, localOffset: number }} entry
 *   - record from {@link readCentralDirectory}.
 * @param {string} [name] - output name, when it must differ from the source.
 * @returns {{ name: string, raw: { method: number, crc32: number, compressedSize: number, size: number, body: Uint8Array } }}
 *   a part for {@link buildArchive}.
 */
export function copyEntry(bytes, entry, name = entry.name) {
  if (entry.localOffset + 30 > bytes.length || u32(bytes, entry.localOffset) !== SIG_LOCAL) {
    throw new ZipError('bad-signature', `local header for ${entry.name} is missing at offset ${entry.localOffset}`);
  }
  const headerNameLength = u16(bytes, entry.localOffset + 26);
  const headerExtraLength = u16(bytes, entry.localOffset + 28);
  const start = entry.localOffset + 30 + headerNameLength + headerExtraLength;
  const end = start + entry.compressedSize;
  if (end > bytes.length) throw new ZipError('truncated', `entry ${entry.name} runs past the end of the archive`);
  return {
    name,
    raw: {
      method: entry.method,
      crc32: entry.crc32,
      compressedSize: entry.compressedSize,
      size: entry.size,
      body: bytes.subarray(start, end),
    },
  };
}

/**
 * Build an archive from parts.
 *
 * @param {Array<{ name: string, data?: Uint8Array, raw?: { method: number, crc32: number, compressedSize: number, size: number, body: Uint8Array } }>} parts
 *   - each part carries either `data` (deflated here) or `raw` (copied as-is).
 * @returns {Uint8Array} a complete archive.
 */
export function buildArchive(parts) {
  const encoder = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const part of parts) {
    if (!part.name) throw new ZipError('unsupported', 'a part needs a name');
    const nameBytes = encoder.encode(part.name);
    let method;
    let crc;
    let compressedSize;
    let size;
    let body;
    if (part.raw) {
      ({ method, crc32: crc, compressedSize, size } = part.raw);
      body = part.raw.body;
    } else {
      const data = part.data ?? new Uint8Array(0);
      method = 8;
      crc = crc32(data) >>> 0;
      size = data.byteLength;
      body = new Uint8Array(deflateRawSync(data, { level: 6 }));
      compressedSize = body.byteLength;
    }
    const flags = 0x800; // UTF-8 names, no data descriptor, no encryption
    const local = new Uint8Array(30 + nameBytes.byteLength + body.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, SIG_LOCAL, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, flags, true);
    localView.setUint16(8, method, true);
    localView.setUint16(10, DOS_TIME, true);
    localView.setUint16(12, DOS_DATE, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, compressedSize, true);
    localView.setUint32(22, size, true);
    localView.setUint16(26, nameBytes.byteLength, true);
    localView.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    local.set(body, 30 + nameBytes.byteLength);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.byteLength);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, SIG_CENTRAL, true);
    centralView.setUint16(4, 20, true); // version made by
    centralView.setUint16(6, 20, true); // version needed
    centralView.setUint16(8, flags, true);
    centralView.setUint16(10, method, true);
    centralView.setUint16(12, DOS_TIME, true);
    centralView.setUint16(14, DOS_DATE, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, compressedSize, true);
    centralView.setUint32(24, size, true);
    centralView.setUint16(28, nameBytes.byteLength, true);
    centralView.setUint16(30, 0, true); // extra field length
    centralView.setUint16(32, 0, true); // comment length
    centralView.setUint16(34, 0, true); // disk number start
    centralView.setUint16(36, 0, true); // internal attributes
    centralView.setUint32(38, 0, true); // external attributes
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.byteLength;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.byteLength, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, SIG_EOCD, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, parts.length, true);
  eocdView.setUint16(10, parts.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);
  eocdView.setUint16(20, 0, true);

  const out = new Uint8Array(offset + centralSize + eocd.byteLength);
  let cursor = 0;
  for (const local of locals) { out.set(local, cursor); cursor += local.byteLength; }
  for (const central of centrals) { out.set(central, cursor); cursor += central.byteLength; }
  out.set(eocd, cursor);
  return out;
}

/**
 * Read the archive's `manifest.json` and `chat_session_index.json`.
 *
 * @param {Uint8Array} bytes - archive bytes.
 * @returns {{ manifest: unknown, index: unknown, entries: Map<string, ReturnType<typeof readCentralDirectory>[number]> }} decoded metadata.
 */
export function readMetadata(bytes) {
  const entries = readCentralDirectory(bytes);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const manifestEntry = byName.get('manifest.json');
  const indexEntry = byName.get('chat_session_index.json');
  if (!manifestEntry) throw new ZipError('truncated', 'the archive has no manifest.json');
  if (!indexEntry) throw new ZipError('truncated', 'the archive has no chat_session_index.json');
  const decode = (entry) => JSON.parse(new TextDecoder('utf-8').decode(readEntry(bytes, entry)));
  return { manifest: decode(manifestEntry), index: decode(indexEntry), entries: byName };
}