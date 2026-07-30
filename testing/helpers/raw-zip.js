'use strict';

// A minimal ZIP writer that stores entry names VERBATIM.
//
// Why this exists: every zip fixture in this repo used to be built with
// AdmZip.addFile(), which runs Utils.zipnamefix — it posix-normalises the name,
// folds '\' to '/', and replaces a same-named entry. That makes the hostile
// forms the security guards exist to reject literally unconstructible:
// `../../evil.js`, `dist\index.js`, `dist/./index.js` and duplicate names all
// collapse before they reach the archive. A test written with addFile therefore
// proves nothing about those cases.
//
// This writer emits local file headers + a central directory + an EOCD record
// and never touches the names, so a fixture says exactly what it means. It also
// exposes the two fields an attacker controls and a well-behaved writer never
// forges: the central-directory uncompressed size (the CVE-2026-39244 lever)
// and the external file attributes (the symlink lever).
//
// Deliberately not a general-purpose zip library: no zip64, no encryption, no
// data descriptors. Enough to build a hostile fixture and nothing more.

const zlib = require('node:zlib');

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

// Fixed DOS timestamp so fixture bytes are byte-reproducible across runs; a
// wall-clock time would make any golden-hash pin depend on when it was built.
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (7 << 5) | 1; // 2026-07-01

function crc32(buffer) {
  // Node >= 20.15 / >= 22.2. package.json engines already require more than that.
  return zlib.crc32(buffer) >>> 0;
}

/**
 * @param {Array<{
 *   name: string,
 *   content?: string | Buffer,
 *   method?: 'store' | 'deflate',
 *   externalAttr?: number,
 *   forgedUncompressedSize?: number,
 * }>} entries
 * @returns {Buffer}
 */
function buildRawZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content ?? '', 'utf8');
    const deflated = entry.method === 'deflate';
    const payload = deflated ? zlib.deflateRawSync(raw) : raw;
    const method = deflated ? 8 : 0;
    const crc = crc32(raw);
    // The declared uncompressed size is attacker-controlled in a real archive.
    // Keeping it separate from `raw.length` is the whole point of this writer.
    const declaredSize = entry.forgedUncompressedSize ?? raw.length;

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags (no data descriptor)
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(declaredSize, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    name.copy(local, 30);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(0x031e, 4); // version made by (unix)
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(entry.externalAttr ?? 0o644 << 16, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);

    locals.push(local, payload);
    centrals.push(central);
    offset += local.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

module.exports = { buildRawZip };
