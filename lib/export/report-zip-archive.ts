import { Inflate } from 'fflate';

const ZIP_ERROR = 'This file is not a complete Session Recorder ZIP.';
const FOOTER_BYTES = 22;
const DIRECTORY_HEADER_BYTES = 46;
const LOCAL_HEADER_BYTES = 30;
const INFLATE_CHUNK_BYTES = 4096;

interface Entry {
  start: number;
  end: number;
  method: number;
  decodedSize: number;
  crc: number;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  return value;
});

function formatLimit(bytes: number): string {
  const mebibyte = 1024 ** 2;
  if (bytes >= mebibyte && bytes % mebibyte === 0) {
    return (bytes / mebibyte) + ' MiB';
  }
  return bytes + (bytes === 1 ? ' byte' : ' bytes');
}

function invalidZip(): never {
  throw new Error(ZIP_ERROR);
}

// Session Recorder emits single-volume, comment-free ZIPs with known-size
// local entries. Cross-check each local entry against its directory record so
// corrupted offsets and alternate entry names cannot change what we read.
function indexEntries(bytes: Uint8Array): Map<string, Entry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read16 = (offset: number) => view.getUint16(offset, true);
  const read32 = (offset: number) => view.getUint32(offset, true);
  const footer = bytes.length - FOOTER_BYTES;
  if (footer < 0 || read32(footer) !== 0x06054b50 || read32(footer + 4) !== 0 ||
      read16(footer + 8) !== read16(footer + 10) || read16(footer + 20) !== 0) invalidZip();
  const count = read16(footer + 10);
  const directoryStart = read32(footer + 16);
  if (directoryStart + read32(footer + 12) !== footer) invalidZip();

  const decoder = new TextDecoder('utf-8', { fatal: true });
  const entries = new Map<string, Entry>();
  const localRanges: Array<{ start: number; end: number }> = [];
  let cursor = directoryStart;
  let root: string | undefined;
  for (let i = 0; i < count; i += 1) {
    if (cursor + DIRECTORY_HEADER_BYTES > footer || read32(cursor) !== 0x02014b50) invalidZip();
    const flags = read16(cursor + 8);
    const method = read16(cursor + 10);
    const crc = read32(cursor + 16);
    const compressedSize = read32(cursor + 20);
    const decodedSize = read32(cursor + 24);
    const nameSize = read16(cursor + 28);
    const local = read32(cursor + 42);
    const nameStart = cursor + DIRECTORY_HEADER_BYTES;
    const next = nameStart + nameSize + read16(cursor + 30) + read16(cursor + 32);
    if (next > footer || read16(cursor + 34) !== 0 || (flags & ~0x806) !== 0 ||
        (method !== 0 && method !== 8) || (method === 8 && compressedSize === 0) ||
        (method === 0 && compressedSize !== decodedSize) ||
        local + LOCAL_HEADER_BYTES > directoryStart || read32(local) !== 0x04034b50 ||
        read16(local + 6) !== flags || read16(local + 8) !== method ||
        read32(local + 14) !== crc || read32(local + 18) !== compressedSize ||
        read32(local + 22) !== decodedSize || read16(local + 26) !== nameSize) invalidZip();

    const localNameStart = local + LOCAL_HEADER_BYTES;
    const start = localNameStart + nameSize + read16(local + 28);
    const end = start + compressedSize;
    const nameBytes = bytes.subarray(nameStart, nameStart + nameSize);
    if (end > directoryStart || !nameBytes.every((byte, index) => byte === bytes[localNameStart + index])) {
      invalidZip();
    }
    let name: string;
    try {
      name = decoder.decode(nameBytes);
    } catch {
      invalidZip();
    }
    const parts = name.split('/');
    if (parts.length < 2 || /[\\:\x00-\x1f]/.test(name) ||
        parts.some((part) => !part || part === '.' || part === '..')) {
      throw new Error('The report ZIP contains an unsafe path.');
    }
    root ??= parts[0];
    if (root !== parts[0]) invalidZip();
    const relative = parts.slice(1).join('/');
    if (entries.has(relative)) throw new Error('The report ZIP contains a duplicate path.');
    entries.set(relative, { start, end, method, decodedSize, crc });
    localRanges.push({ start: local, end });
    cursor = next;
  }

  // Local records must cover the file up to the central directory exactly.
  let covered = 0;
  for (const range of localRanges.sort((a, b) => a.start - b.start)) {
    if (range.start !== covered) invalidZip();
    covered = range.end;
  }
  if (cursor !== footer || covered !== directoryStart) invalidZip();
  return entries;
}

/** Read selected report files, with a cumulative budget enforced on actual output. */
export async function openReportArchive(
  archive: Blob,
  maxZipBytes: number,
  maxDecodedBytes: number,
): Promise<{ read(path: string): Blob | undefined }> {
  if (archive.size > maxZipBytes) {
    throw new Error('Report ZIP exceeds ' + formatLimit(maxZipBytes) + '.');
  }
  const bytes = new Uint8Array(await archive.arrayBuffer());
  const entries = indexEntries(bytes);
  let decodedBytes = 0;
  const expandedLimit = new Error('The expanded report exceeds ' + formatLimit(maxDecodedBytes) + '.');

  return {
    read(path) {
      const entry = entries.get(path);
      if (!entry) return undefined;
      const chunks: BlobPart[] = [];
      let size = 0;
      let crc = 0xffffffff;
      const append = (chunk: Uint8Array) => {
        decodedBytes += chunk.length;
        if (decodedBytes > maxDecodedBytes) throw expandedLimit;
        size += chunk.length;
        if (size > entry.decodedSize) invalidZip();
        for (const byte of chunk) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
        if (chunk.length) chunks.push(Uint8Array.from(chunk));
      };

      if (entry.method === 0) {
        append(bytes.subarray(entry.start, entry.end));
      } else {
        const inflater = new Inflate(append);
        // A bounded input chunk also bounds the allocation before each budget check.
        for (let start = entry.start; start < entry.end; start += INFLATE_CHUNK_BYTES) {
          const end = Math.min(start + INFLATE_CHUNK_BYTES, entry.end);
          try {
            inflater.push(bytes.subarray(start, end), end === entry.end);
          } catch (error) {
            if (error === expandedLimit) throw error;
            invalidZip();
          }
        }
      }
      if (size !== entry.decodedSize || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) invalidZip();
      return new Blob(chunks);
    },
  };
}
