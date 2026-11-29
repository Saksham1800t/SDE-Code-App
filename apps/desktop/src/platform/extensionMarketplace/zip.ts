import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

// Just enough of the zip format for extension bundles. Done here rather than by shelling out to
// `tar`, which differs between machines: Windows' and macOS' own tar reject the flags GNU tar
// needs, and GNU tar can't write or read zip files at all.

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_RECORD = 0x06054b50;
const END_RECORD_SIZE = 22;
const UTF8_NAMES = 0x0800;
const ENCRYPTED = 0x0001;
const STORED = 0;
const DEFLATED = 8;
/** 1 January 1980, the earliest date the format can hold — bundles carry no meaningful timestamps. */
const DOS_DATE = 0x0021;
/** A bundle is 25MB at most; this stops a tiny archive from unpacking into the whole disk. */
const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Builds a zip from entries with forward-slash names. */
export function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf-8');
    const packed = zlib.deflateRawSync(entry.data);
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_HEADER, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(DEFLATED, 8);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_HEADER, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(UTF8_NAMES, 8);
    central.writeUInt16LE(DEFLATED, 10);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);

    files.push(local, name, packed);
    directory.push(central, name);
    offset += local.length + name.length + packed.length;
  }

  const directorySize = directory.reduce((size, part) => size + part.length, 0);
  const end = Buffer.alloc(END_RECORD_SIZE);
  end.writeUInt32LE(END_RECORD, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...files, ...directory, end]);
}

/** Zips everything inside a directory, with names relative to it. */
export function zipDirectory(sourceDir: string): Buffer {
  const entries: Array<{ name: string; data: Buffer }> = [];
  const walk = (dir: string, prefix: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) walk(fullPath, `${prefix}${item.name}/`);
      else if (item.isFile()) entries.push({ name: prefix + item.name, data: fs.readFileSync(fullPath) });
    }
  };
  walk(sourceDir, '');
  return buildZip(entries);
}

/** Splits an entry name into path segments, refusing any that could land outside the target folder. */
function safeSegments(name: string): string[] {
  const segments = name.split('/').filter((segment) => segment !== '' && segment !== '.');
  const unsafe =
    name.startsWith('/') ||
    // ":" is a drive or stream marker on Windows, which also ignores trailing dots and spaces —
    // so ".. " would mean "..".
    /[\\:\0]/.test(name) ||
    segments.some((segment) => /[. ]$/.test(segment));
  if (unsafe) throw new Error(`Unsafe file name in archive: "${name}"`);
  return segments;
}

function findEndRecord(zip: Buffer): number {
  // The record sits at the very end, followed only by an optional comment of up to 65535 bytes.
  const lowest = Math.max(0, zip.length - END_RECORD_SIZE - 0xffff);
  for (let at = zip.length - END_RECORD_SIZE; at >= lowest; at--) {
    if (zip.readUInt32LE(at) === END_RECORD && at + END_RECORD_SIZE + zip.readUInt16LE(at + 20) === zip.length) return at;
  }
  throw new Error('Not a zip archive.');
}

/** Unpacks a zip into targetDir. Throws on anything damaged, unsupported or unsafe. */
export function extractZip(zip: Buffer, targetDir: string): void {
  const end = findEndRecord(zip);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw new Error('Zip64 archives are not supported.');

  const root = path.resolve(targetDir);
  let unpacked = 0;

  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== CENTRAL_HEADER) throw new Error('Damaged zip archive.');
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const localAt = zip.readUInt32LE(at + 42);
    // Some Windows tools (PowerShell 5's Compress-Archive) separate folders with "\".
    const name = zip.toString('utf-8', at + 46, at + 46 + nameLength).replace(/\\/g, '/');
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);

    const segments = safeSegments(name);
    if (segments.length === 0) continue; // the "./" entry some tools write
    const destination = path.join(root, ...segments);

    if (name.endsWith('/')) {
      fs.mkdirSync(destination, { recursive: true });
      continue;
    }
    if (flags & ENCRYPTED) throw new Error('Encrypted archives are not supported.');
    if (method !== STORED && method !== DEFLATED) throw new Error(`Unsupported compression method ${method}.`);

    unpacked += size;
    if (unpacked > MAX_UNPACKED_BYTES) throw new Error('The archive is too large when unpacked.');

    if (zip.readUInt32LE(localAt) !== LOCAL_HEADER) throw new Error('Damaged zip archive.');
    // The local header's own name and extra lengths can differ from the central directory's.
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    const packed = zip.subarray(dataAt, dataAt + packedSize);
    // maxOutputLength: an entry claiming to be small must not inflate into something huge.
    const data = method === STORED ? packed : zlib.inflateRawSync(packed, { maxOutputLength: Math.max(size, 1) });
    if (data.length !== size || crc32(data) !== crc) throw new Error(`Damaged file in archive: "${name}"`);

    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, data);
  }
}
