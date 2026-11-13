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
// It also exposes the END-OF-CENTRAL-DIRECTORY record, which is what a reader
// consults to decide how much to allocate before it has parsed anything. That
// capability was added for the entry-count pre-flight: the flood fixture is
// unconstructible without ZIP64 (a classic EOCD's count field is 16 bits), and
// the field that DRIVES adm-zip's allocation is this-volume entries, not the
// total-entries field beside it — so a fixture that can forge the two
// independently is the only way to test that the pre-flight reads the right one.
//
// Deliberately not a general-purpose zip library: no encryption, no data
// descriptors, and ZIP64 only to the extent the EOCD needs it (records
// themselves stay 32-bit). Enough to build a hostile fixture and nothing more.
//
// The mcpod-dist-v2 classifier added a handful of levers, each optional and each
// one a field a well-behaved writer never sets on its own: the RAW name bytes (a
// CP437 byte with no UTF-8 flag), the general-purpose flags (the encrypted bit,
// the UTF-8 bit), a method id other than the payload's (bzip2's 12), extra
// fields in the local and the central header (the 0x7075 Unicode Path field) and
// a CRC that does not match the stored bytes.

const zlib = require('node:zlib');

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;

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
 *   rawName?: Buffer,
 *   content?: string | Buffer,
 *   method?: 'store' | 'deflate',
 *   methodId?: number,
 *   flags?: number,
 *   localExtra?: Buffer,
 *   centralExtra?: Buffer,
 *   externalAttr?: number,
 *   forgedUncompressedSize?: number,
 *   forgedCrc?: number,
 * }>} entries
 *   rawName       the name's bytes, verbatim; `name` is then only a label.
 *   methodId      the method id written in both headers; the payload is still `method`'s.
 *   flags         general-purpose bit flags, in both headers (default 0).
 *   localExtra    extra field bytes in the local header only.
 *   centralExtra  extra field bytes in the central-directory header only.
 *   forgedCrc     the CRC-32 written in both headers instead of the true one.
 * @param {{
 *   zip64?: boolean,
 *   comment?: Buffer | string,
 *   forgedVolumeEntries?: number,
 *   forgedTotalEntries?: number,
 *   breakZip64Locator?: boolean,
 * }} [options]
 *   zip64                append a ZIP64 EOCD record + locator and set the classic
 *                        EOCD counts to the 0xFFFF escape sentinel.
 *   comment              trailing archive comment, so the backwards EOCD scan is exercised.
 *   forgedVolumeEntries  EOCD "entries on this disk" — the field adm-zip ALLOCATES on.
 *   forgedTotalEntries   EOCD "total entries" — the field a naive parser reads instead.
 *   breakZip64Locator    corrupt the ZIP64 locator signature, so the classic 0xFFFF is
 *                        read literally as 65535. Documents the masked-sentinel case.
 * @returns {Buffer}
 */
function buildRawZip(entries, options = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.isBuffer(entry.rawName) ? entry.rawName : Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content ?? '', 'utf8');
    const deflated = entry.method === 'deflate';
    const payload = deflated ? zlib.deflateRawSync(raw) : raw;
    const method = entry.methodId ?? (deflated ? 8 : 0);
    const crc = entry.forgedCrc === undefined ? crc32(raw) : entry.forgedCrc >>> 0;
    const flags = entry.flags ?? 0;
    const localExtra = entry.localExtra ?? Buffer.alloc(0);
    const centralExtra = entry.centralExtra ?? Buffer.alloc(0);
    // The declared uncompressed size is attacker-controlled in a real archive.
    // Keeping it separate from `raw.length` is the whole point of this writer.
    const declaredSize = entry.forgedUncompressedSize ?? raw.length;

    const local = Buffer.alloc(30 + name.length + localExtra.length);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(flags, 6); // flags (never a data descriptor)
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(declaredSize, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    name.copy(local, 30);
    localExtra.copy(local, 30 + name.length);

    const central = Buffer.alloc(46 + name.length + centralExtra.length);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(0x031e, 4); // version made by (unix)
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(entry.externalAttr ?? 0o644 << 16, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralExtra.copy(central, 46 + name.length);

    locals.push(local, payload);
    centrals.push(central);
    offset += local.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const centralOffset = offset;

  // The two counts are separate on purpose. Offset 8 is "entries in the central directory on
  // THIS DISK", offset 10 is "total entries in the central directory". adm-zip sizes its entry
  // array from the FIRST of those (`new Array(mainHeader.diskEntries)`, zipFile.js:64), and a
  // pre-flight that read the second would be confidently wrong on exactly the archive it exists
  // to refuse. Forging them independently is what lets a test prove which one is read.
  const volumeEntries = options.forgedVolumeEntries ?? entries.length;
  const totalEntries = options.forgedTotalEntries ?? entries.length;

  const tail = [];
  if (options.zip64) {
    // ZIP64 EOCD record (56 bytes, no extensible data).
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(ZIP64_EOCD_SIG, 0);
    z64.writeBigUInt64LE(44n, 4); // size of this record minus 12
    z64.writeUInt16LE(45, 12); // version made by
    z64.writeUInt16LE(45, 14); // version needed
    z64.writeUInt32LE(0, 16); // this disk
    z64.writeUInt32LE(0, 20); // disk with central directory
    z64.writeBigUInt64LE(BigInt(volumeEntries), 24); // entries on this disk
    z64.writeBigUInt64LE(BigInt(totalEntries), 32); // total entries
    z64.writeBigUInt64LE(BigInt(centralBuf.length), 40);
    z64.writeBigUInt64LE(BigInt(centralOffset), 48);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(options.breakZip64Locator ? 0xdeadbeef : ZIP64_LOCATOR_SIG, 0);
    locator.writeUInt32LE(0, 4);
    locator.writeBigUInt64LE(BigInt(centralOffset + centralBuf.length), 8);
    locator.writeUInt32LE(1, 16);

    tail.push(z64, locator);
  }

  const comment =
    options.comment === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(options.comment)
        ? options.comment
        : Buffer.from(options.comment, 'utf8');

  const eocd = Buffer.alloc(22 + comment.length);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  // 0xFFFF is the ZIP64 escape: it tells a reader "the real count is in the ZIP64 record".
  eocd.writeUInt16LE(options.zip64 ? 0xffff : volumeEntries, 8);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : totalEntries, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  comment.copy(eocd, 22);

  return Buffer.concat([...locals, centralBuf, ...tail, eocd]);
}

module.exports = { buildRawZip };
